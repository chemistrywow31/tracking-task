// Overview page: focus line, five clickable figures, project health matrix, attention list and
// completion bars, all built with createElement/textContent from GET /api/dashboard.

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

const trim1 = tenths => (tenths % 10 === 0 ? String(tenths / 10) : (tenths / 10).toFixed(1));
const halfUpTenths = (num, den) => Math.floor((num * 10) / den + 0.5);

// Same rules as the server's format_duration_zh.
export function formatDurationZh(seconds) {
  if (seconds == null || typeof seconds === 'boolean') return '—';
  const s = Number(seconds);
  if (!Number.isFinite(s) || s < 0 || s > 1e12) return '—';
  if (s < 60) return `${Math.floor(s)} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分鐘`;
  const hours = halfUpTenths(s, 3600);
  if (hours < 480) return `${trim1(hours)} 小時`;
  return `${trim1(halfUpTenths(s, 86400))} 天`;
}

export function formatRelativeZh(ts, now = Date.now() / 1000) {
  const diff = Math.floor(now - ts);
  if (!Number.isFinite(diff)) return '—';
  if (diff < 10) return '剛剛';
  if (diff < 60) return `${diff} 秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)} 分鐘前`;
  if (diff < 48 * 3600) return `${trim1(halfUpTenths(diff, 3600))} 小時前`;
  return `${Math.floor(diff / 86400)} 天前`;
}

const QUOTA_LOW = { low: '偏低', exhausted: '已用完' };
const POOLS = { gemini: 'Gemini', 'claude-gpt': 'Claude-GPT' };

// One line such as 「Claude 剩 78% · Codex 剩 18%（偏低）」, or 「額度尚未查詢」.
export function formatQuotaText(quotaData, catalog) {
  const entries = (quotaData && Array.isArray(quotaData.entries)) ? quotaData.entries : [];
  if (!entries.length) return '額度尚未查詢';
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
    if (state === 'unknown' || e.remaining_fraction == null) return `${name}${pool} 查不到`;
    const note = QUOTA_LOW[state] ? `（${QUOTA_LOW[state]}）` : '';
    return `${name}${pool} 剩 ${Math.round(e.remaining_fraction * 100)}%${note}`;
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

const HEALTH = { red: '需要處理', amber: '留意', normal: '正常', quiet: '靜止' };
const CATEGORY = { owner: '等你決定', blocked: '受阻', idle: '閒置', review: '待審' };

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
  b.setAttribute('aria-label', `${label} ${value ?? 0}，${hint || ''}，查看清單`);
  b.addEventListener('click', () => onDrilldown && onDrilldown(drilldownParamsFor(kind, { days })));
  return b;
}

function focusLine(data) {
  const s = data.summary;
  const parts = [];
  if (s.needs_owner) parts.push(`${s.needs_owner} 項等你決定`);
  if (s.blocked_total) parts.push(`${s.blocked_total} 項受阻`);
  if (s.idle_sessions) parts.push(`${s.idle_sessions} 個終端閒置`);
  if (!parts.length) return s.open_tasks ? `一切順利：${s.open_tasks} 項未結（執行中 ${s.running || 0} 項），沒有需要你介入的事。` : '目前沒有未結任務。';
  return '現在：' + parts.join('、') + '。';
}

function windowSwitch(doc, days, onWindowChange) {
  const group = el(doc, 'div', 'tt-seg');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', '統計區間');
  for (const d of [7, 14, 30]) {
    const b = el(doc, 'button', 'tt-seg-btn', `近 ${d} 天`);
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
  const title = el(doc, 'h2', null, '專案健康度');
  title.id = 'ttMatrixTitle';
  const add = el(doc, 'button', 'tt-btn', '＋ 新增專案');
  add.type = 'button';
  add.id = 'newProject';
  if (handlers.onNewProject) add.addEventListener('click', () => handlers.onNewProject(add));
  bar.append(title, el(doc, 'span', 'tt-muted', `${data.projects_total} 個專案`), el(doc, 'span', 'tt-spacer'), add);
  section.append(bar);
  if (!data.projects.length) {
    section.append(el(doc, 'p', 'tt-empty', '還沒有專案。用「＋ 新增專案」建立第一個。'));
    return section;
  }
  const cols = [
    ['needs_owner', '待決', true], ['blocked', '受阻', true], ['overdue', '逾期', true], ['idle', '閒置', false],
    ['running', '執行', false], ['review', '待審', false], ['closed_window', `近 ${days} 天完成`, false],
  ];
  const head = el(doc, 'div', 'tt-row tt-row-head');
  head.setAttribute('aria-hidden', 'true');
  head.append(el(doc, 'span', 'tt-cell-name', '專案'));
  for (const [, label] of cols) head.append(el(doc, 'span', 'tt-cell', label));
  head.append(el(doc, 'span', 'tt-cell-health', '狀態'));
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
    const pill = el(doc, 'span', 'tt-pill tt-health-' + p.health, HEALTH[p.health] || '正常');
    health.append(pill);
    if (p.health !== 'quiet') health.append(el(doc, 'small', 'tt-muted', ' ' + p.health_reason));
    health.append(el(doc, 'small', 'tt-repo', p.repo_display));
    li.append(health);
    list.append(li);
  }
  section.append(head, list);
  if (data.projects_truncated) section.append(el(doc, 'p', 'tt-muted', `只列出前 ${data.projects.length} 個專案。`));
  return section;
}

function attention(doc, data, handlers, now) {
  const section = el(doc, 'section', 'tt-panel tt-attention');
  const bar = el(doc, 'div', 'tt-panel-bar');
  bar.append(el(doc, 'h2', null, '需要關注'), el(doc, 'span', 'tt-muted', `${data.attention_total} 項`));
  section.append(bar);
  if (!data.attention.length) {
    const empty = el(doc, 'div', 'tt-empty');
    empty.append(svgIcon('check', doc), doc.createTextNode(' ' + data.hints.attention_empty));
    if (handlers.onNewDraft) {
      const b = el(doc, 'button', 'tt-btn', '＋ 新增草稿');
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
    const tag = el(doc, 'span', 'tt-tag', CATEGORY[a.category] || '');
    if (a.overdue) tag.prepend(svgIcon('warn', doc));
    const main = el(doc, 'span', 'tt-attn-main');
    main.append(el(doc, 'span', 'tt-attn-title', a.title || a.task_id), el(doc, 'span', 'tt-attn-reason', a.reason));
    const meta = el(doc, 'span', 'tt-attn-meta', `${a.project} · ${formatRelativeZh(a.since_at, now)}`);
    b.append(tag, main, meta);
    b.addEventListener('click', () => handlers.onOpenTask && handlers.onOpenTask(a.task_id));
    li.append(b);
    list.append(li);
  }
  section.append(list);
  if (data.attention_total > data.attention.length) {
    const more = el(doc, 'button', 'tt-btn tt-more', `查看全部 ${data.attention_total} 項`);
    more.type = 'button';
    more.addEventListener('click', () => handlers.onDrilldown && handlers.onDrilldown(drilldownParamsFor('needs_owner')));
    section.append(more);
  }
  return section;
}

function throughput(doc, data) {
  const t = data.throughput;
  const section = el(doc, 'section', 'tt-panel tt-throughput');
  const bar = el(doc, 'div', 'tt-panel-bar');
  bar.append(el(doc, 'h2', null, '完成趨勢'), el(doc, 'span', 'tt-muted', data.hints.throughput));
  section.append(bar);
  const max = Math.max(1, ...t.daily.map(d => d.closed));
  const chart = el(doc, 'ol', 'tt-bars');
  chart.setAttribute('aria-label', `近 ${t.window_days} 天每日完成數`);
  for (const d of t.daily) {
    const li = el(doc, 'li', 'tt-bar');
    li.dataset.count = String(d.closed);
    const fill = el(doc, 'span', 'tt-bar-fill');
    fill.style.height = `${Math.round((d.closed / max) * 100)}%`;
    li.title = `${d.date.slice(5).replace('-', '/')} 完成 ${d.closed}、合併 ${d.merged}`;
    li.append(fill, el(doc, 'span', 'tt-bar-day', d.date.slice(8)));
    chart.append(li);
  }
  const foot = el(doc, 'p', 'tt-muted', `${data.hints.dwell} · 平均交付 ${formatDurationZh(t.avg_lead_sec)} · 執行中 ${data.summary.running || 0} 項 · 未結 ${data.summary.open_tasks || 0} 項`);
  section.append(chart, foot);
  const extra = [];
  if (t.avg_queue_sec != null) extra.push(`平均排隊 ${formatDurationZh(t.avg_queue_sec)}`);
  if (t.avg_active_run_sec != null) extra.push(`平均執行 ${formatDurationZh(t.avg_active_run_sec)}`);
  if (t.avg_blocked_ratio != null) extra.push(`受阻佔比 ${Math.round(t.avg_blocked_ratio * 100)}%`);
  if (data.summary && data.summary.stale_tasks > 0) extra.push(`停滯逾 2 小時 ${data.summary.stale_tasks} 項`);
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
  const title = el(doc, 'h2', null, '活躍需求進度');
  title.id = 'ttGroupsPreviewTitle';
  const countText = `活躍 ${s.active_groups ?? groups.length} 組`
    + (s.ungrouped_open != null ? ` · 未歸組 ${s.ungrouped_open} 項` : '');
  const allBtn = el(doc, 'button', 'tt-btn', '查看全部需求');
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
    meta.append(barEl, el(doc, 'span', null, `已合併 ${prog.merged} / ${prog.total} PR`));
    if (g.total_active_run_sec != null && g.active_run_display && g.active_run_display !== '—') {
      meta.append(el(doc, 'span', null, `執行 ${g.active_run_display}`));
    }
    const bnText = g.bottleneck && g.bottleneck.reason_zh
      ? `瓶頸：${g.bottleneck.reason_zh}`
      : (g.bottleneck_summary || '目前進度正常');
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
  const root = el(doc, 'div', 'tt-dashboard');
  const top = el(doc, 'div', 'tt-subbar');
  const focus = el(doc, 'p', 'tt-focus', focusLine(data));
  top.append(focus, el(doc, 'span', 'tt-spacer'), windowSwitch(doc, days, handlers.onWindowChange));
  if (handlers.quotaNode) top.append(handlers.quotaNode);
  const figures = el(doc, 'div', 'tt-kpis');
  for (const spec of [
    { kind: 'needs_owner', label: '等你決定', value: s.needs_owner, hint: data.hints.needs_owner, icon: 'warn', hero: true },
    { kind: 'blocked_total', label: '受阻', value: s.blocked_total, hint: data.hints.blocked_total, icon: 'lock' },
    { kind: 'idle_sessions', label: '閒置終端', value: s.idle_sessions, hint: data.hints.idle_sessions, icon: 'reconnect' },
    { kind: 'open_tasks', label: '未結任務', value: s.open_tasks, hint: data.hints.open_tasks, icon: 'draft' },
    { kind: 'closed_window', label: `近 ${days} 天完成`, value: data.throughput.closed_count, hint: `合併 ${data.throughput.merged_count} 項`, icon: 'check' },
  ]) figures.append(kpi(doc, spec, handlers.onDrilldown, days));
  // The trend sits under the matrix in the left column, so a short project list leaves no empty space there.
  const grid = el(doc, 'div', 'tt-grid');
  grid.append(matrix(doc, data, handlers), attention(doc, data, handlers, now), throughput(doc, data));
  const grpPreview = activeGroupsPreview(doc, data, handlers);
  root.append(top, figures, ...(grpPreview ? [grpPreview] : []), grid);
  container.replaceChildren(root);
  container.setAttribute('aria-busy', 'false');
  return root;
}

export function renderDashboardSkeleton(container) {
  const doc = container.ownerDocument;
  const root = el(doc, 'div', 'tt-dashboard tt-skeleton');
  root.append(el(doc, 'p', 'tt-focus', '正在整理總覽…'));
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
  box.append(svgIcon('warn', doc), el(doc, 'p', null, '總覽暫時讀不到資料，任務本身不受影響。'));
  if (onRetry) {
    const b = el(doc, 'button', 'tt-btn', '再試一次');
    b.type = 'button';
    b.addEventListener('click', onRetry);
    box.append(b);
  }
  container.replaceChildren(box);
  container.setAttribute('aria-busy', 'false');
}
