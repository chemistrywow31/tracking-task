// URL query is the single source of truth for what the page shows.
// Bare "/" always opens the overview; personal preferences live in localStorage under the v2 key
// and only fill in what the URL leaves out. The v1 key belongs to the list view and is never touched.

// 'parallel' is the task-parallel tab; the page falls back to the overview when that feature is not installed.
export const VIEWS = ['dashboard', 'list', 'board', 'drafts', 'parallel'];
export const PRESETS = ['owner', 'blocked', 'overdue', 'idle', 'ready_unblocked', 'closed_window'];
export const WINDOWS = [7, 14, 30];
export const PREF_KEY = 'gg.tracking.ui.v2';
const BOARD_BY = ['state', 'project'];
const TABS = ['details', 'draft', 'models'];
const STATES = ['draft', 'waiting', 'ready', 'claiming', 'running', 'saved', 'review', 'decision', 'blocked', 'closed'];
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const TASK = /^[^\s/?#]{1,128}$/;

export const DEFAULTS = Object.freeze({
  view: 'dashboard', project: null, state: null, priority: null, preset: null, closed: null,
  days: 7, board_by: null, q: '', task: null, tab: null,
});
const ORDER = ['view', 'project', 'state', 'priority', 'preset', 'closed', 'days', 'board_by', 'q', 'task', 'tab'];

function clean(name, value) {
  if (value == null) return null;
  switch (name) {
    case 'view': return VIEWS.includes(value) ? value : null;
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

export function createRouter({ win, storage, onChange }) {
  let current = resolveInitialState(win.location.search, storage);
  const emit = () => onChange && onChange({ ...current });
  const write = (state, replace) => {
    const url = buildQuery(state);
    win.history[replace ? 'replaceState' : 'pushState'](null, '', url);
  };
  const onPop = () => { current = resolveInitialState(win.location.search, storage); emit(); };
  win.addEventListener('popstate', onPop);
  const router = {
    get: () => ({ ...current }),
    navigate(patch, { replace = false } = {}) {
      current = { ...current, ...patch };
      if (!current.task) current.tab = null;
      if (patch.days !== undefined && clean('days', patch.days) !== null) savePrefs(storage, { days: current.days });
      write(current, replace);
      emit();
      return router.get();
    },
    // A drill-down starts a fresh list view: earlier filters do not leak into it.
    drilldown(params) {
      return router.navigate({ ...DEFAULTS, days: current.days, view: 'list', ...params });
    },
    openTask(id, tab = 'details') { return router.navigate({ task: id, tab }); },
    closeTask() { return router.navigate({ task: null, tab: null }); },
    href() { return win.location.origin + buildQuery(current); },
    async copyLink() {
      const text = router.href();
      if (win.navigator && win.navigator.clipboard) await win.navigator.clipboard.writeText(text);
      return text;
    },
    destroy() { win.removeEventListener('popstate', onPop); },
  };
  return router;
}
