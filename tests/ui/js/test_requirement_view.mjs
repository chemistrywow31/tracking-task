// Unit & integration tests for shared requirement-view.js, Groups/Drawer Layer 3,
// Office modular cards, Office agent/boss panels, and strict UI hygiene.
// Run directly: node --test tests/ui/js/test_requirement_view.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  formatPrOrderLabel,
  formatCompletionLabel,
  normalizeRequirement,
  selectRequirementMembers,
  renderRequirementBadge,
  renderRequirementExpandPanel,
  renderRequirementDetailCard,
} from '../../../src/tt/ui/static/requirement-view.js';
import { renderGroupsView, renderDrawerExtras } from '../../../src/tt/ui/static/groups.js';
import { buildSplitGroupSummary } from '../../../src/tt/ui/static/trends-report.js';
import { renderCardWidget } from '../../../src/tt/ui/static/office/office-cards.js';
import { BUILTIN_OFFICE_PACKS } from '../../../src/tt/ui/static/office/office-packs.js';
import { createFakeDocument, findAll, hasClass } from './rpg_test_dom.mjs';

test('formatPrOrderLabel & formatCompletionLabel: cleanly separate PR order from completion progress', () => {
  assert.equal(formatPrOrderLabel('2/3'), 'PR 2/3');
  assert.equal(formatPrOrderLabel(2, 3), 'PR 2/3');
  assert.equal(formatPrOrderLabel(10), '#10');
  assert.equal(formatPrOrderLabel('custom-3'), 'PR custom-3');
  assert.equal(formatPrOrderLabel('PR hotfix'), 'PR hotfix');
  assert.equal(formatPrOrderLabel(null), '');
  assert.equal(formatPrOrderLabel({ requirement: { order_label: 'PR 2/3', order_index: 2, order_total: 3 } }), 'PR 2/3');
  assert.equal(formatPrOrderLabel({ group_source: 'formal', pr_order: 20, requirement: { order_index: 2, order_total: 3 } }), 'PR 2/3');

  assert.equal(formatCompletionLabel(1, 3), '已完成 1/3');
  assert.equal(formatCompletionLabel(5, 3), '已完成 3/3');
  assert.equal(formatCompletionLabel(0, 0), '');
});

test('normalizeRequirement: preserves nested direct order, supports legacy fallback, never fabricates quote from last_action', () => {
  const nestedTask = {
    id: 'leaf-1',
    project: 'alpha',
    title: '葉節點 1',
    state: 'running',
    last_action: '正在跑單元測試（不可當成原文）',
    requirement: {
      id: 'root-1',
      title: '結帳重構',
      source: 'split',
      root_task_id: 'root-1',
      root_task_title: '結帳重構',
      order_index: 1,
      order_total: 3,
      order_label: 'PR 1/2',
      completed_count: 1,
      split_rationale: '拆出核心資料層',
      has_original_quote: false,
      direct_order_index: 1,
      direct_order_total: 2,
      original_quote: '',
      refined_spec: '',
      split_criteria: '',
      members: [
        { id: 'leaf-1', title: '葉節點 1', state: 'running', pr: '11', order_index: 1, order_total: 3, order_label: 'PR 1/2', is_current: true },
        { id: 'leaf-2', title: '葉節點 2', state: 'closed', pr: '12', order_index: 2, order_total: 3, order_label: 'PR 2/2', is_current: false },
        { id: 'c-3', title: '直屬收尾', state: 'ready', pr: null, order_index: 3, order_total: 3, order_label: 'PR 3/3', is_current: false },
      ],
    },
  };
  const norm = normalizeRequirement(nestedTask);
  assert.equal(norm.orderLabel, 'PR 1/2');
  assert.equal(norm.directOrderIndex, 1);
  assert.equal(norm.directOrderTotal, 2);
  assert.equal(norm.orderTotal, 3);
  assert.equal(norm.completedCount, 1);
  assert.equal(norm.hasOriginalQuote, false);
  assert.equal(norm.originalQuote, '');
  assert.equal(norm.members.length, 3);

  // Standalone task returns null
  assert.equal(normalizeRequirement({ id: 'solo', title: '獨立任務', state: 'ready' }), null);
});

test('Layer 1 & Layer 2: summary badge and one-click inline expand panel render rationale, siblings, and current marker', () => {
  const { doc } = createFakeDocument();
  const opened = [];
  let toggled = false;
  const task = {
    id: 't-2',
    project: 'alpha',
    title: 'API 層',
    state: 'running',
    pr: '42',
    requirement: {
      id: 'req-1',
      title: '結帳體驗升級',
      source: 'formal',
      root_task_id: null,
      root_task_title: '',
      order_index: 2,
      order_total: 3,
      order_label: 'PR 2/3',
      completed_count: 1,
      split_rationale: '把 API 與 UI 分開驗證',
      has_original_quote: true,
      direct_order_index: null,
      direct_order_total: null,
      members: [
        { id: 't-1', title: 'Schema 層', state: 'closed', pr: '41', order_index: 1, order_total: 3, order_label: 'PR 1/3', is_current: false },
        { id: 't-2', title: 'API 層', state: 'running', pr: '42', order_index: 2, order_total: 3, order_label: 'PR 2/3', is_current: true },
        { id: 't-3', title: 'UI 層', state: 'ready', pr: null, order_index: 3, order_total: 3, order_label: 'PR 3/3', is_current: false },
      ],
    },
  };

  const badge = renderRequirementBadge(doc, task, {
    showProgress: true,
    showExpandToggle: true,
    expanded: false,
    onToggleExpand: () => { toggled = true; },
  });
  assert.ok(badge.textContent.includes('PR 2/3'));
  assert.ok(badge.textContent.includes('結帳體驗升級'));
  assert.ok(badge.textContent.includes('已完成 1/3'));
  const expBtn = findAll(badge, hasClass('req-expand-btn'))[0];
  assert.ok(expBtn);
  expBtn.click();
  assert.equal(toggled, true);

  const panel = renderRequirementExpandPanel(doc, task, {
    onOpenTask: (id) => opened.push(id),
  });
  assert.ok(panel.textContent.includes('把 API 與 UI 分開驗證'));
  assert.ok(panel.textContent.includes('PR 1/3'));
  assert.ok(panel.textContent.includes('目前'));
  assert.ok(panel.textContent.includes('已保存原始需求原話'));
  const sibLinks = findAll(panel, hasClass('req-member-link'));
  assert.equal(sibLinks.length, 2, 'non-current siblings are clickable');
  sibLinks[0].click();
  assert.deepEqual(opened, ['t-1']);
});

test('Layer 3 Detail Card: formal quote/spec/siblings and honest missing-quote state with clickable parent link', () => {
  const { doc } = createFakeDocument();
  const jumpedGroups = [];
  const jumpedTasks = [];

  // Formal group with full quote & refined spec
  const formalTask = {
    id: 'f-2',
    project: 'alpha',
    title: 'API 實作',
    state: 'running',
    pr: '88',
    group: { id: 'grp-1', project: 'alpha', status: 'active', role: 'impl' },
    requirement: {
      id: 'grp-1',
      title: '正式需求標題',
      source: 'formal',
      root_task_id: null,
      root_task_title: '',
      order_index: 2,
      order_total: 2,
      order_label: 'PR 2/2',
      completed_count: 1,
      split_rationale: '先資料再介面',
      has_original_quote: true,
      original_quote: '老闆原話：讓每個 PR 都能看到原始需求。',
      refined_spec: '## 規格\n\n共用元件。',
      split_criteria: '依前後端分界拆單',
      members: [
        { id: 'f-1', title: '索引層', state: 'closed', pr: '87', order_index: 1, order_total: 2, order_label: 'PR 1/2', is_current: false },
        { id: 'f-2', title: 'API 實作', state: 'running', pr: '88', order_index: 2, order_total: 2, order_label: 'PR 2/2', is_current: true },
      ],
    },
  };
  const formalCard = renderRequirementDetailCard(doc, formalTask, {
    onOpenGroup: (gid) => jumpedGroups.push(gid),
    onOpenTask: (tid) => jumpedTasks.push(tid),
  });
  assert.ok(formalCard.textContent.includes('老闆原話：讓每個 PR 都能看到原始需求。'));
  assert.ok(formalCard.textContent.includes('共用元件'));
  assert.ok(formalCard.textContent.includes('依前後端分界拆單'));
  assert.ok(formalCard.textContent.includes('PR 2/2'));
  assert.ok(formalCard.textContent.includes('已完成 1/2'));
  const groupBtn = findAll(formalCard, hasClass('grp-jump-btn'))[0];
  groupBtn.click();
  assert.deepEqual(jumpedGroups, ['grp-1']);
  const sibBtn = findAll(formalCard, hasClass('req-member-link'))[0];
  sibBtn.click();
  assert.deepEqual(jumpedTasks, ['f-1']);

  // Legacy split without saved original quote: must show honest empty state + parent jump, never last_action
  const legacyTask = {
    id: 'c-2',
    project: 'beta',
    title: '舊拆單子項',
    state: 'ready',
    last_action: '這是會被覆寫的動態動作文字',
    requirement: {
      id: 'p-legacy',
      title: '舊拆單父需求',
      source: 'split',
      root_task_id: 'p-legacy',
      root_task_title: '舊拆單父需求',
      order_index: 2,
      order_total: 2,
      order_label: 'PR 2/2',
      completed_count: 1,
      split_rationale: '按模組拆',
      has_original_quote: false,
      original_quote: '',
      refined_spec: '',
      split_criteria: '',
      members: [
        { id: 'c-1', title: '舊拆單子項 1', state: 'closed', pr: null, order_index: 1, order_total: 2, order_label: 'PR 1/2', is_current: false },
        { id: 'c-2', title: '舊拆單子項', state: 'ready', pr: null, order_index: 2, order_total: 2, order_label: 'PR 2/2', is_current: true },
      ],
    },
  };
  const legacyCard = renderDrawerExtras(legacyTask, { onOpenTask: (tid) => jumpedTasks.push(tid) }, doc).groupCard;
  assert.ok(legacyCard.textContent.includes('未保存原始需求全文'));
  assert.equal(legacyCard.textContent.includes('會被覆寫的動態動作'), false);
  const parentLink = findAll(legacyCard, hasClass('req-parent-link'))[0];
  assert.ok(parentLink);
  parentLink.click();
  assert.equal(jumpedTasks.at(-1), 'p-legacy');
});

test('groups.js & office-cards.js: Group List ungrouped split tasks and Office sidebar cards unify PR k/n and 已完成 m/n', () => {
  const { container, doc } = createFakeDocument();
  const splitRow = {
    id: 'sp-2',
    project: 'alpha',
    title: '未歸組拆單子項',
    state: 'running',
    priority: 1,
    group_id: 'sp-root',
    group_title: '未歸組原始需求',
    group_source: 'split',
    pr_order: '2/3',
    split_rationale: '獨立測項',
    requirement: {
      id: 'sp-root',
      title: '未歸組原始需求',
      source: 'split',
      root_task_id: 'sp-root',
      root_task_title: '未歸組原始需求',
      order_index: 2,
      order_total: 3,
      order_label: 'PR 2/3',
      completed_count: 1,
      split_rationale: '獨立測項',
      has_original_quote: false,
    },
  };
  const tree = {
    groups: [
      {
        id: 'grp-1',
        project: 'alpha',
        title: '正式群組',
        status: 'active',
        priority: 1,
        progress: { total: 2, merged: 1, closed: 1 },
        tasks: [
          { id: 'g-1', project: 'alpha', title: '第一顆', state: 'closed', priority: 1, requirement: { id: 'grp-1', title: '正式群組', source: 'formal', order_index: 1, order_total: 2, order_label: 'PR 1/2', completed_count: 1 } },
          { id: 'g-2', project: 'alpha', title: '第二顆', state: 'running', priority: 1, requirement: { id: 'grp-1', title: '正式群組', source: 'formal', order_index: 2, order_total: 2, order_label: 'PR 2/2', completed_count: 1 } },
        ],
      },
    ],
    legacy: { inferred_groups: [], standalone_open: [splitRow], closed_ungrouped: [] },
  };
  renderGroupsView(container, tree, {
    filters: { project: [], state: [], priority: [], search: '' },
    expandedGroups: new Set(['grp-1']),
    expandedQuotes: new Set(),
    expandedInferred: new Set(),
    ungroupedOpen: true,
    nudgedIds: new Set(),
  }, {});
  assert.ok(container.textContent.includes('PR 1/2'));
  assert.ok(container.textContent.includes('PR 2/2'));
  assert.ok(container.textContent.includes('已完成 1/2'));
  assert.ok(container.textContent.includes('PR 2/3'));
  assert.ok(container.textContent.includes('未歸組原始需求'));
  assert.ok(container.textContent.includes('已完成 1/3'));

  // Office modular card task_list uses unified badge & inline expand
  const card = renderCardWidget(
    doc,
    { type: 'task_list', title: '任務清單', buckets: ['working', 'queued', 'blocked'] },
    { id: 'project:dev:alpha', kind: 'project', projectId: 'alpha' },
    BUILTIN_OFFICE_PACKS[0],
    {
      inspectData: { workingTasks: [splitRow], queuedTasks: [], blockedTasks: [], decisionTasks: [] },
      allTasks: [splitRow],
      expandedSplitGroups: new Set(),
      expandedTaskReqs: new Set(),
    },
  );
  assert.ok(card.textContent.includes('PR 2/3'));
  assert.ok(card.textContent.includes('已完成 1/3'));
  assert.ok(card.textContent.includes('未歸組原始需求'));
});

test('hygiene: requirement-view.js has zero HTML injection, zero Unicode So, zero native select, zero external URLs', () => {
  const src = readFileSync(new URL('../../../src/tt/ui/static/requirement-view.js', import.meta.url), 'utf8');
  assert.equal(/(?:\.innerHTML|\.outerHTML|insertAdjacentHTML\s*\()/i.test(src), false);
  assert.equal(/innerHTML/.test(src), false);
  assert.equal(/\p{So}/u.test(src), false);
  assert.equal(/createElement\(\s*['"]select['"]/i.test(src), false);
  assert.deepEqual(src.match(/https?:\/\/[^\s'"`)]*/gi) || [], []);

  // Office panels wiring check: bound agent task and Boss attention rows both render requirement badges
  const panelsSrc = readFileSync(new URL('../../../src/tt/ui/static/office/office-panels.js', import.meta.url), 'utf8');
  assert.ok(panelsSrc.includes("from '../requirement-view.js'"));
  assert.ok(panelsSrc.includes("className: 'of-agent-req'"));
  assert.ok(panelsSrc.includes("className: 'of-attn-req'"));
});

test('H2: nested split excludes intermediate containers consistently across selectRequirementMembers, buildSplitGroupSummary, and office-cards', () => {
  const { doc } = createFakeDocument();
  const root = { id: 'nest-root', project: 'beta', title: '巢狀根需求', state: 'waiting', split_children_count: 2 };
  const mid = {
    id: 'nest-mid', project: 'beta', title: '中層模組容器', state: 'waiting',
    parent: 'nest-root', group_id: 'nest-root', group_title: '巢狀根需求', group_source: 'split', split_children_count: 2,
    requirement: {
      id: 'nest-root', title: '巢狀根需求', source: 'split',
      parent_id: 'nest-root', parent_title: '巢狀根需求', parent_exists: true,
      root_task_id: 'nest-root', root_task_title: '巢狀根需求', root_exists: true,
      order_index: null, order_total: 3, order_label: 'PR 1/2', completed_count: 1,
    },
  };
  const leaf1 = {
    id: 'nest-leaf1', project: 'beta', title: '葉節點 1', state: 'closed',
    parent: 'nest-mid', group_id: 'nest-root', group_title: '巢狀根需求', group_source: 'split', pr_order: '1/2',
    requirement: {
      id: 'nest-root', title: '巢狀根需求', source: 'split',
      parent_id: 'nest-mid', parent_title: '中層模組容器', parent_exists: true,
      root_task_id: 'nest-root', root_task_title: '巢狀根需求', root_exists: true,
      order_index: 1, order_total: 3, order_label: 'PR 1/2', completed_count: 1,
      direct_order_index: 1, direct_order_total: 2,
    },
  };
  const leaf2 = {
    id: 'nest-leaf2', project: 'beta', title: '葉節點 2', state: 'running',
    parent: 'nest-mid', group_id: 'nest-root', group_title: '巢狀根需求', group_source: 'split', pr_order: '2/2',
    requirement: {
      id: 'nest-root', title: '巢狀根需求', source: 'split',
      parent_id: 'nest-mid', parent_title: '中層模組容器', parent_exists: true,
      root_task_id: 'nest-root', root_task_title: '巢狀根需求', root_exists: true,
      order_index: 2, order_total: 3, order_label: 'PR 2/2', completed_count: 1,
      direct_order_index: 2, direct_order_total: 2,
    },
  };
  const c3 = {
    id: 'nest-c3', project: 'beta', title: '直屬收尾', state: 'ready',
    parent: 'nest-root', group_id: 'nest-root', group_title: '巢狀根需求', group_source: 'split', pr_order: '3/3',
    requirement: {
      id: 'nest-root', title: '巢狀根需求', source: 'split',
      parent_id: 'nest-root', parent_title: '巢狀根需求', parent_exists: true,
      root_task_id: 'nest-root', root_task_title: '巢狀根需求', root_exists: true,
      order_index: 3, order_total: 3, order_label: 'PR 3/3', completed_count: 1,
      direct_order_index: 1, direct_order_total: 1,
    },
  };
  const allTasks = [root, mid, leaf1, leaf2, c3];
  const members = selectRequirementMembers('nest-root', allTasks);
  assert.deepEqual(members.map((m) => m.id), ['nest-leaf1', 'nest-leaf2', 'nest-c3']);

  const summary = buildSplitGroupSummary([mid, leaf2, c3]);
  assert.equal(summary.groups.length, 1);
  assert.deepEqual(summary.groups[0].tasks.map((m) => m.id), ['nest-leaf2', 'nest-c3']);

  // Office sidebar group row and inline card expand both report 已完成 1/3 (never 1/4)
  const card = renderCardWidget(
    doc,
    { type: 'task_list', title: '任務清單', buckets: ['working', 'queued'] },
    { id: 'project:dev:beta', kind: 'project', projectId: 'beta' },
    BUILTIN_OFFICE_PACKS[0],
    {
      inspectData: { workingTasks: [leaf2], queuedTasks: [mid, c3], blockedTasks: [], decisionTasks: [] },
      allTasks,
      expandedSplitGroups: new Set(['nest-root']),
      expandedTaskReqs: new Set(['nest-leaf2']),
    },
  );
  const sgrpProg = findAll(card, hasClass('of-sgrp-prog'))[0];
  assert.equal(sgrpProg.textContent, '已完成 1/3');
  assert.equal(card.textContent.includes('1/4'), false);
  const sgrpItems = findAll(card, hasClass('of-sgrp-item'));
  assert.deepEqual(sgrpItems.map((n) => n.dataset.splitGroupTaskId), ['nest-leaf1', 'nest-leaf2', 'nest-c3']);
});

test('H5: direct parent link and root link are distinct on nested leaves, and missing parent renders non-clickable text', () => {
  const { doc } = createFakeDocument();
  const opened = [];

  // Nested leaf -> mid -> root: parent button jumps to mid, root button jumps to root
  const nestedLeaf = {
    id: 'leaf-1', project: 'beta', title: '葉節點', state: 'running',
    requirement: {
      id: 'root-1', title: '根需求', source: 'split',
      parent_id: 'mid-1', parent_title: '中層容器', parent_exists: true,
      root_task_id: 'root-1', root_task_title: '根需求', root_exists: true,
      order_index: 1, order_total: 3, order_label: 'PR 1/2', completed_count: 0,
      has_original_quote: false, original_quote: '',
    },
  };
  const detail = renderRequirementDetailCard(doc, nestedLeaf, { onOpenTask: (id) => opened.push(id) });
  const parentBtns = findAll(detail, (n) => n.tagName === 'BUTTON' && n.dataset?.parentTaskJump === 'mid-1');
  const rootBtns = findAll(detail, (n) => n.tagName === 'BUTTON' && n.dataset?.rootTaskJump === 'root-1');
  assert.ok(parentBtns.length >= 1, 'should render direct parent button jumping to mid-1');
  assert.ok(rootBtns.length >= 1, 'should render root requirement button jumping to root-1');
  parentBtns[0].click();
  rootBtns[0].click();
  assert.deepEqual(opened, ['mid-1', 'root-1']);

  const expand = renderRequirementExpandPanel(doc, nestedLeaf, { onOpenTask: (id) => opened.push(id) });
  const expParent = findAll(expand, hasClass('req-parent-link'))[0];
  const expRoot = findAll(expand, hasClass('req-root-link'))[0];
  assert.ok(expParent && expRoot);
  expParent.click();
  expRoot.click();
  assert.deepEqual(opened.slice(-2), ['mid-1', 'root-1']);

  // Missing parent: must NOT render any clickable button that would 404
  const missingParentTask = {
    id: 'orphan-1', project: 'beta', title: '缺父子單', state: 'ready',
    requirement: {
      id: 'gone-999', title: 'gone-999', source: 'split',
      parent_id: 'gone-999', parent_title: '', parent_exists: false,
      root_task_id: 'gone-999', root_task_title: '', root_exists: false,
      order_index: 1, order_total: 1, order_label: 'PR 1/1', completed_count: 0,
      has_original_quote: false, original_quote: '',
    },
  };
  const missDetail = renderRequirementDetailCard(doc, missingParentTask, { onOpenTask: (id) => opened.push(id) });
  assert.equal(findAll(missDetail, (n) => n.tagName === 'BUTTON' && (n.dataset?.parentTaskJump || n.dataset?.rootTaskJump)).length, 0);
  assert.ok(missDetail.textContent.includes('gone-999'));
  assert.ok(missDetail.textContent.includes('不存在'));

  const missExpand = renderRequirementExpandPanel(doc, missingParentTask, { onOpenTask: (id) => opened.push(id) });
  assert.equal(findAll(missExpand, (n) => n.tagName === 'BUTTON' && (n.dataset?.parentTaskJump || n.dataset?.rootTaskJump)).length, 0);
  assert.ok(missExpand.textContent.includes('gone-999'));
});

test('H6: groups.js progress bar width uses closed completion basis and lists merged count separately', () => {
  const { container } = createFakeDocument();
  const tree = {
    groups: [
      {
        id: 'grp-closed-unmerged', project: 'alpha', title: '本地已結未合併', status: 'active', priority: 1,
        progress: { total: 1, closed: 1, merged: 0 },
        tasks: [{ id: 'u-1', project: 'alpha', title: '本地結案', state: 'closed', priority: 1 }],
      },
      {
        id: 'grp-partial-merged', project: 'alpha', title: '已合併一顆', status: 'active', priority: 1,
        progress: { total: 3, closed: 1, merged: 1 },
        tasks: [
          { id: 'm-1', project: 'alpha', title: 'PR 1', state: 'closed', priority: 1 },
          { id: 'm-2', project: 'alpha', title: 'PR 2', state: 'running', priority: 1 },
          { id: 'm-3', project: 'alpha', title: 'PR 3', state: 'ready', priority: 1 },
        ],
      },
    ],
    legacy: { inferred_groups: [], standalone_open: [], closed_ungrouped: [] },
  };
  renderGroupsView(container, tree, {
    filters: { project: [], state: [], priority: [], search: '' },
    expandedGroups: new Set(),
    expandedQuotes: new Set(),
    expandedInferred: new Set(),
    ungroupedOpen: false,
    nudgedIds: new Set(),
  }, {});
  const cards = findAll(container, hasClass('grp-card'));
  assert.equal(cards.length, 2);
  const fill0 = findAll(cards[0], hasClass('grp-bar-fill'))[0];
  const txt0 = findAll(cards[0], hasClass('grp-prog-text'))[0];
  assert.equal(fill0.style.width, '100%');
  assert.equal(txt0.textContent, '已完成 1/1');

  const fill1 = findAll(cards[1], hasClass('grp-bar-fill'))[0];
  const txt1 = findAll(cards[1], hasClass('grp-prog-text'))[0];
  assert.equal(fill1.style.width, '33%');
  assert.equal(txt1.textContent, '已完成 1/3 · 已合併 1/3');
});
