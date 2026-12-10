// Main-flow unit tests for the overview modules. Run: node --test tests/ui/js/test_stage2a_modules.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseQuery, buildQuery, resolveInitialState, savePrefs, loadPrefs, createRouter, PREF_KEY } from '../../../src/tt/ui/static/router.js';
import { computeBackoffMs, formatDisconnectMessage, createLiveClient } from '../../../src/tt/ui/static/live.js';
import { formatDurationZh, formatRelativeZh, formatQuotaText, drilldownParamsFor } from '../../../src/tt/ui/static/dashboard.js';
import { validateProjectForm } from '../../../src/tt/ui/static/projects.js';

class Storage {
  constructor(data = {}) { this.data = { ...data }; }
  getItem(k) { return k in this.data ? this.data[k] : null; }
  setItem(k, v) { this.data[k] = String(v); }
}

class FakeWindow {
  constructor(search = '') {
    this.location = { search, origin: 'http://127.0.0.1:9' };
    this.stack = [];
    this.listeners = {};
    this.timers = [];
    this.history = {
      pushState: (_, __, url) => { this.stack.push(['push', url]); this.location.search = url.slice(1); },
      replaceState: (_, __, url) => { this.stack.push(['replace', url]); this.location.search = url.slice(1); },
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
  FakeSource.last.emit('changed', { rev: 'r2', ts: 3 });
  assert.deepEqual(changes, [{ rev: 'r2', ts: 3 }]);
  // The server is full: probe says 503, so the client polls every 15 seconds.
  FakeSource.last.onerror();
  await new Promise(r => setImmediate(r));
  assert.equal(client.getState().state, 'polling');
  const poll = win.timers.at(-1);
  assert.equal(poll.ms, 15000);
  await poll.fn();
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

test('project form checks speak plainly', () => {
  assert.equal(validateProjectForm({ id: 'web-app', label: '網站' }, []).ok, true);
  assert.equal(validateProjectForm({ id: 'bad id!' }).fieldErrors.id, '只能用英文、數字、底線和連字號，最多 64 字。');
  assert.equal(validateProjectForm({ id: 'api' }).fieldErrors.id, '這個代號是系統保留字，請換一個。');
  assert.equal(validateProjectForm({ id: 'Alpha' }, ['alpha']).fieldErrors.id, '這個專案代號已經存在。');
  assert.equal(validateProjectForm({ id: 'x', label: 'a/b' }).fieldErrors.label, '不可填寫電腦資料夾路徑。');
  const ok = validateProjectForm({ id: ' x ', label: ' 名稱 ', workspace_alias: '' });
  assert.deepEqual(ok.normalized, { id: 'x', label: '名稱', description: '' });
});
