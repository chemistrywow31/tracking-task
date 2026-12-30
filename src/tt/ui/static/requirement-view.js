// Shared three-layer Original Requirement & Split-PR view module.
// Pure native ES Module using strict DOM APIs (createElement / textContent) only.
// Zero HTML string injection, zero Unicode So symbols, zero native <select>, zero external URLs.

import { getLang, stateLabel, t } from './i18n.js';

export const REQ_STATE_ZH = Object.freeze({
  draft: '草稿',
  waiting: '等待前置',
  ready: '可派工',
  claiming: '接手中',
  running: '執行中',
  saved: '已交接',
  review: '待審查',
  decision: '待拍板',
  blocked: '卡住',
  closed: '已結案',
});

export const REQ_STATUS_ZH = Object.freeze({
  draft: '草擬中',
  active: '推進中',
  done: '已完成',
  archived: '已封存',
});

export const REQ_ROLE_ZH = Object.freeze({
  spec: '規格',
  impl: '實作',
  test: '測試',
  docs: '文件',
  ops: '維運',
  review: '審查',
  chore: '雜務',
});

function mk(doc, tag, cls, text) {
  const n = doc.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}

function mkBtn(doc, cls, text, onClick) {
  const b = mk(doc, 'button', cls, text);
  b.type = 'button';
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

function posInt(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function nonNegInt(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

export function parsePrOrderNum(prOrder) {
  if (prOrder == null || typeof prOrder === 'boolean') return Number.POSITIVE_INFINITY;
  const text = String(prOrder).trim();
  if (!text) return Number.POSITIVE_INFINITY;
  const frac = text.match(/^(\d+)\/(\d+)$/);
  if (frac) return Number(frac[1]);
  if (/^\d+$/.test(text)) return Number(text);
  return Number.POSITIVE_INFINITY;
}

/**
 * Unified PR sequence formatter shared by Board, Flat/Group List, Trends, and Office.
 * Never conflates sequence order (PR k/n) with completion progress (已完成 m/n).
 */
export function formatPrOrderLabel(input, total = null) {
  if (input == null || typeof input === 'boolean') return '';
  if (typeof input === 'object') {
    const req = input.requirement && typeof input.requirement === 'object' ? input.requirement : input;
    if (typeof req.order_label === 'string' && req.order_label.trim()) {
      return req.order_label.trim();
    }
    if (typeof req.orderLabel === 'string' && req.orderLabel.trim()) {
      return req.orderLabel.trim();
    }
    const rawPr = req.pr_order ?? input.pr_order;
    const rawPrStr = rawPr == null || typeof rawPr === 'boolean' ? '' : String(rawPr).trim();
    const isFormal = (req.source ?? input.group_source) === 'formal';
    if (!isFormal && rawPrStr && !/^\d+$/.test(rawPrStr)) {
      return formatPrOrderLabel(rawPrStr, total);
    }
    const idx = posInt(req.order_index ?? req.orderIndex);
    const tot = posInt(req.order_total ?? req.orderTotal ?? total);
    if (idx && tot) return `PR ${idx}/${tot}`;
    const dIdx = posInt(req.direct_order_index ?? req.directOrderIndex);
    const dTot = posInt(req.direct_order_total ?? req.directOrderTotal);
    if (dIdx && dTot) return `PR ${dIdx}/${dTot}`;
    return formatPrOrderLabel(rawPr, tot);
  }
  const text = String(input).trim();
  if (!text) return '';
  if (/^\d+\/\d+$/.test(text)) return `PR ${text}`;
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    const tot = posInt(total);
    if (n > 0 && tot) return `PR ${n}/${tot}`;
    return `#${text}`;
  }
  return text.startsWith('PR ') ? text : `PR ${text}`;
}

function reqStateLabel(st) {
  if (!st) return t('state.unknown');
  if (getLang() !== 'en') return REQ_STATE_ZH[st] || st;
  return stateLabel(st);
}

function reqStatusLabel(st) {
  const k = ['draft', 'active', 'done', 'archived'].includes(st) ? st : 'active';
  return t(`group.status.${k}`);
}

function reqRoleLabel(role) {
  const k = ['spec', 'impl', 'test', 'docs', 'ops', 'review', 'chore'].includes(role) ? role : '';
  return k ? t(`group.role.${k}`) : '';
}

/**
 * Unified completion progress formatter, clearly distinct from PR k/n order badges.
 */
export function formatCompletionLabel(completedCount, totalCount) {
  const total = posInt(totalCount);
  if (!total) return '';
  const done = Math.min(total, Math.max(0, nonNegInt(completedCount) ?? 0));
  return t('req.completed', { done, total });
}

/**
 * Canonical client-side requirement member selector shared by Board, Office, Trends, and inline expanders.
 * Excludes split parent/intermediate containers while preserving closed siblings.
 */
export function selectRequirementMembers(gid, tasksPool, { rootTaskId = null } = {}) {
  const cleanGid = String(gid || '').trim();
  if (!Array.isArray(tasksPool) || !cleanGid) return [];
  const dedup = new Map();
  for (const t of tasksPool) {
    if (!t || typeof t !== 'object' || !t.id) continue;
    const tGid = String(t.requirement?.id || t.group_id || '').trim();
    if (tGid !== cleanGid) continue;
    const id = String(t.id);
    if (!dedup.has(id)) dedup.set(id, t);
  }
  const raw = [...dedup.values()];
  if (raw.length === 0) return [];

  const splitParents = new Set();
  const containerIds = new Set();
  for (const t of raw) {
    const tid = String(t.id);
    const pid = String(t.requirement?.parent_id ?? t.parent ?? '').trim();
    const src = t.requirement?.source || t.group_source || (pid ? 'split' : '');
    if (pid && pid !== tid && src === 'split') {
      splitParents.add(pid);
    }
    // Backend marks excluded parent/intermediate containers with order_index == null while order_total > 0.
    if (t.requirement && t.requirement.order_index == null && posInt(t.requirement.order_total)) {
      containerIds.add(tid);
    }
    if (rootTaskId && tid === String(rootTaskId) && src !== 'formal') {
      containerIds.add(tid);
    }
  }
  const filtered = raw.filter((t) => {
    const tid = String(t.id);
    return !splitParents.has(tid) && !containerIds.has(tid);
  });
  const effective = filtered.length > 0 ? filtered : raw;
  effective.sort((a, b) => {
    const ia = posInt(a.requirement?.order_index);
    const ib = posInt(b.requirement?.order_index);
    if (ia && ib && ia !== ib) return ia - ib;
    const oa = parsePrOrderNum(a.pr_order);
    const ob = parsePrOrderNum(b.pr_order);
    if (oa !== ob) return oa - ob;
    const sa = Number(a.sort_key || a.last_at || 0);
    const sb = Number(b.sort_key || b.last_at || 0);
    if (sa !== sb) return sa - sb;
    return String(a.id).localeCompare(String(b.id));
  });
  return effective;
}

function buildFallbackMembers(task, gid, allTasks, rootTaskId) {
  const effective = selectRequirementMembers(gid, allTasks, { rootTaskId });
  if (effective.length === 0) return [];
  const curId = String(task?.id || '');
  const total = effective.length;
  return effective.map((m, i) => {
    const idx = posInt(m.requirement?.order_index) ?? (i + 1);
    const tot = posInt(m.requirement?.order_total) ?? total;
    return {
      id: String(m.id),
      title: String(m.title || m.id),
      state: String(m.state || '').toLowerCase(),
      pr: m.pr ? String(m.pr) : null,
      orderIndex: idx,
      orderTotal: tot,
      orderLabel: formatPrOrderLabel(m, tot),
      splitRationale: String(m.requirement?.split_rationale || m.split_rationale || ''),
      isCurrent: String(m.id) === curId,
    };
  });
}

function normalizeMembersList(rawMembers, currentTaskId) {
  if (!Array.isArray(rawMembers)) return [];
  const total = rawMembers.length;
  return rawMembers
    .filter((m) => m && typeof m === 'object' && m.id)
    .map((m, i) => {
      const idx = posInt(m.order_index ?? m.orderIndex) ?? (i + 1);
      const tot = posInt(m.order_total ?? m.orderTotal) ?? total;
      const lbl = (typeof m.order_label === 'string' && m.order_label.trim())
        || (typeof m.orderLabel === 'string' && m.orderLabel.trim())
        || formatPrOrderLabel({ order_index: idx, order_total: tot, pr_order: m.pr_order }, tot);
      return {
        id: String(m.id),
        title: String(m.title || m.id),
        state: String(m.state || '').toLowerCase(),
        pr: m.pr ? String(m.pr) : null,
        orderIndex: idx,
        orderTotal: tot,
        orderLabel: lbl,
        splitRationale: String(m.split_rationale ?? m.splitRationale ?? ''),
        isCurrent: Boolean(m.is_current ?? m.isCurrent ?? (currentTaskId && String(m.id) === String(currentTaskId))),
      };
    });
}

/**
 * Normalize requirement info from either the new unified ``task.requirement`` DTO
 * or backward-compatible legacy fields (``task.group``, ``group_id``, ``parent``, ``pr_order``).
 * Never substitutes mutable fields like ``last_action`` for ``originalQuote``.
 */
export function normalizeRequirement(task, allTasks = null) {
  if (!task || typeof task !== 'object') return null;
  const r = task.requirement && typeof task.requirement === 'object' ? task.requirement : null;
  const g = task.group && typeof task.group === 'object' ? task.group : null;
  const id = String(r?.id || g?.id || task.group_id || task.parent || '').trim();
  if (!id) return null;

  const source = r?.source === 'formal' || g?.source === 'formal' || task.group_source === 'formal'
    ? 'formal'
    : 'split';
  const curTaskId = String(task.id || '').trim();
  const parentIdRaw = String(r?.parent_id ?? g?.parent_id ?? task.parent ?? '').trim();
  const parentId = parentIdRaw && parentIdRaw !== curTaskId ? parentIdRaw : null;
  const rootIdRaw = String(r?.root_task_id ?? g?.root_task_id ?? '').trim() || parentId || '';
  const rootTaskId = rootIdRaw && rootIdRaw !== curTaskId ? rootIdRaw : null;
  const rootTaskTitle = String(r?.root_task_title ?? g?.root_task_title ?? '').trim();
  const parentTitle = String(
    r?.parent_title
    ?? g?.parent_title
    ?? (parentId && parentId === rootTaskId ? rootTaskTitle : ''),
  ).trim();

  const resolveTaskExists = (explicitFlag, targetId, targetTitle) => {
    if (!targetId) return false;
    if (typeof explicitFlag === 'boolean') return explicitFlag;
    if (Array.isArray(allTasks)) {
      return allTasks.some((t) => t && String(t.id) === targetId);
    }
    return Boolean(targetTitle);
  };
  const explicitParentExists = typeof r?.parent_exists === 'boolean'
    ? r.parent_exists
    : (typeof g?.parent_exists === 'boolean' ? g.parent_exists : null);
  const explicitRootExists = typeof r?.root_exists === 'boolean'
    ? r.root_exists
    : (typeof g?.root_exists === 'boolean' ? g.root_exists : null);
  const parentExists = resolveTaskExists(explicitParentExists, parentId, parentTitle);
  const rootExists = resolveTaskExists(explicitRootExists, rootTaskId, rootTaskTitle);

  const title = String(r?.title || g?.title || task.group_title || rootTaskTitle || rootTaskId || id).trim();

  const rawMembers = Array.isArray(r?.members) ? r.members : (Array.isArray(g?.members) ? g.members : null);
  const members = rawMembers
    ? normalizeMembersList(rawMembers, task.id)
    : buildFallbackMembers(task, id, allTasks, rootTaskId);

  const memberCount = members.length;
  const memberClosed = members.filter((m) => m.state === 'closed').length;

  let orderTotal = posInt(r?.order_total ?? g?.order_total);
  if (!orderTotal && memberCount > 0) orderTotal = memberCount;
  let orderIndex = posInt(r?.order_index ?? g?.order_index);
  if (!orderIndex && task.id && memberCount > 0) {
    const hit = members.find((m) => m.id === String(task.id));
    if (hit) orderIndex = hit.orderIndex;
  }

  const directOrderIndex = posInt(r?.direct_order_index ?? g?.direct_order_index);
  const directOrderTotal = posInt(r?.direct_order_total ?? g?.direct_order_total);

  let completedCount = nonNegInt(r?.completed_count ?? g?.completed_count);
  if (completedCount == null) completedCount = memberClosed;

  const orderLabel = formatPrOrderLabel({
    source,
    order_label: r?.order_label ?? g?.order_label,
    order_index: orderIndex,
    order_total: orderTotal,
    direct_order_index: directOrderIndex,
    direct_order_total: directOrderTotal,
    pr_order: task.pr_order ?? g?.pr_order,
  }, orderTotal);

  const originalQuote = String(r?.original_quote ?? g?.original_quote ?? '');
  const refinedSpec = String(r?.refined_spec ?? g?.refined_spec ?? '');
  const splitCriteria = String(r?.split_criteria ?? g?.split_criteria ?? '');
  const splitRationale = String(r?.split_rationale ?? g?.split_rationale ?? task.split_rationale ?? '').trim();
  const hasOriginalQuote = Boolean(
    originalQuote.trim() || r?.has_original_quote === true || g?.has_original_quote === true,
  );

  return {
    id,
    title,
    source,
    parentId,
    parentTitle,
    parentExists,
    rootTaskId,
    rootTaskTitle,
    rootExists,
    orderIndex,
    orderTotal: orderTotal || 0,
    orderLabel,
    directOrderIndex,
    directOrderTotal,
    completedCount,
    splitRationale,
    hasOriginalQuote,
    originalQuote,
    refinedSpec,
    splitCriteria,
    members,
    pr: task.pr ? String(task.pr) : null,
    project: String(g?.project || task.project || '').trim(),
    status: String(g?.status || '').trim() || (orderTotal > 0 && completedCount >= orderTotal ? 'done' : 'active'),
    role: g?.role || task.role || null,
  };
}

/**
 * Layer 1: Compact summary badge strip for Board cards, Flat/Group List rows,
 * Office modular task rows, Office agent cards, and Office Boss attention rows.
 */
export function renderRequirementBadge(doc, task, options = {}) {
  const req = normalizeRequirement(task, options.allTasks || null);
  if (!req) return null;

  const compact = Boolean(options.compact);
  const showProgress = options.showProgress !== false;
  const showPrefix = options.showPrefix !== false;
  const showPrNum = Boolean(options.showPrNum) && Boolean(req.pr);
  const extraCls = options.className ? ` ${options.className}` : '';
  const wrap = mk(doc, 'div', `req-badge-strip${compact ? ' is-compact' : ''}${extraCls}`);
  wrap.dataset.reqId = req.id;
  wrap.dataset.reqSource = req.source;

  if (req.orderLabel) {
    wrap.append(mk(doc, 'span', 'req-order-pill mono', req.orderLabel));
  }
  if (showPrNum) {
    wrap.append(mk(doc, 'span', 'req-pr-pill mono', `#${req.pr}`));
  }

  const titleText = showPrefix ? t('req.origin_prefix', { title: req.title }) : req.title;
  const titleEl = mk(doc, 'span', 'req-origin-title', titleText);
  titleEl.title = req.title;
  wrap.append(titleEl);

  if (showProgress && req.orderTotal > 0) {
    const progText = formatCompletionLabel(req.completedCount, req.orderTotal);
    const progEl = mk(doc, 'span', 'req-prog-pill mono', progText);
    progEl.dataset.reqProgress = `${req.completedCount}/${req.orderTotal}`;
    wrap.append(progEl);
  }

  const canExpand = Boolean(options.showExpandToggle)
    && (Boolean(req.splitRationale) || req.members.length > 0 || Boolean(req.parentId) || Boolean(req.rootTaskId));
  if (canExpand && typeof options.onToggleExpand === 'function') {
    const isExpanded = Boolean(options.expanded);
    const toggleBtn = mkBtn(
      doc,
      `req-expand-btn${isExpanded ? ' is-open' : ''}`,
      t(isExpanded ? 'req.expand_close' : 'req.expand_open'),
      (e) => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        options.onToggleExpand(req, task);
      },
    );
    toggleBtn.dataset.reqExpandToggle = String(task.id || req.id);
    toggleBtn.setAttribute('aria-expanded', String(isExpanded));
    wrap.append(toggleBtn);
  }

  return wrap;
}

/**
 * Layer 2: Inline one-click expand panel (no page navigation) showing
 * split rationale and sibling PR status list with current-task indicator.
 */
export function renderRequirementExpandPanel(doc, task, options = {}) {
  const req = normalizeRequirement(task, options.allTasks || null);
  if (!req) return null;

  const interactive = options.interactive !== false;
  const onOpenTask = interactive && typeof options.onOpenTask === 'function' ? options.onOpenTask : null;
  const panel = mk(doc, 'div', `req-expand-panel${options.compact ? ' is-compact' : ''}`);
  panel.dataset.reqExpandPanel = String(task.id || req.id);
  panel.addEventListener('click', (e) => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
  });

  if (req.splitRationale) {
    const rat = mk(doc, 'p', 'req-expand-rationale');
    rat.append(mk(doc, 'span', 'req-field-label', t('board.split_rationale_prefix')), mk(doc, 'span', null, req.splitRationale));
    panel.append(rat);
  }

  if (req.directOrderIndex && req.directOrderTotal && req.orderTotal > 0 && req.directOrderTotal !== req.orderTotal) {
    panel.append(mk(
      doc,
      'p',
      'req-expand-note',
      t('req.direct_sibling_note', { idx: req.directOrderIndex, directTotal: req.directOrderTotal, total: req.orderTotal }),
    ));
  }

  if (req.members.length > 0) {
    const head = mk(doc, 'div', 'req-expand-subhead');
    head.append(
      mk(doc, 'span', 'req-field-label', t('req.siblings_heading')),
      mk(doc, 'span', 'req-prog-pill mono', formatCompletionLabel(req.completedCount, req.orderTotal || req.members.length)),
    );
    panel.append(head);

    const ul = mk(doc, 'ul', 'req-member-list');
    for (const m of req.members) {
      const li = mk(
        doc,
        'li',
        `req-member-item${m.isCurrent ? ' is-current' : ''}${m.state === 'closed' ? ' is-closed' : ''}`,
      );
      li.dataset.memberId = m.id;
      const left = mk(doc, 'div', 'req-member-left');
      if (m.orderLabel) left.append(mk(doc, 'span', 'req-order-pill mono', m.orderLabel));
      if (m.pr) left.append(mk(doc, 'span', 'req-pr-pill mono', `#${m.pr}`));
      if (onOpenTask && !m.isCurrent) {
        const linkBtn = mkBtn(doc, 'req-member-link', m.title, (e) => {
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          onOpenTask(m.id);
        });
        left.append(linkBtn);
      } else {
        left.append(mk(doc, 'span', 'req-member-name', m.title));
      }
      if (m.isCurrent) left.append(mk(doc, 'span', 'req-current-pill', t('req.current')));
      const right = mk(doc, 'div', 'req-member-right');
      right.append(mk(doc, 'span', `req-state-pill is-${m.state || 'ready'}`, reqStateLabel(m.state)));
      li.append(left, right);
      ul.append(li);
    }
    panel.append(ul);
  }

  const foot = mk(doc, 'div', 'req-expand-foot');
  if (req.hasOriginalQuote) {
    foot.append(mk(doc, 'span', 'req-quote-flag is-saved', t('req.quote_saved')));
  } else if (req.parentId || req.rootTaskId) {
    foot.append(mk(doc, 'span', 'req-quote-flag is-missing', t('req.quote_missing')));
    const directId = req.parentId || req.rootTaskId;
    const directTitle = req.parentId ? req.parentTitle : req.rootTaskTitle;
    const directExists = req.parentId ? req.parentExists : req.rootExists;
    if (directId) {
      if (directExists && onOpenTask) {
        const pLink = mkBtn(doc, 'req-parent-link', t('req.parent_label', { label: directTitle || directId }), (e) => {
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          onOpenTask(directId);
        });
        pLink.dataset.parentTaskJump = directId;
        foot.append(pLink);
      } else {
        const pTxt = mk(
          doc,
          'span',
          'grp-drawer-muted req-parent-missing',
          directExists ? t('req.parent_label', { label: directTitle || directId }) : t('req.parent_missing', { id: directId }),
        );
        foot.append(pTxt);
      }
    }
    if (req.rootTaskId && req.parentId && req.rootTaskId !== req.parentId) {
      if (req.rootExists && onOpenTask) {
        const rLink = mkBtn(doc, 'req-root-link', t('req.root_label', { label: req.rootTaskTitle || req.rootTaskId }), (e) => {
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          onOpenTask(req.rootTaskId);
        });
        rLink.dataset.rootTaskJump = req.rootTaskId;
        foot.append(rLink);
      } else {
        foot.append(mk(
          doc,
          'span',
          'grp-drawer-muted req-root-missing',
          req.rootExists ? t('req.root_label', { label: req.rootTaskTitle || req.rootTaskId }) : t('req.root_missing', { id: req.rootTaskId }),
        ));
      }
    }
  }
  if (foot.children.length > 0) panel.append(foot);

  return panel;
}

/**
 * Layer 3: Full requirement detail card for the Task Detail Drawer / Modal.
 * Honestly distinguishes saved immutable original quotes from missing legacy quotes.
 */
export function renderRequirementDetailCard(doc, task, options = {}) {
  const req = normalizeRequirement(task, options.allTasks || null);
  if (!req) return null;

  const onOpenGroup = typeof options.onOpenGroup === 'function' ? options.onOpenGroup : null;
  const onOpenTask = typeof options.onOpenTask === 'function' ? options.onOpenTask : null;
  const renderMarkdown = typeof options.renderMarkdown === 'function' ? options.renderMarkdown : null;

  const card = mk(doc, 'section', 'grp-drawer-card req-detail-card');
  card.dataset.drawerCard = 'group';
  card.dataset.reqId = req.id;
  card.dataset.reqSource = req.source;

  const head = mk(doc, 'div', 'grp-drawer-head');
  head.append(mk(doc, 'h3', null, t(req.source === 'formal' ? 'req.detail_formal' : 'req.detail_split')));
  const headActs = mk(doc, 'div', 'req-detail-actions');
  if (req.source === 'formal' && onOpenGroup) {
    headActs.append(mkBtn(doc, 'tt-btn grp-jump-btn', t('req.jump_group'), () => onOpenGroup(req.id)));
  }
  const directParentId = req.parentId || req.rootTaskId;
  const directParentExists = req.parentId ? req.parentExists : req.rootExists;
  if (directParentId && directParentExists && onOpenTask && directParentId !== String(task.id || '')) {
    const pBtn = mkBtn(doc, 'tt-btn grp-jump-btn', t('req.jump_parent'), () => onOpenTask(directParentId));
    pBtn.dataset.parentTaskJump = directParentId;
    headActs.append(pBtn);
  }
  if (req.rootTaskId && req.parentId && req.rootTaskId !== req.parentId && req.rootExists && onOpenTask && req.rootTaskId !== String(task.id || '')) {
    const rBtn = mkBtn(doc, 'tt-btn grp-jump-btn', t('req.jump_root'), () => onOpenTask(req.rootTaskId));
    rBtn.dataset.rootTaskJump = req.rootTaskId;
    headActs.append(rBtn);
  }
  if (headActs.children.length > 0) head.append(headActs);
  card.append(head);

  const titleRow = mk(doc, 'p', 'grp-drawer-title req-detail-title');
  titleRow.append(mk(doc, 'strong', null, req.title));
  if (req.project) titleRow.append(mk(doc, 'span', 'grp-proj', req.project));
  if (req.status) titleRow.append(mk(doc, 'span', `grp-status st-${req.status}`, reqStatusLabel(req.status)));
  if (req.orderLabel) titleRow.append(mk(doc, 'span', 'req-order-pill mono', req.orderLabel));
  if (req.orderTotal > 0) {
    titleRow.append(mk(doc, 'span', 'req-prog-pill mono', formatCompletionLabel(req.completedCount, req.orderTotal)));
  }
  card.append(titleRow);

  const metaBits = [];
  if (req.role && REQ_ROLE_ZH[req.role]) metaBits.push(t('req.role_meta', { role: reqRoleLabel(req.role) }));
  if (req.directOrderIndex && req.directOrderTotal && req.orderTotal > 0 && req.directOrderTotal !== req.orderTotal) {
    metaBits.push(t('req.direct_meta', { idx: req.directOrderIndex, total: req.directOrderTotal }));
  }
  if (req.pr) metaBits.push(`PR #${req.pr}`);
  if (metaBits.length > 0) {
    card.append(mk(doc, 'p', 'grp-drawer-muted', metaBits.join(' · ')));
  }

  if (req.splitRationale) {
    const p = mk(doc, 'p', 'grp-drawer-line');
    p.append(mk(doc, 'span', 'grp-label', t('board.split_rationale_prefix')), mk(doc, 'span', null, req.splitRationale));
    card.append(p);
  }
  if (req.splitCriteria) {
    const p = mk(doc, 'p', 'grp-drawer-line');
    p.append(mk(doc, 'span', 'grp-label', t('req.criteria_prefix')), mk(doc, 'span', null, req.splitCriteria));
    card.append(p);
  }

  // Original quote block: honest empty state when immutable quote was never stored.
  const quoteBox = mk(doc, 'div', 'req-detail-quote-wrap');
  if (req.originalQuote.trim()) {
    const det = mk(doc, 'details', 'grp-drawer-quote req-detail-quote');
    det.open = true;
    det.append(mk(doc, 'summary', null, t('group.quote.head')), mk(doc, 'blockquote', 'grp-quote-text', req.originalQuote));
    quoteBox.append(det);
  } else {
    const missing = mk(doc, 'div', 'req-quote-missing');
    missing.dataset.quoteMissing = '1';
    missing.append(mk(doc, 'span', 'req-quote-missing-text', t('req.quote_missing')));
    const directId = req.parentId || req.rootTaskId;
    const directTitle = req.parentId ? req.parentTitle : req.rootTaskTitle;
    const directExists = req.parentId ? req.parentExists : req.rootExists;
    const paren = (titleStr, idStr) => (getLang() === 'en' ? `${titleStr} (${idStr})` : `${titleStr}（${idStr}）`);
    if (directId && directId !== String(task.id || '')) {
      const parentLabel = directTitle ? paren(directTitle, directId) : directId;
      if (directExists && onOpenTask) {
        const jump = mkBtn(doc, 'req-parent-link', t('req.jump_parent_named', { label: parentLabel }), () => onOpenTask(directId));
        jump.dataset.parentTaskJump = directId;
        missing.append(jump);
      } else {
        missing.append(mk(
          doc,
          'span',
          'grp-drawer-muted req-parent-missing',
          directExists ? t('req.parent_label', { label: parentLabel }) : t('req.parent_missing', { id: directId }),
        ));
      }
    }
    if (req.rootTaskId && req.parentId && req.rootTaskId !== req.parentId && req.rootTaskId !== String(task.id || '')) {
      const rootLabel = req.rootTaskTitle ? paren(req.rootTaskTitle, req.rootTaskId) : req.rootTaskId;
      if (req.rootExists && onOpenTask) {
        const rJump = mkBtn(doc, 'req-root-link', t('req.jump_root_named', { label: rootLabel }), () => onOpenTask(req.rootTaskId));
        rJump.dataset.rootTaskJump = req.rootTaskId;
        missing.append(rJump);
      } else {
        missing.append(mk(
          doc,
          'span',
          'grp-drawer-muted req-root-missing',
          req.rootExists ? t('req.root_label', { label: rootLabel }) : t('req.root_missing', { id: req.rootTaskId }),
        ));
      }
    }
    quoteBox.append(missing);
  }
  card.append(quoteBox);

  if (req.refinedSpec.trim()) {
    const specWrap = mk(doc, 'div', 'req-detail-spec');
    specWrap.append(mk(doc, 'h4', 'req-section-sub', t('req.spec_heading')));
    const specBody = mk(doc, 'div', 'grp-md req-spec-body');
    if (renderMarkdown) renderMarkdown(specBody, req.refinedSpec);
    else specBody.textContent = req.refinedSpec;
    specWrap.append(specBody);
    card.append(specWrap);
  }

  if (req.members.length > 0) {
    const sibWrap = mk(doc, 'div', 'req-detail-members');
    const sibHead = mk(doc, 'div', 'req-detail-members-head');
    sibHead.append(
      mk(doc, 'h4', 'req-section-sub', t('req.siblings_heading')),
      mk(doc, 'span', 'req-prog-pill mono', formatCompletionLabel(req.completedCount, req.orderTotal || req.members.length)),
    );
    sibWrap.append(sibHead);

    const ul = mk(doc, 'ul', 'req-member-list is-detail');
    for (const m of req.members) {
      const li = mk(
        doc,
        'li',
        `req-member-item${m.isCurrent ? ' is-current' : ''}${m.state === 'closed' ? ' is-closed' : ''}`,
      );
      li.dataset.memberId = m.id;
      const top = mk(doc, 'div', 'req-member-row');
      const left = mk(doc, 'div', 'req-member-left');
      if (m.orderLabel) left.append(mk(doc, 'span', 'req-order-pill mono', m.orderLabel));
      if (m.pr) left.append(mk(doc, 'span', 'req-pr-pill mono', `#${m.pr}`));
      if (onOpenTask && !m.isCurrent) {
        const lnk = mkBtn(doc, 'req-member-link', m.title, () => onOpenTask(m.id));
        lnk.dataset.switchTask = m.id;
        left.append(lnk);
      } else {
        left.append(mk(doc, 'span', 'req-member-name', m.title));
      }
      if (m.isCurrent) left.append(mk(doc, 'span', 'req-current-pill', t('req.current')));
      const right = mk(doc, 'div', 'req-member-right');
      right.append(mk(doc, 'span', `req-state-pill is-${m.state || 'ready'}`, reqStateLabel(m.state)));
      top.append(left, right);
      li.append(top);
      if (m.splitRationale) {
        li.append(mk(doc, 'p', 'req-member-rationale', `${t('board.split_rationale_prefix')}${m.splitRationale}`));
      }
      ul.append(li);
    }
    sibWrap.append(ul);
    card.append(sibWrap);
  }

  return card;
}
