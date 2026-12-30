// Shared lightweight scroll, <details> state, and active-editing guard.
// Pure ES module: zero DOM injection, zero Unicode So, zero external deps.

const INTERACTIVE_SELECTOR = 'input, textarea, select, [contenteditable="true"], [role="combobox"], [role="listbox"]';

/**
 * Return true when the user is actively typing, editing, or holding focus
 * inside an interactive form control or open custom dropdown within `root`.
 */
export function isEditingInside(root) {
  if (!root) return false;
  const doc = root.ownerDocument;
  const active = doc?.activeElement || null;
  if (active && typeof root.contains === 'function' && root.contains(active)) {
    const tag = String(active.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (active.getAttribute?.('contenteditable') === 'true') return true;
    if (active.getAttribute?.('role') === 'combobox' && active.getAttribute?.('aria-expanded') === 'true') return true;
    if (typeof active.closest === 'function' && active.closest(INTERACTIVE_SELECTOR)) {
      if (tag !== 'BUTTON' || active.getAttribute?.('aria-expanded') === 'true') return true;
    }
  }
  if (typeof root.querySelector === 'function') {
    if (root.querySelector('.is-open[data-model-select="1"], .ms-chain-item.is-editing')) return true;
  }
  return false;
}

/**
 * Capture scrollTop/scrollLeft of `targets` (elements or selectors within `scope`)
 * and return a restore function that puts them back after a DOM rebuild.
 */
export function captureScrollState(targets = [], { scope = null, includeDetails = false } = {}) {
  const saved = [];
  const seen = new Set();

  const record = (el, key = null) => {
    if (!el || seen.has(el)) return;
    seen.add(el);
    const top = Number(el.scrollTop) || 0;
    const left = Number(el.scrollLeft) || 0;
    saved.push({ el, key, top, left });
  };

  for (const item of targets) {
    if (!item) continue;
    if (typeof item === 'string') {
      if (scope && typeof scope.querySelectorAll === 'function') {
        const nodes = scope.querySelectorAll(item);
        nodes.forEach((node, idx) => record(node, { selector: item, index: idx }));
      }
    } else if (typeof item === 'object') {
      record(item, null);
    }
  }

  const openDetails = [];
  if (includeDetails && scope && typeof scope.querySelectorAll === 'function') {
    const details = scope.querySelectorAll('details');
    details.forEach((d, idx) => {
      if (d.open) {
        const key = d.dataset?.role || d.dataset?.key || d.id || String(idx);
        openDetails.push(key);
      }
    });
  }

  return function restore(nextScope = scope) {
    for (const entry of saved) {
      let target = entry.el;
      if (entry.key && nextScope && typeof nextScope.querySelectorAll === 'function') {
        const found = nextScope.querySelectorAll(entry.key.selector)[entry.key.index];
        if (found) target = found;
      }
      if (!target) continue;
      if (entry.top > 0 || target.scrollTop !== entry.top) {
        target.scrollTop = entry.top;
      }
      if (entry.left > 0 || target.scrollLeft !== entry.left) {
        target.scrollLeft = entry.left;
      }
    }
    if (openDetails.length && nextScope && typeof nextScope.querySelectorAll === 'function') {
      const openSet = new Set(openDetails);
      nextScope.querySelectorAll('details').forEach((d, idx) => {
        const key = d.dataset?.role || d.dataset?.key || d.id || String(idx);
        if (openSet.has(key)) d.open = true;
      });
    }
  };
}

/**
 * Capture a stable focus descriptor for an active element inside `root`
 * so DOM rebuilds can restore keyboard/button focus without scrolling.
 */
export function captureFocusTarget(root, doc = root?.ownerDocument) {
  if (!root || !doc) return null;
  const active = doc.activeElement || null;
  if (!active || active === root || typeof root.contains !== 'function' || !root.contains(active)) return null;
  const ds = active.dataset || {};
  const askCard = typeof active.closest === 'function' ? active.closest('[data-ask-id]') : null;
  const taskWrap = typeof active.closest === 'function' ? active.closest('[data-task-id]') : null;
  const agentWrap = typeof active.closest === 'function' ? active.closest('[data-agent-id]') : null;
  return {
    askId: askCard?.dataset?.askId || '',
    approvalFilter: ds.approvalFilter !== undefined ? String(ds.approvalFilter) : null,
    action: ds.action || '',
    askOption: ds.askOption !== undefined ? String(ds.askOption) : null,
    askGroup: ds.askGroup !== undefined ? String(ds.askGroup) : null,
    askFor: ds.askFor || '',
    taskId: ds.taskId || taskWrap?.dataset?.taskId || '',
    agentId: agentWrap?.dataset?.agentId || '',
    bossTab: ds.bossTab || '',
    days: ds.days || '',
    role: ds.role || '',
    tag: String(active.tagName || '').toUpperCase(),
    name: active.name || (typeof active.getAttribute === 'function' ? (active.getAttribute('name') || '') : ''),
    selectionStart: typeof active.selectionStart === 'number' ? active.selectionStart : null,
    selectionEnd: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
    selectionDirection: typeof active.selectionDirection === 'string' ? active.selectionDirection : null,
  };
}

/**
 * Restore focus captured by `captureFocusTarget` inside rebuilt `root`.
 * Returns true if focus was restored onto a matching element.
 */
export function restoreFocusTarget(root, saved) {
  if (!root || !saved || typeof root.querySelectorAll !== 'function') return false;
  const candidates = [...root.querySelectorAll('button, input, textarea, [tabindex]')].filter(
    (n) => n && !n.hidden && !n.disabled,
  );
  const match = candidates.find((n) => {
    const ds = n.dataset || {};
    if (saved.approvalFilter !== null) {
      return ds.approvalFilter !== undefined && String(ds.approvalFilter) === saved.approvalFilter;
    }
    if (saved.askId) {
      const card = typeof n.closest === 'function' ? n.closest('[data-ask-id]') : null;
      if (!card || card.dataset?.askId !== saved.askId) return false;
      if (saved.askOption !== null) {
        return String(ds.askOption ?? '') === saved.askOption && String(ds.askGroup ?? '') === String(saved.askGroup ?? '');
      }
      if (saved.action) return ds.action === saved.action;
      if (saved.name) return (typeof n.getAttribute === 'function' ? n.getAttribute('name') : '') === saved.name;
      return String(n.tagName || '').toUpperCase() === saved.tag;
    }
    if (saved.bossTab) return ds.bossTab === saved.bossTab;
    if (saved.days) return ds.days === saved.days;
    if (saved.action) {
      if (ds.action !== saved.action) return false;
      if (saved.askFor && ds.askFor !== saved.askFor) return false;
      if (saved.taskId) {
        const tid = ds.taskId || (typeof n.closest === 'function' ? n.closest('[data-task-id]')?.dataset?.taskId : '') || '';
        if (tid !== saved.taskId) return false;
      }
      if (saved.agentId) {
        const aid = (typeof n.closest === 'function' ? n.closest('[data-agent-id]')?.dataset?.agentId : '') || '';
        if (aid !== saved.agentId) return false;
      }
      return true;
    }
    if (saved.tag === 'INPUT' || saved.tag === 'TEXTAREA') {
      if (String(n.tagName || '').toUpperCase() !== saved.tag) return false;
      if (saved.role && ds.role === saved.role) return true;
      if (saved.name && (n.name || (typeof n.getAttribute === 'function' ? n.getAttribute('name') : '')) === saved.name) return true;
      return false;
    }
    return false;
  });
  if (match && typeof match.focus === 'function') {
    match.focus({ preventScroll: true });
    if (saved.selectionStart !== null && typeof match.setSelectionRange === 'function') {
      try {
        match.setSelectionRange(saved.selectionStart, saved.selectionEnd ?? saved.selectionStart, saved.selectionDirection || undefined);
      } catch { /* non-selectable input type */ }
    }
    return true;
  }
  return false;
}
