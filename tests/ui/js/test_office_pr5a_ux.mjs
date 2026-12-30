// PR-5a cross-view continuity: project context kept across tabs, the office scene remembered between visits, one key
// table, office verbs in the command palette, shared status colours, a dark task panel over the game stages, three
// nav groups, task panels in the URL, request ids bound to drafts, and the two PR-4 follow-ups.
// Run directly: node --test tests/ui/js/test_office_pr5a_ux.mjs
//
// Locks what is checkable without a browser:
//   - router.js: the tab-switch state (project kept, filters reset), the same-screen test, the nav groups, and the
//     task entry: opening pushes one marked entry, closing steps back over it (or rewrites a direct deep link)
//   - index.html / app.js / app.css: six tabs in three groups with two separators, the drafts chip, the palette
//     registry, `/` and N in every view, task panels opened through the router, the dark dialog shell
//   - office-view.js / office-sim.js: scene snapshot build / validate / restore plan, a standing Boss placed only
//     where he can stand, the palette verbs, request ids reused for the same draft
//   - live.js: the status probe and the polling request give up after 4 s instead of hanging the loop
//   - app.js senseBeat: a heartbeat redraw drops the drawn fingerprint so the next live refresh cannot be skipped
// The real flows (mouse, keyboard, history, sessionStorage) live in office_e2e.mjs and groups_e2e.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULTS,
  ENABLE_RPG_VIEW,
  NAV_GROUPS,
  TASK_BACK_WAIT_MS,
  TASK_ENTRY_KEY,
  VIEWS,
  buildQuery,
  createRouter,
  navViewFor,
  parseQuery,
  sameScreen,
  viewSwitchState,
} from '../../../src/tt/ui/static/router.js';
import { POLL_MS, PROBE_TIMEOUT_MS, createLiveClient, withTimeout } from '../../../src/tt/ui/static/live.js';
import { BUILTIN_BLUEPRINTS } from '../../../src/tt/ui/static/studio-scene.js';
import { createOfficeSim } from '../../../src/tt/ui/static/office/office-sim.js';
import { canStandAtWorldPos } from '../../../src/tt/ui/static/office/office-pathfind.js';
import { CAMERA_LIMITS } from '../../../src/tt/ui/static/office/office-camera.js';
import {
  LIGHTING_MODE_ZH,
  OFFICE_LIGHTING_MODES,
  OFFICE_SCENE_STORAGE_KEY,
  askAnswerSignature,
  botTalkSignature,
  buildAskAnswerPayload,
  buildOfficeCommandVerbs,
  buildSceneSnapshot,
  loadSceneSnapshot,
  makeAskRequestId,
  makeBotTalkRequestId,
  nextLightingMode,
  normalizeSceneSnapshot,
  resolveDraftRequestId,
  resolveSceneRestore,
  saveSceneSnapshot,
} from '../../../src/tt/ui/static/office/office-view.js';
import { readOfficeViewFamily } from './office_view_family.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATIC = resolve(HERE, '../../../src/tt/ui/static');
const read = (rel) => readFileSync(resolve(STATIC, rel), 'utf8');
const APP_JS = read('app.js');
const APP_CSS = read('app.css');
const INDEX_HTML = read('index.html');
const ROUTER_JS = read('router.js');
const LIVE_JS = read('live.js');
const VIEW_SRC = readOfficeViewFamily();
const SIM_SRC = read('office/office-sim.js');
// PR-R5: the request-id helpers moved, unchanged, into the leaf the office and the guild share
const SHARED_SRC = read('rpg/shared-command-defs.js');
const OFFICE_CSS = read('office/office.css');
const RPG_CSS = read('rpg/rpg.css');

function sliceBetween(src, from, to) {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `missing start marker: ${from}`);
  const b = src.indexOf(to, a + from.length);
  assert.ok(b > a, `missing end marker: ${to}`);
  return src.slice(a, b);
}

class Storage {
  constructor(data = {}) { this.data = { ...data }; }
  getItem(k) { return k in this.data ? this.data[k] : null; }
  setItem(k, v) { this.data[k] = String(v); }
  removeItem(k) { delete this.data[k]; }
}

// A window with a real history stack: pushState / replaceState / back and popstate, enough to walk the task entry.
class HistoryWindow {
  constructor(search = '') {
    this.location = { search, origin: 'http://127.0.0.1:9' };
    this.entries = [{ url: '/' + search, state: null }];
    this.index = 0;
    this.listeners = {};
    this.timers = [];
    this.log = [];
    this.pendingBack = [];
    const self = this;
    this.history = {
      get state() { return self.entries[self.index].state; },
      pushState(state, _title, url) {
        self.entries = self.entries.slice(0, self.index + 1);
        self.entries.push({ url, state });
        self.index += 1;
        self.location.search = url.slice(1);
        self.log.push(['push', url]);
      },
      replaceState(state, _title, url) {
        self.entries[self.index] = { url, state };
        self.location.search = url.slice(1);
        self.log.push(['replace', url]);
      },
      back() {
        self.log.push(['back']);
        if (self.index === 0 || self.backBroken) return;
        const land = () => {
          self.index -= 1;
          self.location.search = self.entries[self.index].url.slice(1);
          if (self.listeners.popstate) self.listeners.popstate();
        };
        // A real browser lands a traversal later, in its own task; `backDeferred` keeps it until the test lets it go
        if (self.backDeferred) self.pendingBack.push(land);
        else land();
      },
    };
  }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  removeEventListener(name) { delete this.listeners[name]; }
  setTimeout(fn, ms) { this.timers.push({ fn, ms, live: true }); return this.timers.length; }
  clearTimeout(id) { if (this.timers[id - 1]) this.timers[id - 1].live = false; }
}

// ---------------------------------------------------------------- U5-7 three nav groups

test('U5-7 nav: six tabs in three groups split by two separators; 草稿 left the top bar and disabled rpg is omitted', () => {
  assert.equal(ENABLE_RPG_VIEW, false);
  const nav = INDEX_HTML.match(/<nav aria-label="主要畫面">(.*?)<\/nav>/);
  assert.ok(nav, 'main nav exists');
  // 總覽・趨勢報表 | 實況・辦公室 | 列表・看板, read straight off the markup
  const groups = nav[1].split('<span class="nav-sep" aria-hidden="true"></span>')
    .map((part) => [...part.matchAll(/<button id="([^"]+)">([^<]+)<\/button>/g)].map((m) => m[2]));
  assert.deepEqual(groups, [['總覽', '趨勢報表'], ['實況', '辦公室'], ['列表', '看板']]);
  assert.equal((nav[1].match(/class="nav-sep"/g) || []).length, 2);
  assert.ok(!INDEX_HTML.includes('navDrafts'));
  assert.ok(!INDEX_HTML.includes('navRpg'));
  assert.ok(!INDEX_HTML.includes('魔導公會'));

  assert.deepEqual(NAV_GROUPS.map((g) => [...g]), [['dashboard', 'trends'], ['studio', 'office'], ['list', 'board']]);
  assert.equal(NAV_GROUPS.flat().length, 6);
  // The legacy drafts view keeps its route and lights the list tab
  assert.ok(VIEWS.includes('drafts'));
  assert.equal(parseQuery('?view=drafts').view, 'drafts');
  assert.equal(buildQuery({ ...DEFAULTS, view: 'drafts' }), '/?view=drafts');
  assert.equal(navViewFor('drafts'), 'list');
  for (const v of NAV_GROUPS.flat()) assert.equal(navViewFor(v), v);

  // app.js: the nav ids match the six active tabs, nothing still reaches for the removed button, drafts still drills
  const ids = APP_JS.match(/^const NAV_IDS=(\{.*\});$/m);
  assert.ok(ids, 'NAV_IDS exists');
  assert.deepEqual(Object.keys(new Function('ENABLE_RPG_VIEW', `return ${ids[1]}`)(ENABLE_RPG_VIEW)), NAV_GROUPS.flat());
  assert.ok(APP_JS.includes('const on=NAV_IDS[navViewFor(view)];'));
  assert.ok(!APP_JS.includes('navDrafts'));
  assert.ok(APP_JS.includes("if(s.view==='drafts')return {label:'草稿',test:t=>t.state==='draft'};"));

  // The separator is a hairline in both the page header and the dark lens deck of the game views
  assert.match(APP_CSS, /header nav \.nav-sep \{[^}]*width: 1px;[^}]*background: var\(--border-soft\);/);
  assert.match(APP_CSS, /body\.is-office-view > header nav \.nav-sep,\s*body\.is-rpg-view > header nav \.nav-sep \{[^}]*background: var\(--tt-deck-edge\);/);
});

test('U5-7 drafts chip: the first chip of the status row is 草稿, with the number of drafts on it', () => {
  // The status row is built from stateNames in order, and draft comes first
  const names = APP_JS.match(/^const stateNames=(\{.*\});$/m);
  assert.ok(names);
  assert.equal(Object.keys(new Function(`return ${names[1]}`)())[0], 'draft');
  const row = sliceBetween(APP_JS, "for(const [field,label,values] of [['project','專案'", "$('filters').append(row)");
  assert.ok(row.includes("['state','狀態',Object.keys(stateNames)]"));
  assert.ok(row.includes("if(field==='state'&&v==='draft'){"));
  assert.ok(row.includes("b.id='draftsChip';b.dataset.count=String(n);"));
  assert.ok(row.includes("node('span',String(n),'chip-count')"));
  // The count is the number of tasks in the draft state
  const count = APP_JS.match(/^function draftCount\(\)\{return (.+)\}$/m);
  assert.ok(count);
  const draftCount = new Function('tasks', `return ${count[1]}`);
  assert.equal(draftCount([{ state: 'draft' }, { state: 'ready' }, { state: 'draft' }]), 2);
  assert.equal(draftCount([]), 0);
  assert.match(APP_CSS, /\.chips button \.chip-count \{/);
});

// ---------------------------------------------------------------- U5-1 project context across views

test('U5-1 router: a tab switch keeps the project in focus and resets every other filter', () => {
  const from = { ...DEFAULTS, view: 'list', project: 'clay', state: 'blocked', priority: 1, preset: 'owner', q: 'x', layout: 'flat', group: 'g1', days: 14, task: 'T-1', tab: 'draft' };
  const next = viewSwitchState(from, 'office');
  assert.deepEqual(next, { ...DEFAULTS, view: 'office', project: 'clay', days: 14 });
  assert.equal(buildQuery(next), '/?view=office&project=clay&days=14');
  // Clearing a drill-down goes through the same switch with keepProject off: the project goes too
  assert.deepEqual(viewSwitchState(from, 'list', { keepProject: false }), { ...DEFAULTS, view: 'list', days: 14 });
  // No project in focus: nothing appears out of thin air; disabled rpg falls back to dashboard
  assert.equal(buildQuery(viewSwitchState({ ...DEFAULTS, view: 'list' }, 'studio')), '/?view=studio');
  assert.deepEqual(viewSwitchState(from, 'rpg'), { ...DEFAULTS, view: 'dashboard', project: 'clay', days: 14 });
  assert.equal(buildQuery(viewSwitchState({ ...DEFAULTS, view: 'list' }, 'rpg')), '/');

  const win = new HistoryWindow('?view=list&project=clay&state=blocked');
  const seen = [];
  const router = createRouter({ win, storage: new Storage(), onChange: (s) => seen.push(s) });
  router.switchView('office');
  assert.equal(win.location.search, '?view=office&project=clay');
  router.switchView('rpg');
  assert.equal(router.get().view, 'dashboard');
  assert.equal(win.location.search, '?project=clay');
  router.switchView('studio');
  assert.equal(win.location.search, '?view=studio&project=clay');
  router.switchView('list', { keepProject: false });
  assert.equal(win.location.search, '?view=list');
  router.destroy();

  // app.js: tabs and palette go through the keeping switch; the two "clear filters" paths drop the project
  assert.ok(APP_JS.includes('function go(v,opts){return router.switchView(v,opts)}'));
  assert.ok(APP_JS.includes("function clear(){if(drill||routeState().group)return go(view==='board'?'board':'list',{keepProject:false});"));
  assert.ok(APP_JS.includes("$('drillClear').onclick=()=>go(view==='board'?'board':'list',{keepProject:false});"));
  assert.equal((APP_JS.match(/keepProject:false/g) || []).length, 3); // the two callers and the comment on go()
  // The office is handed the project from the URL and reports the project it was sent to
  assert.ok(APP_JS.includes('focusProject:routeState().project||null,'));
  assert.ok(APP_JS.includes("onFocusProject:pid=>{if(view==='office'&&router.get().project!==pid)router.navigate({project:pid},{replace:true})},"));
});

test('U5-1 office: the URL project takes the camera on entering and only again when it changes', () => {
  const focus = sliceBetween(VIEW_SRC, '  function applyProjectFocus(projectId) {', '  // ---------------- U5-4 palette verbs');
  // The same value re-sent by a live refresh is a no-op: the camera is not pulled back; a failed focus never locks out retries
  assert.match(focus, /if \(pid === \(lastFocusProject \|\| ''\)\) return false;\s*if \(!focusProjectRoom\(pid\)\) return false;\s*lastFocusProject = pid;\s*cameraClaimed = true;/);
  // A pod on another floor is reached by switching floor first, then the usual smooth fly
  const fly = sliceBetween(VIEW_SRC, '  function focusProjectRoom(projectId) {', '  // U5-1: the project in the URL');
  assert.match(fly, /resolveProjectFocusFloor\(sim\.state\.floorplan, pid\)/);
  assert.match(fly, /switchOfficeFloor\(onFloor, \{ fromElevator: false \}\);/);
  assert.match(fly, /return flyCameraToRoom\(room\.id, 1\.25\);/);
  // Entering: the remembered scene is applied first (controller start), the project focus after it, so it wins
  const boot = sliceBetween(VIEW_SRC, '  // Initial sync & kick off loop', '  // ---------------- Live Host Sync');
  assert.ok(boot.indexOf('resizeStageCanvas();') < boot.indexOf('applyProjectFocus(options.focusProject);'));
  assert.ok(VIEW_SRC.indexOf('const scenePlan = resolveSceneRestore(') < VIEW_SRC.indexOf('const camera = createCameraState({'));
  // Later host syncs pass it again; prefs that arrive late no longer reset a camera that was claimed
  const sync = sliceBetween(VIEW_SRC, '  function syncFromHost(nextTasks, nextOptions, nextHandlers) {', '  function dispose() {');
  assert.ok(sync.includes('applyProjectFocus(options.focusProject);'));
  assert.match(sync, /if \(!cameraClaimed\) \{\s*camera\.followBoss = prefs\.camera\.follow_boss !== false;/);
});

// ---------------------------------------------------------------- U5-8 task panel in the URL

test('U5-8 router: opening a task pushes one marked entry; closing steps back over it and keeps view and project', async () => {
  const win = new HistoryWindow('?view=office&project=clay');
  const seen = [];
  const router = createRouter({ win, storage: new Storage(), onChange: (s) => seen.push(s) });

  router.openTask('clay-7');
  assert.equal(win.location.search, '?view=office&project=clay&task=clay-7');
  assert.deepEqual(win.log.at(-1), ['push', '/?view=office&project=clay&task=clay-7']);
  assert.deepEqual(win.history.state, { [TASK_ENTRY_KEY]: true });
  assert.equal(win.entries.length, 2);
  // Another task, or another tab of the same task, reuses the entry: history does not pile up
  router.openTask('clay-8', 'draft');
  assert.equal(win.location.search, '?view=office&project=clay&task=clay-8&tab=draft');
  assert.equal(win.log.at(-1)[0], 'replace');
  assert.deepEqual(win.history.state, { [TASK_ENTRY_KEY]: true });
  assert.equal(win.entries.length, 2);

  // Closing the panel: back over the pushed entry, the task is gone, view and project stay
  const closed = await router.closeTask();
  assert.deepEqual(win.log.at(-1), ['back']);
  assert.equal(win.location.search, '?view=office&project=clay');
  assert.equal(closed.task, null);
  assert.equal(closed.view, 'office');
  assert.equal(closed.project, 'clay');
  assert.equal(win.entries.length, 2, 'the task entry is still ahead for Forward, nothing was added');
  assert.equal(win.index, 0);
  assert.equal(seen.at(-1).task, null);
  assert.ok(win.timers.every((t) => !t.live), 'the fallback timer was cleared');

  // The browser's own Back does the same through popstate
  router.openTask('clay-7');
  win.history.back();
  assert.equal(router.get().task, null);
  assert.equal(router.get().view, 'office');
  assert.equal(seen.at(-1).task, null);
  // Closing with no task open is a no-op
  const before = win.log.length;
  await router.closeTask();
  assert.equal(win.log.length, before);
  router.destroy();
});

test('U5-8 router: a deep link opened directly has nothing behind it, so closing rewrites its own entry', async () => {
  for (const view of ['office', 'studio', 'list']) {
    const win = new HistoryWindow(`?view=${view}&task=T-9`);
    const router = createRouter({ win, storage: new Storage(), onChange: () => {} });
    assert.equal(router.get().task, 'T-9', view);
    assert.equal(router.get().view, view);
    await router.closeTask();
    assert.deepEqual(win.log, [['replace', `/?view=${view}`]], view);
    assert.equal(win.entries.length, 1);
    router.destroy();
  }
  // Disabled rpg deep link normalizes view=rpg away on boot while keeping task, then closes cleanly to '/'
  const rpgWin = new HistoryWindow('?view=rpg&task=T-9');
  const rpgRouter = createRouter({ win: rpgWin, storage: new Storage(), onChange: () => {} });
  assert.equal(rpgRouter.get().view, 'dashboard');
  assert.equal(rpgRouter.get().task, 'T-9');
  assert.deepEqual(rpgWin.log, [['replace', '/?task=T-9']]);
  await rpgRouter.closeTask();
  assert.deepEqual(rpgWin.log.at(-1), ['replace', '/']);
  assert.equal(rpgWin.entries.length, 1);
  rpgRouter.destroy();
  // A history that cannot go back (no popstate arrives): after the wait the entry is rewritten instead
  const win = new HistoryWindow('?view=office');
  const router = createRouter({ win, storage: new Storage(), onChange: () => {} });
  router.openTask('T-1');
  win.backBroken = true;
  const pending = router.closeTask();
  const fallback = win.timers.at(-1);
  assert.equal(fallback.ms, TASK_BACK_WAIT_MS);
  fallback.fn();
  const state = await pending;
  assert.equal(state.task, null);
  assert.deepEqual(win.log.at(-1), ['replace', '/?view=office']);
  router.destroy();
});

test('U5-8 router: two closes in a row step back once, not twice (double click on 關閉, or Esc then a click, while a draft saves)', async () => {
  const win = new HistoryWindow('?view=office&project=clay');
  win.backDeferred = true;
  const router = createRouter({ win, storage: new Storage(), onChange: () => {} });
  router.openTask('clay-7');
  const backs = () => win.log.filter((e) => e[0] === 'back').length;
  // The first close asks the browser to go back; until that lands the URL still carries the task
  const first = router.closeTask();
  assert.equal(backs(), 1);
  assert.equal(router.get().task, 'clay-7');
  const second = router.closeTask();
  const third = router.closeTask();
  assert.equal(backs(), 1, 'the later closes join the one already under way');
  assert.equal(win.pendingBack.length, 1);
  // The traversal lands: everyone is released on the same screen, one step back and no further
  win.pendingBack.shift()();
  const states = await Promise.all([first, second, third]);
  for (const st of states) {
    assert.equal(st.task, null);
    assert.equal(st.view, 'office');
    assert.equal(st.project, 'clay');
  }
  assert.equal(win.index, 0);
  assert.equal(win.location.search, '?view=office&project=clay');
  assert.ok(win.timers.every((t) => !t.live));
  // Nothing is left waiting: the next open / close cycle goes back exactly once more
  router.openTask('clay-8');
  const again = router.closeTask();
  assert.equal(backs(), 2);
  win.pendingBack.shift()();
  assert.equal((await again).task, null);

  // The same pair of closes when the browser never lands the traversal: one rewrite, both released
  router.openTask('clay-9');
  win.backBroken = true;
  const a = router.closeTask();
  const b = router.closeTask();
  assert.equal(backs(), 3);
  win.timers.at(-1).fn();
  assert.equal((await a).task, null);
  assert.equal((await b).task, null);
  assert.equal(win.log.filter((e) => e[0] === 'replace' && e[1] === '/?view=office&project=clay').length, 1);
  router.destroy();
});

test('U5-8 app.js: every task panel opens through the router, and a task-only change does not rebuild the view', () => {
  assert.equal(sameScreen({ ...DEFAULTS, view: 'office', project: 'a' }, { ...DEFAULTS, view: 'office', project: 'a', task: 'T', tab: 'draft' }), true);
  assert.equal(sameScreen({ ...DEFAULTS, view: 'office' }, { ...DEFAULTS, view: 'rpg' }), false);
  assert.equal(sameScreen({ ...DEFAULTS, view: 'list' }, { ...DEFAULTS, view: 'list', project: 'a' }), false);
  assert.equal(sameScreen(null, { ...DEFAULTS }), false);

  // Game views, overview, trends, list and keyboard all call openTask; nothing opens a panel behind the router's back
  assert.equal((APP_JS.match(/onOpenTask:id=>run\(\(\)=>openTask\(id(?:,'detail')?\)\)\(\),/g) || []).length, 6);
  assert.ok(!/onOpenTask:id=>run\(\(\)=>open\(/.test(APP_JS));
  assert.ok(APP_JS.includes('card.onclick=run(()=>openTask(t.id));'));
  const openTask = sliceBetween(APP_JS, 'function openTask(id,tab=\'detail\'){', '// 深色遊戲舞台');
  assert.ok(openTask.includes('router.openTask(id,routeTab);'));
  assert.ok(openTask.includes('return routeWork;'));
  // Closing by hand takes the task out of the URL; a close that came from the route leaves the URL alone
  assert.ok(APP_JS.includes("if(!(opts&&opts.fromRoute===true)&&router&&router.get().task)await router.closeTask();"));
  const route = sliceBetween(APP_JS, 'async function syncTaskDrawer(s){', "$('drawer').oncancel=");
  assert.ok(route.includes("try{await open(s.task,ROUTE_TABS[s.tab]||'detail')}"));
  assert.ok(route.includes('await closeDrawer({fromRoute:true})'));
  // A task that cannot be opened does not stay in the URL
  assert.ok(route.includes("catch(e){if(router.get().task===s.task)router.navigate({task:null,tab:null},{replace:true});throw e}"));
  // show() only runs when the screen itself changed; deep links open their panel on first load too
  assert.ok(route.includes('else if(!sameScreen(prev,s))await show(s);'));
  assert.ok(route.includes('if(now.task===s.task&&now.tab===s.tab)await syncTaskDrawer(s);'));
  assert.ok(APP_JS.includes('onChange:s=>{routeWork=run(()=>onRoute(s))()}'));
  assert.ok(APP_JS.includes('await Promise.all([loadPipelines(),onRoute(router.get()),loadSense()]);'));
});

// ---------------------------------------------------------------- U5-2 scene memory

const camOf = (over = {}) => ({ targetX: 640, targetY: 420, targetZoom: 1.3, followBoss: true, ...over });

test('U5-2 snapshot: leaving stores Boss position, zoom, floor and follow; a malformed entry reads as nothing', () => {
  assert.equal(OFFICE_SCENE_STORAGE_KEY, 'tt.office.scene.v1');
  const standing = buildSceneSnapshot({
    boss: { x: 512.3456, y: 300.004, facing: 'left', interactPhase: 'NONE', interactStationId: null },
    camera: camOf({ followBoss: false, targetX: 700, targetY: 360, targetZoom: 1.45 }),
    floorIndex: 1,
  });
  assert.deepEqual(standing, {
    v: 1, x: 512.35, y: 300, facing: 'left', seated: false, settled: true, zoom: 1.45, follow: false, cx: 700, cy: 360,
    floor: 1, deck: false, deckAuto: false,
  });
  // Seated behind his own desk: the boot pose. Mid-way into a chair or at another station: not settled.
  const seated = buildSceneSnapshot({ boss: { x: 1, y: 2, interactPhase: 'PERFORMING', interactStationId: 'boss_desk' }, camera: camOf(), floorIndex: 0, deckOpen: true, deckAuto: true });
  assert.equal(seated.seated, true);
  assert.equal(seated.settled, true);
  assert.equal(seated.deck, true);
  assert.equal(seated.deckAuto, true);
  for (const boss of [
    { x: 1, y: 2, interactPhase: 'ENTERING', interactStationId: 'boss_desk' },
    { x: 1, y: 2, interactPhase: 'EXITING', interactStationId: 'boss_desk' },
    { x: 1, y: 2, interactPhase: 'PERFORMING', interactStationId: 'lounge_sofa' },
    { x: 1, y: 2, interactPhase: 'APPROACHING', interactStationId: 'boss_desk' },
  ]) {
    const snap = buildSceneSnapshot({ boss, camera: camOf(), floorIndex: 0, deckOpen: true });
    assert.equal(snap.seated, false, boss.interactPhase);
    assert.equal(snap.settled, false, boss.interactPhase);
    assert.equal(snap.deck, false, 'the deck is only remembered with a seated Boss');
  }
  // While the seat push-in holds the camera, what is stored is the framing it will hand back
  const pushed = buildSceneSnapshot({
    boss: { x: 1, y: 2, interactPhase: 'PERFORMING', interactStationId: 'boss_desk' },
    camera: camOf({ targetZoom: 1.25, followBoss: false }),
    floorIndex: 0,
    seatSaved: { x: 900, y: 400, zoom: 0.92, followBoss: true },
  });
  assert.equal(pushed.zoom, 0.92);
  assert.equal(pushed.follow, true);
  assert.equal(buildSceneSnapshot({}), null);

  // Round trip through storage, and every way a stored entry can be wrong
  const storage = new Storage();
  assert.equal(saveSceneSnapshot(storage, standing), true);
  const { v: _version, ...stored } = standing;
  assert.deepEqual(loadSceneSnapshot(storage), stored, 'read back without the version field');
  assert.equal(saveSceneSnapshot(storage, null), true);
  assert.equal(storage.getItem(OFFICE_SCENE_STORAGE_KEY), null, 'saving nothing clears the entry');
  assert.equal(loadSceneSnapshot(storage), null);
  for (const bad of [null, 'x', [], { v: 2, x: 1, y: 1, zoom: 1, floor: 0 }, { v: 1, x: 'a', y: 1, zoom: 1, floor: 0 },
    { v: 1, x: 1, y: NaN, zoom: 1, floor: 0 }, { v: 1, x: 1, y: 1, zoom: Infinity, floor: 0 }, { v: 1, x: 1, y: 1, zoom: 1, floor: -1 },
    { v: 1, x: 1, y: 1, zoom: 1, floor: 1.5 }, { v: 1, x: 1, y: 1, zoom: 1 }]) {
    assert.equal(normalizeSceneSnapshot(bad), null, JSON.stringify(bad));
  }
  assert.equal(loadSceneSnapshot(new Storage({ [OFFICE_SCENE_STORAGE_KEY]: '{not json' })), null);
  assert.equal(loadSceneSnapshot(null), null);
  assert.equal(loadSceneSnapshot({ getItem() { throw new Error('denied'); } }), null);
  assert.equal(saveSceneSnapshot({ setItem() { throw new Error('quota'); } }, standing), false);
  // An absurd zoom is clamped to what the camera allows; an unknown facing falls back
  const clamped = normalizeSceneSnapshot({ v: 1, x: 1, y: 1, zoom: 99, floor: 0, facing: 'sideways' });
  assert.equal(clamped.zoom, CAMERA_LIMITS.maxZoom);
  assert.equal(clamped.facing, 'down');
  assert.equal(normalizeSceneSnapshot({ v: 1, x: 1, y: 1, zoom: 0.01, floor: 0 }).zoom, CAMERA_LIMITS.minZoom);
});

test('U5-2 restore plan: the Boss stands again only if he stood still; anything else takes the legal default seat', () => {
  const base = { x: 500, y: 300, facing: 'up', seated: false, settled: true, zoom: 1.4, follow: false, cx: 610, cy: 333, floor: 1, deck: false, deckAuto: false };
  assert.deepEqual(resolveSceneRestore(null), { restore: false });
  assert.deepEqual(resolveSceneRestore(base, { totalFloors: 2 }), {
    restore: true, floor: 1, stand: { x: 500, y: 300, facing: 'up' }, zoom: 1.4, follow: false, center: { x: 610, y: 333 }, deck: null,
  });
  // The floor no longer exists (projects were archived meanwhile): nothing is restored, the office boots as usual
  assert.deepEqual(resolveSceneRestore(base, { totalFloors: 1 }), { restore: false });
  // Seated at his desk: the boot seat, with zoom / follow / floor restored and the deck he had open
  const seated = resolveSceneRestore({ ...base, floor: 0, seated: true, follow: true, deck: true, deckAuto: true }, { totalFloors: 1 });
  assert.equal(seated.restore, true);
  assert.equal(seated.stand, null);
  assert.equal(seated.center, null, 'a following camera needs no stored centre');
  assert.deepEqual(seated.deck, { auto: true });
  // Caught half-way into a chair, or at some other station: default seat, never a guessed pose
  assert.equal(resolveSceneRestore({ ...base, floor: 0, settled: false }, { totalFloors: 1 }).stand, null);
  // A deck flag without a seated Boss is ignored
  assert.equal(resolveSceneRestore({ ...base, floor: 0, deck: true }, { totalFloors: 1 }).deck, null);
});

test('U5-2 sim: a remembered point is taken only where the Boss can really stand; otherwise he stays seated', () => {
  const blueprint = BUILTIN_BLUEPRINTS['software-factory'];
  const sim = createOfficeSim({ blueprint, projects: ['alpha', 'beta'] });
  const boss = sim.state.boss;
  const fplan = sim.state.floorplan;
  // Boot: seated behind the Boss desk
  assert.equal(boss.interactPhase, 'PERFORMING');
  assert.equal(boss.interactStationId, 'boss_desk');
  assert.equal(boss.inChair, true);
  const seat = { x: boss.x, y: boss.y };

  // Outside the world, not a number, inside a wall or a desk: refused, and nothing about the Boss changes
  const blocked = [];
  for (let y = 8; y < fplan.worldH && blocked.length < 3; y += 16) {
    for (let x = 8; x < fplan.worldW && blocked.length < 3; x += 16) {
      if (!canStandAtWorldPos(fplan, x, y, 1)) blocked.push({ x, y }); // solid even for a 1 px body
    }
  }
  assert.equal(blocked.length, 3, 'the floor has places nobody can stand on');
  for (const pt of [{ x: -50, y: 100 }, { x: fplan.worldW + 40, y: 100 }, { x: 100, y: fplan.worldH + 1 }, { x: NaN, y: 5 }, { x: 'a', y: 5 }, ...blocked]) {
    assert.equal(sim.placeBossStanding(pt.x, pt.y), false, JSON.stringify(pt));
    assert.equal(boss.x, seat.x);
    assert.equal(boss.y, seat.y);
    assert.equal(boss.interactPhase, 'PERFORMING');
    assert.equal(boss.inChair, true);
  }

  // A point he walked to earlier: accepted, standing, free to move, and exactly there
  const path = sim.commandBossToRoom(fplan.rooms.find((r) => r.kind === 'project').id);
  assert.ok(Array.isArray(path) && path.length > 0);
  const goal = path[path.length - 1];
  const fresh = createOfficeSim({ blueprint, projects: ['alpha', 'beta'] });
  assert.equal(fresh.placeBossStanding(goal.x, goal.y, 'left'), true);
  assert.equal(fresh.state.boss.x, goal.x);
  assert.equal(fresh.state.boss.y, goal.y);
  assert.equal(fresh.state.boss.facing, 'left');
  assert.equal(fresh.state.boss.interactPhase, 'NONE');
  assert.equal(fresh.state.boss.interactStationId, null);
  assert.equal(fresh.state.boss.inChair, false);
  assert.equal(fresh.state.boss.path.length, 0);
  // He is not stuck: a step of the sim leaves him standable, and he can walk on from there
  for (let i = 0; i < 30; i += 1) fresh.step(16);
  assert.equal(canStandAtWorldPos(fresh.state.floorplan, fresh.state.boss.x, fresh.state.boss.y, 7), true);
  assert.ok(fresh.commandBossToStation('boss_desk') !== false);

  assert.match(SIM_SRC, /if \(!canStandAtWorldPos\(state\.floorplan, x, y, BOSS_RADIUS\)\) return false;/);
});

test('U5-2 view: the scene is saved on leaving, applied before the camera exists, and used once', () => {
  const dispose = sliceBetween(VIEW_SRC, '  function dispose() {', '  return {\n    container,');
  assert.match(dispose, /saveSceneSnapshot\(sceneStorage\(\), buildSceneSnapshot\(\{\s*boss: sim\.state\.boss,\s*camera,\s*floorIndex: sim\.state\.floorIndex \|\| 0,/);
  assert.ok(dispose.indexOf('saveSceneSnapshot(') < dispose.indexOf('disposed = true;'), 'saved while the sim is still alive');
  assert.match(VIEW_SRC, /function sceneStorage\(\) \{\s*try \{\s*return win\.sessionStorage \|\| null;\s*\} catch \{\s*return null;/);
  const boot = sliceBetween(VIEW_SRC, '  const scenePlan = resolveSceneRestore(', '  const renderer = createOfficeRenderer();');
  // Read, then cleared straight away: a reload boots the office as usual
  assert.ok(boot.includes('saveSceneSnapshot(sceneStorage(), null);'));
  assert.ok(boot.indexOf('sim.setFloor(scenePlan.floor)') < boot.indexOf('sim.placeBossStanding('), 'the floor first, then the point on that floor');
  // The camera is created from the restored values, and the boot bookkeeping reads the restored Boss
  const cam = sliceBetween(VIEW_SRC, '  const camera = createCameraState({', '  const audio = createOfficeAudio({');
  assert.ok(cam.includes('zoom: scenePlan.restore ? scenePlan.zoom : initialCamZoom,'));
  assert.ok(cam.includes('followBoss: scenePlan.restore ? scenePlan.follow : prefs.camera.follow_boss !== false,'));
  assert.ok(VIEW_SRC.indexOf('const scenePlan = resolveSceneRestore(') < VIEW_SRC.indexOf('let prevBossSeated = Boolean(sim.state.boss.inChair);'));
  assert.ok(VIEW_SRC.includes('let bossHasMoved = sceneBossStanding;'));
  // app.js leaves the office through destroyOffice, which is what saves
  assert.ok(APP_JS.includes("if(v!=='office'){viewModules.office?.destroyOffice($('officeView'));registerPaletteCommands('office',null)}"));
});

// ---------------------------------------------------------------- U5-4 palette verbs

test('U5-4 verbs: 前往 per project, 派工給 per Bot, 切日夜 always, 切樓層 only with more than one floor', () => {
  const verbs = buildOfficeCommandVerbs({
    projects: [{ id: 'clay', label: 'Clay 專案' }, { id: 'web' }, { id: 'clay', label: 'dup' }, { id: '' }, null],
    bots: [{ id: 'a1', name: '小艾' }, { id: 'a2', name: '審查官' }, { id: 'a3', name: '小艾' }, { id: 'a4', name: '' }],
    totalFloors: 1,
    floorIndex: 0,
    lightingMode: 'night',
  });
  assert.deepEqual(verbs, [
    { kind: 'goto', id: 'clay', label: '前往 Clay 專案' },
    { kind: 'goto', id: 'web', label: '前往 web' },
    { kind: 'talk', id: 'a1', label: '派工給 小艾' },
    { kind: 'talk', id: 'a2', label: '派工給 審查官' },
    { kind: 'lighting', next: 'day', label: '切日夜（夜間 → 日間）' },
  ]);
  // Night -> day -> follow the site theme -> night
  assert.deepEqual(OFFICE_LIGHTING_MODES.map((m) => nextLightingMode(m)), ['day', 'system', 'night']);
  assert.equal(nextLightingMode('nonsense'), nextLightingMode('system'));
  assert.deepEqual(Object.keys(LIGHTING_MODE_ZH), ['night', 'day', 'system']);
  assert.equal(buildOfficeCommandVerbs({ lightingMode: 'system' }).at(-1).label, '切日夜（跟隨主題 → 夜間）');
  // Two floors: the floor verb appears and wraps around
  const two = buildOfficeCommandVerbs({ totalFloors: 2, floorIndex: 1 });
  assert.deepEqual(two.at(-1), { kind: 'floor', next: 0, label: '切樓層（F2 → F1）' });
  assert.deepEqual(buildOfficeCommandVerbs({ totalFloors: 3, floorIndex: 0 }).at(-1), { kind: 'floor', next: 1, label: '切樓層（F1 → F2）' });
  assert.equal(buildOfficeCommandVerbs({ totalFloors: 1 }).some((v) => v.kind === 'floor'), false);
  assert.equal(buildOfficeCommandVerbs().length, 1, 'an empty office still offers the lighting switch');
});

test('U5-2 / U5-4 two floors: a real 18-project office reports both floors, offers 切樓層, and restores a point on the second floor', () => {
  const projects = Array.from({ length: 18 }, (_, i) => `p${String(i + 1).padStart(2, '0')}`);
  const make = () => createOfficeSim({ blueprint: BUILTIN_BLUEPRINTS['software-factory'], projects });
  const sim = make();
  // These are the fields the controller reads for the restore plan and for the verbs
  assert.equal(sim.state.totalFloors, 2);
  assert.equal(sim.state.floorIndex, 0);
  assert.equal(Object.keys(sim.state.floorplan.projectFloorMap).length, 18);
  const verbsOf = (s) => buildOfficeCommandVerbs({
    projects: Object.keys(s.state.floorplan.projectFloorMap).map((id) => ({ id })),
    totalFloors: s.state.totalFloors, floorIndex: s.state.floorIndex, lightingMode: 'night',
  });
  const verbs = verbsOf(sim);
  assert.equal(verbs.filter((v) => v.kind === 'goto').length, 18, 'every project, on either floor');
  assert.deepEqual(verbs.at(-1), { kind: 'floor', next: 1, label: '切樓層（F1 → F2）' });
  // Upstairs: the verb points back down, and a pod up there gives a point the Boss can be put back on
  sim.setFloor(1);
  assert.equal(sim.state.floorIndex, 1);
  assert.deepEqual(verbsOf(sim).at(-1), { kind: 'floor', next: 0, label: '切樓層（F2 → F1）' });
  const upstairs = Object.entries(sim.state.floorplan.projectFloorMap).find(([, floor]) => floor === 1);
  assert.ok(upstairs, 'some project lives on the second floor');
  const path = sim.commandBossToRoom(sim.state.floorplan.rooms.find((r) => r.kind === 'project').id);
  assert.ok(path.length > 0);
  const spot = path[path.length - 1];
  const snapshot = normalizeSceneSnapshot(buildSceneSnapshot({
    boss: { x: spot.x, y: spot.y, facing: 'up', interactPhase: 'NONE', interactStationId: null },
    camera: camOf({ targetZoom: 1.1 }), floorIndex: 1,
  }));
  // A fresh office (the next visit) follows the plan the way the controller does: floor first, then the point
  const next = make();
  const plan = resolveSceneRestore(snapshot, { totalFloors: next.state.totalFloors });
  assert.equal(plan.restore, true);
  assert.equal(plan.floor, 1);
  next.setFloor(plan.floor);
  assert.equal(next.state.floorIndex, 1);
  assert.equal(next.placeBossStanding(plan.stand.x, plan.stand.y, plan.stand.facing), true);
  assert.equal(next.state.boss.x, spot.x);
  assert.equal(next.state.boss.y, spot.y);
  assert.equal(next.state.boss.inChair, false);
  // The same memory in an office that shrank to one floor is dropped
  const small = createOfficeSim({ blueprint: BUILTIN_BLUEPRINTS['software-factory'], projects: projects.slice(0, 4) });
  assert.equal(small.state.totalFloors, 1);
  assert.deepEqual(resolveSceneRestore(snapshot, { totalFloors: small.state.totalFloors }), { restore: false });
  // The controller reads exactly these two fields
  assert.ok(VIEW_SRC.includes('resolveSceneRestore(loadSceneSnapshot(sceneStorage()), { totalFloors: sim.state.totalFloors || 1 });'));
  assert.match(VIEW_SRC, /totalFloors: sim\.state\.totalFloors \|\| 1,\s*floorIndex: sim\.state\.floorIndex \|\| 0,\s*lightingMode,/);
});

test('U5-4 wiring: the office registers its verbs when it mounts and takes them back when it leaves', () => {
  // Controller: registered at start and on every host sync, removed in dispose before the flag flips
  const boot = sliceBetween(VIEW_SRC, '  // Initial sync & kick off loop', '  // ---------------- Live Host Sync');
  assert.ok(boot.includes('registerPaletteVerbs(true);'));
  const dispose = sliceBetween(VIEW_SRC, '  function dispose() {', '  return {\n    container,');
  assert.ok(dispose.indexOf('registerPaletteVerbs(false);') > 0 && dispose.indexOf('registerPaletteVerbs(false);') < dispose.indexOf('disposed = true;'));
  const reg = sliceBetween(VIEW_SRC, '  function registerPaletteVerbs(on) {', '  function roomDisplayLabel(room) {');
  assert.ok(reg.includes('handlers.onRegisterCommands(on ? officeCommandVerbs : null);'));
  const run = sliceBetween(VIEW_SRC, '  function runOfficeVerb(verb) {', '  function registerPaletteVerbs(on) {');
  assert.match(run, /if \(verb\.kind === 'goto'\) \{\s*if \(focusProjectRoom\(verb\.id\)\) \{/);
  assert.match(run, /if \(verb\.kind === 'talk'\) \{[\s\S]*?openBotDialogue\(bot\);/);
  assert.match(run, /if \(verb\.kind === 'lighting'\) \{\s*setLightingMode\(verb\.next\);/);
  assert.match(run, /if \(verb\.kind === 'floor'\) \{\s*switchOfficeFloor\(verb\.next, \{ fromElevator: false \}\);/);
  assert.ok(VIEW_SRC.includes('if (disposed) return [];'), 'a disposed office offers nothing');

  // app.js: the registry itself, exercised as it is written
  const from = APP_JS.indexOf('const paletteSources=new Map();');
  const to = APP_JS.indexOf('function palette(){', from);
  assert.ok(from > 0 && to > from);
  const { registerPaletteCommands, paletteEntries } = new Function('commands', `${APP_JS.slice(from, to)}
    return { registerPaletteCommands, paletteEntries };`)([['切換總覽', () => 'static']]);
  assert.deepEqual(paletteEntries().map((e) => e[0]), ['切換總覽']);
  let floors = 1;
  const ran = [];
  registerPaletteCommands('office', () => [
    { label: '前往 clay', group: '辦公室', run: () => ran.push('clay') },
    ...(floors > 1 ? [{ label: '切樓層（F1 → F2）', run: () => ran.push('floor') }] : []),
    { label: '', run: () => {} }, { label: 'no run' }, null,
  ]);
  // Office verbs come first and are asked for each time the palette is built, so they follow the office as it is
  assert.deepEqual(paletteEntries().map((e) => e[0]), ['前往 clay', '切換總覽']);
  assert.equal(paletteEntries()[0][2], '辦公室');
  floors = 2;
  assert.deepEqual(paletteEntries().map((e) => e[0]), ['前往 clay', '切樓層（F1 → F2）', '切換總覽']);
  paletteEntries()[0][1]();
  assert.deepEqual(ran, ['clay']);
  // A provider that throws costs only its own entries
  registerPaletteCommands('broken', () => { throw new Error('boom'); });
  assert.deepEqual(paletteEntries().map((e) => e[0]), ['前往 clay', '切樓層（F1 → F2）', '切換總覽']);
  // Unmount: gone, nothing left behind
  registerPaletteCommands('office', null);
  registerPaletteCommands('broken', null);
  assert.deepEqual(paletteEntries().map((e) => e[0]), ['切換總覽']);
  assert.ok(APP_JS.includes("onRegisterCommands:provider=>registerPaletteCommands('office',provider),"));
});

// ---------------------------------------------------------------- U5-3 one key table (app.js side)

test('U5-3 app.js: `/` and N work in every view; list keys still never act on tasks hidden behind a game view', () => {
  const start = APP_JS.indexOf("document.addEventListener('keydown',run(async e=>{");
  const handler = APP_JS.slice(start, APP_JS.indexOf("window.addEventListener('beforeunload'", start));
  assert.ok(start > 0);
  // Typing in a field, a modifier combination or an open dialog: none of the single-key shortcuts fire
  assert.ok(handler.includes("if(e.ctrlKey||e.metaKey||e.altKey||document.querySelector('dialog[open]')||e.target.closest('input,textarea,select,[contenteditable=true]'))return;"));
  const offList = handler.indexOf("const offList=parallelOn||view==='dashboard'||view==='trends'||view==='studio'||view==='office'||view==='rpg';");
  const slash = handler.indexOf("if(e.key==='/'){e.preventDefault();if(offList)palette();else $('search').focus();return}");
  const draft = handler.indexOf("if(e.key==='n'){await newDraft();return}");
  const help = handler.indexOf("if(e.key==='?'){palette();return}");
  const gate = handler.indexOf('if(offList)return;');
  const taskKeys = handler.indexOf('keyTaskId(e.target)');
  // `/`, N and ? are answered before the gate that stops list / board keys in the other views
  assert.ok(offList > 0 && offList < slash && slash < draft && draft < help && help < gate && gate < taskKeys);
  // Space still writes only on the focused task of the list / board
  assert.ok(handler.includes("else if(e.key===' '){e.preventDefault();await pause(ft)}"));
  assert.equal((handler.match(/pause\(/g) || []).length, 1);
});

test('U5-3 office: E inspects, F fits, Space only follows; modifiers are ignored and a blur or hidden tab drops held keys', () => {
  const keys = sliceBetween(VIEW_SRC, '  function onKeyDown(ev) {', '  function onKeyUp(ev) {');
  assert.match(keys, /if \(state\.disposed \|\| container\.hidden\) return;\s*if \(ev\.ctrlKey \|\| ev\.metaKey \|\| ev\.altKey\) return;/);
  assert.match(keys, /if \(k === 'e' \|\| \(k === 'enter' && [^{]*\) \{\s*ev\.preventDefault\(\);\s*audio\.unlockSoon\(\);\s*performEAction\(\);/);
  assert.match(keys, /if \(k === 'f'\) \{\s*ev\.preventDefault\(\);\s*audio\.unlockSoon\(\);\s*fitWorldCamera\(camera, 0\.96\);/);
  const space = sliceBetween(keys, "    if (k === ' ') {", "    if (k === 'b') {");
  assert.ok(space.includes('camera.followBoss = true;'));
  assert.ok(!/handlers\.|fetch\(|persistPrefs|onSavePrefs|onDispatch|onTaskState/.test(space), 'Space never writes');
  assert.ok(VIEW_SRC.includes("win.addEventListener('blur', clearHeldBossKeys);"));
  assert.match(VIEW_SRC, /function onVisibilityChange\(\) \{\s*if \(doc\.hidden\) \{\s*clearHeldBossKeys\(\);/);
  assert.match(VIEW_SRC, /function clearHeldBossKeys\(\) \{\s*if \(heldKeys\.size === 0\) return;\s*heldKeys\.clear\(\);\s*sim\.setBossKeys\(\{ up: false, down: false, left: false, right: false \}\);/);
  // The strip under the stage tells the same table
  assert.ok(VIEW_SRC.includes('E 詳情/互動 · F 全景 · Space 跟隨'));
  assert.ok(VIEW_SRC.includes('/ 搜尋 · N 新草稿'));
});

// ---------------------------------------------------------------- U5-5 shared status colours, U5-6 dark shell

test('U5-5 colours: four status colours defined once in app.css and used by the office and the guild', () => {
  const root = sliceBetween(APP_CSS, ':root,\n:root[data-theme="bauhaus-light"] {', '\n}\n');
  const names = ['blocked', 'active', 'queued', 'done'];
  for (const n of names) {
    assert.match(root, new RegExp(`--state-${n}-day: #[0-9a-f]{6};`), n);
    assert.match(root, new RegExp(`--state-${n}-night: #[0-9a-f]{6};`), n);
    assert.ok(root.includes(`--state-${n}: var(--state-${n}-day);`), n);
  }
  // Same hue, a brighter tier at night: the night value is the lighter of the two, in the same hue family
  const hex = (name) => root.match(new RegExp(`--state-${name}: (#[0-9a-f]{6});`))[1];
  const hsl = (h) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    let hue = 0;
    if (d) hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return { hue: (hue * 60 + 360) % 360, light: (max + min) / 2 };
  };
  for (const n of names) {
    const day = hsl(hex(`${n}-day`));
    const night = hsl(hex(`${n}-night`));
    const gap = Math.min(Math.abs(day.hue - night.hue), 360 - Math.abs(day.hue - night.hue));
    assert.ok(gap <= 25, `${n}: day and night stay in one hue family (${gap.toFixed(1)} deg apart)`);
    assert.ok(night.light > day.light + 0.15, `${n}: the night tier is the brighter one`);
  }
  // The dark palette (dark theme, lens deck, dark dialogs) switches the four to the night tier
  const dark = sliceBetween(APP_CSS, ':root[data-theme="bauhaus-dark"],\nbody.is-office-view > header,', '\n}\n');
  for (const n of names) assert.ok(dark.includes(`--state-${n}: var(--state-${n}-night);`), n);
  // The list uses them for the status word of a task
  assert.match(APP_CSS, /\.state\.blocked \{ color: var\(--state-blocked\); \}/);
  assert.match(APP_CSS, /\.state\.closed \{ color: var\(--state-done\); \}/);

  // office.css: night palette takes the night tier, day lighting the day tier, and its own four names point at them
  const night = sliceBetween(OFFICE_CSS, '.of-root,\n.of-command-strip {', '\n}\n');
  const day = sliceBetween(OFFICE_CSS, '.of-root[data-of-theme="day"],\n.of-root[data-office-theme="light"] {', '\n}\n');
  for (const n of names) {
    assert.ok(night.includes(`--state-${n}: var(--state-${n}-night);`), `office night ${n}`);
    assert.ok(day.includes(`--state-${n}: var(--state-${n}-day);`), `office day ${n}`);
  }
  for (const block of [night, day]) {
    assert.ok(block.includes('--of-danger: var(--state-blocked);'));
    assert.ok(block.includes('--of-accent: var(--state-active);'));
    assert.ok(block.includes('--of-warn: var(--state-queued);'));
    assert.ok(block.includes('--of-ok: var(--state-done);'));
    assert.ok(!/--of-(?:danger|accent|warn|ok): #/.test(block), 'no private hex left for a status colour');
  }
  // rpg.css: the guild is always a dark stage
  const guild = sliceBetween(RPG_CSS, '.rpg-root {', '\n\n  position: relative;');
  for (const n of names) assert.ok(guild.includes(`--state-${n}: var(--state-${n}-night);`), `guild ${n}`);
  assert.ok(guild.includes('--rpg-danger: var(--state-blocked);'));
  assert.ok(guild.includes('--rpg-ok: var(--state-done);'));
  assert.ok(guild.includes('--rpg-active: var(--state-active);'));
  assert.ok(guild.includes('--rpg-queued: var(--state-queued);'));
});

test('U5-6 dark shell: a dialog opened over a dark game stage takes the dark palette through one attribute', () => {
  // CSS: the dark token block also answers to dialog[data-shell="dark"]; no markup or layout rule is involved
  assert.match(APP_CSS, /:root\[data-theme="bauhaus-dark"\],\s*body\.is-office-view > header,\s*body\.is-rpg-view > header,\s*dialog\[data-shell="dark"\] \{\s*color-scheme: dark;/);
  assert.equal((APP_CSS.match(/data-shell/g) || []).length, 2, 'one selector and its comment: nothing else is restyled');
  // #drawer keeps reading the same variables it always did
  assert.match(APP_CSS, /#drawer \{\s*background: var\(--bg-surface\);/);
  assert.ok(INDEX_HTML.includes('<dialog id="drawer"><div class="bar"><span id="key"></span>'), 'the panel markup is untouched');

  // app.js: which stages count as dark, decided where the dialog opens
  const from = APP_JS.indexOf('function gameShell(){');
  const to = APP_JS.indexOf('async function syncTaskDrawer(s){', from);
  const make = (view, officeTheme) => new Function('view', 'document', `${APP_JS.slice(from, to)}
    return { gameShell, applyDialogShell };`)(view, { querySelector: () => (officeTheme ? { dataset: { ofTheme: officeTheme } } : null) });
  assert.equal(make('rpg').gameShell(), 'dark');
  assert.equal(make('office', 'night').gameShell(), 'dark');
  assert.equal(make('office', 'day').gameShell(), '', 'a day-lit office keeps the paper panel');
  for (const v of ['list', 'board', 'dashboard', 'studio', 'drafts']) assert.equal(make(v).gameShell(), '', v);
  // An attribute, not a class: open() resets className three times and must not wipe the shell
  const dlg = { dataset: {} };
  make('rpg').applyDialogShell(dlg);
  assert.equal(dlg.dataset.shell, 'dark');
  make('list').applyDialogShell(dlg);
  assert.equal('shell' in dlg.dataset, false);
  assert.ok(APP_JS.includes("$('drawer').className='';applyDialogShell($('drawer'));"));
  assert.ok(APP_JS.includes("$('find').value='';applyDialogShell($('palette'));commandsView();$('palette').showModal()"));
  assert.ok(APP_JS.includes("applyDialogShell($('new'));$('new').showModal();"));
});

// ---------------------------------------------------------------- P2-10 request ids bound to drafts

test('P2-10: a retry of the same draft reuses its request id; a changed draft or a fresh draft gets a new one', () => {
  let n = 0;
  const makeId = () => `id-${(n += 1)}`;
  const first = resolveDraftRequestId(null, 'sig-a', makeId);
  assert.deepEqual(first, { requestId: 'id-1', signature: 'sig-a' });
  // Network error, timeout, 5xx: the same content goes out again under the same id, however many times
  assert.equal(resolveDraftRequestId(first, 'sig-a', makeId), first);
  assert.equal(resolveDraftRequestId(resolveDraftRequestId(first, 'sig-a', makeId), 'sig-a', makeId).requestId, 'id-1');
  assert.equal(n, 1, 'no id was made for the retries');
  // The content changed: a new id
  const changed = resolveDraftRequestId(first, 'sig-b', makeId);
  assert.deepEqual(changed, { requestId: 'id-2', signature: 'sig-b' });
  // After a success the caller drops the slot, so the next send starts over even with the same words
  assert.equal(resolveDraftRequestId(null, 'sig-a', makeId).requestId, 'id-3');
  // No id available (bot-talk without crypto.randomUUID): none is invented, and it is asked for again next time
  const blank = resolveDraftRequestId(null, 'sig-a', () => '');
  assert.deepEqual(blank, { requestId: '', signature: 'sig-a' });
  assert.equal(resolveDraftRequestId(blank, 'sig-a', makeId).requestId, 'id-4');

  // What counts as "the same briefing": everything it sends except the id
  const talk = { message: '補上重試', project: 'clay', target_role: 'dev', agent_id: 'a1', agent_name: '小艾', priority: 1 };
  assert.equal(botTalkSignature(talk), botTalkSignature({ ...talk, request_id: 'whatever' }));
  for (const [k, v] of [['message', '補上重試！'], ['project', 'web'], ['target_role', 'spec'], ['agent_id', 'a2'], ['priority', 0]]) {
    assert.notEqual(botTalkSignature({ ...talk, [k]: v }), botTalkSignature(talk), k);
  }
  // The bot-talk endpoint only takes a UUID
  assert.match(makeBotTalkRequestId(), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(makeBotTalkRequestId({}), '');
  assert.equal(makeBotTalkRequestId(null), '');

  // Same for an answer to a blocked ask
  const ask = { ask_id: 'runner_item:413', kind: 'runner_item', bot_name: 'alpha-bot', item_number: 413, options: [{ label: '直接上線' }, { label: '先灰度' }] };
  const body = (draft, id) => buildAskAnswerPayload(ask, draft, id).payload;
  const sig = askAnswerSignature(body({ text: '先灰度', picks: {} }, ''));
  assert.equal(askAnswerSignature(body({ text: '先灰度', picks: {} }, 'another-id-12345')), sig, 'the id is not part of the signature');
  assert.notEqual(askAnswerSignature(body({ text: '直接上', picks: {} }, '')), sig);
  assert.notEqual(askAnswerSignature(body({ text: '先灰度', picks: { 0: 1 } }, '')), sig);
  const slot = resolveDraftRequestId(null, sig, makeAskRequestId);
  assert.match(slot.requestId, /^[A-Za-z0-9_-]{8,64}$/);
  assert.equal(resolveDraftRequestId(slot, sig, makeAskRequestId).requestId, slot.requestId);
});

test('P2-10 wiring: both senders keep the id on the draft until an HTTP 200, and never mint one per click', () => {
  const talk = sliceBetween(VIEW_SRC, '    const submitTalk = async () => {', "    msgInp.addEventListener('input', () => {");
  assert.match(talk, /const slot = resolveDraftRequestId\(botTalkRequestSlots\.get\(draftKey\), botTalkSignature\(briefing\), makeBotTalkRequestId\);\s*botTalkRequestSlots\.set\(draftKey, slot\);/);
  assert.match(talk, /\.\.\.\(slot\.requestId \? \{ request_id: slot\.requestId \} : \{\}\),/);
  // Dropped only after the request came back; a throw skips this line, so the catch branch keeps the slot
  assert.ok(talk.indexOf('await submitBotTalkRequest({') < talk.indexOf('botTalkRequestSlots.delete(draftKey);'));
  assert.ok(talk.indexOf('botTalkRequestSlots.delete(draftKey);') < talk.indexOf('} catch (err) {'));
  const failed = talk.slice(talk.indexOf('} catch (err) {'));
  assert.ok(!failed.includes('botTalkRequestSlots'), 'a failed send leaves the id where it is');
  assert.ok(!talk.includes('crypto.randomUUID()'), 'no id is made inline any more');
  // The slot lives apart from the text draft, which is rewritten on every keystroke
  assert.ok(VIEW_SRC.includes('const botTalkRequestSlots = new Map();'));
  const saveDraft = sliceBetween(VIEW_SRC, '    const saveDraft = () => {', "    const prioRow = el(doc, 'div', 'of-bot-dlg-prios');");
  assert.ok(!saveDraft.includes('botTalkRequestSlots'));

  const ask = sliceBetween(VIEW_SRC, '    const submit = async () => {', "    input.addEventListener('input', () => {");
  assert.match(ask, /draft\.request = resolveDraftRequestId\(draft\.request, askAnswerSignature\(probe\.payload\), makeAskRequestId\);/);
  assert.ok(!ask.slice(ask.indexOf('} catch (err) {')).includes('draft.request'), 'a failed answer keeps its id');
  // Success removes the whole draft, id included
  assert.match(VIEW_SRC, /function handleAskAnswered\(ask, result\) \{\s*askDrafts\.delete\(ask\.ask_id\);/);
  // The host only fills in an id when the office sent none
  assert.ok(APP_JS.includes("return api('/api/office/bot-talk',{request_id:crypto.randomUUID(),...payload});"));
});

// ---------------------------------------------------------------- PR-4a advisory: fetch timeout in live.js

class TimerWindow {
  constructor() { this.timers = []; }
  setTimeout(fn, ms) { this.timers.push({ fn, ms, live: true }); return this.timers.length; }
  clearTimeout(id) { if (this.timers[id - 1]) this.timers[id - 1].live = false; }
}

class FakeSource {
  static last = null;
  constructor(url) { this.url = url; this.handlers = {}; this.closed = false; FakeSource.last = this; }
  addEventListener(name, fn) { this.handlers[name] = fn; }
  emit(name, data) { this.handlers[name]({ data: JSON.stringify(data) }); }
  close() { this.closed = true; }
}

const tick = () => new Promise((r) => setImmediate(r));

test('live.js withTimeout: answers in time pass through, a silent request is aborted and rejected, timers never leak', async () => {
  assert.equal(PROBE_TIMEOUT_MS, 4000);
  const clock = new TimerWindow();
  const opts = { setTimeoutImpl: (fn, ms) => clock.setTimeout(fn, ms), clearTimeoutImpl: (id) => clock.clearTimeout(id) };
  // In time: the value comes back and the watchdog is cleared
  assert.equal(await withTimeout(async (signal) => { assert.equal(signal.aborted, false); return 'ok'; }, opts), 'ok');
  assert.deepEqual(clock.timers.map((t) => [t.ms, t.live]), [[4000, false]]);
  // A request that throws: the error is the request's own, and the watchdog is cleared too
  await assert.rejects(withTimeout(async () => { throw new Error('refused'); }, opts), /refused/);
  assert.equal(clock.timers.at(-1).live, false);
  // Never answers: at 4 s the signal aborts and the call rejects
  let seenSignal = null;
  const hung = withTimeout((signal) => { seenSignal = signal; return new Promise(() => {}); }, opts);
  await tick();
  assert.equal(seenSignal.aborted, false);
  clock.timers.at(-1).fn();
  await assert.rejects(hung, /timeout/);
  assert.equal(seenSignal.aborted, true);
  // Without AbortController the call still gives up
  const plain = withTimeout(() => new Promise(() => {}), { ...opts, AbortControllerCtor: undefined, ms: 1500 });
  assert.equal(clock.timers.at(-1).ms, 1500);
  clock.timers.at(-1).fn();
  await assert.rejects(plain, /timeout/);
});

test('live.js: a status probe that never answers no longer hangs the client; polling keeps its 15 s beat', async () => {
  const win = new TimerWindow();
  const probes = new TimerWindow();
  const doc = { hidden: false, addEventListener() {}, removeEventListener() {} };
  const states = [];
  const calls = [];
  let mode = 'hang';
  const fetchImpl = (url, opts) => {
    calls.push({ url, method: opts.method || 'GET', signal: opts.signal });
    if (mode === 'hang') return new Promise(() => {});
    if (opts.method === 'HEAD') return Promise.resolve({ status: 503, ok: false });
    return Promise.resolve({ ok: true, json: async () => ({ rev: 'r1' }) });
  };
  const client = createLiveClient({
    EventSourceCtor: FakeSource, doc, win, pollUrl: '/api/events/poll', fetchImpl, rng: () => 0.5,
    onStatus: (s) => states.push(s.state), now: () => 1_000_000,
    probeTimers: { setTimeoutImpl: (fn, ms) => probes.setTimeout(fn, ms), clearTimeoutImpl: (id) => probes.clearTimeout(id) },
  });
  client.start();
  FakeSource.last.emit('hello', { rev: 'r1', ts: 1 });

  // 1. The stream drops and the HEAD probe gets no answer: before the fix the client sat in this await for good
  FakeSource.last.onerror();
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'HEAD');
  assert.ok(calls[0].signal, 'the probe carries an abort signal');
  assert.equal(client.getState().state, 'live', 'still waiting on the probe');
  assert.deepEqual(probes.timers.map((t) => t.ms), [PROBE_TIMEOUT_MS]);
  probes.timers[0].fn(); // 4 s pass
  await tick();
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(client.getState().state, 'reconnecting', 'no answer counts as offline: a reconnect is scheduled');
  assert.ok(win.timers.some((t) => t.live && t.ms >= 1600 && t.ms <= 2400), 'the first backoff step is on the clock');

  // 2. A full server (503) switches to polling, as before
  mode = 'full';
  FakeSource.last.onerror();
  await tick();
  assert.equal(client.getState().state, 'polling');
  const poll = win.timers.at(-1);
  assert.equal(poll.ms, POLL_MS);

  // 3. A poll whose request never answers: after 4 s it gives up and the next poll is scheduled anyway
  mode = 'hang';
  const before = win.timers.length;
  const running = poll.fn();
  await tick();
  assert.equal(calls.at(-1).url, '/api/events/poll?since=r1');
  assert.ok(calls.at(-1).signal);
  probes.timers.at(-1).fn();
  await running;
  assert.equal(calls.at(-1).signal.aborted, true);
  assert.equal(client.getState().state, 'polling');
  assert.equal(win.timers.length, before + 1);
  assert.equal(win.timers.at(-1).ms, POLL_MS, 'the polling loop is still alive');
  client.stop();

  // Every fetch in live.js goes through the bounded helper
  assert.equal((LIVE_JS.match(/fetchImpl\(/g) || []).length, 3);
  assert.equal((LIVE_JS.match(/bounded\((?:async )?signal =>/g) || []).length, 3);
});

// ---------------------------------------------------------------- PR-4b A3: senseBeat and the drawn fingerprint

test('app.js senseBeat: a heartbeat redraw drops the drawn fingerprint, so a later live refresh cannot be skipped', async () => {
  const from = APP_JS.indexOf('const VOLATILE_KEY=');
  const to = APP_JS.indexOf('async function refresh(', from);
  assert.ok(from > 0 && to > from);
  // senseBeat stores what it fetched through the page's one sense setter (declared beside senseData): run the real one
  const senseSetter = (/let senseArrivedAt=0;\nfunction setSense\(data\)\{[^\n]*\}/.exec(APP_JS) || [''])[0];
  assert.ok(senseSetter, 'app.js declares setSense next to senseArrivedAt');
  let clock = 9_000_000;
  let next = null;
  const drawn = [];
  const env = new Function('Date', 'api', 'renderSenseBar', 'task', 'typing', 'drawStudio', 'drawOffice', 'drawRpg', 'draw', 'ENABLE_RPG_VIEW', `
    let senseData = null, view = 'office';
    ${senseSetter}
    ${APP_JS.slice(from, to)}
    return { senseBeat, sameAsDrawn, dataFingerprint, drawnData, setSense: v => { senseData = v; }, getSense: () => senseData };`)(
    { now: () => clock }, async () => next, () => {}, () => null, () => false,
    () => drawn.push('studio'), () => drawn.push('office'), () => drawn.push('rpg'), () => drawn.push('list'),
    ENABLE_RPG_VIEW,
  );
  const worker = (id) => ({ worktree: id, project: 'web', task_id: null, seen_at: 1_800_000_000, age_text: '1s' });
  const sense = (...ids) => ({ ok: true, last_sense_at: 1_800_000_000, active_workers_count: ids.length, active_workers: ids.map(worker) });
  const tasksData = { tasks: [{ id: 'T-1', state: 'running' }] };
  const fpOf = (s) => env.dataFingerprint(tasksData, s, null, null, null);

  // A refresh drew the office with workers w1 + w2
  const A = sense('w1', 'w2');
  env.setSense(A);
  assert.equal(env.sameAsDrawn('office|tasks', fpOf(A), true), false);
  assert.equal(env.drawnData.fprint, fpOf(A));
  // A heartbeat: w2 is gone. The office is redrawn from the new list...
  next = sense('w1');
  await env.senseBeat();
  assert.deepEqual(drawn, ['office']);
  // ...and the fingerprint of the older drawing is dropped with it
  assert.equal(env.drawnData.fprint, '');
  // w2 comes back and a live refresh fetches exactly what the last refresh saw. Compared with the stale fingerprint
  // this would look "already on screen" and be skipped, leaving the w1-only drawing up; now it is drawn.
  env.setSense(A);
  assert.equal(env.sameAsDrawn('office|tasks', fpOf(A), true), false, 'the refresh after a heartbeat redraw is never skipped');
  // From there on the usual rule holds again: the same data is not redrawn within the minute
  assert.equal(env.sameAsDrawn('office|tasks', fpOf(A), true), true);
  // A heartbeat that changes nothing leaves the fingerprint alone
  drawn.length = 0;
  next = sense('w1', 'w2');
  await env.senseBeat();
  assert.deepEqual(drawn, []);
  assert.equal(env.drawnData.fprint, fpOf(A));
});

// ---------------------------------------------------------------- hygiene

test('PR-5a hygiene: no innerHTML, no native <select>, no external URL and no pictographic symbol in what this slice added', () => {
  const added = [
    ['router.js', ROUTER_JS],
    ['live.js withTimeout', sliceBetween(LIVE_JS, 'export const PROBE_TIMEOUT_MS = 4000;', 'const MAX_BACKOFF_MS = 30000;')],
    ['office scene + verbs', sliceBetween(VIEW_SRC, '// ---------------------------------------------------------------- U5-2 scene memory', 'export function mergeHandoffHistory(')],
    ['office focus + verbs wiring', sliceBetween(VIEW_SRC, '  function focusProjectRoom(projectId) {', '  function roomDisplayLabel(room) {')],
    ['request id helpers', sliceBetween(SHARED_SRC, '// P2-10: one request id per draft.', '// Options grouped by the sub-question')],
    ['sim placeBossStanding', sliceBetween(SIM_SRC, '  function placeBossStanding(wx, wy, facing = null) {', '  function setFloor(index) {')],
    ['app.js routing', sliceBetween(APP_JS, 'async function closeDrawer(opts){', "$('drawer').oncancel=")],
    ['app.js palette', sliceBetween(APP_JS, 'const paletteSources=new Map();', "$('find').oninput=commandsView;")],
    ['app.css state colours', sliceBetween(APP_CSS, '/* Shared status colours', '/* Priority & compatibility aliases */')],
  ];
  for (const [name, src] of added) {
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src), name);
    assert.ok(!/createElement\(\s*['"]select['"]|<select|node\('select'/i.test(src), name);
    assert.ok(!/https?:\/\//.test(src), name);
    assert.ok(!/\p{So}|\p{Extended_Pictographic}/u.test(src), name);
  }
  assert.equal(/\p{So}/u.test(VIEW_SRC), false);
  assert.equal(/\p{So}/u.test(ROUTER_JS), false);
  assert.equal(/\p{So}/u.test(LIVE_JS), false);
});
