// Test-only shell that wires the overview modules together the way the main page will.
import { createRouter } from '/router.js';
import { createLiveClient, renderLiveChrome } from '/live.js';
import { renderDashboard, renderDashboardSkeleton, renderDashboardError, formatQuotaNodes } from '/dashboard.js';
import { createProjectModal } from '/projects.js';

const $ = id => document.getElementById(id);
const VIEW_NAMES = { list: '列表', board: '看板', drafts: '草稿' };
let data = null, quota = null, catalog = null;

async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { cache: 'no-store' });
  const json = await r.json();
  if (!r.ok) throw Object.assign(new Error(json.message), json);
  return json;
}

const modal = createProjectModal({
  dialogEl: $('projectDialog'), apiPost: api,
  onCreated: () => load(router.get()),
});

const handlers = {
  onDrilldown: params => router.drilldown(params),
  onOpenTask: id => router.openTask(id),
  onWindowChange: days => router.navigate({ days }),
  onNewProject: trigger => modal.open({ existingIds: (data?.projects || []).map(p => p.id), projectsTable: data?.capabilities?.projects_table, trigger }),
  onNewDraft: () => {},
};

async function load(state) {
  if (state.view !== 'dashboard') return;
  if (!data) renderDashboardSkeleton($('dashboardView'));
  try {
    [data, quota, catalog] = await Promise.all([api('/api/dashboard?days=' + state.days), quota || api('/api/quota'), catalog || api('/api/catalog')]);
    renderDashboard($('dashboardView'), data, { ...handlers, quotaNode: formatQuotaNodes(quota, catalog) });
  } catch {
    renderDashboardError($('dashboardView'), () => load(router.get()));
  }
}

function show(state) {
  for (const tab of document.querySelectorAll('.tt-tab')) {
    if (tab.dataset.view === state.view) tab.setAttribute('aria-current', 'page'); else tab.removeAttribute('aria-current');
  }
  $('dashboardView').hidden = state.view !== 'dashboard';
  $('otherView').hidden = state.view === 'dashboard';
  $('otherText').textContent = `${VIEW_NAMES[state.view] || ''}畫面（預覽頁不含此畫面）`;
  load(state);
}

const router = createRouter({ win: window, storage: localStorage, onChange: show });
for (const tab of document.querySelectorAll('.tt-tab')) tab.addEventListener('click', () => router.navigate({ view: tab.dataset.view, preset: null, project: null, state: null, closed: null }));

const live = createLiveClient({
  streamUrl: '/api/events', pollUrl: '/api/events/poll', EventSourceCtor: EventSource, fetchImpl: fetch.bind(window),
  doc: document, win: window, getLastRev: () => data?.data_rev ?? null,
  // A background change never closes or clears the open dialog; the overview behind it refreshes.
  onChanged: () => load(router.get()),
  onStatus: s => renderLiveChrome({ pillEl: $('livePill'), bannerEl: $('liveBanner'), state: s, onRetry: () => live.reconnectNow() }),
});
window.ttPreview = { router, live, modal };
show(router.get());
live.start();
