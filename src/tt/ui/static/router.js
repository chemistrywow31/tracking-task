// URL query is the single source of truth for what the page shows.
// Bare "/" always opens the overview; personal preferences live in localStorage under the v2 key
// and only fill in what the URL leaves out. The v1 key belongs to the list view and is never touched.

// Retired '?view=parallel' links redirect cleanly to 'studio' via replaceState.
// 'drafts' has no tab of its own any more (it is the first status chip of the list), but old '?view=drafts' links
// still open the drafts-only list.
export const ENABLE_RPG_VIEW = false;
export const VIEWS = ENABLE_RPG_VIEW
  ? ['dashboard', 'trends', 'studio', 'office', 'rpg', 'list', 'board', 'drafts']
  : ['dashboard', 'trends', 'studio', 'office', 'list', 'board', 'drafts'];
// Other names the factory line is asked for by: the retired parallel tab and "pipeline". Both open the studio
// and the address bar is rewritten to ?view=studio, so the URL never names one view while another is shown.
const STUDIO_ALIASES = Object.freeze(['parallel', 'pipeline']);
// The active tabs of the top bar, in three groups: overview & trends | live lenses | work lists.
export const NAV_GROUPS = Object.freeze([
  Object.freeze(['dashboard', 'trends']),
  Object.freeze(ENABLE_RPG_VIEW ? ['studio', 'office', 'rpg'] : ['studio', 'office']),
  Object.freeze(['list', 'board']),
]);
// Which tab is lit for a view (the legacy drafts view lights the list tab).
export function navViewFor(view) {
  return view === 'drafts' ? 'list' : NAV_GROUPS.some(group => group.includes(view)) ? view : 'dashboard';
}
// What a tab switch resets to: every filter goes back to its default, the window and the project in focus stay.
export function viewSwitchState(current, view, { keepProject = true } = {}) {
  const from = current || DEFAULTS;
  const nextView = clean('view', view) ?? DEFAULTS.view;
  return { ...DEFAULTS, days: from.days ?? DEFAULTS.days, project: keepProject ? (from.project ?? null) : null, view: nextView };
}
// True when two states show the same screen and differ at most in the task panel (task / tab).
export function sameScreen(a, b) {
  if (!a || !b) return false;
  return ORDER.every(name => name === 'task' || name === 'tab' || a[name] === b[name]);
}
// history.state marker of an entry this page pushed to open a task panel: closing the panel steps back over it.
export const TASK_ENTRY_KEY = 'ttTaskEntry';
export const TASK_BACK_WAIT_MS = 800;
export const PRESETS = ['owner', 'blocked', 'overdue', 'idle', 'ready_unblocked', 'closed_window'];
export const WINDOWS = [7, 14, 30];
export const PREF_KEY = 'gg.tracking.ui.v2';
const BOARD_BY = ['state', 'project'];
const LAYOUTS = ['groups', 'flat'];
const TABS = ['details', 'draft', 'models'];
const STATES = ['draft', 'waiting', 'ready', 'claiming', 'running', 'saved', 'review', 'decision', 'blocked', 'closed'];
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const TASK = /^[^\s/?#]{1,128}$/;

export const DEFAULTS = Object.freeze({
  view: 'dashboard', layout: null, group: null, project: null, state: null, priority: null, preset: null, closed: null,
  days: 7, board_by: null, q: '', task: null, tab: null,
});
const ORDER = ['view', 'layout', 'group', 'project', 'state', 'priority', 'preset', 'closed', 'days', 'board_by', 'q', 'task', 'tab'];

function clean(name, value) {
  if (value == null) return null;
  switch (name) {
    case 'view': return value === 'groups' ? 'list' : STUDIO_ALIASES.includes(value) ? 'studio' : VIEWS.includes(value) ? value : null;
    case 'layout': return LAYOUTS.includes(value) ? (value === 'groups' ? null : value) : null;
    case 'group': return ID.test(value) ? value : null;
    case 'project': return ID.test(value) ? value : null;
    case 'state': return STATES.includes(value) ? value : null;
    case 'priority': return /^[0-3]$/.test(String(value)) ? Number(value) : null;
    case 'preset': return PRESETS.includes(value) ? value : null;
    case 'closed': return value === '1' || value === 1 || value === true ? 1 : value === '0' || value === 0 || value === false ? 0 : null;
    case 'days': return WINDOWS.includes(Number(value)) && /^\d+$/.test(String(value)) ? Number(value) : null;
    case 'board_by': return BOARD_BY.includes(value) ? value : null;
    case 'q': return typeof value === 'string' ? value.slice(0, 200) : null;
    case 'task': return TASK.test(value) ? value : null;
    case 'tab': return TABS.includes(value) ? value : null;
    default: return null;
  }
}

// Normalized state from a query string; unknown names and bad values are ignored.
export function parseQuery(search) {
  const params = new URLSearchParams(search || '');
  const state = { ...DEFAULTS };
  let hasParams = false;
  for (const name of ORDER) {
    if (!params.has(name)) continue;
    const value = clean(name, params.get(name));
    if (value === null) continue;
    state[name] = value;
    hasParams = true;
  }
  if (!state.task) state.tab = null;
  return { ...state, hasParams };
}

// Short, stable query string; defaults are left out. The plain 7-day overview is just "/".
export function buildQuery(state) {
  const params = new URLSearchParams();
  for (const name of ORDER) {
    const value = clean(name, state[name]);
    if (value === null || value === '' || value === DEFAULTS[name]) continue;
    params.set(name, String(value));
  }
  const text = params.toString();
  return text ? '/?' + text : '/';
}

function readJSON(storage) {
  try {
    const raw = storage && storage.getItem(PREF_KEY);
    const value = raw ? JSON.parse(raw) : {};
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

export function loadPrefs(storage) {
  const raw = readJSON(storage);
  const prefs = {};
  for (const name of ['days', 'board_by', 'show_closed']) {
    if (name === 'show_closed') {
      if (typeof raw.show_closed === 'boolean') prefs.show_closed = raw.show_closed;
      continue;
    }
    const value = clean(name, raw[name]);
    if (value !== null) prefs[name] = value;
  }
  return prefs;
}

export function savePrefs(storage, patch) {
  const next = { ...loadPrefs(storage), ...patch };
  try { storage && storage.setItem(PREF_KEY, JSON.stringify(next)); } catch { /* storage may be unavailable */ }
  return next;
}

// URL wins whenever it carries anything; bare "/" is the overview with only the saved window applied.
export function resolveInitialState(search, storage) {
  const parsed = parseQuery(search);
  const { hasParams, ...state } = parsed;
  if (hasParams) return state;
  const prefs = loadPrefs(storage);
  return { ...DEFAULTS, days: prefs.days || DEFAULTS.days };
}

function isRetiredParallelQuery(search) {
  return STUDIO_ALIASES.includes(new URLSearchParams(search || '').get('view'));
}

function isDisabledRpgUrl(loc) {
  if (ENABLE_RPG_VIEW || !loc) return false;
  if (new URLSearchParams(loc.search || '').get('view') === 'rpg') return true;
  return String(loc.hash || '').toLowerCase() === '#rpg';
}

export function createRouter({ win, storage, onChange }) {
  let current = resolveInitialState(win.location.search, storage);
  let backWaiters = [];
  const emit = () => onChange && onChange({ ...current });
  const write = (state, replace, entryState = null) => {
    const url = buildQuery(state);
    win.history[replace ? 'replaceState' : 'pushState'](entryState, '', url);
  };
  const entryState = () => { try { return win.history.state || null; } catch { return null; } };
  const settleBack = () => { const waiting = backWaiters; backWaiters = []; for (const done of waiting) done(); };
  if (isRetiredParallelQuery(win.location.search) || isDisabledRpgUrl(win.location)) write(current, true);
  const onPop = () => {
    current = resolveInitialState(win.location.search, storage);
    if (isRetiredParallelQuery(win.location.search) || isDisabledRpgUrl(win.location)) write(current, true);
    settleBack();
    emit();
  };
  win.addEventListener('popstate', onPop);
  const router = {
    get: () => ({ ...current }),
    navigate(patch, { replace = false, state = null } = {}) {
      const retiredParallel = STUDIO_ALIASES.includes(patch.view);
      const disabledRpg = !ENABLE_RPG_VIEW && patch.view === 'rpg';
      const nextView = retiredParallel ? { view: 'studio' } : disabledRpg ? { view: DEFAULTS.view } : {};
      current = { ...current, ...patch, ...nextView };
      if (!current.task) current.tab = null;
      if (patch.days !== undefined && clean('days', patch.days) !== null) savePrefs(storage, { days: current.days });
      write(current, replace || retiredParallel || disabledRpg, state);
      emit();
      return router.get();
    },
    // A tab switch: filters reset, the project in focus travels along.
    switchView(view, opts) {
      const forceReplace = STUDIO_ALIASES.includes(view) || (!ENABLE_RPG_VIEW && view === 'rpg');
      return router.navigate(viewSwitchState(current, view, opts), forceReplace ? { replace: true } : undefined);
    },
    // A drill-down starts a fresh list view: earlier filters do not leak into it.
    drilldown(params) {
      return router.navigate({ ...DEFAULTS, days: current.days, view: 'list', ...params });
    },
    // Opening a task panel adds one history entry (marked as ours), so the browser's Back closes the panel and
    // stays on the same screen. Moving from one task to another reuses that entry instead of stacking more.
    openTask(id, tab = null) {
      const onTask = Boolean(current.task);
      return router.navigate({ task: id, tab }, { replace: onTask, state: onTask ? entryState() : { [TASK_ENTRY_KEY]: true } });
    },
    // Closing the panel leaves view, project and filters alone. An entry this page pushed is stepped back over (no
    // history pile-up, and Back never reopens a panel the user closed); a deep link opened directly has nothing
    // behind it, so its own entry is rewritten instead. Resolves once the URL no longer carries the task.
    closeTask() {
      if (!current.task) return Promise.resolve(router.get());
      // A close is already stepping back (the URL only changes when its popstate arrives): wait for that one.
      // A second history.back() here would walk out of the screen, or out of the app.
      if (backWaiters.length) return new Promise(resolve => { backWaiters.push(() => resolve(router.get())); });
      const marked = entryState();
      if (!(marked && marked[TASK_ENTRY_KEY] && typeof win.history.back === 'function')) {
        return Promise.resolve(router.navigate({ task: null, tab: null }, { replace: true }));
      }
      return new Promise(resolve => {
        let timer = null;
        const done = () => { if (timer != null) win.clearTimeout(timer); resolve(router.get()); };
        backWaiters.push(done);
        // No popstate (a history that cannot go back): rewrite the entry instead and release everyone waiting
        timer = win.setTimeout(() => {
          timer = null;
          if (!backWaiters.includes(done)) return;
          if (current.task) router.navigate({ task: null, tab: null }, { replace: true });
          settleBack();
        }, TASK_BACK_WAIT_MS);
        win.history.back();
      });
    },
    href() { return win.location.origin + buildQuery(current); },
    async copyLink() {
      const text = router.href();
      if (win.navigator && win.navigator.clipboard) await win.navigator.clipboard.writeText(text);
      return text;
    },
    destroy() { win.removeEventListener('popstate', onPop); settleBack(); },
  };
  return router;
}
