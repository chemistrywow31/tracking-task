// Node unit tests for Wave B Office Pack Engine & Declarative Modular Role Cards.
// Run directly: node tests/ui/js/test_office_cards_packs.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  BUILTIN_OFFICE_PACKS,
  DEFAULT_OFFICE_PACK_ID,
  VALID_CARD_WIDGETS,
  mergeOfficePacks,
  getActivePack,
  resolveRoomPackKey,
  getRoomPackMeta,
  getCounterLabels,
  getPackAccentPalette,
} from '../../../src/tt/ui/static/office/office-packs.js';
import {
  CARD_WIDGET_TYPES,
  TASK_BUCKET_ORDER,
  describeTaskStatusBadge,
  orderTaskBuckets,
  renderCardWidget,
  renderRoomModularCards,
} from '../../../src/tt/ui/static/office/office-cards.js';
import { createOfficeSim } from '../../../src/tt/ui/static/office/office-sim.js';
import { untrackedStageLabel } from '../../../src/tt/ui/static/office/office-chrome-defs.js';
import { BUILTIN_BLUEPRINTS } from '../../../src/tt/ui/static/studio-scene.js';
import { OFFICE_VIEW_FAMILY } from './office_view_family.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OFFICE_DIR = resolve(__dirname, '../../../src/tt/ui/static/office');

function createMockDom() {
  const doc = {};

  class MockClassList {
    constructor(el) {
      this._el = el;
    }

    _parts() {
      return new Set(String(this._el.className || '').split(/\s+/).filter(Boolean));
    }

    _save(set) {
      this._el.className = [...set].join(' ');
    }

    add(...names) {
      const s = this._parts();
      for (const n of names) s.add(n);
      this._save(s);
    }

    remove(...names) {
      const s = this._parts();
      for (const n of names) s.delete(n);
      this._save(s);
    }

    toggle(name, force) {
      const s = this._parts();
      const on = force === undefined ? !s.has(name) : Boolean(force);
      if (on) s.add(name);
      else s.delete(name);
      this._save(s);
      return on;
    }

    contains(name) {
      return this._parts().has(name);
    }
  }

  class MockElement {
    constructor(tagName) {
      this.tagName = String(tagName || 'div').toUpperCase();
      this.ownerDocument = doc;
      this.children = [];
      this.className = '';
      this.classList = new MockClassList(this);
      this.style = {
        setProperty: (k, v) => {
          this.style[k] = String(v);
        },
      };
      this.dataset = {};
      this.attributes = {};
      this.listeners = Object.create(null);
      this._textContent = '';
      this.value = '';
      this.type = '';
      this.placeholder = '';
      this.disabled = false;
      this.maxLength = 0;
    }

    get firstChild() {
      return this.children[0] || null;
    }

    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join(' ');
    }

    set textContent(v) {
      this._textContent = String(v ?? '');
      if (v === '') this.children = [];
    }

    appendChild(child) {
      if (child) this.children.push(child);
      return child;
    }

    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      return child;
    }

    append(...nodes) {
      for (const n of nodes) this.appendChild(n);
    }

    replaceChildren(...nodes) {
      this.children = [];
      this._textContent = '';
      for (const n of nodes) this.appendChild(n);
    }

    setAttribute(k, v) {
      this.attributes[k] = String(v);
    }

    getAttribute(k) {
      return this.attributes[k] ?? null;
    }

    addEventListener(evt, fn) {
      if (!this.listeners[evt]) this.listeners[evt] = [];
      this.listeners[evt].push(fn);
    }

    click() {
      for (const fn of this.listeners.click || []) {
        fn({ preventDefault() {}, stopPropagation() {}, target: this });
      }
    }

    submit() {
      for (const fn of this.listeners.submit || []) {
        fn({ preventDefault() {}, stopPropagation() {}, target: this });
      }
    }

    findAll(predicate, out = []) {
      if (predicate(this)) out.push(this);
      for (const c of this.children) c.findAll(predicate, out);
      return out;
    }
  }

  doc.createElement = (tag) => new MockElement(tag);
  return doc;
}

test('office-packs: 3 built-in packs, server merge, per-floor selection, room metadata & counter labels', () => {
  assert.equal(DEFAULT_OFFICE_PACK_ID, 'software-hq');
  assert.equal(BUILTIN_OFFICE_PACKS.length, 3);
  assert.deepEqual(
    BUILTIN_OFFICE_PACKS.map((p) => p.id),
    ['software-hq', 'creative-studio', 'ops-command'],
  );

  // Merge a custom external pack & verify order + preservation
  const customPack = {
    version: 1,
    id: 'indie-lab',
    name: '獨立遊戲實驗室',
    theme_accent: '#a78bfa',
    counter_labels: ['開發', '排程', '除錯'],
    rooms: {
      dev: {
        label: '遊戲引擎工位',
        cards: [
          { type: 'kpi_strip', title: 'Sprint 狀態' },
          { type: 'unknown_future_widget', title: '未來擴充卡片' },
        ],
      },
    },
  };
  const merged = mergeOfficePacks([customPack]);
  assert.equal(merged.length, 4);
  assert.ok(merged.some((p) => p.id === 'indie-lab'));

  // Per-floor pack resolution via floor_packs override
  const prefs = {
    office_type: 'creative-studio',
    floor_packs: { '1': 'indie-lab' },
  };
  const f0Pack = getActivePack(merged, prefs, 0);
  const f1Pack = getActivePack(merged, prefs, 1);
  assert.equal(f0Pack.id, 'creative-studio');
  assert.equal(f1Pack.id, 'indie-lab');

  // Counter labels & accent palette
  assert.deepEqual(getCounterLabels(f0Pack), ['製作', '排程', '待修']);
  assert.deepEqual(getCounterLabels(f1Pack), ['開發', '排程', '除錯']);
  const pal = getPackAccentPalette(f0Pack);
  assert.equal(pal.accent, '#f59e0b');
  assert.ok(pal.softBg.startsWith('rgba('));
  assert.ok(pal.glow.startsWith('rgba('));

  // Room key resolution & metadata
  assert.equal(resolveRoomPackKey({ id: 'dept:spec', kind: 'department', wing: 'top_left', stageKey: 'spec' }), 'war');
  assert.equal(resolveRoomPackKey({ id: 'dept:review', kind: 'department', wing: 'top_right', stageKey: 'review' }), 'review');
  assert.equal(resolveRoomPackKey({ id: 'dept:done', kind: 'terminal', wing: 'bottom_right', stageKey: 'done' }), 'sre');
  assert.equal(resolveRoomPackKey({ id: 'project:dev:alpha', kind: 'project', stageKey: 'dev' }), 'pod');
  assert.equal(resolveRoomPackKey({ id: 'boss', kind: 'boss' }), 'boss');
  assert.equal(resolveRoomPackKey({ id: 'lounge', kind: 'lounge' }), 'lounge');

  const warMeta = getRoomPackMeta(f0Pack, { id: 'dept:spec', kind: 'department', wing: 'top_left', stageKey: 'spec' });
  assert.equal(warMeta.label, '選題策劃室');
  assert.ok(Array.isArray(warMeta.cards) && warMeta.cards.length >= 2);
});

test('office-cards: renders all 8 declarative widget types safely via DOM APIs + graceful fallback for unknown types', async () => {
  const doc = createMockDom();
  const expectedWidgets = [
    'action_bar',
    'decision_feed',
    'kpi_strip',
    'live_stream',
    'metric_bars',
    'quick_dispatch',
    'status_matrix',
    'task_list',
  ];
  assert.deepEqual([...VALID_CARD_WIDGETS].sort(), expectedWidgets);
  assert.deepEqual([...CARD_WIDGET_TYPES].sort(), expectedWidgets);

  const dispatched = [];
  const actions = [];
  const openedTasks = [];
  const focusedRooms = [];

  const room = { id: 'dept:done', kind: 'terminal', wing: 'bottom_right', stageKey: 'done', label: 'SRE 玻璃機房' };
  const context = {
    doc,
    inspectData: {
      activeCount: 2,
      queuedCount: 3,
      blockedCount: 1,
      doneCount: 9,
      workingTasks: [
        { id: 'T-101', project: 'alpha', title: '部署零停機滾動更新', state: 'running', priority: 0, stage: 'done' },
      ],
      queuedTasks: [
        { id: 'T-103', project: 'alpha', title: '驗證備援切換演練', state: 'ready', priority: 2, stage: 'review' },
      ],
      blockedTasks: [
        { id: 'T-102', project: 'beta', title: '修復監控警報閾值', state: 'blocked', priority: 1, stage: 'dev' },
      ],
    },
    decisionsAvailable: true,
    decisions: [
      {
        id: 1,
        policy_code: 'D07',
        category: 'ops',
        scope: 'global',
        topic: '零停機部署守則',
        principle: '任何正式變更先通過沙盒驗證',
        default_action: '執行雙環境測試再發版',
        hit_count: 5,
      },
    ],
    recentEvents: [
      { id: 'ev-1', title: '信差送達部署工單至 SRE', direction: 'ship', project: 'alpha' },
    ],
    projectCatalog: [
      { id: 'alpha', label: 'Alpha 系統' },
      { id: 'beta', label: 'Beta 平台' },
    ],
    projects: [
      { id: 'alpha', roomId: 'project:dev:alpha', label: 'Alpha', activeCount: 1, queuedCount: 1, blockedCount: 0 },
      { id: 'beta', roomId: 'project:dev:beta', label: 'Beta', activeCount: 0, queuedCount: 1, blockedCount: 1 },
    ],
    onDispatch: async (payload) => {
      dispatched.push(payload);
      return { ok: true, task_id: 'T-NEW' };
    },
    onAction: (actionId) => {
      actions.push(actionId);
    },
    onOpenTask: (taskId) => {
      openedTasks.push(taskId);
    },
    onFocusRoom: (roomId) => {
      focusedRooms.push(roomId);
    },
  };

  const allCardsPack = {
    version: 1,
    id: 'all-widgets-pack',
    name: '全元件測試包',
    theme_accent: '#34d399',
    counter_labels: ['進行', '待辦', '卡住'],
    rooms: {
      sre: {
        label: 'SLA 調度中控',
        cards: [
          { type: 'kpi_strip', title: '關鍵指標' },
          { type: 'metric_bars', title: '階段負載' },
          { type: 'status_matrix', title: '專案健康矩陣' },
          { type: 'task_list', title: '即時工單' },
          { type: 'decision_feed', title: '維運守則' },
          { type: 'live_stream', title: '派發動態' },
          { type: 'quick_dispatch', title: '快速下單', placeholder: '輸入維運任務' },
          { type: 'action_bar', title: '快捷動作', actions: ['focus_camera', 'open_decisions'] },
          { type: 'totally_unknown_widget', title: '未知自訂卡片' },
        ],
      },
    },
  };

  const container = doc.createElement('div');
  const rendered = renderRoomModularCards(container, room, allCardsPack, context);
  assert.equal(rendered.length, 9, 'all 8 known widgets + 1 graceful fallback card must render');

  const fullText = container.textContent;
  assert.ok(fullText.includes('關鍵指標'));
  assert.ok(fullText.includes('階段負載'));
  assert.ok(fullText.includes('專案健康矩陣'));
  assert.ok(fullText.includes('部署零停機滾動更新'));
  assert.ok(fullText.includes('D07'));
  assert.ok(fullText.includes('信差送達部署工單至 SRE'));
  assert.ok(fullText.includes('未知自訂卡片'));

  // Verify zero native <select> elements created
  const selects = container.findAll((el) => el.tagName === 'SELECT');
  assert.equal(selects.length, 0, 'modular cards must NEVER render native <select>');

  // Verify action_bar click triggers callback
  const actionBtn = container.findAll((el) => el.tagName === 'BUTTON' && el.dataset.cardAction === 'focus_camera')[0];
  assert.ok(actionBtn, 'expected focus_camera button in action_bar');
  actionBtn.click();
  assert.deepEqual(actions, ['focus_camera']);

  // Verify status_matrix cell click triggers onFocusRoom
  const matrixBtn = container.findAll((el) => el.tagName === 'BUTTON' && el.dataset.matrixTarget === 'project:dev:alpha')[0];
  assert.ok(matrixBtn, 'expected status_matrix button');
  matrixBtn.click();
  assert.deepEqual(focusedRooms, ['project:dev:alpha']);

  // Verify task row detail click triggers onOpenTask (the blocked task leads every list, so it owns the first button)
  const detailBtn = container.findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '詳情')[0];
  assert.ok(detailBtn, 'expected clickable task detail button');
  detailBtn.click();
  assert.deepEqual(openedTasks, ['T-102']);

  // Verify quick_dispatch form submission triggers onDispatch cleanly
  const form = container.findAll((el) => el.tagName === 'FORM')[0];
  const input = container.findAll((el) => el.tagName === 'INPUT')[0];
  assert.ok(form && input, 'expected quick_dispatch form & input');
  input.value = '檢查 CDN 快取命中率';
  form.submit();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].title, '檢查 CDN 快取命中率');

  // Direct single-widget fallback sanity check
  const single = renderCardWidget(doc, { type: 'weird_custom', title: 'Custom' }, room, allCardsPack, context);
  assert.ok(single && single.textContent.includes('Custom') && single.textContent.includes('weird_custom'));
});

test('office-cards task_list: bucket order is fixed blocked -> working -> queued, the opened bucket is only marked, the cut tail says how many more', () => {
  const doc = createMockDom();
  const room = { id: 'project:dev:alpha', kind: 'project', projectId: 'alpha' };
  const task = (id, state) => ({ id, title: `task ${id}`, state, priority: 2 });
  const inspectData = {
    workingTasks: [task('W-1', 'running'), task('W-2', 'running'), task('W-3', 'running')],
    queuedTasks: [task('Q-1', 'ready'), task('Q-2', 'ready')],
    blockedTasks: [task('B-1', 'blocked'), task('B-2', 'blocked'), task('B-3', 'blocked')],
  };
  const pack = { id: 'p', rooms: {} };
  const rowsOf = (ctxExtra, spec = {}) => {
    const card = renderCardWidget(doc, { type: 'task_list', limit: 6, ...spec }, room, pack, { doc, inspectData, ...ctxExtra });
    const list = card.findAll((el) => el.className === 'of-mtask-list')[0];
    return {
      list,
      ids: card.findAll((el) => el.className.startsWith('of-mtask-row')).map((el) => el.dataset.taskId),
      more: card.findAll((el) => el.className === 'of-mtask-more'),
      pills: card.findAll((el) => el.className.startsWith('of-pill')).map((el) => el.textContent),
    };
  };
  const FIXED = ['B-1', 'B-2', 'B-3', 'W-1', 'W-2', 'W-3'];
  assert.deepEqual(TASK_BUCKET_ORDER, ['blocked', 'working', 'queued']);
  // Whatever tab the drawer was opened on, and whatever order a pack lists its buckets in, the rows read the same
  assert.deepEqual(rowsOf({}).ids, FIXED);
  for (const focusBucket of ['working', 'queued', 'blocked', 'nope']) {
    assert.deepEqual(rowsOf({ focusBucket }).ids, FIXED, `focusBucket=${focusBucket} does not reorder`);
  }
  assert.deepEqual(rowsOf({}, { buckets: ['working', 'queued', 'blocked'] }).ids, FIXED);
  assert.deepEqual(rowsOf({}, { buckets: ['queued', 'blocked', 'working'] }).ids, FIXED);
  assert.deepEqual(orderTaskBuckets(['queued', 'working']), ['working', 'queued']);
  assert.deepEqual(orderTaskBuckets(undefined), ['blocked', 'working', 'queued']);
  assert.deepEqual(orderTaskBuckets([]), ['blocked', 'working', 'queued']);
  // The opened bucket is still marked on the list (PR-3B blocked focus tab), without moving anything
  assert.equal(rowsOf({}).list.dataset.focusBucket, undefined);
  assert.equal(rowsOf({ focusBucket: 'blocked' }).list.dataset.focusBucket, 'blocked');
  assert.equal(rowsOf({ focusBucket: 'queued' }).list.dataset.focusBucket, 'queued');
  // A pack still chooses which buckets a list shows; a bucket it leaves out cannot be focused
  const noBlocked = rowsOf({ focusBucket: 'blocked' }, { buckets: ['working', 'queued'] });
  assert.deepEqual(noBlocked.ids, ['W-1', 'W-2', 'W-3', 'Q-1', 'Q-2']);
  assert.equal(noBlocked.list.dataset.focusBucket, undefined);
  assert.equal(noBlocked.more.length, 0, 'a list that fits has no tail');
  // 8 tasks on a 6-row list: the tail counts the two that were cut, and it is not itself a task row
  const cut = rowsOf({});
  assert.equal(cut.more.length, 1);
  assert.equal(cut.more[0].textContent, '還有 2 筆');
  assert.equal(cut.more[0].dataset.role, 'mtask-more');
  assert.equal(cut.ids.length, 6);
  assert.equal(rowsOf({}, { limit: 3 }).more[0].textContent, '還有 5 筆');
  assert.equal(rowsOf({}, { limit: 8 }).more.length, 0);
  // One status word for stuck work
  assert.ok(cut.pills.includes('卡住') && !cut.pills.includes('受阻'));
});

test('issue #11 H5: Office role cards and drawer badges match actual stage across all 5 untracked worker kinds', () => {
  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  const sim = createOfficeSim({ blueprint: bp, projects: ['alpha', 'beta', 'gamma', 'delta', 'eps'] });
  const now = 1_800_000_000;
  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha', 'beta', 'gamma', 'delta', 'eps'],
    tasks: [],
    senseData: {
      last_sense_at: now - 3,
      stale_sensor: false,
      active_workers_count: 5,
      active_workers: [
        { worktree: 'alpha-notes', project: 'alpha', stage: '', agent: 'codex', session_key: 'codex:a' },
        { worktree: 'beta-rev-pr42', project: 'beta', stage: 'review', agent: 'claude', session_key: 'claude:b' },
        { worktree: 'gamma-qa-smoke', project: 'gamma', stage: 'test', agent: 'claude', session_key: 'claude:g' },
        { worktree: 'delta-deploy-prod', project: 'delta', stage: 'deploy', agent: 'grok', session_key: 'grok:d' },
        { worktree: 'eps-dev-pr9', project: 'eps', stage: 'dev', agent: 'codex', session_key: 'codex:e' },
      ],
    },
  });

  const synthByWt = new Map();
  for (const room of sim.state.floorplan.rooms) {
    const info = sim.getRoomInspectData(room.id);
    for (const t of (info?.workingTasks || [])) {
      if (t._untrackedLive) synthByWt.set(t.live_worker, t);
    }
  }
  const cases = [
    ['alpha-notes', '進行中'],
    ['beta-rev-pr42', '審查中'],
    ['gamma-qa-smoke', '測試中'],
    ['delta-deploy-prod', '部署中'],
    ['eps-dev-pr9', '開發中'],
  ];
  for (const [wt, expectedLabel] of cases) {
    const synth = synthByWt.get(wt);
    assert.ok(synth, `expected untracked synthetic task for ${wt}`);
    assert.equal(describeTaskStatusBadge(synth, 'working').label, expectedLabel, `role card badge for ${wt}`);
    assert.equal(untrackedStageLabel(synth), expectedLabel, `drawer chip label for ${wt}`);
  }
});

test('office-packs & office-cards & office-view hygiene: zero innerHTML, zero Unicode So emoji, zero native <select>, zero external URLs', () => {
  // office-view.js means the whole family it was split into (office_view_family.mjs lists it)
  const files = ['office-packs.js', 'office-cards.js', ...OFFICE_VIEW_FAMILY];
  for (const name of files) {
    const src = readFileSync(resolve(OFFICE_DIR, name), 'utf8');
    assert.equal(/(?:\.innerHTML|\.outerHTML|insertAdjacentHTML\s*\()/i.test(src), false, `${name} must not use innerHTML/outerHTML`);
    assert.equal(/\p{So}/u.test(src), false, `${name} must not contain Unicode So emoji`);
    assert.equal(/createElement\(\s*['"]select['"]\s*\)/i.test(src), false, `${name} must not create native <select>`);
  }
  for (const name of ['office-packs.js', 'office-cards.js']) {
    const src = readFileSync(resolve(OFFICE_DIR, name), 'utf8');
    assert.equal(/https?:\/\//i.test(src), false, `${name} must not embed external URLs`);
  }
});
