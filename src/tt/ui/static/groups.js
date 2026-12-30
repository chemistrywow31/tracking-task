// Group-first list view, three-layer progressive metrics, read-only legacy fold,
// drawer context/metrics cards, and create/promote group dialog.
// Pure DOM rendering via createElement/textContent and md.js only.
import { formatDurationZh } from './dashboard.js';
import { getLang, localizeBottleneckReason, prCiLabel, priorityLabel, stallReasonLabel, stateLabel, t as tr } from './i18n.js';
import { render as markdown } from './md.js';
import {
  formatCompletionLabel,
  formatPrOrderLabel,
  renderRequirementBadge,
  renderRequirementDetailCard,
} from './requirement-view.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const GROUP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PROJECT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED_IDS = new Set(['all', 'none', 'null', 'new', 'api', 'static', 'undefined', 'ungrouped', 'legacy', 'inferred']);
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/;
const MULTILINE_CTRL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/;

export const STATE_ZH = Object.freeze({
  draft: '草稿', waiting: '等待前置', ready: '可派工', claiming: '等候接單',
  running: '執行中', saved: '已存交接', review: '待審查', decision: '待決定',
  blocked: '受阻', closed: '已結案',
});
export const GROUP_STATUS_ZH = Object.freeze({ draft: '草擬中', active: '推進中', done: '已完成', archived: '已封存' });
export const ROLE_ZH = Object.freeze({ spec: '規格', impl: '實作', test: '測試', docs: '文件', ops: '維運', review: '審查', chore: '雜務' });
export const QUALITY_ZH = Object.freeze({ exact: '即時精確紀錄', backfilled: '事件完整回推', partial: '部分歷史回推', unknown: '歷史紀錄不足' });
export const NEEDS_ZH = Object.freeze({ MERGED: '已合併', DONE: '已完成', 'PLAN-READY': '規格完成', 'READY-LOCAL': '本機完成', 'SPEC-READY': '規格就緒' });
export const STALL_REASON_ZH = Object.freeze({
  no_active_worker: '無活躍 Worker',
  ci_failed: 'CI 失敗',
  merge_conflict: '合併衝突',
  starved_project_idle: '專案閒置待開工',
  backlog_aging: '排隊已久',
});
const PRIO_LABEL = ['P0 緊急', 'P1 優先', 'P2 一般', 'P3 低'];
const STALE_WARN_SEC = 1200;

const dtFmt = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const formatDateTime = sec => (sec != null && Number.isFinite(Number(sec)) ? dtFmt.format(new Date(Number(sec) * 1000)) : '—');
const formatMonthDay = sec => (sec != null && Number.isFinite(Number(sec)) ? formatDateTime(sec).slice(5, 10).replace('-', '/') : null);
const firstLine = text => { const s = String(text || '').trim().split('\n')[0] || ''; return s.length > 140 ? s.slice(0, 140) + '…' : s; };

function el(doc, tag, cls, text) {
  const n = doc.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function btn(doc, cls, text, onClick) {
  const b = el(doc, 'button', cls, text);
  b.type = 'button';
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

function chevronSvg(doc) {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of [['viewBox', '0 0 16 16'], ['width', '16'], ['height', '16'], ['aria-hidden', 'true'],
    ['shape-rendering', 'crispEdges'], ['class', 'grp-chev']]) svg.setAttribute(k, v);
  const path = doc.createElementNS(SVG_NS, 'path');
  for (const [k, v] of [['d', 'M5 3h2v2H5zM7 5h2v2H7zM9 7h2v2H9zM7 9h2v2H7zM5 11h2v2H5z'], ['fill', 'currentColor']]) path.setAttribute(k, v);
  svg.append(path);
  return svg;
}

const groupStatusLabel = s => tr(`group.status.${GROUP_STATUS_ZH[s] ? s : 'active'}`);
const roleLabel = r => (ROLE_ZH[r] ? tr(`group.role.${r}`) : '');
const qualityLabel = q => tr(`group.quality.${QUALITY_ZH[q] ? q : 'unknown'}`);
const needsLabel = n => (NEEDS_ZH[n] ? tr(`group.needs.${n}`) : n);

// Layer 1: single most relevant duration for one PR row (omits missing data, never fabricates).
export function formatTaskMetricChip(task) {
  const m = task && task.metrics;
  if (!m) return null;
  const st = task.state;
  if (st === 'running' || st === 'claiming') {
    if (m.stale_sec != null && m.stale_sec >= STALE_WARN_SEC) return { text: tr('group.chip.stale', { dur: formatDurationZh(m.stale_sec) }), warn: true };
    return m.active_run_sec != null ? { text: tr('group.chip.run', { dur: formatDurationZh(m.active_run_sec) }), warn: false } : null;
  }
  if (st === 'blocked' || st === 'waiting' || st === 'review' || st === 'decision' || st === 'saved') {
    return m.stage_dwell_sec != null ? { text: tr('group.chip.dwell', { dur: formatDurationZh(m.stage_dwell_sec) }), warn: st === 'blocked' || st === 'decision' } : null;
  }
  if (st === 'ready' || st === 'draft') return m.queue_sec != null ? { text: tr('group.chip.queue', { dur: formatDurationZh(m.queue_sec) }), warn: false } : null;
  if (st === 'closed' && m.active_run_sec != null) return { text: tr('group.chip.run', { dur: formatDurationZh(m.active_run_sec) }), warn: false };
  return null;
}

function renderTaskRow(doc, t, { orderNum, orderTotal, groupProject, isBottleneck, isHighlight, isSelected, nudgedIds, showRequirementBadge = false }, handlers) {
  const cls = 'grp-task task' + (isSelected ? ' selected' : '') + (isBottleneck ? ' is-bottleneck' : '')
    + (isHighlight ? ' is-highlight' : '') + (t.state === 'closed' ? ' is-closed' : '');
  const row = el(doc, 'div', cls);
  row.tabIndex = 0;
  row.dataset.id = t.id;
  row.addEventListener('click', () => handlers.onOpenTask && handlers.onOpenTask(t.id));
  row.addEventListener('focus', () => handlers.onSelectTask && handlers.onSelectTask(t.id));
  row.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target === row) { e.preventDefault(); handlers.onOpenTask && handlers.onOpenTask(t.id); } });

  const left = el(doc, 'div', 'grp-pr-left');
  const prOrdText = t.requirement
    ? formatPrOrderLabel(t)
    : (orderNum != null ? (orderTotal ? formatPrOrderLabel(orderNum, orderTotal) : `#${orderNum}`) : '');
  if (prOrdText) left.append(el(doc, 'span', 'grp-pr-num mono', prOrdText));
  if (t.pr) left.append(el(doc, 'span', 'req-pr-pill mono', `#${t.pr}`));
  if (t.role && ROLE_ZH[t.role]) left.append(el(doc, 'span', 'grp-role', roleLabel(t.role)));
  left.append(el(doc, 'strong', 'grp-pr-title', t.title || t.id), el(doc, 'span', 'grp-pr-id mono', t.id));
  // Complexity tier (C0-C3), the same badge the flat list and the board carry; a task without one shows none
  const tier = String(t.complexity || '').trim().toUpperCase();
  if (/^C[0-3]$/.test(tier)) {
    const cx = el(doc, 'span', `cx-badge is-${tier.toLowerCase()}`, tier);
    cx.dataset.complexity = tier;
    left.append(cx);
  }
  if (groupProject && t.project !== groupProject) left.append(el(doc, 'span', 'grp-cross-proj', `[${t.project}]`));
  else if (!groupProject) left.append(el(doc, 'span', 'grp-proj-inline', t.project));

  const right = el(doc, 'div', 'grp-pr-right');
  const sep = getLang() === 'en' ? ', ' : '、';
  if (t.state !== 'closed' && t.live_state === 'live') {
    const liveBadge = el(doc, 'span', 'grp-sense-live');
    const dot = el(doc, 'span', 'grp-sense-dot');
    dot.setAttribute('aria-hidden', 'true');
    liveBadge.append(dot, doc.createTextNode(t.live_worker ? `LIVE · ${t.live_worker}` : 'LIVE'));
    if (t.live_seen_at) liveBadge.title = tr('sense.last_seen', { time: formatDateTime(t.live_seen_at) });
    right.append(liveBadge);
  } else if (!t.paused && (t.state === 'running' || t.state === 'claiming' || t.state === 'saved')) {
    const dot = el(doc, 'span', 'grp-live-dot');
    dot.setAttribute('aria-hidden', 'true');
    right.append(dot);
  }
  right.append(el(doc, 'span', `grp-state st-${t.state}`, stateLabel(t.state)));
  if (t.paused && t.state !== 'closed') right.append(el(doc, 'span', 'grp-paused', tr('status.paused')));
  if (t.state !== 'closed' && (t.live_state === 'stalled' || t.live_state === 'starved')) {
    const reason = STALL_REASON_ZH[t.stall_reason]
      ? stallReasonLabel(t.stall_reason)
      : (t.live_state === 'starved' ? stallReasonLabel('starved_project_idle') : tr('stall.fallback_short'));
    const idleSec = Number.isFinite(Number(t.idle_mins)) && Number(t.idle_mins) > 0 ? Number(t.idle_mins) * 60 : 0;
    const stallText = idleSec > 0
      ? tr('sense.badge_stuck_dur', { dur: formatDurationZh(idleSec), reason })
      : tr('sense.badge_stuck_nodur', { reason });
    right.append(el(doc, 'span', 'grp-sense-stall' + (t.live_state === 'starved' ? ' is-starved' : ''), stallText));
    if (handlers.onNudgeTask) {
      const nudged = Boolean(nudgedIds && nudgedIds.has(t.id));
      const nBtn = btn(doc, 'grp-nudge-btn' + (nudged ? ' is-nudged' : ''), tr(nudged ? 'nudge.done' : 'nudge.btn'), e => {
        e.stopPropagation();
        handlers.onNudgeTask(t, nBtn);
      });
      nBtn.disabled = nudged;
      nBtn.dataset.nudgeTask = t.id;
      right.append(nBtn);
    }
  } else if (t.state !== 'closed' && t.live_state === 'queued' && Array.isArray(t.unmet_deps) && t.unmet_deps.length > 0) {
    const first = t.unmet_deps[0];
    const more = t.unmet_deps.length > 1 ? ` +${t.unmet_deps.length - 1}` : '';
    const qChip = el(doc, 'span', 'grp-sense-queued', tr('sense.badge_queued', { dep: `${first}${more}` }));
    qChip.title = tr('sense.badge_queued_title', { list: t.unmet_deps.join(sep) });
    right.append(qChip);
  } else if (t.state !== 'closed' && t.stall_reason === 'backlog_aging') {
    const ageSec = Math.max(3600, (Number(t.idle_mins) || 60) * 60);
    right.append(el(doc, 'span', 'grp-sense-aging', tr('sense.badge_aging_dur', { dur: formatDurationZh(ageSec) })));
  }
  const dupCi = (t.live_state === 'stalled' || t.live_state === 'starved')
    && ((t.pr_ci === 'fail' && t.stall_reason === 'ci_failed') || (t.pr_ci === 'conflict' && t.stall_reason === 'merge_conflict'));
  if (t.state !== 'closed' && (t.pr_ci === 'fail' || t.pr_ci === 'conflict') && !dupCi) {
    right.append(el(doc, 'span', 'grp-sense-ci-bad', prCiLabel(t.pr_ci)));
  }
  if (t.merged_sha) right.append(el(doc, 'span', 'grp-sha mono', `SHA ${String(t.merged_sha).slice(0, 7)}`));
  const dur = formatTaskMetricChip(t);
  if (dur) right.append(el(doc, 'span', 'grp-dur' + (dur.warn ? ' is-warn' : ''), dur.text));
  const m = t.metrics || {};
  if (m.dispatch_count >= 2) right.append(el(doc, 'span', 'grp-rework', tr('group.rework.dispatch', { n: m.dispatch_count })));
  else if (m.review_rounds >= 2) right.append(el(doc, 'span', 'grp-rework', tr('group.rework.review', { n: m.review_rounds })));
  if (t.route_alert && t.route_alert.reason_zh) {
    const alertText = getLang() === 'en' && t.route_alert.kind
      ? tr(`group.route_alert.${t.route_alert.kind}`)
      : t.route_alert.reason_zh;
    right.append(el(doc, 'span', 'grp-alert-chip', alertText));
  }

  const head = el(doc, 'div', 'grp-pr-head');
  head.append(left, right);
  row.append(head);
  if (showRequirementBadge) {
    const reqBadge = renderRequirementBadge(doc, t, { compact: true, showProgress: true });
    if (reqBadge) row.append(reqBadge);
  }
  if (t.split_rationale) {
    const rat = el(doc, 'p', 'grp-rationale');
    rat.append(el(doc, 'span', 'grp-label', tr('board.split_rationale_prefix')), el(doc, 'span', null, t.split_rationale));
    row.append(rat);
  }
  const hasUnmet = Array.isArray(t.unmet) && t.unmet.length > 0;
  if (hasUnmet || (t.state !== 'closed' && t.wait_for)) {
    const depText = hasUnmet
      ? tr('group.dep_unmet', { list: t.unmet.map(u => `${u.parent} ${needsLabel(u.needs)}`).join(sep) })
      : tr('group.dep_wait', { wait: t.wait_for });
    row.append(el(doc, 'p', 'grp-dep', depText));
  }
  return row;
}

function buildGroupMetricsLine(doc, m) {
  if (!m) return null;
  const parts = [];
  const created = formatMonthDay(m.earliest_created_at), started = formatMonthDay(m.first_started_at);
  if (created) parts.push(tr('group.metrics.created', { date: created }));
  if (started) parts.push(tr('group.metrics.started', { date: started }));
  if (m.total_active_run_sec != null) {
    const cov = m.active_run_known_count != null && m.total && m.active_run_known_count < m.total
      ? tr('group.metrics.run_cov', { known: m.active_run_known_count, total: m.total }) : '';
    parts.push(tr('group.metrics.run', { dur: formatDurationZh(m.total_active_run_sec), cov }));
  }
  if (m.avg_blocked_ratio != null) parts.push(tr('group.metrics.blocked', { pct: Math.round(m.avg_blocked_ratio * 100) }));
  if (m.total_elapsed_sec != null) parts.push(tr('group.metrics.elapsed', { dur: formatDurationZh(m.total_elapsed_sec) }));
  if (m.total_dispatches > 0) parts.push(tr('group.metrics.dispatches', { n: m.total_dispatches }));
  if (m.total_review_rounds > 0) parts.push(tr('group.metrics.reviews', { n: m.total_review_rounds }));
  return parts.length ? el(doc, 'p', 'grp-metrics-strip', parts.join(' · ')) : null;
}

function renderGroupCard(doc, g, tasksToShow, uiState, handlers, forceExpanded) {
  const expanded = forceExpanded || uiState.expandedGroups.has(g.id);
  const quoteOpen = uiState.expandedQuotes.has(g.id);
  const card = el(doc, 'article', 'grp-card' + (expanded ? ' is-expanded' : '') + (g.status === 'done' ? ' is-done' : ''));
  card.dataset.groupId = g.id;

  const head = el(doc, 'div', 'grp-head');
  const toggle = btn(doc, 'grp-toggle', null, () => handlers.onToggleGroup && handlers.onToggleGroup(g.id));
  toggle.setAttribute('aria-expanded', String(expanded));
  toggle.append(chevronSvg(doc), el(doc, 'span', `grp-prio p${g.priority}`, `P${g.priority}`),
    el(doc, 'span', 'grp-title', g.title), el(doc, 'span', 'grp-proj', g.project),
    el(doc, 'span', `grp-status st-${g.status}`, groupStatusLabel(g.status)));
  head.append(toggle);
  if (g.original_quote) {
    const qBtn = btn(doc, 'grp-quote-btn', tr(quoteOpen ? 'group.quote.hide' : 'group.quote.show'), e => {
      e.stopPropagation();
      handlers.onToggleQuote && handlers.onToggleQuote(g.id);
    });
    qBtn.dataset.quoteToggle = g.id;
    qBtn.setAttribute('aria-expanded', String(quoteOpen));
    head.append(qBtn);
  }
  card.append(head);

  // Layer 1 scan bar: progress + at most 2 signals (duration + bottleneck).
  const prog = g.progress || { total: tasksToShow.length, merged: 0, closed: 0 };
  const totalCnt = Number(prog.total) || 0;
  const closedCnt = Math.min(totalCnt, Math.max(0, Number(prog.closed) || 0));
  const mergedCnt = Math.min(totalCnt, Math.max(0, Number(prog.merged) || 0));
  const bar = el(doc, 'span', 'grp-bar');
  bar.setAttribute('aria-hidden', 'true');
  const fill = el(doc, 'span', 'grp-bar-fill');
  fill.style.width = `${totalCnt ? Math.round((closedCnt / totalCnt) * 100) : 0}%`;
  bar.append(fill);
  const progDone = formatCompletionLabel(closedCnt, totalCnt) || tr('req.completed', { done: closedCnt, total: totalCnt });
  const progText = mergedCnt > 0
    ? `${progDone}${tr('group.prog.merged', { merged: mergedCnt, total: totalCnt })}`
    : progDone;
  const metaRow = el(doc, 'div', 'grp-meta-row');
  metaRow.append(bar, el(doc, 'span', 'grp-prog-text', progText));
  const m = g.metrics || {};
  if (m.total_active_run_sec != null) metaRow.append(el(doc, 'span', 'grp-scan-metric', tr('group.scan.run', { dur: formatDurationZh(m.total_active_run_sec) })));
  else if (m.first_started_at == null && m.avg_queue_sec != null) metaRow.append(el(doc, 'span', 'grp-scan-metric', tr('group.scan.queue', { dur: formatDurationZh(m.avg_queue_sec) })));
  if (g.bottleneck) {
    const pos = (g.tasks || []).findIndex(t => t.id === g.bottleneck.task_id);
    const bn = btn(doc, `grp-bottleneck grp-bn-${g.bottleneck.category}`,
      tr('group.bottleneck', { pos: pos >= 0 ? `#${pos + 1} ` : '', reason: localizeBottleneckReason(g.bottleneck) }), e => {
        e.stopPropagation();
        handlers.onBottleneckClick && handlers.onBottleneckClick(g.id, g.bottleneck.task_id);
      });
    bn.dataset.bottleneckGroup = g.id;
    bn.dataset.bottleneckTask = g.bottleneck.task_id;
    metaRow.append(bn);
  }
  card.append(metaRow);

  if (!expanded) {
    const summary = g.refined_summary || firstLine(g.refined_spec);
    if (summary) { const p = el(doc, 'p', 'grp-summary'); p.append(el(doc, 'span', 'grp-label', tr('group.summary_label')), doc.createTextNode(summary)); card.append(p); }
    if (g.split_criteria) { const p = el(doc, 'p', 'grp-criteria'); p.append(el(doc, 'span', 'grp-label', tr('group.criteria_label')), doc.createTextNode(g.split_criteria)); card.append(p); }
  }
  if (quoteOpen && g.original_quote) {
    const bq = el(doc, 'blockquote', 'grp-quote');
    bq.dataset.quoteBody = g.id;
    bq.append(el(doc, 'div', 'grp-quote-head', tr('group.quote.head')), el(doc, 'p', 'grp-quote-text', g.original_quote));
    card.append(bq);
  }

  // Layer 2 expanded view: group metrics strip + context + ordered PR tree.
  if (expanded) {
    const strip = buildGroupMetricsLine(doc, m);
    if (strip) card.append(strip);
    if (g.refined_spec || g.split_criteria) {
      const ctx = el(doc, 'div', 'grp-context');
      if (g.refined_spec) {
        const block = el(doc, 'div', 'grp-spec-block'), mdBox = el(doc, 'div', 'grp-md');
        markdown(mdBox, g.refined_spec);
        block.append(el(doc, 'h4', null, tr('group.spec_heading')), mdBox);
        ctx.append(block);
      }
      if (g.split_criteria) {
        const block = el(doc, 'div', 'grp-crit-block');
        block.append(el(doc, 'h4', null, tr('group.criteria_heading')), el(doc, 'p', 'grp-crit-text', g.split_criteria));
        ctx.append(block);
      }
      card.append(ctx);
    }
    const listWrap = el(doc, 'div', 'grp-tasks'), allCount = (g.tasks || []).length;
    const countNote = tasksToShow.length === allCount
      ? tr('group.tasks_count_all', { n: allCount })
      : tr('group.tasks_count_filtered', { shown: tasksToShow.length, all: allCount });
    listWrap.append(el(doc, 'h4', 'grp-tasks-head', tr('group.tasks_head', { note: countNote })));
    if (!tasksToShow.length) listWrap.append(el(doc, 'p', 'grp-empty-note', tr('group.tasks_empty')));
    else {
      const orderById = new Map((g.tasks || []).map((t, i) => [t.id, i + 1]));
      for (const t of tasksToShow) {
        listWrap.append(renderTaskRow(doc, t, {
          orderNum: orderById.get(t.id), orderTotal: allCount, groupProject: g.project,
          isBottleneck: g.bottleneck && g.bottleneck.task_id === t.id,
          isHighlight: uiState.highlightTaskId === t.id, isSelected: uiState.selectedTaskId === t.id,
          nudgedIds: uiState.nudgedIds,
        }, handlers));
      }
    }
    card.append(listWrap);
  }
  return card;
}

function renderInferredCard(doc, sg, tasksToShow, uiState, handlers, forceExpanded) {
  const expanded = forceExpanded || uiState.expandedInferred.has(sg.id);
  const card = el(doc, 'article', 'grp-card grp-inferred' + (expanded ? ' is-expanded' : ''));
  card.dataset.inferredId = sg.id;
  const head = el(doc, 'div', 'grp-head');
  const toggle = btn(doc, 'grp-toggle', null, () => handlers.onToggleInferred && handlers.onToggleInferred(sg.id));
  toggle.setAttribute('aria-expanded', String(expanded));
  const confLabel = tr(sg.confidence === 'dep' ? 'group.inferred.conf_dep' : 'group.inferred.conf_prefix');
  toggle.append(chevronSvg(doc), el(doc, 'span', 'grp-proj', sg.project), el(doc, 'span', 'grp-title', sg.title),
    el(doc, 'span', 'grp-inferred-badge', tr('group.inferred.badge', { conf: confLabel })),
    el(doc, 'span', 'grp-inferred-count', tr('group.inferred.count', { n: tasksToShow.length })));
  const promote = btn(doc, 'grp-promote-btn', tr('group.inferred.promote'), e => {
    e.stopPropagation();
    handlers.onPromoteInferred && handlers.onPromoteInferred(sg, promote);
  });
  promote.dataset.promoteId = sg.id;
  head.append(toggle, promote);
  card.append(head);
  if (expanded) {
    const wrap = el(doc, 'div', 'grp-tasks');
    tasksToShow.forEach((t, idx) => wrap.append(renderTaskRow(doc, t, {
      orderNum: idx + 1, orderTotal: tasksToShow.length, groupProject: sg.project,
      isBottleneck: sg.bottleneck && sg.bottleneck.task_id === t.id,
      isHighlight: uiState.highlightTaskId === t.id, isSelected: uiState.selectedTaskId === t.id,
      nudgedIds: uiState.nudgedIds, showRequirementBadge: true,
    }, handlers)));
    card.append(wrap);
  }
  return card;
}

function renderProjectBuckets(doc, parent, tasks, headingTag, headingCls, uiState, handlers) {
  const map = new Map();
  for (const t of tasks) (map.get(t.project) || map.set(t.project, []).get(t.project)).push(t);
  for (const [proj, items] of [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const bucket = el(doc, 'div', 'grp-proj-bucket');
    bucket.append(el(doc, headingTag, headingCls, tr('group.bucket_head', { proj, n: items.length })));
    for (const t of items) {
      bucket.append(renderTaskRow(doc, t, {
        orderNum: null, groupProject: proj, isBottleneck: false,
        isHighlight: uiState.highlightTaskId === t.id, isSelected: uiState.selectedTaskId === t.id,
        nudgedIds: uiState.nudgedIds, showRequirementBadge: true,
      }, handlers));
    }
    parent.append(bucket);
  }
}

export function renderGroupsView(container, tree, uiState, handlers = {}) {
  const doc = container.ownerDocument;
  const filters = uiState.filters || { project: [], state: [], priority: [], search: '' };
  const q = String(filters.search || '').trim().toLowerCase();
  const drill = uiState.drill || null, focusGroupId = uiState.focusGroupId || null;

  const taskTextMatch = t => !q || [t.id, t.project, t.title, t.split_rationale, t.next_action, t.wait_for, t.group_title, t.requirement?.title, t.requirement?.root_task_title].some(v => String(v ?? '').toLowerCase().includes(q));
  const taskMatch = t => (drill ? drill.test(t) : (!filters.project.length || filters.project.includes(t.project))
    && (!filters.state.length || filters.state.includes(t.state)) && (!filters.priority.length || filters.priority.includes(t.priority))) && taskTextMatch(t);
  const groupTextMatch = g => !q || [g.id, g.project, g.title, g.refined_spec, g.original_quote, g.split_criteria].some(v => String(v ?? '').toLowerCase().includes(q));

  const filterActive = Boolean(drill || q || filters.project.length || filters.state.length || filters.priority.length || focusGroupId);
  const matchedGroups = [];
  for (const g of tree.groups || []) {
    if (focusGroupId && g.id !== focusGroupId) continue;
    const allTasks = g.tasks || [];
    if (drill || filters.state.length) {
      const hit = allTasks.filter(taskMatch);
      if (hit.length) matchedGroups.push({ g, tasks: hit, autoExpand: true });
      continue;
    }
    if ((filters.project.length && !filters.project.includes(g.project) && !allTasks.some(t => filters.project.includes(t.project)))
      || (filters.priority.length && !filters.priority.includes(g.priority) && !allTasks.some(t => filters.priority.includes(t.priority)))) continue;
    if (q) {
      const hit = allTasks.filter(taskMatch);
      if (groupTextMatch(g)) matchedGroups.push({ g, tasks: hit.length ? hit : allTasks, autoExpand: hit.length > 0 });
      else if (hit.length) matchedGroups.push({ g, tasks: hit, autoExpand: true });
      continue;
    }
    matchedGroups.push({ g, tasks: allTasks, autoExpand: Boolean(focusGroupId && g.id === focusGroupId) });
  }

  const legacy = tree.legacy || { inferred_groups: [], standalone_open: [], closed_ungrouped: [] };
  const matchedInferred = [], matchedStandalone = [], matchedClosed = [];
  if (!focusGroupId) {
    for (const sg of legacy.inferred_groups || []) {
      const hit = (sg.tasks || []).filter(taskMatch);
      if (hit.length) matchedInferred.push({ sg, tasks: hit, autoExpand: Boolean(drill || q || filters.state.length) });
    }
    for (const t of legacy.standalone_open || []) if (taskMatch(t)) matchedStandalone.push(t);
    for (const t of legacy.closed_ungrouped || []) if (taskMatch(t)) matchedClosed.push(t);
  }

  const visibleGroupIds = matchedGroups.map(x => x.g.id);
  const visibleTaskIds = [
    ...matchedGroups.flatMap(x => x.tasks.map(t => t.id)),
    ...matchedInferred.flatMap(x => x.tasks.map(t => t.id)),
    ...matchedStandalone.map(t => t.id),
    ...matchedClosed.map(t => t.id),
  ];

  const root = el(doc, 'div', 'grp-root');
  if (!matchedGroups.length && !matchedInferred.length && !matchedStandalone.length && !matchedClosed.length) {
    const empty = el(doc, 'div', 'grp-empty'), act = el(doc, 'div', 'grp-empty-actions');
    empty.append(el(doc, 'p', null, tr(filterActive ? 'group.empty_filtered' : 'group.empty_all')));
    if (filterActive && handlers.onClearFilters) act.append(btn(doc, 'tt-btn', tr('tools.clear_filters'), () => handlers.onClearFilters()));
    else if (handlers.onNewGroup) act.append(btn(doc, 'tt-btn tt-primary', tr('tools.new_group'), e => handlers.onNewGroup(e.currentTarget)));
    empty.append(act);
    root.append(empty);
    container.replaceChildren(root);
    container.className = 'grp-view';
    return { visibleTaskIds, visibleGroupIds, totalShownTasks: 0 };
  }

  if (matchedGroups.length) {
    const sec = el(doc, 'section', 'grp-list');
    sec.setAttribute('aria-label', tr('group.formal_aria'));
    for (const { g, tasks, autoExpand } of matchedGroups) sec.append(renderGroupCard(doc, g, tasks, uiState, handlers, autoExpand));
    root.append(sec);
  }

  // A suggested group lists its finished members too (its progress); the heading counts the open ones only, so it
  // agrees with the overview and the flat list.
  const ungroupedOpenCount = matchedInferred.reduce((s, x) => s + x.tasks.filter(t => t.state !== 'closed').length, 0) + matchedStandalone.length;
  if (matchedInferred.length > 0 || ungroupedOpenCount > 0 || matchedClosed.length > 0) {
    const isOpen = Boolean(drill || q || filters.state.length) || (uiState.ungroupedOpen == null ? matchedGroups.length === 0 : uiState.ungroupedOpen);
    const fold = el(doc, 'section', 'grp-ungrouped' + (isOpen ? ' is-open' : ''));
    fold.dataset.section = 'ungrouped';
    const toggle = btn(doc, 'grp-ungrouped-toggle', null, () => handlers.onToggleUngrouped && handlers.onToggleUngrouped(!isOpen));
    toggle.setAttribute('aria-expanded', String(isOpen));
    const suffix = matchedClosed.length ? tr('group.ungrouped_closed_suffix', { n: matchedClosed.length }) : '';
    toggle.append(chevronSvg(doc), el(doc, 'span', 'grp-ungrouped-title', tr('group.ungrouped_title', { open: ungroupedOpenCount, suffix })));
    fold.append(toggle);

    if (isOpen) {
      const body = el(doc, 'div', 'grp-ungrouped-body');
      if (matchedInferred.length) {
        body.append(el(doc, 'p', 'grp-sub-note', tr('group.inferred.note')));
        for (const { sg, tasks, autoExpand } of matchedInferred) body.append(renderInferredCard(doc, sg, tasks, uiState, handlers, autoExpand));
      }
      if (matchedStandalone.length) renderProjectBuckets(doc, body, matchedStandalone, 'h4', 'grp-bucket-head', uiState, handlers);
      if (matchedClosed.length) {
        const closedBox = el(doc, 'div', 'grp-closed-bucket');
        closedBox.append(el(doc, 'h4', 'grp-bucket-head', tr('group.closed_bucket_head', { n: matchedClosed.length })));
        renderProjectBuckets(doc, closedBox, matchedClosed, 'h5', 'grp-bucket-sub', uiState, handlers);
        body.append(closedBox);
      }
      fold.append(body);
    }
    root.append(fold);
  }

  container.replaceChildren(root);
  container.className = 'grp-view';
  return { visibleTaskIds, visibleGroupIds, totalShownTasks: visibleTaskIds.length };
}

// Layer 3: drawer details requirement context card + full metrics & timeline card.
export function renderDrawerExtras(task, handlers = {}, doc = globalThis.document) {
  const groupCard = task
    ? renderRequirementDetailCard(doc, task, {
        onOpenGroup: handlers.onOpenGroup,
        onOpenTask: handlers.onOpenTask,
        renderMarkdown: markdown,
      })
    : null;

  let metricsCard = null;
  if (task && task.metrics) {
    const m = task.metrics;
    metricsCard = el(doc, 'section', 'grp-drawer-card');
    metricsCard.dataset.drawerCard = 'metrics';
    const top = el(doc, 'div', 'grp-drawer-head');
    top.append(el(doc, 'h3', null, tr('group.drawer.metrics_title')),
      el(doc, 'span', `grp-quality q-${m.metrics_quality || 'unknown'}`, qualityLabel(m.metrics_quality)));
    const createdStr = m.created_at != null ? formatDateTime(m.created_at) + (m.created_at_source === 'first_event' ? tr('group.drawer.first_event') : '') : '—';
    const queueStr = m.queue_sec != null ? formatDurationZh(m.queue_sec) + (m.queue_pending ? tr('group.drawer.queue_pending') : '') : '—';
    const blockedStr = m.blocked_sec != null ? formatDurationZh(m.blocked_sec) + (m.blocked_ratio != null ? tr('group.drawer.blocked_ratio', { pct: Math.round(m.blocked_ratio * 100) }) : '') : '—';
    const leadStr = m.lead_sec != null ? formatDurationZh(m.lead_sec) : (m.elapsed_sec != null ? tr('group.drawer.not_closed', { dur: formatDurationZh(m.elapsed_sec) }) : '—');
    const dl = el(doc, 'dl', 'grp-metrics-dl');
    for (const [k, v] of [
      [tr('group.drawer.dt_created'), createdStr], [tr('group.drawer.dt_started'), formatDateTime(m.started_at)], [tr('group.drawer.dt_closed'), formatDateTime(m.closed_at)],
      [tr('group.drawer.dt_queue'), queueStr], [tr('group.drawer.dt_run'), formatDurationZh(m.active_run_sec)], [tr('group.drawer.dt_blocked'), blockedStr],
      [tr('group.drawer.dt_dwell'), formatDurationZh(m.stage_dwell_sec)], [tr('group.drawer.dt_lead'), leadStr], [tr('group.drawer.dt_stale'), formatDurationZh(m.stale_sec)],
      [tr('group.drawer.dt_rounds'), tr('group.drawer.rounds_val', { dispatches: m.dispatch_count || 0, reviews: m.review_rounds || 0, handoffs: m.handoff_count || 0 })],
      [tr('group.drawer.dt_harness'), m.last_harness || tr('group.drawer.unrecorded')],
    ]) dl.append(el(doc, 'dt', null, k), el(doc, 'dd', null, v));
    metricsCard.append(top, dl);
    if (m.metrics_quality === 'unknown' || m.metrics_quality === 'partial' || m.active_run_sec == null) {
      metricsCard.append(el(doc, 'p', 'grp-drawer-muted', tr('group.drawer.dash_note')));
    }
  }
  return { groupCard, metricsCard };
}

// Client-side validation mirroring src/tt/groups.py.
export function validateGroupForm(values) {
  const errs = {}, norm = s => String(s ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const id = String(values.id ?? '').trim(), project = String(values.project ?? '').trim(), title = String(values.title ?? '').trim();
  const refined_spec = norm(values.refined_spec), original_quote = norm(values.original_quote), split_criteria = norm(values.split_criteria);
  const priority = Number(values.priority ?? 2);
  if (!id) errs.id = tr('group.form.err_id_req');
  else if (!GROUP_ID_RE.test(id)) errs.id = tr('group.form.err_id_fmt');
  else if (RESERVED_IDS.has(id.toLowerCase())) errs.id = tr('group.form.err_id_reserved');
  if (!project) errs.project = tr('group.form.err_proj_req');
  else if (!PROJECT_RE.test(project)) errs.project = tr('group.form.err_proj_fmt');
  if (!title) errs.title = tr('group.form.err_title_req');
  else if (title.length > 120) errs.title = tr('group.form.err_title_len');
  else if (CONTROL_RE.test(title)) errs.title = tr('group.form.err_title_ctrl');
  if (refined_spec.length > 32768 || MULTILINE_CTRL_RE.test(refined_spec)) errs.refined_spec = tr('group.form.err_spec');
  if (original_quote.length > 32768 || MULTILINE_CTRL_RE.test(original_quote)) errs.original_quote = tr('group.form.err_quote');
  if (split_criteria.length > 8192 || MULTILINE_CTRL_RE.test(split_criteria)) errs.split_criteria = tr('group.form.err_criteria');
  return {
    ok: Object.keys(errs).length === 0, fieldErrors: errs,
    normalized: { id, project, title, priority: Number.isInteger(priority) && priority >= 0 && priority <= 3 ? priority : 2, refined_spec, original_quote, split_criteria },
  };
}

const newRequestId = () => (globalThis.crypto && globalThis.crypto.randomUUID
  ? globalThis.crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => Math.floor(Math.random() * 16).toString(16)));

// Create / Promote group dialog (POST /api/groups).
export function createGroupModal({ dialogEl, apiPost, onCreated = () => {}, onNotice = () => {} }) {
  const doc = dialogEl.ownerDocument;
  let opener = null, dirty = false, busy = false, requestId = null, initialTasks = [], promoteMode = false;
  const inputs = {}, errors = {}, fieldCaptions = {};

  dialogEl.classList.add('tt-dialog', 'grp-dialog');
  const heading = el(doc, 'h2', null, tr('group.form.title_new'));
  heading.id = 'grpDialogTitle';
  dialogEl.setAttribute('aria-labelledby', heading.id);
  const form = el(doc, 'form', 'tt-form');
  form.noValidate = true;
  const banner = el(doc, 'p', 'tt-form-banner');
  banner.setAttribute('role', 'alert');
  banner.hidden = true;
  const attachNote = el(doc, 'p', 'grp-attach-note');
  attachNote.hidden = true;
  form.append(banner, attachNote);

  const FIELD_DEFS = [
    ['id', 'group.form.id_label', 'input', 'group.form.id_hint', true],
    ['project', 'group.form.project_label', 'input', 'group.form.project_hint', true],
    ['title', 'group.form.title_label', 'input', 'group.form.title_hint', true],
    ['priority', 'group.form.priority_label', 'select', '', false],
    ['refined_spec', 'group.form.spec_label', 'textarea', 'group.form.spec_hint', false],
    ['original_quote', 'group.form.quote_label', 'textarea', 'group.form.quote_hint', false],
    ['split_criteria', 'group.form.criteria_label', 'textarea', 'group.form.criteria_hint', false],
  ];

  for (const [name, labelKey, kind, hintKey, required] of FIELD_DEFS) {
    const wrap = el(doc, 'label', 'tt-field');
    const cap = el(doc, 'span', 'tt-field-label', tr(labelKey));
    wrap.append(cap);
    const ctrl = el(doc, kind);
    if (kind === 'select') {
      PRIO_LABEL.forEach((_, idx) => { const opt = el(doc, 'option', null, priorityLabel(idx)); opt.value = String(idx); ctrl.append(opt); });
      ctrl.value = '2';
    } else {
      ctrl.placeholder = hintKey ? tr(hintKey) : '';
      ctrl.autocomplete = 'off';
      if (kind === 'textarea') ctrl.rows = name === 'split_criteria' ? 2 : 3;
      if (name === 'project') ctrl.setAttribute('list', 'projects');
    }
    ctrl.name = name;
    if (required) ctrl.required = true;
    const err = el(doc, 'span', 'tt-field-error');
    err.id = `grpErr-${name}`;
    err.setAttribute('aria-live', 'polite');
    ctrl.setAttribute('aria-describedby', err.id);
    ctrl.addEventListener('input', () => { dirty = true; check(false); });
    wrap.append(ctrl, err);
    form.append(wrap);
    inputs[name] = ctrl;
    errors[name] = err;
    fieldCaptions[name] = { cap, labelKey, hintKey, kind };
  }

  const actions = el(doc, 'div', 'tt-actions');
  const cancel = btn(doc, 'tt-btn', tr('group.form.cancel'), () => api.close());
  const submit = el(doc, 'button', 'tt-btn tt-primary', tr('group.form.submit_new'));
  submit.type = 'submit';
  actions.append(cancel, submit);
  form.append(actions);
  dialogEl.replaceChildren(heading, form);

  function syncLabels() {
    heading.textContent = tr(promoteMode ? 'group.form.title_promote' : 'group.form.title_new');
    submit.textContent = tr(promoteMode ? 'group.form.submit_promote' : 'group.form.submit_new');
    cancel.textContent = tr('group.form.cancel');
    for (const [name, meta] of Object.entries(fieldCaptions)) {
      meta.cap.textContent = tr(meta.labelKey);
      if (meta.kind === 'select') {
        [...inputs[name].options].forEach((opt, idx) => { opt.textContent = priorityLabel(idx); });
      } else if (meta.hintKey) {
        inputs[name].placeholder = tr(meta.hintKey);
      }
    }
    if (initialTasks.length) {
      const sep = getLang() === 'en' ? ', ' : '、';
      const preview = initialTasks.slice(0, 5).map(x => x.task_id).join(sep)
        + (initialTasks.length > 5 ? tr('group.form.attach_more', { n: initialTasks.length }) : '');
      attachNote.textContent = tr('group.form.attach_note', { n: initialTasks.length, preview });
    }
    check(false);
  }

  const showBanner = msg => { banner.textContent = msg || ''; banner.hidden = !msg; };
  function check(showAll) {
    const res = validateGroupForm(Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.value])));
    for (const [name, err] of Object.entries(errors)) {
      const msg = (showAll || String(inputs[name].value || '') !== '') ? res.fieldErrors[name] || '' : '';
      err.textContent = msg;
      inputs[name].setAttribute('aria-invalid', msg ? 'true' : 'false');
    }
    submit.disabled = busy;
    return res;
  }

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const res = check(true);
    if (!res.ok || busy) { const first = Object.keys(res.fieldErrors)[0]; if (first) inputs[first].focus(); return; }
    busy = true;
    submit.disabled = true;
    showBanner('');
    try {
      const created = await apiPost('/api/groups', {
        request_id: requestId, ...res.normalized,
        ...(initialTasks.length ? { initial_tasks: initialTasks } : {}),
      });
      dirty = false;
      api.close();
      onNotice(initialTasks.length
        ? tr('group.form.notice_promoted', { n: initialTasks.length })
        : tr('group.form.notice_created', { title: created.title }));
      onCreated(created);
    } catch (err) {
      if (err && err.code === 'group_exists') errors.id.textContent = tr('group.form.err_id_exists');
      showBanner((err && err.message) || tr('group.form.err_failed'));
      if (err && err.code === 'request_reused') requestId = newRequestId();
    } finally { busy = false; submit.disabled = false; }
  });
  dialogEl.addEventListener('close', () => {
    const target = opener && !opener.isConnected && opener.id ? doc.getElementById(opener.id) : opener;
    if (target && typeof target.focus === 'function') target.focus();
    opener = null;
  });

  const api = {
    open({ promote = null, defaultProject = '', trigger = null } = {}) {
      opener = trigger || doc.activeElement;
      requestId = newRequestId();
      dirty = busy = false;
      promoteMode = Boolean(promote);
      showBanner('');
      initialTasks = promote ? (promote.tasks || []).map((t, i) => ({
        task_id: t.id, pr_order: t.pr_order || (i + 1) * 10, allow_cross_project: t.project !== promote.project,
      })) : [];
      const vals = promote
        ? { id: promote.suggested_id || promote.id || '', project: promote.project || '', title: promote.title || '', priority: '2' }
        : { project: defaultProject || '', priority: '2' };
      for (const [k, ctrl] of Object.entries(inputs)) { ctrl.value = vals[k] ?? ''; ctrl.setAttribute('aria-invalid', 'false'); }
      for (const err of Object.values(errors)) err.textContent = '';
      syncLabels();
      if (initialTasks.length) {
        attachNote.hidden = false;
      } else { attachNote.textContent = ''; attachNote.hidden = true; }
      submit.disabled = false;
      if (!dialogEl.open) dialogEl.showModal();
      (promote ? inputs.title : inputs.id).focus();
    },
    rerender: syncLabels,
    close() { if (dialogEl.open) dialogEl.close(); dirty = false; },
    isOpen: () => Boolean(dialogEl.open),
    isDirty: () => dirty,
  };
  return api;
}
