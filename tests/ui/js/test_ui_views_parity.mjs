// Every view shows the same figure for the same thing (full-view audit).
// Run directly: node --test tests/ui/js/test_ui_views_parity.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { renderGroupsView } from '../../../src/tt/ui/static/groups.js';
import { buildQuery, createRouter, parseQuery } from '../../../src/tt/ui/static/router.js';
import { createFakeDocument, findAll, hasClass } from './rpg_test_dom.mjs';

const groupUi = () => ({
  filters: { project: [], state: [], priority: [], search: '' },
  expandedGroups: new Set(), expandedQuotes: new Set(), expandedInferred: new Set(), nudgedIds: new Set(),
});
const row = (id, state, project = 'alpha') => ({ id, project, title: `任務 ${id}`, state, priority: 2, metrics: {} });

test('list (groups layout): the ungrouped heading counts open tasks only, like the overview and the flat list', () => {
  // A dependency-inferred group keeps its finished members on show (3 open + 5 closed here)
  const chain = [
    ...['c1', 'c2', 'c3', 'c4', 'c5'].map((id) => row(id, 'closed')),
    row('o1', 'running'), row('o2', 'waiting'), row('o3', 'waiting'),
  ];
  const tree = {
    groups: [],
    legacy: {
      inferred_groups: [{ id: 'sg-1', project: 'alpha', title: '依賴鏈', confidence: 'dep', tasks: chain, open_count: 3, task_count: 8 }],
      standalone_open: [row('s1', 'ready', 'beta'), row('s2', 'decision', 'beta')],
      closed_ungrouped: [],
    },
  };
  const { container } = createFakeDocument();
  const res = renderGroupsView(container, tree, groupUi(), {});
  const heading = findAll(container, hasClass('grp-ungrouped-title'))[0].textContent;
  assert.equal(heading, '未歸組的未結任務（5 筆）', '3 open in the suggested group + 2 standalone, not 10');
  assert.equal(findAll(container, hasClass('grp-inferred-count'))[0].textContent, '8 筆', 'the card still counts every member');
  assert.equal(res.totalShownTasks, 10, 'every listed row stays reachable');

  // A filter that leaves only finished members of a suggested group still shows that group
  const ui = groupUi();
  ui.filters.state = ['closed'];
  const { container: filtered } = createFakeDocument();
  renderGroupsView(filtered, tree, ui, {});
  assert.equal(findAll(filtered, hasClass('grp-inferred')).length, 1);
  assert.equal(findAll(filtered, hasClass('grp-ungrouped-title'))[0].textContent, '未歸組的未結任務（0 筆）');
});

test('list (groups layout): every row carries its task\'s C0-C3 complexity badge, and none when the task has none', () => {
  const tiers = { s0: 'C0', s1: 'C1', s2: 'C2', s3: 'C3', s4: '', s5: 'c2', s6: 'C9' };
  const tree = {
    groups: [],
    legacy: {
      inferred_groups: [],
      standalone_open: Object.entries(tiers).map(([id, complexity]) => ({ ...row(id, 'ready'), complexity })),
      closed_ungrouped: [],
    },
  };
  const { container } = createFakeDocument();
  renderGroupsView(container, tree, groupUi(), {});
  const shown = {};
  for (const taskRow of findAll(container, hasClass('grp-task'))) {
    const badges = findAll(taskRow, hasClass('cx-badge'));
    assert.ok(badges.length <= 1, 'one badge at most');
    shown[taskRow.dataset.id] = badges.length ? `${badges[0].textContent}|${badges[0].dataset.complexity}|${badges[0].className}` : '';
  }
  assert.deepEqual(shown, {
    s0: 'C0|C0|cx-badge is-c0', s1: 'C1|C1|cx-badge is-c1', s2: 'C2|C2|cx-badge is-c2', s3: 'C3|C3|cx-badge is-c3',
    s4: '', s5: 'C2|C2|cx-badge is-c2', s6: '',
  });
});

test('list / board / task detail: app.js draws the complexity badge from the task\'s own complexity field', () => {
  // app.js needs a browser page; its rows are checked for real by tests/ui/js/all_views_e2e.mjs. This pins the wiring.
  const appJs = readFileSync(new URL('../../../src/tt/ui/static/app.js', import.meta.url), 'utf8');
  const decl = appJs.match(/function complexityKey\(t\)\{[\s\S]*?\n\}/);
  assert.ok(decl, 'complexityKey must exist in app.js');
  const complexityKey = new Function('COMPLEXITY_TITLES', `${decl[0]}; return complexityKey;`)({ C0: 1, C1: 1, C2: 1, C3: 1 });
  assert.deepEqual(['C0', 'c1', ' C2 ', 'C3', '', 'C4', null].map((complexity) => complexityKey({ complexity })), ['C0', 'C1', 'C2', 'C3', '', '', '']);
  assert.match(appJs, /const cxBadge=complexityBadge\(t\);\s*if\(cxBadge\)metaRow\.append\(cxBadge\)/, 'list rows and board cards carry the badge');
  assert.match(appJs, /'複雜度':COMPLEXITY_TITLES\[complexityKey\(t\)\]/, 'the task detail names the tier');
  const css = readFileSync(new URL('../../../src/tt/ui/static/app.css', import.meta.url), 'utf8');
  for (const tier of ['c0', 'c1', 'c2', 'c3']) assert.ok(css.includes(`.cx-badge.is-${tier}`), `app.css styles ${tier}`);
});

test('router: ?view=pipeline opens the factory line and the address bar is rewritten to ?view=studio', () => {
  assert.equal(parseQuery('?view=pipeline').view, 'studio');
  assert.equal(parseQuery('?view=pipeline&project=alpha').project, 'alpha');
  assert.equal(buildQuery({ view: 'pipeline', days: 7 }), '/?view=studio');

  const stack = [];
  const listeners = {};
  const win = {
    location: { search: '?view=pipeline&project=alpha' },
    history: {
      state: null,
      pushState: (_s, _t, url) => { stack.push(['push', url]); win.location.search = url.slice(1); },
      replaceState: (_s, _t, url) => { stack.push(['replace', url]); win.location.search = url.slice(1); },
    },
    addEventListener: (name, fn) => { listeners[name] = fn; },
    removeEventListener: (name) => { delete listeners[name]; },
  };
  const storage = { getItem: () => null, setItem: () => {} };
  const router = createRouter({ win, storage, onChange: () => {} });
  assert.equal(router.get().view, 'studio', 'not the overview');
  assert.deepEqual(stack.at(-1), ['replace', '/?view=studio&project=alpha'], 'the URL names the view that is shown');

  // Back to an old ?view=pipeline entry, and a programmatic jump, end the same way
  win.location.search = '?view=pipeline';
  listeners.popstate();
  assert.equal(router.get().view, 'studio');
  assert.deepEqual(stack.at(-1), ['replace', '/?view=studio']);
  router.navigate({ view: 'pipeline' });
  assert.equal(router.get().view, 'studio');
  assert.deepEqual(stack.at(-1), ['replace', '/?view=studio']);
  router.destroy();

  // An unknown name is still not a view
  assert.equal(parseQuery('?view=nowhere').view, 'dashboard');
});

test('global model settings & task model tab: dual entries share one editor and SSE refreshes open model views immediately', () => {
  const html = readFileSync(new URL('../../../src/tt/ui/static/index.html', import.meta.url), 'utf8');
  const appJs = readFileSync(new URL('../../../src/tt/ui/static/app.js', import.meta.url), 'utf8');
  const officePanels = readFileSync(new URL('../../../src/tt/ui/static/office/office-panels.js', import.meta.url), 'utf8');
  assert.ok(html.includes('id="modelSettingsBtn"'), 'topbar mounts Global Model Settings entry outside <nav>');
  assert.ok(html.includes('id="modelSettingsDialog"'), 'shared Global Model Settings dialog is mounted once');
  assert.ok(officePanels.includes('state.options.onOpenModelSettings'), 'Office Boss Deck invokes the shared editor');
  assert.match(appJs, /createGlobalModelSettingsController\(/, 'app.js wires shared Global Model Settings modal');
  assert.match(appJs, /createTaskModelTabController\(/, 'app.js wires redesigned Task Models tab');
  assert.match(appJs, /onChanged:run\(async\(\)=>\{[\s\S]*?showModels\(null,false,true\)[\s\S]*?modelSettingsModal\.reload\(\{silent:true\}\)/, 'SSE changed silently refreshes open Task Models tab and Global modal without scroll reset');
});
