// Overview page: focus line, five clickable figures, project health matrix, attention list and
// completion bars, all built with createElement/textContent from GET /api/dashboard.

import { formatDuration, formatRelative, getLang, localizeAttentionReason, localizeBottleneckReason, t } from './i18n.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  warn: 'M7 2h2v2H7zM6 4h4v2H6zM5 6h6v2H5zM4 8h8v2H4zM3 10h10v2H3zM2 12h12v2H2zM7 6v3h2V6H7zM7 10v2h2v-2H7z',
  lock: 'M5 3h6v2H5zM4 5h2v3H4zM10 5h2v3h-2zM3 8h10v6H3zM7 10h2v3H7z',
  shield: 'M3 2h10v6H3zM4 8h8v2H4zM5 10h6v2H5zM6 12h4v2H6zM5 4v4h6V4H5z',
  check: 'M2 8h2v2H2zM4 10h2v2H4zM6 11h2v2H6zM8 9h2v2H8zM10 7h2v2h-2zM12 4h2v3h-2z',
  arrowRight: 'M2 7h9v2H2zM9 4h2v2H9zM11 6h2v4h-2zM9 10h2v2H9z',
  copy: 'M2 2h8v2H4v6H2zM6 5h8v9H6zM8 7v5h4V7H8z',
  reconnect: 'M5 3h5v2H5zM10 2h2v4h-2zM12 3h2v2h-2zM3 5h2v6H3zM5 11h6v2H5zM11 9h2v2h-2z',
  project: 'M2 3h5v2h7v8H2zM4 7v4h8V7H4z',
  draft: 'M2 12h3v2H2zM3 10h3v2H3zM5 8h3v2H5zM7 6h3v2H7zM9 4h3v2H9zM11 2h3v2h-3z',
};

export function svgIcon(name, doc = globalThis.document) {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of [['viewBox', '0 0 16 16'], ['width', '16'], ['height', '16'], ['aria-hidden', 'true'],
    ['shape-rendering', 'crispEdges'], ['class', 'tt-icon']]) svg.setAttribute(k, v);
  const path = doc.createElementNS(SVG_NS, 'path');
  for (const [k, v] of [['d', ICONS[name] || ICONS.arrowRight], ['fill', 'currentColor'],
    ['fill-rule', 'evenodd']]) path.setAttribute(k, v);
  svg.append(path);
  return svg;
}

// ---------------------------------------------------------------- formatters

// Same rules as the server's format_duration_zh in zh-TW; concise units in en.
export function formatDurationZh(seconds) {
  return formatDuration(seconds);
}

export function formatRelativeZh(ts, now = Date.now() / 1000) {
  return formatRelative(ts, now);
}

const POOLS = { gemini: 'Gemini', 'claude-gpt': 'Claude-GPT' };

// One line such as "Claude 剩 78% · Codex 剩 18%（偏低）" (zh-TW) or "Claude 78% · Codex 18% (Low)" (en).
export function formatQuotaText(quotaData, catalog) {
  const entries = (quotaData && Array.isArray(quotaData.entries)) ? quotaData.entries : [];
  if (!entries.length) return t('quota.empty_short');
  const pick = new Map();
  const rank = e => (e.stale ? 0 : 2) + (e.origin === 'manual' ? 1 : 0);
  for (const e of entries) {
    const k = `${e.harness}\u0000${e.pool}`;
    if (!pick.has(k) || rank(e) > rank(pick.get(k))) pick.set(k, e);
  }
  const harnesses = (catalog && catalog.harnesses) || [];
  const order = harnesses.map(h => h.id);
  const sorted = [...pick.values()].sort((a, b) => ((order.indexOf(a.harness) + 1) || 99) - ((order.indexOf(b.harness) + 1) || 99)
    || String(a.harness).localeCompare(String(b.harness)) || String(a.pool).localeCompare(String(b.pool)));
  return sorted.map(e => {
    const h = harnesses.find(x => x.id === e.harness);
    const name = (h && h.short) || e.harness;
    const pool = e.pool && e.pool !== 'default' ? ` ${POOLS[e.pool] || e.pool}` : '';
    const state = e.stale ? 'unknown' : e.effective_state;
    if (state === 'unknown' || e.remaining_fraction == null) return t('quota.dash_unknown', { name, pool });
    const noteWord = state === 'low' ? t('quota.state.low') : state === 'exhausted' ? t('quota.state.exhausted_dash') : '';
    const note = noteWord ? t('quota.dash_note', { note: noteWord }) : '';
    return t('quota.dash_remain', { name, pool, pct: Math.round(e.remaining_fraction * 100), note });
  }).reduce((text, part) => (text ? text + (text.endsWith('）') ? '· ' : ' · ') : '') + part, '');
}

export function formatQuotaNodes(quotaData, catalog, doc = globalThis.document) {
  const span = doc.createElement('span');
  span.className = 'tt-quota';
  span.textContent = formatQuotaText(quotaData, catalog);
  return span;
}

// ---------------------------------------------------------------- drill-down

// Router parameters behind each figure and matrix cell.
export function drilldownParamsFor(kind, extra = {}) {
  const project = extra.project ? { project: extra.project } : {};
  switch (kind) {
    case 'needs_owner': return { preset: 'owner', ...project };
    case 'blocked_total': case 'blocked': return { preset: 'blocked', ...project };
    case 'overdue': return { preset: 'overdue', ...project };
    case 'idle_sessions': case 'idle': return { preset: 'idle', ...project };
    case 'open_tasks': return { closed: 0, ...project };
    case 'running': return { state: 'running', ...project };
    case 'review': return { state: 'review', ...project };
    case 'ready': return { preset: 'ready_unblocked', ...project };
    case 'closed_window': return { preset: 'closed_window', closed: 1, days: extra.days, ...project };
    case 'project': return { closed: 0, ...project };
    default: return { ...project };
  }
}

// ---------------------------------------------------------------- rendering helpers

function el(doc, tag, cls, text) {
  const n = doc.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function localizedHints(data) {
  if (getLang() !== 'en') return data.hints || {};
  const s = data.summary || {};
  const tp = data.throughput || {};
  const days = data.window_days || 7;
  return {
    needs_owner: !s.needs_owner
      ? t('dash.hint.owner_empty')
      : (s.overdue_cards
        ? t('dash.hint.owner_overdue', { n: s.needs_owner, overdue: s.overdue_cards })
        : t('dash.hint.owner_count', { n: s.needs_owner })),
    blocked_total: !s.blocked_total
      ? t('dash.hint.blocked_empty')
      : t('dash.hint.blocked_counts', { blocked: s.blocked || 0, dep: s.waiting_dep || 0, overdue: s.overdue_active || 0 }),
    idle_sessions: !s.idle_sessions
      ? t('dash.hint.idle_empty')
      : t('dash.hint.idle_max', { dur: formatDuration(s.max_idle_sec) }),
    open_tasks: !s.open_tasks
      ? t('dash.hint.open_empty')
      : t('dash.hint.open_counts', { running: s.running || 0, ready: s.ready_unblocked || 0, blocked: s.blocked || 0 }),
    throughput: !tp.closed_count
      ? t('dash.hint.throughput_empty', { days })
      : t('dash.hint.throughput_counts', { days, closed: tp.closed_count, merged: tp.merged_count || 0 }),
    dwell: t('dash.hint.dwell', { dur: formatDuration(tp.avg_open_dwell_sec) }),
    attention_empty: t('dash.hint.attention_empty'),
  };
}

function localizedHealthReason(p) {
  if (getLang() !== 'en') return p.health_reason || '';
  const c = p.counts || {};
  if (p.health === 'red') {
    const items = [
      c.needs_owner ? t('dash.health_reason.owner', { n: c.needs_owner }) : '',
      c.blocked ? t('dash.health_reason.blocked', { n: c.blocked }) : '',
      c.overdue ? t('dash.health_reason.overdue', { n: c.overdue }) : '',
    ].filter(Boolean);
    return items.join(' · ');
  }
  if (p.health === 'amber') {
    const items = [
      c.idle ? t('dash.health_reason.idle', { n: c.idle }) : '',
      c.waiting_dep ? t('dash.health_reason.waiting_dep', { n: c.waiting_dep }) : '',
      c.review ? t('dash.health_reason.review', { n: c.review }) : '',
    ].filter(Boolean);
    return items.join(' · ');
  }
  if (p.health === 'normal') {
    return c.running
      ? t('dash.health_reason.open_running', { open: c.open || 0, running: c.running })
      : t('dash.health_reason.open_only', { open: c.open || 0 });
  }
  return t('dash.health_reason.quiet');
}

function kpi(doc, { kind, label, value, hint, icon, hero }, onDrilldown, days) {
  const b = el(doc, 'button', 'tt-kpi' + (hero ? ' hero-action' : '') + (value ? ' has-value' : ''));
  b.type = 'button';
  b.dataset.kind = kind;
  const head = el(doc, 'span', 'tt-kpi-label');
  head.append(svgIcon(icon, doc), doc.createTextNode(' ' + label));
  // Each "label number" pair stays on one line; the line breaks only between pairs.
  const hintEl = el(doc, 'span', 'tt-kpi-hint');
  String(hint || '').split(' · ').forEach((part, i) => {
    if (i) hintEl.append(doc.createTextNode(' · '));
    hintEl.append(el(doc, 'span', 'tt-nowrap', part));
  });
  b.append(head, el(doc, 'span', 'tt-kpi-value', String(value ?? 0)), hintEl);
  const go = el(doc, 'span', 'tt-kpi-go');
  go.append(svgIcon('arrowRight', doc));
  b.append(go);
  b.setAttribute('aria-label', t('dash.kpi.aria', { label, value: value ?? 0, hint: hint || '' }));
  b.addEventListener('click', () => onDrilldown && onDrilldown(drilldownParamsFor(kind, { days })));
  return b;
}

function focusLine(data) {
  const s = data.summary;
  const parts = [];
  if (s.needs_owner) parts.push(t('dash.focus_owner', { n: s.needs_owner }));
  if (s.blocked_total) parts.push(t('dash.focus_blocked', { n: s.blocked_total }));
  if (s.idle_sessions) parts.push(t('dash.focus_idle', { n: s.idle_sessions }));
  if (!parts.length) {
    return s.open_tasks
      ? t('dash.focus_ok', { open: s.open_tasks, running: s.running || 0 })
      : t('dash.focus_empty');
  }
  return t('dash.focus_prefix', { parts: parts.join(t('dash.focus_sep')) });
}

function windowSwitch(doc, days, onWindowChange) {
  const group = el(doc, 'div', 'tt-seg');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', t('dash.window_aria'));
  for (const d of [7, 14, 30]) {
    const b = el(doc, 'button', 'tt-seg-btn', t('dash.window_days', { days: d }));
    b.type = 'button';
    b.setAttribute('aria-pressed', String(d === days));
    b.addEventListener('click', () => d !== days && onWindowChange && onWindowChange(d));
    group.append(b);
  }
  return group;
}

function matrix(doc, data, handlers) {
  const days = data.window_days;
  const section = el(doc, 'section', 'tt-panel tt-matrix');
  section.setAttribute('aria-labelledby', 'ttMatrixTitle');
  const bar = el(doc, 'div', 'tt-panel-bar');
  const title = el(doc, 'h2', null, t('dash.matrix.title'));
  title.id = 'ttMatrixTitle';
  const add = el(doc, 'button', 'tt-btn', t('dash.matrix.new_project'));
  add.type = 'button';
  add.id = 'newProject';
  if (handlers.onNewProject) add.addEventListener('click', () => handlers.onNewProject(add));
  bar.append(title, el(doc, 'span', 'tt-muted', t('dash.matrix.count', { n: data.projects_total })), el(doc, 'span', 'tt-spacer'), add);
  section.append(bar);
  if (!data.projects.length) {
    section.append(el(doc, 'p', 'tt-empty', t('dash.matrix.empty')));
    return section;
  }
  const cols = [
    ['needs_owner', t('dash.matrix.col_owner'), true],
    ['blocked', t('dash.matrix.col_blocked'), true],
    ['overdue', t('dash.matrix.col_overdue'), true],
    ['idle', t('dash.matrix.col_idle'), false],
    ['running', t('dash.matrix.col_running'), false],
    ['review', t('dash.matrix.col_review'), false],
    ['closed_window', t('dash.matrix.col_closed', { days }), false],
  ];
  const head = el(doc, 'div', 'tt-row tt-row-head');
  head.setAttribute('aria-hidden', 'true');
  head.append(el(doc, 'span', 'tt-cell-name', t('dash.matrix.col_project')));
  for (const [, label] of cols) head.append(el(doc, 'span', 'tt-cell', label));
  head.append(el(doc, 'span', 'tt-cell-health', t('dash.matrix.col_status')));
  const list = el(doc, 'ul', 'tt-rows');
  for (const p of data.projects) {
    const li = el(doc, 'li', 'tt-row');
    const name = el(doc, 'button', 'tt-cell-name');
    name.type = 'button';
    name.append(svgIcon('project', doc), doc.createTextNode(' ' + (p.label || p.id)));
    if (p.label && p.label !== p.id) name.append(el(doc, 'small', 'tt-muted', ' ' + p.id));
    name.addEventListener('click', () => handlers.onDrilldown && handlers.onDrilldown(drilldownParamsFor('project', { project: p.id })));
    li.append(name);
    for (const [kind, label, alarm] of cols) {
      const n = p.counts[kind] || 0;
      const cell = el(doc, 'button', 'tt-cell' + (alarm && n > 0 ? ' tt-alert-' + (kind === 'needs_owner' ? 'owner' : 'blocked') : ''));
      cell.type = 'button';
      cell.dataset.kind = kind;
      cell.append(el(doc, 'span', 'tt-cell-label', label), el(doc, 'span', 'tt-cell-num', String(n)));
      cell.setAttribute('aria-label', `${p.label || p.id} ${label} ${n}`);
      cell.addEventListener('click', () => handlers.onDrilldown && handlers.onDrilldown(drilldownParamsFor(kind, { project: p.id, days })));
      li.append(cell);
    }
    const health = el(doc, 'span', 'tt-cell-health');
    const healthKey = ['red', 'amber', 'normal', 'quiet'].includes(p.health) ? p.health : 'normal';
    const pill = el(doc, 'span', 'tt-pill tt-health-' + p.health, t(`dash.health.${healthKey}`));
    health.append(pill);
    if (p.health !== 'quiet') health.append(el(doc, 'small', 'tt-muted', ' ' + localizedHealthReason(p)));
    const repoDisp = p.repo_bound === false && getLang() === 'en'
      ? t('dash.matrix.unbound_repo')
      : p.repo_display;
    health.append(el(doc, 'small', 'tt-repo', repoDisp));
    li.append(health);
    list.append(li);
  }
  section.append(head, list);
  if (data.projects_truncated) section.append(el(doc, 'p', 'tt-muted', t('dash.matrix.truncated', { n: data.projects.length })));
  return section;
}

function attention(doc, data, hints, handlers, now) {
  const section = el(doc, 'section', 'tt-panel tt-attention');
  const bar = el(doc, 'div', 'tt-panel-bar');
  bar.append(el(doc, 'h2', null, t('dash.attention.title')), el(doc, 'span', 'tt-muted', t('dash.attention.count', { n: data.attention_total })));
  section.append(bar);
  if (!data.attention.length) {
    const empty = el(doc, 'div', 'tt-empty');
    empty.append(svgIcon('check', doc), doc.createTextNode(' ' + hints.attention_empty));
    if (handlers.onNewDraft) {
      const b = el(doc, 'button', 'tt-btn', t('topbar.new_draft'));
      b.type = 'button';
      b.addEventListener('click', () => handlers.onNewDraft(b));
      empty.append(b);
    }
    section.append(empty);
    return section;
  }
  const list = el(doc, 'ul', 'tt-attn-list');
  for (const a of data.attention) {
    const li = el(doc, 'li');
    const b = el(doc, 'button', 'tt-attn tt-attn-' + a.category + (a.overdue ? ' is-overdue' : ''));
    b.type = 'button';
    const catLabel = ['owner', 'blocked', 'idle', 'review'].includes(a.category) ? t(`dash.cat.${a.category}`) : '';
    const tag = el(doc, 'span', 'tt-tag', catLabel);
    if (a.overdue) tag.prepend(svgIcon('warn', doc));
    const main = el(doc, 'span', 'tt-attn-main');
    main.append(el(doc, 'span', 'tt-attn-title', a.title || a.task_id), el(doc, 'span', 'tt-attn-reason', localizeAttentionReason(a)));
    const meta = el(doc, 'span', 'tt-attn-meta', `${a.project} · ${formatRelativeZh(a.since_at, now)}`);
    b.append(tag, main, meta);
    b.addEventListener('click', () => handlers.onOpenTask && handlers.onOpenTask(a.task_id));
    li.append(b);
    list.append(li);
  }
  section.append(list);
  if (data.attention_total > data.attention.length) {
    const more = el(doc, 'button', 'tt-btn tt-more', t('dash.attention.more', { n: data.attention_total }));
    more.type = 'button';
    more.addEventListener('click', () => handlers.onDrilldown && handlers.onDrilldown(drilldownParamsFor('needs_owner')));
    section.append(more);
  }
  return section;
}

function throughput(doc, data, hints) {
  const tp = data.throughput;
  const section = el(doc, 'section', 'tt-panel tt-throughput');
  const bar = el(doc, 'div', 'tt-panel-bar');
  bar.append(el(doc, 'h2', null, t('dash.throughput.title')), el(doc, 'span', 'tt-muted', hints.throughput));
  section.append(bar);
  const max = Math.max(1, ...tp.daily.map(d => d.closed));
  const chart = el(doc, 'ol', 'tt-bars');
  chart.setAttribute('aria-label', t('dash.throughput.aria', { days: tp.window_days }));
  for (const d of tp.daily) {
    const li = el(doc, 'li', 'tt-bar');
    li.dataset.count = String(d.closed);
    const fill = el(doc, 'span', 'tt-bar-fill');
    fill.style.height = `${Math.round((d.closed / max) * 100)}%`;
    li.title = t('dash.throughput.bar_title', { date: d.date.slice(5).replace('-', '/'), closed: d.closed, merged: d.merged });
    li.append(fill, el(doc, 'span', 'tt-bar-day', d.date.slice(8)));
    chart.append(li);
  }
  const foot = el(doc, 'p', 'tt-muted', t('dash.throughput.foot', {
    dwell: hints.dwell,
    lead: formatDurationZh(tp.avg_lead_sec),
    running: data.summary.running || 0,
    open: data.summary.open_tasks || 0,
  }));
  section.append(chart, foot);
  const extra = [];
  if (tp.avg_queue_sec != null) extra.push(t('dash.throughput.avg_queue', { dur: formatDurationZh(tp.avg_queue_sec) }));
  if (tp.avg_active_run_sec != null) extra.push(t('dash.throughput.avg_run', { dur: formatDurationZh(tp.avg_active_run_sec) }));
  if (tp.avg_blocked_ratio != null) extra.push(t('dash.throughput.blocked_ratio', { pct: Math.round(tp.avg_blocked_ratio * 100) }));
  if (data.summary && data.summary.stale_tasks > 0) extra.push(t('dash.throughput.stale', { n: data.summary.stale_tasks }));
  if (extra.length) section.append(el(doc, 'p', 'tt-muted tt-metric-foot', extra.join(' · ')));
  return section;
}

function activeGroupsPreview(doc, data, handlers) {
  const groups = Array.isArray(data.active_groups_preview) ? data.active_groups_preview : [];
  if (!groups.length) return null;
  const s = data.summary || {};
  const section = el(doc, 'section', 'tt-panel tt-groups-preview');
  section.setAttribute('aria-labelledby', 'ttGroupsPreviewTitle');
  const bar = el(doc, 'div', 'tt-panel-bar');
  const title = el(doc, 'h2', null, t('dash.groups.title'));
  title.id = 'ttGroupsPreviewTitle';
  const countText = t('dash.groups.active', { n: s.active_groups ?? groups.length })
    + (s.ungrouped_open != null ? t('dash.groups.ungrouped', { n: s.ungrouped_open }) : '');
  const allBtn = el(doc, 'button', 'tt-btn', t('dash.groups.view_all'));
  allBtn.type = 'button';
  allBtn.addEventListener('click', () => (handlers.onOpenGroup
    ? handlers.onOpenGroup(null)
    : handlers.onDrilldown && handlers.onDrilldown({})));
  bar.append(title, el(doc, 'span', 'tt-muted', countText), el(doc, 'span', 'tt-spacer'), allBtn);
  section.append(bar);

  const list = el(doc, 'ul', 'tt-grp-prev-list');
  for (const g of groups) {
    const li = el(doc, 'li');
    const item = el(doc, 'button', 'tt-grp-prev-item');
    item.type = 'button';
    item.dataset.groupId = g.id;
    const top = el(doc, 'div', 'tt-grp-prev-top');
    top.append(
      el(doc, 'span', `grp-prio p${g.priority ?? 2}`, `P${g.priority ?? 2}`),
      el(doc, 'span', 'tt-grp-prev-title', g.title || g.id),
      el(doc, 'span', 'grp-proj', g.project || ''),
    );
    const prog = g.progress || { total: 0, merged: 0, closed: 0 };
    const pct = prog.total ? Math.round((prog.merged / prog.total) * 100) : 0;
    const meta = el(doc, 'div', 'tt-grp-prev-meta');
    const barEl = el(doc, 'span', 'grp-bar');
    barEl.setAttribute('aria-hidden', 'true');
    const fill = el(doc, 'span', 'grp-bar-fill');
    fill.style.width = `${pct}%`;
    barEl.append(fill);
    meta.append(barEl, el(doc, 'span', null, t('dash.groups.merged', { merged: prog.merged, total: prog.total })));
    const runDisp = getLang() === 'en'
      ? (g.total_active_run_sec != null ? formatDuration(g.total_active_run_sec) : '—')
      : (g.active_run_display || '—');
    if (g.total_active_run_sec != null && runDisp !== '—') {
      meta.append(el(doc, 'span', null, t('dash.groups.run', { dur: runDisp })));
    }
    const bnText = g.bottleneck && g.bottleneck.reason_zh
      ? t('dash.groups.bottleneck', { reason: localizeBottleneckReason(g.bottleneck) })
      : (getLang() === 'en' ? t('dash.groups.ok') : (g.bottleneck_summary || t('dash.groups.ok')));
    item.append(top, meta, el(doc, 'span', 'tt-grp-prev-bn' + (g.bottleneck ? '' : ' is-ok'), bnText));
    item.addEventListener('click', () => (handlers.onOpenGroup
      ? handlers.onOpenGroup(g.id)
      : handlers.onDrilldown && handlers.onDrilldown({ group: g.id })));
    li.append(item);
    list.append(li);
  }
  section.append(list);
  return section;
}

// ---------------------------------------------------------------- entry points

export function renderDashboard(container, data, handlers = {}, now = Date.now() / 1000) {
  const doc = container.ownerDocument;
  const s = data.summary, days = data.window_days;
  const hints = localizedHints(data);
  const root = el(doc, 'div', 'tt-dashboard');
  const top = el(doc, 'div', 'tt-subbar');
  const focus = el(doc, 'p', 'tt-focus', focusLine(data));
  top.append(focus, el(doc, 'span', 'tt-spacer'), windowSwitch(doc, days, handlers.onWindowChange));
  if (handlers.quotaNode) top.append(handlers.quotaNode);
  const figures = el(doc, 'div', 'tt-kpis');
  for (const spec of [
    { kind: 'needs_owner', label: t('dash.kpi.needs_owner'), value: s.needs_owner, hint: hints.needs_owner, icon: 'warn', hero: true },
    { kind: 'blocked_total', label: t('dash.kpi.blocked_total'), value: s.blocked_total, hint: hints.blocked_total, icon: 'lock' },
    { kind: 'idle_sessions', label: t('dash.kpi.idle_sessions'), value: s.idle_sessions, hint: hints.idle_sessions, icon: 'reconnect' },
    { kind: 'open_tasks', label: t('dash.kpi.open_tasks'), value: s.open_tasks, hint: hints.open_tasks, icon: 'draft' },
    { kind: 'closed_window', label: t('dash.kpi.closed_window', { days }), value: data.throughput.closed_count, hint: t('dash.kpi.merged_hint', { n: data.throughput.merged_count }), icon: 'check' },
  ]) figures.append(kpi(doc, spec, handlers.onDrilldown, days));
  // The trend sits under the matrix in the left column, so a short project list leaves no empty space there.
  const grid = el(doc, 'div', 'tt-grid');
  grid.append(matrix(doc, data, handlers), attention(doc, data, hints, handlers, now), throughput(doc, data, hints));
  const grpPreview = activeGroupsPreview(doc, data, handlers);
  root.append(top, figures, ...(grpPreview ? [grpPreview] : []), grid);
  container.replaceChildren(root);
  container.setAttribute('aria-busy', 'false');
  return root;
}

export function renderDashboardSkeleton(container) {
  const doc = container.ownerDocument;
  const root = el(doc, 'div', 'tt-dashboard tt-skeleton');
  root.append(el(doc, 'p', 'tt-focus', t('dash.skeleton')));
  const figures = el(doc, 'div', 'tt-kpis');
  for (let i = 0; i < 5; i += 1) figures.append(el(doc, 'div', 'tt-kpi tt-shimmer'));
  root.append(figures, el(doc, 'div', 'tt-panel tt-shimmer tt-shimmer-tall'));
  container.replaceChildren(root);
  container.setAttribute('aria-busy', 'true');
}

export function renderDashboardError(container, onRetry) {
  const doc = container.ownerDocument;
  const box = el(doc, 'div', 'tt-panel tt-error');
  box.setAttribute('role', 'alert');
  box.append(svgIcon('warn', doc), el(doc, 'p', null, t('dash.error')));
  if (onRetry) {
    const b = el(doc, 'button', 'tt-btn', t('dash.retry'));
    b.type = 'button';
    b.addEventListener('click', onRetry);
    box.append(b);
  }
  container.replaceChildren(box);
  container.setAttribute('aria-busy', 'false');
}
