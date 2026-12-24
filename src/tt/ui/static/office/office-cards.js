// Declarative Modular Role Card Widget Engine for tt Office World 2.0 (Wave B).
// Pure native ES Module: STRICT DOM APIs (createElement / textContent) ONLY.
// ZERO innerHTML, ZERO outerHTML, ZERO script execution, ZERO native <select>, ZERO Unicode So.

import { getCounterLabels, getRoomPackMeta } from './office-packs.js';
import { buildSplitGroupSummary } from '../trends-report.js';
import {
  formatCompletionLabel,
  formatPrOrderLabel,
  renderRequirementBadge,
  renderRequirementExpandPanel,
  selectRequirementMembers,
} from '../requirement-view.js';

export const CARD_WIDGET_TYPES = Object.freeze([
  'kpi_strip',
  'metric_bars',
  'task_list',
  'decision_feed',
  'quick_dispatch',
  'live_stream',
  'action_bar',
  'status_matrix',
]);

const DIRECTION_ZH = Object.freeze({
  dispatch: '派發',
  advance: '推進',
  rework: '退件',
  ship: '交付',
});

const STATE_ZH = Object.freeze({
  draft: '草稿',
  waiting: '等待中',
  ready: '排隊',
  claiming: '接手',
  running: '進行',
  saved: '交接',
  review: '審查',
  decision: '待拍板',
  blocked: '卡住',
  closed: '交付',
});

function taskHasUnmetDeps(task) {
  if (!task || typeof task !== 'object') return false;
  if (Array.isArray(task.unmet_deps) && task.unmet_deps.length > 0) return true;
  if (Array.isArray(task.unmet) && task.unmet.length > 0) return true;
  return false;
}

function isTaskStuck(task) {
  if (!task || typeof task !== 'object') return false;
  const st = String(task.state || '').trim().toLowerCase();
  if (st === 'closed') return false;
  if (st === 'blocked') return true;
  const liveState = String(task.live_state || '').trim().toLowerCase();
  if (liveState !== 'stalled') return false;
  const stall = String(task.stall_reason || '').trim().toLowerCase();
  const noWorkerStall = !stall || stall === 'none' || stall === 'no_active_worker';
  if (task._workerLive && noWorkerStall) return false;
  return true;
}

export function describeTaskStatusBadge(task, bucket = 'queued') {
  const st = String(task?.state || '').trim().toLowerCase();
  const liveState = String(task?.live_state || '').trim().toLowerCase();
  const stall = String(task?.stall_reason || '').trim().toLowerCase();
  const noStall = !stall || stall === 'none';

  if (bucket === 'blocked' || isTaskStuck(task)) {
    return { label: '卡住', pillCls: 'is-block', rowCls: 'is-blocked' };
  }
  if (bucket === 'decision' || st === 'decision') {
    return { label: '待拍板', pillCls: 'is-decision', rowCls: 'is-decision' };
  }
  if (bucket === 'working') {
    return { label: STATE_ZH[st] || st || '進行', pillCls: 'is-work', rowCls: 'is-working' };
  }
  if (Boolean(task?.paused)) {
    return { label: '已暫停', pillCls: 'is-wait', rowCls: 'is-wait' };
  }
  if ((st === 'waiting' || liveState === 'queued' || taskHasUnmetDeps(task)) && noStall) {
    return {
      label: taskHasUnmetDeps(task) ? '排隊中' : '等待中',
      pillCls: 'is-wait',
      rowCls: 'is-wait',
    };
  }
  return { label: STATE_ZH[st] || st || '排隊', pillCls: 'is-queue', rowCls: 'is-queued' };
}

const ACTION_LABELS = Object.freeze({
  focus_camera: '鏡頭對焦',
  send_boss: '派老闆過來',
  open_boss_hud: '開啟指令台',
  open_trends: '趨勢報表',
  open_tv: '電視牆設定',
  open_decisions: '決策記憶庫',
});

function mk(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function safeLimit(val, fallback = 6, max = 20) {
  const n = Math.floor(Number(val));
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(max, n);
}

function makeCardShell(doc, type, title, accent) {
  const card = mk(doc, 'section', `of-mcard of-mcard-${type}`);
  card.dataset.cardType = type;
  if (accent && card.style) {
    card.style.setProperty('--mcard-accent', accent);
  }
  if (title) {
    const head = mk(doc, 'div', 'of-mcard-head');
    head.append(mk(doc, 'h3', 'of-mcard-title', title));
    card.append(head);
  }
  return card;
}

function renderKpiStrip(doc, spec, room, pack, ctx) {
  const card = makeCardShell(doc, 'kpi_strip', spec.title || '空間指標', ctx.accent);
  const labels = getCounterLabels(pack);
  const info = ctx.inspectData || {};
  const summary = info.summary || ctx.companySummary || {};
  const isBoss = room && (room.kind === 'boss' || room.roomId === 'boss' || room.id === 'boss');
  const workingVal = isBoss ? Number(summary.totalWorking ?? info.activeCount ?? 0) : Number(info.activeCount ?? 0);
  const queuedVal = isBoss ? Number(summary.totalQueued ?? info.queuedCount ?? 0) : Number(info.queuedCount ?? 0);
  const blockedVal = isBoss ? Number(summary.totalBlocked ?? info.blockedCount ?? 0) : Number(info.blockedCount ?? 0);
  const decisionVal = isBoss ? Number(summary.totalDecisions ?? info.decisionCount ?? 0) : Number(info.decisionCount ?? 0);
  const agentsVal = Array.isArray(info.presentAgents)
    ? info.presentAgents.length
    : (Array.isArray(info.agents) ? info.agents.length : 0);
  const couriersVal = Number(summary.activeCouriers ?? ctx.activeCouriers ?? 0);
  const projectsVal = Array.isArray(ctx.projects) ? ctx.projects.length : 0;

  if (decisionVal > 0) {
    const headEl = card.querySelector('.of-mcard-head');
    if (headEl) {
      const decPill = mk(doc, 'span', 'of-pill is-decision', `待拍板 ${decisionVal}`);
      decPill.dataset.metric = 'decision';
      headEl.append(decPill);
    }
  }

  const catalog = {
    working: { label: labels[0], val: workingVal, tone: workingVal > 0 ? 'is-work' : '' },
    queued: { label: labels[1], val: queuedVal, tone: queuedVal > 0 ? 'is-queue' : '' },
    blocked: { label: labels[2], val: blockedVal, tone: blockedVal > 0 ? 'is-block' : '' },
    agents: { label: '人員', val: agentsVal, tone: agentsVal > 0 ? 'is-ok' : '' },
    couriers: { label: '收發', val: couriersVal, tone: couriersVal > 0 ? 'is-queue' : '' },
    projects: { label: '專案', val: projectsVal, tone: '' },
  };

  const keys = Array.isArray(spec.metrics) && spec.metrics.length > 0
    ? spec.metrics.slice(0, 4)
    : ['working', 'queued', 'blocked'];

  const grid = mk(doc, 'div', 'of-mcard-kpis');
  for (let i = 0; i < keys.length; i += 1) {
    const key = String(keys[i] || '');
    const entry = catalog[key] || { label: key, val: 0, tone: '' };
    const tile = mk(doc, 'div', `of-mkpi-tile ${entry.tone}`.trim());
    tile.dataset.metric = key;
    tile.append(
      mk(doc, 'span', 'of-mkpi-label', entry.label),
      mk(doc, 'strong', 'of-mkpi-val', String(entry.val)),
    );
    grid.append(tile);
  }
  card.append(grid);
  return card;
}

function renderMetricBars(doc, spec, room, pack, ctx) {
  const card = makeCardShell(doc, 'metric_bars', spec.title || '負載分佈', ctx.accent);
  const source = String(spec.source || 'stages');
  const rows = [];

  if (source === 'priority') {
    const allTasks = [
      ...(ctx.inspectData?.workingTasks || []),
      ...(ctx.inspectData?.queuedTasks || []),
      ...(ctx.inspectData?.blockedTasks || []),
    ];
    const counts = [0, 0, 0, 0];
    for (const t of allTasks) {
      const p = Math.max(0, Math.min(3, Math.floor(Number(t.priority ?? 2) || 0)));
      counts[p] += 1;
    }
    const tones = ['is-block', 'is-warn', 'is-queue', 'is-muted'];
    for (let p = 0; p < 4; p += 1) {
      rows.push({ label: `P${p}`, count: counts[p], tone: tones[p] });
    }
  } else if (source === 'projects') {
    const projs = Array.isArray(ctx.projects) ? ctx.projects.slice(0, 6) : [];
    for (const p of projs) {
      const total = (Number(p.activeCount) || 0) + (Number(p.queuedCount) || 0) + (Number(p.blockedCount) || 0);
      const tone = (Number(p.blockedCount) || 0) > 0 ? 'is-block' : (Number(p.activeCount) || 0) > 0 ? 'is-work' : 'is-queue';
      rows.push({ label: p.label || p.id, count: total, tone });
    }
  } else {
    const rooms = Array.isArray(ctx.allRooms) ? ctx.allRooms : [];
    for (const r of rooms) {
      if (!r || r.kind === 'boss' || r.kind === 'lounge') continue;
      const total = (Number(r.activeCount) || 0) + (Number(r.queuedCount) || 0) + (Number(r.blockedCount) || 0);
      const tone = (Number(r.blockedCount) || 0) > 0 ? 'is-block' : (Number(r.activeCount) || 0) > 0 ? 'is-work' : 'is-queue';
      rows.push({ label: r.displayLabel || r.label || r.id, count: total, tone });
    }
  }

  const body = mk(doc, 'div', 'of-mbars-list');
  if (rows.length === 0) {
    body.append(mk(doc, 'p', 'of-mcard-empty', '目前無分佈統計資料。'));
  } else {
    let maxVal = 1;
    for (const r of rows) {
      if (r.count > maxVal) maxVal = r.count;
    }
    for (const r of rows.slice(0, 6)) {
      const line = mk(doc, 'div', 'of-mbar-row');
      const track = mk(doc, 'span', 'of-mbar-track');
      const fill = mk(doc, 'span', `of-mbar-fill ${r.tone}`);
      const pct = r.count > 0 ? Math.max(8, Math.round((r.count / maxVal) * 100)) : 0;
      if (fill.style) fill.style.width = `${pct}%`;
      track.append(fill);
      line.append(
        mk(doc, 'span', 'of-mbar-name', r.label),
        track,
        mk(doc, 'span', 'of-mbar-num', String(r.count)),
      );
      body.append(line);
    }
  }
  card.append(body);
  return card;
}

// Every task list reads in one order: what is stuck first, then what is moving, then what waits. A pack still
// chooses which buckets a list shows; it no longer chooses their order.
export const TASK_BUCKET_ORDER = Object.freeze(['blocked', 'working', 'queued']);

export function orderTaskBuckets(specBuckets) {
  const wanted = Array.isArray(specBuckets) && specBuckets.length > 0 ? specBuckets : TASK_BUCKET_ORDER;
  return TASK_BUCKET_ORDER.filter((b) => wanted.includes(b));
}

function renderTaskList(doc, spec, room, pack, ctx) {
  const card = makeCardShell(doc, 'task_list', spec.title || '任務清單', ctx.accent);
  const info = ctx.inspectData || {};
  const buckets = orderTaskBuckets(spec.buckets);
  // The bucket the drawer was opened on (e.g. a blocked beacon) is only marked on the list: the order never moves
  const focus = buckets.includes(ctx.focusBucket) ? ctx.focusBucket : null;
  const limit = safeLimit(spec.limit, 6, 16);
  const isDemo = Boolean(ctx.isDemo);

  const combined = [];
  const seenIds = new Set();
  const pushTask = (t, bucket) => {
    if (!t || typeof t !== 'object') return;
    const tid = t.id != null ? String(t.id) : '';
    if (tid && seenIds.has(tid)) return;
    if (tid) seenIds.add(tid);
    combined.push({ task: t, bucket });
  };
  const includeDecisions = buckets.includes('blocked') || buckets.includes('queued');
  for (const b of buckets) {
    if (b === 'blocked') {
      for (const t of (info.blockedTasks || [])) pushTask(t, 'blocked');
      for (const t of (info.workingTasks || [])) {
        if (isTaskStuck(t)) pushTask(t, 'blocked');
      }
      if (includeDecisions) {
        for (const t of (info.decisionTasks || [])) pushTask(t, 'decision');
      }
    } else if (b === 'working') {
      for (const t of (info.workingTasks || [])) pushTask(t, isTaskStuck(t) ? 'blocked' : 'working');
    } else if (b === 'queued') {
      if (includeDecisions && !buckets.includes('blocked')) {
        for (const t of (info.decisionTasks || [])) pushTask(t, 'decision');
      }
      for (const t of (info.queuedTasks || [])) pushTask(t, 'queued');
    }
  }

  const list = mk(doc, 'div', 'of-mtask-list');
  if (focus) list.dataset.focusBucket = focus;

  // Collapsible Original Requirement Groups summary for split PR tasks in this room/project
  const visibleTasks = combined.map((e) => e.task);
  const allTasksPool = Array.isArray(ctx.allTasks) ? ctx.allTasks : visibleTasks;
  const splitSummary = buildSplitGroupSummary(visibleTasks);
  if (splitSummary.groups.length > 0) {
    const expandedSet = ctx.expandedSplitGroups instanceof Set ? ctx.expandedSplitGroups : new Set();
    const grpWrap = mk(doc, 'div', 'of-split-groups');
    grpWrap.dataset.role = 'office-split-groups';
    for (const g of splitSummary.groups) {
      const canonicalMembers = selectRequirementMembers(g.groupId, allTasksPool);
      const members = canonicalMembers.length > 0 ? canonicalMembers : g.tasks;
      const doneCnt = members.filter((m) => String(m.state || '').toLowerCase() === 'closed').length;
      const pct = members.length > 0 ? Math.round((doneCnt / members.length) * 100) : 0;
      const isOpen = expandedSet.has(g.groupId);
      const gBox = mk(doc, 'div', `of-sgrp-box${isOpen ? ' is-open' : ''}`);
      gBox.dataset.splitGroupId = g.groupId;

      const gBtn = mk(doc, 'button', 'of-sgrp-toggle');
      gBtn.type = 'button';
      gBtn.setAttribute('aria-expanded', String(isOpen));
      const gLeft = mk(doc, 'div', 'of-sgrp-left');
      const caret = mk(doc, 'span', 'of-sgrp-caret', isOpen ? '\u2212' : '\uFF0B');
      gLeft.append(caret, mk(doc, 'span', 'of-sgrp-tag', '原始需求'), mk(doc, 'strong', 'of-sgrp-title', g.title));
      const gRight = mk(doc, 'div', 'of-sgrp-right');
      const bar = mk(doc, 'span', 'of-sgrp-bar');
      const fill = mk(doc, 'span', 'of-sgrp-bar-fill');
      if (fill.style) fill.style.width = `${pct}%`;
      bar.append(fill);
      gRight.append(bar, mk(doc, 'span', 'of-sgrp-prog', formatCompletionLabel(doneCnt, members.length) || `已完成 ${doneCnt}/${members.length}`));
      gBtn.append(gLeft, gRight);

      const gBody = mk(doc, 'div', 'of-sgrp-body');
      gBody.hidden = !isOpen;
      for (const m of members) {
        const itemRow = mk(doc, 'div', `of-sgrp-item${String(m.state || '').toLowerCase() === 'closed' ? ' is-closed' : ''}`);
        itemRow.dataset.splitGroupTaskId = String(m.id || '');
        const ord = formatPrOrderLabel(m, members.length);
        if (ord) itemRow.append(mk(doc, 'span', 'of-pr-order-pill', ord));
        if (m.pr) itemRow.append(mk(doc, 'span', 'of-pr-num-pill', `#${m.pr}`));
        const ttl = (!isDemo && typeof ctx.onOpenTask === 'function')
          ? mk(doc, 'button', 'of-sgrp-link', m.title || m.id)
          : mk(doc, 'span', 'of-sgrp-name', m.title || m.id);
        if (ttl.tagName === 'BUTTON') {
          ttl.type = 'button';
          ttl.addEventListener('click', () => ctx.onOpenTask(m.id));
        }
        const mSt = String(m.state || '').toLowerCase();
        const stPill = mk(doc, 'span', `of-pill ${mSt === 'closed' ? 'is-ok' : mSt === 'blocked' ? 'is-block' : mSt === 'decision' ? 'is-decision' : 'is-queue'}`, STATE_ZH[mSt] || mSt);
        itemRow.append(ttl, stPill);
        gBody.append(itemRow);
      }

      gBtn.addEventListener('click', () => {
        const nextOpen = !expandedSet.has(g.groupId);
        if (nextOpen) expandedSet.add(g.groupId);
        else expandedSet.delete(g.groupId);
        gBox.classList.toggle('is-open', nextOpen);
        gBtn.setAttribute('aria-expanded', String(nextOpen));
        caret.textContent = nextOpen ? '\u2212' : '\uFF0B';
        gBody.hidden = !nextOpen;
      });

      gBox.append(gBtn, gBody);
      grpWrap.append(gBox);
    }
    card.append(grpWrap);
  }

  if (combined.length === 0) {
    list.append(mk(doc, 'p', 'of-mcard-empty', '本區目前沒有對應任務。'));
  } else {
    const expandedTaskReqs = ctx.expandedTaskReqs instanceof Set ? ctx.expandedTaskReqs : new Set();
    for (const entry of combined.slice(0, limit)) {
      const t = entry.task;
      const badge = describeTaskStatusBadge(t, entry.bucket);
      const row = mk(doc, 'div', `of-mtask-row ${badge.rowCls}`);
      row.dataset.taskId = String(t.id || '');
      const prio = Number.isFinite(Number(t.priority)) ? Math.max(0, Math.min(3, Number(t.priority))) : 2;
      const top = mk(doc, 'div', 'of-mtask-top');
      top.append(
        mk(doc, 'span', `of-prio p${prio}`, `P${prio}`),
        mk(doc, 'span', 'of-mtask-title', t.title || t.id || '未命名任務'),
        mk(doc, 'span', `of-pill ${badge.pillCls}`, badge.label),
      );
      row.append(top);

      if (t.requirement || t.group_id || t.parent) {
        const taskKey = String(t.id || '');
        const reqHost = mk(doc, 'div', 'of-mtask-req-host');
        const renderInlineReq = () => {
          const isOpen = Boolean(taskKey && expandedTaskReqs.has(taskKey));
          const originRow = renderRequirementBadge(doc, t, {
            allTasks: allTasksPool,
            compact: true,
            showPrNum: true,
            showProgress: true,
            showExpandToggle: true,
            expanded: isOpen,
            className: 'of-mtask-origin',
            onToggleExpand() {
              if (!taskKey) return;
              if (expandedTaskReqs.has(taskKey)) expandedTaskReqs.delete(taskKey);
              else expandedTaskReqs.add(taskKey);
              renderInlineReq();
            },
          });
          if (!originRow) {
            reqHost.replaceChildren();
            return;
          }
          originRow.dataset.splitGroup = String(t.requirement?.id || t.group_id || t.parent);
          const children = [originRow];
          if (isOpen) {
            const expPanel = renderRequirementExpandPanel(doc, t, {
              allTasks: allTasksPool,
              compact: true,
              interactive: !isDemo,
              onOpenTask: !isDemo && typeof ctx.onOpenTask === 'function' ? ctx.onOpenTask : null,
            });
            if (expPanel) children.push(expPanel);
          } else if (t.split_rationale) {
            children.push(mk(doc, 'p', 'of-mtask-rationale', `拆單理由：${t.split_rationale}`));
          }
          reqHost.replaceChildren(...children);
        };
        renderInlineReq();
        row.append(reqHost);
      }

      const isSynthetic = Boolean(t._untrackedLive) || String(t.id || '').startsWith('__live__:');
      if (!isDemo && !isSynthetic && typeof ctx.onOpenTask === 'function') {
        const foot = mk(doc, 'div', 'of-mtask-acts');
        const detailBtn = mk(doc, 'button', 'of-btn of-btn-xs', '詳情');
        detailBtn.type = 'button';
        detailBtn.addEventListener('click', () => ctx.onOpenTask(t.id));
        foot.append(detailBtn);
        if (typeof ctx.onTaskState === 'function' && entry.bucket === 'queued') {
          const runBtn = mk(doc, 'button', 'of-btn of-btn-xs of-btn-gold', '啟動');
          runBtn.type = 'button';
          runBtn.addEventListener('click', () => ctx.onTaskState(t, 'running'));
          foot.append(runBtn);
        }
        // A task that waits on the owner can be answered from its own row (the host builds the key and the box)
        const reply = typeof ctx.buildTaskReply === 'function' ? ctx.buildTaskReply(t) : null;
        if (reply && reply.button) foot.append(reply.button);
        row.append(foot);
        if (reply && reply.panel) row.append(reply.panel);
      }
      list.append(row);
    }
    if (combined.length > limit) {
      const more = mk(doc, 'p', 'of-mtask-more', `還有 ${combined.length - limit} 筆`);
      more.dataset.role = 'mtask-more';
      list.append(more);
    }
  }
  card.append(list);
  return card;
}

function renderDecisionFeed(doc, spec, room, pack, ctx) {
  const card = makeCardShell(doc, 'decision_feed', spec.title || '相關決策記憶', ctx.accent);
  const limit = safeLimit(spec.limit, 4, 12);
  const available = ctx.decisionsAvailable !== false;
  const allDecisions = Array.isArray(ctx.decisions) ? ctx.decisions : [];
  const catFilter = typeof spec.category === 'string' ? spec.category.trim() : '';
  const filtered = catFilter
    ? allDecisions.filter((d) => d && d.category === catFilter)
    : allDecisions;
  const items = (filtered.length > 0 ? filtered : allDecisions).slice(0, limit);

  const list = mk(doc, 'div', 'of-mdec-list');
  if (!available) {
    list.append(mk(doc, 'p', 'of-mcard-empty', '尚未掛載決策資料庫（可設定 TT_HUB_DB 啟用）。'));
  } else if (items.length === 0) {
    list.append(mk(doc, 'p', 'of-mcard-empty', '目前無相關活躍決策紀錄。'));
  } else {
    for (const d of items) {
      const row = mk(doc, 'div', 'of-mdec-item');
      const top = mk(doc, 'div', 'of-mdec-top');
      if (d.policy_code) {
        top.append(mk(doc, 'span', 'of-dec-code', d.policy_code));
      }
      top.append(mk(doc, 'strong', 'of-mdec-topic', d.topic || d.id || '決策'));
      row.append(top);
      const summary = d.default_action || d.principle || d.decision || '';
      if (summary) {
        row.append(mk(doc, 'p', 'of-mdec-body', summary));
      }
      list.append(row);
    }
  }
  card.append(list);

  if (typeof ctx.onAction === 'function') {
    const moreBtn = mk(doc, 'button', 'of-btn of-btn-xs of-mcard-link', '開啟完整決策記憶庫');
    moreBtn.type = 'button';
    moreBtn.dataset.cardAction = 'open_decisions';
    moreBtn.addEventListener('click', () => ctx.onAction('open_decisions'));
    card.append(moreBtn);
  }
  return card;
}

function renderQuickDispatch(doc, spec, room, pack, ctx) {
  const card = makeCardShell(doc, 'quick_dispatch', spec.title || '快速派單', ctx.accent);
  const form = mk(doc, 'form', 'of-mdispatch-form');
  form.dataset.cardForm = 'quick_dispatch';

  const isDemo = Boolean(ctx.isDemo);
  const catalog = Array.isArray(ctx.projectCatalog) && ctx.projectCatalog.length > 0
    ? ctx.projectCatalog
    : [{ id: (room && room.projectId) || 'general', label: (room && room.projectId) || 'general' }];

  const dispatchStage = spec.stage === 'dispatch' ? 'dispatch' : (spec.stage === 'spec' ? 'spec' : 'dev');
  const draftMap = ctx.quickDispatchDrafts instanceof Map ? ctx.quickDispatchDrafts : null;
  const draftKey = `${String(room?.roomId || room?.id || 'room')}:${dispatchStage}`;
  form.dataset.draftKey = draftKey;
  const savedDraft = draftMap ? draftMap.get(draftKey) : null;
  const persistDraft = (patch) => {
    if (!draftMap) return;
    const prev = draftMap.get(draftKey) || { project: selectedProject, priority: selectedPriority, title: '', error: '' };
    draftMap.set(draftKey, { ...prev, ...patch });
  };

  let selectedProject = (savedDraft && catalog.some((p) => p.id === savedDraft.project))
    ? savedDraft.project
    : ((room && room.projectId) || catalog[0].id);
  let selectedPriority = (savedDraft && [0, 1, 2].includes(Number(savedDraft.priority)))
    ? Number(savedDraft.priority)
    : 1;

  const errEl = mk(doc, 'p', 'of-bot-dlg-err', savedDraft?.error || '');
  errEl.dataset.role = 'room-dispatch-error';
  errEl.setAttribute('role', 'alert');
  errEl.hidden = !savedDraft?.error;

  const clearError = () => {
    if (!errEl.hidden || errEl.textContent) {
      errEl.textContent = '';
      errEl.hidden = true;
    }
  };

  // Compact project + priority chip bar (zero native <select>!)
  const metaRow = mk(doc, 'div', 'of-mdispatch-meta');
  let sel = null;
  if (typeof ctx.createSelect === 'function' && catalog.length > 1) {
    sel = ctx.createSelect({
      id: `of-mcard-proj-${String(room?.id || room?.roomId || 'room').replace(/[^A-Za-z0-9_-]/g, '_')}-${dispatchStage}`,
      name: 'project',
      ariaLabel: '派單專案',
      options: catalog.map((p) => ({ value: p.id, label: p.label && p.label !== p.id ? `${p.label} (${p.id})` : p.id })),
      value: selectedProject,
      compact: true,
      dropUp: true,
      onChange(v) {
        selectedProject = v;
        clearError();
        persistDraft({ project: v, error: '' });
      },
    });
    metaRow.append(sel.el);
  } else {
    metaRow.append(mk(doc, 'span', 'of-chip', selectedProject));
  }

  const prioGroup = mk(doc, 'div', 'of-mprio-group');
  prioGroup.setAttribute('role', 'group');
  prioGroup.setAttribute('aria-label', '優先度');
  const prioBtns = [];
  const syncPrioButtons = (prioVal) => {
    for (const ob of prioBtns) {
      const active = Number(ob.dataset.prio) === prioVal;
      ob.classList.toggle('is-active', active);
      ob.setAttribute('aria-pressed', String(active));
    }
  };
  for (const p of [0, 1, 2]) {
    const b = mk(doc, 'button', `of-mprio-btn${p === selectedPriority ? ' is-active' : ''}`, `P${p}`);
    b.type = 'button';
    b.dataset.prio = String(p);
    b.setAttribute('aria-pressed', String(p === selectedPriority));
    b.addEventListener('click', () => {
      selectedPriority = p;
      clearError();
      persistDraft({ priority: p, error: '' });
      syncPrioButtons(p);
    });
    prioBtns.push(b);
    prioGroup.append(b);
  }
  metaRow.append(prioGroup);

  const inputRow = mk(doc, 'div', 'of-mdispatch-row');
  const inp = mk(doc, 'input', 'of-input of-input-grow');
  inp.type = 'text';
  inp.name = 'title';
  inp.maxLength = 120;
  inp.required = true;
  inp.value = savedDraft?.title || '';
  inp.placeholder = spec.placeholder || '輸入任務標題，立即派工…';
  inp.addEventListener('input', () => {
    clearError();
    persistDraft({ title: inp.value, error: '' });
  });

  const submitBtn = mk(doc, 'button', 'of-btn of-btn-xs of-btn-gold', '派工');
  submitBtn.type = 'submit';
  submitBtn.disabled = isDemo;
  inputRow.append(inp, submitBtn);

  const applyDraftState = ({ draft, error, restoreFields }) => {
    if (restoreFields && draft) {
      if (draft.project && catalog.some((p) => p.id === draft.project)) {
        selectedProject = draft.project;
        if (sel && typeof sel.setValue === 'function') sel.setValue(draft.project, { silent: true });
      }
      if ([0, 1, 2].includes(Number(draft.priority))) {
        selectedPriority = Number(draft.priority);
        syncPrioButtons(selectedPriority);
      }
      if (!String(inp.value || '').trim() && draft.title) {
        inp.value = draft.title;
      }
    }
    if (error) {
      errEl.textContent = error;
      errEl.hidden = false;
    } else {
      clearError();
    }
  };
  form._applyQuickDispatchRestore = applyDraftState;

  form.append(metaRow, inputRow, errEl);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (isDemo) return;
    const rawTitle = inp.value;
    const title = rawTitle.trim();
    if (!title) return;
    const prevDraft = { project: selectedProject, priority: selectedPriority, title: rawTitle };
    submitBtn.disabled = true;
    clearError();
    // Clear draft & input BEFORE awaiting onDispatch because onDispatch triggers refresh()/redraw before resolving (H5).
    if (draftMap) draftMap.delete(draftKey);
    inp.value = '';
    try {
      const stage = dispatchStage;
      if (typeof ctx.onDispatch === 'function') {
        const res = await ctx.onDispatch({ project: selectedProject, title, priority: selectedPriority, stage });
        if (res && res.ok === false) {
          throw new Error(res.message || 'dispatch_failed');
        }
      }
    } catch (err) {
      const rawMsg = String(err?.message || '').trim();
      const errMsg = rawMsg
        ? (rawMsg.startsWith('派單失敗') ? rawMsg : `派單失敗：${rawMsg}`)
        : '派單失敗，請再試一次';
      const current = draftMap ? draftMap.get(draftKey) : null;
      const hasNewerDraft = Boolean(
        draftMap
          ? (current && String(current.title || '').trim())
          : String(inp.value || '').trim(),
      );
      if (draftMap) {
        if (hasNewerDraft) {
          draftMap.set(draftKey, { ...current, error: errMsg });
        } else {
          draftMap.set(draftKey, { ...prevDraft, error: errMsg });
        }
      }
      const restoreFields = !hasNewerDraft;
      if (typeof ctx.onDispatchFailed === 'function') {
        ctx.onDispatchFailed({
          roomId: String(room?.roomId || room?.id || ''),
          draftKey,
          draft: prevDraft,
          error: errMsg,
          restoreFields,
        });
      } else {
        applyDraftState({ draft: prevDraft, error: errMsg, restoreFields });
      }
    } finally {
      submitBtn.disabled = isDemo;
    }
  });

  card.append(form);
  return card;
}

function renderLiveStream(doc, spec, room, pack, ctx) {
  const card = makeCardShell(doc, 'live_stream', spec.title || '即時動態流', ctx.accent);
  const limit = safeLimit(spec.limit, 6, 15);
  const rawEvents = Array.isArray(ctx.recentEvents) ? ctx.recentEvents : [];
  const projId = room && room.projectId ? String(room.projectId).trim() : '';
  const projKey = projId.toLowerCase();
  const items = (projKey
    ? rawEvents.filter((e) => e && String(e.project || '').trim().toLowerCase() === projKey)
    : rawEvents
  ).slice(0, limit);

  const list = mk(doc, 'div', 'of-mstream-list');
  if (items.length === 0) {
    list.append(mk(doc, 'p', 'of-mcard-empty', projKey ? '本專案尚無近期收發或交接事件。' : '尚無近期收發或交接事件。'));
  } else {
    for (const ev of items) {
      const row = mk(doc, 'div', 'of-mstream-row');
      const dir = String(ev.direction || 'advance');
      row.append(
        mk(doc, 'span', `of-mstream-tag is-${dir}`, DIRECTION_ZH[dir] || '動態'),
        mk(doc, 'span', 'of-mstream-text', ev.title || ev.summary || ev.task_id || ''),
      );
      list.append(row);
    }
  }
  card.append(list);
  return card;
}

function renderActionBar(doc, spec, room, pack, ctx) {
  const card = makeCardShell(doc, 'action_bar', spec.title || '快速操作', ctx.accent);
  const acts = Array.isArray(spec.actions) && spec.actions.length > 0
    ? spec.actions
    : ['focus_camera', 'send_boss'];

  const bar = mk(doc, 'div', 'of-maction-bar');
  for (const act of acts) {
    const key = String(act || '');
    const label = ACTION_LABELS[key];
    if (!label) continue;
    const btn = mk(doc, 'button', `of-btn of-btn-xs${key === 'open_boss_hud' || key === 'open_decisions' ? ' of-btn-gold' : ''}`, label);
    btn.type = 'button';
    btn.dataset.cardAction = key;
    btn.addEventListener('click', () => {
      if (typeof ctx.onAction === 'function') ctx.onAction(key);
    });
    bar.append(btn);
  }
  card.append(bar);
  return card;
}

function renderStatusMatrix(doc, spec, room, pack, ctx) {
  const card = makeCardShell(doc, 'status_matrix', spec.title || '狀態矩陣', ctx.accent);
  const labels = getCounterLabels(pack);
  const items = spec.source === 'rooms'
    ? (Array.isArray(ctx.allRooms) ? ctx.allRooms.filter((r) => r && r.kind !== 'boss' && r.kind !== 'lounge') : [])
    : (Array.isArray(ctx.projects) ? ctx.projects : []);

  const grid = mk(doc, 'div', 'of-mmatrix-grid');
  if (items.length === 0) {
    grid.append(mk(doc, 'p', 'of-mcard-empty', '目前無專案狀態資料。'));
  } else {
    for (const item of items.slice(0, 12)) {
      const active = Number(item.activeCount ?? 0) || 0;
      const queued = Number(item.queuedCount ?? 0) || 0;
      const blocked = Number(item.blockedCount ?? 0) || 0;
      const tone = blocked > 0 ? 'is-block' : active > 0 ? 'is-work' : queued > 0 ? 'is-queue' : 'is-idle';
      const cell = mk(doc, 'button', `of-mmatrix-cell ${tone}`);
      cell.type = 'button';
      cell.dataset.matrixTarget = String(item.roomId || item.id || '');
      const top = mk(doc, 'div', 'of-mmatrix-top');
      top.append(
        mk(doc, 'span', `of-mmatrix-dot ${tone}`),
        mk(doc, 'strong', 'of-mmatrix-name', item.displayLabel || item.label || item.id || ''),
      );
      const nums = mk(doc, 'span', 'of-mmatrix-nums', `${labels[0]} ${active} · ${labels[1]} ${queued} · ${labels[2]} ${blocked}`);
      cell.append(top, nums);
      cell.addEventListener('click', () => {
        if (typeof ctx.onFocusRoom === 'function' && (item.roomId || item.id)) {
          ctx.onFocusRoom(item.roomId || item.id);
        }
      });
      grid.append(cell);
    }
  }
  card.append(grid);
  return card;
}

function renderFallbackCard(doc, spec, accent) {
  const rawType = String(spec && spec.type ? spec.type : 'unknown').slice(0, 32);
  const card = makeCardShell(doc, 'fallback', (spec && spec.title) || '擴充元件', accent);
  card.classList.add('is-fallback');
  card.append(mk(doc, 'p', 'of-mcard-empty', `不支援的卡片元件類型（${rawType}）`));
  return card;
}

const WIDGET_RENDERERS = Object.freeze({
  kpi_strip: renderKpiStrip,
  metric_bars: renderMetricBars,
  task_list: renderTaskList,
  decision_feed: renderDecisionFeed,
  quick_dispatch: renderQuickDispatch,
  live_stream: renderLiveStream,
  action_bar: renderActionBar,
  status_matrix: renderStatusMatrix,
});

export function renderCardWidget(doc, cardSpec, room, pack, context = {}) {
  if (!doc || typeof doc.createElement !== 'function') return null;
  const spec = cardSpec && typeof cardSpec === 'object' ? cardSpec : { type: 'unknown' };
  const renderer = WIDGET_RENDERERS[spec.type];
  if (typeof renderer !== 'function') {
    return renderFallbackCard(doc, spec, context.accent);
  }
  return renderer(doc, spec, room, pack, context);
}

export function renderRoomModularCards(container, room, pack, context = {}) {
  if (!container) return [];
  const doc = context.doc || container.ownerDocument;
  if (!doc || typeof doc.createElement !== 'function') return [];

  const meta = getRoomPackMeta(pack, room);
  const cards = Array.isArray(context.cardsOverride) ? context.cardsOverride : meta.cards;
  const enrichedCtx = {
    ...context,
    accent: context.accent || meta.accent,
    roomMeta: meta,
  };

  if (typeof container.replaceChildren === 'function') {
    container.replaceChildren();
  } else {
    while (container.firstChild) {
      container.removeChild(container.firstChild);
    }
  }

  const rendered = [];
  for (let i = 0; i < cards.length; i += 1) {
    const node = renderCardWidget(doc, cards[i], room, pack, enrichedCtx);
    if (node) {
      container.append(node);
      rendered.push(node);
    }
  }
  return rendered;
}
