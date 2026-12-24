// Unit tests for Trends & Project PR Report helpers, SVG scaling, tooltip bounds,
// split-PR requirement grouping, and DOM rendering (including Office sidebar integration).
// Run directly: node --test tests/ui/js/test_trends_report.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  formatDeltaBadge,
  computeChartScale,
  computeTooltipPosition,
  buildSplitGroupSummary,
  formatPrOrderBadge,
  renderTrendsReport,
} from '../../../src/tt/ui/static/trends-report.js';
import { renderCardWidget } from '../../../src/tt/ui/static/office/office-cards.js';
import { BUILTIN_OFFICE_PACKS } from '../../../src/tt/ui/static/office/office-packs.js';
import { createFakeDocument, findAll, hasClass } from './rpg_test_dom.mjs';

test('formatDeltaBadge: handles prev=0, positive, negative, flat, and all-window honestly without NaN', () => {
  const prevZeroNew = formatDeltaBadge({ current: 5, previous: 0, delta: 5, delta_pct: null });
  assert.equal(prevZeroNew.tone, 'up');
  assert.equal(prevZeroNew.text, '前段 0 · 新增 +5');
  assert.ok(!/NaN|Infinity/.test(prevZeroNew.text));

  const prevZeroFlat = formatDeltaBadge({ current: 0, previous: 0, delta: 0, delta_pct: null });
  assert.equal(prevZeroFlat.tone, 'flat');
  assert.equal(prevZeroFlat.text, '前段 0 · 持平');

  const up = formatDeltaBadge({ current: 15, previous: 10, delta: 5, delta_pct: 50.0 });
  assert.equal(up.tone, 'up');
  assert.equal(up.text, '+5 (+50%) 較前段');

  const down = formatDeltaBadge({ current: 4, previous: 8, delta: -4, delta_pct: -50.0 });
  assert.equal(down.tone, 'down');
  assert.equal(down.text, '-4 (-50%) 較前段');

  const flat = formatDeltaBadge({ current: 6, previous: 6, delta: 0, delta_pct: 0.0 });
  assert.equal(flat.tone, 'flat');
  assert.match(flat.text, /持平/);

  const allWin = formatDeltaBadge(null);
  assert.equal(allWin.tone, 'neutral');
  assert.equal(allWin.text, '全期統計');
});

test('computeChartScale: clean integer Y ticks for empty, small, and large series + X label thinning', () => {
  const empty = computeChartScale([]);
  assert.deepEqual(empty.yTicks, [0, 1, 2, 3, 4]);
  assert.equal(empty.maxY, 4);

  const small = computeChartScale([
    { date: '2026-12-20', pr_count: 1, local_delivered: 2, total_delivered: 3 },
    { date: '2026-12-21', pr_count: 2, local_delivered: 3, total_delivered: 5 },
  ]);
  assert.ok(small.maxY >= 5);
  assert.equal(small.yTicks.length, 5);
  assert.equal(small.yTicks[0], 0);
  assert.equal(small.yTicks[4], small.maxY);
  assert.equal(small.xLabelStep, 1);

  const thirty = Array.from({ length: 30 }, (_, i) => ({
    date: `2026-12-${String(i + 1).padStart(2, '0')}`,
    pr_count: i % 3,
    local_delivered: 4,
    total_delivered: 4 + (i % 3),
  }));
  const largeScale = computeChartScale(thirty);
  assert.equal(largeScale.xLabelStep, 4);
});

test('computeTooltipPosition: clamps tooltip inside container bounds near all four edges', () => {
  const rightEdge = computeTooltipPosition({
    anchorX: 950, anchorY: 120, containerW: 960, containerH: 260, tooltipW: 220, tooltipH: 120, pad: 10,
  });
  assert.equal(rightEdge.placement, 'left');
  assert.ok(rightEdge.left >= 10 && rightEdge.left + 220 <= 950);

  const leftEdge = computeTooltipPosition({
    anchorX: 12, anchorY: 5, containerW: 960, containerH: 260, tooltipW: 220, tooltipH: 120, pad: 10,
  });
  assert.equal(leftEdge.placement, 'right');
  assert.ok(leftEdge.left >= 10 && leftEdge.top >= 10);

  const bottomEdge = computeTooltipPosition({
    anchorX: 400, anchorY: 255, containerW: 960, containerH: 260, tooltipW: 220, tooltipH: 120, pad: 10,
  });
  assert.ok(bottomEdge.top + 120 <= 250);
});

test('buildSplitGroupSummary & formatPrOrderBadge: orders PRs numerically and avoids duplicating split parent', () => {
  assert.equal(formatPrOrderBadge('2/3'), 'PR 2/3');
  assert.equal(formatPrOrderBadge(10), '#10');
  assert.equal(formatPrOrderBadge(null), '');

  const tasks = [
    { id: 'parent-1', project: 'alpha', title: 'Checkout epic', state: 'waiting', last_at: 100 },
    { id: 'c-10', project: 'alpha', title: 'PR 10', state: 'ready', parent: 'parent-1', group_id: 'parent-1', group_title: 'Checkout epic', pr_order: '10/10', last_at: 130 },
    { id: 'c-2', project: 'alpha', title: 'PR 2', state: 'closed', parent: 'parent-1', group_id: 'parent-1', group_title: 'Checkout epic', pr_order: '2/10', pr: '88', last_at: 120 },
    { id: 'c-1', project: 'alpha', title: 'PR 1', state: 'closed', parent: 'parent-1', group_id: 'parent-1', group_title: 'Checkout epic', pr_order: '1/10', pr: '87', last_at: 110 },
    { id: 'solo-1', project: 'alpha', title: 'Standalone fix', state: 'ready', last_at: 140 },
  ];
  const res = buildSplitGroupSummary(tasks);
  assert.equal(res.groups.length, 1);
  assert.equal(res.groups[0].groupId, 'parent-1');
  assert.equal(res.groups[0].title, 'Checkout epic');
  assert.deepEqual(res.groups[0].tasks.map((t) => t.id), ['c-1', 'c-2', 'c-10']);
  assert.equal(res.groups[0].closed, 2);
  assert.equal(res.groups[0].total, 3);
  assert.equal(res.groups[0].prCount, 2);
  assert.deepEqual(res.standalone.map((t) => t.id), ['solo-1']);
});

test('renderTrendsReport: renders 5 KPI cards, SVG bars, expandable project -> original requirement -> split PR list', () => {
  const { container } = createFakeDocument();
  const sample = {
    window: 14,
    granularity: 'day',
    project: null,
    methodology: '去重 PR 數僅計具 PR 編號交付',
    summary: {
      pr_count: 5, pr_task_count: 6, delivered_tasks: 11, local_delivered_tasks: 5,
      active_projects: 2, delivered_projects: 2, daily_delivered_avg: 0.79, daily_pr_avg: 0.36,
      in_progress_count: 2, decision_count: 1, blocked_count: 0, open_tasks: 4, effective_days: 14,
    },
    comparison: {
      pr_count: { current: 5, previous: 0, delta: 5, delta_pct: null },
      delivered_tasks: { current: 11, previous: 8, delta: 3, delta_pct: 37.5 },
      delivered_projects: { current: 2, previous: 1, delta: 1, delta_pct: 100.0 },
      daily_delivered_avg: { current: 0.79, previous: 0.57, delta: 0.22, delta_pct: 38.6 },
    },
    series: [
      { date: '2026-12-21', end_date: '2026-12-21', label: '12/21', pr_count: 2, pr_task_count: 2, local_delivered: 3, total_delivered: 5, top_projects: [{ project: 'alpha', pr_count: 2, delivered_tasks: 4, local_delivered: 2 }] },
      { date: '2026-12-22', end_date: '2026-12-22', label: '12/22', pr_count: 3, pr_task_count: 4, local_delivered: 2, total_delivered: 6, top_projects: [{ project: 'alpha', pr_count: 3, delivered_tasks: 6, local_delivered: 2 }] },
    ],
    projects: [
      {
        project: 'alpha', label: 'alpha', configured: true,
        pr_count: 5, delivered_tasks: 10, local_delivered_tasks: 4,
        in_progress_count: 2, decision_count: 1, blocked_count: 0, open_tasks: 3,
        last_delivered_at: 1797900000,
        groups: [
          {
            group_id: 'req-1', title: 'Alpha Checkout Overhaul', source: 'split', status: 'active',
            progress: { total: 2, closed: 1, open: 1, pr_count: 1 },
            tasks: [
              { id: 'a-1', title: 'PR-1 Schema', state: 'closed', stage: 'done', pr_order: '1/2', pr: '85', merge_sha: 'abc1234', split_rationale: 'Isolated schema', updated_at: 1797900000 },
              { id: 'a-2', title: 'PR-2 API', state: 'running', stage: 'dev', pr_order: '2/2', pr: null, merge_sha: null, split_rationale: '', updated_at: 1797900100 },
            ],
          },
        ],
        standalone_total: 1,
        standalone_tasks: [
          { id: 'a-solo', title: 'Quick doc fix', state: 'closed', stage: 'done', pr: null, merge_sha: 'def5678', updated_at: 1797890000 },
        ],
      },
    ],
    available_projects: [{ id: 'alpha', label: 'alpha', pr_count: 5, delivered_tasks: 10, open_tasks: 3 }],
  };

  renderTrendsReport(container, sample, {
    expandedProjects: new Set(['alpha']),
    expandedGroups: new Set(['req-1']),
    projectMenuOpen: false,
  }, {});

  const kpis = findAll(container, hasClass('tr-kpi'));
  assert.equal(kpis.length, 5);
  const barCols = findAll(container, (n) => {
    const cls = String((n && (n.className || (typeof n.getAttribute === 'function' && n.getAttribute('class')))) || '');
    return cls.split(/\s+/).includes('tr-bar-col');
  });
  assert.equal(barCols.length, 2);
  assert.equal(findAll(container, hasClass('tr-proj-card')).length, 1);
  assert.equal(findAll(container, hasClass('tr-group-box')).length, 1);
  const prOrders = findAll(container, hasClass('tr-pr-order')).map((n) => n.textContent);
  assert.deepEqual(prOrders, ['PR 1/2', 'PR 2/2']);
  const text = container.textContent;
  assert.ok(text.includes('Alpha Checkout Overhaul'));
  assert.ok(text.includes('Isolated schema'));
  assert.ok(text.includes('#85'));
  assert.ok(text.includes('Quick doc fix'));
});

test('office-cards task_list: displays split-PR origin badge and collapsible requirement groups', () => {
  const { doc } = createFakeDocument();
  const splitChild = {
    id: 'c-1', project: 'alpha', title: 'PR-2 API', state: 'running', priority: 1,
    parent: 'p-1', group_id: 'p-1', group_title: 'Original Requirement Title', pr_order: '2/3', pr: '85',
    split_rationale: 'Keep API isolated',
  };
  const siblingClosed = {
    id: 'c-0', project: 'alpha', title: 'PR-1 Schema', state: 'closed', priority: 1,
    parent: 'p-1', group_id: 'p-1', group_title: 'Original Requirement Title', pr_order: '1/3', pr: '84',
  };
  const card = renderCardWidget(doc, { type: 'task_list', title: '本專案任務清單', buckets: ['working', 'queued', 'blocked'] }, { id: 'project:dev:alpha', kind: 'project', projectId: 'alpha' }, BUILTIN_OFFICE_PACKS[0], {
    inspectData: { workingTasks: [splitChild], queuedTasks: [], blockedTasks: [], decisionTasks: [] },
    allTasks: [siblingClosed, splitChild],
    expandedSplitGroups: new Set(['p-1']),
  });
  const origins = findAll(card, hasClass('of-mtask-origin'));
  assert.equal(origins.length, 1);
  assert.ok(origins[0].textContent.includes('PR 2/3'));
  assert.ok(origins[0].textContent.includes('Original Requirement Title'));
  assert.ok(origins[0].textContent.includes('已完成 1/2'));
  const groups = findAll(card, hasClass('of-sgrp-box'));
  assert.equal(groups.length, 1);
  assert.ok(groups[0].textContent.includes('已完成 1/2'));
  // One-click inline expand inside office-cards shows rationale & sibling PRs without navigating away
  const expandBtn = findAll(card, hasClass('req-expand-btn'))[0];
  assert.ok(expandBtn);
  expandBtn.click();
  const panel = findAll(card, hasClass('req-expand-panel'))[0];
  assert.ok(panel);
  assert.ok(panel.textContent.includes('Keep API isolated'));
  assert.ok(panel.textContent.includes('PR-1 Schema'));
  assert.ok(panel.textContent.includes('目前'));
});

test('trends-report.js hygiene: zero innerHTML, zero Unicode So emoji, zero native <select>, zero external CDN URLs', () => {
  const src = readFileSync(new URL('../../../src/tt/ui/static/trends-report.js', import.meta.url), 'utf8');
  assert.equal(/(?:\.innerHTML|\.outerHTML|insertAdjacentHTML\s*\()/i.test(src), false);
  assert.equal(/\p{So}/u.test(src), false);
  assert.equal(/createElement\(\s*['"]select['"]/i.test(src), false);
  const urls = src.match(/https?:\/\/[^\s'"`)]*/gi) || [];
  assert.deepEqual(urls, ['http://www.w3.org/2000/svg']);
});

test('scroll-guard.js hygiene & createTrendsController silent SSE refresh preserves scrollTop', async () => {
  const guardSrc = readFileSync(new URL('../../../src/tt/ui/static/scroll-guard.js', import.meta.url), 'utf8');
  assert.equal(/(?:\.innerHTML|\.outerHTML|insertAdjacentHTML\s*\()/i.test(guardSrc), false);
  assert.equal(/\p{So}/u.test(guardSrc), false);
  assert.equal(/createElement\(\s*['"]select['"]/i.test(guardSrc), false);

  const { createTrendsController } = await import('../../../src/tt/ui/static/trends-report.js');
  const doc = makeDocWithScrollReset();
  const host = doc.createElement('div');
  let prCount = 5;
  let seq = 0;
  const ctrl = createTrendsController({
    container: host,
    fetchTrends: async () => ({
      generated_at: ++seq,
      data_rev: seq,
      window: 14,
      summary: {
        pr_count: prCount,
        delivered_tasks: 8,
        local_delivered_tasks: 3,
        active_projects: 2,
        delivered_projects: 2,
        daily_delivered_avg: 1.1,
        daily_pr_avg: 0.7,
        in_progress_count: 1,
        decision_count: 0,
        open_tasks: 3,
        blocked_count: 0,
      },
      series: [],
      projects: [],
      available_projects: [],
    }),
  });
  await ctrl.load();
  const initialRoot = host.children[0];
  host.scrollTop = 310;

  // Silent refresh with only volatile generated_at/data_rev changed: skip DOM rebuild & preserve scrollTop
  await ctrl.load({ silent: true });
  assert.equal(host.children[0], initialRoot, 'unchanged trends silent refresh must skip DOM rebuild');
  assert.equal(host.scrollTop, 310, 'scrollTop must stay 310');

  // Silent refresh with actual data change: replaceChildren resets scrollTop to 0 internally, restoreScroll brings it back to 310
  prCount = 6;
  await ctrl.load({ silent: true });
  assert.notEqual(host.children[0], initialRoot, 'changed trends data should update DOM');
  assert.equal(host.scrollTop, 310, 'scrollTop must be restored to 310 after replaceChildren reset');
});

function makeDocWithScrollReset() {
  const { doc } = createFakeDocument();
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const node = origCreate(tag);
    node.scrollTop = 0;
    node.scrollLeft = 0;
    const origReplace = node.replaceChildren.bind(node);
    node.replaceChildren = (...args) => {
      node.scrollTop = 0;
      return origReplace(...args);
    };
    return node;
  };
  return doc;
}
