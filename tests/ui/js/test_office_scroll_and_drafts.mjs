// Regression tests for H1 (Room Drawer 3 scroll containers), H4 (Boss HUD trends reload + is-trends-wide),
// and H5 (Room & Boss HUD quick-dispatch unsent drafts preserved across blur + redraw).
import test from 'node:test';
import assert from 'node:assert/strict';

import { createOfficePanels } from '../../../src/tt/ui/static/office/office-panels.js';
import { BUILTIN_OFFICE_PACKS } from '../../../src/tt/ui/static/office/office-packs.js';
import { captureFocusTarget, restoreFocusTarget } from '../../../src/tt/ui/static/scroll-guard.js';

function createFakeDom() {
  class FakeEl {
    constructor(tag, doc) {
      this.tagName = String(tag).toUpperCase();
      this.ownerDocument = doc;
      this.className = '';
      this.dataset = {};
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.style = { setProperty(k, v) { this[k] = v; } };
      this.hidden = false;
      this.disabled = false;
      this.open = false;
      this.value = '';
      this.textContent = '';
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.listeners = new Map();
    }
    get classList() {
      const self = this;
      return {
        add(...cs) {
          const s = new Set(self.className.split(/\s+/).filter(Boolean));
          for (const c of cs) s.add(c);
          self.className = [...s].join(' ');
        },
        remove(...cs) {
          const s = new Set(self.className.split(/\s+/).filter(Boolean));
          for (const c of cs) s.delete(c);
          self.className = [...s].join(' ');
        },
        toggle(c, force) {
          const s = new Set(self.className.split(/\s+/).filter(Boolean));
          const has = s.has(c);
          const next = force === undefined ? !has : Boolean(force);
          if (next) s.add(c);
          else s.delete(c);
          self.className = [...s].join(' ');
          return next;
        },
        contains(c) {
          return self.className.split(/\s+/).includes(c);
        },
      };
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        if (typeof n === 'string') {
          this.textContent += n;
        } else {
          if (n.parentNode) {
            const i = n.parentNode.children.indexOf(n);
            if (i >= 0) n.parentNode.children.splice(i, 1);
          }
          n.parentNode = this;
          this.children.push(n);
        }
      }
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      this.textContent = '';
      // Simulate real browser collapsing scrollTop on empty rebuild
      this.scrollTop = 0;
      this.append(...nodes);
    }
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatch(type, ev = {}) {
      const event = { target: this, preventDefault() {}, stopPropagation() {}, ...ev };
      for (const fn of (this.listeners.get(type) || [])) fn(event);
    }
    click() { this.dispatch('click'); }
    focus() { this.ownerDocument.activeElement = this; }
    matchesSelector(sel) {
      const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
      return parts.some((p) => {
        if (p.startsWith('.')) return this.classList.contains(p.slice(1));
        if (p.startsWith('[data-')) {
          const m = p.match(/^\[data-([a-z-]+)(?:="([^"]+)")?\]$/);
          if (m) {
            const camel = m[1].replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            return m[2] === undefined ? this.dataset[camel] !== undefined : this.dataset[camel] === m[2];
          }
        }
        return this.tagName.toLowerCase() === p.toLowerCase();
      });
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (c.matchesSelector(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matchesSelector(sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
  }
  const doc = {
    activeElement: null,
    scrollingElement: null,
    createElement(tag) { return new FakeEl(tag, doc); },
    createElementNS(_ns, tag) { return new FakeEl(tag, doc); },
    createTextNode(t) { return { textContent: String(t), children: [], parentNode: null, matchesSelector: () => false }; },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.scrollingElement = doc.createElement('html');
  return { doc };
}

function buildPanelsHarness({ onDispatch = async () => {}, fetchTrends, renderDrawerAsks } = {}) {
  const { doc } = createFakeDom();
  const drawerEl = doc.createElement('aside');
  const bossHudEl = doc.createElement('aside');
  let roomVersion = 1;
  const tasks = [
    { id: 'T-1', project: 'alpha', title: 'Alpha Task 1', state: 'running', stage: 'dev', priority: 1 },
  ];
  const state = {
    tasks,
    dashboardDays: 14,
    bossHudOpen: false,
    selectedRoomId: null,
    hudDismissedOnWayToSeat: false,
    audioPopoverOpen: false,
    scenePopoverOpen: false,
    prefs: { display: { hidden_empty_projects: [] } },
    options: {
      dashboard: { summary: { open_tasks: 1, running: 1, blocked_total: 0, needs_owner: 0 } },
      prefs: { display: { hidden_empty_projects: [] } },
      pipelines: [],
      defaultPipeline: 'software-factory',
    },
    handlers: { onDispatch },
  };
  const roomObj = { id: 'proj:alpha', roomId: 'proj:alpha', kind: 'project', projectId: 'alpha', label: 'Alpha', roomType: 'dev' };
  const sim = {
    state: {
      demoMode: false,
      agents: [],
      couriers: [],
      recentEvents: [],
      floorplan: { rooms: [roomObj], roomsById: { 'proj:alpha': roomObj } },
      roomMetrics: { 'proj:alpha': { activeCount: 1, queuedCount: 0, blockedCount: 0 } },
      boss: { interactStationId: null, inChair: false, interactPhase: 'IDLE' },
    },
    getRoomInspectData(id) {
      if (id !== 'proj:alpha') return null;
      return {
        roomId: 'proj:alpha',
        kind: 'project',
        projectId: 'alpha',
        label: `Alpha v${roomVersion}`,
        activeCount: 1,
        queuedCount: 0,
        blockedCount: 0,
        liveCount: 1,
        decisionCount: 0,
        isLit: true,
        agents: [
          { id: 'a1', name: 'Worker 1', role: 'dev', state: 'working', characterId: 'dev_m' },
          { id: 'a2', name: 'Worker 2', role: 'dev', state: 'working', characterId: 'dev_f' },
          { id: 'a3', name: 'Worker 3', role: 'dev', state: 'working', characterId: 'dev_m' },
        ],
        workingTasks: tasks,
        queuedTasks: [],
        blockedTasks: [],
      };
    },
    celebrateBossSuccess() {},
    enqueueCourierJob() {},
  };
  let trendsCalls = 0;
  const win = {
    setTimeout,
    clearTimeout,
    fetch: async (url) => {
      if (String(url).startsWith('/api/trends')) {
        trendsCalls += 1;
        const body = fetchTrends ? fetchTrends(trendsCalls) : {
          generated_at: trendsCalls,
          window: 14,
          summary: { pr_count: trendsCalls, delivered_tasks: trendsCalls, local_delivered_tasks: 0, active_projects: 1, delivered_projects: 1, daily_delivered_avg: 1, daily_pr_avg: 1, in_progress_count: 1, decision_count: 0, open_tasks: 1, blocked_count: 0 },
          series: [],
          projects: [],
          available_projects: [],
        };
        return { ok: true, json: async () => body };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    },
  };
  const ctx = {
    state,
    doc,
    win,
    decisionsState: { loaded: true, total: 0, totalAll: 0, q: '', category: '', categories: [], items: [] },
    deckFoldOpen: { attention: false, groups: false, projects: false },
    selectManager: { open() {}, closed() {}, closeAll() {}, hasOpenInside: () => false },
    sim,
    camera: {},
    audio: { unlock() {}, playSfx() {} },
    getCurrentOfficePack: () => BUILTIN_OFFICE_PACKS[0],
    fetchDecisions: async () => {},
    persistPrefs: () => {},
    showFloorToast: () => {},
    drawerEl,
    bossHudEl,
    syncOverlayVisibility: () => {},
    flyCameraToRoom: () => {},
    roomDisplayLabel: (r) => r.label,
    findRoomHoldingTaskId: () => null,
    syncSimWorld: () => {},
    fetchBlockedAsks: async () => {},
    ensureBlockedAsksFresh: () => {},
    approvals: () => [],
    currentAskSplit: () => ({ cards: [], asks: [] }),
    renderApprovals: () => {},
    renderDeckAsks: () => {},
    renderDrawerAsks: () => {
      if (typeof renderDrawerAsks === 'function') renderDrawerAsks({ doc, drawerEl });
    },
    buildTaskReplyControls: () => doc.createElement('div'),
    closeCustomizerPopover: () => {},
    closeSignPopover: () => {},
    closeTvPopover: () => {},
    closeTheaterLightbox: () => {},
    openTvPopover: () => {},
    seatBossAtDesk: () => {},
    closeBotDialogue: () => {},
    openBotDialogue: () => {},
    cancelPendingTalk: () => {},
    closeDivergenceMeter: () => {},
    renderSceneHiddenDesks: () => {},
  };
  const panels = createOfficePanels(ctx);
  panels.link();
  return {
    doc,
    drawerEl,
    bossHudEl,
    state,
    panels: panels.api,
    bumpRoomVersion: () => { roomVersion += 1; },
    getTrendsCalls: () => trendsCalls,
  };
}

test('H1 regression: room drawer preserves scrollTop on .of-drawer-mcards, .of-drawer-roster, and .of-drawer-asks across data redraw', () => {
  const { drawerEl, panels, bumpRoomVersion } = buildPanelsHarness();
  panels.openRoomDrawer('proj:alpha');

  const mcards = drawerEl.querySelector('.of-drawer-mcards');
  const roster = drawerEl.querySelector('.of-drawer-roster');
  const asks = drawerEl.querySelector('.of-drawer-asks');
  assert.ok(mcards && roster && asks, 'all three scroll containers must exist');

  mcards.scrollTop = 200;
  roster.scrollTop = 85;
  asks.scrollTop = 55;

  // Mutate room data & re-render same room
  bumpRoomVersion();
  panels.renderRoomDrawer();

  assert.ok(drawerEl.querySelector('.of-drawer-title').textContent.includes('v2'), 'room drawer updated to new data');
  assert.equal(drawerEl.querySelector('.of-drawer-mcards').scrollTop, 200);
  assert.equal(drawerEl.querySelector('.of-drawer-roster').scrollTop, 85);
  assert.equal(drawerEl.querySelector('.of-drawer-asks').scrollTop, 55);
});

test('H4 regression: Boss HUD trends tab keeps is-trends-wide on reopen and silent-reloads on task data change while preserving scrollTop', async () => {
  const { bossHudEl, state, panels, getTrendsCalls } = buildPanelsHarness();
  panels.openBossHud('trends');
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(bossHudEl.classList.contains('is-trends-wide'), true);
  assert.equal(getTrendsCalls(), 1);
  const host = bossHudEl.querySelector('.of-trends-wrap');
  assert.ok(host);
  host.scrollTop = 240;

  // Mutate task data and trigger renderBossHud -> silent reload updates KPI while keeping scrollTop
  state.tasks.push({ id: 'T-2', project: 'alpha', title: 'New PR', state: 'closed', stage: 'done', priority: 1, pr: 99 });
  panels.renderBossHud();
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(getTrendsCalls(), 2, 'data change triggers silent trends reload');
  assert.equal(bossHudEl.querySelector('.of-trends-wrap'), host, 'host element is reused without teardown');
  assert.equal(host.scrollTop, 240, 'trends scrollTop preserved across silent reload');
  assert.equal(host.querySelector('[data-kpi="pr_count"]').querySelector('.tr-kpi-val').textContent, '2', 'KPI updated to new PR count');

  // Close and reopen on same trends tab -> must restore is-trends-wide
  panels.closeBossHud();
  assert.equal(bossHudEl.classList.contains('is-trends-wide'), false);
  panels.openBossHud('trends');
  assert.equal(bossHudEl.classList.contains('is-trends-wide'), true, 'reopening trends tab restores is-trends-wide');
});

test('H4 regression: task mutation while Boss HUD is closed triggers silent KPI refresh on reopen while preserving scrollTop and is-trends-wide', async () => {
  const { bossHudEl, state, panels, getTrendsCalls } = buildPanelsHarness();
  panels.openBossHud('trends');
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(bossHudEl.classList.contains('is-trends-wide'), true);
  assert.equal(getTrendsCalls(), 1);
  const host = bossHudEl.querySelector('.of-trends-wrap');
  assert.ok(host);
  assert.equal(host.querySelector('[data-kpi="pr_count"]').querySelector('.tr-kpi-val').textContent, '1');
  host.scrollTop = 240;

  // Close Boss HUD, mutate tasks + dashboard summary while closed
  panels.closeBossHud();
  assert.equal(bossHudEl.classList.contains('is-trends-wide'), false);
  state.tasks.push({ id: 'T-3', project: 'alpha', title: 'Closed while HUD hidden', state: 'closed', stage: 'done', priority: 1, pr: 101 });
  state.options.dashboard = {
    summary: { open_tasks: 1, running: 1, blocked_total: 0, needs_owner: 0, closed_count: 1 },
  };

  // Reopen Boss HUD on the same trends tab -> must restore wide layout, reload KPI to 2, and preserve scrollTop=240
  panels.openBossHud('trends');
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(bossHudEl.classList.contains('is-trends-wide'), true, 'reopened trends tab must be wide');
  assert.equal(getTrendsCalls(), 2, 'reopen after mutation while closed must silent-reload trends');
  assert.equal(bossHudEl.querySelector('.of-trends-wrap'), host, 'host element reused without teardown');
  assert.equal(host.querySelector('[data-kpi="pr_count"]').querySelector('.tr-kpi-val').textContent, '2', 'KPI updated after reopen');
  assert.equal(host.scrollTop, 240, 'scrollTop preserved across close/reopen reload');
});

test('H4 regression Case A: reopening trends after same task reopens and re-closes (only last_at/ui_rev/data_rev changed) refreshes KPI once and preserves scrollTop', async () => {
  let deliveredCount = 0;
  const { bossHudEl, state, panels, getTrendsCalls } = buildPanelsHarness({
    fetchTrends: (callNum) => ({
      generated_at: callNum,
      window: 14,
      summary: {
        pr_count: deliveredCount,
        delivered_tasks: deliveredCount,
        local_delivered_tasks: deliveredCount,
        active_projects: 1,
        delivered_projects: deliveredCount > 0 ? 1 : 0,
        daily_delivered_avg: deliveredCount,
        daily_pr_avg: deliveredCount,
        in_progress_count: 0,
        decision_count: 0,
        open_tasks: 0,
        blocked_count: 0,
      },
      series: [],
      projects: [],
      available_projects: [{ id: 'alpha', label: 'alpha' }],
    }),
  });
  state.tasks.splice(0, state.tasks.length, {
    id: 'task1',
    project: 'alpha',
    title: 'Closed 16d ago',
    state: 'closed',
    stage: 'done',
    priority: 1,
    pr: '',
    last_at: 1700000000,
    ui_rev: 0,
  });
  state.options.dashboard = {
    data_rev: 'rev-0',
    summary: { open_tasks: 0, running: 0, blocked_total: 0, needs_owner: 0 },
  };

  panels.openBossHud('trends');
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(bossHudEl.classList.contains('is-trends-wide'), true);
  assert.equal(getTrendsCalls(), 1);
  const host = bossHudEl.querySelector('.of-trends-wrap');
  assert.ok(host);
  assert.equal(host.querySelector('[data-kpi="delivered_tasks"]').querySelector('.tr-kpi-val').textContent, '0');
  host.scrollTop = 240;

  // Close HUD; same task reopens and re-closes -> id/state/stage/priority/pr/title and dashboard.summary stay identical,
  // only last_at, ui_rev, dashboard.data_rev and backend delivered_tasks change (0 -> 1).
  panels.closeBossHud();
  assert.equal(bossHudEl.classList.contains('is-trends-wide'), false);
  state.tasks[0].last_at = 1701400000;
  state.tasks[0].ui_rev = 2;
  state.options.dashboard = {
    data_rev: 'rev-2',
    summary: { open_tasks: 0, running: 0, blocked_total: 0, needs_owner: 0 },
  };
  deliveredCount = 1;

  // Reopen HUD reusing existing trends tab
  panels.openBossHud();
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(bossHudEl.classList.contains('is-trends-wide'), true, 'reopened trends tab must be wide');
  assert.equal(bossHudEl.querySelector('.of-trends-wrap'), host, 'host element reused without teardown');
  assert.equal(getTrendsCalls(), 2, 'reopen triggers exactly 1 silent trends reload');
  assert.equal(host.querySelector('[data-kpi="delivered_tasks"]').querySelector('.tr-kpi-val').textContent, '1', 'KPI updated from 0 to 1');
  assert.equal(host.scrollTop, 240, 'scrollTop preserved at 240');

  // Subsequent identical renders must not trigger duplicate loads
  panels.renderBossHud();
  panels.renderBossHud();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(getTrendsCalls(), 2, 'subsequent unchanged renderBossHud must keep fetch count at 2');
});

test('H4 regression Case B: reopening trends after midnight window roll-out (zero task/dashboard field changes) refreshes KPI once and preserves scrollTop', async () => {
  let deliveredCount = 1;
  const { bossHudEl, panels, getTrendsCalls } = buildPanelsHarness({
    fetchTrends: (callNum) => ({
      generated_at: callNum,
      window: 14,
      summary: {
        pr_count: deliveredCount,
        delivered_tasks: deliveredCount,
        local_delivered_tasks: deliveredCount,
        active_projects: 1,
        delivered_projects: deliveredCount > 0 ? 1 : 0,
        daily_delivered_avg: deliveredCount,
        daily_pr_avg: deliveredCount,
        in_progress_count: 1,
        decision_count: 0,
        open_tasks: 1,
        blocked_count: 0,
      },
      series: [],
      projects: [],
      available_projects: [{ id: 'alpha', label: 'alpha' }],
    }),
  });

  panels.openBossHud('trends');
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(bossHudEl.classList.contains('is-trends-wide'), true);
  assert.equal(getTrendsCalls(), 1);
  const host = bossHudEl.querySelector('.of-trends-wrap');
  assert.ok(host);
  assert.equal(host.querySelector('[data-kpi="delivered_tasks"]').querySelector('.tr-kpi-val').textContent, '1');
  host.scrollTop = 240;

  // Close HUD; zero changes to state.tasks or state.options.dashboard — only server window drops deliveredCount 1 -> 0 across midnight
  panels.closeBossHud();
  assert.equal(bossHudEl.classList.contains('is-trends-wide'), false);
  deliveredCount = 0;

  // Reopen HUD reusing existing trends tab
  panels.openBossHud();
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(bossHudEl.classList.contains('is-trends-wide'), true, 'reopened trends tab must be wide');
  assert.equal(bossHudEl.querySelector('.of-trends-wrap'), host, 'host element reused without teardown');
  assert.equal(getTrendsCalls(), 2, 'reopen triggers exactly 1 silent trends reload even when tasks/dashboard unchanged');
  assert.equal(host.querySelector('[data-kpi="delivered_tasks"]').querySelector('.tr-kpi-val').textContent, '0', 'KPI updated from 1 to 0');
  assert.equal(host.scrollTop, 240, 'scrollTop preserved at 240');

  // Subsequent identical renders must not trigger duplicate loads
  panels.renderBossHud();
  panels.renderBossHud();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(getTrendsCalls(), 2, 'subsequent unchanged renderBossHud must keep fetch count at 2');
});

test('M4 regression: switching Boss HUD from overview to trends triggers strictly 1 load and unchanged renderBossHud does not duplicate requests', async () => {
  const { bossHudEl, panels, getTrendsCalls } = buildPanelsHarness();
  panels.openBossHud('overview');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(getTrendsCalls(), 0);

  const trendsBtn = bossHudEl.querySelector('[data-boss-tab="trends"]');
  assert.ok(trendsBtn, 'trends tab button must exist');
  trendsBtn.click();
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(bossHudEl.classList.contains('is-trends-wide'), true);
  assert.equal(getTrendsCalls(), 1, 'clicking trends from overview must trigger exactly 1 fetch');

  // Re-rendering with unchanged data must NOT fire a 2nd or 3rd fetch
  panels.renderBossHud();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(getTrendsCalls(), 1, 'unchanged renderBossHud must keep trends fetch count at 1');
});

test('H5 regression: Room quick-dispatch and Boss HUD quick-dispatch preserve unsent title & priority across blur + redraw, clearing only on submit', async () => {
  const dispatched = [];
  const { doc, drawerEl, bossHudEl, panels, bumpRoomVersion } = buildPanelsHarness({
    onDispatch: async (payload) => { dispatched.push(payload); },
  });

  // 1. Room quick-dispatch: type title -> click P2 (blurs input) -> redraw -> verify preserved -> submit clears
  panels.openRoomDrawer('proj:alpha');
  const form = drawerEl.querySelector('[data-card-form="quick_dispatch"]');
  assert.ok(form);
  const inp = form.querySelector('input');
  inp.value = 'unsent-room-task';
  inp.dispatch('input');
  const p2Btn = form.querySelectorAll('button').find((b) => b.dataset.prio === '2');
  p2Btn.click();
  doc.activeElement = p2Btn; // focus moved off input!

  bumpRoomVersion();
  panels.renderRoomDrawer();

  const form2 = drawerEl.querySelector('[data-card-form="quick_dispatch"]');
  assert.equal(form2.querySelector('input').value, 'unsent-room-task');
  const p2After = form2.querySelectorAll('button').find((b) => b.dataset.prio === '2');
  assert.equal(p2After.getAttribute('aria-pressed'), 'true');

  // Submit clears draft
  form2.dispatch('submit');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].priority, 2);
  panels.renderRoomDrawer();
  assert.equal(drawerEl.querySelector('[data-card-form="quick_dispatch"]').querySelector('input').value, '');

  // 2. Boss HUD quick-dispatch: type title -> blur -> redraw -> verify preserved -> submit clears
  panels.openBossHud('overview');
  const bossForm = bossHudEl.querySelector('.of-exec-dispatch');
  const bossInp = bossForm.querySelector('input');
  bossInp.value = 'unsent-boss-task';
  bossInp.dispatch('input');
  doc.activeElement = null; // blurred!

  panels.renderBossHud();
  assert.equal(bossHudEl.querySelector('.of-exec-dispatch').querySelector('input').value, 'unsent-boss-task');

  bossHudEl.querySelector('.of-exec-dispatch').dispatch('submit');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[1].title, 'unsent-boss-task');
  panels.renderBossHud();
  assert.equal(bossHudEl.querySelector('.of-exec-dispatch').querySelector('input').value, '');
});

test('H5 submit race regression: mid-dispatch redraw clears mounted input on success and restores draft on failure', async () => {
  let mode = 'succeed';
  let panelsRef = null;
  const { doc, drawerEl, bossHudEl, panels } = buildPanelsHarness({
    onDispatch: async () => {
      // Simulate real app.js quickDispatchStudio(): refresh() redraws panels BEFORE onDispatch resolves
      if (mode === 'succeed') {
        panelsRef.renderRoomDrawer();
        panelsRef.renderBossHud();
        return { ok: true, id: 'T-NEW' };
      }
      if (mode === 'fail_obj') {
        return { ok: false, message: 'server_rejected' };
      }
      throw new Error('network_down');
    },
  });
  panelsRef = panels;

  // 1. Room quick-dispatch: success path with mid-dispatch renderRoomDrawer() -> new mounted input is empty!
  panels.openRoomDrawer('proj:alpha');
  const roomForm = drawerEl.querySelector('[data-card-form="quick_dispatch"]');
  const roomInp = roomForm.querySelector('input');
  roomInp.value = 'ship-once';
  roomInp.dispatch('input');
  doc.activeElement = null;
  roomForm.dispatch('submit');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(
    drawerEl.querySelector('[data-card-form="quick_dispatch"]').querySelector('input').value,
    '',
    'newly mounted room input after mid-dispatch redraw must be empty',
  );

  // 2. Room quick-dispatch: failure path restores draft cleanly
  mode = 'fail_throw';
  const roomForm2 = drawerEl.querySelector('[data-card-form="quick_dispatch"]');
  const roomInp2 = roomForm2.querySelector('input');
  roomInp2.value = 'retry-room-task';
  roomInp2.dispatch('input');
  roomForm2.dispatch('submit');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(roomInp2.value, 'retry-room-task', 'failed room submit restores input value');
  panels.renderRoomDrawer();
  assert.equal(
    drawerEl.querySelector('[data-card-form="quick_dispatch"]').querySelector('input').value,
    'retry-room-task',
    'failed room submit keeps draft across subsequent redraw',
  );

  // 3. Boss HUD quick-dispatch: success path with mid-dispatch renderBossHud() -> new mounted input is empty!
  mode = 'succeed';
  panels.openBossHud('overview');
  const bossForm = bossHudEl.querySelector('.of-exec-dispatch');
  const bossInp = bossForm.querySelector('input');
  bossInp.value = 'boss-ship-once';
  bossInp.dispatch('input');
  doc.activeElement = null;
  bossForm.dispatch('submit');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(
    bossHudEl.querySelector('.of-exec-dispatch').querySelector('input').value,
    '',
    'newly mounted Boss HUD input after mid-dispatch redraw must be empty',
  );

  // 4. Boss HUD quick-dispatch: { ok: false } failure path restores draft and shows error!
  mode = 'fail_obj';
  const bossForm2 = bossHudEl.querySelector('.of-exec-dispatch');
  const bossInp2 = bossForm2.querySelector('input');
  bossInp2.value = 'retry-boss-task';
  bossInp2.dispatch('input');
  bossForm2.dispatch('submit');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(bossInp2.value, 'retry-boss-task', 'failed Boss HUD submit restores input value');
  panels.renderBossHud();
  assert.equal(
    bossHudEl.querySelector('.of-exec-dispatch').querySelector('input').value,
    'retry-boss-task',
    'failed Boss HUD submit keeps draft across subsequent redraw',
  );
});

test('H5 room mid-dispatch redraw regression A/B/C: throw and ok:false immediately restore mounted form & retry payload, while newer draft is preserved', async () => {
  // Test A: mid-dispatch redraw then throw -> immediately restores currently mounted form (no manual redraw) and retry submits P2
  const payloadsA = [];
  let failNextA = true;
  let panelsA = null;
  let bumpA = null;
  const hA = buildPanelsHarness({
    onDispatch: async (payload) => {
      payloadsA.push(payload);
      bumpA();
      panelsA.renderRoomDrawer();
      if (failNextA) {
        failNextA = false;
        throw new Error('net fail');
      }
      return { ok: true, id: 'T-RETRY-OK' };
    },
  });
  panelsA = hA.panels;
  bumpA = hA.bumpRoomVersion;

  panelsA.openRoomDrawer('proj:alpha');
  const oldFormA = hA.drawerEl.querySelector('[data-card-form="quick_dispatch"]');
  const oldInpA = oldFormA.querySelector('input');
  oldInpA.value = 'retry';
  oldInpA.dispatch('input');
  oldFormA.querySelectorAll('button').find((b) => b.dataset.prio === '2').click();
  hA.doc.activeElement = null; // blur before submit
  oldFormA.dispatch('submit');
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(hA.drawerEl.contains(oldInpA), false, 'mid-dispatch redraw detached original input');
  // Do NOT call renderRoomDrawer() manually: currently mounted form must already be restored!
  const liveFormA = hA.drawerEl.querySelector('[data-card-form="quick_dispatch"]');
  assert.equal(liveFormA.querySelector('input').value, 'retry', 'new mounted input immediately restored');
  const p2LiveA = liveFormA.querySelectorAll('button').find((b) => b.dataset.prio === '2');
  const p1LiveA = liveFormA.querySelectorAll('button').find((b) => b.dataset.prio === '1');
  assert.equal(p2LiveA.getAttribute('aria-pressed'), 'true', 'P2 immediately restored as selected');
  assert.equal(p2LiveA.classList.contains('is-active'), true);
  assert.equal(p1LiveA.getAttribute('aria-pressed'), 'false');
  const errLiveA = liveFormA.querySelector('[data-role="room-dispatch-error"]');
  assert.ok(errLiveA && errLiveA.hidden === false, 'dispatch failure alert immediately visible');
  assert.ok(errLiveA.textContent.includes('net fail'));

  // Retry submit directly on restored mounted form -> payload carries project/title/priority=2 and succeeds
  liveFormA.dispatch('submit');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(payloadsA.length, 2);
  assert.deepEqual(payloadsA[1], { project: 'alpha', title: 'retry', priority: 2, stage: 'dev' });
  const afterRetryFormA = hA.drawerEl.querySelector('[data-card-form="quick_dispatch"]');
  assert.equal(afterRetryFormA.querySelector('input').value, '', 'successful retry clears mounted input');
  assert.equal(afterRetryFormA.querySelector('[data-role="room-dispatch-error"]').hidden, true);

  // Test B: mid-dispatch redraw then return { ok: false } -> return value propagates & immediately restores new form
  let panelsB = null;
  let bumpB = null;
  const hB = buildPanelsHarness({
    onDispatch: async () => {
      bumpB();
      panelsB.renderRoomDrawer();
      return { ok: false, message: 'server_rejected' };
    },
  });
  panelsB = hB.panels;
  bumpB = hB.bumpRoomVersion;

  panelsB.openRoomDrawer('proj:alpha');
  const oldFormB = hB.drawerEl.querySelector('[data-card-form="quick_dispatch"]');
  const oldInpB = oldFormB.querySelector('input');
  oldInpB.value = 'retry';
  oldInpB.dispatch('input');
  oldFormB.querySelectorAll('button').find((b) => b.dataset.prio === '2').click();
  hB.doc.activeElement = null;
  oldFormB.dispatch('submit');
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(hB.drawerEl.contains(oldInpB), false, 'mid-dispatch redraw detached original input');
  const liveFormB = hB.drawerEl.querySelector('[data-card-form="quick_dispatch"]');
  assert.equal(liveFormB.querySelector('input').value, 'retry', 'ok:false immediately restores mounted input');
  assert.equal(liveFormB.querySelectorAll('button').find((b) => b.dataset.prio === '2').getAttribute('aria-pressed'), 'true');
  const errLiveB = liveFormB.querySelector('[data-role="room-dispatch-error"]');
  assert.ok(errLiveB && errLiveB.hidden === false && errLiveB.textContent.includes('server_rejected'));

  // Test C: user enters a newer draft during pending request -> old request failure must NOT overwrite newer draft
  let rejectPendingC = null;
  let panelsC = null;
  let bumpC = null;
  const hC = buildPanelsHarness({
    onDispatch: () => {
      bumpC();
      panelsC.renderRoomDrawer();
      return new Promise((_res, rej) => { rejectPendingC = rej; });
    },
  });
  panelsC = hC.panels;
  bumpC = hC.bumpRoomVersion;

  panelsC.openRoomDrawer('proj:alpha');
  const oldFormC = hC.drawerEl.querySelector('[data-card-form="quick_dispatch"]');
  const oldInpC = oldFormC.querySelector('input');
  oldInpC.value = 'retry';
  oldInpC.dispatch('input');
  oldFormC.querySelectorAll('button').find((b) => b.dataset.prio === '2').click();
  hC.doc.activeElement = null;
  oldFormC.dispatch('submit');
  await new Promise((r) => setTimeout(r, 5));

  assert.equal(hC.drawerEl.contains(oldInpC), false);
  const newFormC = hC.drawerEl.querySelector('[data-card-form="quick_dispatch"]');
  const newInpC = newFormC.querySelector('input');
  newInpC.value = 'newer-task';
  newInpC.dispatch('input');

  // Now old request fails
  rejectPendingC(new Error('net fail'));
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(newInpC.value, 'newer-task', 'newer draft must NOT be overwritten by failed old dispatch');
  const errLiveC = newFormC.querySelector('[data-role="room-dispatch-error"]');
  assert.ok(errLiveC && errLiveC.hidden === false && errLiveC.textContent.includes('net fail'));
  // Even after another redraw, newer draft remains intact
  hC.doc.activeElement = null;
  bumpC();
  panelsC.renderRoomDrawer();
  assert.equal(hC.drawerEl.querySelector('[data-card-form="quick_dispatch"]').querySelector('input').value, 'newer-task');
});

test('Boss HUD approvals tab SSE refresh: updates in place without resetting scrollTop or rebuilding approval list', () => {
  const { panels, bossHudEl } = buildPanelsHarness();
  panels.openBossHud('approvals');
  const grid = bossHudEl.querySelector('.of-exec-grid');
  const list = bossHudEl.querySelector('[data-role="approval-list"]');
  assert.ok(grid && list, 'approvals tab renders grid and approval list');
  const sentinelCard = bossHudEl.ownerDocument.createElement('article');
  sentinelCard.dataset.askId = 'tt_task:keep-me';
  list.append(sentinelCard);
  grid.scrollTop = 310;

  // Simulate SSE refresh calling renderBossHud() while user is scrolled down on approvals tab
  panels.renderBossHud();

  assert.equal(bossHudEl.querySelector('.of-exec-grid'), grid, 'approvals grid DOM node reused in place');
  assert.equal(bossHudEl.querySelector('[data-role="approval-list"]'), list, 'approval list reused in place');
  assert.equal(list.contains(sentinelCard), true, 'existing card node survives SSE renderBossHud');
  assert.equal(grid.scrollTop, 310, 'approvals tab scrollTop preserved across SSE refresh');
});

test('H4 Room drawer & approval filter refresh: preserves focus on room ask card button and approval filter chip', () => {
  // 1. Room drawer ask card button focus survives renderRoomDrawer() SSE rebuild
  let activeDrawerAskBtn = null;
  const h = buildPanelsHarness({
    renderDrawerAsks({ doc: d, drawerEl: de }) {
      const asksZone = de.querySelector('[data-role="drawer-asks"]');
      const list = asksZone ? asksZone.querySelector('[data-role="ask-list"]') : null;
      if (!list) return;
      const card = d.createElement('article');
      card.dataset.askId = 'tt_task:room-ask-1';
      const optBtn = d.createElement('button');
      optBtn.dataset.askOption = '0';
      optBtn.dataset.askGroup = '0';
      const bgBtn = d.createElement('button');
      bgBtn.dataset.action = 'toggle-ask-bg';
      card.append(optBtn, bgBtn);
      list.replaceChildren(card);
      activeDrawerAskBtn = optBtn;
    },
  });
  const { doc, panels, bumpRoomVersion } = h;
  panels.openRoomDrawer('proj:alpha');
  assert.ok(activeDrawerAskBtn, 'room drawer ask card button mounted');
  doc.activeElement = activeDrawerAskBtn;

  bumpRoomVersion();
  panels.renderRoomDrawer();

  assert.ok(doc.activeElement, 'focus must not be lost after room drawer SSE refresh');
  assert.equal(doc.activeElement.dataset.askOption, '0');
  assert.equal(doc.activeElement.closest('[data-ask-id]')?.dataset.askId, 'tt_task:room-ask-1');

  // 2. Approval filter chip focus survives capture/restore even when filter bar rebuilds
  const filterWrap = doc.createElement('div');
  const chipAll = doc.createElement('button');
  chipAll.dataset.approvalFilter = '';
  const chipTt = doc.createElement('button');
  chipTt.dataset.approvalFilter = 'tt 決策';
  filterWrap.append(chipAll, chipTt);
  doc.activeElement = chipTt;

  const saved = captureFocusTarget(filterWrap, doc);
  const nextAll = doc.createElement('button');
  nextAll.dataset.approvalFilter = '';
  const nextTt = doc.createElement('button');
  nextTt.dataset.approvalFilter = 'tt 決策';
  filterWrap.replaceChildren(nextAll, nextTt);
  doc.activeElement = null;

  assert.equal(restoreFocusTarget(filterWrap, saved), true);
  assert.equal(doc.activeElement, nextTt, 'approval filter button regains focus after rebuild');
});
