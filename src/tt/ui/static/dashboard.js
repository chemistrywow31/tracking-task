// Overview page: focus line, five clickable figures, project health matrix, attention list and
// completion bars, all built with createElement/textContent from GET /api/dashboard.

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  warn: 'M8 2.5 14 13.5H2L8 2.5ZM8 6.5v3M8 11.5v.01',
  lock: 'M4.5 7.5h7v6h-7zM6 7.5V5.5a2 2 0 0 1 4 0v2',
  shield: 'M8 2 13 4v4c0 3-2.2 5-5 6-2.8-1-5-3-5-6V4l5-2Z',
  check: 'M3 8.5 6.5 12 13 4.5',
  arrowRight: 'M3 8h10M9 4l4 4-4 4',
  copy: 'M5.5 5.5h7v8h-7zM3.5 10.5v-8h7',
  reconnect: 'M13 3v3.5H9.5M13 6.5A5 5 0 1 0 13.4 10',
  project: 'M2.5 4.5h4l1.5 1.5h5.5v7h-11z',
  draft: 'M3.5 12.5 4 10l6.5-6.5 2 2L6 12l-2.5.5ZM9.5 4.5l2 2',
};

export function svgIcon(name, doc = globalThis.document) {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of [['viewBox', '0 0 16 16'], ['width', '16'], ['height', '16'], ['aria-hidden', 'true'],
    ['class', 'tt-icon']]) svg.setAttribute(k, v);
  const path = doc.createElementNS(SVG_NS, 'path');
  for (const [k, v] of [['d', ICONS[name] || ICONS.arrowRight], ['fill', 'none'], ['stroke', 'currentColor'],
    ['stroke-width', '1.5'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']]) path.setAttribute(k, v);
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
  if (!parts.length) return s.open_tasks ? `一切順利：${s.open_tasks} 項進行中，沒有需要你介入的事。` : '目前沒有進行中的任務。';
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
    const fill = el(doc, 'span', 'tt-bar-fill');
    fill.style.height = `${Math.round((d.closed / max) * 100)}%`;
    li.title = `${d.date.slice(5).replace('-', '/')} 完成 ${d.closed}、合併 ${d.merged}`;
    li.append(fill, el(doc, 'span', 'tt-bar-day', d.date.slice(8)));
    chart.append(li);
  }
  const foot = el(doc, 'p', 'tt-muted', `${data.hints.dwell} · 平均交付 ${formatDurationZh(t.avg_lead_sec)} · 進行中 ${t.wip_count} 項`);
  section.append(chart, foot);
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
    { kind: 'open_tasks', label: '進行中', value: s.open_tasks, hint: data.hints.open_tasks, icon: 'draft' },
    { kind: 'closed_window', label: `近 ${days} 天完成`, value: data.throughput.closed_count, hint: `合併 ${data.throughput.merged_count} 項`, icon: 'check' },
  ]) figures.append(kpi(doc, spec, handlers.onDrilldown, days));
  // The trend sits under the matrix in the left column, so a short project list leaves no empty space there.
  const grid = el(doc, 'div', 'tt-grid');
  grid.append(matrix(doc, data, handlers), attention(doc, data, handlers, now), throughput(doc, data));
  root.append(top, figures, grid);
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
