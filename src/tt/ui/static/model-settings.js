// Shared Global Model & Fallback Settings Modal + Task Detail "模型" Tab.
// Pure ES module: strict DOM APIs + textContent only; no raw HTML injection,
// zero Unicode So emoji, zero native select elements, zero external URLs.

import { captureScrollState, isEditingInside } from './scroll-guard.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export const EFFORT_OPTIONS = Object.freeze([
  { value: 'default', label: 'default（系統預設）' },
  { value: 'low', label: 'low（低）' },
  { value: 'medium', label: 'medium（中）' },
  { value: 'high', label: 'high（高）' },
  { value: 'xhigh', label: 'xhigh（極高）' },
  { value: 'ultra', label: 'ultra（超高）' },
  { value: 'max', label: 'max（最大）' },
]);

export const EFFORT_SET = new Set(EFFORT_OPTIONS.map((o) => o.value));
export const MAX_FALLBACK_ITEMS = 8;
export const RUNNER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_./:+-]{0,127}$/;
export const STAGE_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,24}$/;

export const EXECUTION_STATUS_META = Object.freeze({
  configured: { label: '已配置待派工', tone: 'neutral', desc: '設定已生效，尚無執行器回報實際採用' },
  dispatched: { label: '已派發', tone: 'info', desc: '已送出派工指示，等待執行器回報採用結果' },
  adopted: { label: '已採用', tone: 'ok', desc: '執行器已回報實際採用主力模型' },
  fallback_used: { label: '已切換備援', tone: 'warn', desc: '主力不可用，執行器已回報採用備援候選' },
  unsupported: { label: '不支援', tone: 'danger', desc: '目前候選清單無可用執行器支援' },
});

const SOURCE_LABELS = Object.freeze({
  'global.default': '沿用全域預設',
  'global.stage': '沿用全域站點設定',
  task_override: '此任務自訂覆蓋',
  legacy_task: '舊版任務設定',
});

const DIAGNOSTIC_LABELS = Object.freeze({
  invalid_model_config: '模型設定檔格式損壞，目前採唯讀保護（避免覆蓋原檔）。請修正設定檔後重新載入。',
  invalid_task_model_config: '任務模型覆蓋檔格式損壞，目前採唯讀保護（避免覆蓋原檔）。請修正檔案後重新載入。',
  invalid_pipelines: '流水線設定檔有警示，部分站點採預設藍圖顯示。',
  unknown_stage: '目前任務站點不在對應流水線中，暫時套用全域保底預設。',
  invalid_legacy_model: '舊版任務模型資料格式異常，已略過無效欄位。',
  invalid_legacy_fallback: '舊版任務備援鏈格式異常，已略過無效欄位。',
  historical_receipt: '既有執行回執屬於較舊的設定版本，目前顯示為已配置待派工。',
});

const ICON_PATHS = Object.freeze({
  sliders: 'M2 4h5v2H2zM9 3h2v4H9zM11 4h3v2h-3zM2 10h2v2H2zM5 9h2v4H5zM8 10h6v2H8z',
  chevronDown: 'M3 5h2v2H3zM5 7h2v2H5zM7 9h2v2H7zM9 7h2v2H9zM11 5h2v2h-2z',
  chevronUp: 'M3 9h2v2H3zM5 7h2v2H5zM7 5h2v2H7zM9 7h2v2H9zM11 9h2v2h-2z',
  close: 'M3 3h2v2H3zM11 3h2v2h-2zM5 5h2v2H5zM9 5h2v2H9zM7 7h2v2H7zM5 9h2v2H5zM9 9h2v2H9zM3 11h2v2H3zM11 11h2v2h-2z',
  refresh: 'M5 2h6v2H5zM11 1h2v4h-2zM3 4h2v7H3zM5 12h6v2H5zM11 10h2v2h-2z',
  plus: 'M7 3h2v10H7zM3 7h10v2H3z',
  trash: 'M5 2h6v2H5zM3 4h10v2H3zM4 6h8v8H4zM6 8h1v4H6zM9 8h1v4H9z',
  arrowUp: 'M7 3h2v2H7zM5 5h6v2H5zM3 7h10v2H3zM7 9h2v4H7z',
  arrowDown: 'M7 3h2v4H7zM3 7h10v2H3zM5 9h6v2H5zM7 11h2v2H7z',
  alert: 'M7 2h2v2H7zM6 4h4v2H6zM5 6h6v2H5zM4 8h8v2H4zM3 10h10v3H3z',
  undo: 'M6 3h2v2H6zM4 5h2v2H4zM2 7h10v2H2zM11 9h2v3h-2zM5 11h6v2H5z',
  edit: 'M11 2h2v2h-2zM9 4h2v2H9zM7 6h2v2H7zM5 8h2v2H5zM3 10h2v3H3zM5 11h2v2H5z',
  check: 'M12 4h2v2h-2zM10 6h2v2h-2zM8 8h2v2H8zM6 10h2v2H6zM4 8h2v2H4zM2 6h2v2H2z',
});

let uidSeq = 0;
function nextUid(prefix = 'ms') {
  uidSeq += 1;
  return `${prefix}-${uidSeq}`;
}

function newRequestId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => Math.floor(Math.random() * 16).toString(16));
}

function el(doc, tag, cls, text) {
  const n = doc.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
}

export function makeModelIcon(doc, name, size = 14) {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('class', 'ms-ic');
  const path = doc.createElementNS(SVG_NS, 'path');
  path.setAttribute('fill', 'currentColor');
  path.setAttribute('d', ICON_PATHS[name] || ICON_PATHS.sliders);
  svg.append(path);
  return svg;
}

function cloneJson(v) {
  return JSON.parse(JSON.stringify(v));
}

export function defaultGlobalConfig() {
  return {
    version: 1,
    revision: 0,
    default: { runner: 'auto', model: 'default', effort: 'medium', fallback: [] },
    stages: {},
  };
}

export function normalizeSpecFields(spec = {}) {
  const out = {};
  const runner = typeof spec?.runner === 'string' ? spec.runner.trim() : '';
  const model = typeof spec?.model === 'string' ? spec.model.trim() : '';
  const effort = typeof spec?.effort === 'string' ? spec.effort.trim() : '';
  if (runner) out.runner = runner;
  if (model) out.model = model;
  if (effort) out.effort = effort;
  return out;
}

export function specEquals(a, b) {
  return Boolean(a && b)
    && String(a.runner || '') === String(b.runner || '')
    && String(a.model || '') === String(b.model || '')
    && String(a.effort || '') === String(b.effort || '');
}

export function formatSpecShort(spec) {
  if (!spec || typeof spec !== 'object') return 'auto / default';
  const r = spec.runner || 'auto';
  const m = spec.model || 'default';
  const e = spec.effort && spec.effort !== 'default' ? ` · ${spec.effort}` : '';
  return `${r} / ${m}${e}`;
}

export function describeEffectiveSource(effective) {
  const sources = effective?.sources || {};
  const p = sources.primary || 'global.default';
  const f = sources.fallback || p;
  if (p === 'task_override' || f === 'task_override') {
    return { key: 'task_override', label: SOURCE_LABELS.task_override, tone: 'accent' };
  }
  if (p === 'legacy_task' || f === 'legacy_task') {
    return { key: 'legacy_task', label: SOURCE_LABELS.legacy_task, tone: 'warn' };
  }
  if (p === 'global.stage' || f === 'global.stage') {
    return { key: 'global.stage', label: SOURCE_LABELS['global.stage'], tone: 'info' };
  }
  return { key: 'global.default', label: SOURCE_LABELS['global.default'], tone: 'neutral' };
}

export function describeExecutionStatus(status) {
  return EXECUTION_STATUS_META[status] || EXECUTION_STATUS_META.configured;
}

export function describeDiagnostic(diag) {
  if (!diag || typeof diag !== 'object') return '';
  if (diag.code && DIAGNOSTIC_LABELS[diag.code]) return DIAGNOSTIC_LABELS[diag.code];
  if (diag.message) return String(diag.message);
  return String(diag.code || '設定診斷訊息');
}

export function validateModelSpec(spec, { allowPartial = false } = {}) {
  const runner = typeof spec?.runner === 'string' ? spec.runner.trim() : '';
  const model = typeof spec?.model === 'string' ? spec.model.trim() : '';
  const effort = typeof spec?.effort === 'string' ? spec.effort.trim() : '';
  if (!allowPartial && !runner) return '請先選擇或輸入執行器';
  if (runner && !RUNNER_RE.test(runner)) return '執行器 ID 格式無效（限英數與 _.-，最長 64 字）';
  if (!allowPartial && !model) return '請先選擇或輸入模型 ID';
  if (model && !MODEL_RE.test(model)) return '模型 ID 格式無效（限英數與 _./:+-，最長 128 字）';
  if (!allowPartial && !effort) return '請選擇推理強度';
  if (effort && !EFFORT_SET.has(effort)) return '推理強度必須為 default/low/medium/high/xhigh/ultra/max';
  return '';
}

export function extractCatalogSuggestions(catalog) {
  const list = Array.isArray(catalog) ? catalog : [];
  const runners = new Set(['auto']);
  const modelsByRunner = new Map();
  const runnersByModel = new Map();
  const allModels = new Set(['default']);
  const effortsByKey = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const r = String(item.runner || '').trim();
    const m = String(item.model || '').trim();
    if (r) runners.add(r);
    if (m) allModels.add(m);
    if (r && m) {
      if (!modelsByRunner.has(r)) modelsByRunner.set(r, new Set(['default']));
      modelsByRunner.get(r).add(m);
      const mLower = m.toLowerCase();
      if (mLower !== 'default' && mLower !== 'auto') {
        if (!runnersByModel.has(m)) runnersByModel.set(m, new Set());
        runnersByModel.get(m).add(r);
      }
      if (Array.isArray(item.efforts) && item.efforts.length) {
        effortsByKey.set(`${r}\u0000${m}`, item.efforts.filter((e) => EFFORT_SET.has(e)));
      }
    }
  }
  return {
    runners: [...runners],
    modelsFor(runner) {
      const r = String(runner || '').trim();
      if (r && modelsByRunner.has(r)) return [...modelsByRunner.get(r)];
      return [...allModels];
    },
    uniqueRunnerForModel(model) {
      const m = String(model || '').trim();
      if (!m || m.toLowerCase() === 'default' || m.toLowerCase() === 'auto') return '';
      const hit = runnersByModel.get(m);
      if (hit && hit.size === 1) return [...hit][0];
      return '';
    },
    effortsFor(runner, model, currentEffort = '', { includeCurrent = true } = {}) {
      const k = `${String(runner || '').trim()}\u0000${String(model || '').trim()}`;
      const hit = effortsByKey.get(k);
      if (hit && hit.length) {
        const set = new Set(['default', ...hit]);
        if (includeCurrent && currentEffort && EFFORT_SET.has(currentEffort)) set.add(currentEffort);
        return EFFORT_OPTIONS.filter((o) => set.has(o.value));
      }
      return [...EFFORT_OPTIONS];
    },
  };
}

function pickEffortForModel(opts, currentEffort) {
  if (opts.some((o) => o.value === currentEffort)) return currentEffort;
  if (opts.length === 1) return opts[0].value;
  if (opts.some((o) => o.value === 'medium')) return 'medium';
  return opts[0]?.value || 'default';
}

export function maybeAutoLinkRunner(currentRunner, selectedModel, catalogHelper) {
  const cur = String(currentRunner || '').trim().toLowerCase();
  if (cur && cur !== 'auto') return '';
  if (!catalogHelper || typeof catalogHelper.uniqueRunnerForModel !== 'function') return '';
  return catalogHelper.uniqueRunnerForModel(selectedModel);
}

export function describeAutoRunnerHint(runner, model, catalogHelper) {
  const r = String(runner || '').trim().toLowerCase();
  const m = String(model || '').trim();
  if (r !== 'auto' || !m || m.toLowerCase() === 'default' || m.toLowerCase() === 'auto') return '';
  const inferred = catalogHelper && typeof catalogHelper.uniqueRunnerForModel === 'function'
    ? catalogHelper.uniqueRunnerForModel(m)
    : '';
  if (inferred) {
    return `目前執行器為 auto，派工將不自動帶入 --agent；建議切換為 ${inferred}`;
  }
  return '目前執行器為 auto，派工將不自動帶入 --agent；請指定具體執行器';
}

export function nonTerminalStages(pipeline) {
  const stages = Array.isArray(pipeline?.stages) ? pipeline.stages : [];
  return stages.filter((s) => s && s.key && s.staffing !== 'terminal');
}

export function resolveStagePreview(config, stageKey, explicitFallbackMode = null) {
  const def = config?.default || defaultGlobalConfig().default;
  const stageRule = (config?.stages && config.stages[stageKey]) || null;
  const hasPrimary = Boolean(stageRule && (stageRule.runner || stageRule.model || stageRule.effort));
  const hasFallback = Boolean(stageRule && Array.isArray(stageRule.fallback));
  const primary = {
    runner: (stageRule && stageRule.runner) || def.runner || 'auto',
    model: (stageRule && stageRule.model) || def.model || 'default',
    effort: (stageRule && stageRule.effort) || def.effort || 'medium',
  };
  const fallbackMode = explicitFallbackMode
    || (!hasFallback ? 'inherit' : (stageRule.fallback.length === 0 ? 'disabled' : 'custom'));
  const rawFallback = fallbackMode === 'inherit'
    ? (Array.isArray(def.fallback) ? def.fallback : [])
    : (fallbackMode === 'disabled' ? [] : (Array.isArray(stageRule?.fallback) ? stageRule.fallback : []));
  const fallback = rawFallback.filter((item) => !specEquals(item, primary));
  return {
    primary,
    fallback,
    fallbackMode,
    isCustom: hasPrimary || fallbackMode !== 'inherit',
    hasPrimary,
    hasFallback: fallbackMode !== 'inherit',
  };
}

export function canonicalizeGlobalConfig(cfg, fallbackRevision = 0) {
  const src = cfg && typeof cfg === 'object' ? cfg : defaultGlobalConfig();
  const def = src.default || {};
  const primary = {
    runner: String(def.runner || 'auto').trim() || 'auto',
    model: String(def.model || 'default').trim() || 'default',
    effort: EFFORT_SET.has(def.effort) ? def.effort : 'medium',
  };
  const defFb = Array.isArray(def.fallback)
    ? def.fallback.slice(0, MAX_FALLBACK_ITEMS).map((x) => ({
      runner: String(x?.runner || '').trim(),
      model: String(x?.model || '').trim(),
      effort: EFFORT_SET.has(x?.effort) ? x.effort : 'default',
    })).filter((x) => x.runner && x.model && !specEquals(x, primary))
    : [];
  const stagesOut = {};
  for (const key of Object.keys(src.stages || {}).sort()) {
    if (!STAGE_KEY_RE.test(key)) continue;
    const rule = src.stages[key];
    if (!rule || typeof rule !== 'object') continue;
    const next = {};
    if (typeof rule.runner === 'string' && rule.runner.trim()) next.runner = rule.runner.trim();
    if (typeof rule.model === 'string' && rule.model.trim()) next.model = rule.model.trim();
    if (typeof rule.effort === 'string' && EFFORT_SET.has(rule.effort)) next.effort = rule.effort;
    if (Array.isArray(rule.fallback)) {
      next.fallback = rule.fallback.slice(0, MAX_FALLBACK_ITEMS).map((x) => ({
        runner: String(x?.runner || '').trim(),
        model: String(x?.model || '').trim(),
        effort: EFFORT_SET.has(x?.effort) ? x.effort : 'default',
      })).filter((x) => x.runner && x.model);
    }
    if (Object.keys(next).length > 0) stagesOut[key] = next;
  }
  return {
    version: 1,
    revision: Number.isInteger(src.revision) && src.revision >= 0 ? src.revision : fallbackRevision,
    default: { ...primary, fallback: defFb },
    stages: stagesOut,
  };
}

// ---------------- Accessible Custom Dropdown & Combobox Manager (Zero native select)

export function createDropdownManager(doc) {
  let active = null;
  const onDocClick = (ev) => {
    if (active && !active.contains(ev.target)) {
      active.close({ restoreFocus: false });
    }
  };
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('click', onDocClick);
  }
  return {
    open(entry) {
      if (active && active !== entry) active.close({ restoreFocus: false });
      active = entry;
    },
    closed(entry) {
      if (active === entry) active = null;
    },
    closeAll() {
      if (active) active.close({ restoreFocus: false });
      active = null;
    },
    dispose() {
      this.closeAll();
      if (doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('click', onDocClick);
      }
    },
  };
}

export function createCustomSelect({
  doc,
  manager,
  ariaLabel,
  options = [],
  value = '',
  disabled = false,
  className = '',
  dataset = {},
  onChange = () => {},
}) {
  const wrap = el(doc, 'div', `ms-select ${className}`.trim());
  wrap.dataset.modelSelect = '1';
  for (const [k, v] of Object.entries(dataset)) wrap.dataset[k] = String(v);

  const listId = nextUid('ms-lb');
  const trigger = el(doc, 'button', 'ms-select-trigger');
  trigger.type = 'button';
  trigger.disabled = Boolean(disabled);
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', listId);
  if (ariaLabel) trigger.setAttribute('aria-label', ariaLabel);

  const labelSpan = el(doc, 'span', 'ms-select-val', '');
  const caret = makeModelIcon(doc, 'chevronDown', 12);
  trigger.append(labelSpan, caret);

  const listbox = el(doc, 'div', 'ms-listbox');
  listbox.id = listId;
  listbox.setAttribute('role', 'listbox');
  listbox.hidden = true;

  let items = options.map((o) => ({ value: String(o.value), label: String(o.label ?? o.value), disabled: Boolean(o.disabled) }));
  let currentValue = String(value ?? '');
  let open = false;
  let activeIdx = Math.max(0, items.findIndex((o) => o.value === currentValue));

  const syncLabel = () => {
    const hit = items.find((o) => o.value === currentValue);
    labelSpan.textContent = hit ? hit.label : (currentValue || '請選擇');
  };

  const renderOptions = () => {
    listbox.replaceChildren();
    items.forEach((opt, idx) => {
      const btn = el(doc, 'button', 'ms-option' + (opt.value === currentValue ? ' is-selected' : '') + (idx === activeIdx ? ' is-active' : ''), opt.label);
      btn.type = 'button';
      btn.disabled = opt.disabled;
      btn.dataset.value = opt.value;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(opt.value === currentValue));
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (opt.disabled) return;
        pick(opt.value, true);
      });
      listbox.append(btn);
    });
  };

  const entry = {
    contains: (target) => wrap.contains(target),
    close: ({ restoreFocus = false } = {}) => {
      if (!open) return;
      open = false;
      listbox.hidden = true;
      wrap.classList.remove('is-open');
      trigger.setAttribute('aria-expanded', 'false');
      manager?.closed(entry);
      if (restoreFocus && typeof trigger.focus === 'function') trigger.focus();
    },
  };

  const openList = () => {
    if (trigger.disabled || open) return;
    manager?.open(entry);
    open = true;
    activeIdx = Math.max(0, items.findIndex((o) => o.value === currentValue));
    renderOptions();
    listbox.hidden = false;
    wrap.classList.add('is-open');
    trigger.setAttribute('aria-expanded', 'true');
  };

  const pick = (nextVal, emit) => {
    const prev = currentValue;
    currentValue = String(nextVal);
    syncLabel();
    entry.close({ restoreFocus: emit });
    if (emit && currentValue !== prev) onChange(currentValue);
  };

  const move = (delta) => {
    if (!items.length) return;
    let next = activeIdx;
    for (let step = 0; step < items.length; step += 1) {
      next = (next + delta + items.length) % items.length;
      if (!items[next].disabled) {
        activeIdx = next;
        renderOptions();
        return;
      }
    }
  };

  const onKeyDown = (ev) => {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      ev.stopPropagation();
      if (!open) openList();
      else move(1);
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      ev.stopPropagation();
      if (!open) openList();
      else move(-1);
    } else if (ev.key === 'Home' && open) {
      ev.preventDefault();
      ev.stopPropagation();
      activeIdx = Math.max(0, items.findIndex((o) => !o.disabled));
      renderOptions();
    } else if (ev.key === 'End' && open) {
      ev.preventDefault();
      ev.stopPropagation();
      for (let i = items.length - 1; i >= 0; i -= 1) {
        if (!items[i].disabled) { activeIdx = i; break; }
      }
      renderOptions();
    } else if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      ev.stopPropagation();
      if (!open) openList();
      else if (items[activeIdx] && !items[activeIdx].disabled) pick(items[activeIdx].value, true);
    } else if (ev.key === 'Escape' && open) {
      ev.preventDefault();
      ev.stopPropagation();
      entry.close({ restoreFocus: true });
    } else if (ev.key === 'Tab' && open) {
      entry.close({ restoreFocus: false });
    }
  };

  trigger.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (open) entry.close({ restoreFocus: false });
    else openList();
  });
  trigger.addEventListener('keydown', onKeyDown);
  listbox.addEventListener('keydown', onKeyDown);

  syncLabel();
  wrap.append(trigger, listbox);

  return {
    el: wrap,
    trigger,
    listbox,
    getValue: () => currentValue,
    setValue(v) {
      currentValue = String(v ?? '');
      syncLabel();
      if (open) renderOptions();
    },
    setOptions(nextOpts, nextVal) {
      items = nextOpts.map((o) => ({ value: String(o.value), label: String(o.label ?? o.value), disabled: Boolean(o.disabled) }));
      if (nextVal !== undefined) currentValue = String(nextVal);
      syncLabel();
      if (open) renderOptions();
    },
    close: entry.close,
  };
}

export function createComboPicker({
  doc,
  manager,
  ariaLabel,
  placeholder = '',
  suggestions = [],
  value = '',
  disabled = false,
  className = '',
  dataset = {},
  onChange = () => {},
}) {
  const wrap = el(doc, 'div', `ms-combo ${className}`.trim());
  wrap.dataset.modelSelect = '1';
  for (const [k, v] of Object.entries(dataset)) wrap.dataset[k] = String(v);

  const listId = nextUid('ms-cb');
  const row = el(doc, 'div', 'ms-combo-row');
  const input = el(doc, 'input', 'ms-combo-input');
  input.type = 'text';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.value = String(value ?? '');
  input.placeholder = placeholder;
  input.disabled = Boolean(disabled);
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false');
  input.setAttribute('aria-controls', listId);
  if (ariaLabel) input.setAttribute('aria-label', ariaLabel);

  const toggleBtn = el(doc, 'button', 'ms-combo-toggle');
  toggleBtn.type = 'button';
  toggleBtn.disabled = Boolean(disabled);
  toggleBtn.setAttribute('aria-label', `展開${ariaLabel || '建議清單'}`);
  toggleBtn.append(makeModelIcon(doc, 'chevronDown', 12));

  row.append(input, toggleBtn);

  const listbox = el(doc, 'div', 'ms-listbox');
  listbox.id = listId;
  listbox.setAttribute('role', 'listbox');
  listbox.hidden = true;

  let allSuggestions = [...new Set((suggestions || []).map((s) => String(s).trim()).filter(Boolean))];
  let filtered = [...allSuggestions];
  let open = false;
  let activeIdx = -1;

  const entry = {
    contains: (target) => wrap.contains(target),
    close: ({ restoreFocus = false } = {}) => {
      if (!open) return;
      open = false;
      listbox.hidden = true;
      wrap.classList.remove('is-open');
      input.setAttribute('aria-expanded', 'false');
      manager?.closed(entry);
      if (restoreFocus && typeof input.focus === 'function') input.focus();
    },
  };

  const renderList = (filterText = '') => {
    const q = String(filterText || '').trim().toLowerCase();
    filtered = q ? allSuggestions.filter((s) => s.toLowerCase().includes(q)) : [...allSuggestions];
    listbox.replaceChildren();
    if (filtered.length === 0) {
      const hint = el(doc, 'div', 'ms-option-empty', '無符合目錄建議，將使用您輸入的自訂 ID');
      listbox.append(hint);
      activeIdx = -1;
      return;
    }
    if (activeIdx >= filtered.length) activeIdx = filtered.length - 1;
    filtered.forEach((item, idx) => {
      const selected = item === input.value.trim();
      const btn = el(doc, 'button', 'ms-option' + (selected ? ' is-selected' : '') + (idx === activeIdx ? ' is-active' : ''), item);
      btn.type = 'button';
      btn.dataset.value = item;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(selected));
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        input.value = item;
        entry.close({ restoreFocus: true });
        onChange(item);
      });
      listbox.append(btn);
    });
  };

  const openList = (showAll = false) => {
    if (input.disabled) return;
    manager?.open(entry);
    open = true;
    activeIdx = -1;
    renderList(showAll ? '' : input.value);
    listbox.hidden = false;
    wrap.classList.add('is-open');
    input.setAttribute('aria-expanded', 'true');
  };

  input.addEventListener('input', () => {
    onChange(input.value);
    if (open) renderList(input.value);
  });

  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      ev.stopPropagation();
      if (!open) openList(true);
      else if (filtered.length) {
        activeIdx = (activeIdx + 1) % filtered.length;
        renderList(input.value);
      }
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      ev.stopPropagation();
      if (!open) openList(true);
      else if (filtered.length) {
        activeIdx = (activeIdx - 1 + filtered.length) % filtered.length;
        renderList(input.value);
      }
    } else if (ev.key === 'Enter' && open && activeIdx >= 0 && filtered[activeIdx]) {
      ev.preventDefault();
      ev.stopPropagation();
      input.value = filtered[activeIdx];
      entry.close({ restoreFocus: true });
      onChange(input.value);
    } else if (ev.key === 'Escape' && open) {
      ev.preventDefault();
      ev.stopPropagation();
      entry.close({ restoreFocus: true });
    } else if (ev.key === 'Tab' && open) {
      entry.close({ restoreFocus: false });
    }
  });

  toggleBtn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (open) entry.close({ restoreFocus: false });
    else openList(true);
  });

  wrap.append(row, listbox);
  return {
    el: wrap,
    input,
    toggleBtn,
    listbox,
    getValue: () => input.value.trim(),
    setValue(v) {
      input.value = String(v ?? '');
      if (open) renderList(input.value);
    },
    setSuggestions(nextList) {
      allSuggestions = [...new Set((nextList || []).map((s) => String(s).trim()).filter(Boolean))];
      if (open) renderList('');
    },
    close: entry.close,
  };
}

// ---------------- Reusable Ordered Fallback Chain Editor

function buildFallbackChainEditor({
  doc,
  manager,
  catalogHelper,
  chain = [],
  primarySpec = null,
  disabled = false,
  scopeLabel = '',
  draftState = null,
  onEditEnd = null,
  onChange = () => {},
}) {
  const wrap = el(doc, 'div', 'ms-chain-editor');
  const items = Array.isArray(chain) ? chain.map((x) => ({ ...x })) : [];
  const addDraft = draftState && typeof draftState === 'object'
    ? draftState
    : { runner: '', model: '', effort: 'medium' };
  if (typeof addDraft.runner !== 'string') addDraft.runner = '';
  if (typeof addDraft.model !== 'string') addDraft.model = '';
  if (typeof addDraft.effort !== 'string' || !EFFORT_SET.has(addDraft.effort)) addDraft.effort = 'medium';
  let editingIdx = -1;
  let editDraft = null;
  let addError = '';

  const listWrap = el(doc, 'div', 'ms-chain-list-wrap');
  const addWrap = el(doc, 'div', 'ms-chain-add-wrap');
  const errEl = el(doc, 'p', 'ms-inline-error', '');
  errEl.setAttribute('role', 'alert');
  errEl.hidden = true;

  function showErr(msg) {
    addError = msg || '';
    errEl.textContent = addError;
    errEl.hidden = !addError;
  }

  function emit() {
    onChange(items.map((x) => ({ runner: x.runner, model: x.model, effort: x.effort })));
  }

  function validateCandidate(cand, skipIdx = -1) {
    const err = validateModelSpec(cand, { allowPartial: false });
    if (err) return err;
    if (primarySpec && specEquals(cand, primarySpec)) {
      return '備援候選與目前主力相同，請選擇其他模型或強度';
    }
    if (items.some((x, i) => i !== skipIdx && specEquals(x, cand))) {
      return '備援鏈中已存在相同候選';
    }
    return '';
  }

  function renderList() {
    listWrap.replaceChildren();
    if (items.length === 0) {
      listWrap.append(el(doc, 'p', 'ms-muted ms-chain-empty', '目前未設定備援候選（主力不可用時不自動降級）'));
      return;
    }
    const ol = el(doc, 'ol', 'ms-chain-list');
    items.forEach((item, idx) => {
      if (editingIdx === idx && editDraft) {
        const li = el(doc, 'li', 'ms-chain-item is-editing');
        li.dataset.index = String(idx);
        li.dataset.editing = '1';

        const topRow = el(doc, 'div', 'ms-chain-edit-head');
        topRow.append(
          el(doc, 'span', 'ms-chain-rank mono', `#${idx + 1}`),
          el(doc, 'span', 'ms-muted', '編輯備援候選'),
        );

        const editGrid = el(doc, 'div', 'ms-chain-edit-grid');
        let editModelPicker = null;
        let editEffortSel = null;
        const editHintEl = el(doc, 'p', 'ms-hint is-warn', '');
        editHintEl.dataset.role = 'auto-runner-hint';

        const syncEditAutoHint = () => {
          const msg = describeAutoRunnerHint(editDraft.runner, editDraft.model, catalogHelper);
          editHintEl.textContent = msg;
          editHintEl.hidden = !msg;
        };

        const syncEditEfforts = (runnerVal, modelVal, { includeCurrent = false } = {}) => {
          if (!editEffortSel) return;
          const opts = catalogHelper.effortsFor(runnerVal, modelVal, editDraft.effort, { includeCurrent });
          const nextEff = pickEffortForModel(opts, editDraft.effort);
          editDraft.effort = nextEff;
          editEffortSel.setOptions(opts, nextEff);
        };

        const editRunnerPicker = createComboPicker({
          doc,
          manager,
          ariaLabel: `${scopeLabel} 編輯第 ${idx + 1} 備援執行器`,
          placeholder: '執行器 (如 codex)',
          suggestions: catalogHelper.runners.filter((r) => r !== 'auto'),
          value: editDraft.runner,
          disabled,
          dataset: { field: 'fallback-edit-runner' },
          onChange(val) {
            editDraft.runner = val.trim();
            showErr('');
            if (editModelPicker) {
              editModelPicker.setSuggestions(catalogHelper.modelsFor(editDraft.runner).filter((m) => m !== 'default'));
            }
            syncEditEfforts(editDraft.runner, editDraft.model, { includeCurrent: false });
            syncEditAutoHint();
          },
        });

        editModelPicker = createComboPicker({
          doc,
          manager,
          ariaLabel: `${scopeLabel} 編輯第 ${idx + 1} 備援模型`,
          placeholder: '模型 ID (如 gpt-6.3-astra)',
          suggestions: catalogHelper.modelsFor(editDraft.runner).filter((m) => m !== 'default'),
          value: editDraft.model,
          disabled,
          dataset: { field: 'fallback-edit-model' },
          onChange(val) {
            editDraft.model = val.trim();
            showErr('');
            const linked = maybeAutoLinkRunner(editDraft.runner, editDraft.model, catalogHelper);
            if (linked) {
              editDraft.runner = linked;
              editRunnerPicker.setValue(linked);
              editModelPicker.setSuggestions(catalogHelper.modelsFor(linked).filter((m) => m !== 'default'));
            }
            syncEditEfforts(editDraft.runner, editDraft.model, { includeCurrent: false });
            syncEditAutoHint();
          },
        });

        editEffortSel = createCustomSelect({
          doc,
          manager,
          ariaLabel: `${scopeLabel} 編輯第 ${idx + 1} 備援推理強度`,
          options: catalogHelper.effortsFor(editDraft.runner, editDraft.model, editDraft.effort, { includeCurrent: true }),
          value: editDraft.effort || 'default',
          disabled,
          dataset: { field: 'fallback-edit-effort' },
          onChange(val) {
            editDraft.effort = val;
            showErr('');
          },
        });

        editGrid.append(editRunnerPicker.el, editModelPicker.el, editEffortSel.el);
        syncEditAutoHint();

        const editActs = el(doc, 'div', 'ms-chain-edit-acts');
        const saveBtn = el(doc, 'button', 'ms-btn ms-btn-xs is-primary');
        saveBtn.type = 'button';
        saveBtn.dataset.action = 'fallback-edit-save';
        saveBtn.disabled = disabled;
        saveBtn.setAttribute('aria-label', `${scopeLabel} 儲存第 ${idx + 1} 備援修改`);
        saveBtn.append(makeModelIcon(doc, 'check', 12), el(doc, 'span', null, '儲存'));
        saveBtn.addEventListener('click', () => {
          const cand = {
            runner: editRunnerPicker.getValue(),
            model: editModelPicker.getValue(),
            effort: editEffortSel.getValue() || 'default',
          };
          const err = validateCandidate(cand, idx);
          if (err) {
            showErr(err);
            return;
          }
          items[idx] = cand;
          editingIdx = -1;
          editDraft = null;
          showErr('');
          renderList();
          emit();
        });

        const cancelBtn = el(doc, 'button', 'ms-btn ms-btn-xs');
        cancelBtn.type = 'button';
        cancelBtn.dataset.action = 'fallback-edit-cancel';
        cancelBtn.disabled = disabled;
        cancelBtn.setAttribute('aria-label', `${scopeLabel} 取消編輯第 ${idx + 1} 備援`);
        cancelBtn.append(el(doc, 'span', null, '取消'));
        cancelBtn.addEventListener('click', () => {
          editingIdx = -1;
          editDraft = null;
          showErr('');
          renderList();
          if (typeof onEditEnd === 'function') onEditEnd();
        });

        editActs.append(saveBtn, cancelBtn);
        li.append(topRow, editGrid, editHintEl, editActs);
        ol.append(li);
        return;
      }

      const li = el(doc, 'li', 'ms-chain-item');
      li.dataset.index = String(idx);

      const rank = el(doc, 'span', 'ms-chain-rank mono', `#${idx + 1}`);
      const spec = el(doc, 'span', 'ms-chain-spec mono', `${item.runner} / ${item.model}`);
      const eff = el(doc, 'span', 'ms-chip is-effort mono', item.effort || 'default');

      const acts = el(doc, 'div', 'ms-chain-acts');
      const editBtn = el(doc, 'button', 'ms-btn ms-btn-xs');
      editBtn.type = 'button';
      editBtn.dataset.action = 'fallback-edit';
      editBtn.disabled = disabled;
      editBtn.setAttribute('aria-label', `${scopeLabel} 編輯第 ${idx + 1} 備援`);
      editBtn.append(makeModelIcon(doc, 'edit', 12), el(doc, 'span', null, '編輯'));
      editBtn.addEventListener('click', () => {
        editingIdx = idx;
        editDraft = { runner: item.runner, model: item.model, effort: item.effort || 'default' };
        showErr('');
        renderList();
      });

      const upBtn = el(doc, 'button', 'ms-btn ms-btn-xs');
      upBtn.type = 'button';
      upBtn.dataset.action = 'fallback-up';
      upBtn.disabled = disabled || idx === 0;
      upBtn.setAttribute('aria-label', `${scopeLabel} 第 ${idx + 1} 備援上移`);
      upBtn.append(makeModelIcon(doc, 'arrowUp', 12), el(doc, 'span', null, '上移'));
      upBtn.addEventListener('click', () => {
        if (idx <= 0) return;
        const [moved] = items.splice(idx, 1);
        items.splice(idx - 1, 0, moved);
        if (editingIdx === idx) editingIdx = idx - 1;
        else if (editingIdx === idx - 1) editingIdx = idx;
        showErr('');
        renderList();
        emit();
      });

      const downBtn = el(doc, 'button', 'ms-btn ms-btn-xs');
      downBtn.type = 'button';
      downBtn.dataset.action = 'fallback-down';
      downBtn.disabled = disabled || idx === items.length - 1;
      downBtn.setAttribute('aria-label', `${scopeLabel} 第 ${idx + 1} 備援下移`);
      downBtn.append(makeModelIcon(doc, 'arrowDown', 12), el(doc, 'span', null, '下移'));
      downBtn.addEventListener('click', () => {
        if (idx >= items.length - 1) return;
        const [moved] = items.splice(idx, 1);
        items.splice(idx + 1, 0, moved);
        if (editingIdx === idx) editingIdx = idx + 1;
        else if (editingIdx === idx + 1) editingIdx = idx;
        showErr('');
        renderList();
        emit();
      });

      const delBtn = el(doc, 'button', 'ms-btn ms-btn-xs is-danger-ghost');
      delBtn.type = 'button';
      delBtn.dataset.action = 'fallback-remove';
      delBtn.disabled = disabled;
      delBtn.setAttribute('aria-label', `${scopeLabel} 移除第 ${idx + 1} 備援`);
      delBtn.append(makeModelIcon(doc, 'trash', 12), el(doc, 'span', null, '移除'));
      delBtn.addEventListener('click', () => {
        items.splice(idx, 1);
        if (editingIdx === idx) {
          editingIdx = -1;
          editDraft = null;
        } else if (editingIdx > idx) {
          editingIdx -= 1;
        }
        showErr('');
        renderList();
        renderAddRow();
        emit();
      });

      acts.append(editBtn, upBtn, downBtn, delBtn);
      li.append(rank, spec, eff, acts);
      ol.append(li);
    });
    listWrap.append(ol);
  }

  function renderAddRow() {
    addWrap.replaceChildren();
    const full = items.length >= MAX_FALLBACK_ITEMS;
    const row = el(doc, 'div', 'ms-chain-add');

    let modelPicker = null;
    let effortSel = null;

    const syncAddEfforts = (runnerVal, modelVal, { includeCurrent = false } = {}) => {
      if (!effortSel) return;
      const opts = catalogHelper.effortsFor(runnerVal, modelVal, addDraft.effort, { includeCurrent });
      const nextEff = pickEffortForModel(opts, addDraft.effort);
      addDraft.effort = nextEff;
      effortSel.setOptions(opts, nextEff);
    };

    const runnerPicker = createComboPicker({
      doc,
      manager,
      ariaLabel: `${scopeLabel} 新增備援執行器`,
      placeholder: '執行器 (如 claude-code)',
      suggestions: catalogHelper.runners.filter((r) => r !== 'auto'),
      value: addDraft.runner,
      disabled: disabled || full,
      dataset: { field: 'fallback-runner' },
      onChange(val) {
        addDraft.runner = val.trim();
        showErr('');
        if (modelPicker) modelPicker.setSuggestions(catalogHelper.modelsFor(addDraft.runner).filter((m) => m !== 'default'));
        syncAddEfforts(addDraft.runner, addDraft.model, { includeCurrent: false });
      },
    });

    modelPicker = createComboPicker({
      doc,
      manager,
      ariaLabel: `${scopeLabel} 新增備援模型`,
      placeholder: '模型 ID (如 gpt-6.3-astra)',
      suggestions: catalogHelper.modelsFor(addDraft.runner).filter((m) => m !== 'default'),
      value: addDraft.model,
      disabled: disabled || full,
      dataset: { field: 'fallback-model' },
      onChange(val) {
        addDraft.model = val.trim();
        showErr('');
        const linked = maybeAutoLinkRunner(addDraft.runner, addDraft.model, catalogHelper);
        if (linked) {
          addDraft.runner = linked;
          runnerPicker.setValue(linked);
          modelPicker.setSuggestions(catalogHelper.modelsFor(linked).filter((m) => m !== 'default'));
        }
        syncAddEfforts(addDraft.runner, addDraft.model, { includeCurrent: false });
      },
    });

    effortSel = createCustomSelect({
      doc,
      manager,
      ariaLabel: `${scopeLabel} 新增備援推理強度`,
      options: catalogHelper.effortsFor(addDraft.runner, addDraft.model, addDraft.effort, { includeCurrent: true }),
      value: addDraft.effort,
      disabled: disabled || full,
      dataset: { field: 'fallback-effort' },
      onChange(val) {
        addDraft.effort = val;
        showErr('');
      },
    });

    const addBtn = el(doc, 'button', 'ms-btn');
    addBtn.type = 'button';
    addBtn.dataset.action = 'fallback-add';
    addBtn.disabled = disabled || full;
    addBtn.append(makeModelIcon(doc, 'plus', 12), el(doc, 'span', null, full ? '已達 8 層上限' : '加入備援'));
    addBtn.addEventListener('click', () => {
      if (items.length >= MAX_FALLBACK_ITEMS) {
        showErr('備援鏈最多可設定 8 層候選');
        return;
      }
      const cand = {
        runner: runnerPicker.getValue(),
        model: modelPicker.getValue(),
        effort: effortSel.getValue() || 'default',
      };
      const err = validateCandidate(cand, -1);
      if (err) {
        showErr(err);
        return;
      }
      items.push(cand);
      addDraft.runner = '';
      addDraft.model = '';
      addDraft.effort = 'medium';
      showErr('');
      renderList();
      renderAddRow();
      emit();
      if (typeof onEditEnd === 'function') onEditEnd();
    });

    row.append(runnerPicker.el, modelPicker.el, effortSel.el, addBtn);
    addWrap.append(row);
  }

  renderList();
  renderAddRow();
  wrap.append(listWrap, addWrap, errEl);
  return wrap;
}

// ---------------- Shared Global Model Settings Modal Controller

export function createGlobalModelSettingsController({
  dialogEl,
  api,
  onSaved = () => {},
  onNotice = () => {},
  applyShell = () => {},
}) {
  const doc = dialogEl.ownerDocument;
  const manager = createDropdownManager(doc);

  let opener = null;
  let loading = false;
  let saving = false;
  let loadGen = 0;
  let loadedSnapshot = null; // raw GET /api/config/models response
  let loadedSnapshotSig = '';
  let loadedConfig = defaultGlobalConfig();
  let draftConfig = defaultGlobalConfig();
  let selectedPipelineId = '';
  let expandedStageKey = null;
  let dirty = false;
  let pendingRequestId = null;
  let closeConfirmOpen = false;
  let reloadConfirmOpen = false;
  let conflictMessage = '';
  let backgroundUpdateNotice = '';
  let errorMessage = '';
  let statusMessage = '';
  let dirtyTagEl = null;
  let saveBtnEl = null;
  const stageRowRefs = new Map();
  const stageFallbackModes = new Map();
  const globalAddDraft = { runner: '', model: '', effort: 'medium' };
  const stageAddDrafts = new Map();

  function getStageAddDraft(stageKey) {
    if (!stageAddDrafts.has(stageKey)) {
      stageAddDrafts.set(stageKey, { runner: '', model: '', effort: 'medium' });
    }
    return stageAddDrafts.get(stageKey);
  }

  function clearFallbackAddDrafts() {
    globalAddDraft.runner = '';
    globalAddDraft.model = '';
    globalAddDraft.effort = 'medium';
    stageAddDrafts.clear();
  }

  function hasPendingFallbackAddDraft() {
    if (globalAddDraft.runner || globalAddDraft.model) return true;
    for (const d of stageAddDrafts.values()) {
      if (d && (d.runner || d.model)) return true;
    }
    return false;
  }

  function snapshotSignature(data) {
    if (!data || typeof data !== 'object') return '';
    return JSON.stringify({
      config: canonicalizeGlobalConfig(data.config || defaultGlobalConfig(), Number(data.revision) || 0),
      revision: Number(data.revision) || 0,
      persisted: Boolean(data.persisted),
      diagnostics: Array.isArray(data.diagnostics) ? data.diagnostics : [],
      pipelines: Array.isArray(data.pipelines) ? data.pipelines : [],
      default_pipeline: data.default_pipeline || '',
      catalog: Array.isArray(data.catalog) ? data.catalog : [],
    });
  }

  function syncFallbackModesFromConfig(cfg) {
    stageFallbackModes.clear();
    for (const [k, rule] of Object.entries(cfg?.stages || {})) {
      if (rule && Array.isArray(rule.fallback)) {
        stageFallbackModes.set(k, rule.fallback.length === 0 ? 'disabled' : 'custom');
      }
    }
  }

  function getStageFallbackMode(key) {
    if (stageFallbackModes.has(key)) return stageFallbackModes.get(key);
    const rule = draftConfig.stages?.[key];
    if (rule && Array.isArray(rule.fallback)) return rule.fallback.length === 0 ? 'disabled' : 'custom';
    return 'inherit';
  }

  function configSig(cfg, modesMap = null) {
    const canon = canonicalizeGlobalConfig(cfg, loadedConfig.revision);
    if (modesMap) {
      for (const [k, m] of modesMap.entries()) {
        if (m === 'custom' && (!canon.stages[k] || !Array.isArray(canon.stages[k].fallback) || canon.stages[k].fallback.length === 0)) {
          canon.stages[k] = { ...(canon.stages[k] || {}), _customEmpty: true };
        }
      }
    }
    return JSON.stringify(canon);
  }

  function recomputeDirty() {
    dirty = configSig(draftConfig, stageFallbackModes) !== configSig(loadedConfig);
    if (!dirty) {
      closeConfirmOpen = false;
      reloadConfirmOpen = false;
    }
    return dirty;
  }

  function isCorruptedReadOnly() {
    const diags = Array.isArray(loadedSnapshot?.diagnostics) ? loadedSnapshot.diagnostics : [];
    return diags.some((d) => d && d.code === 'invalid_model_config');
  }

  function currentPipeline() {
    const list = Array.isArray(loadedSnapshot?.pipelines) ? loadedSnapshot.pipelines : [];
    if (!list.length) return null;
    return list.find((p) => p.id === selectedPipelineId)
      || list.find((p) => p.id === loadedSnapshot?.default_pipeline)
      || list[0];
  }

  async function load({ preferredPipelineId = null, keepNotice = false, silent = false } = {}) {
    if (silent && (loading || saving)) return;
    const reqGen = ++loadGen;
    if (!silent) {
      loading = true;
      conflictMessage = '';
      backgroundUpdateNotice = '';
      errorMessage = '';
      if (!keepNotice) statusMessage = '';
      closeConfirmOpen = false;
      reloadConfirmOpen = false;
      clearFallbackAddDrafts();
      render();
    }
    try {
      const data = await api('/api/config/models');
      if (reqGen !== loadGen) return;
      const nextSig = snapshotSignature(data);
      if (silent && loadedSnapshot && nextSig === loadedSnapshotSig) {
        return;
      }
      if (silent && (dirty || isEditingInside(dialogEl) || hasPendingFallbackAddDraft())) {
        const incomingRev = Number.isInteger(data?.revision) ? data.revision : loadedConfig.revision;
        backgroundUpdateNotice = `偵測到全域模型設定已在背景更新（版本 r${incomingRev}），為保護目前編輯與焦點未覆寫表單；完成後可點選「重新載入」。`;
        const footStatus = dialogEl.querySelector?.('.ms-foot .ms-status');
        if (footStatus) footStatus.textContent = backgroundUpdateNotice;
        return;
      }
      loadedSnapshot = data;
      loadedSnapshotSig = nextSig;
      backgroundUpdateNotice = '';
      loadedConfig = canonicalizeGlobalConfig(data.config || defaultGlobalConfig(), Number(data.revision) || 0);
      loadedConfig.revision = Number.isInteger(data.revision) ? data.revision : loadedConfig.revision;
      draftConfig = cloneJson(loadedConfig);
      syncFallbackModesFromConfig(draftConfig);
      dirty = false;
      pendingRequestId = null;
      const pipes = Array.isArray(data.pipelines) ? data.pipelines : [];
      if (preferredPipelineId && pipes.some((p) => p.id === preferredPipelineId)) {
        selectedPipelineId = preferredPipelineId;
      } else if (!selectedPipelineId || !pipes.some((p) => p.id === selectedPipelineId)) {
        selectedPipelineId = data.default_pipeline || pipes[0]?.id || '';
      }
      if (expandedStageKey) {
        const curStages = nonTerminalStages(currentPipeline());
        if (!curStages.some((s) => s.key === expandedStageKey)) expandedStageKey = null;
      }
      if (silent) render();
    } catch (err) {
      if (reqGen === loadGen && !silent) errorMessage = err?.message || '無法讀取全域模型設定';
    } finally {
      if (reqGen === loadGen && !silent) {
        loading = false;
        render();
      }
    }
  }

  function validateDraft() {
    const defErr = validateModelSpec(draftConfig.default, { allowPartial: false });
    if (defErr) return `全域保底預設：${defErr}`;
    for (const [stageKey, rule] of Object.entries(draftConfig.stages || {})) {
      if (!STAGE_KEY_RE.test(stageKey)) return `無效站點鍵：${stageKey}`;
      const rErr = validateModelSpec(rule, { allowPartial: true });
      if (rErr) return `站點 ${stageKey}：${rErr}`;
      if (Array.isArray(rule.fallback)) {
        if (getStageFallbackMode(stageKey) === 'custom' && rule.fallback.length === 0) {
          return `站點 ${stageKey} 選擇了「此站自訂備援」但尚未加入任何備援候選；請加入候選或改選「沿用保底備援／停用備援」`;
        }
        if (rule.fallback.length > MAX_FALLBACK_ITEMS) return `站點 ${stageKey} 備援鏈超過 8 層上限`;
        for (const fb of rule.fallback) {
          const fbErr = validateModelSpec(fb, { allowPartial: false });
          if (fbErr) return `站點 ${stageKey} 備援：${fbErr}`;
        }
      }
    }
    for (const [stageKey, mode] of stageFallbackModes.entries()) {
      if (mode === 'custom' && !(Array.isArray(draftConfig.stages?.[stageKey]?.fallback) && draftConfig.stages[stageKey].fallback.length > 0)) {
        return `站點 ${stageKey} 選擇了「此站自訂備援」但尚未加入任何備援候選；請加入候選或改選「沿用保底備援／停用備援」`;
      }
    }
    return '';
  }

  async function save() {
    if (saving || loading || isCorruptedReadOnly()) return;
    errorMessage = '';
    conflictMessage = '';
    const vErr = validateDraft();
    if (vErr) {
      errorMessage = vErr;
      render();
      return;
    }
    saving = true;
    loadGen += 1;
    statusMessage = '儲存中…';
    render();
    const payloadConfig = canonicalizeGlobalConfig(draftConfig, loadedConfig.revision);
    payloadConfig.revision = loadedConfig.revision;
    if (!pendingRequestId) pendingRequestId = newRequestId();
    try {
      const res = await api('/api/config/models', {
        request_id: pendingRequestId,
        expected_revision: loadedConfig.revision,
        config: payloadConfig,
      });
      loadGen += 1;
      clearFallbackAddDrafts();
      const nextRev = Number.isInteger(res?.revision) ? res.revision : (loadedConfig.revision + 1);
      loadedConfig = canonicalizeGlobalConfig(res?.config || payloadConfig, nextRev);
      loadedConfig.revision = nextRev;
      draftConfig = cloneJson(loadedConfig);
      syncFallbackModesFromConfig(draftConfig);
      if (loadedSnapshot) {
        loadedSnapshot = { ...loadedSnapshot, config: cloneJson(loadedConfig), revision: nextRev, persisted: true };
        loadedSnapshotSig = snapshotSignature(loadedSnapshot);
      }
      backgroundUpdateNotice = '';
      dirty = false;
      pendingRequestId = null;
      statusMessage = `已儲存全域設定（版本 r${nextRev}）`;
      onNotice(`已儲存全域模型設定（版本 r${nextRev}）`);
      await Promise.resolve(onSaved(res));
    } catch (err) {
      statusMessage = '';
      if (err?.code === 'revision_conflict' || err?.status === 409) {
        if (err?.code === 'invalid_model_config') {
          errorMessage = DIAGNOSTIC_LABELS.invalid_model_config;
        } else {
          conflictMessage = '設定版本衝突：其他分頁或終端已更新全域模型設定，本次尚未寫入。';
          pendingRequestId = null;
        }
      } else {
        errorMessage = err?.message || '儲存全域模型設定失敗';
        if (err?.code !== 'busy') pendingRequestId = null;
      }
    } finally {
      saving = false;
      render();
    }
  }

  function requestClose({ force = false } = {}) {
    if (!force && dirty) {
      closeConfirmOpen = true;
      reloadConfirmOpen = false;
      render();
      return false;
    }
    loadGen += 1;
    clearFallbackAddDrafts();
    manager.closeAll();
    closeConfirmOpen = false;
    reloadConfirmOpen = false;
    dirty = false;
    if (dialogEl.open && typeof dialogEl.close === 'function') dialogEl.close();
    const target = opener && !opener.isConnected && opener.id ? doc.getElementById(opener.id) : opener;
    if (target && typeof target.focus === 'function') target.focus();
    opener = null;
    return true;
  }

  dialogEl.addEventListener('cancel', (ev) => {
    ev.preventDefault();
    requestClose({ force: false });
  });

  function renderStageEditor(stage, catalogHelper, readOnly) {
    const key = stage.key;
    const rule = draftConfig.stages[key] || {};
    const fbMode = getStageFallbackMode(key);
    const preview = resolveStagePreview(draftConfig, key, fbMode);

    const panel = el(doc, 'div', 'ms-stage-editor');
    panel.dataset.stageEditor = key;

    const ensureRule = () => {
      if (!draftConfig.stages[key]) draftConfig.stages[key] = {};
      return draftConfig.stages[key];
    };
    const cleanupRule = () => {
      const r = draftConfig.stages[key];
      if (!r) return;
      if (!r.runner) delete r.runner;
      if (!r.model) delete r.model;
      if (!r.effort) delete r.effort;
      if (Object.keys(r).length === 0) delete draftConfig.stages[key];
      recomputeDirty();
    };

    const primaryTitle = el(doc, 'div', 'ms-subhead');
    primaryTitle.append(
      el(doc, 'strong', null, '此站專屬主力設定'),
      el(doc, 'span', 'ms-muted', '留空即沿用全域保底預設'),
    );

    const grid = el(doc, 'div', 'ms-field-grid');
    let modelPicker = null;
    let eSelect = null;
    const stageHintEl = el(doc, 'p', 'ms-hint is-warn', '');
    stageHintEl.dataset.role = 'auto-runner-hint';

    const syncStageAutoHint = () => {
      const effRunner = (draftConfig.stages[key]?.runner) || draftConfig.default.runner;
      const effModel = (draftConfig.stages[key]?.model) || draftConfig.default.model;
      const msg = describeAutoRunnerHint(effRunner, effModel, catalogHelper);
      stageHintEl.textContent = msg;
      stageHintEl.hidden = !msg;
    };

    const syncStageEfforts = (runnerVal, modelVal, { includeCurrent = false } = {}) => {
      if (!eSelect) return;
      const curEff = draftConfig.stages[key]?.effort || '';
      const modelEffs = catalogHelper.effortsFor(runnerVal, modelVal, curEff, { includeCurrent });
      const opts = [
        { value: '', label: `沿用保底（${draftConfig.default.effort}）` },
        ...modelEffs,
      ];
      let nextEff = curEff;
      if (curEff && !modelEffs.some((o) => o.value === curEff)) {
        nextEff = pickEffortForModel(modelEffs, curEff);
        if (draftConfig.stages[key]) draftConfig.stages[key].effort = nextEff;
      }
      eSelect.setOptions(opts, nextEff);
    };

    const rField = el(doc, 'div', 'ms-field');
    rField.append(el(doc, 'span', 'ms-field-lbl', '主力執行器 (Runner)'));
    const rPicker = createComboPicker({
      doc,
      manager,
      ariaLabel: `${stage.label || key} 主力執行器`,
      placeholder: `沿用保底：${draftConfig.default.runner}`,
      suggestions: catalogHelper.runners,
      value: rule.runner || '',
      disabled: readOnly,
      dataset: { stageField: `${key}:runner` },
      onChange(val) {
        const next = ensureRule();
        if (val.trim()) next.runner = val.trim();
        else delete next.runner;
        cleanupRule();
        const effRunner = next.runner || draftConfig.default.runner;
        const effModel = next.model || draftConfig.default.model;
        if (modelPicker) modelPicker.setSuggestions(catalogHelper.modelsFor(effRunner));
        syncStageEfforts(effRunner, effModel);
        syncStageAutoHint();
        syncHeaderState();
        syncStageRowSummary(key);
      },
    });
    rField.append(rPicker.el);

    const mField = el(doc, 'div', 'ms-field');
    mField.append(el(doc, 'span', 'ms-field-lbl', '主力模型 (Model)'));
    modelPicker = createComboPicker({
      doc,
      manager,
      ariaLabel: `${stage.label || key} 主力模型`,
      placeholder: `沿用保底：${draftConfig.default.model}`,
      suggestions: catalogHelper.modelsFor(rule.runner || draftConfig.default.runner),
      value: rule.model || '',
      disabled: readOnly,
      dataset: { stageField: `${key}:model` },
      onChange(val) {
        const next = ensureRule();
        const trimmed = val.trim();
        if (trimmed) next.model = trimmed;
        else delete next.model;
        const curEffRunner = next.runner || draftConfig.default.runner;
        const linked = maybeAutoLinkRunner(curEffRunner, trimmed, catalogHelper);
        if (linked) {
          next.runner = linked;
          rPicker.setValue(linked);
          modelPicker.setSuggestions(catalogHelper.modelsFor(linked));
        }
        cleanupRule();
        syncStageEfforts(next.runner || draftConfig.default.runner, next.model || draftConfig.default.model);
        syncStageAutoHint();
        syncHeaderState();
        syncStageRowSummary(key);
      },
    });
    mField.append(modelPicker.el);

    const eField = el(doc, 'div', 'ms-field');
    eField.append(el(doc, 'span', 'ms-field-lbl', '推理強度 (Effort)'));
    eSelect = createCustomSelect({
      doc,
      manager,
      ariaLabel: `${stage.label || key} 推理強度`,
      options: [
        { value: '', label: `沿用保底（${draftConfig.default.effort}）` },
        ...catalogHelper.effortsFor(rule.runner || draftConfig.default.runner, rule.model || draftConfig.default.model, rule.effort || ''),
      ],
      value: rule.effort || '',
      disabled: readOnly,
      dataset: { stageField: `${key}:effort` },
      onChange(val) {
        const next = ensureRule();
        if (val) next.effort = val;
        else delete next.effort;
        cleanupRule();
        syncHeaderState();
        syncStageRowSummary(key);
      },
    });
    eField.append(eSelect.el);
    grid.append(rField, mField, eField);
    syncStageAutoHint();

    // Fallback 3-mode toggle: inherit | custom | disabled (fallback: [])
    const fbHead = el(doc, 'div', 'ms-subhead');
    fbHead.append(el(doc, 'strong', null, '此站備援降級策略'));

    const fbSeg = el(doc, 'div', 'ms-seg');
    fbSeg.setAttribute('role', 'group');
    fbSeg.setAttribute('aria-label', `${stage.label || key} 備援策略`);
    const modes = [
      ['inherit', '沿用保底備援'],
      ['custom', '此站自訂備援'],
      ['disabled', '停用備援'],
    ];
    for (const [mKey, mLabel] of modes) {
      const btn = el(doc, 'button', 'ms-seg-btn' + (preview.fallbackMode === mKey ? ' is-active' : ''), mLabel);
      btn.type = 'button';
      btn.disabled = readOnly;
      btn.dataset.stageFbMode = `${key}:${mKey}`;
      btn.setAttribute('aria-pressed', String(preview.fallbackMode === mKey));
      btn.addEventListener('click', () => {
        if (mKey === 'inherit') {
          stageFallbackModes.delete(key);
          if (draftConfig.stages[key]) delete draftConfig.stages[key].fallback;
          cleanupRule();
        } else if (mKey === 'disabled') {
          stageFallbackModes.set(key, 'disabled');
          ensureRule().fallback = [];
          recomputeDirty();
        } else {
          stageFallbackModes.set(key, 'custom');
          const cur = ensureRule();
          if (!Array.isArray(cur.fallback) || cur.fallback.length === 0) {
            cur.fallback = cloneJson(draftConfig.default.fallback || []);
          }
          recomputeDirty();
        }
        render();
      });
      fbSeg.append(btn);
    }

    panel.append(primaryTitle, grid, stageHintEl, fbHead, fbSeg);

    if (preview.fallbackMode === 'inherit') {
      const defFb = draftConfig.default.fallback || [];
      panel.append(el(
        doc,
        'p',
        'ms-muted',
        defFb.length
          ? `目前沿用全域保底備援（共 ${defFb.length} 層：${defFb.map(formatSpecShort).join(' → ')}）`
          : '目前沿用全域保底設定（未設定備援）',
      ));
    } else if (preview.fallbackMode === 'disabled') {
      panel.append(el(doc, 'p', 'ms-muted', '此站明確停用備援（fallback: []）：主力不可用時不會自動降級，即使全域保底有設定備援。'));
    } else {
      panel.append(buildFallbackChainEditor({
        doc,
        manager,
        catalogHelper,
        chain: draftConfig.stages[key]?.fallback || [],
        primarySpec: preview.primary,
        disabled: readOnly,
        scopeLabel: `${stage.label || key}站`,
        draftState: getStageAddDraft(key),
        onChange(nextChain) {
          ensureRule().fallback = nextChain;
          recomputeDirty();
          syncHeaderState();
          syncStageRowSummary(key);
        },
      }));
    }

    return panel;
  }

  function syncHeaderState() {
    if (dirtyTagEl) dirtyTagEl.hidden = !dirty;
    if (saveBtnEl) saveBtnEl.disabled = saving || loading || !dirty || isCorruptedReadOnly();
  }

  function syncStageRowSummary(stageKey) {
    const refs = stageRowRefs.get(stageKey);
    if (!refs) return;
    const preview = resolveStagePreview(draftConfig, stageKey, getStageFallbackMode(stageKey));
    refs.primEl.textContent = formatSpecShort(preview.primary);
    refs.srcEl.textContent = preview.isCustom ? '此站專屬' : '沿用保底';
    refs.srcEl.className = 'ms-badge ' + (preview.isCustom ? 'is-accent' : 'is-neutral');
    refs.resetBtn.disabled = isCorruptedReadOnly() || !preview.isCustom;
    refs.fbEl.replaceChildren();
    appendFallbackSummaryNodes(doc, refs.fbEl, preview);
  }

  function appendFallbackSummaryNodes(d, container, preview) {
    if (preview.fallbackMode === 'disabled') {
      container.append(el(d, 'span', 'ms-chip is-disabled', '停用備援'));
      return;
    }
    if (preview.fallback.length === 0) {
      const emptyLbl = preview.fallbackMode === 'inherit'
        ? '沿用保底（無）'
        : preview.fallbackMode === 'custom'
          ? '自訂備援（尚未加入）'
          : '無備援';
      container.append(el(d, 'span', 'ms-muted', emptyLbl));
      return;
    }
    const prefix = preview.fallbackMode === 'inherit' ? `沿用 · ${preview.fallback.length} 層` : `${preview.fallback.length} 層備援`;
    container.append(el(d, 'span', 'ms-chip is-count mono', prefix));
    for (const item of preview.fallback.slice(0, 2)) {
      container.append(el(d, 'span', 'ms-chip mono', `${item.runner}:${item.model}`));
    }
    if (preview.fallback.length > 2) {
      container.append(el(d, 'span', 'ms-chip mono', `+${preview.fallback.length - 2}`));
    }
  }

  function render() {
    const restoreScroll = captureScrollState(['.ms-body'], { scope: dialogEl });
    manager.closeAll();
    dialogEl.replaceChildren();
    dialogEl.classList.add('ms-dialog');
    dirtyTagEl = null;
    saveBtnEl = null;
    stageRowRefs.clear();

    const readOnly = isCorruptedReadOnly() || loading || saving;
    const catalogHelper = extractCatalogSuggestions(loadedSnapshot?.catalog || []);
    const pipes = Array.isArray(loadedSnapshot?.pipelines) ? loadedSnapshot.pipelines : [];
    const activePipe = currentPipeline();
    const stages = nonTerminalStages(activePipe);
    const diags = Array.isArray(loadedSnapshot?.diagnostics) ? loadedSnapshot.diagnostics : [];

    // Header
    const head = el(doc, 'header', 'ms-head');
    const titleWrap = el(doc, 'div', 'ms-title-wrap');
    const h2 = el(doc, 'h2', 'ms-title', '全域流水線模型與備援設定');
    h2.id = 'msDialogTitle';
    const metaRow = el(doc, 'div', 'ms-meta-row');
    const revText = loadedSnapshot
      ? (loadedSnapshot.persisted ? `版本 r${loadedConfig.revision}` : `預設未寫入 · r${loadedConfig.revision}`)
      : '讀取中…';
    const revBadge = el(doc, 'span', 'ms-badge is-neutral mono', revText);
    revBadge.dataset.role = 'ms-revision';
    const dirtyTag = el(doc, 'span', 'ms-badge is-warn', '有未儲存變更');
    dirtyTag.dataset.role = 'ms-dirty-tag';
    dirtyTag.hidden = !dirty;
    dirtyTagEl = dirtyTag;
    metaRow.append(revBadge, dirtyTag);
    titleWrap.append(h2, metaRow);

    const headActs = el(doc, 'div', 'ms-head-acts');
    if (pipes.length > 0) {
      const pipeWrap = el(doc, 'div', 'ms-pipe-picker');
      pipeWrap.append(el(doc, 'span', 'ms-pipe-lbl', '流水線'));
      const pipeSelect = createCustomSelect({
        doc,
        manager,
        ariaLabel: '切換檢視的流水線',
        options: pipes.map((p) => {
          const cnt = nonTerminalStages(p).length;
          const isDef = p.id === loadedSnapshot?.default_pipeline;
          return {
            value: p.id,
            label: `${p.name || p.label || p.id}（${cnt} 站${isDef ? ' · 預設' : ''}）`,
          };
        }),
        value: activePipe?.id || '',
        disabled: loading,
        className: 'ms-pipe-select',
        dataset: { role: 'pipeline-switcher' },
        onChange(nextPid) {
          selectedPipelineId = nextPid;
          expandedStageKey = null;
          render();
        },
      });
      pipeWrap.append(pipeSelect.el);
      headActs.append(pipeWrap);
    }

    const reloadBtn = el(doc, 'button', 'ms-btn');
    reloadBtn.type = 'button';
    reloadBtn.dataset.action = 'ms-reload';
    reloadBtn.disabled = loading || saving;
    reloadBtn.append(makeModelIcon(doc, 'refresh', 13), el(doc, 'span', null, '重新載入'));
    reloadBtn.addEventListener('click', () => {
      if (dirty) {
        reloadConfirmOpen = true;
        closeConfirmOpen = false;
        render();
        return;
      }
      load({ preferredPipelineId: selectedPipelineId });
    });

    const saveBtn = el(doc, 'button', 'ms-btn is-primary', saving ? '儲存中…' : '儲存全域設定');
    saveBtn.type = 'button';
    saveBtn.dataset.action = 'ms-save';
    saveBtn.disabled = saving || loading || !dirty || isCorruptedReadOnly();
    saveBtn.addEventListener('click', () => save());
    saveBtnEl = saveBtn;

    const closeBtn = el(doc, 'button', 'ms-btn ms-icon-btn');
    closeBtn.type = 'button';
    closeBtn.dataset.action = 'ms-close';
    closeBtn.setAttribute('aria-label', '關閉全域模型設定');
    closeBtn.append(makeModelIcon(doc, 'close', 14));
    closeBtn.addEventListener('click', () => requestClose({ force: false }));

    headActs.append(reloadBtn, saveBtn, closeBtn);
    head.append(titleWrap, headActs);

    // Inline Guard / Conflict / Diagnostic Banners
    const alerts = el(doc, 'div', 'ms-alerts');

    if (closeConfirmOpen) {
      const bar = el(doc, 'div', 'ms-banner is-warn');
      bar.dataset.role = 'ms-unsaved-confirm';
      bar.setAttribute('role', 'alert');
      bar.append(el(doc, 'span', null, '尚有未儲存的模型設定變更，確定要放棄並關閉嗎？'));
      const stayBtn = el(doc, 'button', 'ms-btn ms-btn-xs', '繼續編輯');
      stayBtn.type = 'button';
      stayBtn.dataset.action = 'ms-confirm-stay';
      stayBtn.addEventListener('click', () => { closeConfirmOpen = false; render(); });
      const dropBtn = el(doc, 'button', 'ms-btn ms-btn-xs is-danger', '放棄變更並關閉');
      dropBtn.type = 'button';
      dropBtn.dataset.action = 'ms-confirm-discard-close';
      dropBtn.addEventListener('click', () => requestClose({ force: true }));
      const actRow = el(doc, 'div', 'ms-banner-acts');
      actRow.append(stayBtn, dropBtn);
      bar.append(actRow);
      alerts.append(bar);
    }

    if (reloadConfirmOpen) {
      const bar = el(doc, 'div', 'ms-banner is-warn');
      bar.dataset.role = 'ms-reload-confirm';
      bar.setAttribute('role', 'alert');
      bar.append(el(doc, 'span', null, '重新載入將覆蓋目前尚未儲存的修改，確定繼續嗎？'));
      const stayBtn = el(doc, 'button', 'ms-btn ms-btn-xs', '取消');
      stayBtn.type = 'button';
      stayBtn.addEventListener('click', () => { reloadConfirmOpen = false; render(); });
      const goBtn = el(doc, 'button', 'ms-btn ms-btn-xs is-danger', '放棄修改並重載');
      goBtn.type = 'button';
      goBtn.dataset.action = 'ms-confirm-reload';
      goBtn.addEventListener('click', () => load({ preferredPipelineId: selectedPipelineId }));
      const actRow = el(doc, 'div', 'ms-banner-acts');
      actRow.append(stayBtn, goBtn);
      bar.append(actRow);
      alerts.append(bar);
    }

    if (conflictMessage) {
      const bar = el(doc, 'div', 'ms-banner is-danger');
      bar.dataset.role = 'ms-conflict-banner';
      bar.setAttribute('role', 'alert');
      bar.append(makeModelIcon(doc, 'alert', 14), el(doc, 'span', null, conflictMessage));
      const refreshLatest = el(doc, 'button', 'ms-btn ms-btn-xs is-primary', '重新載入最新設定');
      refreshLatest.type = 'button';
      refreshLatest.dataset.action = 'ms-reload-latest';
      refreshLatest.addEventListener('click', () => load({ preferredPipelineId: selectedPipelineId }));
      bar.append(refreshLatest);
      alerts.append(bar);
    }

    if (errorMessage) {
      const bar = el(doc, 'div', 'ms-banner is-danger');
      bar.dataset.role = 'ms-error-banner';
      bar.setAttribute('role', 'alert');
      bar.append(makeModelIcon(doc, 'alert', 14), el(doc, 'span', null, errorMessage));
      alerts.append(bar);
    }

    // Honest diagnostics banner — ONLY rendered when server diagnostics is non-empty
    if (diags.length > 0) {
      const bar = el(doc, 'div', 'ms-banner is-warn');
      bar.dataset.role = 'ms-diagnostics-banner';
      bar.setAttribute('role', 'alert');
      const box = el(doc, 'div', 'ms-diag-list');
      for (const d of diags) {
        box.append(el(doc, 'p', null, describeDiagnostic(d)));
      }
      bar.append(makeModelIcon(doc, 'alert', 14), box);
      alerts.append(bar);
    }

    // Scrollable Body
    const body = el(doc, 'div', 'ms-body');
    if (loading && !loadedSnapshot) {
      body.append(el(doc, 'p', 'ms-muted ms-loading', '正在讀取全域模型設定…'));
    } else {
      // Section 1: Global Default
      const defSec = el(doc, 'section', 'ms-section');
      defSec.dataset.section = 'global-default';
      const defHead = el(doc, 'div', 'ms-sec-head');
      defHead.append(
        el(doc, 'h3', 'ms-sec-title', '全域保底預設（Global Default）'),
        el(doc, 'span', 'ms-muted', '未單獨指定站點規則與任務覆蓋時一律套用'),
      );

      const defGrid = el(doc, 'div', 'ms-field-grid');
      let defModelPicker = null;
      let defEffortSel = null;
      const defHintEl = el(doc, 'p', 'ms-hint is-warn', '');
      defHintEl.dataset.role = 'auto-runner-hint';

      const syncDefAutoHint = () => {
        const msg = describeAutoRunnerHint(draftConfig.default.runner, draftConfig.default.model, catalogHelper);
        defHintEl.textContent = msg;
        defHintEl.hidden = !msg;
      };

      const syncDefEfforts = (runnerVal, modelVal, { includeCurrent = false } = {}) => {
        if (!defEffortSel) return;
        const opts = catalogHelper.effortsFor(runnerVal, modelVal, draftConfig.default.effort, { includeCurrent });
        const nextEff = pickEffortForModel(opts, draftConfig.default.effort);
        draftConfig.default.effort = nextEff;
        defEffortSel.setOptions(opts, nextEff);
      };

      const rField = el(doc, 'div', 'ms-field');
      rField.append(el(doc, 'span', 'ms-field-lbl', '預設主力執行器 (Runner)'));
      const defRunnerPicker = createComboPicker({
        doc,
        manager,
        ariaLabel: '全域保底主力執行器',
        placeholder: 'auto 或執行器 ID',
        suggestions: catalogHelper.runners,
        value: draftConfig.default.runner,
        disabled: readOnly,
        dataset: { field: 'global-default-runner' },
        onChange(val) {
          draftConfig.default.runner = val.trim();
          recomputeDirty();
          if (defModelPicker) defModelPicker.setSuggestions(catalogHelper.modelsFor(draftConfig.default.runner));
          syncDefEfforts(draftConfig.default.runner, draftConfig.default.model);
          syncDefAutoHint();
          syncHeaderState();
          for (const st of stages) syncStageRowSummary(st.key);
        },
      });
      rField.append(defRunnerPicker.el);

      const mField = el(doc, 'div', 'ms-field');
      mField.append(el(doc, 'span', 'ms-field-lbl', '預設主力模型 (Model)'));
      defModelPicker = createComboPicker({
        doc,
        manager,
        ariaLabel: '全域保底主力模型',
        placeholder: 'default 或模型 ID',
        suggestions: catalogHelper.modelsFor(draftConfig.default.runner),
        value: draftConfig.default.model,
        disabled: readOnly,
        dataset: { field: 'global-default-model' },
        onChange(val) {
          draftConfig.default.model = val.trim();
          const linked = maybeAutoLinkRunner(draftConfig.default.runner, draftConfig.default.model, catalogHelper);
          if (linked) {
            draftConfig.default.runner = linked;
            defRunnerPicker.setValue(linked);
            defModelPicker.setSuggestions(catalogHelper.modelsFor(linked));
          }
          syncDefEfforts(draftConfig.default.runner, draftConfig.default.model);
          syncDefAutoHint();
          recomputeDirty();
          syncHeaderState();
          for (const st of stages) syncStageRowSummary(st.key);
        },
      });
      mField.append(defModelPicker.el);

      const eField = el(doc, 'div', 'ms-field');
      eField.append(el(doc, 'span', 'ms-field-lbl', '預設推理強度 (Effort)'));
      defEffortSel = createCustomSelect({
        doc,
        manager,
        ariaLabel: '全域保底推理強度',
        options: catalogHelper.effortsFor(draftConfig.default.runner, draftConfig.default.model, draftConfig.default.effort),
        value: draftConfig.default.effort,
        disabled: readOnly,
        dataset: { field: 'global-default-effort' },
        onChange(val) {
          draftConfig.default.effort = val;
          recomputeDirty();
          syncHeaderState();
          for (const st of stages) syncStageRowSummary(st.key);
        },
      });
      eField.append(defEffortSel.el);
      defGrid.append(rField, mField, eField);
      syncDefAutoHint();

      const fbTitle = el(doc, 'div', 'ms-subhead');
      fbTitle.append(
        el(doc, 'strong', null, '全域保底備援降級鏈'),
        el(doc, 'span', 'ms-muted', '主力額度不足或不可用時，依序由上而下嘗試（最多 8 層）'),
      );
      const defChain = buildFallbackChainEditor({
        doc,
        manager,
        catalogHelper,
        chain: draftConfig.default.fallback || [],
        primarySpec: draftConfig.default,
        disabled: readOnly,
        scopeLabel: '全域保底',
        draftState: globalAddDraft,
        onChange(nextChain) {
          draftConfig.default.fallback = nextChain;
          recomputeDirty();
          syncHeaderState();
          for (const st of stages) syncStageRowSummary(st.key);
        },
      });

      defSec.append(defHead, defGrid, defHintEl, fbTitle, defChain);

      // Section 2: Dynamic Pipeline Stations Overview
      const stSec = el(doc, 'section', 'ms-section');
      stSec.dataset.section = 'pipeline-stages';
      const stHead = el(doc, 'div', 'ms-sec-head');
      const pipeTitle = activePipe ? `${activePipe.name || activePipe.label || activePipe.id} · 各站設定` : '流水線各站設定';
      stHead.append(
        el(doc, 'h3', 'ms-sec-title', pipeTitle),
        el(doc, 'span', 'ms-badge is-neutral mono', `${stages.length} 個派工站`),
      );

      const table = el(doc, 'div', 'ms-stage-table');
      table.setAttribute('role', 'list');
      for (const st of stages) {
        const preview = resolveStagePreview(draftConfig, st.key, getStageFallbackMode(st.key));
        const isExpanded = expandedStageKey === st.key;
        const item = el(doc, 'div', 'ms-stage-item' + (isExpanded ? ' is-expanded' : ''));
        item.setAttribute('role', 'listitem');
        item.dataset.stageRow = st.key;

        const row = el(doc, 'div', 'ms-stage-row');

        const colName = el(doc, 'div', 'ms-stage-col is-name');
        colName.append(
          el(doc, 'strong', 'ms-stage-label', st.label || st.name || st.key),
          el(doc, 'span', 'ms-stage-key mono', st.key),
        );

        const colPrimary = el(doc, 'div', 'ms-stage-col is-primary');
        const primSpan = el(doc, 'span', 'ms-stage-spec mono', formatSpecShort(preview.primary));
        primSpan.dataset.role = 'stage-primary';
        colPrimary.append(primSpan);

        const colFb = el(doc, 'div', 'ms-stage-col is-fallback');
        colFb.dataset.role = 'stage-fallback';
        appendFallbackSummaryNodes(doc, colFb, preview);

        const colSrc = el(doc, 'div', 'ms-stage-col is-source');
        const srcBadge = el(doc, 'span', 'ms-badge ' + (preview.isCustom ? 'is-accent' : 'is-neutral'), preview.isCustom ? '此站專屬' : '沿用保底');
        srcBadge.dataset.role = 'stage-source';
        colSrc.append(srcBadge);

        const colActs = el(doc, 'div', 'ms-stage-col is-acts');
        const editBtn = el(doc, 'button', 'ms-btn ms-btn-xs', isExpanded ? '收合' : '編輯');
        editBtn.type = 'button';
        editBtn.dataset.action = 'stage-edit';
        editBtn.dataset.stageKey = st.key;
        editBtn.setAttribute('aria-expanded', String(isExpanded));
        editBtn.addEventListener('click', () => {
          expandedStageKey = isExpanded ? null : st.key;
          render();
        });

        const resetBtn = el(doc, 'button', 'ms-btn ms-btn-xs', '還原保底');
        resetBtn.type = 'button';
        resetBtn.dataset.action = 'stage-reset';
        resetBtn.dataset.stageKey = st.key;
        resetBtn.disabled = readOnly || !preview.isCustom;
        resetBtn.addEventListener('click', () => {
          stageFallbackModes.delete(st.key);
          delete draftConfig.stages[st.key];
          recomputeDirty();
          render();
        });
        colActs.append(editBtn, resetBtn);
        stageRowRefs.set(st.key, { primEl: primSpan, fbEl: colFb, srcEl: srcBadge, resetBtn });

        row.append(colName, colPrimary, colFb, colSrc, colActs);
        item.append(row);

        if (isExpanded) {
          item.append(renderStageEditor(st, catalogHelper, readOnly));
        }
        table.append(item);
      }

      stSec.append(stHead, table);

      // Show other configured stage keys not belonging to current pipeline so nothing is hidden
      const currentKeys = new Set(stages.map((s) => s.key));
      const extraKeys = Object.keys(draftConfig.stages || {}).filter((k) => !currentKeys.has(k)).sort();
      if (extraKeys.length > 0) {
        const extraNote = el(doc, 'p', 'ms-muted ms-extra-stages', `另有 ${extraKeys.length} 個其他流水線站點規則保留中：${extraKeys.join('、')}`);
        stSec.append(extraNote);
      }

      body.append(defSec, stSec);
    }

    // Footer status strip
    const foot = el(doc, 'footer', 'ms-foot');
    const stText = el(doc, 'span', 'ms-status', backgroundUpdateNotice || statusMessage || (dirty ? '變更尚未儲存；套用後所有沿用全域的任務將立即同步。' : '修改全域設定後，所有沿用全域的任務與派工將立即生效。'));
    stText.setAttribute('aria-live', 'polite');
    foot.append(stText);

    dialogEl.append(head);
    if (alerts.children.length > 0) dialogEl.append(alerts);
    dialogEl.append(body, foot);
    restoreScroll(dialogEl);
  }

  return {
    async open({ pipelineId = null, trigger = null } = {}) {
      if (dialogEl.open) {
        if (!dirty && pipelineId && Array.isArray(loadedSnapshot?.pipelines) && loadedSnapshot.pipelines.some((p) => p.id === pipelineId)) {
          selectedPipelineId = pipelineId;
          expandedStageKey = null;
          render();
        }
        return;
      }
      opener = trigger || doc.activeElement;
      applyShell(dialogEl);
      if (typeof dialogEl.showModal === 'function') {
        dialogEl.showModal();
      }
      await load({ preferredPipelineId: pipelineId });
    },
    close: (opts) => requestClose(opts),
    reload: (opts = {}) => load({ preferredPipelineId: selectedPipelineId, ...opts }),
    isOpen: () => Boolean(dialogEl.open),
    isDirty: () => dirty,
    getState: () => ({
      loadedRevision: loadedConfig.revision,
      selectedPipelineId,
      dirty,
      draftConfig: cloneJson(draftConfig),
      conflictMessage,
      errorMessage,
    }),
    dispose: () => manager.dispose(),
  };
}

// ---------------- Task Detail "模型" Tab Renderer (Inherit vs Override + Collapsed Advanced/History)

const LEGACY_SEGS = ['spec', 'dev', 'ship'];
const LEGACY_SEG_ZH = Object.freeze({ spec: '規格', dev: '開發', ship: '交付' });
const QUOTA_ZH = Object.freeze({ ok: '正常', low: '偏低', exhausted: '用完', unknown: '未知' });
const PAR_ZH = Object.freeze({ parallel: '並行', serial: '序列' });
const PAR_SRC_ZH = Object.freeze({ builtin: '內建', catalog: '目錄', task: '任務', segment: '本段' });

export function createTaskModelTabController({
  container,
  api,
  onOpenGlobal = () => {},
  onTaskUpdated = () => {},
  onNotice = () => {},
  formatTime = (sec) => String(sec ?? ''),
}) {
  const doc = container.ownerDocument;
  const manager = createDropdownManager(doc);

  let taskData = null;
  let lastRenderedSig = '';
  let deferredTaskUpdate = null;
  let catalogList = [];
  let pipelinesState = null;
  const taskAddDrafts = new Map();

  function getTaskAddDraft(scopeKey) {
    if (!taskAddDrafts.has(scopeKey)) {
      taskAddDrafts.set(scopeKey, { runner: '', model: '', effort: 'medium' });
    }
    return taskAddDrafts.get(scopeKey);
  }

  function hasPendingTaskAddDraft() {
    for (const d of taskAddDrafts.values()) {
      if (d && (d.runner || d.model)) return true;
    }
    return false;
  }

  function taskModelSignature(t, cat, pipes) {
    if (!t || typeof t !== 'object') return '';
    return JSON.stringify({
      id: t.id || '',
      stage: t.stage || '',
      segment: t.segment || '',
      state: t.state || '',
      effective_model_config: t.effective_model_config || null,
      task_model_config: t.task_model_config || null,
      global_model_config: t.global_model_config || null,
      launch_hints: t.launch_hints || null,
      orca_launch: t.orca_launch || null,
      fallback_launches: t.fallback_launches || null,
      routes: t.routes || null,
      route_fallback: t.route_fallback || null,
      fallback: t.fallback || null,
      parallel: t.parallel || null,
      catalog: Array.isArray(cat) ? cat : [],
      pipelines: pipes || null,
    });
  }
  let readGen = 0;
  let activeWriteSeq = 0;
  let uiMode = 'inherit'; // 'inherit' | 'override'
  let modeManuallySelected = false;
  let draftScope = 'stage'; // 'stage' | 'default'
  let draftDefault = emptyRuleDraft();
  let draftStages = {}; // stageKey -> ruleDraft (includes current stage; never promoted to default)
  let draftBaseRevision = null;
  let staleRevNotice = '';
  let advancedOpen = false;
  let dirty = false;
  let saving = false;
  let pendingReqId = null;
  let pendingLeaveAction = null;
  let conflictMsg = '';
  let errorMsg = '';
  let statusMsg = '';

  function emptyRuleDraft() {
    return { runner: '', model: '', effort: '', fallbackMode: 'inherit', fallback: [] };
  }

  function ruleToDraft(rule) {
    if (!rule || typeof rule !== 'object') return emptyRuleDraft();
    const hasFb = Array.isArray(rule.fallback);
    return {
      runner: typeof rule.runner === 'string' ? rule.runner.trim() : '',
      model: typeof rule.model === 'string' ? rule.model.trim() : '',
      effort: typeof rule.effort === 'string' && EFFORT_SET.has(rule.effort) ? rule.effort : '',
      fallbackMode: !hasFb ? 'inherit' : (rule.fallback.length === 0 ? 'disabled' : 'custom'),
      fallback: hasFb ? cloneJson(rule.fallback) : [],
    };
  }

  function hasAnyDraftValue(d) {
    if (!d || typeof d !== 'object') return false;
    return Boolean(d.runner || d.model || d.effort || d.fallbackMode !== 'inherit');
  }

  function draftToRule(d, scopeLabel) {
    if (!d || typeof d !== 'object') return { rule: {}, error: '' };
    const out = {};
    const runner = String(d.runner || '').trim();
    const model = String(d.model || '').trim();
    const effort = String(d.effort || '').trim();
    if (runner) out.runner = runner;
    if (model) out.model = model;
    if (effort) out.effort = effort;
    const specErr = validateModelSpec(out, { allowPartial: true });
    if (specErr) return { rule: null, error: `${scopeLabel}：${specErr}` };
    if (d.fallbackMode === 'disabled') {
      out.fallback = [];
    } else if (d.fallbackMode === 'custom') {
      const list = Array.isArray(d.fallback) ? d.fallback : [];
      if (list.length === 0) {
        return {
          rule: null,
          error: `${scopeLabel}選擇了「自訂備援鏈」但尚未加入任何備援候選；請加入候選或改選「沿用／停用備援」`,
        };
      }
      if (list.length > MAX_FALLBACK_ITEMS) {
        return { rule: null, error: `${scopeLabel}備援鏈超過 8 層上限` };
      }
      for (const fb of list) {
        const fbErr = validateModelSpec(fb, { allowPartial: false });
        if (fbErr) return { rule: null, error: `${scopeLabel}備援項目：${fbErr}` };
      }
      out.fallback = list.map((x) => ({ runner: x.runner.trim(), model: x.model.trim(), effort: x.effort }));
    }
    return { rule: out, error: '' };
  }

  function currentStageKey(t = taskData) {
    const sk = String(t?.effective_model_config?.stage_key || '').trim();
    return STAGE_KEY_RE.test(sk) ? sk : '';
  }

  function isCorruptedReadOnly() {
    const diags = [
      ...(Array.isArray(taskData?.task_model_config?.diagnostics) ? taskData.task_model_config.diagnostics : []),
      ...(Array.isArray(taskData?.effective_model_config?.diagnostics) ? taskData.effective_model_config.diagnostics : []),
    ];
    return diags.some((d) => d && (d.code === 'invalid_task_model_config' || d.code === 'invalid_model_config'));
  }

  function hydrateDraftFromTask(t) {
    const eff = t?.effective_model_config || {};
    const tmc = t?.task_model_config || {};
    const ov = tmc.task_override || null;
    const isOverride = ov?.mode === 'override';
    const isLegacy = !ov && eff.source === 'task_override';

    uiMode = isOverride ? 'override' : 'inherit';
    const stageKey = currentStageKey(t);
    draftDefault = ruleToDraft(isOverride ? ov.default : null);
    draftStages = {};
    if (isOverride && ov.stages && typeof ov.stages === 'object') {
      for (const [k, sr] of Object.entries(ov.stages)) {
        if (STAGE_KEY_RE.test(k) && sr && typeof sr === 'object') {
          draftStages[k] = ruleToDraft(sr);
        }
      }
    }
    if (!stageKey) {
      draftScope = 'default';
    } else if (isOverride && hasAnyDraftValue(draftStages[stageKey])) {
      draftScope = 'stage';
    } else if (isOverride && hasAnyDraftValue(draftDefault)) {
      draftScope = 'default';
    } else {
      draftScope = 'stage';
    }
    draftBaseRevision = Number(tmc.revision ?? 0);
    staleRevNotice = '';
    dirty = false;
    pendingReqId = null;
    pendingLeaveAction = null;
    conflictMsg = '';
    errorMsg = '';
    if (!isLegacy) statusMsg = '';
  }

  function resolveGlobalPreviewForTask(t) {
    const g = t?.global_model_config || defaultGlobalConfig();
    const stageKey = t?.effective_model_config?.stage_key || '';
    return resolveStagePreview(g, stageKey);
  }

  function resolveInheritedPreviewForScope(t, scope) {
    const gp = resolveGlobalPreviewForTask(t);
    if (scope === 'default') return gp;
    // Stage override inherits from task default (if any) over global stage/default
    const primary = {
      runner: draftDefault.runner || gp.primary.runner,
      model: draftDefault.model || gp.primary.model,
      effort: draftDefault.effort || gp.primary.effort,
    };
    const fallback = draftDefault.fallbackMode === 'disabled'
      ? []
      : (draftDefault.fallbackMode === 'custom' ? draftDefault.fallback : gp.fallback);
    return { primary, fallback };
  }

  function taskPipeline() {
    const pid = taskData?.effective_model_config?.pipeline_id;
    const pipes = Array.isArray(pipelinesState?.pipelines) ? pipelinesState.pipelines : [];
    return pipes.find((p) => p.id === pid) || pipes.find((p) => p.id === pipelinesState?.default_pipeline) || pipes[0] || null;
  }

  function stageLabel(stageKey) {
    const pipe = taskPipeline();
    const found = (pipe?.stages || []).find((s) => s.key === stageKey);
    if (found) return found.label || found.name || found.key;
    const map = { dispatch: '派工', spec: '規劃', dev: '開發', test: '測試', review: '審查', deploy: '部署', done: '交付' };
    return map[stageKey] || stageKey || '預設';
  }

  function ensureStageDraft(sk) {
    if (!draftStages[sk]) draftStages[sk] = emptyRuleDraft();
    return draftStages[sk];
  }

  function pruneStageDraft(sk) {
    if (draftStages[sk] && !hasAnyDraftValue(draftStages[sk])) {
      delete draftStages[sk];
    }
  }

  async function saveOverride() {
    if (!taskData || saving || isCorruptedReadOnly()) return;
    errorMsg = '';
    conflictMsg = '';

    const defBuilt = draftToRule(draftDefault, '任務通用預設');
    if (defBuilt.error) {
      errorMsg = defBuilt.error;
      render();
      return;
    }
    const stagesPayload = {};
    for (const sk of Object.keys(draftStages).sort()) {
      if (!STAGE_KEY_RE.test(sk)) continue;
      const sd = draftStages[sk];
      if (!hasAnyDraftValue(sd)) continue;
      const built = draftToRule(sd, `站點 ${sk}`);
      if (built.error) {
        errorMsg = built.error;
        render();
        return;
      }
      if (Object.keys(built.rule).length > 0) {
        stagesPayload[sk] = built.rule;
      }
    }

    if (Object.keys(defBuilt.rule).length === 0 && Object.keys(stagesPayload).length === 0) {
      errorMsg = '請至少設定一項模型、強度或備援覆蓋，或點選「還原為全域預設」。';
      render();
      return;
    }

    const myWriteSeq = ++activeWriteSeq;
    saving = true;
    statusMsg = '儲存覆蓋設定中…';
    render();
    const writeTaskId = taskData.id;
    const expectedRev = draftBaseRevision !== null ? draftBaseRevision : Number(taskData.task_model_config?.revision ?? 0);
    if (!pendingReqId) pendingReqId = newRequestId();
    try {
      const res = await api(`/api/tasks/${encodeURIComponent(writeTaskId)}/model/config`, {
        request_id: pendingReqId,
        expected_revision: expectedRev,
        config: {
          mode: 'override',
          default: defBuilt.rule,
          ...(Object.keys(stagesPayload).length > 0 ? { stages: stagesPayload } : {}),
        },
      });
      if (myWriteSeq !== activeWriteSeq || taskData?.id !== writeTaskId) return;
      taskData = {
        ...taskData,
        effective_model_config: res.effective_model_config,
        task_model_config: res.task_model_config,
        global_model_config: res.global_model_config,
        launch_hints: res.launch_hints,
        orca_launch: res.orca_launch ?? res.effective_model_config?.orca_launch,
        fallback_launches: res.fallback_launches ?? res.effective_model_config?.fallback_launches,
      };
      modeManuallySelected = false;
      taskAddDrafts.clear();
      deferredTaskUpdate = null;
      hydrateDraftFromTask(taskData);
      statusMsg = '已儲存此任務的自訂覆蓋設定';
      render();
      onNotice(`已更新任務 ${writeTaskId} 模型覆蓋`);
      await Promise.resolve(onTaskUpdated(taskData, res));
      if (myWriteSeq !== activeWriteSeq || taskData?.id !== writeTaskId) return;
      statusMsg = '已儲存此任務的自訂覆蓋設定';
    } catch (err) {
      if (myWriteSeq !== activeWriteSeq || taskData?.id !== writeTaskId) return;
      statusMsg = '';
      if (err?.code === 'revision_conflict' || err?.status === 409) {
        if (err?.code === 'invalid_model_config') {
          errorMsg = DIAGNOSTIC_LABELS.invalid_task_model_config;
        } else {
          conflictMsg = '任務設定版本衝突：其他分頁或終端已更新此任務的模型設定，本次尚未寫入。';
          pendingReqId = null;
        }
      } else {
        errorMsg = err?.message || '儲存任務模型設定失敗';
        if (err?.code !== 'busy') pendingReqId = null;
      }
    } finally {
      if (myWriteSeq === activeWriteSeq && taskData?.id === writeTaskId) {
        saving = false;
        render();
      }
    }
  }

  async function resetToInherit() {
    if (!taskData || saving || isCorruptedReadOnly()) return;
    const isServerOverridden = taskData.task_model_config?.task_override?.mode === 'override'
      || taskData.effective_model_config?.source === 'task_override';
    if (!isServerOverridden) {
      uiMode = 'inherit';
      modeManuallySelected = false;
      taskAddDrafts.clear();
      deferredTaskUpdate = null;
      hydrateDraftFromTask(taskData);
      statusMsg = '已切回沿用全域預設';
      render();
      return;
    }
    const myWriteSeq = ++activeWriteSeq;
    saving = true;
    errorMsg = '';
    conflictMsg = '';
    statusMsg = '正在還原為全域預設…';
    render();
    const writeTaskId = taskData.id;
    const expectedRev = draftBaseRevision !== null ? draftBaseRevision : Number(taskData.task_model_config?.revision ?? 0);
    const reqId = newRequestId();
    try {
      const res = await api(`/api/tasks/${encodeURIComponent(writeTaskId)}/model/inherit`, {
        request_id: reqId,
        expected_revision: expectedRev,
      });
      if (myWriteSeq !== activeWriteSeq || taskData?.id !== writeTaskId) return;
      taskData = {
        ...taskData,
        effective_model_config: res.effective_model_config,
        task_model_config: res.task_model_config,
        global_model_config: res.global_model_config,
        launch_hints: res.launch_hints,
        orca_launch: res.orca_launch ?? res.effective_model_config?.orca_launch,
        fallback_launches: res.fallback_launches ?? res.effective_model_config?.fallback_launches,
      };
      modeManuallySelected = false;
      taskAddDrafts.clear();
      deferredTaskUpdate = null;
      hydrateDraftFromTask(taskData);
      statusMsg = '已還原為沿用全域預設，後續將自動同步全域變更';
      render();
      onNotice(`任務 ${writeTaskId} 已還原為全域模型預設`);
      await Promise.resolve(onTaskUpdated(taskData, res));
      if (myWriteSeq !== activeWriteSeq || taskData?.id !== writeTaskId) return;
      statusMsg = '已還原為沿用全域預設，後續將自動同步全域變更';
    } catch (err) {
      if (myWriteSeq !== activeWriteSeq || taskData?.id !== writeTaskId) return;
      statusMsg = '';
      if (err?.code === 'revision_conflict' || err?.status === 409) {
        conflictMsg = '任務設定版本衝突：請先重新載入最新任務資料後再還原。';
      } else {
        errorMsg = err?.message || '還原全域預設失敗';
      }
    } finally {
      if (myWriteSeq === activeWriteSeq && taskData?.id === writeTaskId) {
        saving = false;
        render();
      }
    }
  }

  function renderAdvancedSection(t, catalogHelper, readOnly) {
    const details = el(doc, 'details', 'ms-advanced');
    details.dataset.role = 'tm-advanced';
    details.open = advancedOpen;
    details.addEventListener('toggle', () => {
      advancedOpen = Boolean(details.open);
    });

    const summary = el(doc, 'summary', 'ms-advanced-summary');
    summary.append(el(doc, 'span', null, '進階與歷史紀錄'));
    const lockedCount = LEGACY_SEGS.filter((s) => t.routes?.[s]?.locked && t.routes?.[s]?.snapshot).length;
    const curStage = currentStageKey(t);
    const otherStageCount = Object.keys(draftStages).filter((k) => k !== curStage && hasAnyDraftValue(draftStages[k])).length;
    const hintParts = [];
    if (lockedCount > 0) hintParts.push(`${lockedCount} 筆已鎖定快照`);
    if (otherStageCount > 0) hintParts.push(`${otherStageCount} 站額外覆蓋`);
    if (hintParts.length) summary.append(el(doc, 'span', 'ms-muted ms-adv-hint', hintParts.join(' · ')));
    details.append(summary);

    const content = el(doc, 'div', 'ms-advanced-body');
    const eff = t.effective_model_config || {};
    const hints = t.launch_hints || { argv: [], fallback: [] };

    // 1. Optional other-stage overrides (for this task; never touches default or current stage)
    const pipe = taskPipeline();
    const otherStages = nonTerminalStages(pipe).filter((s) => s.key !== eff.stage_key);
    if (otherStages.length > 0) {
      const sec = el(doc, 'section', 'ms-adv-block');
      sec.append(
        el(doc, 'h4', 'ms-adv-title', '其他站點單獨覆蓋（選用）'),
        el(doc, 'p', 'ms-muted', uiMode === 'override'
          ? '僅寫入對應站點的 stages[key]，不會影響任務通用預設或其他站點。'
          : '切換至「針對此任務自訂覆蓋」後，可針對不同站點單獨指定模型。'),
      );
      if (uiMode === 'override') {
        const list = el(doc, 'div', 'ms-adv-stage-list');
        for (const st of otherStages) {
          const sr = draftStages[st.key] || emptyRuleDraft();
          const row = el(doc, 'div', 'ms-adv-stage-row');
          row.dataset.tmStageOverride = st.key;
          const head = el(doc, 'div', 'ms-adv-stage-head');
          head.append(el(doc, 'strong', null, st.label || st.key), el(doc, 'span', 'ms-stage-key mono', st.key));
          const fields = el(doc, 'div', 'ms-field-grid');
          let mp = null;
          let es = null;
          const syncOtherStageEfforts = (runnerVal, modelVal) => {
            if (!es) return;
            const curEff = draftStages[st.key]?.effort || '';
            const modelEffs = catalogHelper.effortsFor(runnerVal, modelVal, curEff, { includeCurrent: false });
            let nextEff = curEff;
            if (curEff && !modelEffs.some((o) => o.value === curEff)) {
              nextEff = pickEffortForModel(modelEffs, curEff);
              if (draftStages[st.key]) draftStages[st.key].effort = nextEff;
            }
            es.setOptions([{ value: '', label: '沿用' }, ...modelEffs], nextEff);
          };
          const rp = createComboPicker({
            doc,
            manager,
            ariaLabel: `${st.label || st.key} 覆蓋執行器`,
            placeholder: '留空沿用',
            suggestions: catalogHelper.runners,
            value: sr.runner || '',
            disabled: readOnly,
            dataset: { field: `tm-stage-${st.key}-runner` },
            onChange(v) {
              const target = ensureStageDraft(st.key);
              target.runner = v.trim();
              pruneStageDraft(st.key);
              dirty = true;
              if (mp) mp.setSuggestions(catalogHelper.modelsFor(v.trim()));
              syncOtherStageEfforts(v.trim(), draftStages[st.key]?.model || '');
            },
          });
          mp = createComboPicker({
            doc,
            manager,
            ariaLabel: `${st.label || st.key} 覆蓋模型`,
            placeholder: '留空沿用',
            suggestions: catalogHelper.modelsFor(sr.runner || ''),
            value: sr.model || '',
            disabled: readOnly,
            dataset: { field: `tm-stage-${st.key}-model` },
            onChange(v) {
              const target = ensureStageDraft(st.key);
              const trimmed = v.trim();
              target.model = trimmed;
              const linked = maybeAutoLinkRunner(target.runner, trimmed, catalogHelper);
              if (linked) {
                target.runner = linked;
                rp.setValue(linked);
                mp.setSuggestions(catalogHelper.modelsFor(linked));
              }
              pruneStageDraft(st.key);
              dirty = true;
              syncOtherStageEfforts(draftStages[st.key]?.runner || '', trimmed);
            },
          });
          es = createCustomSelect({
            doc,
            manager,
            ariaLabel: `${st.label || st.key} 覆蓋強度`,
            options: [{ value: '', label: '沿用' }, ...catalogHelper.effortsFor(sr.runner || '', sr.model || '', sr.effort || '')],
            value: sr.effort || '',
            disabled: readOnly,
            dataset: { field: `tm-stage-${st.key}-effort` },
            onChange(v) {
              const target = ensureStageDraft(st.key);
              target.effort = v;
              pruneStageDraft(st.key);
              dirty = true;
            },
          });
          fields.append(rp.el, mp.el, es.el);
          row.append(head, fields);
          list.append(row);
        }
        sec.append(list);
      }
      content.append(sec);
    }

    // 2. Launch hints & revision metadata
    const metaSec = el(doc, 'section', 'ms-adv-block');
    metaSec.append(el(doc, 'h4', 'ms-adv-title', '派工參數與版本資訊'));
    const dl = el(doc, 'dl', 'ms-adv-dl');
    const appendDl = (k, v) => {
      dl.append(el(doc, 'dt', null, k), el(doc, 'dd', 'mono', v || '—'));
    };
    appendDl('流水線 / 站點', `${eff.pipeline_id || '—'} / ${eff.stage_key || '—'}`);
    appendDl('有效指紋', eff.config_revision || '—');
    appendDl('任務設定版本', `r${t.task_model_config?.revision ?? 0}`);
    appendDl('全域設定版本', `r${t.global_model_config?.revision ?? 0}`);
    appendDl('主力啟動參數', hints.argv?.length ? hints.argv.join(' ') : (eff.dispatchable ? '（由執行器自動解析）' : '（非派工狀態）'));
    const orcaLaunch = eff.orca_launch || t.orca_launch || null;
    if (orcaLaunch) {
      const argsStr = Array.isArray(orcaLaunch.cli_args) && orcaLaunch.cli_args.length
        ? orcaLaunch.cli_args.join(' ')
        : '（auto / 不附加旗標）';
      appendDl('Orca 派工參數', argsStr);
    }
    if (eff.execution_receipt) {
      const r = eff.execution_receipt;
      const matchesCurrent = r.config_revision === eff.config_revision && r.stage_key === eff.stage_key;
      const core = `${describeExecutionStatus(r.status).label}${r.runner && r.model ? ` · ${formatSpecShort(r)}` : ''}${r.reason ? ` (${r.reason})` : ''}`;
      appendDl('最近執行回執', matchesCurrent ? core : `歷史回執（不符目前設定版本）：${core}`);
    }
    metaSec.append(dl);
    content.append(metaSec);

    // 3. Locked model_claim snapshots & legacy 3-segment routing / quota diagnostics
    // Honest wording: a model_claim lock is NOT a verified execution receipt; needs_manual is NOT fallback adoption.
    const legacySec = el(doc, 'section', 'ms-adv-block');
    legacySec.append(el(doc, 'h4', 'ms-adv-title', '已鎖定快照與舊版三段路由紀錄'));
    const ul = el(doc, 'ul', 'ms-adv-list');
    for (const seg of LEGACY_SEGS) {
      const r = t.routes?.[seg];
      const fb = t.route_fallback?.[seg];
      const evalInfo = t.fallback?.[seg]?.last_eval;
      const par = t.parallel?.[seg];
      const li = el(doc, 'li', 'ms-adv-item');
      li.dataset.legacySeg = seg;

      const top = el(doc, 'div', 'ms-adv-item-top');
      top.append(el(doc, 'strong', null, `${LEGACY_SEG_ZH[seg]}（${seg}）`));
      if (r?.locked && r?.snapshot) {
        top.append(el(doc, 'span', 'ms-badge is-neutral', fb?.needs_manual ? '需人工處理' : '已鎖定快照'));
      }
      if (par) {
        top.append(el(doc, 'span', 'ms-chip', `平行：${PAR_ZH[par.value] || par.value}（${PAR_SRC_ZH[par.source] || par.source}）`));
      }
      li.append(top);

      if (r?.locked && r?.snapshot) {
        let snapText = '';
        if (fb && fb.needs_manual) {
          snapText = `已鎖定領取（需人工處理）：${fb.effective_label || r.snapshot.label}${fb.requested_label ? `（原：${fb.requested_label}）` : ''}；待確認額度與執行回執`;
        } else if (fb && fb.used) {
          snapText = `已鎖定領取備援候選（待執行回執確認）：${fb.effective_label}（原：${fb.requested_label}）`;
        } else {
          snapText = `已鎖定領取（待執行回執確認）：${r.snapshot.label}${r.snapshot.locked_at ? `（${formatTime(r.snapshot.locked_at)}）` : ''}`;
        }
        const snapEl = el(doc, 'p', 'ms-adv-line', snapText);
        snapEl.dataset.role = `legacy-snap-${seg}`;
        li.append(snapEl);
      } else if (r?.harness) {
        li.append(el(doc, 'p', 'ms-adv-line mono', `舊表紀錄：${r.harness} / ${r.model || '—'} / ${r.effort || '—'}（${r.origin || 'default'}）`));
      } else {
        li.append(el(doc, 'p', 'ms-muted', '無舊版三段覆寫紀錄'));
      }

      if (r?.claim_error) {
        li.append(el(doc, 'p', 'ms-inline-error', `領取受阻：${r.claim_error}`));
      }
      if (r?.selectable === false && r?.blocked_code) {
        li.append(el(doc, 'p', 'ms-inline-error', `目錄狀態：${r.blocked_code}`));
      }
      if (evalInfo && Array.isArray(evalInfo.candidates) && evalInfo.candidates.length > 0) {
        const evalLine = evalInfo.candidates.map((c) => {
          const q = c.quota ? ` · 額度 ${QUOTA_ZH[c.quota.state] || c.quota.state}` : '';
          return `#${c.index} ${c.label}${q}`;
        }).join('；');
        li.append(el(doc, 'p', 'ms-muted ms-adv-eval', `最近額度判讀：${evalLine}`));
      }
      ul.append(li);
    }
    legacySec.append(ul);
    content.append(legacySec);

    details.append(content);
    return details;
  }

  function render() {
    const scrollHost = typeof container.closest === 'function' ? container.closest('dialog, .drawer') : null;
    const restoreScroll = captureScrollState([scrollHost, container]);
    manager.closeAll();
    container.replaceChildren();
    if (!taskData) return;

    const t = taskData;
    const eff = t.effective_model_config || {
      stage_key: t.stage || t.segment || 'dev',
      pipeline_id: pipelinesState?.default_pipeline || 'software-factory',
      effective_model: { runner: 'auto', model: 'default', effort: 'medium' },
      effective_fallback: [],
      source: 'global',
      sources: { primary: 'global.default', fallback: 'global.default' },
      mode: 'inherit',
      config_revision: '',
      execution_status: 'configured',
      execution_receipt: null,
      diagnostics: [],
      dispatchable: t.state !== 'closed',
    };
    const readOnly = isCorruptedReadOnly() || saving;
    const catalogHelper = extractCatalogSuggestions(catalogList);
    const srcMeta = describeEffectiveSource(eff);
    const execMeta = describeExecutionStatus(eff.execution_status);
    const isServerOverride = t.task_model_config?.task_override?.mode === 'override' || eff.source === 'task_override';
    const curStage = currentStageKey(t);

    const root = el(doc, 'div', 'ms-task-root');
    root.dataset.tmId = String(t.id || '');
    root.dataset.effectiveSource = srcMeta.key;
    root.dataset.executionStatus = String(eff.execution_status || 'configured');

    // Inline unsaved-draft discard confirmation (shared across Esc / Close / Tab switch)
    if (pendingLeaveAction) {
      const bar = el(doc, 'div', 'ms-banner is-warn');
      bar.dataset.role = 'tm-unsaved-confirm';
      bar.setAttribute('role', 'alert');
      bar.append(el(doc, 'span', null, '此任務的模型設定尚有未儲存變更，確定要放棄並離開嗎？'));
      const acts = el(doc, 'div', 'ms-banner-acts');
      const stayBtn = el(doc, 'button', 'ms-btn ms-btn-xs', '繼續編輯');
      stayBtn.type = 'button';
      stayBtn.dataset.action = 'tm-confirm-stay';
      stayBtn.addEventListener('click', () => {
        pendingLeaveAction = null;
        render();
      });
      const leaveBtn = el(doc, 'button', 'ms-btn ms-btn-xs is-danger', '放棄變更並離開');
      leaveBtn.type = 'button';
      leaveBtn.dataset.action = 'tm-confirm-discard-leave';
      leaveBtn.addEventListener('click', () => {
        const fn = pendingLeaveAction;
        pendingLeaveAction = null;
        dirty = false;
        modeManuallySelected = false;
        render();
        if (typeof fn === 'function') fn();
      });
      acts.append(stayBtn, leaveBtn);
      bar.append(acts);
      root.append(bar);
    }

    if (staleRevNotice) {
      const bar = el(doc, 'div', 'ms-banner is-warn');
      bar.dataset.role = 'tm-stale-banner';
      bar.setAttribute('role', 'alert');
      bar.append(makeModelIcon(doc, 'alert', 14), el(doc, 'span', null, staleRevNotice));
      const relBtn = el(doc, 'button', 'ms-btn ms-btn-xs', '放棄草稿並重載');
      relBtn.type = 'button';
      relBtn.dataset.action = 'tm-reload-latest';
      relBtn.addEventListener('click', () => onTaskUpdated(null, { forceReload: true }));
      bar.append(relBtn);
      root.append(bar);
    }

    // Diagnostics (exclude non-blocking historical_receipt from loud top banner)
    const seriousDiags = [
      ...(Array.isArray(eff.diagnostics) ? eff.diagnostics : []),
      ...(Array.isArray(t.task_model_config?.diagnostics) ? t.task_model_config.diagnostics : []),
    ].filter((d) => d && d.code !== 'historical_receipt');
    const uniqueDiagTexts = [...new Set(seriousDiags.map(describeDiagnostic).filter(Boolean))];
    if (uniqueDiagTexts.length > 0) {
      const bar = el(doc, 'div', 'ms-banner is-warn');
      bar.dataset.role = 'tm-diagnostics-banner';
      bar.setAttribute('role', 'alert');
      const box = el(doc, 'div', 'ms-diag-list');
      for (const msg of uniqueDiagTexts) box.append(el(doc, 'p', null, msg));
      bar.append(makeModelIcon(doc, 'alert', 14), box);
      root.append(bar);
    }

    if (conflictMsg) {
      const bar = el(doc, 'div', 'ms-banner is-danger');
      bar.dataset.role = 'tm-conflict-banner';
      bar.setAttribute('role', 'alert');
      bar.append(makeModelIcon(doc, 'alert', 14), el(doc, 'span', null, conflictMsg));
      const relBtn = el(doc, 'button', 'ms-btn ms-btn-xs is-primary', '重新載入任務設定');
      relBtn.type = 'button';
      relBtn.dataset.action = 'tm-reload-latest';
      relBtn.addEventListener('click', () => onTaskUpdated(null, { forceReload: true }));
      bar.append(relBtn);
      root.append(bar);
    }

    if (errorMsg) {
      const bar = el(doc, 'div', 'ms-banner is-danger');
      bar.dataset.role = 'tm-error-banner';
      bar.setAttribute('role', 'alert');
      bar.append(makeModelIcon(doc, 'alert', 14), el(doc, 'span', null, errorMsg));
      root.append(bar);
    }

    // 1. Hero: Effective Result Preview Banner
    const hero = el(doc, 'section', `ms-effective-card is-${srcMeta.tone}`);
    hero.dataset.role = 'effective-preview';

    const heroTop = el(doc, 'div', 'ms-eff-top');
    const heroBadges = el(doc, 'div', 'ms-eff-badges');
    const stagePill = el(doc, 'span', 'ms-badge is-neutral', `站點：${stageLabel(eff.stage_key)}（${eff.stage_key || '—'}）`);
    stagePill.dataset.role = 'eff-stage';
    const srcBadge = el(doc, 'span', `ms-badge is-${srcMeta.tone}`, srcMeta.label);
    srcBadge.dataset.role = 'eff-source';
    const execBadge = el(doc, 'span', `ms-badge is-${execMeta.tone}`, execMeta.label);
    execBadge.dataset.role = 'eff-exec-status';
    execBadge.title = execMeta.desc;
    heroBadges.append(stagePill, srcBadge, execBadge);

    const openGlobalBtn = el(doc, 'button', 'ms-btn ms-btn-xs');
    openGlobalBtn.type = 'button';
    openGlobalBtn.dataset.action = 'open-global-settings';
    openGlobalBtn.append(makeModelIcon(doc, 'sliders', 12), el(doc, 'span', null, '開啟全域設定'));
    openGlobalBtn.addEventListener('click', () => onOpenGlobal({ pipelineId: eff.pipeline_id, trigger: openGlobalBtn }));

    heroTop.append(heroBadges, openGlobalBtn);

    const heroGrid = el(doc, 'div', 'ms-eff-grid');
    const primBox = el(doc, 'div', 'ms-eff-cell');
    primBox.append(
      el(doc, 'span', 'ms-eff-lbl', '目前生效主力模型'),
      el(doc, 'strong', 'ms-eff-val mono', formatSpecShort(eff.effective_model)),
    );
    const fbBox = el(doc, 'div', 'ms-eff-cell');
    fbBox.append(el(doc, 'span', 'ms-eff-lbl', '備援降級鏈'));
    const fbRow = el(doc, 'div', 'ms-eff-fb-chips');
    const effFb = Array.isArray(eff.effective_fallback) ? eff.effective_fallback : [];
    if (effFb.length === 0) {
      fbRow.append(el(doc, 'span', 'ms-muted', '未啟用備援（主力不可用時不降級）'));
    } else {
      effFb.forEach((item, idx) => {
        fbRow.append(el(doc, 'span', 'ms-chip mono', `#${idx + 1} ${formatSpecShort(item)}`));
      });
    }
    fbBox.append(fbRow);
    heroGrid.append(primBox, fbBox);

    hero.append(heroTop, heroGrid);
    const receiptMatches = Boolean(
      eff.execution_receipt
      && eff.execution_receipt.config_revision === eff.config_revision
      && eff.execution_receipt.stage_key === eff.stage_key,
    );
    if (!eff.dispatchable) {
      hero.append(el(doc, 'p', 'ms-muted ms-eff-note', '此任務目前非派工狀態（已結案或位於終點站），以下為預覽設定。'));
    } else if (receiptMatches && (eff.execution_status === 'adopted' || eff.execution_status === 'fallback_used')) {
      hero.append(el(doc, 'p', 'ms-eff-note', `執行器回報：${execMeta.label}（${formatSpecShort(eff.execution_receipt)}）`));
    } else {
      hero.append(el(doc, 'p', 'ms-muted ms-eff-note', '設定已生效，尚未收到匹配此版本的執行器採用回執。'));
    }
    root.append(hero);

    // 2. Binary Mode Switcher: Inherit Global vs Custom Task Override
    const modeWrap = el(doc, 'section', 'ms-mode-section');
    const seg = el(doc, 'div', 'ms-mode-seg');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', '任務模型設定模式');

    const inheritBtn = el(doc, 'button', 'ms-mode-btn' + (uiMode === 'inherit' ? ' is-active' : ''), '沿用全域預設（預設）');
    inheritBtn.type = 'button';
    inheritBtn.dataset.mode = 'inherit';
    inheritBtn.disabled = saving;
    inheritBtn.setAttribute('aria-pressed', String(uiMode === 'inherit'));
    inheritBtn.addEventListener('click', () => {
      if (isServerOverride) {
        resetToInherit();
        return;
      }
      if (uiMode === 'inherit') return;
      uiMode = 'inherit';
      modeManuallySelected = false;
      dirty = false;
      pendingLeaveAction = null;
      errorMsg = '';
      render();
    });

    const overrideBtn = el(doc, 'button', 'ms-mode-btn' + (uiMode === 'override' ? ' is-active' : ''), '針對此任務自訂覆蓋');
    overrideBtn.type = 'button';
    overrideBtn.dataset.mode = 'override';
    overrideBtn.disabled = saving || isCorruptedReadOnly();
    overrideBtn.setAttribute('aria-pressed', String(uiMode === 'override'));
    overrideBtn.addEventListener('click', () => {
      if (uiMode === 'override') return;
      uiMode = 'override';
      modeManuallySelected = true;
      errorMsg = '';
      render();
    });

    seg.append(inheritBtn, overrideBtn);
    modeWrap.append(seg);

    // Mode Body
    if (uiMode === 'inherit') {
      const box = el(doc, 'div', 'ms-inherit-box');
      box.dataset.role = 'tm-inherit-panel';
      const gp = resolveGlobalPreviewForTask(t);
      const srcWord = gp.isCustom ? '全域站點設定' : '全域保底預設';
      box.append(
        el(doc, 'p', 'ms-inherit-lead', `目前將由「${srcWord}」決定本任務的執行模型。修改全域設定時，此任務將自動同步生效。`),
      );
      const summary = el(doc, 'div', 'ms-inherit-summary');
      summary.append(
        el(doc, 'span', 'ms-chip mono', `全域主力：${formatSpecShort(gp.primary)}`),
        el(doc, 'span', 'ms-chip mono', gp.fallback.length ? `全域備援：${gp.fallback.map(formatSpecShort).join(' → ')}` : '全域備援：無'),
      );
      box.append(summary);

      if (isServerOverride) {
        const legacyNotice = el(doc, 'div', 'ms-legacy-restore');
        legacyNotice.append(el(doc, 'span', null, '此任務目前受舊版或自訂覆蓋影響，尚未自動同步全域設定。'));
        const restoreBtn = el(doc, 'button', 'ms-btn is-primary', '還原為全域預設');
        restoreBtn.type = 'button';
        restoreBtn.dataset.action = 'tm-restore-inherit';
        restoreBtn.disabled = readOnly;
        restoreBtn.addEventListener('click', () => resetToInherit());
        legacyNotice.append(restoreBtn);
        box.append(legacyNotice);
      }
      modeWrap.append(box);
    } else {
      const form = el(doc, 'div', 'ms-override-box');
      form.dataset.role = 'tm-override-panel';
      const activeScope = curStage && draftScope === 'stage' ? 'stage' : 'default';
      const activeDraft = activeScope === 'stage' ? (draftStages[curStage] || emptyRuleDraft()) : draftDefault;
      const inherited = resolveInheritedPreviewForScope(t, activeScope);

      const mutateActive = (updater) => {
        const target = activeScope === 'stage' ? ensureStageDraft(curStage) : draftDefault;
        updater(target);
        if (activeScope === 'stage') pruneStageDraft(curStage);
        dirty = true;
      };

      // Scope selector: isolate single-stage edits from task-wide default (H1)
      if (curStage) {
        const scopeRow = el(doc, 'div', 'ms-scope-row');
        scopeRow.append(el(doc, 'span', 'ms-field-lbl', '覆蓋作用範圍'));
        const scopeSeg = el(doc, 'div', 'ms-seg');
        scopeSeg.setAttribute('role', 'group');
        scopeSeg.setAttribute('aria-label', '任務覆蓋作用範圍');
        for (const [sKey, sLabel] of [
          ['stage', `僅此站（${stageLabel(curStage)} · ${curStage}）`],
          ['default', '此任務通用預設（default）'],
        ]) {
          const sb = el(doc, 'button', 'ms-seg-btn' + (activeScope === sKey ? ' is-active' : ''), sLabel);
          sb.type = 'button';
          sb.disabled = readOnly;
          sb.dataset.overrideScope = sKey;
          sb.setAttribute('aria-pressed', String(activeScope === sKey));
          sb.addEventListener('click', () => {
            if (draftScope === sKey) return;
            draftScope = sKey;
            render();
          });
          scopeSeg.append(sb);
        }
        scopeRow.append(scopeSeg);
        form.append(scopeRow);
      }

      const grid = el(doc, 'div', 'ms-field-grid');
      let modelPicker = null;
      let eSelect = null;
      const tmHintEl = el(doc, 'p', 'ms-hint is-warn', '');
      tmHintEl.dataset.role = 'auto-runner-hint';

      const syncTmAutoHint = () => {
        const curDraft = activeScope === 'stage' ? (draftStages[curStage] || emptyRuleDraft()) : draftDefault;
        const effRunner = curDraft.runner || inherited.primary.runner;
        const effModel = curDraft.model || inherited.primary.model;
        const msg = describeAutoRunnerHint(effRunner, effModel, catalogHelper);
        tmHintEl.textContent = msg;
        tmHintEl.hidden = !msg;
      };

      const syncTmEfforts = (runnerVal, modelVal, { includeCurrent = false } = {}) => {
        if (!eSelect) return;
        const curDraft = activeScope === 'stage' ? (draftStages[curStage] || emptyRuleDraft()) : draftDefault;
        const modelEffs = catalogHelper.effortsFor(runnerVal, modelVal, curDraft.effort, { includeCurrent });
        const opts = [
          { value: '', label: `沿用（${inherited.primary.effort}）` },
          ...modelEffs,
        ];
        let nextEff = curDraft.effort;
        if (curDraft.effort && !modelEffs.some((o) => o.value === curDraft.effort)) {
          nextEff = pickEffortForModel(modelEffs, curDraft.effort);
          mutateActive((tgt) => { tgt.effort = nextEff; });
        }
        eSelect.setOptions(opts, nextEff);
      };

      const rField = el(doc, 'div', 'ms-field');
      rField.append(el(doc, 'span', 'ms-field-lbl', '主力執行器 (Runner)'));
      const rPicker = createComboPicker({
        doc,
        manager,
        ariaLabel: '任務覆蓋主力執行器',
        placeholder: `留空沿用：${inherited.primary.runner}`,
        suggestions: catalogHelper.runners,
        value: activeDraft.runner,
        disabled: readOnly,
        dataset: { field: 'tm-override-runner' },
        onChange(val) {
          mutateActive((tgt) => { tgt.runner = val.trim(); });
          const effRunner = val.trim() || inherited.primary.runner;
          const curDraft = activeScope === 'stage' ? (draftStages[curStage] || emptyRuleDraft()) : draftDefault;
          if (modelPicker) modelPicker.setSuggestions(catalogHelper.modelsFor(effRunner));
          syncTmEfforts(effRunner, curDraft.model || inherited.primary.model);
          syncTmAutoHint();
        },
      });
      rField.append(rPicker.el);

      const mField = el(doc, 'div', 'ms-field');
      mField.append(el(doc, 'span', 'ms-field-lbl', '主力模型 (Model)'));
      modelPicker = createComboPicker({
        doc,
        manager,
        ariaLabel: '任務覆蓋主力模型',
        placeholder: `留空沿用：${inherited.primary.model}`,
        suggestions: catalogHelper.modelsFor(activeDraft.runner || inherited.primary.runner),
        value: activeDraft.model,
        disabled: readOnly,
        dataset: { field: 'tm-override-model' },
        onChange(val) {
          const trimmed = val.trim();
          let effRunner = '';
          mutateActive((tgt) => {
            tgt.model = trimmed;
            const curRunner = tgt.runner || inherited.primary.runner;
            const linked = maybeAutoLinkRunner(curRunner, trimmed, catalogHelper);
            if (linked) {
              tgt.runner = linked;
              rPicker.setValue(linked);
              modelPicker.setSuggestions(catalogHelper.modelsFor(linked));
            }
            effRunner = tgt.runner || inherited.primary.runner;
          });
          syncTmEfforts(effRunner, trimmed || inherited.primary.model);
          syncTmAutoHint();
        },
      });
      mField.append(modelPicker.el);

      const eField = el(doc, 'div', 'ms-field');
      eField.append(el(doc, 'span', 'ms-field-lbl', '推理強度 (Effort)'));
      eSelect = createCustomSelect({
        doc,
        manager,
        ariaLabel: '任務覆蓋推理強度',
        options: [
          { value: '', label: `沿用（${inherited.primary.effort}）` },
          ...catalogHelper.effortsFor(activeDraft.runner || inherited.primary.runner, activeDraft.model || inherited.primary.model, activeDraft.effort),
        ],
        value: activeDraft.effort,
        disabled: readOnly,
        dataset: { field: 'tm-override-effort' },
        onChange(val) {
          mutateActive((tgt) => { tgt.effort = val; });
        },
      });
      eField.append(eSelect.el);
      grid.append(rField, mField, eField);
      syncTmAutoHint();

      const fbHead = el(doc, 'div', 'ms-subhead');
      fbHead.append(el(doc, 'strong', null, activeScope === 'stage' ? `此站（${stageLabel(curStage)}）備援降級策略` : '任務通用備援降級策略'));
      const fbSeg = el(doc, 'div', 'ms-seg');
      fbSeg.setAttribute('role', 'group');
      fbSeg.setAttribute('aria-label', '任務備援策略');
      for (const [mKey, mLabel] of [['inherit', '沿用上層備援'], ['custom', '自訂備援鏈'], ['disabled', '停用備援']]) {
        const b = el(doc, 'button', 'ms-seg-btn' + (activeDraft.fallbackMode === mKey ? ' is-active' : ''), mLabel);
        b.type = 'button';
        b.disabled = readOnly;
        b.dataset.tmFbMode = mKey;
        b.setAttribute('aria-pressed', String(activeDraft.fallbackMode === mKey));
        b.addEventListener('click', () => {
          mutateActive((tgt) => {
            tgt.fallbackMode = mKey;
            if (mKey === 'disabled' || mKey === 'inherit') {
              tgt.fallback = [];
            } else if (!Array.isArray(tgt.fallback)) {
              tgt.fallback = [];
            }
          });
          render();
        });
        fbSeg.append(b);
      }

      form.append(grid, tmHintEl, fbHead, fbSeg);
      if (activeDraft.fallbackMode === 'inherit') {
        form.append(el(doc, 'p', 'ms-muted', inherited.fallback.length
          ? `沿用上層備援（${inherited.fallback.map(formatSpecShort).join(' → ')}）`
          : '沿用上層備援（目前未設定備援）'));
      } else if (activeDraft.fallbackMode === 'disabled') {
        form.append(el(doc, 'p', 'ms-muted', '明確停用此範圍的自動備援降級（fallback: []）。'));
      } else {
        const effectivePrimaryForChain = {
          runner: activeDraft.runner || inherited.primary.runner,
          model: activeDraft.model || inherited.primary.model,
          effort: activeDraft.effort || inherited.primary.effort,
        };
        form.append(buildFallbackChainEditor({
          doc,
          manager,
          catalogHelper,
          chain: activeDraft.fallback,
          primarySpec: effectivePrimaryForChain,
          disabled: readOnly,
          scopeLabel: activeScope === 'stage' ? `${stageLabel(curStage)}站` : '此任務',
          draftState: getTaskAddDraft(activeScope === 'stage' ? `stage:${curStage}` : 'default'),
          onEditEnd: () => flushDeferredTaskUpdate(),
          onChange(nextChain) {
            mutateActive((tgt) => {
              tgt.fallbackMode = 'custom';
              tgt.fallback = nextChain;
            });
          },
        }));
      }

      const actions = el(doc, 'div', 'ms-override-actions');
      const saveBtn = el(doc, 'button', 'ms-btn is-primary', saving ? '儲存中…' : '儲存此任務覆蓋');
      saveBtn.type = 'button';
      saveBtn.dataset.action = 'tm-save-override';
      saveBtn.disabled = readOnly;
      saveBtn.addEventListener('click', () => saveOverride());

      const restoreBtn = el(doc, 'button', 'ms-btn');
      restoreBtn.type = 'button';
      restoreBtn.dataset.action = 'tm-restore-inherit';
      restoreBtn.disabled = readOnly;
      restoreBtn.append(makeModelIcon(doc, 'undo', 12), el(doc, 'span', null, '還原為全域預設'));
      restoreBtn.addEventListener('click', () => resetToInherit());

      actions.append(saveBtn, restoreBtn);
      form.append(actions);
      modeWrap.append(form);
    }

    if (statusMsg) {
      const st = el(doc, 'p', 'ms-status', statusMsg);
      st.setAttribute('aria-live', 'polite');
      modeWrap.append(st);
    }
    root.append(modeWrap);

    // 3. Collapsed Advanced & History <details>
    root.append(renderAdvancedSection(t, catalogHelper, readOnly));

    container.append(root);
    lastRenderedSig = taskModelSignature(taskData, catalogList, pipelinesState);
    restoreScroll();
  }

  function applyTaskData(nextTask, { catalog = null, pipelines = null, preserveDraft = false, requestToken = null } = {}) {
    // H5: Drop stale async read responses whose readGen or target task no longer matches
    if (requestToken) {
      if (requestToken.generation !== readGen) return false;
      if (requestToken.taskId && nextTask?.id !== requestToken.taskId) return false;
    }
    if (preserveDraft && taskData && nextTask && nextTask.id !== taskData.id) {
      return false;
    }
    const sameTask = Boolean(taskData && nextTask && taskData.id === nextTask.id);
    if (!sameTask) {
      if (!requestToken) readGen += 1;
      activeWriteSeq += 1;
      saving = false;
      deferredTaskUpdate = null;
      taskAddDrafts.clear();
    }
    if (Array.isArray(catalog)) catalogList = catalog;
    if (pipelines) pipelinesState = pipelines;
    const nextSig = taskModelSignature(nextTask, catalogList, pipelinesState);
    if (preserveDraft && sameTask && nextSig === lastRenderedSig) {
      taskData = nextTask;
      return true;
    }
    const userEditing = isEditingInside(container) || hasPendingTaskAddDraft();
    taskData = nextTask;
    if (!sameTask) {
      advancedOpen = false;
      modeManuallySelected = false;
      pendingLeaveAction = null;
      lastRenderedSig = '';
    }
    if (preserveDraft && sameTask && (dirty || userEditing)) {
      // H2: NEVER overwrite draftBaseRevision, wipe active form focus, or poison lastRenderedSig before rendering
      const incomingRev = Number(nextTask?.task_model_config?.revision ?? 0);
      if (draftBaseRevision !== null && incomingRev !== draftBaseRevision) {
        staleRevNotice = `偵測到其他分頁或終端已更新此任務設定（版本 r${incomingRev}，目前草稿基準 r${draftBaseRevision}），儲存將進行版本衝突檢查。`;
      }
      if (userEditing) {
        deferredTaskUpdate = {
          nextTask,
          catalog: Array.isArray(catalog) ? catalog : catalogList,
          pipelines: pipelines || pipelinesState,
        };
        return true;
      }
    } else if (preserveDraft && sameTask && !dirty && modeManuallySelected && uiMode === 'override') {
      // M2: Keep manually selected override mode across background 10s poll / SSE while refreshing server baseline
      const keepScope = draftScope;
      deferredTaskUpdate = null;
      hydrateDraftFromTask(nextTask);
      uiMode = 'override';
      modeManuallySelected = true;
      draftScope = keepScope;
    } else {
      deferredTaskUpdate = null;
      hydrateDraftFromTask(nextTask);
    }
    render();
    return true;
  }

  function flushDeferredTaskUpdate() {
    if (!deferredTaskUpdate || saving || !taskData) return;
    if (isEditingInside(container) || hasPendingTaskAddDraft()) return;
    const pending = deferredTaskUpdate;
    if (pending.nextTask?.id !== taskData.id) {
      deferredTaskUpdate = null;
      return;
    }
    deferredTaskUpdate = null;
    if (dirty) {
      render();
      return;
    }
    applyTaskData(pending.nextTask, {
      catalog: pending.catalog,
      pipelines: pending.pipelines,
      preserveDraft: true,
    });
  }

  const onContainerFocusOut = () => {
    Promise.resolve().then(flushDeferredTaskUpdate);
  };
  if (container && typeof container.addEventListener === 'function') {
    container.addEventListener('focusout', onContainerFocusOut);
  }

  return {
    beginRequest(expectedTaskId = null) {
      readGen += 1;
      return {
        generation: readGen,
        taskId: expectedTaskId != null ? String(expectedTaskId) : (taskData?.id || null),
      };
    },
    invalidateRequests() {
      readGen += 1;
      return readGen;
    },
    getGeneration: () => readGen,
    setData: applyTaskData,
    requestLeave(onConfirmed) {
      if (!dirty) {
        if (typeof onConfirmed === 'function') onConfirmed();
        return true;
      }
      pendingLeaveAction = typeof onConfirmed === 'function' ? onConfirmed : () => {};
      render();
      return false;
    },
    clear() {
      readGen += 1;
      activeWriteSeq += 1;
      manager.closeAll();
      taskData = null;
      lastRenderedSig = '';
      deferredTaskUpdate = null;
      taskAddDrafts.clear();
      dirty = false;
      saving = false;
      modeManuallySelected = false;
      draftBaseRevision = null;
      staleRevNotice = '';
      pendingLeaveAction = null;
      conflictMsg = '';
      errorMsg = '';
      statusMsg = '';
      container.replaceChildren();
    },
    isDirty: () => dirty,
    isSaving: () => saving,
    getDraftBaseRevision: () => draftBaseRevision,
    getTaskId: () => taskData?.id || null,
    dispose() {
      if (container && typeof container.removeEventListener === 'function') {
        container.removeEventListener('focusout', onContainerFocusOut);
      }
      manager.dispose();
    },
  };
}
