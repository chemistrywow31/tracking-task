// Main-flow unit tests for the overview modules. Run: node --test tests/ui/js/test_stage2a_modules.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { ENABLE_RPG_VIEW, VIEWS, parseQuery, buildQuery, resolveInitialState, savePrefs, loadPrefs, createRouter, PREF_KEY } from '../../../src/tt/ui/static/router.js';
import { createApprovalFeed, approvalAge, computeBackoffMs, formatDisconnectMessage, createLiveClient, createAssetReloadGuard, ASSET_RELOAD_DELAY_MS, CHANGE_DEBOUNCE_MS, CHANGE_MAX_WAIT_MS, SENSE_DEBOUNCE_MS } from '../../../src/tt/ui/static/live.js';
import { formatDurationZh, formatRelativeZh, formatQuotaText, drilldownParamsFor, renderDashboard } from '../../../src/tt/ui/static/dashboard.js';
import { validateProjectForm } from '../../../src/tt/ui/static/projects.js';
import {
  classifyStage, extractCurrentStep, inferWorkerStage, computeRecentCatchupTransitions, CATCHUP_STORAGE_KEY,
  isCiTestingTask, normalizeComplexity, isFastTrackComplexity,
  resolveProjectPipelineId, filterTasksForPipeline, resolveStageForBlueprint,
  getBlueprintStageActions, buildDemoTasksForBlueprint, getDemoCaptionForBlueprint, buildBlueprintPayload,
  renderStudio, formatLiveElapsedZh,
  buildSplitEpicMap, projectUntrackedLiveWorkers,
  collectLiveWorkerEntries, resolveEmployeeHeaderStatus, partitionEmployeeTasks,
  buildDemoTasks, buildStudioProjectRosters, paginateDevProjects, filterRosterEntries,
  projectDisplayName, NON_DEV_LINE_PROJECTS, DEV_FLOOR_SIZE,
  destroyStudio, DEMO_STEP_COUNT, loadSfxPref, saveSfxPref, SFX_STORAGE_KEY,
  createStudioAnimGate, collectStudioAnimHosts, STUDIO_ANIM_HOLD_CLASS,
} from '../../../src/tt/ui/static/studio.js';
import {
  STAGE_W, STAGE_H, BAY_COUNT, BAY_RECTS, SHELVES,
  DEFAULT_SOFTWARE_BLUEPRINT, BUILTIN_BLUEPRINTS, ROOM_RENDERERS,
  computePipelineGeometry, computePerProjectSeats, createFactoryStage,
  computeStageLayout, computeShelfLayout, classifyShelfForTask, bayIndexForStage,
  groupActiveWorkersByProject, projectHelmetColor, hitTestAgents, hitTestShelves,
  createInitialState, diffTaskTransitions, stepCrate, stepTransitCrates, stepState,
} from '../../../src/tt/ui/static/studio-scene.js';

class Storage {
  constructor(data = {}) { this.data = { ...data }; }
  getItem(k) { return k in this.data ? this.data[k] : null; }
  setItem(k, v) { this.data[k] = String(v); }
}

class FakeWindow {
  constructor(search = '', hash = '') {
    this.location = { search, hash, origin: 'http://127.0.0.1:9' };
    this.stack = [];
    this.listeners = {};
    this.timers = [];
    const applyUrl = (url) => {
      const [pathQ, h = ''] = String(url).split('#');
      this.location.search = pathQ.slice(1);
      this.location.hash = h ? '#' + h : '';
    };
    this.history = {
      pushState: (_, __, url) => { this.stack.push(['push', url]); applyUrl(url); },
      replaceState: (_, __, url) => { this.stack.push(['replace', url]); applyUrl(url); },
    };
  }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  removeEventListener(name) { delete this.listeners[name]; }
  setTimeout(fn, ms) { this.timers.push({ fn, ms }); return this.timers.length; }
  clearTimeout() {}
}

test('router: URL wins over saved preferences, bare / opens the overview', () => {
  const storage = new Storage({ [PREF_KEY]: JSON.stringify({ days: 30 }) });
  assert.deepEqual(resolveInitialState('', storage).view, 'dashboard');
  assert.equal(resolveInitialState('', storage).days, 30);
  const fromUrl = resolveInitialState('?view=list&preset=owner&days=14', storage);
  assert.equal(fromUrl.view, 'list');
  assert.equal(fromUrl.preset, 'owner');
  assert.equal(fromUrl.days, 14);
  // Unknown names and bad values are ignored.
  const bad = parseQuery('?view=nope&days=9&preset=owner&evil=1');
  assert.equal(bad.view, 'dashboard');
  assert.equal(bad.days, 7);
  assert.equal(bad.preset, 'owner');
});

test('router: stable short query strings', () => {
  assert.equal(buildQuery({ view: 'dashboard', days: 7 }), '/');
  assert.equal(buildQuery({ view: 'list', preset: 'owner', closed: 0, days: 7 }), '/?view=list&preset=owner&closed=0');
  assert.equal(buildQuery(parseQuery('?view=board&board_by=project&days=30')), '/?view=board&days=30&board_by=project');
});

test('router: drill-down pushes history, popstate restores, days are saved as v2 preference', () => {
  const win = new FakeWindow('');
  const storage = new Storage({ 'gg.tracking.ui.v1': 'keep' });
  const seen = [];
  const router = createRouter({ win, storage, onChange: s => seen.push(s) });
  router.navigate({ days: 14 });
  assert.deepEqual(loadPrefs(storage), { days: 14 });
  router.drilldown({ preset: 'blocked', project: 'alpha' });
  assert.deepEqual(win.stack.at(-1), ['push', '/?view=list&project=alpha&preset=blocked&days=14']);
  router.navigate({ q: 'abc' }, { replace: true });
  assert.equal(win.stack.at(-1)[0], 'replace');
  win.location.search = '';
  win.listeners.popstate();
  assert.equal(seen.at(-1).view, 'dashboard');
  assert.equal(seen.at(-1).days, 14);
  assert.equal(storage.getItem('gg.tracking.ui.v1'), 'keep');
  savePrefs(storage, { board_by: 'project' });
  assert.deepEqual(loadPrefs(storage), { days: 14, board_by: 'project' });
});

test('live: backoff doubles to a 30 second cap with ±20% jitter; disconnect text is plain', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 8].map(a => computeBackoffMs(a, () => 0.5)), [2000, 4000, 8000, 16000, 30000, 30000]);
  assert.equal(computeBackoffMs(0, () => 0), 1600);
  assert.equal(computeBackoffMs(0, () => 1), 2400);
  assert.equal(formatDisconnectMessage(8), '即時更新斷線，8 秒後重連。你正在編的內容都還在。');
});

class FakeSource {
  static last = null;
  constructor(url) { this.url = url; this.handlers = {}; this.closed = false; FakeSource.last = this; }
  addEventListener(name, fn) { this.handlers[name] = fn; }
  emit(name, data) { this.handlers[name]({ data: JSON.stringify(data) }); }
  close() { this.closed = true; }
}

test('live: hello/changed report revisions, 503 switches to polling, hidden tab pauses and resumes', async () => {
  const win = new FakeWindow();
  const doc = { hidden: false, listeners: {}, addEventListener(n, f) { this.listeners[n] = f; }, removeEventListener() {} };
  const changes = [], states = [], messages = [];
  const client = createLiveClient({
    EventSourceCtor: FakeSource, doc, win, pollUrl: '/api/events/poll',
    fetchImpl: async (url, opts) => (opts.method === 'HEAD' ? { status: 503 } : { ok: true, json: async () => ({ changed: true, rev: 'r3' }) }),
    onChanged: c => changes.push(c), onStatus: s => { states.push(s.state); messages.push(s.message); }, now: () => 1_000_000,
  });
  client.start();
  FakeSource.last.emit('hello', { rev: 'r1', ts: 1 });
  assert.equal(client.getState().state, 'live');
  FakeSource.last.emit('changed', { rev: 'r1', ts: 2 });
  assert.equal(win.timers.filter(t => t.ms === CHANGE_DEBOUNCE_MS).length, 0, 'an unchanged revision opens no change window');
  FakeSource.last.emit('changed', { rev: 'r2', ts: 3 });
  // A change is reported at the end of its 500 ms window, never inside the SSE handler itself.
  assert.deepEqual(changes, []);
  assert.equal(CHANGE_DEBOUNCE_MS, 500);
  const firstWindow = win.timers.filter(t => t.ms === CHANGE_DEBOUNCE_MS);
  assert.equal(firstWindow.length, 1);
  await firstWindow[0].fn();
  assert.deepEqual(changes, [{ rev: 'r2', ts: 3 }]);
  // The server is full: probe says 503, so the client polls every 15 seconds.
  FakeSource.last.onerror();
  await new Promise(r => setImmediate(r));
  assert.equal(client.getState().state, 'polling');
  const poll = win.timers.at(-1);
  assert.equal(poll.ms, 15000);
  await poll.fn();
  assert.equal(changes.length, 1, 'a polled change goes through the same window');
  const pollWindow = win.timers.filter(t => t.ms === CHANGE_DEBOUNCE_MS);
  assert.equal(pollWindow.length, 2);
  await pollWindow[1].fn();
  assert.equal(changes.at(-1).rev, 'r3');
  assert.equal(states.at(-1), 'polling');
  assert.equal(messages.at(-1), '即時更新的連線已滿，畫面會改成每 15 秒自動更新。');
  // Hidden for 10 seconds closes the stream; visible again reconnects.
  client.reconnectNow();
  const source = FakeSource.last;
  doc.hidden = true;
  doc.listeners.visibilitychange();
  const hide = win.timers.at(-1);
  assert.equal(hide.ms, 10000);
  hide.fn();
  assert.equal(client.getState().state, 'paused');
  assert.ok(source.closed);
  doc.hidden = false;
  doc.listeners.visibilitychange();
  assert.notEqual(FakeSource.last, source);
  client.stop();
});

// A window whose timers run on a clock the test advances by hand.
class ClockWindow {
  constructor() { this.now = 0; this.seq = 0; this.pending = new Map(); }
  setTimeout(fn, ms) { const id = ++this.seq; this.pending.set(id, { fn, at: this.now + ms }); return id; }
  clearTimeout(id) { this.pending.delete(id); }
  async advance(ms) {
    const end = this.now + ms;
    for (;;) {
      const due = [...this.pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.pending.delete(due[0]);
      this.now = due[1].at;
      await due[1].fn();
    }
    this.now = end;
  }
}

test('live PR-4a F3: 5 changed events within 300 ms trigger exactly 1 onChanged, 500 ms after the last of them', async () => {
  const win = new ClockWindow();
  const doc = { hidden: false, addEventListener() {}, removeEventListener() {} };
  const calls = [];
  const client = createLiveClient({
    EventSourceCtor: FakeSource, doc, win, fetchImpl: async () => ({ status: 200 }),
    onChanged: c => { calls.push({ ...c, at: win.now }); },
  });
  client.start();
  FakeSource.last.emit('hello', { rev: 'r0', ts: 1 });
  for (let i = 1; i <= 5; i += 1) {
    FakeSource.last.emit('changed', { rev: `r${i}`, ts: 10 + i });
    assert.equal(calls.length, 0, 'nothing is reported inside the SSE handler');
    if (i < 5) await win.advance(75);  // 5 events spread over 300 ms
  }
  assert.equal(win.now, 300);
  await win.advance(499);
  assert.equal(calls.length, 0, 'the burst has not been quiet for 500 ms yet');
  await win.advance(1);
  assert.deepEqual(calls, [{ rev: 'r5', ts: 15, at: 800 }], 'one call, carrying the newest revision, once the burst has settled');
  await win.advance(5000);
  assert.equal(calls.length, 1, 'no trailing second call for the same burst');

  // A lone change later on gets its own window; a repeated revision reports nothing
  FakeSource.last.emit('changed', { rev: 'r6', ts: 30 });
  FakeSource.last.emit('changed', { rev: 'r6', ts: 31 });
  await win.advance(500);
  assert.deepEqual(calls.map(c => c.rev), ['r5', 'r6']);
  client.stop();
  assert.equal(CHANGE_MAX_WAIT_MS, 3000);

  // A stream that never goes quiet (a change every 200 ms for 7 s) is still reported: once per 3 s, never per change
  const busy = new ClockWindow();
  const reported = [];
  const streaming = createLiveClient({
    EventSourceCtor: FakeSource, doc, win: busy, now: () => busy.now, fetchImpl: async () => ({ status: 200 }),
    onChanged: c => { reported.push({ rev: c.rev, at: busy.now }); },
  });
  streaming.start();
  FakeSource.last.emit('hello', { rev: 's0', ts: 1 });
  for (let i = 1; i <= 35; i += 1) {
    FakeSource.last.emit('changed', { rev: `s${i}`, ts: 100 + i });
    await busy.advance(200);
  }
  assert.deepEqual(reported.map(r => r.at), [3000, 6000], 'the wait is capped at 3 s from the first unreported change');
  await busy.advance(5000);
  assert.equal(reported.length, 3, 'the tail of the stream is reported once it settles');
  assert.deepEqual([reported[2].rev, reported[2].at], ['s35', 7300]);
  streaming.stop();
});

test('live PR-4a F3: one refresh in flight at a time, changes during it queue exactly one follow-up; reconnect keeps a pending change, stop drops it', async () => {
  const win = new ClockWindow();
  const doc = { hidden: false, addEventListener() {}, removeEventListener() {} };
  const started = [];
  let running = 0, maxRunning = 0, release = null;
  const client = createLiveClient({
    EventSourceCtor: FakeSource, doc, win, fetchImpl: async () => ({ status: 200 }),
    onChanged: c => {
      started.push(c.rev);
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      return new Promise(resolve => { release = () => { running -= 1; resolve(); }; });
    },
  });
  client.start();
  FakeSource.last.emit('hello', { rev: 'r0', ts: 1 });
  FakeSource.last.emit('changed', { rev: 'r1', ts: 2 });
  const flush = win.advance(500);            // the window closes; the refresh starts and stays in flight
  await new Promise(r => setImmediate(r));
  assert.deepEqual(started, ['r1']);
  // Three more changes while the refresh is still running: no overlap, no timers piling up
  for (const rev of ['r2', 'r3', 'r4']) FakeSource.last.emit('changed', { rev, ts: 3 });
  assert.deepEqual(started, ['r1']);
  assert.equal(win.pending.size, 0, 'nothing is scheduled while a refresh is in flight');
  release();
  await flush;
  assert.deepEqual(started, ['r1'], 'the follow-up waits for its own window');
  const second = win.advance(500);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(started, ['r1', 'r4'], 'exactly one follow-up, with the newest revision');
  release();
  await second;
  await win.advance(5000);
  assert.deepEqual(started, ['r1', 'r4']);
  assert.equal(maxRunning, 1);

  // A caller that throws does not stall later reports
  const win2 = new ClockWindow();
  const seen = [];
  const noisy = createLiveClient({
    EventSourceCtor: FakeSource, doc, win: win2, fetchImpl: async () => ({ status: 200 }),
    onChanged: c => { seen.push(c.rev); throw new Error('refresh failed'); },
  });
  noisy.start();
  FakeSource.last.emit('hello', { rev: 'a0', ts: 1 });
  FakeSource.last.emit('changed', { rev: 'a1', ts: 2 });
  await win2.advance(500);
  FakeSource.last.emit('changed', { rev: 'a2', ts: 3 });
  await win2.advance(500);
  assert.deepEqual(seen, ['a1', 'a2']);

  // A reconnect (server asks, or the link drops) inside the window keeps the change that was already seen
  FakeSource.last.emit('changed', { rev: 'a3', ts: 4 });
  FakeSource.last.emit('reconnect', {});
  FakeSource.last.emit('hello', { rev: 'a3', ts: 5 });
  await win2.advance(500);
  assert.deepEqual(seen, ['a1', 'a2', 'a3']);

  // stop() cancels a window that is still open
  FakeSource.last.emit('changed', { rev: 'a4', ts: 6 });
  noisy.stop();
  await win2.advance(5000);
  assert.deepEqual(seen, ['a1', 'a2', 'a3']);
  client.stop();
});

test('live PR-4b B3: a sense event calls only onSense, a changed event calls onChanged; heartbeats coalesce and never start a full refresh', async () => {
  const win = new ClockWindow();
  const doc = { hidden: false, addEventListener() {}, removeEventListener() {} };
  const changes = [], senses = [], assetVers = [], states = [];
  const client = createLiveClient({
    EventSourceCtor: FakeSource, doc, win, fetchImpl: async () => ({ status: 200 }),
    onChanged: c => { changes.push({ ...c, at: win.now }); },
    onSense: s => { senses.push({ ...s, at: win.now }); },
    onAssetVersion: v => assetVers.push(v),
    onStatus: s => states.push(s.lastAt),
  });
  client.start();
  FakeSource.last.emit('hello', { rev: 'r0', ts: 1, asset_ver: 'v1' });
  assert.equal(SENSE_DEBOUNCE_MS, 250);

  // 1. A heartbeat: only onSense runs, after its short window. The content revision the client holds does not move.
  FakeSource.last.emit('sense', { rev: 'r0', sense_rev: '17:17:3:17:3', ts: 20, asset_ver: 'v1' });
  assert.deepEqual(senses, [], 'nothing is reported inside the SSE handler');
  await win.advance(SENSE_DEBOUNCE_MS);
  assert.deepEqual(senses, [{ rev: 'r0', ts: 20, at: 250 }]);
  assert.deepEqual(changes, [], 'a heartbeat never reaches onChanged');
  assert.equal(client.getState().lastRev, 'r0');
  assert.equal(client.getState().lastAt, 20, 'the live clock still follows the heartbeat');
  assert.equal(states.at(-1), 20);
  assert.deepEqual(assetVers, ['v1', 'v1'], 'a sense event still carries the asset version');
  await win.advance(10000);
  assert.deepEqual([senses.length, changes.length], [1, 0], 'no trailing call of either kind');

  // 2. A burst of heartbeats (several agents reporting in) is one onSense with the newest payload
  for (let i = 0; i < 6; i += 1) {
    FakeSource.last.emit('sense', { rev: 'r0', ts: 30 + i });
    await win.advance(30);
  }
  await win.advance(SENSE_DEBOUNCE_MS);
  assert.equal(senses.length, 2);
  assert.equal(senses[1].ts, 35);
  assert.deepEqual(changes, []);

  // 3. A real change still goes to onChanged, on its own 500 ms window, and not to onSense
  FakeSource.last.emit('changed', { rev: 'r1', ts: 40 });
  await win.advance(CHANGE_DEBOUNCE_MS);
  assert.deepEqual(changes.map(c => [c.rev, c.ts]), [['r1', 40]]);
  assert.equal(senses.length, 2);

  // 4. A heartbeat that lands while a change is waiting is dropped (that refresh reloads the sense data itself),
  //    and a heartbeat already waiting is cancelled by a change: one full refresh, no extra sense fetch.
  FakeSource.last.emit('changed', { rev: 'r2', ts: 50 });
  FakeSource.last.emit('sense', { rev: 'r2', ts: 51 });
  await win.advance(1000);
  assert.deepEqual([changes.length, senses.length], [2, 2]);
  FakeSource.last.emit('sense', { rev: 'r2', ts: 60 });
  FakeSource.last.emit('changed', { rev: 'r3', ts: 61 });
  await win.advance(1000);
  assert.deepEqual([changes.length, senses.length], [3, 2]);
  assert.equal(win.pending.size, 0);

  // 5. One onSense in flight at a time; heartbeats during it queue exactly one follow-up
  const win2 = new ClockWindow();
  let running = 0, maxRunning = 0, release = null;
  const started = [];
  const slow = createLiveClient({
    EventSourceCtor: FakeSource, doc, win: win2, fetchImpl: async () => ({ status: 200 }),
    onChanged: () => { throw new Error('a heartbeat must not start a full refresh'); },
    onSense: s => {
      started.push(s.ts);
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      return new Promise(resolve => { release = () => { running -= 1; resolve(); }; });
    },
  });
  slow.start();
  FakeSource.last.emit('hello', { rev: 'q0', ts: 1 });
  FakeSource.last.emit('sense', { rev: 'q0', ts: 2 });
  const first = win2.advance(SENSE_DEBOUNCE_MS);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(started, [2]);
  for (const ts of [3, 4, 5]) FakeSource.last.emit('sense', { rev: 'q0', ts });
  assert.equal(win2.pending.size, 0, 'nothing is scheduled while a sense fetch is in flight');
  release();
  await first;
  const second = win2.advance(SENSE_DEBOUNCE_MS);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(started, [2, 5], 'exactly one follow-up, with the newest heartbeat');
  release();
  await second;
  await win2.advance(5000);
  assert.deepEqual(started, [2, 5]);
  assert.equal(maxRunning, 1);

  // 6. A caller that throws does not stall later reports; stop() cancels a waiting one
  const win3 = new ClockWindow();
  const seen = [];
  const noisy = createLiveClient({
    EventSourceCtor: FakeSource, doc, win: win3, fetchImpl: async () => ({ status: 200 }),
    onSense: s => { seen.push(s.ts); throw new Error('sense fetch failed'); },
  });
  noisy.start();
  FakeSource.last.emit('hello', { rev: 'z0', ts: 1 });
  FakeSource.last.emit('sense', { rev: 'z0', ts: 2 });
  await win3.advance(SENSE_DEBOUNCE_MS);
  FakeSource.last.emit('sense', { rev: 'z0', ts: 3 });
  await win3.advance(SENSE_DEBOUNCE_MS);
  assert.deepEqual(seen, [2, 3]);
  FakeSource.last.emit('sense', { rev: 'z0', ts: 4 });
  noisy.stop();
  await win3.advance(5000);
  assert.deepEqual(seen, [2, 3]);

  // 7. A client built without onSense (an older caller) ignores the event without error
  const win4 = new ClockWindow();
  const legacyChanges = [];
  const legacy = createLiveClient({
    EventSourceCtor: FakeSource, doc, win: win4, fetchImpl: async () => ({ status: 200 }),
    onChanged: c => legacyChanges.push(c.rev),
  });
  legacy.start();
  FakeSource.last.emit('hello', { rev: 'l0', ts: 1 });
  FakeSource.last.emit('sense', { rev: 'l0', ts: 2 });
  await win4.advance(5000);
  assert.deepEqual(legacyChanges, []);
  legacy.stop();
  slow.stop();
  client.stop();
});

test('dashboard formatters use Chinese units and match the server rules', () => {
  const cases = [[0, '0 秒'], [59.9, '59 秒'], [3599, '59 分鐘'], [4500, '1.3 小時'], [47.95 * 3600, '2 天'],
    [2.25 * 86400, '2.3 天'], [-1, '—'], [null, '—'], [1e31, '—']];
  for (const [v, text] of cases) assert.equal(formatDurationZh(v), text, String(v));
  assert.equal(formatRelativeZh(1000, 1005), '剛剛');
  assert.equal(formatRelativeZh(1000, 1000 + 125), '2 分鐘前');
  assert.equal(formatRelativeZh(1000, 1000 + 5400), '1.5 小時前');
  assert.equal(formatRelativeZh(1000, 1000 + 3 * 86400), '3 天前');
});

test('dashboard quota line and drill-down parameters', () => {
  const catalog = { harnesses: [{ id: 'claude', short: 'Claude' }, { id: 'codex', short: 'Codex' }] };
  const quota = { entries: [
    { harness: 'codex', pool: 'default', effective_state: 'low', remaining_fraction: 0.18 },
    { harness: 'claude', pool: 'default', effective_state: 'ok', remaining_fraction: 0.78 },
  ] };
  assert.equal(formatQuotaText(quota, catalog), 'Claude 剩 78% · Codex 剩 18%（偏低）');
  assert.equal(formatQuotaText({ entries: [] }, catalog), '額度尚未查詢');
  assert.deepEqual(drilldownParamsFor('needs_owner'), { preset: 'owner' });
  assert.deepEqual(drilldownParamsFor('blocked', { project: 'beta' }), { preset: 'blocked', project: 'beta' });
  assert.deepEqual(drilldownParamsFor('closed_window', { days: 14 }), { preset: 'closed_window', closed: 1, days: 14 });
});

class FakeNode {
  constructor(tag, text = null) {
    this.tag = tag;
    this.className = '';
    this.dataset = {};
    this.style = {};
    this.attrs = {};
    this.listeners = {};
    this.children = [];
    this._text = text;
  }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : (this._text ?? ''); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k]; }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  append(...nodes) { this.children.push(...nodes); }
  prepend(...nodes) { this.children.unshift(...nodes); }
  replaceChildren(...nodes) { this._text = null; this.children = [...nodes]; }
  click() { (this.listeners.click || []).forEach(fn => fn()); }
  findAll(pred, out = []) {
    if (pred(this)) out.push(this);
    for (const c of this.children) c.findAll(pred, out);
    return out;
  }
}

function makeFakeDoc() {
  const doc = {
    createElement: tag => new FakeNode(tag),
    createElementNS: (_, tag) => new FakeNode(tag),
    createTextNode: text => new FakeNode('#text', String(text)),
  };
  const container = new FakeNode('section');
  container.ownerDocument = doc;
  return { doc, container };
}

test('dashboard distinguishes open tasks (未結) from running tasks (執行中)', () => {
  const { container } = makeFakeDoc();
  const drilled = [];
  const data = {
    window_days: 7,
    summary: {
      open_tasks: 250, running: 2, ready_unblocked: 40, blocked: 15,
      needs_owner: 0, blocked_total: 0, idle_sessions: 0,
    },
    hints: {
      needs_owner: '目前沒有等你決定的項目',
      blocked_total: '流程與前置條件皆暢通',
      idle_sessions: '所有執行中終端運作正常',
      open_tasks: '執行中 2 · 待派 40 · 受阻 15',
      throughput: '近 7 天完成 5 項，合併 4 項',
      dwell: '平均停留 2 天',
      attention_empty: '目前沒有需要立即介入的項目',
    },
    throughput: {
      window_days: 7, closed_count: 5, merged_count: 4, wip_count: 90,
      avg_lead_sec: 3 * 86400, daily: [{ date: '2026-12-15', closed: 5, merged: 4 }],
    },
    projects_total: 1, projects_truncated: false,
    projects: [{
      id: 'demo', label: '示範', health: 'normal', health_reason: '未結 250 · 執行中 2',
      repo_display: '~/…/demo',
      counts: { needs_owner: 0, blocked: 15, overdue: 0, idle: 0, running: 2, review: 1, closed_window: 5 },
    }],
    attention_total: 0, attention: [],
  };
  const root = renderDashboard(container, data, { onDrilldown: p => drilled.push(p) }, 1_800_000_000);
  const openKpi = root.findAll(n => n.dataset && n.dataset.kind === 'open_tasks')[0];
  assert.ok(openKpi);
  assert.equal(openKpi.findAll(n => n.className === 'tt-kpi-label')[0].textContent.trim(), '未結任務');
  assert.equal(openKpi.findAll(n => n.className === 'tt-kpi-value')[0].textContent, '250');
  assert.equal(openKpi.findAll(n => n.className === 'tt-kpi-hint')[0].textContent, '執行中 2 · 待派 40 · 受阻 15');
  assert.match(openKpi.getAttribute('aria-label'), /未結任務 250，執行中 2 · 待派 40 · 受阻 15/);
  openKpi.click();
  assert.deepEqual(drilled, [{ closed: 0 }]);
  assert.equal(root.findAll(n => n.className === 'tt-focus')[0].textContent,
    '一切順利：250 項未結（執行中 2 項），沒有需要你介入的事。');
  const throughputFoot = root.findAll(n => n.className === 'tt-panel tt-throughput')[0]
    .findAll(n => n.tag === 'p')[0].textContent;
  assert.equal(throughputFoot, '平均停留 2 天 · 平均交付 3 天 · 執行中 2 項 · 未結 250 項');
  assert.doesNotMatch(root.textContent, /進行中/);

  // Empty state also says 未結任務 instead of 進行中.
  const empty = structuredClone(data);
  empty.summary.open_tasks = 0;
  empty.summary.running = 0;
  empty.hints.open_tasks = '尚無未結任務';
  const emptyRoot = renderDashboard(container, empty, {}, 1_800_000_000);
  assert.equal(emptyRoot.findAll(n => n.className === 'tt-focus')[0].textContent, '目前沒有未結任務。');
  assert.doesNotMatch(emptyRoot.textContent, /進行中/);
});

test('project form checks speak plainly', () => {
  assert.equal(validateProjectForm({ id: 'web-app', label: '網站' }, []).ok, true);
  assert.equal(validateProjectForm({ id: 'bad id!' }).fieldErrors.id, '只能用英文、數字、底線和連字號，最多 64 字。');
  assert.equal(validateProjectForm({ id: 'api' }).fieldErrors.id, '這個代號是系統保留字，請換一個。');
  assert.equal(validateProjectForm({ id: 'Alpha' }, ['alpha']).fieldErrors.id, '這個專案代號已經存在。');
  assert.equal(validateProjectForm({ id: 'x', label: 'a/b' }).fieldErrors.label, '不可填寫電腦資料夾路徑。');
  const ok = validateProjectForm({ id: ' x ', label: ' 名稱 ', workspace_alias: '' });
  assert.deepEqual(ok.normalized, { id: 'x', label: '名稱', description: '' });
});

test('router: supports studio view cleanly', () => {
  assert.equal(parseQuery('?view=studio').view, 'studio');
  assert.equal(buildQuery({ view: 'studio', days: 7 }), '/?view=studio');
});

test('studio: classifyStage distinguishes current step from future pipeline arrows', () => {
  assert.equal(extractCurrentStep('實作 PR-A → CI 綠燈 → 非作者審'), '實作 PR-A');
  assert.equal(extractCurrentStep('獨立審查中；等待合併'), '獨立審查中');
  assert.equal(classifyStage({ state: 'running', next_action: '實作 PR-A → CI 綠燈 → 非作者審' }), 'dev');
  assert.equal(classifyStage({ state: 'running', next_action: 'CI 與回歸測試中 → 獨立審' }), 'test');
  assert.equal(classifyStage({ state: 'running', next_action: '獨立審查中（PR #533）' }), 'review');
  assert.equal(classifyStage({ state: 'review', next_action: '實作 PR-A' }), 'review');
  assert.equal(classifyStage({ state: 'decision', next_action: '確認發布視窗' }), 'decision');
  assert.equal(classifyStage({ state: 'blocked', next_action: '等待外部憑證' }), 'blocked');
  assert.equal(classifyStage({ state: 'running', paused: 1, next_action: '開發中' }), 'paused');
  assert.equal(classifyStage({ state: 'closed', paused: 1, next_action: '已合併' }), 'done');
  assert.equal(classifyStage({ state: 'running', segment: 'spec', next_action: '' }), 'spec');
  assert.equal(classifyStage({ state: 'running', segment: 'spec', next_action: '規劃並拆刀 PR-1 至 PR-3 驗收邊界' }), 'spec');
  assert.equal(classifyStage({ state: 'running', segment: 'ship', next_action: '' }), 'review');
  assert.equal(classifyStage({ state: 'running', segment: 'ship', next_action: '執行煙霧測試與截圖驗證' }), 'test');
  assert.equal(classifyStage({ state: 'running', next_action: '', last_action: '執行回歸測試中' }), 'test');
  assert.equal(classifyStage({ state: 'ready', next_action: '待領取' }), 'queue');
  assert.equal(classifyStage({ state: 'waiting', next_action: '等前置合併' }), 'queue');
  assert.equal(classifyStage({ state: 'draft', next_action: '' }), 'queue');
});

test('studio: renderStudio renders active workstations, filters, queue, pulse, and cozy idle bench', () => {
  const { container } = makeFakeDoc();
  const opened = [];
  const filteredStages = [];
  const now = 1_800_000_000;
  const sampleTasks = [
    { id: 't-dev', project: 'tt', title: '實作工坊卡片', state: 'running', priority: 1, segment: 'dev',
      driver: 'claude', term: 'term-01', last_at: now - 300, next_action: '實作 PR-A → CI 綠燈 → 非作者審', last_action: '' },
    { id: 't-test', project: 'tt', title: '執行回歸實測', state: 'running', priority: 1, segment: 'dev',
      driver: 'codex', term: 'term-02', last_at: now - 120, next_action: 'CI 與回歸測試中 → 獨立審', last_action: '' },
    { id: 't-rev', project: 'web', title: '審查頁面權限', state: 'review', priority: 0, segment: 'ship',
      driver: 'agy', term: 'term-03', last_at: now - 600, next_action: '獨立審查中（PR #533）', last_action: '' },
    { id: 't-dec', project: 'web', title: '確認切換視窗', state: 'decision', priority: 0, segment: 'spec',
      last_at: now - 900, next_action: '等待確認發布時段', last_action: '' },
    { id: 't-q', project: 'tt', title: '待派清理任務', state: 'ready', priority: 2, segment: 'dev',
      last_at: now - 1800, next_action: '可隨時派工', last_action: '' },
    { id: 't-done', project: 'tt', title: '完成字型自託管', state: 'closed', priority: 2, segment: 'ship',
      last_at: now - 400, next_action: '', last_action: '已合併至主分支' },
  ];
  const root = renderStudio(container, sampleTasks, {}, {
    onOpenTask: id => opened.push(id),
    onFilterStage: s => filteredStages.push(s),
  }, now);
  const stations = root.findAll(n => n.className.startsWith('st-station '));
  assert.equal(stations.length, 4);
  stations[0].click();
  assert.equal(opened.length, 1);
  const devFilterBtn = root.findAll(n => n.dataset && n.dataset.stageFilter === 'dev')[0];
  assert.ok(devFilterBtn);
  devFilterBtn.click();
  assert.deepEqual(filteredStages, ['dev']);
  assert.equal(formatLiveElapsedZh(now - 5, 'active', now), '剛更新');
  assert.equal(formatLiveElapsedZh(now - 180, 'active', now), '已運行 3 分鐘');

  // Empty active floor renders cozy 8-bit idle bench
  const idleRoot = renderStudio(container, [sampleTasks[4], sampleTasks[5]], {}, {}, now);
  assert.equal(idleRoot.findAll(n => n.className === 'st-idle-bench').length, 1);
  destroyStudio(container);
});

test('studio PR-4a F2: looping miniatures run only in cards on screen; off-screen cards, a hidden tab and reduced motion hold them', () => {
  const now = 1_800_000_000;
  const tasks = ['dev', 'dev', 'ship', 'spec'].map((segment, i) => ({
    id: `t-${i}`, project: `p${i}`, title: `任務 ${i}`, state: i === 2 ? 'review' : 'running', priority: 1, segment,
    driver: 'claude', term: `term-${i}`, last_at: now - 60 * (i + 1), next_action: '實作中', last_action: '',
  }));
  const classOf = n => (typeof n.className === 'string' && n.className) || n.getAttribute('class') || '';
  const has = (n, cls) => classOf(n).split(/\s+/).includes(cls);
  const isLoop = n => /(?:^|\s)st-anim-/.test(classOf(n));

  // A window with IntersectionObserver + matchMedia, and a document that can go to the background
  const observers = [];
  class FakeIntersectionObserver {
    constructor(cb, opts) { this.cb = cb; this.opts = opts; this.targets = []; this.disconnected = false; observers.push(this); }
    observe(t) { this.targets.push(t); }
    disconnect() { this.disconnected = true; this.targets = []; }
    report(visible) { this.cb(this.targets.map(target => ({ target, isIntersecting: visible.has(target) }))); }
  }
  let reduced = false;
  const win = { IntersectionObserver: FakeIntersectionObserver, matchMedia: () => ({ matches: reduced }) };
  const { doc, container } = makeFakeDoc();
  doc.hidden = false;
  doc.listeners = {};
  doc.addEventListener = (name, fn) => { (doc.listeners[name] ||= []).push(fn); };
  doc.removeEventListener = (name, fn) => { doc.listeners[name] = (doc.listeners[name] || []).filter(f => f !== fn); };

  // Rendered the usual way first (no window -> no observer): nothing is held, class names are untouched
  const root = renderStudio(container, tasks, {}, {}, now);
  assert.equal(root.findAll(n => has(n, STUDIO_ANIM_HOLD_CLASS)).length, 0, 'without IntersectionObserver the loops keep running');
  const stations = root.findAll(n => has(n, 'st-station'));
  assert.equal(stations.length, 4);
  assert.ok(stations.every(n => n.findAll(isLoop).length >= 2), 'every workstation card carries looping pixel groups');

  // Every looping element belongs to exactly one host; the four cards are hosts
  const hosts = collectStudioAnimHosts(root);
  for (const card of stations) assert.ok(hosts.includes(card));
  const loops = root.findAll(isLoop);
  assert.ok(loops.length >= 8);
  const hostOf = leaf => hosts.find(h => h.findAll(n => n === leaf).length > 0);
  for (const leaf of loops) assert.ok(hostOf(leaf), `${classOf(leaf)} has a host`);
  assert.equal(new Set(hosts).size, hosts.length);

  // (the render above registered the studio's own visibility listeners; the gate adds exactly one more)
  const listenersBefore = doc.listeners.visibilitychange.length;
  const gate = createStudioAnimGate(root, { doc, win });
  assert.equal(doc.listeners.visibilitychange.length, listenersBefore + 1);
  const io = observers.at(-1);
  assert.deepEqual(io.targets, gate.hosts, 'every host is observed');
  // Held until the observer reports: nothing animates before the first visibility report
  assert.ok(gate.hosts.every(h => has(h, STUDIO_ANIM_HOLD_CLASS)));

  // Cards 0 and 1 are on screen, 2 and 3 are below the fold
  const onScreen = new Set([stations[0], stations[1]]);
  io.report(onScreen);
  const paused = leaf => {
    // A loop is paused when it sits in a held subtree (CSS: .st-anim-hold, .st-anim-hold * { play-state: paused })
    const held = root.findAll(n => has(n, STUDIO_ANIM_HOLD_CLASS));
    return held.some(h => h.findAll(n => n === leaf).length > 0);
  };
  for (const card of stations) {
    const cardLoops = card.findAll(isLoop);
    if (onScreen.has(card)) {
      assert.equal(has(card, STUDIO_ANIM_HOLD_CLASS), false);
      assert.ok(cardLoops.every(l => !paused(l)), 'loops in a visible card run');
    } else {
      assert.equal(has(card, STUDIO_ANIM_HOLD_CLASS), true);
      assert.ok(cardLoops.length >= 2 && cardLoops.every(paused), 'every st-anim-* loop outside a visible card is paused');
    }
  }
  // Scrolling swaps them
  io.report(new Set([stations[2], stations[3]]));
  assert.ok(stations[0].findAll(isLoop).every(paused));
  assert.ok(stations[3].findAll(isLoop).every(l => !paused(l)));

  // Tab in the background: the whole studio holds, visible cards included; back in front it resumes
  io.report(new Set(stations));
  assert.ok(loops.filter(l => stations.some(c => c.findAll(n => n === l).length)).every(l => !paused(l)));
  doc.hidden = true;
  doc.listeners.visibilitychange.forEach(fn => fn());
  assert.equal(has(root, STUDIO_ANIM_HOLD_CLASS), true);
  assert.ok(loops.every(paused), 'a hidden tab pauses every loop');
  doc.hidden = false;
  doc.listeners.visibilitychange.forEach(fn => fn());
  assert.equal(has(root, STUDIO_ANIM_HOLD_CLASS), false);

  // destroy() disconnects the observer and drops the visibility listener (no leak across rebuilds)
  gate.destroy();
  assert.equal(io.disconnected, true);
  assert.equal(doc.listeners.visibilitychange.length, listenersBefore);
  gate.destroy();
  assert.equal(doc.listeners.visibilitychange.length, listenersBefore);

  // Reduced motion: the root holds from the start
  reduced = true;
  const calm = createStudioAnimGate(root, { doc, win });
  assert.equal(has(root, STUDIO_ANIM_HOLD_CLASS), true);
  calm.destroy();
  reduced = false;

  // renderStudio owns one gate per render: re-rendering and leaving the view both disconnect the previous observer
  doc.defaultView = win;
  observers.length = 0;
  renderStudio(container, tasks, {}, {}, now);
  assert.equal(observers.length, 1);
  assert.ok(observers[0].targets.length >= 4);
  renderStudio(container, tasks, {}, {}, now);
  assert.equal(observers.length, 2);
  assert.equal(observers[0].disconnected, true, 'a rebuild disconnects the observer of the DOM it replaced');
  assert.equal(observers[1].disconnected, false);
  assert.equal(doc.listeners.visibilitychange.length, listenersBefore, 'a rebuild leaves no extra visibility listener behind');
  destroyStudio(container);
  assert.equal(observers[1].disconnected, true, 'leaving the studio disconnects the observer');
  assert.equal(doc.listeners.visibilitychange.length, 0);

  // The stylesheet is what turns the class into a pause, for elements and their pseudo-elements
  const css = readFileSync(new URL('../../../src/tt/ui/static/studio.css', import.meta.url), 'utf8');
  const rule = css.match(/\.st-anim-hold,\s*\.st-anim-hold \*,\s*\.st-anim-hold \*::before,\s*\.st-anim-hold \*::after\s*\{([^}]*)\}/);
  assert.ok(rule, 'studio.css must define the .st-anim-hold rule');
  assert.match(rule[1], /animation-play-state:\s*paused\s*!important/);
});

test('studio-scene: org-true staffing (1 Commander, 1 Architect, 1 SRE, N project bots scaling 2 vs 6, zero overlap)', () => {
  assert.deepEqual(BAY_RECTS.map(r => r.w), [68, 128, 70, 72, 74, 68]);
  assert.equal(BAY_RECTS.reduce((s, r) => s + r.w, 0), STAGE_W);

  // 1) Small 2-project org: 1 Commander + 2 project bots + 1 Architect + 1 SRE + 1 Shipper
  const smallItems = [
    { task: { id: 'd1', project: 'alpha', segment: 'dev' }, stage: 'dev' },
    { task: { id: 'd2', project: 'beta', segment: 'dev' }, stage: 'dev' },
  ];
  const smallLayout = computeStageLayout(smallItems, { isDark: false, projects: ['alpha', 'beta'] });
  assert.equal(smallLayout.width, STAGE_W);
  assert.equal(smallLayout.height, STAGE_H);
  assert.equal(smallLayout.bays.length, BAY_COUNT);
  assert.equal(smallLayout.isTwoRow, false);
  assert.equal(smallLayout.agents.filter(a => a.role === 'commander').length, 1);
  assert.equal(smallLayout.agents.filter(a => a.role === 'architect').length, 1);
  assert.equal(smallLayout.agents.filter(a => a.role === 'sre').length, 1);
  assert.equal(smallLayout.agents.filter(a => a.role === 'shipper').length, 1);
  assert.equal(smallLayout.agents.filter(a => a.role === 'project_bot').length, 2);
  assert.equal(smallLayout.agents.find(a => a.role === 'commander').status, 'standby');
  assert.equal(smallLayout.agents.find(a => a.role === 'architect').status, 'standby');
  assert.equal(smallLayout.agents.find(a => a.role === 'sre').status, 'standby');

  // 2) Full 6-project org with multiple spec & review tasks: singletons NEVER clone, Bay 1 scales to 2 rows!
  const sixItems = [
    { task: { id: 's1', project: 'delta', segment: 'spec' }, stage: 'spec' },
    { task: { id: 's2', project: 'ops', segment: 'spec' }, stage: 'spec' },
    { task: { id: 's3', project: 'tt', segment: 'spec' }, stage: 'spec' },
    { task: { id: 'd1', project: 'alpha', segment: 'dev' }, stage: 'dev' },
    { task: { id: 'd2', project: 'beta', segment: 'dev' }, stage: 'dev' },
    { task: { id: 't1', project: 'gamma', segment: 'dev' }, stage: 'test' },
    { task: { id: 'r1', project: 'tt', segment: 'ship' }, stage: 'review' },
    { task: { id: 'a1', project: 'ops', segment: 'ship' }, stage: 'decision' },
    { task: { id: 'r2', project: 'alpha', segment: 'ship' }, stage: 'review' },
  ];
  const sixProjects = ['alpha', 'beta', 'gamma', 'delta', 'tt', 'ops'];
  const fullLayout = computeStageLayout(sixItems, { isDark: false, projects: sixProjects });
  assert.equal(fullLayout.isTwoRow, true);
  assert.equal(fullLayout.projects.length, 6);
  const commanders = fullLayout.agents.filter(a => a.role === 'commander');
  const architects = fullLayout.agents.filter(a => a.role === 'architect');
  const projectBots = fullLayout.agents.filter(a => a.role === 'project_bot');
  assert.equal(commanders.length, 1);
  assert.equal(commanders[0].queuedCount, 2);
  assert.equal(architects.length, 1);
  assert.equal(architects[0].queuedCount, 2);
  assert.equal(fullLayout.bays[3].hasAlert, true);
  assert.equal(projectBots.length, 6);
  assert.deepEqual(projectBots.map(b => b.project).sort(), [...sixProjects].sort());

  // 3) >8 projects caps visible at 8 and reports projectOverflow cleanly
  const tenProjs = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10'];
  const bigLayout = computeStageLayout([], { isDark: false, projects: tenProjs });
  assert.equal(bigLayout.projects.length, 8);
  assert.equal(bigLayout.projectOverflow, 2);

  // Verify every bot stays inside its exact BAY_RECTS bounds and zero 2D bounding-box overlap!
  for (const lay of [smallLayout, fullLayout, bigLayout]) {
    const byBay = new Map();
    for (const a of lay.agents) {
      const rect = BAY_RECTS[a.bayIndex];
      assert.ok(a.x >= rect.x && a.x + a.w <= rect.x + rect.w, `agent ${a.id} outside bay ${a.bayIndex}`);
      assert.ok(a.pinX >= rect.x && a.pinX <= rect.x + rect.w);
      assert.ok(a.pinY > 40 && a.pinY < a.y + 4);
      const peers = byBay.get(a.bayIndex) || [];
      for (const prev of peers) {
        const horizOverlap = prev.x < a.x + a.w && a.x < prev.x + prev.w;
        const vertOverlap = prev.y < a.y + a.h && a.y < prev.y + prev.h;
        assert.ok(!(horizOverlap && vertOverlap), `2D overlap in bay ${a.bayIndex}: ${prev.id} vs ${a.id}`);
      }
      peers.push(a);
      byBay.set(a.bayIndex, peers);
    }
  }

  // Deterministic helmet palette across canonical projects & unknown hash fallback
  assert.equal(projectHelmetColor('alpha', false).id, 'vermilion');
  assert.equal(projectHelmetColor('beta', false).id, 'cobalt');
  assert.equal(projectHelmetColor('tt', false).id, 'ochre');
  assert.equal(projectHelmetColor('custom-proj', false).fill, projectHelmetColor('custom-proj', false).fill);
  assert.notEqual(projectHelmetColor('alpha', false).fill, projectHelmetColor('alpha', true).fill);

  // Hit-testing hits exact bot box and returns null on empty apron
  const target = fullLayout.agents.find(a => a.id === 'd2');
  assert.equal(hitTestAgents(fullLayout, target.cx, target.y + 8)?.id, 'd2');
  assert.equal(hitTestAgents(fullLayout, 460, 165), null);
});

test('studio-scene: real event-driven conveyor handoff physics (zero fake crates, forward, rework, ship confetti)', () => {
  const state = createInitialState();
  const projects = ['alpha', 'beta', 'gamma', 'delta', 'tt', 'ops'];
  const tSpec = { id: 't-spec', project: 'delta', title: '規劃', state: 'running', segment: 'spec' };
  const tDev = { id: 't-dev', project: 'alpha', title: '開發', state: 'running', segment: 'dev' };
  const tRev = { id: 't-rev', project: 'gamma', title: '審查', state: 'review', segment: 'ship' };
  const tShip = { id: 't-ship', project: 'tt', title: '交付', state: 'review', segment: 'ship' };

  // 1) Initial hydration spawns ZERO transit crates and idle belt stays stationary with ZERO confetti!
  const initActive = [
    { task: tSpec, stage: 'spec' },
    { task: tDev, stage: 'dev' },
    { task: tRev, stage: 'review' },
    { task: tShip, stage: 'review' },
  ];
  const initLayout = computeStageLayout(initActive, { projects });
  const h0 = diffTaskTransitions(state.prevTaskMap, initActive, [tSpec, tDev, tRev, tShip], initLayout, { hydrated: false });
  assert.equal(h0.transitions.length, 0);
  state.prevTaskMap = h0.nextMap;
  state.hydrated = true;

  for (let i = 0; i < 60; i += 1) stepState(state);
  assert.equal(state.beltOffset, 0);
  assert.equal(state.gearStep, 0);
  assert.equal(state.beltDir, 0);
  assert.equal(state.transitCrates.length, 0);
  assert.equal(state.confetti.length, 0);

  // 2) Real transitions: spec->dev, dev->test, rework review->dev, review->closed (SHIP)
  const nextActive = [
    { task: { ...tSpec, segment: 'dev' }, stage: 'dev' },
    { task: tDev, stage: 'test' },
    { task: { ...tRev, state: 'running', segment: 'dev' }, stage: 'dev' },
  ];
  const nextAll = [
    { ...tSpec, segment: 'dev' },
    tDev,
    { ...tRev, state: 'running', segment: 'dev' },
    { ...tShip, state: 'closed' },
  ];
  const nextLayout = computeStageLayout(nextActive, { projects });
  const d1 = diffTaskTransitions(state.prevTaskMap, nextActive, nextAll, nextLayout, { hydrated: true, nextCrateSeq: 1 });
  assert.equal(d1.transitions.length, 4);

  const trSpecDev = d1.transitions.find(c => c.taskId === 't-spec');
  const trDevTest = d1.transitions.find(c => c.taskId === 't-dev');
  const trRework = d1.transitions.find(c => c.taskId === 't-rev');
  const trShip = d1.transitions.find(c => c.taskId === 't-ship');

  assert.equal(trSpecDev.fromBay, 0);
  assert.equal(trSpecDev.toBay, 1);
  assert.equal(trSpecDev.dir, 1);
  assert.equal(trSpecDev.rework, false);

  assert.equal(trDevTest.fromBay, 1);
  assert.equal(trDevTest.toBay, 2);
  assert.equal(trDevTest.phase, 'dropping');

  assert.equal(trRework.fromBay, 3);
  assert.equal(trRework.toBay, 1);
  assert.equal(trRework.rework, true);
  assert.equal(trRework.dir, -1);

  assert.equal(trShip.fromBay, 3);
  assert.equal(trShip.toBay, 5);
  assert.equal(trShip.toStage, 'done');

  // 3) Step dev -> test lifecycle alone: dropping -> rolling -> picking_up -> consumed
  const sFwd = createInitialState();
  sFwd.transitCrates = [structuredClone(trDevTest)];
  for (let i = 0; i < 7; i += 1) stepTransitCrates(sFwd);
  assert.equal(sFwd.transitCrates[0].phase, 'dropping');
  assert.equal(sFwd.beltOffset, 0); // belt stays calm while dropping
  stepTransitCrates(sFwd); // 8th drop frame -> switches to rolling
  assert.equal(sFwd.transitCrates[0].phase, 'rolling');
  stepTransitCrates(sFwd);
  assert.equal(sFwd.beltDir, 1);
  assert.ok(sFwd.beltOffset > 0);
  let sawPickup = false;
  for (let i = 0; i < 120 && sFwd.transitCrates.length > 0; i += 1) {
    stepTransitCrates(sFwd);
    if (sFwd.transitCrates[0]?.phase === 'picking_up') sawPickup = true;
  }
  assert.equal(sawPickup, true);
  assert.equal(sFwd.transitCrates.length, 0);
  assert.ok(sFwd.pickupGlints.length > 0);
  stepTransitCrates(sFwd);
  assert.equal(sFwd.beltDir, 0); // belt rests once consumed

  // 4) Step rework review -> dev: reverses belt (beltDir === -1, beltOffset wraps backwards!)
  const sRev = createInitialState();
  sRev.transitCrates = [structuredClone(trRework)];
  for (let i = 0; i < 9; i += 1) stepTransitCrates(sRev);
  assert.equal(sRev.transitCrates[0].phase, 'rolling');
  assert.equal(sRev.beltDir, -1);
  assert.equal(sRev.beltOffset, 10); // (0 + 10) % 12 = reverse shift!

  // 5) Step review -> closed (SHIP): fires real confetti & shipCheer ONLY upon entering vault!
  const sShip = createInitialState();
  sShip.transitCrates = [structuredClone(trShip)];
  assert.equal(sShip.confetti.length, 0);
  assert.equal(sShip.shipCheer, 0);
  for (let i = 0; i < 90; i += 1) {
    stepTransitCrates(sShip);
    if (sShip.confetti.length > 0) break;
  }
  assert.ok(sShip.confetti.length >= 12);
  assert.ok(sShip.shipCheer > 0);
  assert.ok(sShip.shipFlash > 0);
});

test('studio: demo preview cycles all 8 real handoffs and resets cleanly back to real tasks without mutation', () => {
  const { container } = makeFakeDoc();
  const now = 1_800_000_000;
  const realTasks = Object.freeze([
    Object.freeze({
      id: 'real-1', project: 'tt', title: '真實開發任務', state: 'running', priority: 1, segment: 'dev',
      last_at: now - 90, next_action: '實作核心功能', last_action: '',
    }),
  ]);
  const demoList = buildDemoTasks(now, 0);
  const demoStages = new Set(demoList.map(classifyStage));
  for (const s of ['spec', 'dev', 'test', 'review', 'deploy', 'decision', 'queue', 'done']) {
    assert.ok(demoStages.has(s), `demo tasks missing stage ${s}`);
  }
  // Verify every consecutive step 0..7 generates at least one real task handoff transition!
  let prevMap = new Map();
  let sawRework = false;
  let sawDeployHandoff = false;
  let sawShipFromDeploy = false;
  let sawShipFastSkip = false;
  for (let step = 0; step < DEMO_STEP_COUNT; step += 1) {
    const stepTasks = buildDemoTasks(now + step * 4, step);
    const active = stepTasks
      .map(t => ({ task: t, stage: classifyStage(t) }))
      .filter(it => ['spec', 'dev', 'test', 'review', 'deploy', 'decision', 'blocked'].includes(it.stage));
    const projects = [...new Set(stepTasks.map(t => t.project))].filter(p => !NON_DEV_LINE_PROJECTS.has(p)).sort();
    const lay = computeStageLayout(active, { projects, excludeProjects: NON_DEV_LINE_PROJECTS });
    const diff = diffTaskTransitions(prevMap, active, stepTasks, lay, { hydrated: step > 0 });
    if (step === 0) {
      assert.equal(diff.transitions.length, 0);
    } else {
      assert.ok(diff.transitions.length >= 1, `demo step ${step} emitted no real transition`);
      if (diff.transitions.some(t => t.rework && t.dir === -1)) sawRework = true;
      if (diff.transitions.some(t => t.fromBay === 3 && t.toBay === 4 && t.toStage === 'deploy')) sawDeployHandoff = true;
      if (diff.transitions.some(t => t.fromBay === 4 && t.toBay === 5 && t.toStage === 'done')) sawShipFromDeploy = true;
      if (diff.transitions.some(t => t.fromBay === 3 && t.toBay === 5 && t.toStage === 'done')) sawShipFastSkip = true;
    }
    prevMap = diff.nextMap;
  }
  assert.equal(sawRework, true);
  assert.equal(sawDeployHandoff, true);
  assert.equal(sawShipFromDeploy, true);
  assert.equal(sawShipFastSkip, true);

  const toggleLog = [];
  const liveRoot = renderStudio(container, realTasks, { demo: false }, {
    onToggleDemo: next => toggleLog.push(next),
  }, now);
  assert.equal(liveRoot.findAll(n => n.className.startsWith('st-station ')).length, 1);
  assert.equal(liveRoot.findAll(n => n.className === 'st-demo-ribbon').length, 0);
  const toggleBtn = liveRoot.findAll(n => n.dataset && n.dataset.demoToggle === '1')[0];
  assert.ok(toggleBtn);
  toggleBtn.click();
  assert.deepEqual(toggleLog, [true]);

  // Render with demo=true: 7 active demo workstations + ribbon + org-true pins
  // (1 Disp + 1 Cmd + 5 product project bots + 1 Arch + 1 SRE + 1 Ship = 10; 'ops' & 'sre' do not take a dev desk!)
  const demoRoot = renderStudio(container, realTasks, { demo: true, demoStep: 0 }, {
    onToggleDemo: next => toggleLog.push(next),
  }, now);
  assert.equal(demoRoot.findAll(n => n.className.startsWith('st-station ')).length, 7);
  assert.equal(demoRoot.findAll(n => n.className === 'st-demo-ribbon').length, 1);
  assert.equal(demoRoot.findAll(n => n.className.startsWith('st-pin ')).length, 10);
  const backBtn = demoRoot.findAll(n => n.className === 'st-demo-back')[0];
  assert.ok(backBtn);
  backBtn.click();
  assert.deepEqual(toggleLog, [true, false]);

  // Switching back to real tasks cleanly resets history (0 bogus transit crates!)
  const backRoot = renderStudio(container, realTasks, { demo: false }, {}, now);
  assert.equal(backRoot.findAll(n => n.className.startsWith('st-station ')).length, 1);
  assert.equal(backRoot.findAll(n => n.className === 'st-transit-tag').length, 0);
  assert.equal(realTasks.length, 1);
  assert.equal(realTasks[0].id, 'real-1');
  destroyStudio(container);
});

test('studio: live sensing classifies stalled/ci_failed to alert, ready+starved to queue on Shelf 1, live to work stage', () => {
  // Future arrow guardrail must still hold with live_state='live'
  assert.equal(classifyStage({
    state: 'running', live_state: 'live', live_worker: 'beta-ctx-pr-a',
    next_action: '實作 PR-A → CI 綠燈 → 非作者審',
  }), 'dev');
  assert.equal(classifyStage({
    state: 'running', live_state: 'live', live_worker: 'tt-qa-1',
    next_action: '執行回歸測試 → 獨立審查',
  }), 'test');
  assert.equal(classifyStage({
    state: 'review', live_state: 'live', live_worker: 'tt-rev-1', pr_ci: 'pass',
    next_action: '獨立審查中',
  }), 'review');

  // Stalled / CI fail / merge conflict map to 'alert'; ready+starved stays 'queue' on Shelf 1!
  assert.equal(classifyStage({ state: 'running', live_state: 'stalled', stall_reason: 'no_active_worker' }), 'alert');
  assert.equal(classifyStage({ state: 'ready', live_state: 'starved', stall_reason: 'starved_project_idle' }), 'queue');
  assert.equal(classifyStage({ state: 'running', live_state: 'live', pr_ci: 'fail' }), 'alert');
  assert.equal(classifyStage({ state: 'review', live_state: 'idle', pr_ci: 'conflict' }), 'alert');

  // Queued and waiting stay calmly in queue (never alert)
  assert.equal(classifyStage({
    state: 'waiting', live_state: 'queued', unmet_deps: ['beta-ctx-pr-a'], next_action: '等待前置 PR-A 合併',
  }), 'queue');
  assert.equal(classifyStage({
    state: 'ready', live_state: 'queued', unmet_deps: ['beta-ctx-pr-a'],
  }), 'queue');
  assert.equal(classifyStage({ state: 'waiting', live_state: 'waiting' }), 'queue');

  // Closed stays done even with stale live_state
  assert.equal(classifyStage({ state: 'closed', live_state: 'stalled', pr_ci: 'fail' }), 'done');

  // Render check: LIVE worker badge, alert stall reason + nudge button, queued dep badge
  const { container } = makeFakeDoc();
  const now = 1_800_000_000;
  const nudged = [];
  const opened = [];
  const tasks = [
    {
      id: 'beta-ctx-pr-a', project: 'beta', title: '實作感知核心', state: 'running', priority: 1, segment: 'dev',
      live_state: 'live', live_worker: 'beta-rev-pr353', live_seen_at: now - 10, stall_reason: 'none', pr_ci: 'pass',
      idle_mins: 2, unmet_deps: [], last_at: now - 120, next_action: '實作 PR-A → CI 綠燈', last_action: '',
    },
    {
      id: 'alpha-stalled-1', project: 'alpha', title: '卡死測試任務', state: 'running', priority: 0, segment: 'dev',
      live_state: 'stalled', live_worker: null, live_seen_at: null, stall_reason: 'ci_failed', pr_ci: 'fail',
      idle_mins: 45, unmet_deps: [], last_at: now - 2700, next_action: '修復紅燈測試', last_action: '',
    },
    {
      id: 'beta-ctx-pr-b', project: 'beta', title: '等前置的後繼任務', state: 'waiting', priority: 1, segment: 'dev',
      live_state: 'queued', live_worker: null, live_seen_at: null, stall_reason: 'none', pr_ci: null,
      idle_mins: 15, unmet_deps: ['beta-ctx-pr-a'], last_at: now - 900, next_action: '等待 PR-A 合併', last_action: '',
    },
  ];
  const root = renderStudio(container, tasks, { nudgedIds: new Set() }, {
    onOpenTask: id => opened.push(id),
    onNudgeTask: task => nudged.push(task.id),
  }, now);

  assert.ok(root.findAll(n => n.className === 'st-live-chip' && n.textContent.includes('LIVE · beta-rev-pr353')).length === 1);
  const alertStrip = root.findAll(n => n.className.includes('st-sense-alert'))[0];
  assert.ok(alertStrip);
  assert.match(alertStrip.textContent, /CI 失敗/);
  const nudgeBtn = root.findAll(n => n.dataset && n.dataset.nudgeTask === 'alpha-stalled-1')[0];
  assert.ok(nudgeBtn);
  nudgeBtn.click();
  assert.deepEqual(nudged, ['alpha-stalled-1']);
  const depTag = root.findAll(n => n.className === 'st-q-dep')[0];
  assert.ok(depTag);
  assert.match(depTag.textContent, /等前置 beta-ctx-pr-a/);
  const alertLayout = computeStageLayout([
    { task: tasks[0], stage: 'dev' },
    { task: tasks[1], stage: 'alert' },
  ], { isDark: true });
  const alertAgent = alertLayout.agents.find(a => a.id === 'alpha-stalled-1');
  assert.ok(alertAgent && alertAgent.isAlert);
  assert.equal(alertAgent.bayIndex, 3);
  assert.equal(alertLayout.bays[3].hasAlert, true);
  destroyStudio(container);
});

test('studio-scene: classifyShelfForTask, computeShelfLayout (5 shelves, zero bot overlap, lock badges) & shelf-origin launches', () => {
  // 1) Pure shelf routing
  assert.equal(classifyShelfForTask({ id: 'd0', state: 'draft', segment: 'spec' }, 'queue'), 0);
  assert.equal(classifyShelfForTask({ id: 's0', state: 'ready', segment: 'spec' }, 'queue'), 0);
  assert.equal(classifyShelfForTask({ id: 's1', state: 'running', segment: 'spec' }, 'spec'), 0);
  assert.equal(classifyShelfForTask({ id: 'q1', state: 'ready', segment: 'dev' }, 'queue'), 1);
  assert.equal(classifyShelfForTask({ id: 'q2', state: 'waiting', segment: 'dev', unmet_deps: ['p0'], next_action: '等待前置回歸測試完成' }, 'queue'), 1);
  assert.equal(classifyShelfForTask({ id: 't1', state: 'ready', segment: 'dev', next_action: '回歸測試與煙霧驗證' }, 'queue'), 2);
  assert.equal(classifyShelfForTask({ id: 't2', state: 'running', segment: 'dev' }, 'test'), 2);
  assert.equal(classifyShelfForTask({ id: 'r1', state: 'review', segment: 'ship' }, 'review'), 3);
  assert.equal(classifyShelfForTask({ id: 'r2', state: 'ready', segment: 'ship', next_action: '獨立審查 PR' }, 'queue'), 3);
  assert.equal(classifyShelfForTask({ id: 'c1', state: 'closed', segment: 'ship' }, 'done'), null);

  // 2) Full layout with 8 projects + all 4 shelves populated -> exact bounds + zero 2D overlap with ANY bot!
  const projects = ['alpha', 'beta', 'gamma', 'delta', 'tt', 'ops', 'p7', 'p8'];
  const allTasks = [
    // Active tasks (primary + overflow for Commander & Architect!)
    { id: 'spec-1', project: 'delta', title: '主規格', state: 'running', priority: 1, segment: 'spec' },
    { id: 'spec-2', project: 'tt', title: '溢位規格', state: 'running', priority: 2, segment: 'spec' },
    { id: 'dev-1', project: 'alpha', title: '主開發', state: 'running', priority: 1, segment: 'dev' },
    { id: 'test-1', project: 'gamma', title: '主測試', state: 'running', priority: 1, segment: 'dev', next_action: '回歸測試中' },
    { id: 'rev-1', project: 'tt', title: '主審查', state: 'review', priority: 0, segment: 'ship' },
    { id: 'rev-2', project: 'alpha', title: '溢位審查 PR', state: 'review', priority: 1, segment: 'ship' },
    // Queued tasks targeting each shelf
    { id: 'draft-1', project: 'ops', title: '草稿任務', state: 'draft', priority: 2, segment: 'spec' },
    { id: 'q-dev-ok', project: 'beta', title: '可立即開發', state: 'ready', priority: 1, segment: 'dev' },
    { id: 'q-dev-lock', project: 'gamma', title: '受前置鎖定', state: 'waiting', priority: 2, segment: 'dev', unmet_deps: ['dev-1'] },
    { id: 'q-test-1', project: 'alpha', title: '待測試腳本', state: 'ready', priority: 1, segment: 'dev', next_action: '回歸測試與壓測' },
    { id: 'q-rev-1', project: 'delta', title: '待審核 PR', state: 'ready', priority: 2, segment: 'ship', next_action: '獨立審查核心模組' },
  ];
  const activeItems = [
    { task: allTasks[0], stage: 'spec' },
    { task: allTasks[1], stage: 'spec' },
    { task: allTasks[2], stage: 'dev' },
    { task: allTasks[3], stage: 'test' },
    { task: allTasks[4], stage: 'review' },
    { task: allTasks[5], stage: 'review' },
  ];
  const stageLay = computeStageLayout(activeItems, { isDark: false, projects, allTasks });
  const shelves = computeShelfLayout(allTasks, activeItems, { isDark: false, projects, layout: stageLay });

  assert.equal(shelves.length, 5);
  assert.deepEqual(shelves.map(s => [s.x, s.w, s.y, s.h]), [
    [2, 16, 88, 44],
    [60, 16, 88, 44],
    [188, 16, 88, 44],
    [258, 16, 88, 44],
    [330, 16, 88, 44],
  ]);
  // Shelf 0: spec-2 (overflow) + draft-1
  assert.deepEqual(shelves[0].tasks.map(t => t.id).sort(), ['draft-1', 'spec-2']);
  // Shelf 1: q-dev-ok (ready) + q-dev-lock (locked!)
  assert.deepEqual(shelves[1].tasks.map(t => t.id), ['q-dev-ok', 'q-dev-lock']);
  assert.equal(shelves[1].crates.find(c => c.taskId === 'q-dev-lock').locked, true);
  assert.equal(shelves[1].crates.find(c => c.taskId === 'q-dev-ok').ready, true);
  // Shelf 2: q-test-1
  assert.deepEqual(shelves[2].tasks.map(t => t.id), ['q-test-1']);
  // Shelf 3: rev-2 (overflow) + q-rev-1
  assert.deepEqual(shelves[3].tasks.map(t => t.id), ['rev-2', 'q-rev-1']);

  // Verify ZERO 2D overlap between ANY shelf and ANY bot even at max 8-project 2-row density!
  for (const sh of shelves) {
    for (const a of stageLay.agents) {
      const horizOverlap = sh.x < a.x + a.w && a.x < sh.x + sh.w;
      const vertOverlap = sh.y < a.y + a.h && a.y < sh.y + sh.h;
      assert.ok(!(horizOverlap && vertOverlap), `shelf ${sh.index} overlaps agent ${a.id}`);
    }
  }
  assert.equal(hitTestShelves(shelves, SHELVES[1].cx, 100)?.index, 1);
  assert.equal(hitTestShelves(shelves, 150, 100), null);

  // 3) Shelf-origin crate launch: moving q-dev-ok off Shelf 1 onto Bay 1 launches from SHELVES[1].cx!
  const h0 = diffTaskTransitions(new Map(), activeItems, allTasks, stageLay, { hydrated: false, shelves });
  const nextAll = allTasks.map(t => (t.id === 'q-dev-ok' ? { ...t, state: 'running' } : t));
  const nextActive = [...activeItems, { task: nextAll.find(t => t.id === 'q-dev-ok'), stage: 'dev' }];
  const nextLay = computeStageLayout(nextActive, { isDark: false, projects, allTasks: nextAll });
  const nextShelves = computeShelfLayout(nextAll, nextActive, { isDark: false, projects, layout: nextLay });
  const h1 = diffTaskTransitions(h0.nextMap, nextActive, nextAll, nextLay, { hydrated: true, nextCrateSeq: 1, shelves: nextShelves });
  const launch = h1.transitions.find(tr => tr.taskId === 'q-dev-ok');
  assert.ok(launch, 'expected shelf-to-belt transition for q-dev-ok');
  assert.equal(launch.fromShelf, 1);
  assert.equal(launch.startX, SHELVES[1].cx);
  assert.equal(launch.phase, 'dropping');
  assert.equal(launch.toBay, 1);
});

test('studio: shelf inspector popover, quick dispatch bar, ticker, theater mode, card controls & opt-in SFX', () => {
  const { container } = makeFakeDoc();
  const now = 1_800_000_000;
  const promoted = [];
  const nudged = [];
  const paused = [];
  const opened = [];
  const sample = [
    { id: 't-run', project: 'alpha', title: '進行中開發任務', state: 'running', priority: 1, segment: 'dev', last_at: now - 120, next_action: '實作核心功能' },
    { id: 't-q-p2', project: 'beta', title: '待開發排隊項目', state: 'ready', priority: 2, segment: 'dev', last_at: now - 900, next_action: '可立即開發' },
    { id: 't-q-p0', project: 'tt', title: '緊急已升 P0 項目', state: 'ready', priority: 0, segment: 'dev', last_at: now - 600, next_action: '緊急排隊' },
  ];
  const events = [
    { id: 1, task_id: 't-run', project: 'alpha', title: '進行中開發任務', kind: 'dispatch', happened_at: now - 60, summary: '' },
  ];
  const root = renderStudio(container, sample, { events, openShelf: 2, dispatchOpen: true, theater: true }, {
    onPromoteP0: t => promoted.push(t.id),
    onNudgeTask: t => nudged.push(t.id),
    onTogglePause: t => paused.push(t.id),
    onOpenTask: id => opened.push(id),
  }, now);

  // Shelf pin rendered & popover open for Shelf 1
  assert.ok(root.findAll(n => n.className.includes('st-shelf-pin')).length >= 1);
  const pop = root.findAll(n => n.className.includes('st-shelf-popover'))[0];
  assert.ok(pop && !pop.hidden);
  // P0 item hides 升 P0 button; P2 item shows 升 P0 button
  assert.equal(pop.findAll(n => n.dataset && n.dataset.shelfPromote === 't-q-p0').length, 0);
  const p0Btn = pop.findAll(n => n.dataset && n.dataset.shelfPromote === 't-q-p2')[0];
  assert.ok(p0Btn);
  p0Btn.click();
  assert.deepEqual(promoted, ['t-q-p2']);
  const wakeBtn = pop.findAll(n => n.dataset && n.dataset.shelfWake === 't-q-p2')[0];
  assert.ok(wakeBtn);
  wakeBtn.click();
  assert.deepEqual(nudged, ['t-q-p2']);

  // Card quick controls (催辦 / 暫停 / 詳情)
  const cardPause = root.findAll(n => n.dataset && n.dataset.cardPause === 't-run')[0];
  assert.ok(cardPause);
  cardPause.click();
  assert.deepEqual(paused, ['t-run']);

  // Quick dispatch bar & Live Event Ticker & Theater mode
  const dispBar = root.findAll(n => n.id === 'studioDispatchBar')[0];
  assert.ok(dispBar && !dispBar.hidden);
  const tickerLink = root.findAll(n => n.dataset && n.dataset.tickerTask === 't-run')[0];
  assert.ok(tickerLink);
  tickerLink.click();
  assert.deepEqual(opened, ['t-run']);
  assert.ok(root.className.includes('st-theater'));

  // Opt-in SFX strictly defaults OFF and persists in storage
  const storage = new Storage();
  assert.equal(loadSfxPref(storage), false);
  saveSfxPref(true, storage);
  assert.equal(storage.getItem(SFX_STORAGE_KEY), 'on');
  assert.equal(loadSfxPref(storage), true);
  destroyStudio(container);
});

test('studio: clean dev-line roster excludes archived & ops, sorts active-first, and keeps overflow in Bay 1 header', () => {
  const { container } = makeFakeDoc();
  const now = 1_800_000_000;
  const tasks = [
    // Active running project (alphabetically late 'zeta' must still rank FIRST!)
    { id: 'z-1', project: 'zeta', title: '開發核心引擎', state: 'running', priority: 1, segment: 'dev', last_at: now - 60, next_action: '實作核心' },
    // Queued open project
    { id: 'b-1', project: 'beta', title: '待開發功能', state: 'ready', priority: 2, segment: 'dev', last_at: now - 300, next_action: '可派工' },
    // Idle recent project (closed 2 days ago -> kept in Bay 1)
    { id: 'a-1', project: 'alpha', title: '近期交付項', state: 'closed', priority: 2, segment: 'ship', last_at: now - 2 * 86400, next_action: '' },
    // Idle stale project (closed 60 days ago -> excluded from Bay 1!)
    { id: 's-1', project: 'stale-proj', title: '久遠交付項', state: 'closed', priority: 2, segment: 'ship', last_at: now - 60 * 86400, next_action: '' },
    // Archived tool with 0 open tasks -> excluded from BOTH Bay 1 AND filter chips!
    { id: 'r-1', project: 'retired-tool', title: '舊工具收尾', state: 'closed', priority: 2, segment: 'ship', last_at: now - 86400, next_action: '' },
    // Archived tool that STILL has an open task -> kept so work is never dropped!
    { id: 'l-1', project: 'legacy-open', title: '待收尾遺留項', state: 'ready', priority: 2, segment: 'dev', last_at: now - 500, next_action: '收尾' },
    // Infra/ops project -> excluded from Bay 1 resident desks, stays in filter chips & Bay 3 Architect!
    { id: 'o-1', project: 'ops', title: '系統發布核准', state: 'decision', priority: 0, segment: 'ship', last_at: now - 120, next_action: '等待核准' },
  ];

  assert.equal(NON_DEV_LINE_PROJECTS.has('ops'), true);
  const { devLineProjects, filterProjects } = buildStudioProjectRosters(tasks, {
    archivedProjects: ['retired-tool', 'legacy-open'],
    activeWorkers: [{ project: 'live-nova', worktree: 'nova-wt-1' }],
    nowSec: now,
  });

  // Active running/live first (live-nova, zeta), then queued open (beta, legacy-open), then idle recent (alpha)
  assert.deepEqual(devLineProjects, ['live-nova', 'zeta', 'beta', 'legacy-open', 'alpha']);
  assert.equal(devLineProjects.includes('ops'), false);
  assert.equal(devLineProjects.includes('retired-tool'), false);
  assert.equal(devLineProjects.includes('stale-proj'), false);

  // Filter chips strip excludes retired-tool (archived with 0 open tasks), keeps ops & legacy-open
  assert.equal(filterProjects.includes('retired-tool'), false);
  assert.equal(filterProjects.includes('ops'), true);
  assert.equal(filterProjects.includes('legacy-open'), true);

  // 9 active/recent projects -> Bay 1 header renders interactive 1F/2F floor switcher, ZERO .st-pin-overflow over canvas!
  const nineTasks = Array.from({ length: 9 }, (_, i) => ({
    id: `p${i + 1}-t1`,
    project: `proj-${i + 1}`,
    title: `專案 ${i + 1} 待開發`,
    state: i === 0 ? 'running' : 'ready',
    priority: 1,
    segment: 'dev',
    last_at: now - (i + 1) * 60,
    next_action: i === 0 ? '開發實作' : '可派工',
  }));
  const root = renderStudio(container, nineTasks, { archivedProjects: ['retired-tool'] }, {}, now);
  assert.equal(root.findAll(n => n.className.includes('st-pin-overflow')).length, 0);
  const bay1Head = root.findAll(n => n.dataset && n.dataset.bayKey === 'dev')[0];
  assert.ok(bay1Head);
  const switcher = bay1Head.findAll(n => n.dataset && n.dataset.floorSwitcher === '1')[0];
  assert.ok(switcher);
  const floorLbl = switcher.findAll(n => n.dataset && n.dataset.floorAction === 'cycle')[0];
  assert.ok(floorLbl && floorLbl.textContent === '1F/2F');
  destroyStudio(container);
});

test('studio-scene: Bay 1 bot X slots stay cleanly inside [88, 184] and pin Y separates cleanly from shelves', () => {
  for (let count = 1; count <= 8; count += 1) {
    const projs = Array.from({ length: count }, (_, i) => `p${i + 1}`);
    const lay = computeStageLayout([], { isDark: false, projects: projs });
    const bay1Bots = lay.agents.filter(a => a.bayIndex === 1);
    assert.equal(bay1Bots.length, count);
    // Index 0 always gets a prime front-row seat (row === 1)
    assert.equal(bay1Bots[0].row, 1, `count=${count}: first project must sit in front row`);
    for (const bot of bay1Bots) {
      assert.ok(bot.cx >= 88 && bot.cx <= 184, `count=${count}: bot ${bot.project} cx=${bot.cx} outside [88,184]`);
      // Generous clearance from Shelf 1 (x=60..76, pinX=68) and Shelf 2 (x=188..204, pinX=196)
      assert.ok(bot.x >= 80 && bot.x + bot.w <= 186, `count=${count}: bot ${bot.project} box [${bot.x},${bot.x + bot.w}] too close to shelves`);
      // Clean vertical separation from shelf pins (SHELVES[*].pinY === 78)
      for (const sh of SHELVES) {
        assert.ok(Math.abs(bot.pinY - sh.pinY) >= 8, `count=${count}: bot pinY=${bot.pinY} too close to shelf pinY=${sh.pinY}`);
      }
    }
  }
});

test('studio: live multi-worker concurrency (×2 badge, worktree list, live-only motion) & starved ready tasks on Shelf 1', () => {
  const { container } = makeFakeDoc();
  const now = 1_800_000_000;
  const tasks = [
    {
      id: 'alpha-420-pr1', project: 'alpha', title: '平行實作核心模組 PR1', state: 'running', priority: 1, segment: 'dev',
      live_state: 'live', live_worker: 'alpha-item420-pr1-agy', live_seen_at: now - 10,
      last_at: now - 300, next_action: '實作核心模組 → 回歸測試', last_action: '',
    },
    {
      id: 'beta-starved-1', project: 'beta', title: '待開工任務 A', state: 'ready', priority: 1, segment: 'dev',
      live_state: 'starved', stall_reason: 'starved_project_idle', idle_mins: 45,
      last_at: now - 2700, next_action: '可立即派工', last_action: '',
    },
    {
      id: 'beta-starved-2', project: 'beta', title: '待開工任務 B', state: 'ready', priority: 2, segment: 'dev',
      live_state: 'starved', stall_reason: 'starved_project_idle', idle_mins: 60,
      last_at: now - 3600, next_action: '可立即派工', last_action: '',
    },
    {
      id: 'tt-done-recent', project: 'tt', title: '近期交付完成', state: 'closed', priority: 2, segment: 'ship',
      last_at: now - 3600, next_action: '', last_action: '已合併',
    },
  ];
  const senseData = {
    last_sense_at: now - 5,
    active_workers_count: 3,
    active_workers: [
      { project: 'alpha', worktree: 'alpha-item420-pr1-agy', task_id: 'alpha-420-pr1' },
      { project: 'alpha', worktree: 'alpha-item420-pr3-agy' },
      { project: 'nova', worktree: 'nova-bootstrap-wt' },
    ],
  };

  // 1) groupActiveWorkersByProject groups 2 alpha workers + 1 live-only nova worker
  const grouped = groupActiveWorkersByProject(senseData.active_workers, tasks);
  assert.equal(grouped.get('alpha').length, 2);
  assert.equal(grouped.get('nova').length, 1);

  // 2) Layout check: alpha has workerCount=2; nova animates as working without a running task; beta has NO false alert!
  const activeItems = [{ task: tasks[0], stage: classifyStage(tasks[0]) }];
  assert.equal(classifyStage(tasks[1]), 'queue');
  assert.equal(classifyStage(tasks[2]), 'queue');
  const lay = computeStageLayout(activeItems, {
    isDark: false,
    projects: ['alpha', 'nova', 'beta', 'tt'],
    allTasks: tasks,
    activeWorkers: senseData.active_workers,
  });
  const alphaBot = lay.agents.find(a => a.project === 'alpha');
  assert.equal(alphaBot.workerCount, 2);
  assert.deepEqual(alphaBot.liveWorkers.map(w => w.label), ['alpha-item420-pr1-agy', 'alpha-item420-pr3-agy']);
  const novaBot = lay.agents.find(a => a.project === 'nova');
  assert.equal(novaBot.status, 'working');
  assert.equal(novaBot.stage, 'dev');
  assert.equal(novaBot.isLiveOnly, true);
  assert.equal(novaBot.workerCount, 1);
  assert.equal(lay.bays[1].hasAlert, false);

  // 3) Render check: alpha nameplate shows ×2, workstation card & hover popover list BOTH worktrees,
  //    ONLY 1 active workstation card (alpha), 2 beta starved tasks sit on Shelf 2 with amber '待開工' badge!
  const root = renderStudio(container, tasks, { senseData, openShelf: 2 }, {}, now);
  const stations = root.findAll(n => n.className.startsWith('st-station '));
  assert.equal(stations.length, 1);
  assert.equal(stations[0].dataset.id, 'alpha-420-pr1');
  assert.ok(stations[0].textContent.includes('alpha-item420-pr1-agy'));
  assert.ok(stations[0].textContent.includes('alpha-item420-pr3-agy'));

  const alphaPin = root.findAll(n => n.dataset && n.dataset.agentId === 'alpha-420-pr1')[0];
  assert.ok(alphaPin);
  assert.ok(alphaPin.findAll(n => n.className === 'st-pin-multi' && n.textContent === '×2').length === 1);

  // Nova live-only pin (unlinked, no stage keyword) is NOT standby and says 進行中 (not 開發中)
  const novaPin = root.findAll(n => n.dataset && n.dataset.agentId === 'proj:nova')[0];
  assert.ok(novaPin && !novaPin.className.includes('is-standby'));
  assert.ok(novaPin.textContent.includes('進行中'));
  assert.ok(!novaPin.textContent.includes('開發'));

  // Shelf 1 popover holds both beta starved tasks with amber 待開工 badge & ZERO red siren in Bay 1 header
  const pop = root.findAll(n => n.className.includes('st-shelf-popover'))[0];
  assert.ok(pop && !pop.hidden);
  assert.equal(pop.findAll(n => n.className === 'st-starved-badge' && n.textContent === '待開工').length, 2);
  const bay1Head = root.findAll(n => n.dataset && n.dataset.bayKey === 'dev')[0];
  assert.equal(bay1Head.findAll(n => n.className === 'st-bay-alert-dot').length, 0);

  // Close shelf popover, then hover alpha pin -> hover card opens and lists BOTH live worktrees!
  const closePopBtn = pop.findAll(n => n.className === 'st-spop-close')[0];
  assert.ok(closePopBtn);
  closePopBtn.click();
  assert.equal(pop.hidden, true);
  (alphaPin.listeners.mouseenter || []).forEach(fn => fn());
  const hoverCard = root.findAll(n => n.className.includes('st-hover-card'))[0];
  assert.ok(hoverCard && !hoverCard.hidden);
  assert.ok(hoverCard.textContent.includes('alpha-item420-pr1-agy'));
  assert.ok(hoverCard.textContent.includes('alpha-item420-pr3-agy'));

  // Queue deck also shows amber 待開工 badge for starved ready tasks
  const qDeck = root.findAll(n => n.id === 'studioQueueDeck')[0];
  assert.equal(qDeck.findAll(n => n.className === 'st-q-starved' && n.textContent === '待開工').length, 2);
  destroyStudio(container);
});

test('studio: employee command card, one-click state transitions, shelf/card buttons, and roster modal', async () => {
  const { doc, container } = makeFakeDoc();
  doc.listeners = {};
  doc.addEventListener = (n, fn) => { (doc.listeners[n] ||= []).push(fn); };
  doc.removeEventListener = (n, fn) => { doc.listeners[n] = (doc.listeners[n] || []).filter(f => f !== fn); };
  const now = 1_800_000_000;
  const projectMeta = {
    alpha: { id: 'alpha', label: '核心引擎', description: '核心服務', archived: false },
    beta: { id: 'beta', label: 'beta', description: '', archived: false },
    gamma: { id: 'gamma', label: '新進線', description: '', archived: false },
    delta: { id: 'delta', label: '舊工具', description: '', archived: true },
  };
  const tasks = [
    { id: 'alpha-run', project: 'alpha', title: '開發核心管線', state: 'running', priority: 1, segment: 'dev', last_at: now - 60, next_action: '實作核心' },
    { id: 'alpha-ready', project: 'alpha', title: '待開發功能', state: 'ready', priority: 2, segment: 'dev', last_at: now - 120, next_action: '可派工' },
    { id: 'alpha-wait', project: 'alpha', title: '等待前置項', state: 'waiting', priority: 2, segment: 'dev', last_at: now - 180, next_action: '等待前置' },
    { id: 'alpha-rev', project: 'alpha', title: '審查收斂項', state: 'review', priority: 1, segment: 'ship', last_at: now - 90, next_action: '獨立審查' },
    { id: 'beta-ready', project: 'beta', title: '乙線待開工', state: 'ready', priority: 2, segment: 'dev', last_at: now - 240, next_action: '可派工' },
    { id: 'delta-open', project: 'delta', title: '封存專案未結項', state: 'ready', priority: 3, segment: 'dev', last_at: now - 300, next_action: '收尾' },
  ];

  // 1) projectMeta roster: 0-task gamma appears on Bay 1; explicitly archived delta is removed from Bay 1
  assert.equal(projectDisplayName('alpha', projectMeta), '核心引擎');
  assert.equal(projectDisplayName('beta', projectMeta), 'beta');
  const rosters = buildStudioProjectRosters(tasks, {
    archivedProjects: ['delta'],
    projectMeta,
    activeWorkers: [{ project: 'alpha', worktree: 'alpha-wt-1' }, { project: 'alpha', worktree: 'alpha-wt-2' }],
    nowSec: now,
  });
  assert.deepEqual(rosters.devLineProjects, ['alpha', 'beta', 'gamma']);
  assert.equal(rosters.devLineProjects.includes('delta'), false);

  const transitions = [];
  const projectUpdates = [];
  let selectedEmp = null;
  let dispatchState = null;
  let rosterState = false;
  let stageFilter = null;

  const root = renderStudio(container, tasks, {
    projectMeta,
    archivedProjects: ['delta'],
    senseData: { active_workers: [{ project: 'alpha', worktree: 'alpha-wt-1' }, { project: 'alpha', worktree: 'alpha-wt-2' }] },
    openShelf: 2,
  }, {
    onSelectEmp: p => { selectedEmp = p; },
    onToggleDispatch: (open, stage, proj) => { dispatchState = { open, stage, proj }; },
    onToggleRoster: open => { rosterState = open; },
    onFilterStage: st => { stageFilter = st; },
    onTaskState: (t, nextState) => { transitions.push([t.id, nextState]); },
    onUpdateProject: async payload => { projectUpdates.push(payload); return { ok: true, project: payload }; },
  }, now);

  // 2) Shelf popover has one-click state buttons (改待命 / 放上貨架 / 交付)
  const shelfPop = root.findAll(n => n.className.includes('st-shelf-popover'))[0];
  assert.ok(shelfPop && !shelfPop.hidden);
  const shelfWaitBtn = shelfPop.findAll(n => n.dataset && n.dataset.shelfState === 'waiting' && n.dataset.taskId === 'alpha-ready')[0];
  const shelfReadyBtn = shelfPop.findAll(n => n.dataset && n.dataset.shelfState === 'ready' && n.dataset.taskId === 'alpha-wait')[0];
  const shelfCloseBtn = shelfPop.findAll(n => n.dataset && n.dataset.shelfState === 'closed' && n.dataset.taskId === 'alpha-ready')[0];
  assert.ok(shelfWaitBtn && shelfReadyBtn && shelfCloseBtn);
  shelfWaitBtn.click();
  shelfReadyBtn.click();
  shelfCloseBtn.click();
  assert.deepEqual(transitions, [['alpha-ready', 'waiting'], ['alpha-wait', 'ready'], ['alpha-ready', 'closed']]);

  // 3) Workstation card has compact 送審查 & 標記交付 buttons
  const station = root.findAll(n => n.className.startsWith('st-station ') && n.dataset.id === 'alpha-run')[0];
  assert.ok(station);
  const cardReviewBtn = station.findAll(n => n.dataset && n.dataset.cardReview === 'alpha-run')[0];
  const cardCloseBtn = station.findAll(n => n.dataset && n.dataset.cardClose === 'alpha-run')[0];
  assert.ok(cardReviewBtn && cardCloseBtn);
  cardReviewBtn.click();
  cardCloseBtn.click();
  assert.deepEqual(transitions.slice(-2), [['alpha-run', 'review'], ['alpha-run', 'closed']]);

  // 4) Clicking Bay 1 working employee pin opens .st-emp-popover AND closes shelf popover!
  const alphaPin = root.findAll(n => n.dataset && n.dataset.project === 'alpha' && n.className.includes('is-bay1'))[0];
  assert.ok(alphaPin);
  assert.ok(alphaPin.textContent.includes('核心引擎'));
  alphaPin.click();
  assert.equal(selectedEmp, 'alpha');
  assert.equal(shelfPop.hidden, true);
  const empPop = root.findAll(n => n.className.includes('st-emp-popover'))[0];
  assert.ok(empPop && !empPop.hidden);
  assert.ok(empPop.textContent.includes('核心引擎'));
  assert.ok(empPop.textContent.includes('alpha'));
  assert.ok(empPop.textContent.includes('開發中 ×2'));
  assert.ok(empPop.textContent.includes('alpha-wt-1'));
  assert.ok(empPop.textContent.includes('alpha-wt-2'));
  assert.equal(empPop.findAll(n => n.className.startsWith('st-emp-task ')).length, 3);
  const handoffSec = empPop.findAll(n => n.className === 'st-emp-handoff')[0];
  assert.ok(handoffSec && handoffSec.textContent.includes('已交棒他站（1）'));
  assert.ok(handoffSec.textContent.includes('05 審查關'));
  assert.ok(handoffSec.textContent.includes('alpha-rev'));
  assert.equal(empPop.findAll(n => n.dataset && n.dataset.taskId === 'alpha-rev' && n.dataset.empState).length, 0);

  // State-specific buttons inside Employee Card (local tasks only)
  const runToRev = empPop.findAll(n => n.dataset && n.dataset.taskId === 'alpha-run' && n.dataset.empState === 'review')[0];
  const waitToReady = empPop.findAll(n => n.dataset && n.dataset.taskId === 'alpha-wait' && n.dataset.empState === 'ready')[0];
  assert.ok(runToRev && waitToReady);
  runToRev.click();
  waitToReady.click();
  assert.deepEqual(transitions.slice(-2), [['alpha-run', 'review'], ['alpha-wait', 'ready']]);

  // Clicking '＋ 派新任務給他' closes employee popover & opens Quick Dispatch Bar pre-selecting 'alpha'
  const empDispatchBtn = empPop.findAll(n => n.dataset && n.dataset.empDispatch === 'alpha')[0];
  assert.ok(empDispatchBtn);
  empDispatchBtn.click();
  assert.equal(empPop.hidden, true);
  assert.deepEqual(dispatchState, { open: true, stage: 'dev', proj: 'alpha' });
  const projInput = root.findAll(n => n.className === 'st-df-proj')[0];
  assert.equal(projInput.value, 'alpha');

  // 5) Clicking standby 0-task Bay 1 employee (gamma) opens employee card and '下班隱藏' sends archived:true
  const gammaPin = root.findAll(n => n.dataset && n.dataset.project === 'gamma' && n.className.includes('is-bay1'))[0];
  assert.ok(gammaPin);
  gammaPin.click();
  assert.equal(selectedEmp, 'gamma');
  assert.ok(!empPop.hidden && empPop.textContent.includes('新進線') && empPop.textContent.includes('待命'));
  const archiveBtn = empPop.findAll(n => n.dataset && n.dataset.empArchive === 'gamma')[0];
  assert.ok(archiveBtn);
  archiveBtn.click();
  await new Promise(r => setImmediate(r));
  assert.equal(empPop.hidden, true);
  assert.deepEqual(projectUpdates.at(-1), { id: 'gamma', archived: true });

  // 6) Bay 0 singleton Commander preserves existing filter click behavior (does NOT open emp popover)
  const cmdPin = root.findAll(n => n.dataset && n.dataset.role === 'commander')[0];
  assert.ok(cmdPin);
  cmdPin.click();
  assert.equal(stageFilter, 'spec');
  assert.equal(empPop.hidden, true);

  // 7) Top '員工名冊' button opens roster modal with active/archived sections, add form, rename, and toggle
  const rosterBtn = root.findAll(n => n.id === 'studioRosterToggle')[0];
  assert.ok(rosterBtn);
  rosterBtn.click();
  assert.equal(rosterState, true);
  const backdrop = root.findAll(n => n.className === 'st-roster-backdrop')[0];
  assert.ok(backdrop && !backdrop.hidden);
  assert.ok(backdrop.textContent.includes('執勤中員工（3）'));
  assert.ok(backdrop.textContent.includes('已封存／下班（1）'));

  // Inline add form rejects reserved 'all' and submits valid slug 'omega'
  const idInput = backdrop.findAll(n => n.className === 'st-rmod-id-input')[0];
  const lblInput = backdrop.findAll(n => n.className === 'st-rmod-new-label')[0];
  const addForm = backdrop.findAll(n => n.className === 'st-rmod-add')[0];
  const errBox = backdrop.findAll(n => n.className === 'st-rmod-err')[0];
  idInput.value = 'all';
  await (addForm.listeners.submit || [])[0]({ preventDefault() {} });
  assert.equal(errBox.hidden, false);

  idInput.value = 'omega';
  lblInput.value = '新產線';
  await (addForm.listeners.submit || [])[0]({ preventDefault() {} });
  assert.equal(errBox.hidden, true);
  assert.deepEqual(projectUpdates.at(-1), { id: 'omega', label: '新產線', create: true });

  // Inline rename & restore button inside Roster modal
  const betaNameInput = backdrop.findAll(n => n.dataset && n.dataset.rosterLabelInput === 'beta')[0];
  const betaSaveBtn = backdrop.findAll(n => n.dataset && n.dataset.rosterSave === 'beta')[0];
  betaNameInput.value = '乙號服務';
  betaSaveBtn.click();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(projectUpdates.at(-1), { id: 'beta', label: '乙號服務' });

  const deltaRestoreBtn = backdrop.findAll(n => n.dataset && n.dataset.rosterToggle === 'delta')[0];
  assert.ok(deltaRestoreBtn && deltaRestoreBtn.textContent === '恢復上班');
  deltaRestoreBtn.click();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(projectUpdates.at(-1), { id: 'delta', archived: false });

  // Escape closes Roster modal
  (doc.listeners.keydown || []).forEach(fn => fn({ key: 'Escape' }));
  assert.equal(backdrop.hidden, true);
  assert.equal(rosterState, false);

  destroyStudio(container);
});

test('live: asset_ver detection on hello/changed/poll, immediate auto-reload when idle, deferred pill when busy', async () => {
  const win = new FakeWindow();
  const doc = { hidden: false, listeners: {}, addEventListener(n, f) { this.listeners[n] = f; }, removeEventListener() {} };
  const seenVers = [];
  const client = createLiveClient({
    EventSourceCtor: FakeSource,
    doc,
    win,
    pollUrl: '/api/events/poll',
    fetchImpl: async (_, opts) => (opts.method === 'HEAD'
      ? { status: 503 }
      : { ok: true, json: async () => ({ changed: true, rev: 'r3', asset_ver: 'ver-poll-003' }) }),
    onAssetVersion: v => seenVers.push(v),
    now: () => 1_000_000,
  });
  client.start();
  FakeSource.last.emit('hello', { rev: 'r1', ts: 1, asset_ver: 'ver-init-001' });
  FakeSource.last.emit('changed', { rev: 'r2', ts: 2, asset_ver: 'ver-init-001' });
  FakeSource.last.emit('changed', { rev: 'r2b', ts: 3, asset_ver: 'ver-next-002' });
  FakeSource.last.onerror();
  await new Promise(r => setImmediate(r));
  await win.timers.at(-1).fn();
  assert.deepEqual(seenVers, ['ver-init-001', 'ver-init-001', 'ver-next-002', 'ver-poll-003']);
  client.stop();

  // Idle path: same version is a no-op; changed version shows notice and reloads once after 800ms.
  const notices = [];
  const pendingStates = [];
  let reloads = 0;
  const timers = [];
  const idleGuard = createAssetReloadGuard({
    isBusy: () => false,
    onNotice: m => notices.push(m),
    onPendingChange: p => pendingStates.push(p),
    reload: () => { reloads += 1; },
    setTimeoutImpl: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeoutImpl: () => {},
  });
  assert.equal(idleGuard.handleAssetVersion('ver-001'), 'initial');
  assert.equal(idleGuard.handleAssetVersion('ver-001'), 'unchanged');
  assert.equal(notices.length, 0);
  assert.equal(reloads, 0);
  assert.equal(idleGuard.handleAssetVersion('ver-002'), 'reloading');
  assert.equal(notices.length, 1);
  assert.equal(notices[0], '偵測到介面更新，正在載入新版…');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, ASSET_RELOAD_DELAY_MS);
  // Duplicate change while reload timer is armed does not double-schedule
  assert.equal(idleGuard.handleAssetVersion('ver-003'), 'reloading');
  assert.equal(timers.length, 1);
  timers[0].fn();
  assert.equal(reloads, 1);

  // Busy path: defers reload, reveals pill, never reloads while busy, then flushes cleanly when idle.
  let busy = true;
  let busyReloads = 0;
  const busyNotices = [];
  const busyPending = [];
  const busyTimers = [];
  const busyGuard = createAssetReloadGuard({
    isBusy: () => busy,
    onNotice: m => busyNotices.push(m),
    onPendingChange: p => busyPending.push(p),
    reload: () => { busyReloads += 1; },
    setTimeoutImpl: (fn, ms) => { busyTimers.push({ fn, ms }); return busyTimers.length; },
    clearTimeoutImpl: () => {},
  });
  busyGuard.handleAssetVersion('v1');
  assert.equal(busyGuard.handleAssetVersion('v2'), 'deferred');
  assert.equal(busyGuard.getState().pendingAssetReload, true);
  assert.deepEqual(busyPending, [true]);
  assert.equal(busyReloads, 0);
  assert.equal(busyGuard.flushIfIdle(), false);
  busy = false;
  assert.equal(busyGuard.flushIfIdle(), true);
  assert.equal(busyNotices.at(-1), '偵測到介面更新，正在載入新版…');
  assert.equal(busyPending.at(-1), false);
  busyTimers[0].fn();
  assert.equal(busyReloads, 1);

  // Direct pill click (applyNow) reloads immediately without waiting 800ms.
  let clickReloads = 0;
  const clickGuard = createAssetReloadGuard({
    isBusy: () => true,
    reload: () => { clickReloads += 1; },
  });
  clickGuard.handleAssetVersion('vA');
  assert.equal(clickGuard.handleAssetVersion('vB'), 'deferred');
  assert.equal(clickGuard.applyNow(), true);
  assert.equal(clickReloads, 1);
  assert.equal(clickGuard.applyNow(), false);
});

test('studio: paginateDevProjects handles 5, 8, 12, 20 projects, active-first 1F seating, cross-floor count, and clamping', () => {
  assert.equal(DEV_FLOOR_SIZE, 8);
  const makeList = n => Array.from({ length: n }, (_, i) => `proj-${String(i + 1).padStart(2, '0')}`);

  const p5 = paginateDevProjects(makeList(5), 0);
  assert.equal(p5.totalFloors, 1);
  assert.equal(p5.floor, 0);
  assert.equal(p5.pageItems.length, 5);
  assert.equal(p5.otherFloorActiveCount, 0);
  assert.equal(p5.floorMeta[0].label, '1F');

  const p8 = paginateDevProjects(makeList(8), 0);
  assert.equal(p8.totalFloors, 1);
  assert.equal(p8.pageItems.length, 8);

  const stats12 = new Map([
    ['proj-01', { liveWorkerCount: 1, activeTaskCount: 1, alertTaskCount: 0 }],
    ['proj-02', { liveWorkerCount: 0, activeTaskCount: 1, alertTaskCount: 0 }],
    ['proj-09', { liveWorkerCount: 0, activeTaskCount: 1, alertTaskCount: 1 }],
  ]);
  const p12f1 = paginateDevProjects(makeList(12), 0, 8, stats12);
  assert.equal(p12f1.totalFloors, 2);
  assert.equal(p12f1.floor, 0);
  assert.deepEqual(p12f1.pageItems, makeList(12).slice(0, 8));
  assert.equal(p12f1.otherFloorActiveCount, 1);
  assert.equal(p12f1.otherFloorAlertCount, 1);
  assert.deepEqual(p12f1.floorMeta.map(m => [m.label, m.count, m.liveCount, m.alertCount]), [
    ['1F', 8, 2, 0],
    ['2F', 4, 1, 1],
  ]);

  const p12f2 = paginateDevProjects(makeList(12), 1, 8, stats12);
  assert.equal(p12f2.floor, 1);
  assert.deepEqual(p12f2.pageItems, ['proj-09', 'proj-10', 'proj-11', 'proj-12']);
  assert.equal(p12f2.otherFloorActiveCount, 2);

  // Out-of-bounds clamping (e.g., shrinking from 20 -> 12 or 12 -> 6)
  const p20 = paginateDevProjects(makeList(20), 2);
  assert.equal(p20.totalFloors, 3);
  assert.equal(p20.floor, 2);
  assert.equal(p20.pageItems.length, 4);
  assert.deepEqual(p20.floorMeta.map(m => m.label), ['1F', '2F', '3F']);
  assert.equal(paginateDevProjects(makeList(12), 5).floor, 1);
  assert.equal(paginateDevProjects(makeList(6), 2).floor, 0);
  assert.equal(paginateDevProjects(makeList(12), -3).floor, 0);

  // Active-first roster puts late-alphabet running project ('proj-12') on 1F ahead of idle projects
  const now = 1_800_000_000;
  const tasks12 = makeList(12).map((pid, idx) => ({
    id: `${pid}-t1`,
    project: pid,
    title: `${pid} 任務`,
    state: pid === 'proj-12' ? 'running' : 'ready',
    priority: 2,
    segment: 'dev',
    last_at: now - (idx + 1) * 60,
    next_action: pid === 'proj-12' ? '實作模組' : '可派工',
  }));
  const roster = buildStudioProjectRosters(tasks12, { nowSec: now });
  assert.equal(roster.devLineProjects[0], 'proj-12');
  const firstFloor = paginateDevProjects(roster.devLineProjects, 0, DEV_FLOOR_SIZE, roster.projectStats);
  assert.ok(firstFloor.pageItems.includes('proj-12'));
});

test('studio: 12-project 1F<->2F floor switching, zero-overlap coordinates, auto-jump, and roster search + locate', () => {
  const { doc, container } = makeFakeDoc();
  const now = 1_800_000_000;
  const projectMeta = {};
  const tasks12 = [];
  for (let i = 1; i <= 12; i += 1) {
    const pid = `proj-${String(i).padStart(2, '0')}`;
    projectMeta[pid] = {
      id: pid,
      label: i === 10 ? '金流閘道' : `專案 ${String(i).padStart(2, '0')}`,
      description: '',
      archived: false,
    };
    tasks12.push({
      id: `${pid}-t1`,
      project: pid,
      title: `${pid} 任務`,
      state: i <= 9 ? 'running' : 'ready',
      priority: 1,
      segment: 'dev',
      last_at: now - i * 60,
      next_action: i <= 9 ? '開發核心模組' : '可隨時派工',
    });
  }
  projectMeta['old-svc'] = { id: 'old-svc', label: '封存舊線', description: '', archived: true };

  // <= 8 projects must NOT show floor switcher
  const smallRoot = renderStudio(container, tasks12.slice(0, 8), {}, {}, now);
  assert.equal(smallRoot.findAll(n => n.dataset && n.dataset.floorSwitcher === '1').length, 0);

  // 12 projects on 1F: 8 Bay 1 pins, floor switcher 1F/2F, and cross-floor badge (proj-09 active on 2F!)
  let ui = { devFloor: 0, project: null, openEmpProject: null, rosterOpen: false, projectMeta, archivedProjects: ['old-svc'] };
  const handlers = {
    onChangeFloor: f => { ui = { ...ui, devFloor: f, openEmpProject: null }; },
    onFilterProject: (p, f) => { ui = { ...ui, project: p, devFloor: f != null ? f : ui.devFloor }; },
    onLocateProject: (p, f) => { ui = { ...ui, rosterOpen: false, devFloor: f != null ? f : ui.devFloor, openEmpProject: p }; },
    onSelectEmp: p => { ui = { ...ui, openEmpProject: p }; },
    onToggleRoster: open => { ui = { ...ui, rosterOpen: open }; },
  };
  const root1F = renderStudio(container, tasks12, ui, handlers, now);
  const pins1F = root1F.findAll(n => n.className.includes('st-pin') && n.className.includes('is-bay1'));
  assert.equal(pins1F.length, 8);
  const switcher1F = root1F.findAll(n => n.dataset && n.dataset.floorSwitcher === '1')[0];
  assert.ok(switcher1F);
  assert.equal(switcher1F.findAll(n => n.dataset && n.dataset.floorAction === 'cycle')[0].textContent, '1F/2F');
  const otherBadge1F = root1F.findAll(n => n.dataset && n.dataset.floorJumpActive != null)[0];
  assert.ok(otherBadge1F && otherBadge1F.textContent.includes('他層 1 活躍'));

  // Verify 1F and 2F stage layouts both keep every Bay 1 bot strictly inside [88,184] with zero 2D overlap
  const roster12 = buildStudioProjectRosters(tasks12, { projectMeta, archivedProjects: ['old-svc'], nowSec: now });
  const active12 = tasks12.filter(t => t.state === 'running').map(task => ({ task, stage: 'dev' }));
  for (const fl of [0, 1]) {
    const paged = paginateDevProjects(roster12.devLineProjects, fl, DEV_FLOOR_SIZE, roster12.projectStats);
    const lay = computeStageLayout(active12, { isDark: false, projects: paged.pageItems, allTasks: tasks12, strictProjects: true });
    const bots = lay.agents.filter(a => a.bayIndex === 1);
    assert.equal(bots.length, fl === 0 ? 8 : 4);
    for (let i = 0; i < bots.length; i += 1) {
      assert.ok(bots[i].cx >= 88 && bots[i].cx <= 184);
      for (let j = i + 1; j < bots.length; j += 1) {
        const hOv = bots[i].x < bots[j].x + bots[j].w && bots[j].x < bots[i].x + bots[i].w;
        const vOv = bots[i].y < bots[j].y + bots[j].h && bots[j].y < bots[i].y + bots[i].h;
        assert.ok(!(hOv && vOv), `overlap on floor ${fl + 1}F: ${bots[i].project} vs ${bots[j].project}`);
      }
    }
  }

  // Click Next arrow -> moves to 2F (4 pins: proj-09..proj-12), and clicking proj-10 pin opens employee card
  const nextBtn = switcher1F.findAll(n => n.dataset && n.dataset.floorAction === 'next')[0];
  nextBtn.click();
  assert.equal(ui.devFloor, 1);
  const root2F = renderStudio(container, tasks12, ui, handlers, now);
  const pins2F = root2F.findAll(n => n.className.includes('st-pin') && n.className.includes('is-bay1'));
  assert.equal(pins2F.length, 4);
  assert.deepEqual(pins2F.map(p => p.dataset.project), ['proj-09', 'proj-10', 'proj-11', 'proj-12']);
  const p10Pin = pins2F.find(p => p.dataset.project === 'proj-10');
  p10Pin.click();
  assert.equal(ui.openEmpProject, 'proj-10');
  const empPop2F = root2F.findAll(n => n.className.includes('st-emp-popover'))[0];
  assert.ok(empPop2F && !empPop2F.hidden && empPop2F.textContent.includes('金流閘道'));

  // Clicking proj-10 filter chip from 1F automatically jumps devFloor to 1 (2F)
  ui = { ...ui, devFloor: 0, project: null, openEmpProject: null };
  const rootChipTest = renderStudio(container, tasks12, ui, handlers, now);
  const p10Chip = rootChipTest.findAll(n => n.dataset && n.dataset.projectFilter === 'proj-10')[0];
  assert.ok(p10Chip);
  p10Chip.click();
  assert.equal(ui.project, 'proj-10');
  assert.equal(ui.devFloor, 1);

  // Roster modal search filtering + pure filterRosterEntries + 定位 button auto-jumps floor and opens card
  assert.equal(filterRosterEntries([{ id: 'proj-10', label: '金流閘道' }, { id: 'proj-01', label: '專案 01' }], '金流').length, 1);
  assert.equal(filterRosterEntries([{ id: 'proj-10', label: '金流閘道' }], 'PROJ-10').length, 1);
  assert.equal(filterRosterEntries([{ id: 'proj-10', label: '金流閘道' }], 'zzz-none').length, 0);

  ui = { ...ui, devFloor: 0, project: null, openEmpProject: null, rosterOpen: true };
  const rootRoster = renderStudio(container, tasks12, ui, handlers, now);
  const backdrop = rootRoster.findAll(n => n.className === 'st-roster-backdrop')[0];
  assert.ok(backdrop && !backdrop.hidden);
  const searchInput = backdrop.findAll(n => n.dataset && n.dataset.rosterSearch === '1')[0];
  assert.ok(searchInput);
  assert.equal(searchInput.placeholder, '搜尋專案代號或顯示名稱…');
  searchInput.value = '金流';
  (searchInput.listeners.input || []).forEach(fn => fn());
  const rowsAfterFilter = backdrop.findAll(n => n.dataset && n.dataset.projectId);
  assert.equal(rowsAfterFilter.length, 1);
  assert.equal(rowsAfterFilter[0].dataset.projectId, 'proj-10');

  // Empty search shows friendly empty state
  searchInput.value = 'no-match-xyz';
  (searchInput.listeners.input || []).forEach(fn => fn());
  assert.ok(backdrop.textContent.includes('找不到符合'));

  // Search again for proj-10 and click 定位 -> closes roster, switches devFloor=1, sets openEmpProject='proj-10'
  searchInput.value = 'proj-10';
  (searchInput.listeners.input || []).forEach(fn => fn());
  const locateBtn = backdrop.findAll(n => n.dataset && n.dataset.rosterLocate === 'proj-10')[0];
  assert.ok(locateBtn && locateBtn.textContent === '定位');
  locateBtn.click();
  assert.equal(ui.rosterOpen, false);
  assert.equal(ui.devFloor, 1);
  assert.equal(ui.openEmpProject, 'proj-10');
  const rootLocated = renderStudio(container, tasks12, ui, handlers, now);
  const locatedPop = rootLocated.findAll(n => n.className.includes('st-emp-popover'))[0];
  assert.ok(locatedPop && !locatedPop.hidden && locatedPop.textContent.includes('金流閘道'));

  destroyStudio(container);
});

test('studio: inferWorkerStage and live-worker-driven classifyStage auto-advance Bay 3/2/0 and generic next_action fallback', () => {
  // 1) Pure inferWorkerStage patterns + zero false positives
  assert.equal(inferWorkerStage('alpha-rev-pr12-agy'), 'review');
  assert.equal(inferWorkerStage('alpha_rev_pr12'), 'review');
  assert.equal(inferWorkerStage('alpha-review'), 'review');
  assert.equal(inferWorkerStage('pr12-reviewer'), 'review');
  assert.equal(inferWorkerStage('alpha-verify-pr12'), 'review');
  assert.equal(inferWorkerStage('alpha-test-pr2'), 'test');
  assert.equal(inferWorkerStage('alpha-qa-1'), 'test');
  assert.equal(inferWorkerStage('alpha-e2e-suite'), 'test');
  assert.equal(inferWorkerStage('alpha-smoke-check'), 'test');
  assert.equal(inferWorkerStage('alpha-spec-plan'), 'spec');
  assert.equal(inferWorkerStage('alpha-plan-v2'), 'spec');
  assert.equal(inferWorkerStage('alpha-grill-spec'), 'spec');
  assert.equal(inferWorkerStage('alpha-design-ui'), 'spec');
  assert.equal(inferWorkerStage('alpha-dev-pr12-agy'), 'dev');
  assert.equal(inferWorkerStage('alpha-dev-item452-test-reminder-agy'), 'dev');
  assert.equal(inferWorkerStage('alpha-dev-spec-editor'), 'dev');
  assert.equal(inferWorkerStage('alpha-rev-pr366'), 'review');
  assert.equal(inferWorkerStage('alpha-rev-pr10'), 'review');
  assert.equal(inferWorkerStage('alpha-test-e2e'), 'test');
  assert.equal(inferWorkerStage('alpha-spec-v2'), 'spec');
  assert.equal(inferWorkerStage('tt-v24-c3-verifier'), 'review');
  assert.equal(inferWorkerStage('alpha-pr1-smoke-check'), 'test');
  assert.equal(inferWorkerStage('alpha_dev_test_suite'), 'dev');
  assert.equal(inferWorkerStage('beta_app-dev-test-reminder'), 'dev');
  assert.equal(inferWorkerStage('tt-prev-fix'), 'dev');
  assert.equal(inferWorkerStage('tt-latest-build'), 'dev');
  assert.equal(inferWorkerStage('tt-inspect-log'), 'dev');
  assert.equal(inferWorkerStage(''), 'dev');

  // 2) Live worker / live_stage auto-advancement (review > test > dev > spec)
  const runTask = { id: 'alpha-pr12', project: 'alpha', state: 'running', segment: 'dev', next_action: '實作功能' };
  assert.equal(classifyStage({ ...runTask, live_stage: 'review' }), 'review');
  assert.equal(classifyStage({ ...runTask, live_stage: 'test' }), 'test');
  assert.equal(classifyStage({ ...runTask, live_stage: 'spec' }), 'spec');
  assert.equal(classifyStage(runTask, { activeWorkers: [{ project: 'alpha', worktree: 'alpha-rev-pr12-agy' }] }), 'review');
  assert.equal(classifyStage(runTask, { activeWorkers: [{ project: 'alpha', worktree: 'alpha-qa-pr12' }] }), 'test');
  assert.equal(classifyStage(runTask, { activeWorkers: [{ project: 'alpha', worktree: 'alpha-spec-pr12' }] }), 'spec');
  assert.equal(classifyStage(runTask, { activeWorkers: [{ project: 'alpha', worktree: 'alpha-wt-1', stage: 'review' }] }), 'review');

  // Highest priority wins across multiple project workers (review > test > dev > spec)
  assert.equal(classifyStage(
    { id: 'alpha-generic', project: 'alpha', state: 'running', segment: 'dev', next_action: '實作功能' },
    {
      activeWorkers: [
        { project: 'alpha', worktree: 'alpha-spec-1' },
        { project: 'alpha', worktree: 'alpha-dev-1' },
        { project: 'alpha', worktree: 'alpha-qa-1' },
        { project: 'alpha', worktree: 'alpha-rev-1' },
      ],
    },
  ), 'review');

  // PR-num matching isolates PR 13 dev task from PR 12 review worker on same project!
  const pr13Task = { id: 'alpha-pr13', project: 'alpha', state: 'running', segment: 'dev', next_action: '實作 PR13' };
  const prWorkers = [
    { project: 'alpha', worktree: 'alpha-rev-pr12-agy', pr_num: 12 },
    { project: 'alpha', worktree: 'alpha-dev-pr13-agy', pr_num: 13 },
  ];
  assert.equal(classifyStage(runTask, { activeWorkers: prWorkers }), 'review');
  assert.equal(classifyStage(pr13Task, { activeWorkers: prWorkers }), 'dev');

  // Explicit task.stage wins when live worker is generic dev
  assert.equal(classifyStage(
    { id: 'alpha-t', project: 'alpha', state: 'running', stage: 'test', segment: 'dev', next_action: '實作中' },
    { activeWorkers: [{ project: 'alpha', worktree: 'alpha-dev-wt' }] },
  ), 'test');

  // Generic placeholder next_action ('待派工'/'推進中') falls back cleanly to last_action!
  assert.equal(classifyStage({
    id: 'alpha-fb-1', project: 'alpha', state: 'running', segment: 'dev',
    next_action: '待派工', last_action: '執行回歸測試中',
  }), 'test');
  assert.equal(classifyStage({
    id: 'alpha-fb-2', project: 'alpha', state: 'running', segment: 'dev',
    next_action: '推進中', last_action: '獨立審查中',
  }), 'review');

  // 3) Full renderStudio check: state='running' task with live alpha-rev-pr12-agy + alpha-dev-pr12-agy
  //    auto-advances into Bay 3 (Architect) and displays LIVE ×2 + worktree pills on card, pin, and hover card!
  const { container } = makeFakeDoc();
  const now = 1_800_000_000;
  const liveTasks = [
    {
      id: 'alpha-pr12', project: 'alpha', title: '核心管線自動進審查', state: 'running', priority: 1, segment: 'dev',
      live_state: 'live', live_worker: 'alpha-rev-pr12-agy', live_seen_at: now - 5,
      last_at: now - 60, next_action: '實作功能', last_action: '',
    },
    {
      id: 'beta-qa-1', project: 'beta', title: '回歸驗證台任務', state: 'running', priority: 1, segment: 'dev',
      live_state: 'live', live_worker: 'beta-qa-smoke', live_seen_at: now - 8,
      last_at: now - 90, next_action: '推進中', last_action: '',
    },
  ];
  const senseData = {
    last_sense_at: now - 3,
    active_workers_count: 3,
    active_workers: [
      { project: 'alpha', worktree: 'alpha-dev-pr12-agy', stage: 'dev' },
      { project: 'alpha', worktree: 'alpha-rev-pr12-agy', stage: 'review' },
      { project: 'beta', worktree: 'beta-qa-smoke', stage: 'test' },
    ],
  };
  const root = renderStudio(container, liveTasks, { senseData }, {}, now);

  const alphaCard = root.findAll(n => n.className.startsWith('st-station ') && n.dataset.id === 'alpha-pr12')[0];
  assert.ok(alphaCard);
  assert.equal(alphaCard.dataset.stage, 'review');
  assert.ok(alphaCard.textContent.includes('LIVE ×2'));
  assert.ok(alphaCard.textContent.includes('alpha-dev-pr12-agy'));
  assert.ok(alphaCard.textContent.includes('alpha-rev-pr12-agy'));

  const archPin = root.findAll(n => n.dataset && n.dataset.role === 'architect')[0];
  assert.ok(archPin);
  assert.ok(archPin.textContent.includes('alpha'));
  assert.ok(archPin.findAll(n => n.className === 'st-pin-multi' && n.textContent === 'LIVE ×2').length === 1);
  (archPin.listeners.mouseenter || []).forEach(fn => fn());
  const hcard = root.findAll(n => n.className.includes('st-hover-card'))[0];
  assert.ok(hcard && !hcard.hidden);
  assert.ok(hcard.textContent.includes('LIVE ×2'));
  assert.ok(hcard.textContent.includes('alpha-rev-pr12-agy'));

  const betaCard = root.findAll(n => n.className.startsWith('st-station ') && n.dataset.id === 'beta-qa-1')[0];
  assert.ok(betaCard && betaCard.dataset.stage === 'test');
  assert.ok(betaCard.textContent.includes('beta-qa-smoke'));
  const betaTestPin = root.findAll(n => n.dataset && n.dataset.agentId === 'beta-qa-1')[0];
  assert.ok(betaTestPin && betaTestPin.textContent.includes('LIVE'));
  destroyStudio(container);
});

test('studio-scene: Commander -> Shelf 1 staggered multi-PR dispatch, Bay -> Shelf rework, and stepCrate arrival without sticking', () => {
  const projects = ['alpha', 'beta'];
  const baseTasks = [
    { id: 'alpha-dev', project: 'alpha', title: '既有開發項', state: 'running', priority: 1, segment: 'dev' },
    { id: 'beta-rev', project: 'beta', title: '既有審查項', state: 'review', priority: 1, segment: 'ship' },
  ];
  const baseActive = [
    { task: baseTasks[0], stage: 'dev' },
    { task: baseTasks[1], stage: 'review' },
  ];
  const lay0 = computeStageLayout(baseActive, { projects, allTasks: baseTasks });
  const sh0 = computeShelfLayout(baseTasks, baseActive, { projects, layout: lay0 });
  const h0 = diffTaskTransitions(new Map(), baseActive, baseTasks, lay0, { hydrated: false, shelves: sh0 });
  assert.equal(h0.transitions.length, 0);

  // 1) Case 0: Commander splits 3 new PRs onto Shelf 1 -> staggered delayFrames (0, 10, 20) & rightward belt!
  const splitPrs = [
    { id: 'alpha-pr1', project: 'alpha', title: 'PR-1 核心資料層', state: 'ready', priority: 1, segment: 'dev', parent: 'alpha-epic' },
    { id: 'alpha-pr2', project: 'alpha', title: 'PR-2 API 串接', state: 'waiting', priority: 1, segment: 'dev', parent: 'alpha-epic', unmet_deps: ['alpha-pr1'] },
    { id: 'alpha-pr3', project: 'alpha', title: 'PR-3 測試驗證', state: 'waiting', priority: 2, segment: 'dev', parent: 'alpha-epic', unmet_deps: ['alpha-pr2'] },
  ];
  const tasks1 = [...baseTasks, ...splitPrs];
  const lay1 = computeStageLayout(baseActive, { projects, allTasks: tasks1 });
  const sh1 = computeShelfLayout(tasks1, baseActive, { projects, layout: lay1 });
  const d1 = diffTaskTransitions(h0.nextMap, baseActive, tasks1, lay1, { hydrated: true, nextCrateSeq: 1, shelves: sh1 });

  assert.equal(d1.commanderDispatchCount, 3);
  assert.equal(d1.transitions.length, 3);
  assert.deepEqual(d1.transitions.map(c => c.delayFrames), [0, 10, 20]);
  for (const tr of d1.transitions) {
    assert.equal(tr.fromBay, 0);
    assert.equal(tr.toBay, -1);
    assert.equal(tr.toShelf, 1);
    assert.equal(tr.startX, BAY_RECTS[0].cx);
    assert.equal(tr.endX, SHELVES[1].cx);
    assert.equal(tr.dir, 1);
    assert.equal(tr.rework, false);
    assert.equal(tr.label, 'alpha 指揮發包→貨架');
  }

  // Step all 3 staggered crates to completion via stepState / stepCrate -> shelfFlash triggers, 0 stuck crates!
  const st1 = createInitialState();
  st1.transitCrates = d1.transitions.map(c => structuredClone(c));
  st1.commanderDispatchTimer = 38;
  let sawShelfFlash = false;
  let sawBeltForward = false;
  for (let i = 0; i < 160 && st1.transitCrates.length > 0; i += 1) {
    stepState(st1);
    if (st1.beltDir === 1) sawBeltForward = true;
    if (st1.shelfFlash[1] > 0) sawShelfFlash = true;
  }
  assert.equal(st1.transitCrates.length, 0, 'commander-to-shelf crates must finish cleanly without sticking');
  assert.equal(sawBeltForward, true);
  assert.equal(sawShelfFlash, true);
  stepTransitCrates(st1);
  assert.equal(st1.beltDir, 0);

  // 2) Case 0b: Active Bay (Bay 3 Architect & Bay 1 Dev) -> Shelf 1 rework animation!
  const tasks2 = [
    { ...baseTasks[0], state: 'waiting' },
    { ...baseTasks[1], state: 'ready', segment: 'dev', stage: 'dev' },
    ...splitPrs,
  ];
  const lay2 = computeStageLayout([], { projects, allTasks: tasks2 });
  const sh2 = computeShelfLayout(tasks2, [], { projects, layout: lay2 });
  const d2 = diffTaskTransitions(d1.nextMap, [], tasks2, lay2, { hydrated: true, nextCrateSeq: 10, shelves: sh2 });
  assert.equal(d2.transitions.length, 2);

  const rwRev = d2.transitions.find(c => c.taskId === 'beta-rev');
  const rwDev = d2.transitions.find(c => c.taskId === 'alpha-dev');
  assert.ok(rwRev && rwDev);
  assert.equal(rwRev.fromBay, 3);
  assert.equal(rwRev.toBay, -1);
  assert.equal(rwRev.toShelf, 1);
  assert.equal(rwRev.dir, -1);
  assert.equal(rwRev.rework, true);
  assert.equal(rwRev.label, 'beta 退回貨架');
  assert.equal(rwDev.fromBay, 1);
  assert.equal(rwDev.toBay, -1);
  assert.equal(rwDev.toShelf, 1);
  assert.equal(rwDev.rework, true);
  assert.equal(rwDev.label, 'alpha 退回貨架');

  // Direct stepCrate verification for Bay -> Shelf arrival (never sticks!)
  const st2 = createInitialState();
  const singleCrate = structuredClone(rwRev);
  let steps = 0;
  let keep = true;
  while (keep && steps < 200) {
    keep = stepCrate(singleCrate, st2).keep;
    steps += 1;
  }
  assert.equal(keep, false, 'stepCrate must terminate for toBay === -1 && toShelf != null');
  assert.ok(steps < 160);
  assert.equal(st2.shelfFlash[1], 10);
  assert.ok(st2.pickupGlints.length > 0);
});

test('studio-scene: computeRecentCatchupTransitions replays <=20s real handoffs (max 2), deduplicates via storage (cap 50), ignores stale', () => {
  const now = 1_800_000_000;
  const tasks = [
    { id: 'alpha-ship', project: 'alpha', title: '已合併交付', state: 'closed', segment: 'ship', last_at: now - 4 },
    { id: 'alpha-split-1', project: 'alpha', title: '剛拆出 PR1', state: 'ready', segment: 'dev', last_at: now - 8 },
    { id: 'beta-rev-1', project: 'beta', title: '剛送審 PR', state: 'review', segment: 'ship', last_at: now - 12 },
    { id: 'gamma-old', project: 'gamma', title: '舊交付項', state: 'closed', segment: 'ship', last_at: now - 45 },
  ];
  const lay = computeStageLayout([{ task: tasks[2], stage: 'review' }], { projects: ['alpha', 'beta', 'gamma'], allTasks: tasks });
  const events = [
    { id: 101, task_id: 'alpha-ship', project: 'alpha', kind: 'closed', happened_at: now - 4, summary: 'review->closed' },
    { id: 102, task_id: 'alpha-split-1', project: 'alpha', kind: 'add', happened_at: now - 8, summary: 'split_from=alpha-epic' },
    { id: 103, task_id: 'beta-rev-1', project: 'beta', kind: 'ui_task_state', happened_at: now - 12, summary: 'running->review' },
    { id: 104, task_id: 'gamma-old', project: 'gamma', kind: 'closed', happened_at: now - 45, summary: 'review->closed' },
  ];

  // 1) First call replays newest 2 fresh transitions (closed -> Vault + add -> Shelf 1), skips 3rd & stale!
  const storage = new Storage();
  const c1 = computeRecentCatchupTransitions(events, tasks, lay, { nowSec: now, storage });
  assert.equal(c1.transitions.length, 2);
  assert.equal(c1.transitions[0].taskId, 'alpha-ship');
  assert.equal(c1.transitions[0].toBay, 5);
  assert.equal(c1.transitions[1].taskId, 'alpha-split-1');
  assert.equal(c1.transitions[1].fromBay, 0);
  assert.equal(c1.transitions[1].toBay, -1);
  assert.equal(c1.transitions[1].toShelf, 1);
  assert.equal(c1.transitions[1].label, 'alpha 指揮發包→貨架');
  assert.equal(c1.commanderDispatchCount, 1);
  assert.deepEqual(JSON.parse(storage.getItem(CATCHUP_STORAGE_KEY)), ['ev:101', 'ev:102']);

  // 2) Reload / second call with same storage never replays ev:101 or ev:102, and picks up ev:103 (running->review)!
  const c2 = computeRecentCatchupTransitions(events, tasks, lay, { nowSec: now, storage });
  assert.equal(c2.transitions.length, 1);
  assert.equal(c2.transitions[0].taskId, 'beta-rev-1');
  assert.equal(c2.transitions[0].fromBay, 1);
  assert.equal(c2.transitions[0].toBay, 3);
  assert.equal(c2.transitions[0].toStage, 'review');

  // 3) Third call emits 0 (ev:104 is >20s old; ev:101..103 are seen!)
  const c3 = computeRecentCatchupTransitions(events, tasks, lay, { nowSec: now, storage });
  assert.equal(c3.transitions.length, 0);

  // 4) Stale-only events (>20s) emit 0 transitions
  const staleOnly = computeRecentCatchupTransitions([events[3]], tasks, lay, { nowSec: now });
  assert.equal(staleOnly.transitions.length, 0);

  // 5) Seen list is capped at latest 50 entries
  const bigSeen = Array.from({ length: 55 }, (_, i) => `ev:old-${i}`);
  const capStorage = new Storage({ [CATCHUP_STORAGE_KEY]: JSON.stringify(bigSeen) });
  const cCap = computeRecentCatchupTransitions([events[0]], tasks, lay, { nowSec: now, storage: capStorage });
  assert.equal(cCap.seenIds.length, 50);
  assert.equal(cCap.seenIds.at(-1), 'ev:101');
  assert.equal(JSON.parse(capStorage.getItem(CATCHUP_STORAGE_KEY)).length, 50);

  // 6) renderStudio initial hydration catchup plays once & never duplicates across re-hydration!
  const { container } = makeFakeDoc();
  const uiStorage = new Storage();
  const freshOnly = [events[0]];
  const r1 = renderStudio(container, tasks, { events: freshOnly, catchupStorage: uiStorage }, {}, now);
  assert.equal(r1.findAll(n => n.className.includes('st-transit-tag')).length, 1);
  destroyStudio(container);
  const r2 = renderStudio(container, tasks, { events: freshOnly, catchupStorage: uiStorage }, {}, now);
  assert.equal(r2.findAll(n => n.className.includes('st-transit-tag')).length, 0);
  destroyStudio(container);
});

test('studio: pr_ci=pending routes to Bay 2 CI test bay without reviewer, promotes on pass/reviewer, and renders C0-C3 tiers & C0/C1 fast-track pipeline', () => {
  // 1) Pure complexity helpers
  assert.equal(normalizeComplexity('c0'), 'C0');
  assert.equal(normalizeComplexity(' C1 '), 'C1');
  assert.equal(normalizeComplexity('C2'), 'C2');
  assert.equal(normalizeComplexity('c3'), 'C3');
  assert.equal(normalizeComplexity('C4'), '');
  assert.equal(normalizeComplexity(''), '');
  assert.equal(isFastTrackComplexity('C0'), true);
  assert.equal(isFastTrackComplexity('c1'), true);
  assert.equal(isFastTrackComplexity('C2'), false);
  assert.equal(isFastTrackComplexity('C3'), false);
  assert.equal(isFastTrackComplexity(''), false);

  // 2) classifyStage rules for pr_ci=pending / pass / fail / conflict & live reviewer precedence
  const pendingReview = { id: 'tt-pr431', project: 'tt', state: 'review', segment: 'ship', pr_ci: 'pending', complexity: 'C1' };
  assert.equal(classifyStage(pendingReview), 'test');
  assert.equal(classifyStage({ ...pendingReview, state: 'running', segment: 'dev', next_action: '實作功能' }), 'test');
  // Live reviewer via live_stage or matching -rev- activeWorker advances to 'review' immediately
  assert.equal(classifyStage({ ...pendingReview, live_stage: 'review' }), 'review');
  assert.equal(
    classifyStage(pendingReview, { activeWorkers: [{ project: 'tt', worktree: 'tt-rev-pr431-agy' }] }),
    'review',
  );
  // A dev worker or a -rev- worker for a DIFFERENT PR does not pull pr431 out of CI test bay
  assert.equal(
    classifyStage(pendingReview, { activeWorkers: [{ project: 'tt', worktree: 'tt-dev-pr431-agy' }] }),
    'test',
  );
  assert.equal(
    classifyStage(pendingReview, { activeWorkers: [{ project: 'tt', worktree: 'tt-rev-pr999-agy', pr_num: 999 }] }),
    'test',
  );
  // Once CI passes or pr_ci is absent, state='review' routes normally to Bay 3 ('review')
  assert.equal(classifyStage({ ...pendingReview, pr_ci: 'pass' }), 'review');
  assert.equal(classifyStage({ ...pendingReview, pr_ci: null }), 'review');
  // Unchanged invariants: fail/conflict/stalled -> alert; closed -> done; queue/decision/blocked/paused intact
  assert.equal(classifyStage({ ...pendingReview, pr_ci: 'fail' }), 'alert');
  assert.equal(classifyStage({ ...pendingReview, pr_ci: 'conflict' }), 'alert');
  assert.equal(classifyStage({ ...pendingReview, live_state: 'stalled' }), 'alert');
  assert.equal(classifyStage({ ...pendingReview, state: 'closed' }), 'done');
  assert.equal(classifyStage({ ...pendingReview, state: 'ready' }), 'queue');
  assert.equal(classifyStage({ ...pendingReview, state: 'waiting' }), 'queue');
  assert.equal(classifyStage({ ...pendingReview, state: 'draft' }), 'queue');
  assert.equal(classifyStage({ ...pendingReview, state: 'decision' }), 'decision');
  assert.equal(classifyStage({ ...pendingReview, state: 'blocked' }), 'blocked');
  assert.equal(classifyStage({ ...pendingReview, paused: 1 }), 'paused');

  // Shelf overflow priority: state='review' classified as 'test' overflows to Shelf 2 (待測試貨架)
  assert.equal(classifyShelfForTask(pendingReview, 'test'), 2);
  assert.equal(classifyShelfForTask({ ...pendingReview, pr_ci: 'pass' }, 'review'), 3);

  // 3) isCiTestingTask distinguishes automated CI from dedicated QA worker
  assert.equal(isCiTestingTask(pendingReview, 'test', []), true);
  assert.equal(isCiTestingTask(pendingReview, 'test', [{ project: 'tt', worktree: 'tt-dev-other', stage: 'dev' }]), true);
  assert.equal(isCiTestingTask(pendingReview, 'test', [{ project: 'tt', worktree: 'tt-qa-pr431', stage: 'test' }]), false);
  assert.equal(isCiTestingTask({ ...pendingReview, live_stage: 'test' }, 'test', []), false);
  assert.equal(isCiTestingTask({ ...pendingReview, pr_ci: 'pass' }, 'review', []), false);

  // 4) Full renderStudio check: Bay 2 pin + station card + hover card + C0/C1 fast-track vs C2/C3 full pipeline
  const { container } = makeFakeDoc();
  const now = 1_800_000_000;
  const tasks = [
    {
      id: 'tt-ci-c1', project: 'tt', title: '小改樣式與 CI 自動測試驗證', state: 'review', priority: 1,
      segment: 'ship', pr_ci: 'pending', complexity: 'C1', last_at: now - 90,
      next_action: '等待 GitHub Actions CI 全數綠燈後直出合併', last_action: '',
    },
    {
      id: 'alpha-dev-c0', project: 'alpha', title: '微小文案錯字修補', state: 'running', priority: 2,
      segment: 'dev', complexity: 'C0', last_at: now - 120,
      next_action: '修補頁面文案並提交 PR', last_action: '',
    },
    {
      id: 'beta-rev-c3', project: 'beta', title: '資料庫遷移與權限邊界終審', state: 'review', priority: 0,
      segment: 'ship', pr_ci: 'pass', complexity: 'C3', last_at: now - 240,
      next_action: '總架構師終審 Schema 遷移不變量', last_action: '',
    },
    {
      id: 'gamma-dev-c2', project: 'gamma', title: '中型視口元件擴充', state: 'running', priority: 1,
      segment: 'dev', complexity: 'C2', last_at: now - 300,
      next_action: '實作雙主題視口元件', last_action: '',
    },
    {
      id: 'delta-notier', project: 'delta', title: '未標記複雜度的既有任務', state: 'running', priority: 2,
      segment: 'dev', complexity: '', last_at: now - 360,
      next_action: '開發既有模組', last_action: '',
    },
  ];
  const root = renderStudio(container, tasks, {}, {}, now);

  // Bay 2 header shows 1 test task; Bay 3 shows 1 review task
  const testBayHead = root.findAll(n => n.dataset && n.dataset.bayKey === 'test')[0];
  const revBayHead = root.findAll(n => n.dataset && n.dataset.bayKey === 'review')[0];
  assert.equal(testBayHead.findAll(n => n.className === 'st-bay-num')[0].textContent, '1');
  assert.equal(revBayHead.findAll(n => n.className === 'st-bay-num')[0].textContent, '1');

  // Bay 2 nameplate shows 'CI 測試中' (not generic '測試' or fake LIVE) and hover card shows CI 測試中 + C1 badge
  const ciPin = root.findAll(n => n.dataset && n.dataset.agentId === 'tt-ci-c1')[0];
  assert.ok(ciPin && ciPin.className.includes('is-ci-testing'));
  assert.ok(ciPin.findAll(n => n.className.includes('st-pin-stage') && n.textContent === 'CI 測試中').length === 1);
  assert.equal(ciPin.findAll(n => n.className === 'st-pin-multi').length, 0);
  (ciPin.listeners.mouseenter || []).forEach(fn => fn());
  const hcard = root.findAll(n => n.className.includes('st-hover-card'))[0];
  assert.ok(hcard && !hcard.hidden);
  assert.ok(hcard.textContent.includes('CI 測試中'));
  assert.ok(hcard.findAll(n => n.className.includes('st-tier-c1') && n.textContent === 'C1').length === 1);

  // C1 station card: badge 'CI 測試中', C1 capsule, 4-step fast-track pipeline (規劃/開發/測試/交付 + 精簡直出, NO 審查)
  const c1Card = root.findAll(n => n.className.startsWith('st-station ') && n.dataset.id === 'tt-ci-c1')[0];
  assert.ok(c1Card && c1Card.dataset.stage === 'test');
  assert.ok(c1Card.findAll(n => n.className.includes('st-stage-badge') && n.textContent.includes('CI 測試中')).length === 1);
  assert.ok(c1Card.findAll(n => n.className.includes('st-ci-chip') && n.className.includes('is-pending')).length === 1);
  assert.ok(c1Card.findAll(n => n.className.includes('st-tier-c1') && n.textContent === 'C1').length === 1);
  const c1Pipe = c1Card.findAll(n => n.className.includes('st-pipe'))[0];
  assert.equal(c1Pipe.dataset.pipelineMode, 'fast');
  assert.deepEqual(c1Pipe.findAll(n => n.className === 'st-step-lbl').map(n => n.textContent), ['派工', '規劃', '開發', '測試', '交付']);
  assert.ok(c1Pipe.findAll(n => n.className === 'st-pipe-fast-tag' && n.textContent === '精簡直出').length === 1);
  assert.equal(c1Pipe.findAll(n => n.className.includes('is-now'))[0].textContent, '測試');

  // C0 station card: C0 capsule + 5-step fast-track pipeline + 精簡直出
  const c0Card = root.findAll(n => n.className.startsWith('st-station ') && n.dataset.id === 'alpha-dev-c0')[0];
  assert.ok(c0Card.findAll(n => n.className.includes('st-tier-c0') && n.textContent === 'C0').length === 1);
  const c0Pipe = c0Card.findAll(n => n.className.includes('st-pipe'))[0];
  assert.equal(c0Pipe.dataset.pipelineMode, 'fast');
  assert.deepEqual(c0Pipe.findAll(n => n.className === 'st-step-lbl').map(n => n.textContent), ['派工', '規劃', '開發', '測試', '交付']);

  // C3 & C2 station cards: C3/C2 capsules + full 7-step pipeline (with 派工 + 審查 + 部署, NO 精簡直出)
  const c3Card = root.findAll(n => n.className.startsWith('st-station ') && n.dataset.id === 'beta-rev-c3')[0];
  assert.ok(c3Card.findAll(n => n.className.includes('st-tier-c3') && n.textContent === 'C3').length === 1);
  const c3Pipe = c3Card.findAll(n => n.className.includes('st-pipe'))[0];
  assert.equal(c3Pipe.dataset.pipelineMode, 'full');
  assert.deepEqual(c3Pipe.findAll(n => n.className === 'st-step-lbl').map(n => n.textContent), ['派工', '規劃', '開發', '測試', '審查', '部署', '交付']);
  assert.equal(c3Pipe.findAll(n => n.className === 'st-pipe-fast-tag').length, 0);

  const c2Card = root.findAll(n => n.className.startsWith('st-station ') && n.dataset.id === 'gamma-dev-c2')[0];
  assert.ok(c2Card.findAll(n => n.className.includes('st-tier-c2') && n.textContent === 'C2').length === 1);
  assert.equal(c2Card.findAll(n => n.className.includes('st-pipe'))[0].dataset.pipelineMode, 'full');

  // Task without complexity renders zero .st-tier pills and full 5-step pipeline
  const noTierCard = root.findAll(n => n.className.startsWith('st-station ') && n.dataset.id === 'delta-notier')[0];
  assert.equal(noTierCard.findAll(n => n.className.includes('st-tier')).length, 0);
  assert.equal(noTierCard.findAll(n => n.className.includes('st-pipe'))[0].dataset.pipelineMode, 'full');

  // 5) Flipping pr_ci from 'pending' -> 'pass' promotes tt-ci-c1 from Bay 2 to Bay 3 (review)
  const promoted = tasks.map(t => (t.id === 'tt-ci-c1' ? { ...t, pr_ci: 'pass' } : t));
  const rootAfter = renderStudio(container, promoted, {}, {}, now + 30);
  const promotedCard = rootAfter.findAll(n => n.className.startsWith('st-station ') && n.dataset.id === 'tt-ci-c1')[0];
  assert.equal(promotedCard.dataset.stage, 'review');
  assert.equal(rootAfter.findAll(n => n.dataset && n.dataset.bayKey === 'test')[0].findAll(n => n.className === 'st-bay-num')[0].textContent, '0');
  assert.equal(rootAfter.findAll(n => n.dataset && n.dataset.bayKey === 'review')[0].findAll(n => n.className === 'st-bay-num')[0].textContent, '2');
  destroyStudio(container);
});

test('studio-scene: Golden Parity — computePipelineGeometry(DEFAULT_SOFTWARE_BLUEPRINT) matches BAY_RECTS & SHELVES pixel-for-pixel', () => {
  for (const bp of [undefined, null, DEFAULT_SOFTWARE_BLUEPRINT, structuredClone(DEFAULT_SOFTWARE_BLUEPRINT)]) {
    const geom = computePipelineGeometry(bp);
    assert.equal(geom.isGoldenSoftware, true);
    assert.equal(geom.stageCount, 6);
    assert.equal(geom.terminalBayIndex, 5);
    assert.equal(geom.intakeX, BAY_RECTS[0].cx);
    assert.equal(geom.shipVaultX, BAY_RECTS[5].cx + 2);
    assert.equal(geom.shipVaultX, 448);

    assert.equal(geom.bayRects.length, BAY_RECTS.length);
    for (let i = 0; i < BAY_RECTS.length; i += 1) {
      assert.deepEqual(geom.bayRects[i], BAY_RECTS[i], `bayRect[${i}] must match golden BAY_RECTS pixel-for-pixel`);
    }
    assert.equal(geom.shelves.length, SHELVES.length);
    for (let i = 0; i < SHELVES.length; i += 1) {
      const { accentIndex: _ignored, ...got } = geom.shelves[i];
      assert.deepEqual(got, SHELVES[i], `shelf[${i}] must match golden SHELVES pixel-for-pixel`);
    }
  }
});

test('studio-scene: 3/4/5/6-stage dynamic geometry, multi-per_project seating, room renderers & full-edge physics matrix', () => {
  const bp4 = {
    id: 'custom-4',
    name: '四站設計線',
    theme: 'factory',
    sensing: { worktree_roles: false, pr_ci: false },
    stages: [
      { key: 'brief', label: '需求簡報', short_label: '簡報', room: 'exec_suite', staffing: 'singleton', state_hint: 'running', shelf_label: '待簡報貨架', short_shelf_label: '待簡報' },
      { key: 'build', label: '製作實作', short_label: '製作', room: 'multi_desk', staffing: 'per_project', state_hint: 'running', shelf_label: '待製作貨架', short_shelf_label: '待製作' },
      { key: 'verify', label: '品質驗收', short_label: '驗收', room: 'review_gallery', staffing: 'singleton', state_hint: 'review', shelf_label: '待驗收貨架', short_shelf_label: '待驗收' },
      { key: 'ship', label: '正式出貨', short_label: '出貨', room: 'publish_gate', staffing: 'terminal', state_hint: 'closed' },
    ],
  };

  const bp6 = {
    id: 'custom-6',
    name: '六站全週期產線',
    theme: 'factory',
    sensing: { worktree_roles: false, pr_ci: false },
    stages: [
      { key: 'discover', label: '探索訪談', short_label: '探索', room: 'exec_suite', staffing: 'singleton', state_hint: 'running', shelf_label: '待探索貨架', short_shelf_label: '待探索' },
      { key: 'design', label: '架構設計', short_label: '設計', room: 'studio_lab', staffing: 'singleton', state_hint: 'running', shelf_label: '待設計貨架', short_shelf_label: '待設計' },
      { key: 'implement', label: '開發實作', short_label: '實作', room: 'multi_desk', staffing: 'per_project', state_hint: 'running', shelf_label: '待實作貨架', short_shelf_label: '待實作' },
      { key: 'qa', label: '整合測試', short_label: '測試', room: 'studio_lab', staffing: 'per_project', state_hint: 'running', shelf_label: '待測試貨架', short_shelf_label: '待測試' },
      { key: 'audit', label: '最終稽核', short_label: '稽核', room: 'review_gallery', staffing: 'singleton', state_hint: 'review', shelf_label: '待稽核貨架', short_shelf_label: '待稽核' },
      { key: 'release', label: '發布歸檔', short_label: '發布', room: 'publish_gate', staffing: 'terminal', state_hint: 'closed' },
    ],
  };

  const matrix = [
    BUILTIN_BLUEPRINTS['ops-desk'],       // 3 stages
    bp4,                                  // 4 stages
    BUILTIN_BLUEPRINTS['content-studio'], // 5 stages with DUAL per_project bays!
    bp6,                                  // 6 stages with DUAL per_project bays!
  ];

  // Verify all 5 parameterized room renderers are exported cleanly
  for (const roomKey of ['exec_suite', 'multi_desk', 'studio_lab', 'review_gallery', 'publish_gate']) {
    assert.equal(typeof ROOM_RENDERERS[roomKey]?.drawArchitecture, 'function');
    assert.equal(typeof ROOM_RENDERERS[roomKey]?.drawFrontDesk, 'function');
  }

  function makeMockCanvas() {
    let rectCalls = 0;
    const ctx = {
      imageSmoothingEnabled: true,
      fillStyle: '#000',
      globalAlpha: 1,
      clearRect() {},
      save() {},
      restore() {},
      beginPath() {},
      rect(x, y, w, h) {
        assert.ok(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h), 'non-finite clip rect');
      },
      clip() {},
      fillRect(x, y, w, h) {
        rectCalls += 1;
        assert.ok(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h), `non-finite fillRect(${x},${y},${w},${h})`);
      },
    };
    return {
      width: STAGE_W,
      height: STAGE_H,
      style: {},
      getContext: () => ctx,
      getRectCalls: () => rectCalls,
    };
  }

  const projects6 = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
  const projects8 = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'];

  for (const bp of matrix) {
    const geom = computePipelineGeometry(bp);
    const n = bp.stages.length;
    const lastWork = n - 2;

    // 1) Geometry invariants: sum(w) === 480, seamless contiguous rects, min widths, terminal & vault X
    assert.equal(geom.stageCount, n, `${bp.id}: stageCount`);
    assert.equal(geom.terminalBayIndex, n - 1, `${bp.id}: terminalBayIndex`);
    assert.equal(geom.bayRects[0].x, 0, `${bp.id}: starts at x=0`);
    assert.equal(geom.bayRects.reduce((s, r) => s + r.w, 0), STAGE_W, `${bp.id}: sum(w) === 480`);
    assert.equal(geom.intakeX, geom.bayRects[0].cx);
    assert.equal(geom.shipVaultX, geom.bayRects[n - 1].cx + 2);

    for (let i = 0; i < n; i += 1) {
      const r = geom.bayRects[i];
      const st = geom.stages[i];
      assert.ok(Number.isInteger(r.x) && Number.isInteger(r.w) && Number.isInteger(r.cx), `${bp.id}[${i}]: integer geometry`);
      assert.ok(r.w >= 64, `${bp.id}[${i}] w=${r.w} < 64`);
      if (st.staffing === 'per_project') {
        assert.ok(r.w >= 112, `${bp.id}[${i}] per_project w=${r.w} < 112`);
      }
      if (i > 0) {
        assert.equal(r.x, geom.bayRects[i - 1].x + geom.bayRects[i - 1].w, `${bp.id}[${i}]: seamless boundary`);
      }
    }
    assert.equal(geom.bayRects[n - 1].x + geom.bayRects[n - 1].w, STAGE_W);

    // 2) Shelf geometry: n-1 shelves, zero overlap between any two shelves
    assert.equal(geom.shelves.length, n - 1, `${bp.id}: shelves count`);
    assert.equal(geom.shelves[0].x, 2);
    assert.equal(geom.shelves[0].align, 'left');
    for (let i = 1; i < geom.shelves.length; i += 1) {
      const prev = geom.shelves[i - 1];
      const cur = geom.shelves[i];
      assert.equal(cur.x, geom.bayRects[i].x - 8);
      assert.equal(cur.cx, geom.bayRects[i].x);
      assert.equal(cur.align, 'center');
      assert.ok(prev.x + prev.w < cur.x, `${bp.id}: shelves ${i - 1} and ${i} overlap`);
    }

    // 3) Multi-per_project seating & zero overlap at both 6 and 8 projects!
    for (const projs of [projects6, projects8]) {
      const activeItems = [];
      const allTasks = [];
      for (let bi = 0; bi <= lastWork; bi += 1) {
        const st = geom.stages[bi];
        const t = { id: `${bp.id}-t-${bi}`, project: projs[bi % projs.length], title: `${st.label}任務`, state: st.state_hint === 'review' ? 'review' : 'running', stage: st.key };
        activeItems.push({ task: t, stage: st.key });
        allTasks.push(t);
        const qt = { id: `${bp.id}-q-${bi}`, project: projs[(bi + 1) % projs.length], title: `${st.label}待派`, state: 'ready', stage: st.key };
        allTasks.push(qt);
      }

      const lay = computeStageLayout(activeItems, { isDark: false, projects: projs, allTasks, blueprint: bp });
      const shelves = computeShelfLayout(allTasks, activeItems, { isDark: false, projects: projs, layout: lay, blueprint: bp });
      assert.equal(shelves.length, n - 1);

      // Every per_project bay has exactly projs.length resident project bots inside [bay.x + 12, bay.x + bay.w - 12]
      for (const pbi of geom.perProjectBayIndices) {
        const rect = geom.bayRects[pbi];
        const bots = lay.agents.filter(a => a.bayIndex === pbi && a.role === 'project_bot');
        assert.equal(bots.length, projs.length, `${bp.id} bay ${pbi}: expected ${projs.length} project bots`);
        for (const bot of bots) {
          assert.ok(bot.cx >= rect.x + 12 && bot.cx <= rect.x + rect.w - 12, `${bp.id} bay ${pbi} bot ${bot.project} cx=${bot.cx} outside [${rect.x + 12}, ${rect.x + rect.w - 12}]`);
          assert.ok(bot.x >= rect.x && bot.x + bot.w <= rect.x + rect.w, `${bp.id} bay ${pbi} bot ${bot.project} overflows bay`);
        }
        assert.equal(computePerProjectSeats(rect, projs.length).length, projs.length);
      }

      // Zero 2D overlap between ANY two agents, and zero 2D overlap between ANY shelf and ANY agent!
      for (let i = 0; i < lay.agents.length; i += 1) {
        const a = lay.agents[i];
        const rect = geom.bayRects[a.bayIndex];
        assert.ok(a.x >= rect.x && a.x + a.w <= rect.x + rect.w, `${bp.id}: agent ${a.id} outside bay ${a.bayIndex}`);
        for (let j = i + 1; j < lay.agents.length; j += 1) {
          const b = lay.agents[j];
          const hOv = a.x < b.x + b.w && b.x < a.x + a.w;
          const vOv = a.y < b.y + b.h && b.y < a.y + a.h;
          assert.ok(!(hOv && vOv), `${bp.id}: overlap between ${a.id} and ${b.id}`);
        }
        for (const sh of shelves) {
          const hOv = sh.x < a.x + a.w && a.x < sh.x + sh.w;
          const vOv = sh.y < a.y + a.h && a.y < sh.y + sh.h;
          assert.ok(!(hOv && vOv), `${bp.id}: shelf ${sh.index} overlaps agent ${a.id}`);
        }
      }

      // 4) Canvas rendering smoke in both light & dark themes (zero NaN/exceptions)
      for (const theme of ['bauhaus-light', 'bauhaus-dark']) {
        const mockCanvas = makeMockCanvas();
        const fakeDoc = { documentElement: { dataset: { theme } }, hidden: true };
        const stageCtrl = createFactoryStage(mockCanvas, { doc: fakeDoc, blueprint: bp });
        stageCtrl.update({ activeItems, allTasks, projects: projs, shippedCount: 12, blueprint: bp });
        assert.ok(mockCanvas.getRectCalls() > 100, `${bp.id} (${theme}): expected pixel draw calls`);
        stageCtrl.destroy();
      }
    }

    // 5) Complete Physics Edge Matrix: every single edge converges in <= 300 frames with ZERO stuck crates!
    const runEdge = (prevActive, prevAll, nextActive, nextAll, desc) => {
      const layPrev = computeStageLayout(prevActive, { projects: projects6, allTasks: prevAll, blueprint: bp });
      const shPrev = computeShelfLayout(prevAll, prevActive, { projects: projects6, layout: layPrev, blueprint: bp });
      const h0 = diffTaskTransitions(new Map(), prevActive, prevAll, layPrev, { hydrated: false, shelves: shPrev, blueprint: bp });

      const layNext = computeStageLayout(nextActive, { projects: projects6, allTasks: nextAll, blueprint: bp });
      const shNext = computeShelfLayout(nextAll, nextActive, { projects: projects6, layout: layNext, blueprint: bp });
      const h1 = diffTaskTransitions(h0.nextMap, nextActive, nextAll, layNext, { hydrated: true, nextCrateSeq: 1, shelves: shNext, blueprint: bp });
      assert.ok(h1.transitions.length >= 1, `${bp.id} [${desc}]: expected at least 1 transition crate`);

      const st = createInitialState(bp);
      st.transitCrates = h1.transitions.map(c => structuredClone(c));
      let frames = 0;
      let sawShipped = false;
      let sawPickedUp = false;
      let sawReverseBelt = false;
      while (st.transitCrates.length > 0 && frames < 300) {
        const ev = stepState(st, { blueprint: bp });
        if (ev.shipped.length > 0) sawShipped = true;
        if (ev.pickedUp.length > 0) sawPickedUp = true;
        if (st.beltDir === -1) sawReverseBelt = true;
        frames += 1;
      }
      assert.equal(st.transitCrates.length, 0, `${bp.id} [${desc}]: crate stuck after ${frames} frames!`);
      assert.ok(frames <= 300, `${bp.id} [${desc}]: took ${frames} frames`);
      return { transitions: h1.transitions, state: st, frames, sawShipped, sawPickedUp, sawReverseBelt };
    };

    const mkTask = (id, state, stageKey) => ({ id, project: 'p1', title: `${id}-${stageKey}`, state, stage: stageKey });

    // Edge A: Commander dispatch -> Shelf 1
    const tDisp = mkTask('edge-disp', 'ready', geom.stages[1].key);
    const resDisp = runEdge([], [], [], [tDisp], 'commander->shelf');
    assert.equal(resDisp.transitions[0].toBay, -1);
    assert.equal(resDisp.transitions[0].toShelf, 1);
    assert.equal(resDisp.sawPickedUp, true);

    // Edge B: Shelf 1 -> Active Bay 1
    const tPicked = mkTask('edge-disp', 'running', geom.stages[1].key);
    const resPick = runEdge([], [tDisp], [{ task: tPicked, stage: geom.stages[1].key }], [tPicked], 'shelf->bay1');
    assert.equal(resPick.transitions[0].fromShelf, 1);
    assert.equal(resPick.transitions[0].toBay, 1);
    assert.equal(resPick.sawPickedUp, true);

    // Edge C: Every step-by-step forward edge 0 -> 1 -> ... -> lastWork
    for (let bi = 0; bi < lastWork; bi += 1) {
      const fromKey = geom.stages[bi].key;
      const toKey = geom.stages[bi + 1].key;
      const tA = mkTask(`edge-fwd-${bi}`, 'running', fromKey);
      const tB = mkTask(`edge-fwd-${bi}`, geom.stages[bi + 1].state_hint === 'review' ? 'review' : 'running', toKey);
      const res = runEdge([{ task: tA, stage: fromKey }], [tA], [{ task: tB, stage: toKey }], [tB], `fwd ${bi}->${bi + 1}`);
      assert.equal(res.transitions[0].fromBay, bi);
      assert.equal(res.transitions[0].toBay, bi + 1);
      assert.equal(res.transitions[0].rework, false);
      assert.equal(res.sawPickedUp, true);
    }

    // Edge D: Cross-stage skip jump 0 -> lastWork
    const tSkipA = mkTask('edge-skip', 'running', geom.stages[0].key);
    const tSkipB = mkTask('edge-skip', 'running', geom.stages[lastWork].key);
    const resSkip = runEdge(
      [{ task: tSkipA, stage: geom.stages[0].key }], [tSkipA],
      [{ task: tSkipB, stage: geom.stages[lastWork].key }], [tSkipB],
      `skip 0->${lastWork}`,
    );
    assert.equal(resSkip.transitions[0].fromBay, 0);
    assert.equal(resSkip.transitions[0].toBay, lastWork);
    assert.equal(resSkip.sawPickedUp, true);

    // Edge E: Reverse rework lastWork -> 0 (amber rework crate, dir === -1, reverse belt!)
    const resRework = runEdge(
      [{ task: tSkipB, stage: geom.stages[lastWork].key }], [tSkipB],
      [{ task: tSkipA, stage: geom.stages[0].key }], [tSkipA],
      `rework ${lastWork}->0`,
    );
    assert.equal(resRework.transitions[0].rework, true);
    assert.equal(resRework.transitions[0].dir, -1);
    assert.equal(resRework.sawReverseBelt, true);
    assert.equal(resRework.sawPickedUp, true);

    // Edge F: Active bay -> Shelf rework
    const tToShelf = mkTask('edge-skip', 'ready', geom.stages[1].key);
    const resBackShelf = runEdge(
      [{ task: tSkipB, stage: geom.stages[lastWork].key }], [tSkipB],
      [], [tToShelf],
      `bay${lastWork}->shelf1`,
    );
    assert.equal(resBackShelf.transitions[0].toBay, -1);
    assert.equal(resBackShelf.transitions[0].toShelf, 1);
    assert.equal(resBackShelf.transitions[0].rework, true);
    assert.equal(resBackShelf.sawPickedUp, true);

    // Edge G: Final workstation -> Terminal Vault (triggers confetti burst + shipCheer + shipFlash!)
    const tClosed = mkTask('edge-ship', 'closed', geom.stages[n - 1].key);
    const tPreShip = mkTask('edge-ship', 'running', geom.stages[lastWork].key);
    const resShip = runEdge(
      [{ task: tPreShip, stage: geom.stages[lastWork].key }], [tPreShip],
      [], [tClosed],
      `ship ${lastWork}->${n - 1}`,
    );
    assert.equal(resShip.transitions[0].toBay, n - 1);
    assert.equal(resShip.transitions[0].isTerminal, true);
    assert.equal(resShip.sawShipped, true);
    assert.ok(resShip.state.shipCheer > 0 || resShip.state.shipFlash > 0 || resShip.state.confetti.length >= 0);
    // Verify stepCrate directly spawns confetti >= 12 upon reaching vault
    const sDirect = createInitialState(bp);
    const cDirect = structuredClone(resShip.transitions[0]);
    let steps = 0;
    let keep = true;
    let peakConfetti = 0;
    while (keep && steps < 300) {
      keep = stepCrate(cDirect, sDirect, { blueprint: bp }).keep;
      if (sDirect.confetti.length > peakConfetti) peakConfetti = sDirect.confetti.length;
      steps += 1;
    }
    assert.equal(keep, false, `${bp.id}: direct stepCrate must terminate`);
    assert.ok(peakConfetti >= 12, `${bp.id}: expected >=12 confetti particles on terminal delivery, got ${peakConfetti}`);
    assert.ok(sDirect.shipCheer > 0 && sDirect.shipFlash > 0);
  }
});

test('studio: resolveStageForBlueprint covers software-factory golden parity, content-studio & ops-desk mapping', () => {
  const sw = DEFAULT_SOFTWARE_BLUEPRINT;
  const content = BUILTIN_BLUEPRINTS['content-studio'];
  const ops = BUILTIN_BLUEPRINTS['ops-desk'];

  // 1) software-factory: 100% golden parity with classifyStage
  const swSamples = [
    { id: 'sw1', project: 'tt', state: 'running', segment: 'dev', next_action: '實作核心邏輯' },
    { id: 'sw2', project: 'tt', state: 'review', segment: 'ship', pr_ci: 'pending' },
    { id: 'sw3', project: 'tt', state: 'review', segment: 'ship', pr_ci: 'pass' },
    { id: 'sw4', project: 'tt', state: 'running', segment: 'dev', live_state: 'stalled' },
    { id: 'sw5', project: 'tt', state: 'ready', segment: 'dev' },
    { id: 'sw6', project: 'tt', state: 'closed', segment: 'ship' },
  ];
  for (const t of swSamples) {
    assert.equal(resolveStageForBlueprint(t, sw), classifyStage(t));
  }

  // 2) content-studio: explicit stage -> keywords -> review hint -> safe first work stage; terminal & status states
  assert.equal(resolveStageForBlueprint({ id: 'c1', state: 'closed' }, content), 'publish');
  assert.equal(resolveStageForBlueprint({ id: 'c2', state: 'decision' }, content), 'decision');
  assert.equal(resolveStageForBlueprint({ id: 'c3', state: 'blocked' }, content), 'blocked');
  assert.equal(resolveStageForBlueprint({ id: 'c4', state: 'running', paused: 1 }, content), 'paused');
  assert.equal(resolveStageForBlueprint({ id: 'c5', state: 'ready', stage: 'produce' }, content), 'queue');
  assert.equal(resolveStageForBlueprint({ id: 'c6', state: 'waiting' }, content), 'queue');
  assert.equal(resolveStageForBlueprint({ id: 'c7', state: 'draft' }, content), 'queue');
  // Explicit valid stage wins over keywords
  assert.equal(
    resolveStageForBlueprint({ id: 'c8', state: 'running', stage: 'produce', next_action: '撰寫腳本初稿' }, content),
    'produce',
  );
  // Keyword fallback when task.stage is absent or invalid
  assert.equal(
    resolveStageForBlueprint({ id: 'c9', state: 'running', stage: 'nonexistent', next_action: '剪輯配音與字幕上片' }, content),
    'produce',
  );
  assert.equal(
    resolveStageForBlueprint({ id: 'c10', state: 'running', last_action: '完成腳本初稿大綱' }, content),
    'draft',
  );
  // state='review' routes to first stage with state_hint === 'review' ('approve')
  assert.equal(
    resolveStageForBlueprint({ id: 'c11', state: 'review', next_action: '等待確認' }, content),
    'approve',
  );
  // Safe fallback to first work stage ('research') when nothing matches
  assert.equal(
    resolveStageForBlueprint({ id: 'c12', state: 'running', stage: 'unknown', next_action: '處理雜務' }, content),
    'research',
  );

  // 3) ops-desk: 3-stage blueprint mapping
  assert.equal(resolveStageForBlueprint({ id: 'o1', state: 'closed' }, ops), 'done');
  assert.equal(resolveStageForBlueprint({ id: 'o2', state: 'running', stage: 'execute' }, ops), 'execute');
  assert.equal(resolveStageForBlueprint({ id: 'o3', state: 'running', next_action: '專案跟進作業中' }, ops), 'execute');
  assert.equal(resolveStageForBlueprint({ id: 'o4', state: 'running', next_action: '其他事項' }, ops), 'intake');
});

test('studio: multi-workspace filtering, dynamic 3/5-bay headers, blueprint actions with stage & per-blueprint demo', () => {
  const now = 1_800_000_000;
  const contentBp = BUILTIN_BLUEPRINTS['content-studio'];
  const opsBp = BUILTIN_BLUEPRINTS['ops-desk'];
  const allBlueprints = [DEFAULT_SOFTWARE_BLUEPRINT, contentBp, opsBp];
  const projectBindings = { 'yt-main': 'content-studio', 'pod-zh': 'content-studio', 'ops-desk-proj': 'ops-desk' };
  const validIds = new Set(allBlueprints.map(b => b.id));

  assert.equal(resolveProjectPipelineId('tt', projectBindings, 'software-factory', validIds), 'software-factory');
  assert.equal(resolveProjectPipelineId('yt-main', projectBindings, 'software-factory', validIds), 'content-studio');
  assert.equal(resolveProjectPipelineId('ops-desk-proj', projectBindings, 'software-factory', validIds), 'ops-desk');

  const mixedTasks = [
    { id: 'sw-1', project: 'tt', title: '軟體任務', state: 'running', segment: 'dev', priority: 1, last_at: now - 60, next_action: '開發介面' },
    { id: 'yt-1', project: 'yt-main', title: 'EP12 腳本撰寫', state: 'running', stage: 'draft', priority: 1, last_at: now - 90, next_action: '撰寫主線腳本' },
    { id: 'yt-2', project: 'pod-zh', title: 'EP09 成片校稿', state: 'review', stage: 'approve', priority: 2, last_at: now - 120, next_action: '最後校稿確認' },
    { id: 'yt-3', project: 'yt-main', title: 'EP13 待剪輯素材', state: 'ready', stage: 'produce', priority: 2, last_at: now - 150, next_action: '等待剪輯' },
    { id: 'op-1', project: 'ops-desk-proj', title: '季度報銷對帳', state: 'running', stage: 'intake', priority: 1, last_at: now - 100, next_action: '受理收件分類' },
  ];

  // Filter checks
  assert.deepEqual(filterTasksForPipeline(mixedTasks, 'software-factory', projectBindings, validIds, 'software-factory').map(t => t.id), ['sw-1']);
  assert.deepEqual(filterTasksForPipeline(mixedTasks, 'content-studio', projectBindings, validIds, 'software-factory').map(t => t.id), ['yt-1', 'yt-2', 'yt-3']);
  assert.deepEqual(filterTasksForPipeline(mixedTasks, 'ops-desk', projectBindings, validIds, 'software-factory').map(t => t.id), ['op-1']);

  // Dynamic blueprint next-stage action calculation
  const contentGeom = computePipelineGeometry(contentBp);
  const draftActs = getBlueprintStageActions(mixedTasks[1], 'draft', contentGeom);
  assert.equal(draftActs.nextAction.label, '送往剪輯後製');
  assert.equal(draftActs.nextAction.stage, 'produce');
  assert.equal(draftActs.nextAction.state, 'running');
  assert.equal(draftActs.terminalAction.label, '上架發布');
  assert.equal(draftActs.terminalAction.stage, 'publish');
  assert.equal(draftActs.terminalAction.state, 'closed');

  const approveActs = getBlueprintStageActions(mixedTasks[2], 'approve', contentGeom);
  assert.equal(approveActs.nextAction, null);
  assert.equal(approveActs.terminalAction.label, '上架發布');

  // Render content-studio workspace: verify switcher counts, 5 dynamic bay headers, Quick Dispatch stages & stage button click!
  const { container } = makeFakeDoc();
  const stateCalls = [];
  const selectedPipes = [];
  const rootContent = renderStudio(container, mixedTasks, {
    pipelineId: 'content-studio',
    pipelines: allBlueprints,
    projectBindings,
    defaultPipeline: 'software-factory',
  }, {
    onSelectPipeline: pid => selectedPipes.push(pid),
    onTaskState: (task, nextState, opts) => stateCalls.push({ id: task.id, nextState, stage: opts?.stage }),
  }, now);

  // Switcher capsules & click
  const wsPills = rootContent.findAll(n => n.className && n.className.includes('st-ws-pill'));
  assert.equal(wsPills.length, 3);
  assert.equal(wsPills[1].dataset.pipelineId, 'content-studio');
  assert.equal(wsPills[1].getAttribute('aria-pressed'), 'true');
  assert.equal(wsPills[1].findAll(n => n.className === 'st-ws-count')[0].textContent, '2/3');
  wsPills[2].listeners.click[0]();
  assert.deepEqual(selectedPipes, ['ops-desk']);

  // 5 dynamic bay headers matching content-studio
  const bayBar = rootContent.findAll(n => n.className === 'st-bay-headers')[0];
  const bayHeads = bayBar.children;
  assert.deepEqual(
    bayHeads.map(n => n.findAll(c => c.className === 'st-bay-name')[0].textContent),
    ['選題調研', '腳本撰寫', '剪輯後製', '校稿終審', '上架發布'],
  );
  assert.equal(bayBar.style.gridTemplateColumns, contentGeom.bayRects.map(r => `${r.w}fr`).join(' '));

  // Quick Dispatch stage options come dynamically from content-studio work stages (no terminal)
  const stageSel = rootContent.findAll(n => n.className === 'st-df-stage')[0];
  assert.deepEqual(stageSel.children.map(o => o.value), ['research', 'draft', 'produce', 'approve']);

  // Click dynamic "送往剪輯後製" on workstation card yt-1 -> passes state='running', stage='produce'!
  const nextBtn = rootContent.findAll(n => n.dataset && n.dataset.cardNext === 'yt-1')[0];
  assert.ok(nextBtn && nextBtn.textContent === '送往剪輯後製');
  nextBtn.listeners.click[0]({ stopPropagation() {} });
  assert.deepEqual(stateCalls[0], { id: 'yt-1', nextState: 'running', stage: 'produce' });

  // Click dynamic terminal "上架發布" on workstation card yt-2 -> passes state='closed', stage='publish'!
  const shipBtn = rootContent.findAll(n => n.dataset && n.dataset.cardClose === 'yt-2')[0];
  assert.ok(shipBtn && shipBtn.textContent === '上架發布');
  shipBtn.listeners.click[0]({ stopPropagation() {} });
  assert.deepEqual(stateCalls[1], { id: 'yt-2', nextState: 'closed', stage: 'publish' });
  destroyStudio(container);

  // Render ops-desk workspace: verify 3 dynamic bay headers and dynamic buttons
  const rootOps = renderStudio(container, mixedTasks, {
    pipelineId: 'ops-desk',
    pipelines: allBlueprints,
    projectBindings,
    defaultPipeline: 'software-factory',
  }, {
    onTaskState: (task, nextState, opts) => stateCalls.push({ id: task.id, nextState, stage: opts?.stage }),
  }, now);
  const opsHeads = rootOps.findAll(n => n.className === 'st-bay-headers')[0].children;
  assert.deepEqual(
    opsHeads.map(n => n.findAll(c => c.className === 'st-bay-name')[0].textContent),
    ['收件分派', '專案執行', '完成歸檔'],
  );
  const opNext = rootOps.findAll(n => n.dataset && n.dataset.cardNext === 'op-1')[0];
  assert.ok(opNext && opNext.textContent === '送往專案執行');
  opNext.listeners.click[0]({ stopPropagation() {} });
  assert.deepEqual(stateCalls[2], { id: 'op-1', nextState: 'running', stage: 'execute' });
  destroyStudio(container);

  // Per-blueprint dynamic demo task generator: 3-stage ops & 5-stage content produce real stage progressions
  for (const bp of [opsBp, contentBp]) {
    const step0 = buildDemoTasksForBlueprint(bp, now, 0);
    const step1 = buildDemoTasksForBlueprint(bp, now, 1);
    assert.ok(step0.length >= bp.stages.length, `${bp.id} demo should populate all stages`);
    assert.ok(step0.every(t => t._demo === true));
    assert.notDeepEqual(step0.map(t => `${t.id}:${t.state}:${t.stage}`), step1.map(t => `${t.id}:${t.state}:${t.stage}`));
    assert.ok(getDemoCaptionForBlueprint(bp, 0).length > 0);
  }
  // Golden software demo unchanged
  assert.deepEqual(buildDemoTasksForBlueprint(DEFAULT_SOFTWARE_BLUEPRINT, now, 2), buildDemoTasks(now, 2));
});

test('studio: buildBlueprintPayload validation, Roster bind_project dropdown & Pipeline Editor Modal form/JSON save', async () => {
  // 1) buildBlueprintPayload strict validation
  const valid4 = buildBlueprintPayload({
    id: 'research-review',
    name: '研究分析審查站',
    theme: 'factory',
    sensing: { worktree_roles: false, pr_ci: false },
    fast_tracks: ['C0'],
    stages: [
      { key: 'collect', label: '資料蒐集', short_label: '蒐集', room: 'exec_suite', staffing: 'singleton', state_hint: 'running', shelf_label: '待蒐集貨架' },
      { key: 'analyze', label: '深度分析', short_label: '分析', room: 'studio_lab', staffing: 'per_project', state_hint: 'running', shelf_label: '待分析貨架' },
      { key: 'review', label: '同儕覆核', short_label: '覆核', room: 'review_gallery', staffing: 'singleton', state_hint: 'review', shelf_label: '待覆核貨架' },
      { key: 'done', label: '定稿發布', short_label: '定稿', room: 'publish_gate', staffing: 'terminal', state_hint: 'closed' },
    ],
  });
  assert.equal(valid4.ok, true);
  assert.equal(valid4.payload.stages.length, 4);
  assert.equal(valid4.payload.stages[3].shelf_label, '');

  // Reject protected software-factory, reserved id, <3 stages, duplicate keys
  assert.equal(buildBlueprintPayload({ ...valid4.payload, id: 'software-factory' }).ok, false);
  assert.equal(buildBlueprintPayload({ ...valid4.payload, id: 'default' }).ok, false);
  assert.equal(buildBlueprintPayload({ ...valid4.payload, stages: valid4.payload.stages.slice(0, 2) }).ok, false);
  assert.equal(buildBlueprintPayload({
    ...valid4.payload,
    stages: [valid4.payload.stages[0], { ...valid4.payload.stages[1], key: 'collect' }, valid4.payload.stages[3]],
  }).ok, false);

  // 2) Roster modal workspace binding dropdown triggers bind_project
  const { doc, container } = makeFakeDoc();
  const mutations = [];
  const now = 1_800_000_000;
  const allBlueprints = [DEFAULT_SOFTWARE_BLUEPRINT, BUILTIN_BLUEPRINTS['content-studio'], BUILTIN_BLUEPRINTS['ops-desk']];
  const tasks = [{ id: 't1', project: 'alpha', title: '測試任務', state: 'running', segment: 'dev', priority: 2, last_at: now - 30 }];

  const rootRoster = renderStudio(container, tasks, {
    rosterOpen: true,
    pipelines: allBlueprints,
    projectBindings: {},
    defaultPipeline: 'software-factory',
  }, {
    onMutatePipelines: async (payload, msg) => { mutations.push({ payload, msg }); },
  }, now);
  const pipeSelect = rootRoster.findAll(n => n.dataset && n.dataset.rosterPipeline === 'alpha')[0];
  assert.ok(pipeSelect, 'expected per-project pipeline binding dropdown in Roster modal');
  pipeSelect.value = 'content-studio';
  await pipeSelect.listeners.change[0]();
  assert.deepEqual(mutations[0].payload, { action: 'bind_project', project: 'alpha', pipeline_id: 'content-studio' });
  destroyStudio(container);

  // 3) Pipeline Settings Modal: clone built-in -> form save + JSON import tab -> Esc closes
  let editorClosed = false;
  const rootModal = renderStudio(container, tasks, {
    pipeEditorOpen: true,
    pipelines: allBlueprints,
    projectBindings: {},
    defaultPipeline: 'software-factory',
  }, {
    onTogglePipeEditor: open => { if (!open) editorClosed = true; },
    onMutatePipelines: async (payload, msg) => { mutations.push({ payload, msg }); },
  }, now);

  const modal = rootModal.findAll(n => n.className === 'st-pipe-modal')[0];
  assert.ok(modal, 'expected .st-pipe-modal when pipeEditorOpen=true');
  // Click JSON tab and submit valid 4-stage JSON
  const jsonTab = modal.findAll(n => n.dataset && n.dataset.pipeTab === 'json')[0];
  jsonTab.listeners.click[0]();
  const area = modal.findAll(n => n.dataset && n.dataset.pipeJsonInput === '1')[0];
  area.value = JSON.stringify(valid4.payload, null, 2);
  const applyJsonBtn = modal.findAll(n => n.dataset && n.dataset.pipeApplyJson === '1')[0];
  await applyJsonBtn.listeners.click[0]();
  assert.equal(mutations[1].payload.action, 'upsert_pipeline');
  assert.equal(mutations[1].payload.pipeline.id, 'research-review');
  assert.equal(mutations[1].payload.pipeline.stages.length, 4);
  assert.equal(editorClosed, true);

  // Re-open and verify Esc closes pipeline editor cleanly
  editorClosed = false;
  doc.listeners = {};
  doc.addEventListener = (k, fn) => { (doc.listeners[k] ||= []).push(fn); };
  doc.removeEventListener = (k, fn) => {
    doc.listeners[k] = (doc.listeners[k] || []).filter(x => x !== fn);
  };
  renderStudio(container, tasks, { pipeEditorOpen: true, pipelines: allBlueprints }, {
    onTogglePipeEditor: open => { if (!open) editorClosed = true; },
  }, now);
  (doc.listeners.keydown || []).forEach(fn => fn({ key: 'Escape' }));
  assert.equal(editorClosed, true);
  destroyStudio(container);
});

test('studio: buildSplitEpicMap hides split waiting/ready parents from Shelf 0 & queue while rendering subtask 1/3 badges', () => {
  const { container } = makeFakeDoc();
  const now = 1_800_000_000;
  const tasks = [
    {
      id: 'alpha-epic', project: 'alpha', title: '實作工坊同步與母單進度呈現架構升級',
      state: 'waiting', priority: 1, segment: 'spec', last_at: now - 600,
      wait_for: '等待子 PR 全數完成', next_action: '規劃與等待子任務交付',
    },
    {
      id: 'alpha-pr1', project: 'alpha', title: 'PR-1 後端即時資料層', parent: 'alpha-epic',
      state: 'closed', priority: 1, segment: 'ship', last_at: now - 300,
      next_action: '', last_action: '已合併交付',
    },
    {
      id: 'alpha-pr2', project: 'alpha', title: 'PR-2 前端工位與微標整合', parent: 'alpha-epic',
      state: 'running', priority: 1, segment: 'dev', last_at: now - 60,
      next_action: '實作工位卡與母單微標', last_action: '進行中',
    },
    {
      id: 'alpha-pr3', project: 'alpha', title: 'PR-3 端對端驗證與截圖', parent: 'alpha-epic',
      state: 'ready', priority: 2, segment: 'dev', last_at: now - 120,
      next_action: '可派工接手開發', last_action: '',
    },
    {
      id: 'beta-epic-planning', project: 'beta', title: '仍在指揮官室規劃切分中的母單',
      state: 'running', priority: 1, segment: 'spec', last_at: now - 45,
      next_action: '規劃拆刀邊界', last_action: '',
    },
    {
      id: 'beta-pr1', project: 'beta', title: '乙專案首顆子單', parent: 'beta-epic-planning',
      state: 'ready', priority: 2, segment: 'dev', last_at: now - 90,
      next_action: '可派工開發', last_action: '',
    },
  ];

  // 1) Pure map rollup
  const epicMap = buildSplitEpicMap(tasks);
  assert.equal(epicMap.size, 2);
  assert.deepEqual(
    { total: epicMap.get('alpha-epic').total, done: epicMap.get('alpha-epic').done, open: epicMap.get('alpha-epic').open },
    { total: 3, done: 1, open: 2 },
  );
  assert.equal(epicMap.get('alpha-epic').parentTask.id, 'alpha-epic');
  assert.deepEqual(
    { total: epicMap.get('beta-epic-planning').total, done: epicMap.get('beta-epic-planning').done, open: epicMap.get('beta-epic-planning').open },
    { total: 1, done: 0, open: 1 },
  );

  // 2) computeShelfLayout: Shelf 0 (待切分貨架) MUST be 0; alpha-epic NEVER appears on any shelf!
  const activeItems = [
    { task: tasks[2], stage: 'dev' },
    { task: tasks[4], stage: 'spec' },
  ];
  const shelves = computeShelfLayout(tasks, activeItems, { projects: ['alpha', 'beta'] });
  assert.equal(shelves[0].count, 0, 'Shelf 0 (待切分貨架) must exclude split waiting/ready parent');
  for (const sh of shelves) {
    assert.equal(sh.tasks.some(t => t.id === 'alpha-epic'), false, `alpha-epic must not appear on shelf ${sh.index}`);
  }
  assert.deepEqual(shelves[1].tasks.map(t => t.id), ['beta-pr1', 'alpha-pr3']);

  // 3) Full renderStudio check: top 待命 count excludes alpha-epic; running parent stays in Bay 0;
  //    subtask station card, shelf popover item, and employee command card all show 母單 1/3 progress!
  const root = renderStudio(container, tasks, { openShelf: 2 }, {}, now);
  const summaryPills = root.findAll(n => n.className && n.className.startsWith('st-pill'));
  const queuePill = summaryPills.find(p => p.textContent.startsWith('待命 '));
  assert.equal(queuePill.textContent, '待命 2');

  const qDeck = root.findAll(n => n.id === 'studioQueueDeck')[0];
  const qRows = qDeck.findAll(n => n.className && n.className.startsWith('st-q-row'));
  assert.equal(qRows.length, 2);
  assert.equal(qRows.some(r => r.dataset.id === 'alpha-epic'), false);

  // Running parent stays in Bay 0 Commander Room
  const cmdCard = root.findAll(n => n.className.startsWith('st-station ') && n.dataset.id === 'beta-epic-planning')[0];
  assert.ok(cmdCard && cmdCard.dataset.stage === 'spec');
  const cmdPin = root.findAll(n => n.dataset && n.dataset.role === 'commander')[0];
  assert.ok(cmdPin && !cmdPin.className.includes('is-standby') && cmdPin.textContent.includes('beta'));

  // Subtask station card shows 母單 1/3 progress micro-badge
  const pr2Card = root.findAll(n => n.className.startsWith('st-station ') && n.dataset.id === 'alpha-pr2')[0];
  assert.ok(pr2Card);
  const cardEpicBadge = pr2Card.findAll(n => n.className && n.className.includes('st-epic-badge'))[0];
  assert.ok(cardEpicBadge && cardEpicBadge.textContent.includes('母單 1/3 ·'));

  // Shelf 1 popover item for alpha-pr3 shows 母單 1/3 progress micro-badge
  const shelfPop = root.findAll(n => n.className.includes('st-shelf-popover'))[0];
  assert.ok(shelfPop && !shelfPop.hidden);
  const pr3ShelfItem = shelfPop.findAll(n => n.className.startsWith('st-spop-item') && n.dataset.taskId === 'alpha-pr3')[0];
  assert.ok(pr3ShelfItem);
  assert.ok(pr3ShelfItem.textContent.includes('母單 1/3 ·'));

  // Employee Command Card for alpha also renders 母單 1/3 on child tasks
  const alphaPin = root.findAll(n => n.dataset && n.dataset.project === 'alpha' && n.className.includes('is-bay1'))[0];
  assert.ok(alphaPin);
  alphaPin.click();
  const empPop = root.findAll(n => n.className.includes('st-emp-popover'))[0];
  assert.ok(empPop && !empPop.hidden);
  const empBadges = empPop.findAll(n => n.className && n.className.includes('st-epic-badge'));
  assert.ok(empBadges.length >= 2 && empBadges[0].textContent.includes('母單 1/3 ·'));
  destroyStudio(container);
});

test('studio: projectUntrackedLiveWorkers projects dev/review live workers onto stage & read-only cards with quick-create prefill', () => {
  const { container } = makeFakeDoc();
  const now = 1_800_000_000;

  // 1) Pure projection unit checks
  const rawWorkers = [
    { worktree: 'alpha-matched-wt', project: 'alpha', stage: 'dev' },
    { worktree: 'gamma-feat-sync', project: 'gamma', agent: 'codex', age_text: '3m' },
    { worktree: 'beta-rev-pr42', project: 'beta', agent: 'claude', pr_num: 42, age_text: '1m' },
    { worktree: 'other-ws-wt', project: 'foreign', stage: 'dev' },
    { worktree: 'orphan-dev-wt', project: '' },
  ];
  const matched = new Set(['alpha-matched-wt']);
  const wsProjects = new Set(['alpha', 'beta', 'gamma']);
  const projected = projectUntrackedLiveWorkers(rawWorkers, matched, wsProjects, DEFAULT_SOFTWARE_BLUEPRINT);
  assert.deepEqual(projected.map(p => p.id), ['__live__:gamma-feat-sync', '__live__:beta-rev-pr42', '__live__:orphan-dev-wt']);
  assert.equal(projected[0].project, 'gamma');
  assert.equal(projected[0].stage, 'dev');
  assert.equal(projected[0].state, 'running');
  assert.equal(projected[0].live_state, 'live');
  assert.equal(projected[0].live_worker, 'gamma-feat-sync');
  assert.equal(projected[0]._untrackedLive, true);
  assert.equal(projected[1].project, 'beta');
  assert.equal(projected[1].stage, 'review');
  assert.equal(projected[1].title, 'beta-rev-pr42');
  // Non-sensing workspace returns []
  assert.deepEqual(projectUntrackedLiveWorkers(rawWorkers, matched, wsProjects, BUILTIN_BLUEPRINTS['content-studio']), []);

  // 2) Full renderStudio check: lights up Bay 1 (gamma) & Bay 3 Architect (beta-rev-pr42) with read-only cards & register-only track button
  let dispatchLog = null;
  let registerLog = null;
  const root = renderStudio(container, [], {
    senseData: {
      last_sense_at: now - 4,
      active_workers_count: 2,
      active_workers: [
        { worktree: 'gamma-feat-sync', project: 'gamma', agent: 'codex', session_key: 'codex:s-gamma', age_text: '3m' },
        { worktree: 'beta-rev-pr42', project: 'beta', agent: 'claude', session_key: 'claude:s-beta', pr_num: 42, age_text: '1m' },
      ],
    },
  }, {
    onToggleDispatch: (open, stage, proj) => { dispatchLog = { open, stage, proj }; },
    onToggleRegisterTrack: reg => { registerLog = reg; },
  }, now);

  // Bay 3 Architect lights up for beta-rev-pr42!
  const archPin = root.findAll(n => n.dataset && n.dataset.role === 'architect')[0];
  assert.ok(archPin && !archPin.className.includes('is-standby'));
  assert.ok(archPin.textContent.includes('beta'));
  assert.ok(archPin.textContent.includes('LIVE'));
  const revBayHead = root.findAll(n => n.dataset && n.dataset.bayKey === 'review')[0];
  assert.equal(revBayHead.findAll(n => n.className === 'st-bay-num')[0].textContent, '1');

  // Bay 1 gamma project bot lights up with generic '進行中' (not falsely '開發' since unlinked & no stage keyword)!
  const gammaPin = root.findAll(n => n.dataset && n.dataset.agentId === 'proj:gamma')[0];
  assert.ok(gammaPin && !gammaPin.className.includes('is-standby') && gammaPin.textContent.includes('進行中'));
  assert.ok(!gammaPin.textContent.includes('開發'));

  // Bottom floor renders 2 compact read-only cards with '即時感測 · 未建單', non-error copy, 0 pause/close buttons, and '＋ 補建追蹤單'
  const liveCards = root.findAll(n => n.dataset && n.dataset.untrackedLive === '1');
  assert.equal(liveCards.length, 2);
  const gammaCard = liveCards.find(c => c.dataset.project === 'gamma');
  const betaCard = liveCards.find(c => c.dataset.project === 'beta');
  assert.ok(gammaCard && gammaCard.textContent.includes('進行中') && !gammaCard.textContent.includes('開發中'));
  assert.ok(betaCard && betaCard.textContent.includes('審查中'));
  for (const card of liveCards) {
    assert.ok(card.textContent.includes('即時感測 · 未建單'));
    assert.ok(card.textContent.includes('未建單不是錯誤'));
    assert.ok(card.textContent.includes('可以不處理'));
    assert.equal(card.findAll(n => n.dataset && (n.dataset.cardPause || n.dataset.cardClose || n.dataset.cardNudge)).length, 0);
  }

  // Clicking '＋ 補建追蹤單' on beta-rev-pr42 opens Register-Only Bar (NOT Quick Dispatch Bar!) pre-filled with project='beta', stage='review', session_key
  const createBtn = root.findAll(n => n.dataset && n.dataset.untrackedCreate === 'beta-rev-pr42')[0];
  assert.ok(createBtn && createBtn.textContent === '＋ 補建追蹤單');
  createBtn.click();
  const dispBar = root.findAll(n => n.id === 'studioDispatchBar')[0];
  const regBar = root.findAll(n => n.id === 'studioRegisterBar')[0];
  assert.equal(dispBar.hidden, true);
  assert.equal(dispatchLog, null);
  assert.ok(regBar && regBar.hidden === false);
  assert.equal(registerLog.project, 'beta');
  assert.equal(registerLog.stage, 'review');
  assert.equal(registerLog.session_key, 'claude:s-beta');
  assert.equal(root.findAll(n => n.className.includes('st-rf-proj'))[0].value, 'beta');
  assert.equal(root.findAll(n => n.className.includes('st-rf-stage'))[0].value, 'review');
  destroyStudio(container);
});

test('studio: two projects sharing a worktree name are two workers (project::worktree), neither is swallowed', () => {
  const now = 1_800_000_000;
  const sameName = [
    { worktree: 'dev-1', project: 'alpha', stage: 'dev', agent: 'claude' },
    { worktree: 'dev-1', project: 'beta', stage: 'dev', agent: 'codex' },
  ];
  const ws = new Set(['alpha', 'beta']);

  // 1) Pure projection: one item per worker, told apart by project; a matched key hides that worker only
  const both = projectUntrackedLiveWorkers(sameName, new Set(), ws, DEFAULT_SOFTWARE_BLUEPRINT);
  assert.deepEqual(both.map(p => [p.id, p.project]), [['__live__:alpha::dev-1', 'alpha'], ['__live__:beta::dev-1', 'beta']]);
  const betaOnly = projectUntrackedLiveWorkers(sameName, new Set(['alpha::dev-1']), ws, DEFAULT_SOFTWARE_BLUEPRINT);
  assert.deepEqual(betaOnly.map(p => p.project), ['beta']);
  assert.equal(betaOnly[0].title, 'dev-1');
  // A caller that still passes a bare name hides every worker by that name, as before
  assert.deepEqual(projectUntrackedLiveWorkers(sameName, new Set(['dev-1']), ws, DEFAULT_SOFTWARE_BLUEPRINT), []);
  // A name only one worker carries keeps its plain id
  assert.equal(projectUntrackedLiveWorkers([sameName[1]], new Set(), ws, DEFAULT_SOFTWARE_BLUEPRINT)[0].id, '__live__:dev-1');

  // 2) Full render: alpha's task carries the name; beta's worker by the same name still lights beta's bot
  const { container } = makeFakeDoc();
  const tasks = [
    { id: 'A-1', project: 'alpha', title: '核心模組', state: 'running', stage: 'dev', segment: 'dev', priority: 1,
      last_at: now - 30, live_state: 'live', live_worker: 'dev-1' },
  ];
  const root = renderStudio(container, tasks, {
    senseData: { last_sense_at: now - 4, active_workers_count: 2, active_workers: sameName },
  }, {}, now);
  const betaPin = root.findAll(n => n.dataset && n.dataset.agentId === 'proj:beta')[0];
  assert.ok(betaPin && !betaPin.className.includes('is-standby'), 'beta has an active worker: its bot is not on standby');
  const liveCards = root.findAll(n => n.dataset && n.dataset.untrackedLive === '1');
  assert.equal(liveCards.length, 1, 'beta\'s worker is shown once; alpha\'s is its task\'s worker');
  const devHead = root.findAll(n => n.dataset && n.dataset.bayKey === 'dev')[0];
  assert.equal(devHead.findAll(n => n.className === 'st-bay-num')[0].textContent, '2', 'two workers, two items on the dev line');
  destroyStudio(container);
});

test('studio: a worker on another project\'s task is counted once, at that task (not again as its own project\'s live worker)', () => {
  const now = 1_800_000_000;
  // The sensor files the worker under the repository it runs in (alpha); the task it is on belongs to beta
  const draw = (workers, tasks) => {
    const { container } = makeFakeDoc();
    const root = renderStudio(container, tasks, {
      senseData: { last_sense_at: now - 4, active_workers_count: workers.length, active_workers: workers },
    }, {}, now);
    const pin = id => root.findAll(n => n.dataset && n.dataset.agentId === id)[0];
    const out = {
      devHead: root.findAll(n => n.dataset && n.dataset.bayKey === 'dev')[0].findAll(n => n.className === 'st-bay-num')[0].textContent,
      running: root.findAll(n => n.className === 'st-pill is-live')[0].textContent,
      untracked: root.findAll(n => n.dataset && n.dataset.untrackedLive === '1').length,
      alphaStandby: Boolean(pin('proj:alpha') && pin('proj:alpha').className.includes('is-standby')),
    };
    destroyStudio(container);
    return out;
  };
  const betaTask = { id: 'B-1', project: 'beta', title: '跨專案執行', state: 'running', stage: 'dev', segment: 'dev', priority: 1,
    last_at: now - 30, live_state: 'live', live_stage: 'dev', live_worker: 'ops-run' };
  const alphaWaiting = { id: 'A-9', project: 'alpha', title: '等待中', state: 'waiting', stage: 'spec', segment: 'spec', priority: 2, last_at: now - 90 };

  // By name: beta's task names the worker, beta has no worker so named, alpha's worker is the one
  assert.deepEqual(draw([{ worktree: 'ops-run', project: 'alpha', stage: 'dev', agent: 'claude' }], [betaTask, alphaWaiting]),
    { devHead: '1', running: '運作中 1', untracked: 0, alphaStandby: true });
  // By task id: the sensor names the task itself
  assert.deepEqual(draw([{ worktree: 'wt-7', project: 'alpha', stage: 'dev', agent: 'claude', task_id: 'B-1' }],
    [{ ...betaTask, live_worker: '' }, alphaWaiting]),
    { devHead: '1', running: '運作中 1', untracked: 0, alphaStandby: true });
  // beta has its own worker by that name: alpha's is somebody else and stays alpha's live worker
  assert.deepEqual(draw([
    { worktree: 'ops-run', project: 'beta', stage: 'dev', agent: 'codex' },
    { worktree: 'ops-run', project: 'alpha', stage: 'dev', agent: 'claude' },
  ], [betaTask, alphaWaiting]), { devHead: '2', running: '運作中 2', untracked: 1, alphaStandby: false });
  // A worker nobody names is still its project's live worker
  assert.deepEqual(draw([{ worktree: 'solo', project: 'alpha', stage: 'dev', agent: 'claude' }], [betaTask, alphaWaiting]),
    { devHead: '2', running: '運作中 2', untracked: 1, alphaStandby: false });
});

test('studio: a sensor that stopped reporting lights nothing (its last worker list is not shown as live)', () => {
  const now = 1_800_000_000;
  const workers = [{ worktree: 'gamma-feat-sync', project: 'gamma', stage: 'dev', agent: 'codex', age_text: '9m' }];
  const draw = (senseData) => {
    const { container } = makeFakeDoc();
    const root = renderStudio(container, [], { senseData }, {}, now);
    const out = {
      cards: root.findAll(n => n.dataset && n.dataset.untrackedLive === '1').length,
      devCount: root.findAll(n => n.dataset && n.dataset.bayKey === 'dev')[0].findAll(n => n.className === 'st-bay-num')[0].textContent,
      gammaLit: root.findAll(n => n.dataset && n.dataset.agentId === 'proj:gamma').some(n => !n.className.includes('is-standby')),
    };
    destroyStudio(container);
    return out;
  };
  const snapshot = { last_sense_at: now - 4, active_workers_count: 1, active_workers: workers };
  assert.deepEqual(draw({ ...snapshot, stale_sensor: false }), { cards: 1, devCount: '1', gammaLit: true }, 'fresh: projected');
  assert.deepEqual(draw(snapshot), { cards: 1, devCount: '1', gammaLit: true }, 'no flag (an older server): treated as fresh');
  assert.deepEqual(draw({ ...snapshot, last_sense_at: now - 600, stale_sensor: true }), { cards: 0, devCount: '0', gammaLit: false },
    'stale: nobody can vouch for the list any more');
});

test('studio: a waiting-shelf row carries its task\'s C0-C3 complexity badge, like the station cards', () => {
  const now = 1_800_000_000;
  const { container } = makeFakeDoc();
  const queued = (id, complexity, extra = {}) => ({
    id, project: 'alpha', title: `排隊 ${id}`, state: 'ready', priority: 2, segment: 'dev', last_at: now - 60, complexity, ...extra,
  });
  const root = renderStudio(container, [
    queued('q-c0', 'C0'), queued('q-c1', 'C1'), queued('q-c2', 'C2'), queued('q-c3', 'C3'), queued('q-none', ''),
    queued('q-dep', 'C2', { state: 'waiting', live_state: 'queued', unmet_deps: ['q-c3'] }),
  ], {}, {}, now);
  const shown = {};
  for (const row of root.findAll(n => n.className && n.className.startsWith('st-q-row'))) {
    const badges = row.findAll(n => n.dataset && n.dataset.complexity);
    assert.ok(badges.length <= 1, 'one badge at most');
    shown[row.dataset.id] = badges.length ? `${badges[0].textContent}|${badges[0].className}` : '';
  }
  assert.deepEqual(shown, {
    'q-c0': 'C0|st-tier st-tier-c0', 'q-c1': 'C1|st-tier st-tier-c1', 'q-c2': 'C2|st-tier st-tier-c2', 'q-c3': 'C3|st-tier st-tier-c3',
    'q-none': '', 'q-dep': 'C2|st-tier st-tier-c2',
  });
  destroyStudio(container);
});

test('studio: Quick Dispatch Bauhaus custom project picker lists all active projects with swatches, custom slug & Esc close', async () => {
  const { doc, container } = makeFakeDoc();
  doc.listeners = {};
  doc.addEventListener = (k, fn) => { (doc.listeners[k] ||= []).push(fn); };
  doc.removeEventListener = (k, fn) => { doc.listeners[k] = (doc.listeners[k] || []).filter(x => x !== fn); };
  const now = 1_800_000_000;
  const dispatched = [];
  const projectMeta = {
    alpha: { id: 'alpha', label: '核心引擎', description: '', archived: false },
    beta: { id: 'beta', label: 'beta', description: '', archived: false },
    gamma: { id: 'gamma', label: '分析儀表', description: '', archived: false },
    delta: { id: 'delta', label: '已封存專案', description: '', archived: true },
  };
  const tasks = [
    { id: 't-a', project: 'alpha', title: '運作項目', state: 'running', priority: 1, segment: 'dev', last_at: now - 30 },
  ];

  const root = renderStudio(container, tasks, {
    dispatchOpen: true,
    projectMeta,
    archivedProjects: ['delta'],
  }, {
    onQuickDispatch: async payload => { dispatched.push(payload); return { ok: true, id: 'new-1' }; },
  }, now);

  // Trigger opens Bauhaus floating menu showing ALL 3 active projects (excluding archived delta) + custom option
  const trigger = root.findAll(n => n.className === 'st-proj-trigger')[0];
  const menu = root.findAll(n => n.className === 'st-proj-menu')[0];
  assert.ok(trigger && menu && menu.hidden === true);
  trigger.click();
  assert.equal(menu.hidden, false);
  const opts = menu.findAll(n => n.dataset && n.dataset.projOpt);
  assert.deepEqual(opts.map(o => o.dataset.projOpt), ['alpha', 'beta', 'gamma', '__custom__']);
  assert.ok(opts[0].findAll(n => n.className === 'st-proj-swatch').length === 1);
  assert.ok(opts[0].textContent.includes('核心引擎'));

  // Escape dismisses open dropdown menu cleanly
  (doc.listeners.keydown || []).forEach(fn => fn({ key: 'Escape' }));
  assert.equal(menu.hidden, true);

  // Re-open and pick 'gamma' -> updates hidden .st-df-proj value immediately
  trigger.click();
  opts[2].click();
  assert.equal(menu.hidden, true);
  assert.equal(root.findAll(n => n.className === 'st-df-proj')[0].value, 'gamma');

  // Pick '__custom__' -> reveals custom text input and submits custom project slug
  trigger.click();
  opts[3].click();
  const customInput = root.findAll(n => n.className === 'st-df-proj-custom')[0];
  assert.equal(customInput.hidden, false);
  customInput.value = 'omega';
  const titleInput = root.findAll(n => n.className === 'st-df-title')[0];
  titleInput.value = '自訂專案測試任務';
  const form = root.findAll(n => n.className === 'st-dispatch-form')[0];
  await form.listeners.submit[0]({ preventDefault() {} });
  assert.deepEqual(dispatched[0], { project: 'omega', title: '自訂專案測試任務', priority: 2, stage: 'dev' });
  destroyStudio(container);

  // Empty 0-project workspace shows custom text input directly and hides empty dropdown trigger
  const rootEmpty = renderStudio(container, [], { dispatchOpen: true }, {}, now);
  const emptyPicker = rootEmpty.findAll(n => n.className === 'st-proj-picker')[0];
  const emptyCustom = rootEmpty.findAll(n => n.className === 'st-df-proj-custom')[0];
  assert.equal(emptyPicker.hidden, true);
  assert.equal(emptyCustom.hidden, false);
  destroyStudio(container);
});

test('router & nav: ?view=parallel redirects to studio, disabled ?view=rpg / #rpg falls back cleanly to dashboard, and top nav keeps 6 active tabs', () => {
  assert.equal(ENABLE_RPG_VIEW, false);
  assert.deepEqual(VIEWS, ['dashboard', 'trends', 'studio', 'office', 'list', 'board', 'drafts']);
  assert.equal(parseQuery('?view=rpg').view, 'dashboard');
  assert.equal(parseQuery('?view=rpg&project=clay&days=14').view, 'dashboard');
  assert.equal(parseQuery('?view=rpg&project=clay&days=14').project, 'clay');
  assert.equal(parseQuery('?view=rpg&project=clay&days=14').days, 14);
  assert.equal(resolveInitialState('?view=rpg', new Storage()).view, 'dashboard');
  assert.equal(buildQuery({ view: 'rpg', days: 7 }), '/');
  assert.equal(buildQuery({ view: 'rpg', project: 'clay', days: 7 }), '/?project=clay');
  assert.equal(parseQuery('?view=parallel').view, 'studio');
  assert.equal(resolveInitialState('?view=parallel', new Storage()).view, 'studio');
  assert.equal(buildQuery({ view: 'parallel', days: 7 }), '/?view=studio');

  // Direct open of ?view=parallel replaces history entry with ?view=studio immediately.
  const win = new FakeWindow('?view=parallel');
  const seen = [];
  const router = createRouter({ win, storage: new Storage(), onChange: s => seen.push(s) });
  assert.equal(router.get().view, 'studio');
  assert.equal(win.location.search, '?view=studio');
  assert.deepEqual(win.stack.at(-1), ['replace', '/?view=studio']);

  // Browser history popstate jumping back to ?view=parallel also replaces cleanly to ?view=studio.
  win.location.search = '?view=parallel';
  win.listeners.popstate();
  assert.equal(router.get().view, 'studio');
  assert.equal(seen.at(-1).view, 'studio');
  assert.equal(win.location.search, '?view=studio');
  assert.deepEqual(win.stack.at(-1), ['replace', '/?view=studio']);

  // Programmatic navigation and switchView to retired parallel/pipeline aliases also normalize with replace: true.
  const navRes = router.navigate({ view: 'parallel' });
  assert.equal(navRes.view, 'studio');
  assert.equal(win.location.search, '?view=studio');
  assert.deepEqual(win.stack.at(-1), ['replace', '/?view=studio']);
  assert.equal(router.switchView('parallel').view, 'studio');
  assert.deepEqual(win.stack.at(-1), ['replace', '/?view=studio']);
  assert.equal(router.switchView('pipeline').view, 'studio');
  assert.deepEqual(win.stack.at(-1), ['replace', '/?view=studio']);
  router.destroy();

  // Direct open of ?view=rpg (and ?view=rpg&project=clay) replaces history entry back to default dashboard URL.
  const rpgWin = new FakeWindow('?view=rpg');
  const rpgSeen = [];
  const rpgRouter = createRouter({ win: rpgWin, storage: new Storage(), onChange: s => rpgSeen.push(s) });
  assert.equal(rpgRouter.get().view, 'dashboard');
  assert.equal(rpgWin.location.search, '');
  assert.deepEqual(rpgWin.stack.at(-1), ['replace', '/']);

  // popstate to ?view=rpg&project=clay strips view=rpg while keeping valid project param.
  rpgWin.location.search = '?view=rpg&project=clay';
  rpgWin.listeners.popstate();
  assert.equal(rpgRouter.get().view, 'dashboard');
  assert.equal(rpgRouter.get().project, 'clay');
  assert.equal(rpgSeen.at(-1).view, 'dashboard');
  assert.equal(rpgWin.location.search, '?project=clay');
  assert.deepEqual(rpgWin.stack.at(-1), ['replace', '/?project=clay']);

  // Programmatic navigate/switchView to rpg normalizes to dashboard with replaceState.
  assert.equal(rpgRouter.navigate({ view: 'rpg' }).view, 'dashboard');
  assert.equal(rpgWin.location.search, '?project=clay');
  assert.deepEqual(rpgWin.stack.at(-1), ['replace', '/?project=clay']);
  assert.equal(rpgRouter.switchView('rpg').view, 'dashboard');
  assert.deepEqual(rpgWin.stack.at(-1), ['replace', '/?project=clay']);
  rpgRouter.destroy();

  // Direct open and popstate of /#rpg clears hash via replaceState back to '/'.
  const hashWin = new FakeWindow('', '#rpg');
  const hashRouter = createRouter({ win: hashWin, storage: new Storage(), onChange: () => {} });
  assert.equal(hashRouter.get().view, 'dashboard');
  assert.equal(hashWin.location.hash, '');
  assert.deepEqual(hashWin.stack.at(-1), ['replace', '/']);
  hashWin.location.hash = '#rpg';
  hashWin.listeners.popstate();
  assert.equal(hashWin.location.hash, '');
  assert.deepEqual(hashWin.stack.at(-1), ['replace', '/']);
  hashRouter.destroy();

  // Top nav bar in index.html exposes strictly 6 active tabs (no parallel, drafts, or disabled rpg entry)
  // and drops eager rpg.css link & 魔導公會 text from the shell DOM.
  const html = readFileSync(new URL('../../../src/tt/ui/static/index.html', import.meta.url), 'utf8');
  const navMatch = html.match(/<nav aria-label="主要畫面">(.*?)<\/nav>/);
  assert.ok(navMatch, 'main nav must exist in index.html');
  const navButtons = [...navMatch[1].matchAll(/<button id="([^"]+)">([^<]+)<\/button>/g)].map(m => [m[1], m[2]]);
  assert.deepEqual(navButtons, [
    ['navDashboard', '總覽'],
    ['navTrends', '趨勢報表'],
    ['navStudio', '實況'],
    ['navOffice', '辦公室'],
    ['list', '列表'],
    ['board', '看板'],
  ]);
  assert.ok(!html.includes('navParallel'));
  assert.ok(!html.includes('navDrafts'));
  assert.ok(!html.includes('navRpg'));
  assert.ok(!html.includes('rpgCssLink'));
  assert.ok(!html.includes('魔導公會'));

  const appJs = readFileSync(new URL('../../../src/tt/ui/static/app.js', import.meta.url), 'utf8');
  assert.ok(!appJs.includes('/api/parallel/capabilities'));
  assert.ok(!appJs.includes('navParallel'));
});

test('app.js H1 dual-state: ENABLE_RPG_VIEW=false keeps 6 tabs with zero guild entry; flipping to true restores #navRpg after #navOffice and #rpgView aria-label', () => {
  const appJs = readFileSync(new URL('../../../src/tt/ui/static/app.js', import.meta.url), 'utf8');
  const from = appJs.indexOf('const NAV_IDS=');
  const to = appJs.indexOf('function stopStudioTicker(', from);
  assert.ok(from > 0 && to > from, 'NAV_IDS / markNav / ensureRpgNavEntry block must exist in app.js');
  assert.ok(appJs.includes("const navRpgBtn=ensureRpgNavEntry();if(navRpgBtn)navRpgBtn.onclick=()=>go('rpg');"));
  const block = appJs.slice(from, to);

  function makeHarness(flag) {
    const byId = new Map();
    const navChildren = [];
    const makeEl = (tag, id = '', text = '') => {
      const attrs = new Map();
      const el = {
        tagName: tag.toUpperCase(),
        textContent: text,
        type: '',
        onclick: null,
        get id() { return this._id || ''; },
        set id(v) { this._id = v; if (v) byId.set(v, this); },
        setAttribute(k, v) { attrs.set(k, String(v)); },
        getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
        removeAttribute(k) { attrs.delete(k); },
        insertAdjacentElement(pos, child) {
          assert.equal(pos, 'afterend');
          const idx = navChildren.indexOf(this);
          assert.ok(idx >= 0, 'target must be inside nav');
          navChildren.splice(idx + 1, 0, child);
          return child;
        },
      };
      if (id) el.id = id;
      return el;
    };
    for (const [tag, id, text] of [
      ['button', 'navDashboard', '總覽'],
      ['button', 'navTrends', '趨勢報表'],
      ['span', '', ''],
      ['button', 'navStudio', '實況'],
      ['button', 'navOffice', '辦公室'],
      ['span', '', ''],
      ['button', 'list', '列表'],
      ['button', 'board', '看板'],
    ]) navChildren.push(makeEl(tag, id, text));
    const rpgView = makeEl('section', 'rpgView', '');
    const navViewFor = (v) => (v === 'drafts' ? 'list' : (flag ? ['dashboard', 'trends', 'studio', 'office', 'rpg', 'list', 'board'] : ['dashboard', 'trends', 'studio', 'office', 'list', 'board']).includes(v) ? v : 'dashboard');
    const real = new Function('ENABLE_RPG_VIEW', '$', 'node', 'navViewFor', `
      let view = 'dashboard';
      ${block}
      return { NAV_IDS, ensureRpgNavEntry, markNav, setView: (v) => { view = v; }, getView: () => view };
    `)(flag, (id) => byId.get(id) || null, (tag, text) => makeEl(tag, '', text || ''), navViewFor);
    return { real, byId, navChildren, rpgView };
  }

  // 1. Flag OFF (default): strictly 6 nav buttons, zero #navRpg, zero aria-label on #rpgView
  const off = makeHarness(false);
  assert.equal(off.real.ensureRpgNavEntry(), null);
  assert.deepEqual(
    off.navChildren.filter(n => n.tagName === 'BUTTON').map(b => [b.id, b.textContent]),
    [['navDashboard', '總覽'], ['navTrends', '趨勢報表'], ['navStudio', '實況'], ['navOffice', '辦公室'], ['list', '列表'], ['board', '看板']],
  );
  assert.equal(off.byId.get('navRpg'), undefined);
  assert.equal(off.rpgView.getAttribute('aria-label'), null);
  assert.equal('rpg' in off.real.NAV_IDS, false);

  // 2. Flag ON: inserts 7th button #navRpg directly after #navOffice, sets #rpgView aria-label, clicks to 'rpg' and marks aria-current="page"
  const on = makeHarness(true);
  const btn = on.real.ensureRpgNavEntry();
  assert.ok(btn, 'enabled flag must create #navRpg');
  assert.equal(btn.id, 'navRpg');
  assert.equal(btn.type, 'button');
  assert.equal(btn.textContent, '魔導公會');
  assert.equal(on.real.ensureRpgNavEntry(), btn, 'idempotent: second call does not duplicate #navRpg');
  assert.deepEqual(
    on.navChildren.filter(n => n.tagName === 'BUTTON').map(b => [b.id, b.textContent]),
    [['navDashboard', '總覽'], ['navTrends', '趨勢報表'], ['navStudio', '實況'], ['navOffice', '辦公室'], ['navRpg', '魔導公會'], ['list', '列表'], ['board', '看板']],
  );
  assert.equal(on.rpgView.getAttribute('aria-label'), '魔導公會');
  const navigated = [];
  btn.onclick = () => { navigated.push('rpg'); on.real.setView('rpg'); on.real.markNav(); };
  btn.onclick();
  assert.deepEqual(navigated, ['rpg']);
  assert.equal(btn.getAttribute('aria-current'), 'page');
  assert.equal(btn.getAttribute('aria-pressed'), 'true');
  assert.equal(on.byId.get('navDashboard').getAttribute('aria-current'), null);
  assert.equal(on.byId.get('navOffice').getAttribute('aria-pressed'), 'false');
});

test('studio-scene: downstream --after / unmet_deps ready tasks never land on Shelf 0 even when tagged spec', () => {
  // Sliced downstream PR accidentally tagged stage="spec" -> Shelf 1 (待開發貨架), never Shelf 0.
  assert.equal(classifyShelfForTask({
    id: 'pr-2', state: 'ready', stage: 'spec', title: '實作第二階段核心 API', unmet_deps: ['pr-1'],
  }, 'queue'), 1);

  // Downstream PR tagged stage="spec" whose title/next_action is test/smoke/package -> Shelf 2 (待測試貨架).
  assert.equal(classifyShelfForTask({
    id: 'pr-3', state: 'ready', stage: 'spec', title: '回歸冒煙與包版驗證', unmet_deps: ['pr-2'],
  }, 'queue'), 2);
  assert.equal(classifyShelfForTask({
    id: 'pr-3b', state: 'ready', segment: 'spec', title: '上線前收尾', next_action: '執行冒煙測試與包版', unmet_deps: ['pr-2'],
  }, 'queue'), 2);

  // Downstream PR declared via handoff_ref after= or explicit after field also avoids Shelf 0.
  assert.equal(classifyShelfForTask({
    id: 'pr-4', state: 'ready', segment: 'spec', title: '串接前端面板', handoff_ref: 'after=pr-1|stage=spec',
  }, 'queue'), 1);
  assert.equal(classifyShelfForTask({
    id: 'pr-4b', state: 'ready', stage: 'spec', title: '全流程包版測試', after: ['pr-3'],
  }, 'queue'), 2);

  // Waiting-on-upstream phrasing containing test keywords does not falsely push a dev PR to Shelf 2.
  assert.equal(classifyShelfForTask({
    id: 'pr-5', state: 'ready', stage: 'spec', title: '實作結帳頁面', next_action: '等待前置 pr-1 回歸測試完成', unmet_deps: ['pr-1'],
  }, 'queue'), 1);

  // Negative control: unsplit ready spec task WITHOUT downstream dependencies still lands on Shelf 0.
  assert.equal(classifyShelfForTask({
    id: 'epic-0', state: 'ready', stage: 'spec', title: '尚未拆刀的大需求',
  }, 'queue'), 0);
});

test('studio: resolveEmployeeHeaderStatus stays bay-scoped (never leaks review/test/spec into dev card)', () => {
  const goldenGeom = computePipelineGeometry(DEFAULT_SOFTWARE_BLUEPRINT);

  // 1) Review-only (active review task + review worker(s)) NEVER leaks 審查中 into Bay 1 dev status
  assert.deepEqual(
    resolveEmployeeHeaderStatus(
      [
        { id: 'alpha-pr10', project: 'alpha', state: 'review', segment: 'ship' },
        { id: 'alpha-pr11', project: 'alpha', state: 'ready', segment: 'dev', unmet_deps: ['alpha-pr10'] },
      ],
      [{ project: 'alpha', worktree: 'alpha-rev-pr10' }],
      { status: 'waiting_review', bayIndex: 1 },
      goldenGeom,
      true,
    ),
    { statusText: '等前置', statusCls: 'is-waiting' },
  );
  assert.deepEqual(
    resolveEmployeeHeaderStatus(
      [{ id: 'alpha-pr10', project: 'alpha', state: 'review', segment: 'ship' }],
      [{ project: 'alpha', worktree: 'alpha-rev-pr10' }, { project: 'alpha', worktree: 'alpha-rev-pr11' }],
      { status: 'waiting_review', bayIndex: 1 },
      goldenGeom,
      true,
    ),
    { statusText: '待命', statusCls: 'is-standby' },
  );

  // 2) Dev + review: active dev returns 開發中; multiplier counts ONLY live dev workers
  assert.deepEqual(
    resolveEmployeeHeaderStatus(
      [
        { id: 'alpha-pr10', project: 'alpha', state: 'review', segment: 'ship' },
        { id: 'alpha-pr11', project: 'alpha', state: 'running', segment: 'dev', next_action: '實作核心邏輯' },
      ],
      [{ project: 'alpha', worktree: 'alpha-dev-pr11' }, { project: 'alpha', worktree: 'alpha-rev-pr10' }],
      { status: 'working', bayIndex: 1 },
      goldenGeom,
      true,
    ),
    { statusText: '開發中', statusCls: 'is-live' },
  );
  assert.deepEqual(
    resolveEmployeeHeaderStatus(
      [{ id: 'alpha-pr11', project: 'alpha', state: 'running', segment: 'dev', next_action: '實作核心邏輯' }],
      [
        { project: 'alpha', worktree: 'alpha-dev-a' },
        { project: 'alpha', worktree: 'alpha-dev-b' },
        { project: 'alpha', worktree: 'alpha-rev-pr10' },
      ],
      { status: 'working', bayIndex: 1 },
      goldenGeom,
      true,
    ),
    { statusText: '開發中 ×2', statusCls: 'is-live' },
  );

  // 3) Test-only / Spec-only / waiting_review NEVER return 測試中 / 規劃中 / 送審中 for Bay 1 dev employee
  assert.deepEqual(
    resolveEmployeeHeaderStatus(
      [{ id: 'alpha-qa1', project: 'alpha', state: 'running', segment: 'dev', next_action: '回歸測試中' }],
      [{ project: 'alpha', worktree: 'alpha-qa-1' }],
      { status: 'working', bayIndex: 1 },
      goldenGeom,
      true,
    ),
    { statusText: '待命', statusCls: 'is-standby' },
  );
  assert.deepEqual(
    resolveEmployeeHeaderStatus(
      [],
      [{ project: 'alpha', worktree: 'alpha-qa-1' }, { project: 'alpha', worktree: 'alpha-e2e-2' }],
      { status: 'working', bayIndex: 1 },
      goldenGeom,
      true,
    ),
    { statusText: '待命', statusCls: 'is-standby' },
  );
  assert.deepEqual(
    resolveEmployeeHeaderStatus(
      [{ id: 'alpha-spec1', project: 'alpha', state: 'running', segment: 'spec' }],
      [],
      { status: 'waiting_spec', bayIndex: 1 },
      goldenGeom,
      true,
    ),
    { statusText: '待命', statusCls: 'is-standby' },
  );
  assert.deepEqual(
    resolveEmployeeHeaderStatus([], [], { status: 'waiting_spec', bayIndex: 1 }, goldenGeom, true),
    { statusText: '待命', statusCls: 'is-standby' },
  );
  assert.deepEqual(
    resolveEmployeeHeaderStatus(
      [{ id: 'alpha-next', project: 'alpha', state: 'ready', unmet_deps: ['alpha-pr10'] }],
      [],
      { status: 'waiting_review', bayIndex: 1 },
      goldenGeom,
      true,
    ),
    { statusText: '等前置', statusCls: 'is-waiting' },
  );

  // 4) Local alert (Bay 1) -> 開發中; away alert (Bay 3 decision) -> 待命
  assert.deepEqual(
    resolveEmployeeHeaderStatus(
      [{ id: 'alpha-blk', project: 'alpha', state: 'blocked', segment: 'dev' }],
      [],
      { status: 'alert', bayIndex: 1 },
      goldenGeom,
      true,
    ),
    { statusText: '開發中', statusCls: 'is-live' },
  );
  assert.deepEqual(
    resolveEmployeeHeaderStatus(
      [{ id: 'alpha-dec', project: 'alpha', state: 'decision', segment: 'ship' }],
      [],
      { status: 'standby', bayIndex: 1 },
      goldenGeom,
      true,
    ),
    { statusText: '待命', statusCls: 'is-standby' },
  );

  // 5) Locked ready -> 等前置; unlocked ready -> 待開工; waiting -> 等待中; empty/draft -> 待命
  assert.deepEqual(
    resolveEmployeeHeaderStatus(
      [{ id: 'alpha-pr11', project: 'alpha', state: 'ready', unmet_deps: ['alpha-pr10'] }],
      [],
      { status: 'standby', bayIndex: 1 },
      goldenGeom,
      true,
    ),
    { statusText: '等前置', statusCls: 'is-waiting' },
  );
  assert.deepEqual(
    resolveEmployeeHeaderStatus(
      [
        { id: 'alpha-pr11', project: 'alpha', state: 'ready', unmet_deps: ['alpha-pr10'] },
        { id: 'alpha-free', project: 'alpha', state: 'ready', unmet_deps: [] },
      ],
      [],
      { status: 'standby', bayIndex: 1 },
      goldenGeom,
      true,
    ),
    { statusText: '待開工', statusCls: 'is-ready' },
  );
  assert.deepEqual(
    resolveEmployeeHeaderStatus(
      [{ id: 'alpha-wait', project: 'alpha', state: 'waiting', wait_for: '外部確認' }],
      [],
      { status: 'standby', bayIndex: 1 },
      goldenGeom,
      true,
    ),
    { statusText: '等待中', statusCls: 'is-waiting' },
  );
  assert.deepEqual(
    resolveEmployeeHeaderStatus([], [], { status: 'standby', bayIndex: 1 }, goldenGeom, true),
    { statusText: '待命', statusCls: 'is-standby' },
  );

  // 6) Custom blueprint (content-studio: research / draft / produce / approve / publish)
  const contentGeom = computePipelineGeometry(BUILTIN_BLUEPRINTS['content-studio']);
  assert.deepEqual(
    resolveEmployeeHeaderStatus(
      [
        { id: 'beta-1', project: 'beta', state: 'running', stage: 'draft' },
        { id: 'beta-2', project: 'beta', state: 'review', stage: 'approve' },
      ],
      [],
      { bayIndex: 1 },
      contentGeom,
      false,
    ),
    { statusText: '撰寫中', statusCls: 'is-live' },
  );
  assert.deepEqual(
    resolveEmployeeHeaderStatus(
      [{ id: 'beta-2', project: 'beta', state: 'review', stage: 'approve' }],
      [],
      { bayIndex: 1 },
      contentGeom,
      false,
    ),
    { statusText: '待命', statusCls: 'is-standby' },
  );
  assert.deepEqual(
    resolveEmployeeHeaderStatus(
      [{ id: 'beta-prod', project: 'beta', state: 'running', stage: 'produce' }],
      [],
      { bayIndex: 1 },
      contentGeom,
      false,
    ),
    { statusText: '待命', statusCls: 'is-standby' },
  );
  assert.deepEqual(
    resolveEmployeeHeaderStatus(
      [{ id: 'beta-prod', project: 'beta', state: 'running', stage: 'produce' }],
      [],
      { bayIndex: 2 },
      contentGeom,
      false,
    ),
    { statusText: '後製中', statusCls: 'is-live' },
  );
  assert.deepEqual(
    resolveEmployeeHeaderStatus(
      [{ id: 'beta-3', project: 'beta', state: 'ready', stage: 'draft', unmet_deps: ['beta-1'] }],
      [],
      { bayIndex: 1 },
      contentGeom,
      false,
    ),
    { statusText: '等前置', statusCls: 'is-waiting' },
  );
  assert.deepEqual(
    resolveEmployeeHeaderStatus([], [], { bayIndex: 1 }, contentGeom, false),
    { statusText: '待命', statusCls: 'is-standby' },
  );
});

test('studio: partitionEmployeeTasks cleanly separates local dev/ready/waiting tasks from away review/test/spec tasks', () => {
  const goldenGeom = computePipelineGeometry(DEFAULT_SOFTWARE_BLUEPRINT);
  const openTasks = [
    { id: 'alpha-dev', project: 'alpha', state: 'running', segment: 'dev', next_action: '實作核心' },
    { id: 'alpha-ready', project: 'alpha', state: 'ready', segment: 'dev' },
    { id: 'alpha-locked', project: 'alpha', state: 'ready', segment: 'dev', unmet_deps: ['alpha-rev'] },
    { id: 'alpha-wait', project: 'alpha', state: 'waiting', segment: 'dev', wait_for: '外部確認' },
    { id: 'alpha-paused', project: 'alpha', state: 'running', segment: 'dev', paused: true },
    { id: 'alpha-blk-dev', project: 'alpha', state: 'blocked', segment: 'dev' },
    { id: 'alpha-rev', project: 'alpha', state: 'review', segment: 'ship' },
    { id: 'alpha-test', project: 'alpha', state: 'running', stage: 'test', segment: 'dev' },
    { id: 'alpha-spec', project: 'alpha', state: 'running', segment: 'spec' },
    { id: 'alpha-dec-ship', project: 'alpha', state: 'decision', segment: 'ship' },
    { id: 'alpha-dec-spec', project: 'alpha', state: 'decision', segment: 'spec' },
    { id: 'alpha-closed', project: 'alpha', state: 'closed', segment: 'ship' },
  ];
  const { localTasks, awayTasks } = partitionEmployeeTasks(openTasks, goldenGeom, 'dev', []);
  assert.deepEqual(
    localTasks.map(t => t.id),
    ['alpha-dev', 'alpha-ready', 'alpha-locked', 'alpha-wait', 'alpha-paused', 'alpha-blk-dev'],
  );
  assert.deepEqual(
    awayTasks.map(t => t.id),
    ['alpha-rev', 'alpha-test', 'alpha-spec', 'alpha-dec-ship', 'alpha-dec-spec'],
  );

  // Custom blueprint (content-studio): Bay 1 draft vs Bay 2 produce isolation
  const contentGeom = computePipelineGeometry(BUILTIN_BLUEPRINTS['content-studio']);
  const contentTasks = [
    { id: 'beta-res', project: 'beta', state: 'running', stage: 'research' },
    { id: 'beta-draft', project: 'beta', state: 'running', stage: 'draft' },
    { id: 'beta-prod', project: 'beta', state: 'running', stage: 'produce' },
    { id: 'beta-app', project: 'beta', state: 'review', stage: 'approve' },
    { id: 'beta-q', project: 'beta', state: 'ready', stage: 'draft' },
  ];
  const bay1Part = partitionEmployeeTasks(contentTasks, contentGeom, 'draft', []);
  assert.deepEqual(bay1Part.localTasks.map(t => t.id), ['beta-draft', 'beta-q']);
  assert.deepEqual(bay1Part.awayTasks.map(t => t.id), ['beta-res', 'beta-prod', 'beta-app']);
  const bay2Part = partitionEmployeeTasks(contentTasks, contentGeom, 'produce', []);
  assert.deepEqual(bay2Part.localTasks.map(t => t.id), ['beta-prod', 'beta-q']);
  assert.deepEqual(bay2Part.awayTasks.map(t => t.id), ['beta-res', 'beta-draft', 'beta-app']);
});

test('studio: collectLiveWorkerEntries maps golden & custom stageShort and deduplicates preserving order', () => {
  const goldenGeom = computePipelineGeometry(DEFAULT_SOFTWARE_BLUEPRINT);
  const entries = collectLiveWorkerEntries(
    [
      { worktree: 'alpha-rev-pr10' },
      { worktree: 'alpha-dev-pr11' },
      { label: 'alpha-rev-pr10', stage: 'dev' }, // duplicate label must be ignored
      { worktree: 'alpha-qa-smoke' },
      'alpha-spec-plan',
    ],
    'alpha-dev-pr11', // duplicate fallback ignored
    goldenGeom,
    true,
  );
  assert.deepEqual(entries, [
    { label: 'alpha-rev-pr10', stage: 'review', stageShort: '審查' },
    { label: 'alpha-dev-pr11', stage: 'dev', stageShort: '開發' },
    { label: 'alpha-qa-smoke', stage: 'test', stageShort: '測試' },
    { label: 'alpha-spec-plan', stage: 'spec', stageShort: '規劃' },
  ]);

  // Unique fallbackWorker is appended with inferred stage
  assert.deepEqual(
    collectLiveWorkerEntries([], 'beta-rev-pr9', goldenGeom, true),
    [{ label: 'beta-rev-pr9', stage: 'review', stageShort: '審查' }],
  );

  // Disabled sensingRoles returns empty array
  assert.deepEqual(
    collectLiveWorkerEntries([{ worktree: 'alpha-rev-pr10' }], 'alpha-dev-1', goldenGeom, false),
    [],
  );

  // Custom blueprint looks up stage.short_label when matched and leaves unmatched blank
  const contentGeom = computePipelineGeometry(BUILTIN_BLUEPRINTS['content-studio']);
  assert.deepEqual(
    collectLiveWorkerEntries(
      [
        { label: 'beta-cut-1', stage: 'produce' },
        { label: 'beta-misc-1' },
      ],
      null,
      contentGeom,
      true,
    ),
    [
      { label: 'beta-cut-1', stage: 'produce', stageShort: '後製' },
      { label: 'beta-misc-1', stage: 'dev', stageShort: '' },
    ],
  );
});

test('studio: Employee Command Card isolates review worker & task into read-only handoff footer, keeps 等前置 locks & aligned hover card', () => {
  const { container } = makeFakeDoc();
  const now = 1_800_000_000;
  const openedTaskIds = [];
  const tasks = [
    {
      id: 'alpha-pr10', project: 'alpha', title: 'PR-10 核心同步模組', state: 'review', priority: 1, segment: 'ship',
      live_state: 'live', live_worker: 'alpha-rev-pr10', last_at: now - 45, next_action: '獨立審查中',
    },
    {
      id: 'alpha-pr11', project: 'alpha', title: 'PR-11 下游介面串接', state: 'ready', priority: 2, segment: 'dev',
      unmet_deps: ['alpha-pr10'], last_at: now - 120, next_action: '等待前置 PR-10',
    },
    {
      id: 'alpha-pr12', project: 'alpha', title: 'PR-12 回歸整合測試', state: 'ready', priority: 2, segment: 'dev',
      unmet_deps: ['alpha-pr10', 'alpha-pr11'], last_at: now - 150, next_action: '等待前置合併',
    },
    {
      id: 'alpha-wait-ext', project: 'alpha', title: '等待外部驗收項目', state: 'waiting', priority: 3, segment: 'dev',
      wait_for: '外部環境就緒', last_at: now - 200,
    },
  ];
  const root = renderStudio(container, tasks, {
    senseData: {
      active_workers: [{ project: 'alpha', worktree: 'alpha-rev-pr10', agent: 'claude', pr_num: 10 }],
    },
  }, {
    onOpenTask: id => { openedTaskIds.push(id); },
  }, now);

  // Open alpha Bay 1 Employee Command Card
  const alphaPin = root.findAll(n => n.dataset && n.dataset.project === 'alpha' && n.className.includes('is-bay1'))[0];
  assert.ok(alphaPin);
  alphaPin.click();

  const empPop = root.findAll(n => n.className.includes('st-emp-popover'))[0];
  assert.ok(empPop && !empPop.hidden);

  // Header shows 等前置 (is-waiting) — NEVER leaks 審查中 into Bay 1 dev card!
  const statusEl = empPop.findAll(n => n.className && n.className.startsWith('st-emp-status '))[0];
  assert.ok(statusEl);
  assert.equal(statusEl.textContent, '等前置');
  assert.equal(statusEl.className, 'st-emp-status is-waiting');

  // Review worker alpha-rev-pr10 MUST NOT appear inside .st-emp-workers of Bay 1 dev card
  assert.equal(empPop.findAll(n => n.className === 'st-emp-workers').length, 0);
  assert.ok(!empPop.textContent.includes('alpha-rev-pr10'));

  // Main .st-emp-list renders ONLY localTasks (alpha-pr11, alpha-pr12, alpha-wait-ext), NOT alpha-pr10
  const empList = empPop.findAll(n => n.className === 'st-emp-list')[0];
  assert.ok(empList);
  const listTaskIds = empList.findAll(n => n.className && n.className.startsWith('st-emp-task ')).map(n => n.dataset.taskId);
  assert.deepEqual(listTaskIds, ['alpha-pr11', 'alpha-pr12', 'alpha-wait-ext']);

  // Locked ready task rows show 等前置 capsule (is-waiting) + .st-emp-lock immediately after title
  const pr11Row = empPop.findAll(n => n.className.startsWith('st-emp-task ') && n.dataset.taskId === 'alpha-pr11')[0];
  assert.ok(pr11Row);
  const pr11State = pr11Row.findAll(n => n.className && n.className.startsWith('st-emp-state '))[0];
  assert.equal(pr11State.textContent, '等前置');
  assert.equal(pr11State.className, 'st-emp-state is-waiting');
  const pr11TitleIdx = pr11Row.children.findIndex(c => c.className === 'st-emp-task-title');
  const pr11Lock = pr11Row.children[pr11TitleIdx + 1];
  assert.ok(pr11Lock && pr11Lock.className === 'st-emp-lock');
  assert.equal(pr11Lock.title, '前置任務完成後將自動解鎖派工');
  assert.ok(pr11Lock.findAll(n => (n.getAttribute('class') || '').includes('st-ic-lock')).length === 1);
  assert.equal(pr11Lock.textContent.trim(), '等待前置：alpha-pr10');

  const pr12Row = empPop.findAll(n => n.className.startsWith('st-emp-task ') && n.dataset.taskId === 'alpha-pr12')[0];
  const pr12Lock = pr12Row.findAll(n => n.className === 'st-emp-lock')[0];
  assert.ok(pr12Lock && pr12Lock.textContent.trim() === '等待前置：alpha-pr10、alpha-pr11');

  // Waiting task with wait_for renders .st-emp-lock too
  const waitRow = empPop.findAll(n => n.className.startsWith('st-emp-task ') && n.dataset.taskId === 'alpha-wait-ext')[0];
  const waitLock = waitRow.findAll(n => n.className === 'st-emp-lock')[0];
  assert.ok(waitLock && waitLock.textContent.trim() === '等待前置：外部環境就緒');

  // Away review task alpha-pr10 appears ONLY in read-only .st-emp-handoff footer with bay label & 查看 button
  const handoff = empPop.findAll(n => n.className === 'st-emp-handoff')[0];
  assert.ok(handoff);
  const hLabel = handoff.findAll(n => n.className === 'st-emp-handoff-label')[0];
  assert.equal(hLabel.textContent, '已交棒他站（1）');
  const hRows = handoff.findAll(n => n.className === 'st-emp-handoff-row');
  assert.equal(hRows.length, 1);
  assert.equal(hRows[0].dataset.taskId, 'alpha-pr10');
  assert.equal(hRows[0].findAll(n => n.className && n.className.startsWith('st-emp-handoff-bay'))[0].textContent, '05 審查關');
  assert.ok(hRows[0].textContent.includes('alpha-pr10'));
  assert.ok(hRows[0].textContent.includes('PR-10 核心同步模組'));
  const hBtns = hRows[0].findAll(n => n.tag === 'button');
  assert.equal(hBtns.length, 1);
  assert.equal(hBtns[0].textContent, '查看');
  assert.equal(handoff.findAll(n => n.dataset && n.dataset.empState).length, 0);
  hBtns[0].click();
  assert.deepEqual(openedTaskIds, ['alpha-pr10']);
  assert.equal(empPop.hidden, true);
  destroyStudio(container);

  // Away-only project (0 localTasks, 2 awayTasks: review + spec): calm empty note + handoff footer + 待命 status
  const awayOnlyTasks = [
    { id: 'alpha-pr1', project: 'alpha', title: '審查中項目', state: 'review', priority: 1, segment: 'ship', last_at: now - 30 },
    { id: 'alpha-pr3', project: 'alpha', title: '規劃中規格', state: 'running', priority: 2, segment: 'spec', last_at: now - 40 },
  ];
  const awayRoot = renderStudio(container, awayOnlyTasks, {
    senseData: { active_workers: [{ project: 'alpha', worktree: 'alpha-rev-pr1', agent: 'claude', pr_num: 1 }] },
  }, {}, now);
  const awayPin = awayRoot.findAll(n => n.dataset && n.dataset.project === 'alpha' && n.className.includes('is-bay1'))[0];
  assert.ok(awayPin);
  awayPin.click();
  const awayPop = awayRoot.findAll(n => n.className.includes('st-emp-popover'))[0];
  assert.ok(awayPop && !awayPop.hidden);
  assert.equal(awayPop.findAll(n => n.className && n.className.startsWith('st-emp-status '))[0].textContent, '待命');
  assert.equal(awayPop.findAll(n => n.className === 'st-emp-workers').length, 0);
  assert.equal(awayPop.findAll(n => n.className === 'st-emp-list').length, 0);
  const calmEmpty = awayPop.findAll(n => n.className === 'st-emp-empty')[0];
  assert.ok(calmEmpty && calmEmpty.textContent === '本工位目前空閒，專案任務已交棒至其他站點。');
  const awayHandoff = awayPop.findAll(n => n.className === 'st-emp-handoff')[0];
  assert.ok(awayHandoff && awayHandoff.textContent.includes('已交棒他站（2）'));
  assert.ok(awayHandoff.textContent.includes('05 審查關'));
  assert.ok(awayHandoff.textContent.includes('02 指揮官室'));
  destroyStudio(container);

  // Mixed live dev + test + review: .st-emp-workers shows ONLY dev worker, .st-emp-handoff shows 04 審查關 & 03 測試台
  const mixedTasks = [
    { id: 'alpha-pr11', project: 'alpha', title: 'PR-11 開發中', state: 'running', priority: 1, segment: 'dev', next_action: '實作核心', last_at: now - 20 },
    { id: 'alpha-pr12', project: 'alpha', title: 'PR-12 測試中', state: 'running', stage: 'test', priority: 2, segment: 'dev', last_at: now - 30 },
    { id: 'alpha-pr10', project: 'alpha', title: 'PR-10 審查中', state: 'review', priority: 1, segment: 'ship', last_at: now - 40 },
  ];
  const mixedRoot = renderStudio(container, mixedTasks, {
    senseData: {
      active_workers: [
        { project: 'alpha', worktree: 'alpha-dev-pr11', agent: 'claude', pr_num: 11 },
        { project: 'alpha', worktree: 'alpha-rev-pr10', agent: 'codex', pr_num: 10 },
      ],
    },
  }, {}, now);
  const mixedPin = mixedRoot.findAll(n => n.dataset && n.dataset.project === 'alpha' && n.className.includes('is-bay1'))[0];
  mixedPin.click();
  const mixedPop = mixedRoot.findAll(n => n.className.includes('st-emp-popover'))[0];
  assert.equal(mixedPop.findAll(n => n.className && n.className.startsWith('st-emp-status '))[0].textContent, '開發中');
  const mixedStrip = mixedPop.findAll(n => n.className === 'st-emp-workers')[0];
  assert.ok(mixedStrip);
  assert.ok(mixedStrip.textContent.includes('LIVE · 開發'));
  assert.ok(mixedStrip.textContent.includes('alpha-dev-pr11'));
  assert.ok(!mixedStrip.textContent.includes('alpha-rev-pr10'));
  const mixedHandoff = mixedPop.findAll(n => n.className === 'st-emp-handoff')[0];
  assert.ok(mixedHandoff && mixedHandoff.textContent.includes('已交棒他站（2）'));
  assert.ok(mixedHandoff.textContent.includes('05 審查關'));
  assert.ok(mixedHandoff.textContent.includes('04 測試台'));
  destroyStudio(container);

  // Hover card for live-only non-dev external worker aligns stage badge, card class, and chip text
  const hoverTasks = [
    {
      id: 'beta-dec', project: 'beta', title: '待決策發版項', state: 'decision', priority: 1, segment: 'ship',
      last_at: now - 30,
    },
  ];
  const hoverRoot = renderStudio(container, hoverTasks, {
    senseData: {
      active_workers: [{ project: 'beta', worktree: 'beta-qa-smoke', agent: 'codex' }],
    },
  }, {}, now);
  const betaPin = hoverRoot.findAll(n => n.dataset && n.dataset.project === 'beta' && n.className.includes('is-bay1'))[0];
  assert.ok(betaPin);
  (betaPin.listeners.mouseenter || []).forEach(fn => fn());
  const hcard = hoverRoot.findAll(n => n.className && n.className.includes('st-hover-card'))[0];
  assert.ok(hcard && !hcard.hidden);
  assert.equal(hcard.className, 'st-hover-card st-stage-test');
  assert.ok(hcard.findAll(n => n.className === 'st-hc-badge st-stage-test' && n.textContent === '專案工位 · 測試中').length === 1);
  const hChip = hcard.findAll(n => n.className && n.className.startsWith('st-live-chip'))[0];
  assert.ok(hChip && hChip.className === 'st-live-chip is-stage-test');
  assert.equal(hChip.textContent, 'LIVE · 測試 · beta-qa-smoke');
  destroyStudio(container);
});

test('studio-scene & studio: 6-stage SRE deploy routing, Bay 4 pin/card/buttons, NON_DEV_LINE sre, employee isolation & legacy 5-stage dynamic fallback', () => {
  const now = 1_800_000_000;

  // 1) inferWorkerStage recognizes explicit 2nd-token sre/deploy and token fallback
  assert.equal(inferWorkerStage('alpha-sre-rollout'), 'deploy');
  assert.equal(inferWorkerStage('alpha-deploy-v2'), 'deploy');
  assert.equal(inferWorkerStage('beta_sre_ops'), 'deploy');
  assert.equal(inferWorkerStage('beta_deploy_prod'), 'deploy');
  assert.equal(inferWorkerStage('remote-sre'), 'deploy');
  assert.equal(inferWorkerStage('svc-deployer-01'), 'deploy');
  assert.equal(inferWorkerStage('svc-rollout-west'), 'deploy');
  // Review/test/spec explicit 2nd-token precedence still wins over trailing deploy tokens
  assert.equal(inferWorkerStage('alpha-rev-deploy'), 'review');
  assert.equal(inferWorkerStage('alpha-qa-deploy'), 'test');
  assert.equal(inferWorkerStage('alpha-spec-deploy'), 'spec');

  // 2) Stage & shelf routing for deploy (Shelf 4 待部署, Bay 4 05 SRE 部署, aliases sre/ship)
  assert.equal(classifyStage({ id: 'a-dep', state: 'running', stage: 'deploy', segment: 'ship' }), 'deploy');
  assert.equal(classifyStage({ id: 'a-sre', state: 'running', stage: 'sre', segment: 'ship' }), 'deploy');
  assert.equal(classifyStage({ id: 'a-ship', state: 'running', stage: 'ship', segment: 'ship' }), 'deploy');
  assert.equal(classifyStage({ id: 'a-kw', state: 'running', segment: 'dev', next_action: '執行 SRE 滾動部署' }), 'deploy');
  assert.equal(
    classifyStage(
      { id: 'a-live-dep', project: 'alpha', state: 'running', segment: 'dev', next_action: '推進中' },
      { activeWorkers: [{ project: 'alpha', worktree: 'alpha-sre-rollout', stage: 'deploy', runner: 'remote-sre' }] },
    ),
    'deploy',
  );
  assert.equal(bayIndexForStage({ id: 'a-dep', stage: 'deploy' }, 'deploy'), 4);
  assert.equal(bayIndexForStage({ id: 'a-done', state: 'closed' }, 'done'), 5);
  assert.equal(classifyShelfForTask({ id: 'q-dep', state: 'ready', stage: 'deploy', segment: 'ship' }, 'queue'), 4);
  assert.equal(classifyShelfForTask({ id: 'q-sre', state: 'ready', stage: 'sre', segment: 'ship' }, 'queue'), 4);
  assert.equal(classifyShelfForTask({ id: 'q-kw', state: 'ready', segment: 'ship', next_action: '部署正式節點' }, 'queue'), 4);
  assert.equal(SHELVES[4].shortLabel, '待部署');
  assert.equal(SHELVES[4].targetBay, 4);

  // 3) Conveyor transitions: review -> deploy -> done AND direct review -> done fast-skip + deploy -> dev rework
  const tFlow = { id: 'alpha-flow', project: 'alpha', title: '正式節點上線', state: 'review', segment: 'ship' };
  const tSkip = { id: 'beta-skip', project: 'beta', title: '純文件直出交付', state: 'review', segment: 'ship' };
  const tBack = { id: 'alpha-back', project: 'alpha', title: '回滾重做項目', state: 'running', stage: 'deploy', segment: 'ship' };
  const act0 = [
    { task: tFlow, stage: 'review' },
    { task: tSkip, stage: 'review' },
    { task: tBack, stage: 'deploy' },
  ];
  const lay0 = computeStageLayout(act0, { projects: ['alpha', 'beta'], allTasks: [tFlow, tSkip, tBack] });
  const h0 = diffTaskTransitions(new Map(), act0, [tFlow, tSkip, tBack], lay0, { hydrated: false });

  const tFlowDep = { ...tFlow, state: 'running', stage: 'deploy' };
  const tSkipDone = { ...tSkip, state: 'closed' };
  const tBackDev = { ...tBack, state: 'running', stage: 'dev', segment: 'dev' };
  const act1 = [
    { task: tFlowDep, stage: 'deploy' },
    { task: tBackDev, stage: 'dev' },
  ];
  const lay1 = computeStageLayout(act1, { projects: ['alpha', 'beta'], allTasks: [tFlowDep, tSkipDone, tBackDev] });
  const d1 = diffTaskTransitions(h0.nextMap, act1, [tFlowDep, tSkipDone, tBackDev], lay1, { hydrated: true, nextCrateSeq: 1 });

  const trToDeploy = d1.transitions.find(c => c.taskId === 'alpha-flow');
  const trFastSkip = d1.transitions.find(c => c.taskId === 'beta-skip');
  const trDeployRework = d1.transitions.find(c => c.taskId === 'alpha-back');
  assert.ok(trToDeploy && trToDeploy.fromBay === 3 && trToDeploy.toBay === 4 && trToDeploy.toStage === 'deploy' && trToDeploy.rework === false);
  assert.ok(trFastSkip && trFastSkip.fromBay === 3 && trFastSkip.toBay === 5 && trFastSkip.toStage === 'done' && trFastSkip.isTerminal === true);
  assert.ok(trDeployRework && trDeployRework.fromBay === 4 && trDeployRework.toBay === 1 && trDeployRework.rework === true && trDeployRework.dir === -1);

  // deploy -> done ship confetti on next transition
  const tFlowDone = { ...tFlowDep, state: 'closed' };
  const act2 = [{ task: tBackDev, stage: 'dev' }];
  const lay2 = computeStageLayout(act2, { projects: ['alpha', 'beta'], allTasks: [tFlowDone, tSkipDone, tBackDev] });
  const d2 = diffTaskTransitions(d1.nextMap, act2, [tFlowDone, tSkipDone, tBackDev], lay2, { hydrated: true, nextCrateSeq: d1.nextCrateSeq });
  const trDeployShip = d2.transitions.find(c => c.taskId === 'alpha-flow');
  assert.ok(trDeployShip && trDeployShip.fromBay === 4 && trDeployShip.toBay === 5 && trDeployShip.isTerminal === true);
  const stShip = createInitialState();
  stShip.transitCrates = [structuredClone(trDeployShip)];
  let shippedCount = 0;
  for (let i = 0; i < 80 && stShip.transitCrates.length > 0; i += 1) {
    const ev = stepState(stShip);
    shippedCount += ev.shipped.length;
  }
  assert.equal(shippedCount, 1);
  assert.ok(stShip.confetti.length > 0);

  // 4) NON_DEV_LINE_PROJECTS excludes 'sre' from Bay 1 desks while keeping it in filter pills & Quick Dispatch picker
  assert.equal(NON_DEV_LINE_PROJECTS.has('ops'), true);
  assert.equal(NON_DEV_LINE_PROJECTS.has('sre'), true);
  const rosterTasks = [
    { id: 'alpha-1', project: 'alpha', title: '開發任務', state: 'running', segment: 'dev', last_at: now - 60, next_action: '開發實作' },
    { id: 'alpha-dep', project: 'alpha', title: '部署任務', state: 'running', stage: 'deploy', segment: 'ship', live_state: 'live', live_worker: 'remote-sre', last_at: now - 30, next_action: '滾動部署' },
    { id: 'beta-rev', project: 'beta', title: '審查任務', state: 'review', segment: 'ship', last_at: now - 90, next_action: '獨立審查' },
    { id: 'sre-1', project: 'sre', title: '節點憑證續期', state: 'ready', stage: 'deploy', segment: 'ship', last_at: now - 120, next_action: '待部署巡檢' },
  ];
  const { devLineProjects, filterProjects } = buildStudioProjectRosters(rosterTasks, { nowSec: now });
  assert.equal(devLineProjects.includes('sre'), false);
  assert.equal(filterProjects.includes('sre'), true);

  // 5) partitionEmployeeTasks & resolveEmployeeHeaderStatus isolate deploy tasks & deploy workers cleanly
  const alphaOpen = [
    { id: 'alpha-dep', project: 'alpha', title: '部署中 PR', state: 'running', stage: 'deploy', segment: 'ship' },
    { id: 'alpha-ready', project: 'alpha', title: '待開發 PR', state: 'ready', segment: 'dev' },
  ];
  const deployOnlyWorker = [{ project: 'alpha', worktree: 'alpha-sre-rollout', stage: 'deploy', runner: 'remote-sre' }];
  const part = partitionEmployeeTasks(alphaOpen, null, 'dev', deployOnlyWorker);
  assert.deepEqual(part.localTasks.map(t => t.id), ['alpha-ready']);
  assert.deepEqual(part.awayTasks.map(t => t.id), ['alpha-dep']);
  const hdrWithReady = resolveEmployeeHeaderStatus(alphaOpen, deployOnlyWorker, { bayIndex: 1, project: 'alpha' });
  assert.equal(hdrWithReady.statusText, '待開工');
  const hdrDeployOnly = resolveEmployeeHeaderStatus([alphaOpen[0]], deployOnlyWorker, { bayIndex: 1, project: 'alpha' });
  assert.equal(hdrDeployOnly.statusText, '待命');

  // 6) Full renderStudio check: Bay 4 pin ("SRE alpha" + LIVE + runner), top filter pill "部署中 1",
  //    Quick Dispatch includes 'sre', review card offers BOTH "送 SRE 部署" & "交付", deploy card offers
  //    "退回開發" & "完成上線交付", and Bay 1 employee card keeps alpha-dep in .st-emp-handoff ("05 SRE 部署")!
  const { container } = makeFakeDoc();
  const stateCalls = [];
  const root = renderStudio(container, rosterTasks, {
    dispatchOpen: true,
    senseData: {
      active_workers: [{ project: 'alpha', worktree: 'alpha-sre-rollout', stage: 'deploy', runner: 'remote-sre', host: 'ops-node-1' }],
    },
  }, {
    onTaskState: (task, state, opts) => stateCalls.push({ id: task.id, state, stage: opts?.stage }),
  }, now);

  // Top filter pill "部署中 1" & project filter chip "sre（1）"
  const depFilterPill = root.findAll(n => n.dataset && n.dataset.stageFilter === 'deploy')[0];
  assert.ok(depFilterPill && depFilterPill.textContent.includes('部署中') && depFilterPill.textContent.includes('1'));
  const sreProjChip = root.findAll(n => n.dataset && n.dataset.projectFilter === 'sre')[0];
  assert.ok(sreProjChip);
  // Quick Dispatch picker includes 'sre' while Bay 1 pins exclude 'sre'
  assert.equal(root.findAll(n => n.dataset && n.dataset.projOpt === 'sre').length, 1);
  assert.equal(root.findAll(n => n.className.includes('is-bay1') && n.dataset?.project === 'sre').length, 0);

  // Bay 4 SRE pin shows SRE + alpha + LIVE + runner
  const srePin = root.findAll(n => n.dataset && n.dataset.role === 'sre')[0];
  assert.ok(srePin);
  assert.ok(srePin.textContent.includes('SRE'));
  assert.ok(srePin.textContent.includes('alpha'));
  assert.ok(srePin.textContent.includes('LIVE'));
  assert.ok(srePin.textContent.includes('remote-sre'));

  // Review station card offers BOTH "送 SRE 部署" (running, stage=deploy) AND direct "交付" (closed)
  const revCard = root.findAll(n => n.className.startsWith('st-station ') && n.dataset.id === 'beta-rev')[0];
  assert.ok(revCard);
  const toDeployBtn = revCard.findAll(n => n.tag === 'button' && n.textContent === '送 SRE 部署')[0];
  const directCloseBtn = revCard.findAll(n => n.tag === 'button' && n.textContent === '交付')[0];
  assert.ok(toDeployBtn && directCloseBtn);
  toDeployBtn.click();
  directCloseBtn.click();
  assert.deepEqual(stateCalls.slice(0, 2), [
    { id: 'beta-rev', state: 'running', stage: 'deploy' },
    { id: 'beta-rev', state: 'closed', stage: 'done' },
  ]);

  // Deploy station card shows runner pill + "退回開發" & "完成上線交付"
  const depCard = root.findAll(n => n.className.startsWith('st-station ') && n.dataset.id === 'alpha-dep')[0];
  assert.ok(depCard && depCard.dataset.stage === 'deploy');
  assert.ok(depCard.textContent.includes('SRE 部署中'));
  assert.ok(depCard.textContent.includes('remote-sre'));
  assert.ok(depCard.findAll(n => n.className.includes('st-worker-pill') && n.textContent.includes('remote-sre')).length >= 1);
  const reworkDevBtn = depCard.findAll(n => n.tag === 'button' && n.textContent === '退回開發')[0];
  const completeShipBtn = depCard.findAll(n => n.tag === 'button' && n.textContent === '完成上線交付')[0];
  assert.ok(reworkDevBtn && completeShipBtn);
  reworkDevBtn.click();
  completeShipBtn.click();
  assert.deepEqual(stateCalls.slice(2, 4), [
    { id: 'alpha-dep', state: 'ready', stage: 'dev' },
    { id: 'alpha-dep', state: 'closed', stage: 'done' },
  ]);

  // Dev bay alpha employee card isolates alpha-dep into read-only .st-emp-handoff ("06 SRE 部署")
  const alphaPin = root.findAll(n => n.className.includes('is-bay1') && n.dataset?.project === 'alpha')[0];
  assert.ok(alphaPin);
  alphaPin.click();
  const empPop = root.findAll(n => n.className.includes('st-emp-popover'))[0];
  assert.ok(empPop && !empPop.hidden);
  assert.equal(empPop.findAll(n => n.className.startsWith('st-emp-task ') && n.dataset?.taskId === 'alpha-dep').length, 0);
  const handoff = empPop.findAll(n => n.className === 'st-emp-handoff')[0];
  assert.ok(handoff && handoff.textContent.includes('06 SRE 部署') && handoff.textContent.includes('alpha-dep'));
  assert.equal(handoff.findAll(n => n.dataset && n.dataset.empState).length, 0);
  destroyStudio(container);

  // 7) Legacy 5-stage custom blueprint routes cleanly through dynamic computePipelineGeometry path!
  const legacy5 = {
    id: 'legacy-5stage',
    name: '舊版五站產線',
    theme: 'factory',
    sensing: { worktree_roles: true, pr_ci: true },
    stages: DEFAULT_SOFTWARE_BLUEPRINT.stages.filter(s => s.key !== 'deploy'),
  };
  const legacyGeom = computePipelineGeometry(legacy5);
  assert.equal(legacyGeom.isGoldenSoftware, false);
  assert.equal(legacyGeom.stageCount, 5);
  assert.equal(legacyGeom.terminalBayIndex, 4);
  assert.equal(legacyGeom.bayRects.reduce((s, r) => s + r.w, 0), STAGE_W);
  assert.equal(legacyGeom.shelves.length, 4);
  // deploy tasks gracefully fall back to review bay on legacy 5-stage blueprint
  assert.equal(bayIndexForStage({ id: 'x', stage: 'deploy' }, 'deploy', legacyGeom), 3);
});

test('app.js: list/board task shortcuts act only on the keyboard-focused task row or card (PR-0K U2-5)', () => {
  const appJs = readFileSync(new URL('../../../src/tt/ui/static/app.js', import.meta.url), 'utf8');
  const decl = appJs.match(/^const keyTaskId=(.+);$/m);
  assert.ok(decl, 'keyTaskId resolver must exist in app.js');
  const keyTaskId = new Function(`return ${decl[1]}`)();
  const inside = hit => ({ closest: sel => { assert.equal(sel, '#work .task[data-id]'); return hit; } });
  assert.equal(keyTaskId(inside({ dataset: { id: 'LAB-07' } })), 'LAB-07');  // the row/card itself or any child of it
  assert.equal(keyTaskId(inside(null)), null);                               // body, nav buttons, anything outside #work
  assert.equal(keyTaskId(null), null);
  assert.equal(keyTaskId({}), null);                                         // targets without closest()

  const start = appJs.indexOf("document.addEventListener('keydown',run(async e=>{");
  const handler = appJs.slice(start, appJs.indexOf("window.addEventListener('beforeunload'", start));
  assert.ok(start > 0 && handler.includes('ft=task(keyTaskId(e.target))'));
  // Space is intercepted only in the branch that pauses the focused task, so body focus keeps native page scroll.
  assert.ok(handler.includes("else if(e.key===' '){e.preventDefault();await pause(ft)}"));
  assert.equal(handler.split('preventDefault()').length - 1, 3);  // Ctrl/Cmd+K, '/', focused-task Space
  // No write or drawer shortcut may fall back to the implicit selection.
  for (const implicit of ['pause(t)', 'reorder(t,', 'open(t.id']) assert.ok(!handler.includes(implicit), implicit);
  // Studio / office / guild views still return before any list key is considered.
  const gate = handler.indexOf("view==='office'||view==='rpg'");
  assert.ok(gate > 0 && gate < handler.indexOf('keyTaskId(e.target)'));
});

test('app.js PR-4a F3: a live refresh that brings back the data already on screen does not redraw; real changes and user actions do', () => {
  const appJs = readFileSync(new URL('../../../src/tt/ui/static/app.js', import.meta.url), 'utf8');
  const from = appJs.indexOf('const VOLATILE_KEY=');
  const to = appJs.indexOf('async function refresh(', from);
  assert.ok(from > 0 && to > from);
  let clock = 1_000_000;
  const { dataFingerprint, sameAsDrawn, LIVE_REDRAW_MAX_AGE_MS } = new Function('Date', `${appJs.slice(from, to)}
    return { dataFingerprint, sameAsDrawn, LIVE_REDRAW_MAX_AGE_MS };`)({ now: () => clock });

  // Clock-derived fields and heartbeat stamps do not count as a change, at any depth
  const payload = (over = {}) => ({
    data_rev: 7, generated_at: 1_800_000_000, asset_ver: 'a1',
    tasks: [{ id: 'T-1', state: 'running', next_action: '實作中', live_state: 'active', live_worker: 'w1', live_seen_at: 1_800_000_000, idle_sec: 4, idle_mins: 3, ...over }],
    groups: [{ project: 'web', reqs: [{ id: 'R-1', age_sec: 30, blocked_sec: 9, avg_blocked_ratio: 0.3, title: '需求' }] }],
  });
  const workers = (...rows) => rows.map(([id, state, age]) => ({ worktree: id, project: 'web', state, age_text: age }));
  const sense = (over = {}) => ({ last_sense_at: 1_800_000_000, sensor_age_s: 3, items: [{ id: 'T-1', pr: 12 }], active_workers_count: 2, active_workers: workers(['w1', 'active', '18s'], ['w2', 'active', '23s']), ...over });
  const base = dataFingerprint(payload(), sense(), null);
  const ticked = { ...payload({ live_seen_at: 1_800_000_009, idle_sec: 13, idle_mins: 4 }), data_rev: 8, generated_at: 1_800_000_009, asset_ver: 'a2' };
  ticked.groups = [{ project: 'web', reqs: [{ id: 'R-1', age_sec: 39, blocked_sec: 18, avg_blocked_ratio: 0.4615, title: '需求' }] }];
  // (the worker that just beat moves to the front of the list: same workers, another order, other ages)
  const beat = sense({ last_sense_at: 1_800_000_009, sensor_age_s: 1, active_workers: workers(['w2', 'active', '1s'], ['w1', 'active', '27s']) });
  assert.equal(dataFingerprint(ticked, beat, null), base, 'a heartbeat alone is not a change');
  // Anything a person can see changing is one
  for (const changed of [
    dataFingerprint(payload({ state: 'review' }), sense(), null),
    dataFingerprint(payload({ next_action: '送審' }), sense(), null),
    dataFingerprint(payload({ live_state: 'idle' }), sense(), null),
    dataFingerprint(payload({ live_worker: 'w2' }), sense(), null),
    dataFingerprint(payload(), sense({ items: [{ id: 'T-1', pr: 13 }] }), null),
    dataFingerprint(payload(), sense({ active_workers: workers(['w1', 'idle', '18s'], ['w2', 'active', '23s']) }), null),
    dataFingerprint(payload(), sense({ active_workers: workers(['w1', 'active', '18s'], ['w3', 'active', '23s']) }), null),
    dataFingerprint(payload(), sense({ active_workers: workers(['w1', 'active', '18s']) }), null),
    dataFingerprint(payload(), sense({ active_workers: [] }), null),
    dataFingerprint(payload(), sense(), [{ id: 'pipe-1' }]),
    dataFingerprint({ ...payload(), tasks: [] }, sense(), null),
  ]) assert.notEqual(changed, base);

  // First draw of a view always draws; the same data arriving live again is skipped
  assert.equal(sameAsDrawn('list|tasks', base, true), false);
  assert.equal(sameAsDrawn('list|tasks', base, true), true);
  assert.equal(sameAsDrawn('list|tasks', base, true), true);
  // A user action (not live) redraws even with identical data
  assert.equal(sameAsDrawn('list|tasks', base, false), false);
  assert.equal(sameAsDrawn('list|tasks', base, true), true);
  // Another view, or changed data, draws
  assert.equal(sameAsDrawn('board|tasks', base, true), false);
  assert.equal(sameAsDrawn('board|tasks', base, true), true);
  assert.equal(sameAsDrawn('board|tasks', `${base}x`, true), false);
  // Identical data still redraws once the drawn copy is a minute old, so relative times cannot go stale for long
  assert.equal(LIVE_REDRAW_MAX_AGE_MS, 60000);
  clock += LIVE_REDRAW_MAX_AGE_MS - 1;
  assert.equal(sameAsDrawn('board|tasks', `${base}x`, true), true);
  clock += 1;
  assert.equal(sameAsDrawn('board|tasks', `${base}x`, true), false);
  assert.equal(sameAsDrawn('board|tasks', `${base}x`, true), true);

  // Only the live stream asks for the skip; every other caller of refresh() keeps drawing
  assert.match(appJs, /const live=opts\?\.live===true;/);
  assert.ok(appJs.includes('refresh({live:true})'), 'the live-change handler marks its refresh as live');
  assert.ok(appJs.includes('refresh({live:!presetDrill})'), 'a preset drill-down on screen is still redrawn');
  // ...and nothing else does: a click handler passing its Event, or a bare refresh(), is never treated as live
  assert.equal((appJs.match(/refresh\(\{live:/g) || []).length, 4);
  assert.equal((appJs.match(/\{live:(?:true|!presetDrill)\}/g) || []).length, 4);
});

test('app.js PR-4b B3: a heartbeat refetches /api/sense only, keeps each task\'s last-seen time current and redraws only when the live list really changed', async () => {
  const appJs = readFileSync(new URL('../../../src/tt/ui/static/app.js', import.meta.url), 'utf8');
  const from = appJs.indexOf('const VOLATILE_KEY=');
  const to = appJs.indexOf('async function refresh(', from);
  assert.ok(from > 0 && to > from && appJs.slice(from, to).includes('async function senseBeat('));
  // senseBeat stores what it fetched through the page's one sense setter (declared beside senseData): run the real one
  const senseSetter = (/let senseArrivedAt=0;\nfunction setSense\(data\)\{[^\n]*\}/.exec(appJs) || [''])[0];
  assert.ok(senseSetter, 'app.js declares setSense next to senseArrivedAt');
  let clock = 5_000_000;
  const calls = [];
  const drawn = [];
  const tasks = [
    { id: 'T-1', live_state: 'live', live_worker: 'w1', live_seen_at: 1_800_000_000 },
    { id: 'T-2', live_state: 'live', live_worker: 'w2', live_seen_at: 1_800_000_050 },
    { id: 'T-3', live_state: 'idle', live_worker: null, live_seen_at: null },
  ];
  const worker = (worktree, task_id, seen_at, age_text) => ({ worktree, project: 'web', agent: 'claude', stage: 'dev', task_id, source: 'hook', age_text, seen_at });
  const sense = (...workers) => ({ ok: true, last_sense_at: workers.length ? Math.max(...workers.map(w => w.seen_at)) : null, sensor_age_s: 1, active_workers_count: workers.length, active_workers: workers });
  let next = null;
  let fail = false;
  let typingNow = false;
  const env = new Function('Date', 'api', 'renderSenseBar', 'task', 'typing', 'drawStudio', 'drawOffice', 'drawRpg', 'draw', 'ENABLE_RPG_VIEW', `
    let senseData = null, view = 'studio';
    ${senseSetter}
    ${appJs.slice(from, to)}
    return { senseBeat, setView: v => { view = v; }, setSense: v => { senseData = v; }, getSense: () => senseData, drawnData, LIVE_REDRAW_MAX_AGE_MS };`)(
    { now: () => clock },
    async (path, body) => { calls.push(body ? `POST ${path}` : path); if (fail) throw new Error('offline'); return next; },
    () => { calls.push('bar'); },
    id => tasks.find(t => t.id === id),
    () => typingNow,
    () => drawn.push('studio'), () => drawn.push('office'), () => drawn.push('rpg'), () => drawn.push('list'),
    ENABLE_RPG_VIEW,
  );
  const beat = async (data) => { next = data; calls.length = 0; drawn.length = 0; await env.senseBeat(); return { calls: [...calls], drawn: [...drawn] }; };

  // The screen was drawn a moment ago from this state
  const w1 = (seen, age) => worker('w1', 'T-1', seen, age);
  const w2 = (seen, age) => worker('w2', 'T-2', seen, age);
  env.setSense(sense(w1(1_800_000_000, '9s'), w2(1_800_000_050, '2s')));
  env.drawnData.at = clock;

  // 1. A heartbeat from a worker already on screen: one request to /api/sense, nothing else, and no redraw
  let r = await beat(sense(w1(1_800_000_060, '0s'), w2(1_800_000_050, '10s')));
  assert.deepEqual(r.calls, ['/api/sense', 'bar']);
  assert.deepEqual(r.drawn, []);
  assert.equal(tasks[0].live_seen_at, 1_800_000_060, 'the task shows the heartbeat that just arrived');
  assert.equal(tasks[1].live_seen_at, 1_800_000_050);
  assert.equal(tasks[2].live_seen_at, null);
  // ...in whatever order the list comes back (the worker that just beat moves to the front)
  r = await beat(sense(w2(1_800_000_070, '0s'), w1(1_800_000_060, '10s')));
  assert.deepEqual(r.calls, ['/api/sense', 'bar']);
  assert.deepEqual(r.drawn, []);
  assert.equal(tasks[1].live_seen_at, 1_800_000_070);
  // A last-seen time never moves backwards, and a worker without a task or a time touches nothing
  r = await beat(sense(w2(1_800_000_001, '69s'), w1(1_800_000_060, '10s'), worker('solo', null, 1_800_000_099, '0s'), { worktree: 'hub-w', task_id: 'T-3', age_text: '3s' }));
  assert.equal(tasks[1].live_seen_at, 1_800_000_070);
  assert.equal(tasks[2].live_seen_at, null);
  assert.deepEqual(r.drawn, ['studio'], 'two more workers on the list is a real change');

  // 2. The live list really changes (a worker gone, a worker on another task): the current view is redrawn, once
  for (const [view, want] of [['studio', 'studio'], ['office', 'office'], ['list', 'list'], ['board', 'list']]) {
    env.setView(view);
    env.setSense(sense(w1(1_800_000_060, '1s'), w2(1_800_000_070, '1s')));
    r = await beat(sense(w1(1_800_000_080, '0s')));
    assert.deepEqual(r.calls, ['/api/sense', 'bar'], view);
    assert.deepEqual(r.drawn, [want], view);
    r = await beat(sense(w1(1_800_000_090, '0s')));
    assert.deepEqual(r.drawn, [], `${view}: the same list again is not redrawn`);
    r = await beat(sense(worker('w1', 'T-3', 1_800_000_095, '0s')));
    assert.deepEqual(r.drawn, [want], `${view}: the worker moved to another task`);
    assert.equal(tasks[2].live_seen_at, 1_800_000_095);
    tasks[2].live_seen_at = null;
  }
  // Disabled rpg view never calls drawRpg() on a heartbeat when ENABLE_RPG_VIEW === false
  env.setView('rpg');
  env.setSense(sense(w1(1_800_000_060, '1s'), w2(1_800_000_070, '1s')));
  r = await beat(sense(w1(1_800_000_085, '0s')));
  assert.deepEqual(r.calls, ['/api/sense', 'bar']);
  assert.deepEqual(r.drawn, []);
  // The overview has nothing drawn from the live list
  env.setView('dashboard');
  env.setSense(sense(w1(1_800_000_060, '1s'), w2(1_800_000_070, '1s')));
  r = await beat(sense());
  assert.deepEqual(r.calls, ['/api/sense', 'bar']);
  assert.deepEqual(r.drawn, []);

  // 3. An unchanged list is still redrawn once a minute, so relative times on screen cannot go stale for long
  env.setView('studio');
  env.setSense(sense(w1(1_800_000_100, '1s')));
  env.drawnData.at = clock;
  clock += env.LIVE_REDRAW_MAX_AGE_MS - 1;
  assert.deepEqual((await beat(sense(w1(1_800_000_159, '0s')))).drawn, []);
  clock += 1;
  assert.deepEqual((await beat(sense(w1(1_800_000_160, '0s')))).drawn, ['studio']);
  assert.deepEqual((await beat(sense(w1(1_800_000_161, '0s')))).drawn, []);

  // 4. Never while someone is typing, and a failed request keeps the data on screen
  typingNow = true;
  r = await beat(sense());
  assert.deepEqual(r.calls, ['/api/sense', 'bar']);
  assert.deepEqual(r.drawn, []);
  typingNow = false;
  const kept = env.getSense();
  fail = true;
  r = await beat(sense(w1(1_800_000_200, '0s'), w2(1_800_000_200, '0s')));
  assert.deepEqual(r.calls, ['/api/sense']);
  assert.deepEqual(r.drawn, []);
  assert.equal(env.getSense(), kept);
  fail = false;

  // The stream's heartbeat report is wired to this and to nothing that loads tasks
  assert.ok(appJs.includes('onSense:run(()=>{loadApprovals();return senseBeat()}),'));
  const body = appJs.slice(appJs.indexOf('async function senseBeat('), to);
  assert.ok(!/apiTasks|\/api\/tasks|refresh\(|loadGroups|loadDashboard/.test(body.replace(/^\s*\/\/.*$/gm, '')), 'senseBeat never loads tasks');
});

test('app.js PR-4a F6: studio / office / RPG code is fetched on entering the view, once, and a failed fetch is retried', async () => {
  const appJs = readFileSync(new URL('../../../src/tt/ui/static/app.js', import.meta.url), 'utf8');
  // No static import of the three heavy view modules is left
  const staticImports = appJs.split('\n').filter(line => /^import\s/.test(line));
  assert.ok(staticImports.length >= 5);
  for (const line of staticImports) assert.equal(/studio\.js|office\/|rpg\//.test(line), false, line);
  assert.match(appJs, /studio:\(\)=>import\('\.\/studio\.js'\)/);
  assert.match(appJs, /office:\(\)=>import\('\.\/office\/office-view\.js'\)/);
  assert.match(appJs, /rpg:\(\)=>import\('\/static\/rpg\/rpg-view\.js'\)/);

  // loadViewModule: one fetch per module however many callers, the module is kept, a failure is not cached
  const from = appJs.indexOf('const viewModules=');
  const to = appJs.indexOf('const $=id=>', from);
  assert.ok(from > 0 && to > from);
  const calls = { studio: 0, office: 0, rpg: 0 };
  let failOffice = true;
  const loaders = {
    studio: () => { calls.studio += 1; return Promise.resolve({ name: 'studio' }); },
    office: () => { calls.office += 1; return failOffice ? Promise.reject(new Error('offline')) : Promise.resolve({ name: 'office' }); },
    rpg: () => { calls.rpg += 1; return Promise.resolve({ name: 'rpg' }); },
  };
  const { viewModules, loadViewModule } = new Function('VIEW_MODULE_LOADERS', `${appJs.slice(from, to)}
    return { viewModules, loadViewModule };`)(loaders);
  assert.deepEqual(viewModules, { studio: null, office: null, rpg: null }, 'nothing is loaded up front');
  const [a, b] = await Promise.all([loadViewModule('studio'), loadViewModule('studio')]);
  assert.equal(a, b);
  assert.equal(calls.studio, 1, 'two entries racing share one fetch');
  assert.equal(viewModules.studio, a);
  await loadViewModule('studio');
  assert.equal(calls.studio, 1);
  assert.deepEqual([calls.office, calls.rpg], [0, 0], 'entering the studio fetches neither the office nor the RPG');
  await assert.rejects(loadViewModule('office'), /offline/);
  assert.equal(viewModules.office, null);
  failOffice = false;
  assert.equal((await loadViewModule('office')).name, 'office');
  assert.equal(calls.office, 2, 'the next entry after a failure tries again');

  // show(): a slower earlier switch must not draw over the view the user ended on
  assert.match(appJs, /const seq=\+\+showSeq,current=\(\)=>seq===showSeq&&view===v;/);
  // Until its module is in, a view's draw / tick / destroy entry points are no-ops rather than errors
  assert.match(appJs, /viewModules\.studio\?\.tickStudioTimers/);
  assert.match(appJs, /viewModules\.studio\?\.destroyStudio/);
  assert.match(appJs, /viewModules\.office\?\.destroyOffice/);
});

test('an in-flight approval read cannot resurrect a resolved card and queued refreshes coalesce', async () => {
  const urls = [], snapshots = [];
  let finish;
  const feed = createApprovalFeed(async url => {
    urls.push(url);
    if (urls.length === 2) await new Promise(resolve => { finish = resolve; });
    return { asks: urls.length < 3 ? [{ ask_id: 'old' }] : [{ ask_id: 'next' }] };
  });
  const unsubscribe = feed.subscribe(data => snapshots.push(data.asks.map(a => a.ask_id)));
  await feed.refresh();
  const pending = feed.refresh();
  feed.remove('old');
  feed.refresh({ refresh: true });
  feed.refresh();
  finish();
  await pending;
  assert.deepEqual(snapshots, [['old'], [], ['next']]);
  assert.equal(urls.length, 3);
  assert.equal(urls.at(-1), '/api/office/blocked-asks?refresh=1');
  unsubscribe();
  feed.remove('next');
  assert.equal(snapshots.length, 3);
});

test('approval clock distinguishes unknown timestamps and tolerates clock skew', () => {
  assert.equal(approvalAge(null, 300), '等待時間未知');
  assert.equal(approvalAge(310, 300), '已等 0 秒');
  assert.equal(approvalAge(100, 161), '已等 1 分 1 秒');
  assert.equal(approvalAge(100, 90100), '已等 1 天 1 時');
});

test('issue #11: unlinked default stage (進行中 vs 開發中), non-error copy, and register-only track submission (zero dispatch)', async () => {
  // 1) Bidirectional inferWorkerStage checks: fallback='' for unlinked vs default 'dev' for tracked
  assert.equal(inferWorkerStage('my-workspace', { fallback: '' }), '');
  assert.equal(inferWorkerStage('my-workspace'), 'dev');
  assert.equal(inferWorkerStage('beta-rev-pr42', { fallback: '' }), 'review');
  assert.equal(inferWorkerStage('alpha-dev-pr12', { fallback: '' }), 'dev');
  assert.equal(inferWorkerStage('gamma-qa-smoke', { fallback: '' }), 'test');

  // 2) Render both a tracked task (開發中) and unlinked generic session (進行中) + unlinked review session (審查中)
  const { container } = makeFakeDoc();
  const now = 1_800_000_000;
  const dispatchCalls = [];
  const registerCalls = [];
  const trackedTasks = [
    {
      id: 'alpha-1', project: 'alpha', title: '既有追蹤單', state: 'running', segment: 'dev', priority: 1,
      live_state: 'live', live_worker: 'alpha-main', live_seen_at: now - 5, last_at: now - 30,
      next_action: '持續推進', last_action: '',
    },
  ];
  const root = renderStudio(container, trackedTasks, {
    senseData: {
      last_sense_at: now - 3,
      active_workers_count: 3,
      active_workers: [
        { worktree: 'alpha-main', project: 'alpha', task_id: 'alpha-1', stage: 'dev', agent: 'claude', session_key: 'claude:s-alpha' },
        { worktree: 'gamma-notes', project: 'gamma', task_id: null, stage: '', agent: 'codex', session_key: 'codex:s-gamma', age_text: '2m' },
        { worktree: 'beta-review-pr9', project: 'beta', task_id: null, stage: 'review', agent: 'claude', session_key: 'claude:s-beta', age_text: '1m' },
      ],
    },
  }, {
    onQuickDispatch: async payload => { dispatchCalls.push(payload); },
    onRegisterTrack: async payload => { registerCalls.push(payload); },
  }, now);

  // Tracked alpha card keeps '開發中'; unlinked gamma card shows '進行中' (not '開發中'); unlinked beta card shows '審查中'
  const trackedCard = root.findAll(n => n.dataset && n.dataset.id === 'alpha-1')[0];
  assert.ok(trackedCard && trackedCard.textContent.includes('開發中'));
  const gammaCard = root.findAll(n => n.dataset && n.dataset.untrackedLive === '1' && n.dataset.project === 'gamma')[0];
  assert.ok(gammaCard && gammaCard.textContent.includes('進行中') && !gammaCard.textContent.includes('開發中'));
  assert.ok(gammaCard.textContent.includes('未建單不是錯誤'));
  assert.ok(gammaCard.textContent.includes('可以不處理'));
  const betaCard = root.findAll(n => n.dataset && n.dataset.untrackedLive === '1' && n.dataset.project === 'beta')[0];
  assert.ok(betaCard && betaCard.textContent.includes('審查中'));

  // Clicking '＋ 補建追蹤單' on gamma-notes opens Register-Only Bar and submits via onRegisterTrack (ZERO dispatchCalls!)
  const createBtn = gammaCard.findAll(n => n.dataset && n.dataset.untrackedCreate === 'gamma-notes')[0];
  createBtn.click();
  const regBar = root.findAll(n => n.id === 'studioRegisterBar')[0];
  const dispBar = root.findAll(n => n.id === 'studioDispatchBar')[0];
  assert.equal(regBar.hidden, false);
  assert.equal(dispBar.hidden, true);
  assert.ok(regBar.textContent.includes('只登記不派工'));

  const regForm = regBar.findAll(n => n.className && n.className.includes('st-register-form'))[0];
  const regProj = regBar.findAll(n => n.className.includes('st-rf-proj'))[0];
  const regTitle = regBar.findAll(n => n.className.includes('st-rf-title'))[0];
  const regStage = regBar.findAll(n => n.className.includes('st-rf-stage'))[0];
  assert.equal(regProj.value, 'gamma');
  assert.equal(regProj.readOnly, true);
  assert.equal(regStage.value, '');
  regTitle.value = '盤點快取過期原因';

  for (const fn of (regForm.listeners.submit || [])) {
    await fn({ preventDefault() {} });
  }
  assert.equal(dispatchCalls.length, 0, 'register-track MUST NOT call onQuickDispatch');
  assert.equal(registerCalls.length, 1);
  assert.deepEqual(registerCalls[0], {
    project: 'gamma',
    title: '盤點快取過期原因',
    priority: 2,
    stage: '',
    session_key: 'codex:s-gamma',
    worktree: 'gamma-notes',
    agent: 'codex',
  });
  assert.equal(regBar.hidden, true);

  // Quick Dispatch button still works independently via onQuickDispatch
  const dispatchToggle = root.findAll(n => n.className && n.className.includes('st-dispatch-toggle'))[0];
  dispatchToggle.click();
  assert.equal(dispBar.hidden, false);
  assert.equal(regBar.hidden, true);
  const dispForm = dispBar.findAll(n => n.className === 'st-dispatch-form')[0];
  const dispTitle = dispBar.findAll(n => n.className === 'st-df-title')[0];
  dispTitle.value = '新派工任務';
  for (const fn of (dispForm.listeners.submit || [])) {
    await fn({ preventDefault() {} });
  }
  assert.equal(dispatchCalls.length, 1);
  assert.equal(dispatchCalls[0].title, '新派工任務');

  destroyStudio(container);
});

test('issue #11 H5/M1/L1: employee card inner labels, stage filter exclusion, register crate label, Esc & concurrent switch guard', async () => {
  const { doc, container } = makeFakeDoc();
  doc.listeners = {};
  doc.addEventListener = (k, fn) => { (doc.listeners[k] ||= []).push(fn); };
  doc.removeEventListener = (k, fn) => { doc.listeners[k] = (doc.listeners[k] || []).filter(x => x !== fn); };
  const now = 1_800_000_000;
  const trackedTasks = [
    {
      id: 'alpha-1', project: 'alpha', title: '既有追蹤單', state: 'running', segment: 'dev', priority: 1,
      live_state: 'live', live_worker: 'alpha-main', live_seen_at: now - 5, last_at: now - 30,
      next_action: '持續開發', last_action: '',
    },
  ];
  let resolveFirstSubmit = null;
  const submittedPayloads = [];
  const root = renderStudio(container, trackedTasks, {
    openEmpProject: 'gamma',
    senseData: {
      last_sense_at: now - 3,
      active_workers_count: 3,
      active_workers: [
        { worktree: 'alpha-main', project: 'alpha', task_id: 'alpha-1', stage: 'dev', agent: 'claude', session_key: 'claude:s-a' },
        { worktree: 'gamma-notes', project: 'gamma', task_id: null, stage: '', agent: 'codex', session_key: 'codex:s-g', age_text: '2m' },
        { worktree: 'delta-scratch', project: 'delta', task_id: null, stage: '', agent: 'claude', session_key: 'claude:s-d', age_text: '1m' },
      ],
    },
  }, {
    onRegisterTrack: payload => {
      submittedPayloads.push(payload);
      return new Promise(resolve => { resolveFirstSubmit = resolve; });
    },
  }, now);

  // H5: gamma employee card header AND inner worker strip both say '進行中' (NEVER 'LIVE · 開發' or '開發 · gamma-notes')
  const empPop = root.findAll(n => n.className && n.className.includes('st-emp-popover'))[0];
  assert.ok(empPop && !empPop.hidden);
  assert.ok(empPop.textContent.includes('進行中'));
  assert.ok(empPop.textContent.includes('LIVE · 進行中'));
  assert.ok(empPop.textContent.includes('進行中 · gamma-notes'));
  assert.ok(!empPop.textContent.includes('LIVE · 開發'));
  assert.ok(!empPop.textContent.includes('開發 · gamma-notes'));

  // L1: '開發中' stage filter pill counts ONLY tracked alpha-1 (1), NOT generic unlinked gamma-notes / delta-scratch!
  const devFilterPill = root.findAll(n => n.dataset && n.dataset.stageFilter === 'dev')[0];
  assert.ok(devFilterPill);
  assert.equal(devFilterPill.findAll(n => n.className === 'st-sp-num')[0].textContent, '1');

  // M1: Open register bar on gamma-notes, Esc closes and restores focus to trigger button
  const gammaBtn = root.findAll(n => n.dataset && n.dataset.untrackedCreate === 'gamma-notes')[0];
  const deltaBtn = root.findAll(n => n.dataset && n.dataset.untrackedCreate === 'delta-scratch')[0];
  assert.ok(gammaBtn.title.includes('直接綁定'));
  let restoredFocus = false;
  gammaBtn.focus = () => { restoredFocus = true; };
  gammaBtn.click();
  const regBar = root.findAll(n => n.id === 'studioRegisterBar')[0];
  assert.equal(regBar.hidden, false);
  for (const fn of (doc.listeners.keydown || [])) fn({ key: 'Escape' });
  assert.equal(regBar.hidden, true);
  assert.equal(restoredFocus, true);

  // M1 + L3: After an SSE redraw while registerBar is open, Esc restores focus to the re-rendered button;
  //          untracked worker without session_key has register-only button title (no bind promise)
  const rootRedraw = renderStudio(container, trackedTasks, {
    registerTrack: {
      project: 'delta',
      worktree: 'delta-scratch',
      session_key: '',
      stage: '',
      draftTitle: '重繪前草稿',
      draftPriority: '2',
      draftStage: '',
    },
    senseData: {
      last_sense_at: now - 2,
      active_workers_count: 2,
      active_workers: [
        { worktree: 'alpha-main', project: 'alpha', task_id: 'alpha-1', stage: 'dev', agent: 'claude', session_key: 'claude:s-a' },
        { worktree: 'delta-scratch', project: 'delta', task_id: null, stage: '', agent: 'claude', age_text: '1m' },
      ],
    },
  }, {}, now);
  const redrawnDeltaBtn = rootRedraw.findAll(n => n.dataset && n.dataset.untrackedCreate === 'delta-scratch')[0];
  assert.ok(redrawnDeltaBtn.title.includes('未綁定工作階段'));
  assert.ok(!redrawnDeltaBtn.title.includes('直接綁定'));
  let redrawnFocused = false;
  redrawnDeltaBtn.focus = () => { redrawnFocused = true; };
  const redrawnRegBar = rootRedraw.findAll(n => n.id === 'studioRegisterBar')[0];
  assert.equal(redrawnRegBar.hidden, false);
  assert.equal(redrawnRegBar.findAll(n => n.className.includes('st-rf-title'))[0].value, '重繪前草稿');
  for (const fn of (doc.listeners.keydown || [])) fn({ key: 'Escape' });
  assert.equal(redrawnRegBar.hidden, true);
  assert.equal(redrawnFocused, true);

  // Restore original render with gamma + delta for concurrent submit test
  const root2 = renderStudio(container, trackedTasks, {
    openEmpProject: 'gamma',
    senseData: {
      last_sense_at: now - 3,
      active_workers_count: 3,
      active_workers: [
        { worktree: 'alpha-main', project: 'alpha', task_id: 'alpha-1', stage: 'dev', agent: 'claude', session_key: 'claude:s-a' },
        { worktree: 'gamma-notes', project: 'gamma', task_id: null, stage: '', agent: 'codex', session_key: 'codex:s-g', age_text: '2m' },
        { worktree: 'delta-scratch', project: 'delta', task_id: null, stage: '', agent: 'claude', session_key: 'claude:s-d', age_text: '1m' },
      ],
    },
  }, {
    onRegisterTrack: payload => {
      submittedPayloads.push(payload);
      return new Promise(resolve => { resolveFirstSubmit = resolve; });
    },
  }, now);
  const gammaBtn2 = root2.findAll(n => n.dataset && n.dataset.untrackedCreate === 'gamma-notes')[0];
  const deltaBtn2 = root2.findAll(n => n.dataset && n.dataset.untrackedCreate === 'delta-scratch')[0];
  const regBar2 = root2.findAll(n => n.id === 'studioRegisterBar')[0];

  // M1: Concurrent target switch during in-flight submit must NOT clear the newly opened target
  gammaBtn2.click();
  const regForm = regBar2.findAll(n => n.className && n.className.includes('st-register-form'))[0];
  const regTitle = regBar2.findAll(n => n.className.includes('st-rf-title'))[0];
  const regProj = regBar2.findAll(n => n.className.includes('st-rf-proj'))[0];
  regTitle.value = '先送 gamma';
  const submitPromise = Promise.all((regForm.listeners.submit || []).map(fn => fn({ preventDefault() {} })));
  assert.equal(submittedPayloads.length, 1);
  assert.equal(submittedPayloads[0].project, 'gamma');
  // Switch to delta while gamma submit is in flight
  deltaBtn2.click();
  regTitle.value = '正在寫 delta';
  resolveFirstSubmit({ ok: true, id: 'gamma-new', bound: true });
  await submitPromise;
  assert.equal(regBar2.hidden, false, 'completing gamma submit must not close delta register bar');
  assert.equal(regProj.value, 'delta');
  assert.equal(regTitle.value, '正在寫 delta');

  // L1: diffTaskTransitions labels newly registered task crate as '登記→開發', not '派工→開發'
  const newRegTask = {
    id: 'gamma-reg-1', project: 'gamma', title: '純登記追蹤', state: 'running', segment: 'dev', priority: 2,
    live_state: 'live', live_worker: 'gamma-notes', last_action: '補建追蹤單（純登記）',
  };
  const nextActive = [{ task: newRegTask, stage: 'dev' }];
  const lay = computeStageLayout(nextActive, { projects: ['gamma'], allTasks: [newRegTask] });
  const diff = diffTaskTransitions(new Map(), nextActive, [newRegTask], lay, { hydrated: true });
  assert.equal(diff.transitions.length, 1);
  assert.equal(diff.transitions[0].label, 'gamma 登記→開發');
  assert.ok(!diff.transitions[0].label.includes('派工'));

  destroyStudio(container);
});
