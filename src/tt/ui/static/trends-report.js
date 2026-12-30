// Single-source-of-truth Development Trends & Project PR Report component
// plus shared split-PR requirement-group helpers.
// Used identically by standalone `?view=trends` and Boss Office `/?view=office`.
// Pure native ES Module: strict DOM APIs + createElementNS + textContent only.
// Zero external CDN dependencies, zero Unicode So emoji, zero native <select>.

import {
  formatCompletionLabel,
  formatPrOrderLabel,
  parsePrOrderNum as parseReqOrderNum,
  selectRequirementMembers,
} from './requirement-view.js';
import { captureScrollState } from './scroll-guard.js';
import { getLang, localizeApiError, stageLabel, stateLabel, t as tr } from './i18n.js';

const TRENDS_VOLATILE_KEY = /^(?:generated_at|data_rev|now)$/;

export function trendsDataFingerprint(data) {
  if (!data || typeof data !== 'object') return '';
  return JSON.stringify(data, (k, v) => (TRENDS_VOLATILE_KEY.test(k) ? undefined : v));
}

const SVG_NS = 'http://www.w3.org/2000/svg';

export const TREND_WINDOWS = Object.freeze([
  Object.freeze({ value: 7, label: '近 7 天' }),
  Object.freeze({ value: 14, label: '近 14 天' }),
  Object.freeze({ value: 30, label: '近 30 天' }),
  Object.freeze({ value: 'all', label: '全部' }),
]);

const STATE_ZH = Object.freeze({
  draft: '草稿',
  waiting: '等待前置',
  ready: '可派工',
  claiming: '接手中',
  running: '執行中',
  saved: '已交接',
  review: '待審查',
  decision: '待拍板',
  blocked: '卡住',
  closed: '已交付',
});

const STAGE_ZH = Object.freeze({
  dispatch: '派工',
  spec: '規劃',
  dev: '開發',
  test: '測試',
  review: '審查',
  deploy: '部署',
  done: '交付',
});

const dtFmt = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Taipei',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function formatShortDate(sec) {
  if (sec == null || !Number.isFinite(Number(sec)) || Number(sec) <= 0) return '—';
  return dtFmt.format(new Date(Number(sec) * 1000)).replace('-', '/');
}

function el(doc, tag, cls, text) {
  const n = doc.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
}

function svgEl(doc, tag, attrs = {}) {
  const n = doc.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v != null) n.setAttribute(k, String(v));
  }
  return n;
}

function makeChevron(doc, cls = 'tr-chev') {
  const svg = svgEl(doc, 'svg', {
    class: cls,
    width: 14,
    height: 14,
    viewBox: '0 0 14 14',
    'aria-hidden': 'true',
    'shape-rendering': 'crispEdges',
  });
  svg.append(svgEl(doc, 'path', {
    d: 'M4 2h2v2H4zM6 4h2v2H6zM8 6h2v2H8zM6 8h2v2H6zM4 10h2v2H4z',
    fill: 'currentColor',
  }));
  return svg;
}

// ---------------------------------------------------------------------------
// Pure exported helpers (unit-tested in tests/ui/js/test_trends_report.mjs)
// ---------------------------------------------------------------------------

export function formatPrOrderBadge(prOrder, total = null) {
  return formatPrOrderLabel(prOrder, total);
}

export function parsePrOrderNum(prOrder) {
  return parseReqOrderNum(prOrder);
}

function trendStateLabel(st) {
  if (st === 'closed') return tr('trends.state.closed');
  if (getLang() !== 'en') return STATE_ZH[st] || st;
  return stateLabel(st);
}

export function formatDeltaBadge(deltaObj, { isRate = false } = {}) {
  if (!deltaObj || typeof deltaObj !== 'object' || deltaObj.previous == null) {
    return { text: tr('trends.delta.all_text'), tone: 'neutral', title: tr('trends.delta.all_title') };
  }
  const cur = Number(deltaObj.current) || 0;
  const prev = Number(deltaObj.previous) || 0;
  const diff = Number(deltaObj.delta ?? (cur - prev)) || 0;
  const pct = deltaObj.delta_pct;
  const fmtVal = (v) => (isRate ? Number(v).toFixed(1).replace(/\.0$/, '') : String(Math.round(v)));

  if (prev === 0) {
    if (cur === 0) {
      return { text: tr('trends.delta.zero_flat_text'), tone: 'flat', title: tr('trends.delta.zero_flat_title') };
    }
    return {
      text: tr('trends.delta.zero_up_text', { val: fmtVal(cur) }),
      tone: 'up',
      title: tr('trends.delta.zero_up_title', { val: fmtVal(cur) }),
    };
  }
  if (diff === 0) {
    return {
      text: tr('trends.delta.flat_text', { prev: fmtVal(prev) }),
      tone: 'flat',
      title: tr('trends.delta.flat_title', { prev: fmtVal(prev) }),
    };
  }
  const sign = diff > 0 ? '+' : '';
  const pctStr = typeof pct === 'number' && Number.isFinite(pct)
    ? ` (${sign}${Math.round(pct)}%)`
    : '';
  return {
    text: tr('trends.delta.change_text', { sign, diff: fmtVal(diff), pct: pctStr }),
    tone: diff > 0 ? 'up' : 'down',
    title: tr('trends.delta.change_title', { prev: fmtVal(prev) }),
  };
}

export function computeChartScale(series) {
  const list = Array.isArray(series) ? series : [];
  let maxVal = 0;
  for (const b of list) {
    const total = Number(b?.total_delivered) || 0;
    const pr = Number(b?.pr_count) || 0;
    const local = Number(b?.local_delivered) || 0;
    const v = Math.max(total, pr + local);
    if (v > maxVal) maxVal = v;
  }
  if (maxVal <= 0) {
    return { maxY: 4, yTicks: [0, 1, 2, 3, 4], xLabelStep: 1 };
  }
  // Pick a clean ceiling divisible by 4 ticks (e.g. 4, 8, 12, 20, 40, 100, 200...)
  const rawStep = maxVal / 4;
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const norm = rawStep / mag;
  let niceUnit = 1;
  if (norm <= 1) niceUnit = 1;
  else if (norm <= 2) niceUnit = 2;
  else if (norm <= 2.5) niceUnit = 2.5;
  else if (norm <= 5) niceUnit = 5;
  else niceUnit = 10;
  const step = Math.max(1, Math.ceil(niceUnit * mag));
  const maxY = step * 4;
  const yTicks = [0, step, step * 2, step * 3, maxY];

  const count = list.length;
  let xLabelStep = 1;
  if (count > 24) xLabelStep = 4;
  else if (count > 16) xLabelStep = 3;
  else if (count > 10) xLabelStep = 2;

  return { maxY, yTicks, xLabelStep };
}

export function computeTooltipPosition({
  anchorX,
  anchorY,
  containerW,
  containerH,
  tooltipW,
  tooltipH,
  pad = 10,
}) {
  const cw = Math.max(160, Number(containerW) || 320);
  const ch = Math.max(120, Number(containerH) || 240);
  const tw = Math.min(Math.max(120, Number(tooltipW) || 220), Math.max(120, cw - pad * 2));
  const th = Math.max(60, Number(tooltipH) || 110);
  const ax = Number(anchorX) || 0;
  const ay = Number(anchorY) || 0;

  let left = ax + 12;
  let placement = 'right';
  if (left + tw + pad > cw) {
    left = ax - tw - 12;
    placement = 'left';
  }
  left = Math.max(pad, Math.min(cw - tw - pad, left));

  let top = ay - th / 2;
  if (top < pad) top = pad;
  if (top + th + pad > ch) top = Math.max(pad, ch - th - pad);

  return { left: Math.round(left), top: Math.round(top), placement };
}

/**
 * Group tasks that belong to an original requirement (split children or formal group members)
 * into collapsible requirement groups, keeping standalone tasks separate.
 * Used by Board (`?view=board`) and Office Project Sidebar (`office-cards.js`).
 */
export function buildSplitGroupSummary(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const byId = new Map();
  for (const t of list) {
    if (t && t.id) byId.set(String(t.id), t);
  }
  const groupsById = new Map();
  const parentIdsReferenced = new Set();
  for (const t of list) {
    if (!t || typeof t !== 'object') continue;
    const gid = String(t.requirement?.id || t.group_id || '').trim();
    const pid = String(t.requirement?.parent_id ?? t.parent ?? '').trim();
    if (pid) parentIdsReferenced.add(pid);
    if (!gid) continue;
    let entry = groupsById.get(gid);
    if (!entry) {
      const parentTask = byId.get(pid) || byId.get(gid) || null;
      entry = {
        groupId: gid,
        title: String(t.requirement?.title || t.group_title || parentTask?.title || gid).trim(),
        project: String(t.project || parentTask?.project || '').trim(),
        parentTask,
        tasks: [],
      };
      groupsById.set(gid, entry);
    }
    entry.tasks.push(t);
  }

  const groups = [];
  for (const g of groupsById.values()) {
    const canonical = selectRequirementMembers(g.groupId, list);
    const members = canonical.length > 0 ? canonical : g.tasks;
    const closed = members.filter((t) => String(t.state || '').toLowerCase() === 'closed').length;
    const total = members.length;
    const prCount = new Set(members.map((t) => String(t.pr || '').trim()).filter(Boolean)).size;
    groups.push({
      ...g,
      tasks: members,
      closed,
      open: total - closed,
      total,
      prCount,
    });
  }
  groups.sort((a, b) => {
    if ((a.open > 0) !== (b.open > 0)) return a.open > 0 ? -1 : 1;
    const la = Math.max(...a.tasks.map((t) => Number(t.last_at || 0)), 0);
    const lb = Math.max(...b.tasks.map((t) => Number(t.last_at || 0)), 0);
    if (la !== lb) return lb - la;
    return a.groupId.localeCompare(b.groupId);
  });

  const groupedIds = new Set(groups.flatMap((g) => g.tasks.map((t) => String(t.id))));
  const standalone = list.filter((t) => {
    if (!t || !t.id) return false;
    const id = String(t.id);
    if (groupedIds.has(id)) return false;
    // If this row is itself a split parent/intermediate container of a visible group, omit duplicating it as standalone.
    const ownGid = String(t.requirement?.id || t.group_id || '').trim();
    if (parentIdsReferenced.has(id) && (groupsById.has(id) || (ownGid && groupsById.has(ownGid)))) return false;
    return true;
  });

  return { groups, standalone };
}

// ---------------------------------------------------------------------------
// Inline SVG Stacked Bar Trend Chart + Viewport-Safe Tooltip
// ---------------------------------------------------------------------------

function buildTrendChart(doc, data, { compact = false } = {}) {
  const series = Array.isArray(data?.series) ? data.series : [];
  const gran = data?.granularity === 'week' ? 'week' : 'day';
  const wrap = el(doc, 'section', 'tr-panel tr-chart-panel');
  wrap.dataset.role = 'trends-chart';

  const head = el(doc, 'div', 'tr-panel-head');
  const titleWrap = el(doc, 'div', 'tr-panel-title-wrap');
  titleWrap.append(
    el(doc, 'h3', 'tr-panel-title', tr(gran === 'week' ? 'trends.chart.title_week' : 'trends.chart.title_day')),
    el(doc, 'span', 'tr-panel-sub', tr(gran === 'week' ? 'trends.chart.sub_week' : 'trends.chart.sub_day')),
  );
  const legend = el(doc, 'div', 'tr-legend');
  const legPr = el(doc, 'span', 'tr-legend-item');
  legPr.append(el(doc, 'span', 'tr-swatch is-pr'), el(doc, 'span', null, tr('trends.chart.leg_pr')));
  const legLocal = el(doc, 'span', 'tr-legend-item');
  legLocal.append(el(doc, 'span', 'tr-swatch is-local'), el(doc, 'span', null, tr('trends.chart.leg_local')));
  legend.append(legPr, legLocal);
  head.append(titleWrap, legend);
  wrap.append(head);

  const stage = el(doc, 'div', 'tr-chart-stage');
  const tooltip = el(doc, 'div', 'tr-tooltip');
  tooltip.setAttribute('role', 'status');
  tooltip.hidden = true;

  if (series.length === 0) {
    stage.append(el(doc, 'p', 'tr-empty-note', tr('trends.chart.empty')));
    wrap.append(stage);
    return wrap;
  }

  const { maxY, yTicks, xLabelStep } = computeChartScale(series);
  const vbW = compact ? 760 : 960;
  const vbH = compact ? 186 : 206;
  const padL = 44;
  const padR = 16;
  const padT = 16;
  const padB = 34;
  const plotW = vbW - padL - padR;
  const plotH = vbH - padT - padB;
  const n = series.length;
  const slotW = plotW / Math.max(1, n);
  const barW = Math.max(6, Math.min(34, slotW * 0.62));

  const svg = svgEl(doc, 'svg', {
    class: 'tr-svg',
    viewBox: `0 0 ${vbW} ${vbH}`,
    role: 'img',
    'aria-label': tr('trends.chart.svg_aria'),
  });

  // Horizontal grid lines + Y-axis labels
  const gridG = svgEl(doc, 'g', { class: 'tr-grid-layer' });
  for (const tick of yTicks) {
    const ratio = maxY > 0 ? tick / maxY : 0;
    const y = padT + plotH - ratio * plotH;
    gridG.append(svgEl(doc, 'line', {
      x1: padL,
      y1: y.toFixed(1),
      x2: vbW - padR,
      y2: y.toFixed(1),
      class: tick === 0 ? 'tr-axis-base' : 'tr-grid-line',
    }));
    const lbl = svgEl(doc, 'text', {
      x: padL - 8,
      y: (y + 4).toFixed(1),
      'text-anchor': 'end',
      class: 'tr-axis-text',
    });
    lbl.textContent = String(tick);
    gridG.append(lbl);
  }
  svg.append(gridG);

  // Stacked bars + focusable hover columns
  const barsG = svgEl(doc, 'g', { class: 'tr-bars-layer' });
  const xLabelsG = svgEl(doc, 'g', { class: 'tr-xlabels-layer' });
  const hitCols = [];

  const renderTooltipContent = (bucket) => {
    tooltip.replaceChildren();
    const dateRange = bucket.end_date && bucket.end_date !== bucket.date
      ? `${bucket.date} ~ ${bucket.end_date}`
      : bucket.date;
    tooltip.append(el(doc, 'div', 'tr-tip-date mono', dateRange));

    const stats = el(doc, 'div', 'tr-tip-stats');
    const rowPr = el(doc, 'div', 'tr-tip-row');
    rowPr.append(
      el(doc, 'span', 'tr-tip-lbl', tr('trends.tip.pr_dedup')),
      el(doc, 'strong', 'tr-tip-val is-pr mono', tr('trends.tip.pr_val', { n: bucket.pr_count || 0 })),
    );
    stats.append(rowPr);
    if ((bucket.pr_task_count || 0) > (bucket.pr_count || 0)) {
      const rowPrTask = el(doc, 'div', 'tr-tip-row is-sub');
      rowPrTask.append(
        el(doc, 'span', 'tr-tip-lbl', tr('trends.tip.pr_tasks')),
        el(doc, 'span', 'tr-tip-val mono', tr('trends.tip.count_unit', { n: bucket.pr_task_count })),
      );
      stats.append(rowPrTask);
    }
    const rowLocal = el(doc, 'div', 'tr-tip-row');
    rowLocal.append(
      el(doc, 'span', 'tr-tip-lbl', tr('trends.tip.no_pr')),
      el(doc, 'strong', 'tr-tip-val mono', tr('trends.tip.count_unit', { n: bucket.local_delivered || 0 })),
    );
    const rowTot = el(doc, 'div', 'tr-tip-row is-total');
    rowTot.append(
      el(doc, 'span', 'tr-tip-lbl', tr('trends.tip.total')),
      el(doc, 'strong', 'tr-tip-val mono', tr('trends.tip.count_unit', { n: bucket.total_delivered || 0 })),
    );
    stats.append(rowLocal, rowTot);
    tooltip.append(stats);

    const tops = Array.isArray(bucket.top_projects) ? bucket.top_projects : [];
    if (tops.length > 0) {
      const projWrap = el(doc, 'div', 'tr-tip-projs');
      projWrap.append(el(doc, 'div', 'tr-tip-sec', tr('trends.tip.top_projs')));
      for (const tp of tops.slice(0, 4)) {
        const prow = el(doc, 'div', 'tr-tip-proj');
        const prPart = tp.pr_count > 0 ? `${tp.pr_count} PR · ` : '';
        prow.append(
          el(doc, 'span', 'tr-tip-pname', tp.project),
          el(doc, 'span', 'tr-tip-pnum mono', `${prPart}${tr('trends.tip.count_unit', { n: tp.delivered_tasks })}`),
        );
        projWrap.append(prow);
      }
      tooltip.append(projWrap);
    }
  };

  let activeIdx = -1;
  const showTip = (idx, cxRatio, topRatio) => {
    const bucket = series[idx];
    if (!bucket) return;
    if (activeIdx >= 0 && hitCols[activeIdx]) hitCols[activeIdx].classList.remove('is-active');
    activeIdx = idx;
    if (hitCols[idx]) hitCols[idx].classList.add('is-active');
    renderTooltipContent(bucket);
    tooltip.hidden = false;
    const cw = stage.clientWidth || vbW;
    const ch = stage.clientHeight || vbH;
    const tw = tooltip.offsetWidth || 228;
    const th = tooltip.offsetHeight || 132;
    const pos = computeTooltipPosition({
      anchorX: cxRatio * cw,
      anchorY: topRatio * ch,
      containerW: cw,
      containerH: ch,
      tooltipW: tw,
      tooltipH: th,
    });
    tooltip.style.left = `${pos.left}px`;
    tooltip.style.top = `${pos.top}px`;
  };

  const hideTip = () => {
    if (activeIdx >= 0 && hitCols[activeIdx]) hitCols[activeIdx].classList.remove('is-active');
    activeIdx = -1;
    tooltip.hidden = true;
  };

  series.forEach((b, idx) => {
    const slotX = padL + idx * slotW;
    const cx = slotX + slotW / 2;
    const barX = cx - barW / 2;
    const prTasks = Number(b.pr_task_count ?? b.pr_count) || 0;
    const localCnt = Number(b.local_delivered) || 0;
    const totalCnt = Number(b.total_delivered) || (prTasks + localCnt);

    const colG = svgEl(doc, 'g', {
      class: 'tr-bar-col',
      tabindex: '0',
      role: 'button',
      'aria-label': tr('trends.bar.aria', { date: b.date, pr: b.pr_count || 0, local: localCnt, total: totalCnt }),
      'data-bucket-date': b.date,
    });

    // Subtle full-height hover band
    colG.append(svgEl(doc, 'rect', {
      x: slotX.toFixed(1),
      y: padT,
      width: Math.max(1, slotW).toFixed(1),
      height: plotH,
      class: 'tr-bar-hit',
    }));

    const totalH = maxY > 0 ? (totalCnt / maxY) * plotH : 0;
    const prH = maxY > 0 ? (prTasks / maxY) * plotH : 0;
    const localH = Math.max(0, totalH - prH);

    // Local (no-PR) deliveries on top of PR segment
    if (localCnt > 0) {
      const drawH = Math.max(2, localH);
      const yTop = padT + plotH - prH - drawH;
      colG.append(svgEl(doc, 'rect', {
        x: barX.toFixed(1),
        y: Math.max(padT, yTop).toFixed(1),
        width: barW.toFixed(1),
        height: drawH.toFixed(1),
        class: 'tr-bar-seg is-local',
      }));
    }

    // PR-bearing deliveries at bottom (anchored to baseline for instant comparison)
    if (prTasks > 0) {
      const drawH = Math.max(2, prH);
      const yPr = padT + plotH - drawH;
      colG.append(svgEl(doc, 'rect', {
        x: barX.toFixed(1),
        y: yPr.toFixed(1),
        width: barW.toFixed(1),
        height: drawH.toFixed(1),
        class: 'tr-bar-seg is-pr',
      }));
    }

    // Value label above non-zero bars when few buckets
    if (totalCnt > 0 && n <= 16) {
      const yTop = padT + plotH - totalH;
      const valText = svgEl(doc, 'text', {
        x: cx.toFixed(1),
        y: Math.max(padT + 9, yTop - 4).toFixed(1),
        'text-anchor': 'middle',
        class: 'tr-bar-val',
      });
      valText.textContent = String(totalCnt);
      colG.append(valText);
    }

    const cxRatio = cx / vbW;
    const topRatio = Math.max(0.15, (padT + plotH - totalH) / vbH);
    colG.addEventListener('mouseenter', () => showTip(idx, cxRatio, topRatio));
    colG.addEventListener('focus', () => showTip(idx, cxRatio, topRatio));
    colG.addEventListener('mouseleave', hideTip);
    colG.addEventListener('blur', hideTip);
    colG.addEventListener('click', () => showTip(idx, cxRatio, topRatio));

    hitCols.push(colG);
    barsG.append(colG);

    // X-axis tick label (always include first & last)
    const showLbl = idx === 0 || idx === n - 1 || idx % xLabelStep === 0;
    if (showLbl) {
      const xl = svgEl(doc, 'text', {
        x: cx.toFixed(1),
        y: vbH - 10,
        'text-anchor': 'middle',
        class: 'tr-axis-text tr-axis-x',
      });
      xl.textContent = b.label || String(b.date || '').slice(5);
      xLabelsG.append(xl);
    }
  });

  svg.append(barsG, xLabelsG);
  stage.append(svg, tooltip);
  stage.addEventListener('mouseleave', hideTip);
  wrap.append(stage);
  return wrap;
}

// ---------------------------------------------------------------------------
// Expandable Project PR Comparison & Original Requirement -> Split PR Tree
// ---------------------------------------------------------------------------

function buildSplitGroupBox(doc, group, uiState, handlers) {
  const expanded = uiState.expandedGroups.has(group.group_id);
  const box = el(doc, 'div', `tr-group-box${expanded ? ' is-open' : ''}`);
  box.dataset.trendGroup = group.group_id;

  const prog = group.progress || { total: 0, closed: 0, open: 0, pr_count: 0 };
  const pct = prog.total > 0 ? Math.round((prog.closed / prog.total) * 100) : 0;

  const toggle = el(doc, 'button', 'tr-group-toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(expanded));
  toggle.addEventListener('click', () => {
    if (handlers.onToggleGroup) handlers.onToggleGroup(group.group_id);
  });

  const left = el(doc, 'div', 'tr-group-head-left');
  left.append(
    makeChevron(doc, 'tr-chev'),
    el(doc, 'span', 'tr-group-tag', tr(group.source === 'formal' ? 'trends.group.formal' : 'trends.group.split')),
    el(doc, 'strong', 'tr-group-title', group.title || group.group_id),
  );

  const right = el(doc, 'div', 'tr-group-head-right');
  const miniBar = el(doc, 'span', 'tr-mini-bar');
  const miniFill = el(doc, 'span', 'tr-mini-bar-fill');
  miniFill.style.width = `${pct}%`;
  miniBar.append(miniFill);
  const progBase = formatCompletionLabel(prog.closed, prog.total) || tr('req.completed', { done: prog.closed, total: prog.total });
  const progLabel = progBase + (prog.pr_count > 0 ? ` · ${prog.pr_count} PR` : '');
  right.append(miniBar, el(doc, 'span', 'tr-group-prog mono', progLabel));

  toggle.append(left, right);
  box.append(toggle);

  if (expanded) {
    const list = el(doc, 'ul', 'tr-pr-list');
    const totalInGroup = (group.tasks || []).length;
    for (let idx = 0; idx < totalInGroup; idx += 1) {
      const item = group.tasks[idx];
      const li = el(doc, 'li', `tr-pr-item${item.state === 'closed' ? ' is-closed' : ''}`);
      li.dataset.taskId = item.id;
      const rowTop = el(doc, 'div', 'tr-pr-row');
      const rowLeft = el(doc, 'div', 'tr-pr-left');
      const ordBadge = item.requirement
        ? formatPrOrderLabel(item)
        : (group.source === 'formal' ? formatPrOrderLabel(idx + 1, totalInGroup) : formatPrOrderBadge(item.pr_order, totalInGroup));
      if (ordBadge) rowLeft.append(el(doc, 'span', 'tr-pr-order mono', ordBadge));
      if (item.pr) rowLeft.append(el(doc, 'span', 'tr-pr-num mono', `#${item.pr}`));

      const titleNode = handlers.onOpenTask
        ? el(doc, 'button', 'tr-pr-link', item.title || item.id)
        : el(doc, 'span', 'tr-pr-title', item.title || item.id);
      if (titleNode.tagName === 'BUTTON') {
        titleNode.type = 'button';
        titleNode.addEventListener('click', () => handlers.onOpenTask(item.id));
      }
      rowLeft.append(titleNode);

      const rowRight = el(doc, 'div', 'tr-pr-right');
      if (item.merge_sha) rowRight.append(el(doc, 'span', 'tr-sha mono', item.merge_sha));
      if (item.stage && item.state !== 'closed') {
        rowRight.append(el(doc, 'span', `tr-stage is-${item.stage}`, stageLabel(item.stage) || STAGE_ZH[item.stage] || item.stage));
      }
      rowRight.append(
        el(doc, 'span', `tr-state is-${item.state}`, trendStateLabel(item.state)),
        el(doc, 'span', 'tr-pr-time mono', formatShortDate(item.updated_at)),
      );
      rowTop.append(rowLeft, rowRight);
      li.append(rowTop);

      if (item.split_rationale) {
        const rat = el(doc, 'p', 'tr-pr-rationale');
        rat.append(el(doc, 'span', 'tr-pr-rat-lbl', tr('board.split_rationale_prefix')), el(doc, 'span', null, item.split_rationale));
        li.append(rat);
      }
      list.append(li);
    }
    box.append(list);
  }
  return box;
}

function buildProjectsTable(doc, data, uiState, handlers) {
  const projects = Array.isArray(data?.projects) ? data.projects : [];
  const wrap = el(doc, 'section', 'tr-panel tr-projects-panel');
  wrap.dataset.role = 'trends-projects';

  const head = el(doc, 'div', 'tr-panel-head');
  const titleWrap = el(doc, 'div', 'tr-panel-title-wrap');
  titleWrap.append(
    el(doc, 'h3', 'tr-panel-title', tr('trends.projects.title')),
    el(doc, 'span', 'tr-panel-sub', tr('trends.projects.sub')),
  );
  head.append(titleWrap, el(doc, 'span', 'tr-count-badge mono', tr('trends.projects.count', { n: projects.length })));
  wrap.append(head);

  if (projects.length === 0) {
    wrap.append(el(doc, 'p', 'tr-empty-note', tr('trends.projects.empty')));
    return wrap;
  }

  let maxBarTotal = 1;
  for (const p of projects) {
    const v = Math.max(Number(p.delivered_tasks) || 0, (Number(p.pr_count) || 0) + (Number(p.local_delivered_tasks) || 0));
    if (v > maxBarTotal) maxBarTotal = v;
  }

  const list = el(doc, 'div', 'tr-proj-list');
  const hdr = el(doc, 'div', 'tr-proj-hdr');
  hdr.setAttribute('aria-hidden', 'true');
  hdr.append(
    el(doc, 'span', null, tr('trends.projects.col_project')),
    el(doc, 'span', null, tr('trends.projects.col_output')),
    el(doc, 'span', 'tr-col-num', tr('trends.projects.col_pr')),
    el(doc, 'span', 'tr-col-num', tr('trends.projects.col_done')),
    el(doc, 'span', 'tr-col-num', tr('trends.projects.col_wip')),
    el(doc, 'span', 'tr-col-num', tr('trends.projects.col_last')),
  );
  list.append(hdr);

  for (const p of projects) {
    const isOpen = uiState.expandedProjects.has(p.project);
    const rowCard = el(doc, 'article', `tr-proj-card${isOpen ? ' is-open' : ''}`);
    rowCard.dataset.trendProject = p.project;

    const btn = el(doc, 'button', 'tr-proj-row');
    btn.type = 'button';
    btn.setAttribute('aria-expanded', String(isOpen));
    btn.addEventListener('click', () => {
      if (handlers.onToggleProject) handlers.onToggleProject(p.project);
    });

    const nameCell = el(doc, 'div', 'tr-proj-name-cell');
    nameCell.append(makeChevron(doc, 'tr-chev'));
    const nameStack = el(doc, 'div', 'tr-proj-name-stack');
    const mainName = p.label && p.label !== p.project ? p.label : p.project;
    nameStack.append(el(doc, 'strong', 'tr-proj-name', mainName));
    if (p.label && p.label !== p.project) {
      nameStack.append(el(doc, 'span', 'tr-proj-slug mono', p.project));
    }
    if ((p.groups || []).length > 0) {
      nameStack.append(el(doc, 'span', 'tr-proj-grp-pill mono', tr('trends.projects.groups_pill', { n: p.groups.length })));
    }
    nameCell.append(nameStack);

    // Dual-segment horizontal bar
    const barCell = el(doc, 'div', 'tr-hbar-cell');
    const track = el(doc, 'span', 'tr-hbar-track');
    const prTasksApprox = Math.max(Number(p.pr_count) || 0, (Number(p.delivered_tasks) || 0) - (Number(p.local_delivered_tasks) || 0));
    const localVal = Number(p.local_delivered_tasks) || 0;
    const prPct = prTasksApprox > 0 ? Math.max(2, (prTasksApprox / maxBarTotal) * 100) : 0;
    const localPct = localVal > 0 ? Math.max(2, (localVal / maxBarTotal) * 100) : 0;
    const scaleDown = (prPct + localPct) > 100 ? (100 / (prPct + localPct)) : 1;
    if (prPct > 0) {
      const segPr = el(doc, 'span', 'tr-hbar-seg is-pr');
      segPr.style.width = `${(prPct * scaleDown).toFixed(1)}%`;
      track.append(segPr);
    }
    if (localPct > 0) {
      const segLoc = el(doc, 'span', 'tr-hbar-seg is-local');
      segLoc.style.width = `${(localPct * scaleDown).toFixed(1)}%`;
      track.append(segLoc);
    }
    barCell.append(track);

    const prCell = el(doc, 'div', `tr-col-num tr-pr-cell mono${p.pr_count > 0 ? ' has-pr' : ''}`, String(p.pr_count || 0));
    const delivCell = el(doc, 'div', 'tr-col-num mono');
    delivCell.append(el(doc, 'strong', null, String(p.delivered_tasks || 0)));
    if ((p.local_delivered_tasks || 0) > 0 && (p.pr_count || 0) > 0) {
      delivCell.append(el(doc, 'small', 'tr-sub-num', tr('trends.projects.incl_local', { n: p.local_delivered_tasks })));
    } else if ((p.local_delivered_tasks || 0) > 0) {
      delivCell.append(el(doc, 'small', 'tr-sub-num', tr('trends.projects.local_only')));
    }

    const wipCell = el(doc, 'div', 'tr-col-num tr-wip-cell mono');
    wipCell.append(
      el(doc, 'span', p.in_progress_count > 0 ? 'tr-wip-on' : 'tr-wip-zero', String(p.in_progress_count || 0)),
      el(doc, 'span', 'tr-wip-sep', ' / '),
      el(doc, 'span', p.decision_count > 0 ? 'tr-wip-dec' : 'tr-wip-zero', String(p.decision_count || 0)),
    );

    const lastCell = el(doc, 'div', 'tr-col-num tr-last-cell mono', formatShortDate(p.last_delivered_at));

    btn.append(nameCell, barCell, prCell, delivCell, wipCell, lastCell);
    rowCard.append(btn);

    if (isOpen) {
      const detail = el(doc, 'div', 'tr-proj-detail');
      detail.dataset.role = 'project-detail';
      const groups = Array.isArray(p.groups) ? p.groups : [];
      const standalone = Array.isArray(p.standalone_tasks) ? p.standalone_tasks : [];

      if (groups.length > 0) {
        const gSec = el(doc, 'div', 'tr-detail-section');
        gSec.append(el(doc, 'h4', 'tr-detail-head', tr('trends.projects.detail_groups', { n: groups.length })));
        for (const g of groups) {
          gSec.append(buildSplitGroupBox(doc, g, uiState, handlers));
        }
        detail.append(gSec);
      }

      if (standalone.length > 0) {
        const sSec = el(doc, 'div', 'tr-detail-section');
        const totalStand = Number(p.standalone_total) || standalone.length;
        const capNote = totalStand > standalone.length
          ? tr('trends.projects.standalone_cap', { shown: standalone.length, total: totalStand })
          : tr('trends.projects.standalone_count', { total: totalStand });
        sSec.append(el(doc, 'h4', 'tr-detail-head', tr('trends.projects.detail_standalone', { note: capNote })));
        const sList = el(doc, 'ul', 'tr-pr-list is-standalone');
        for (const item of standalone) {
          const li = el(doc, 'li', `tr-pr-item${item.state === 'closed' ? ' is-closed' : ''}`);
          li.dataset.taskId = item.id;
          const rowTop = el(doc, 'div', 'tr-pr-row');
          const rowLeft = el(doc, 'div', 'tr-pr-left');
          if (item.pr) rowLeft.append(el(doc, 'span', 'tr-pr-num mono', `#${item.pr}`));
          else rowLeft.append(el(doc, 'span', 'tr-local-tag', tr('trends.projects.local_tag')));
          const titleNode = handlers.onOpenTask
            ? el(doc, 'button', 'tr-pr-link', item.title || item.id)
            : el(doc, 'span', 'tr-pr-title', item.title || item.id);
          if (titleNode.tagName === 'BUTTON') {
            titleNode.type = 'button';
            titleNode.addEventListener('click', () => handlers.onOpenTask(item.id));
          }
          rowLeft.append(titleNode);
          const rowRight = el(doc, 'div', 'tr-pr-right');
          if (item.merge_sha) rowRight.append(el(doc, 'span', 'tr-sha mono', item.merge_sha));
          rowRight.append(
            el(doc, 'span', `tr-state is-${item.state}`, trendStateLabel(item.state)),
            el(doc, 'span', 'tr-pr-time mono', formatShortDate(item.updated_at)),
          );
          rowTop.append(rowLeft, rowRight);
          li.append(rowTop);
          sList.append(li);
        }
        sSec.append(sList);
        detail.append(sSec);
      }

      if (groups.length === 0 && standalone.length === 0) {
        detail.append(el(doc, 'p', 'tr-empty-note', tr('trends.projects.detail_empty')));
      }
      rowCard.append(detail);
    }

    list.append(rowCard);
  }

  wrap.append(list);
  return wrap;
}

// ---------------------------------------------------------------------------
// Main Declarative Renderer (shared by ?view=trends and /?view=office)
// ---------------------------------------------------------------------------

export function renderTrendsSkeleton(container) {
  if (!container) return;
  const doc = container.ownerDocument;
  const root = el(doc, 'div', 'tr-root tr-skeleton');
  root.append(el(doc, 'p', 'tr-loading-msg', tr('trends.loading')));
  container.replaceChildren(root);
}

export function renderTrendsError(container, onRetry, message = null) {
  if (!container) return;
  const doc = container.ownerDocument;
  const root = el(doc, 'div', 'tr-root tr-error-box');
  root.append(el(doc, 'p', 'tr-error-msg', message || tr('trends.error')));
  if (typeof onRetry === 'function') {
    const btn = el(doc, 'button', 'tr-btn', tr('trends.retry'));
    btn.type = 'button';
    btn.addEventListener('click', onRetry);
    root.append(btn);
  }
  container.replaceChildren(root);
}

export function renderTrendsReport(container, data, uiState = {}, handlers = {}) {
  if (!container) return;
  const doc = container.ownerDocument;
  const scrollAncestor = typeof container.closest === 'function'
    ? container.closest('.of-trends-wrap, .of-exec-grid, dialog, main')
    : null;
  const restoreScroll = captureScrollState([container, scrollAncestor, doc?.scrollingElement], {
    scope: container,
    includeDetails: true,
  });
  const compact = Boolean(uiState.compact);
  const state = {
    expandedProjects: uiState.expandedProjects instanceof Set ? uiState.expandedProjects : new Set(),
    expandedGroups: uiState.expandedGroups instanceof Set ? uiState.expandedGroups : new Set(),
    projectMenuOpen: Boolean(uiState.projectMenuOpen),
  };

  const root = el(doc, 'div', `tr-root${compact ? ' is-compact' : ''}`);
  root.dataset.role = 'trends-report';
  root.dataset.window = String(data?.window ?? '14');
  if (data?.project) root.dataset.project = data.project;

  // 1. Top Control Strip: Title + Segmented Window + Custom Project Filter (zero native <select>)
  const topBar = el(doc, 'div', 'tr-topbar');
  const headInfo = el(doc, 'div', 'tr-head-info');
  const methodNote = getLang() === 'en'
    ? tr('trends.methodology')
    : (data?.methodology || tr('trends.methodology'));
  headInfo.append(
    el(doc, compact ? 'h3' : 'h2', 'tr-title', data?.project ? tr('trends.title_project', { project: data.project }) : tr('trends.title')),
    el(doc, 'p', 'tr-method-note', methodNote),
  );

  const controls = el(doc, 'div', 'tr-controls');
  const winSeg = el(doc, 'div', 'tr-seg');
  winSeg.setAttribute('role', 'group');
  winSeg.setAttribute('aria-label', tr('trends.win_aria'));
  const curWin = String(data?.window ?? '14');
  for (const w of TREND_WINDOWS) {
    const active = curWin === String(w.value);
    const b = el(doc, 'button', `tr-seg-btn${active ? ' is-active' : ''}`, tr(`trends.win.${w.value}`));
    b.type = 'button';
    b.dataset.trendWindow = String(w.value);
    b.setAttribute('aria-pressed', String(active));
    b.addEventListener('click', () => {
      if (!active && handlers.onWindowChange) handlers.onWindowChange(w.value);
    });
    winSeg.append(b);
  }
  controls.append(winSeg);

  // Project Filter Popover Button (works cleanly in both standalone and Office with zero native <select>)
  const availProjs = Array.isArray(data?.available_projects) ? data.available_projects : [];
  const projFilterWrap = el(doc, 'div', 'tr-proj-filter');
  const curProj = data?.project || '';
  const curProjInfo = availProjs.find((p) => p.id.toLowerCase() === curProj.toLowerCase());
  const filterBtn = el(doc, 'button', `tr-filter-btn${curProj ? ' is-filtered' : ''}`);
  filterBtn.type = 'button';
  filterBtn.dataset.role = 'trends-project-filter';
  filterBtn.setAttribute('aria-haspopup', 'listbox');
  filterBtn.setAttribute('aria-expanded', String(state.projectMenuOpen));
  filterBtn.textContent = curProj ? tr('trends.filter_proj', { name: curProjInfo?.label || curProj }) : tr('trends.filter_all');
  filterBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (handlers.onToggleProjectMenu) handlers.onToggleProjectMenu(!state.projectMenuOpen);
  });
  projFilterWrap.append(filterBtn);

  if (state.projectMenuOpen) {
    const menu = el(doc, 'div', 'tr-filter-menu');
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-label', tr('trends.filter_menu_aria'));
    const addOpt = (id, labelText, subText) => {
      const isSel = id.toLowerCase() === curProj.toLowerCase();
      const opt = el(doc, 'button', `tr-filter-opt${isSel ? ' is-selected' : ''}`);
      opt.type = 'button';
      opt.setAttribute('role', 'option');
      opt.setAttribute('aria-selected', String(isSel));
      opt.dataset.projectOption = id;
      opt.append(el(doc, 'span', 'tr-filter-opt-name', labelText));
      if (subText) opt.append(el(doc, 'span', 'tr-filter-opt-meta mono', subText));
      opt.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (handlers.onProjectChange) handlers.onProjectChange(id || null);
      });
      menu.append(opt);
    };
    addOpt('', tr('trends.filter_all_opt'), tr('trends.filter_count', { n: availProjs.length }));
    for (const ap of availProjs) {
      const cntTxt = tr('trends.tip.count_unit', { n: ap.delivered_tasks });
      const meta = ap.pr_count > 0 ? `${ap.pr_count} PR · ${cntTxt}` : cntTxt;
      addOpt(ap.id, ap.label && ap.label !== ap.id ? `${ap.label} (${ap.id})` : ap.id, meta);
    }
    projFilterWrap.append(menu);
  }
  controls.append(projFilterWrap);

  if (typeof handlers.onRefresh === 'function') {
    const refBtn = el(doc, 'button', 'tr-btn', tr('trends.refresh'));
    refBtn.type = 'button';
    refBtn.dataset.action = 'trends-refresh';
    refBtn.addEventListener('click', handlers.onRefresh);
    controls.append(refBtn);
  }

  topBar.append(headInfo, controls);
  root.append(topBar);

  // 2. Five Core KPI Cards (numbers + honest sub-caption + period comparison badge)
  const s = data?.summary || {};
  const cmp = data?.comparison || null;
  const kpiGrid = el(doc, 'section', 'tr-kpis');
  kpiGrid.setAttribute('aria-label', tr('trends.kpis_aria'));

  const dailyDeliv = Number(s.daily_delivered_avg ?? 0).toFixed(1).replace(/\.0$/, '');
  const dailyPr = Number(s.daily_pr_avg ?? 0).toFixed(1).replace(/\.0$/, '');
  const kpiDefs = [
    {
      key: 'pr_count',
      label: tr('trends.kpi.pr_label'),
      val: String(s.pr_count ?? 0),
      sub: (s.pr_task_count ?? 0) > (s.pr_count ?? 0)
        ? tr('trends.kpi.pr_sub_tasks', { n: s.pr_task_count })
        : tr('trends.kpi.pr_sub_only'),
      delta: formatDeltaBadge(cmp?.pr_count),
      accent: true,
    },
    {
      key: 'delivered_tasks',
      label: tr('trends.kpi.delivered_label'),
      val: String(s.delivered_tasks ?? 0),
      sub: tr('trends.kpi.delivered_sub', { n: s.local_delivered_tasks ?? 0 }),
      delta: formatDeltaBadge(cmp?.delivered_tasks),
    },
    {
      key: 'active_projects',
      label: tr('trends.kpi.active_projs_label'),
      val: String(s.active_projects ?? 0),
      sub: tr('trends.kpi.active_projs_sub', { n: s.delivered_projects ?? 0 }),
      delta: formatDeltaBadge(cmp?.delivered_projects),
    },
    {
      key: 'daily_pace',
      label: tr('trends.kpi.pace_label'),
      val: tr('trends.kpi.pace_val', { val: dailyDeliv }),
      sub: tr('trends.kpi.pace_sub', { val: dailyPr }),
      delta: formatDeltaBadge(cmp?.daily_delivered_avg, { isRate: true }),
    },
    {
      key: 'wip_decision',
      label: tr('trends.kpi.wip_label'),
      val: `${s.in_progress_count ?? 0} / ${s.decision_count ?? 0}`,
      sub: (s.blocked_count ?? 0) > 0
        ? tr('trends.kpi.wip_sub_blocked', { open: s.open_tasks ?? 0, blocked: s.blocked_count })
        : tr('trends.kpi.wip_sub', { open: s.open_tasks ?? 0 }),
      delta: {
        text: (s.decision_count ?? 0) > 0 ? tr('trends.kpi.wip_dec_some', { n: s.decision_count }) : tr('trends.kpi.wip_dec_none'),
        tone: (s.decision_count ?? 0) > 0 ? 'warn' : 'neutral',
        title: tr('trends.kpi.wip_title'),
      },
    },
  ];

  for (const k of kpiDefs) {
    const card = el(doc, 'div', `tr-kpi${k.accent ? ' is-accent' : ''}`);
    card.dataset.kpi = k.key;
    card.append(
      el(doc, 'span', 'tr-kpi-label', k.label),
      el(doc, 'strong', 'tr-kpi-val mono', k.val),
      el(doc, 'span', 'tr-kpi-sub', k.sub),
    );
    const badge = el(doc, 'span', `tr-delta is-${k.delta.tone}`, k.delta.text);
    if (k.delta.title) badge.title = k.delta.title;
    card.append(badge);
    kpiGrid.append(card);
  }
  root.append(kpiGrid);

  // 3. Inline SVG Delivery Trend Chart
  root.append(buildTrendChart(doc, data, { compact }));

  // 4. Per-Project PR & Output Comparison + Expandable Original Requirement -> Split PR List
  root.append(buildProjectsTable(doc, data, state, handlers));

  container.replaceChildren(root);
  restoreScroll(container);
}

// ---------------------------------------------------------------------------
// Stateful Controller (mounted once by ?view=trends or Office Boss Deck)
// ---------------------------------------------------------------------------

export function createTrendsController({
  container,
  fetchTrends,
  onOpenTask = null,
  onFilterChange = null,
  compact = false,
  initialDays = 14,
  initialProject = null,
}) {
  let days = initialDays ?? 14;
  let project = initialProject || null;
  let data = null;
  let loadError = null;
  let lastDataSig = '';
  let reqSeq = 0;
  let projectMenuOpen = false;
  const expandedProjects = new Set();
  const expandedGroups = new Set();

  const formatLoadError = (errObj) => {
    if (!errObj) return tr('trends.error');
    if (errObj.code || errObj.status) {
      return localizeApiError(errObj.code, errObj.serverMessage, errObj.fallbackKey || 'trends.error', errObj.status);
    }
    return errObj.message || tr('trends.error');
  };

  const draw = () => {
    if (!container) return;
    if (!data) {
      if (loadError) {
        renderTrendsError(container, () => load(), formatLoadError(loadError));
        return;
      }
      renderTrendsSkeleton(container);
      return;
    }
    renderTrendsReport(container, data, {
      compact,
      expandedProjects,
      expandedGroups,
      projectMenuOpen,
    }, {
      onWindowChange(nextDays) {
        days = nextDays;
        projectMenuOpen = false;
        if (onFilterChange) onFilterChange({ days, project });
        load();
      },
      onProjectChange(nextProj) {
        project = nextProj || null;
        projectMenuOpen = false;
        if (project) expandedProjects.add(project);
        if (onFilterChange) onFilterChange({ days, project });
        load();
      },
      onToggleProjectMenu(open) {
        projectMenuOpen = Boolean(open);
        draw();
      },
      onToggleProject(projId) {
        if (expandedProjects.has(projId)) {
          expandedProjects.delete(projId);
        } else {
          expandedProjects.add(projId);
          // Auto-expand the first requirement group inside an expanded project for immediate clarity
          const found = (data?.projects || []).find((p) => p.project === projId);
          if (found && Array.isArray(found.groups) && found.groups.length > 0) {
            expandedGroups.add(found.groups[0].group_id);
          }
        }
        draw();
      },
      onToggleGroup(groupId) {
        if (expandedGroups.has(groupId)) expandedGroups.delete(groupId);
        else expandedGroups.add(groupId);
        draw();
      },
      onOpenTask,
      onRefresh: () => load({ silent: false }),
    });
  };

  async function load({ silent = false } = {}) {
    const seq = ++reqSeq;
    if (!data && !silent) {
      loadError = null;
      renderTrendsSkeleton(container);
    }
    try {
      const res = await fetchTrends({ days, project });
      if (seq !== reqSeq) return null;
      loadError = null;
      const nextSig = trendsDataFingerprint(res);
      if (silent && data && nextSig === lastDataSig) {
        data = res;
        return res;
      }
      data = res;
      lastDataSig = nextSig;
      if (project && res?.project) {
        project = res.project;
        expandedProjects.add(res.project);
      }
      draw();
      return res;
    } catch (err) {
      if (seq !== reqSeq) return null;
      if (!data) {
        loadError = {
          code: err?.code || '',
          serverMessage: err?.serverMessage ?? '',
          message: err?.message || '',
          status: Number.isInteger(err?.status) ? err.status : 0,
          fallbackKey: err?.fallbackKey || (Number.isInteger(err?.status) && err.status > 0 ? 'err.load_failed' : 'trends.error'),
        };
        renderTrendsError(container, () => load(), formatLoadError(loadError));
      }
      return null;
    }
  }

  function setFilters(next = {}) {
    let changed = false;
    if (next.days !== undefined && String(next.days) !== String(days)) {
      days = next.days;
      changed = true;
    }
    if (next.project !== undefined && (next.project || null) !== project) {
      project = next.project || null;
      changed = true;
    }
    if (changed || !data) return load();
    draw();
    return Promise.resolve(data);
  }

  function closeMenus() {
    if (!projectMenuOpen) return;
    projectMenuOpen = false;
    draw();
  }

  return {
    load,
    draw,
    setFilters,
    closeMenus,
    getState: () => ({ days, project, data }),
  };
}
