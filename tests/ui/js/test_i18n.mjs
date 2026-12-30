// Unit & integration tests for src/tt/ui/static/i18n.js and Slice 2A localized views.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  LANG_STORAGE_KEY,
  SUPPORTED_LANGS,
  applyDomI18n,
  complexityTitle,
  formatDuration,
  formatQuickDispatchToast,
  formatRelative,
  formatWaitAge,
  getDictionaries,
  getLang,
  liveStateLabel,
  localizeApiError,
  localizeAttentionReason,
  localizeBottleneckReason,
  localizeBuiltinPipeline,
  normalizeLang,
  onLangChange,
  prCiLabel,
  presetName,
  priorityLabel,
  setLang,
  stageLabel,
  stallReasonLabel,
  stateLabel,
  studioTransitionLabel,
  t,
} from '../../../src/tt/ui/static/i18n.js';
import { buildHttpError, buildInvalidJsonError, formatHttpError } from '../../../src/tt/ui/static/http-json.js';
import { renderDashboard, renderDashboardError } from '../../../src/tt/ui/static/dashboard.js';
import { createTrendsController, formatDeltaBadge, renderTrendsReport } from '../../../src/tt/ui/static/trends-report.js';
import { renderGroupsView } from '../../../src/tt/ui/static/groups.js';
import { validateProjectForm } from '../../../src/tt/ui/static/projects.js';
import { createGlobalModelSettingsController } from '../../../src/tt/ui/static/model-settings.js';
import { renderStudio, destroyStudio } from '../../../src/tt/ui/static/studio.js';
import {
  BUILTIN_OFFICE_PACKS,
  getCounterLabels,
  getRoomPackMeta,
  localizeBuiltinOfficePack,
} from '../../../src/tt/ui/static/office/office-packs.js';
import { describeTaskStatusBadge } from '../../../src/tt/ui/static/office/office-cards.js';
import { specialCharLabel, specialCharSubtitle, setLocalSkins } from '../../../src/tt/ui/static/office/office-avatar.js';
import { computeOfficeFloorplan } from '../../../src/tt/ui/static/office/office-layout.js';
import {
  buildOfficeCommandVerbs,
  formatDetailRefHint,
  rateDivergence,
  unifyStatusTerms,
} from '../../../src/tt/ui/static/office/office-chrome-defs.js';
import { renderOffice, destroyOffice } from '../../../src/tt/ui/static/office/office-view.js';
import { createFakeDocument } from './rpg_test_dom.mjs';

const STATIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../src/tt/ui/static');

function placeholderSet(str) {
  return [...new Set([...String(str).matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]))].sort();
}

test('i18n dictionaries: zh-TW and en have 100% key parity, zero empty strings, and matching placeholder variables', () => {
  assert.deepEqual([...SUPPORTED_LANGS], ['zh-TW', 'en']);
  const dicts = getDictionaries();
  const zh = dicts['zh-TW'];
  const en = dicts.en;
  assert.ok(zh && en, 'both dictionaries exist');

  const zhKeys = Object.keys(zh).sort();
  const enKeys = Object.keys(en).sort();
  const missingInEn = zhKeys.filter((k) => !Object.prototype.hasOwnProperty.call(en, k));
  const extraInEn = enKeys.filter((k) => !Object.prototype.hasOwnProperty.call(zh, k));
  assert.deepEqual(missingInEn, [], `keys missing in en: ${missingInEn.join(', ')}`);
  assert.deepEqual(extraInEn, [], `extra keys in en: ${extraInEn.join(', ')}`);

  for (const k of zhKeys) {
    assert.equal(typeof zh[k], 'string', `zh-TW[${k}] must be string`);
    assert.equal(typeof en[k], 'string', `en[${k}] must be string`);
    assert.ok(zh[k].trim().length > 0, `zh-TW[${k}] must not be empty`);
    assert.ok(en[k].trim().length > 0, `en[${k}] must not be empty`);
    assert.deepEqual(
      placeholderSet(en[k]),
      placeholderSet(zh[k]),
      `placeholder mismatch for key "${k}": zh=${zh[k]} vs en=${en[k]}`,
    );
  }
});

test('i18n core: normalizeLang, t() interpolation/fallback, setLang persistence, and throwing localStorage safety', () => {
  assert.equal(normalizeLang('zh-TW'), 'zh-TW');
  assert.equal(normalizeLang('zh-Hant'), 'zh-TW');
  assert.equal(normalizeLang('en'), 'en');
  assert.equal(normalizeLang('en-US'), 'en');
  assert.equal(normalizeLang(''), 'zh-TW');
  assert.equal(normalizeLang(null), 'zh-TW');

  const origStorage = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
  };
  try {
    setLang('zh-TW', { doc: null });
    assert.equal(getLang(), 'zh-TW');
    assert.equal(store.get(LANG_STORAGE_KEY), 'zh-TW');
    assert.equal(t('app.title'), '任務追蹤');
    assert.equal(t('tools.count_flat', { shown: 3, total: 10 }), '3 / 10 筆');
    assert.equal(t('unknown.missing.key'), 'unknown.missing.key');

    setLang('en', { doc: null });
    assert.equal(getLang(), 'en');
    assert.equal(store.get(LANG_STORAGE_KEY), 'en');
    assert.equal(t('app.title'), 'Task Tracker');
    assert.equal(t('tools.count_flat', { shown: 3, total: 10 }), '3 / 10 tasks');
    assert.equal(t('unknown.missing.key'), 'unknown.missing.key');

    // Throwing localStorage (e.g. private browsing) must never throw
    globalThis.localStorage = {
      getItem: () => { throw new Error('SecurityError'); },
      setItem: () => { throw new Error('QuotaExceededError'); },
    };
    assert.doesNotThrow(() => setLang('zh-TW', { doc: null }));
    assert.equal(getLang(), 'zh-TW');
  } finally {
    globalThis.localStorage = origStorage;
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('i18n DOM & listeners: applyDomI18n updates all 4 attributes, setLang syncs html/title, and listener errors are isolated', () => {
  const mkNode = (attrs = {}) => {
    const map = new Map(Object.entries(attrs));
    return {
      textContent: '',
      getAttribute: (k) => (map.has(k) ? map.get(k) : null),
      setAttribute: (k, v) => { map.set(k, String(v)); },
    };
  };
  const elText = mkNode({ 'data-i18n': 'nav.dashboard' });
  const elPh = mkNode({ 'data-i18n-placeholder': 'palette.search_placeholder' });
  const elTitle = mkNode({ 'data-i18n-title': 'topbar.models_title' });
  const elAria = mkNode({ 'data-i18n-aria': 'nav.aria' });
  const all = [elText, elPh, elTitle, elAria];
  const fakeDoc = {
    title: '',
    documentElement: { lang: 'zh-Hant', dataset: {} },
    querySelectorAll: (sel) => {
      const m = sel.match(/^\[([^\]]+)\]$/);
      return m ? all.filter((n) => n.getAttribute(m[1]) != null) : [];
    },
  };

  const seen = [];
  const offBad = onLangChange(() => { throw new Error('boom'); });
  const offGood = onLangChange((lang) => { seen.push(lang); });
  try {
    setLang('en', { persist: false, doc: fakeDoc });
    assert.equal(fakeDoc.documentElement.lang, 'en');
    assert.equal(fakeDoc.documentElement.dataset.lang, 'en');
    assert.equal(fakeDoc.title, 'Task Tracker');
    assert.equal(elText.textContent, 'Overview');
    assert.equal(elPh.getAttribute('placeholder'), 'Search commands');
    assert.equal(elTitle.getAttribute('title'), 'Global Pipeline Model & Fallback Settings');
    assert.equal(elAria.getAttribute('aria-label'), 'Main views');
    assert.deepEqual(seen, ['en']);

    applyDomI18n(fakeDoc);
    assert.equal(elText.textContent, 'Overview');

    offGood();
    setLang('zh-TW', { persist: false, doc: fakeDoc });
    assert.equal(fakeDoc.documentElement.lang, 'zh-Hant');
    assert.equal(fakeDoc.documentElement.dataset.lang, 'zh-TW');
    assert.equal(fakeDoc.title, '任務追蹤');
    assert.equal(elText.textContent, '總覽');
    assert.deepEqual(seen, ['en'], 'unsubscribed listener is not called');
  } finally {
    offBad();
    offGood();
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('i18n domain helpers: state/stage/priority/complexity/stall/live/prCi/preset/duration/relative/waitAge switch cleanly', () => {
  try {
    setLang('zh-TW', { persist: false, doc: null });
    assert.equal(stateLabel('running'), '執行中');
    assert.equal(stageLabel('dispatch'), '派工');
    assert.equal(stageLabel('sre'), '部署');
    assert.equal(priorityLabel(0), 'P0 緊急');
    assert.equal(priorityLabel(1, true), '優先');
    assert.equal(complexityTitle('C2'), 'C2 中型任務');
    assert.equal(stallReasonLabel('ci_failed'), 'CI 失敗');
    assert.equal(liveStateLabel('live'), 'LIVE 活躍');
    assert.equal(prCiLabel('conflict'), '合併衝突');
    assert.equal(presetName('owner'), '等你決定');
    assert.equal(presetName('closed_window', 14), '近 14 天完成');
    assert.equal(studioTransitionLabel('closed'), '已標記交付！');
    assert.equal(formatDuration(90), '1 分鐘');
    assert.equal(formatRelative(1000, 1005), '剛剛');
    assert.equal(formatWaitAge(1000, 1095), '已等 1 分 35 秒');

    setLang('en', { persist: false, doc: null });
    assert.equal(stateLabel('running'), 'Running');
    assert.equal(stageLabel('dispatch'), 'Dispatch');
    assert.equal(stageLabel('sre'), 'Deploy');
    assert.equal(priorityLabel(0), 'P0 Urgent');
    assert.equal(priorityLabel(1, true), 'High');
    assert.equal(complexityTitle('C2'), 'C2 Medium');
    assert.equal(stallReasonLabel('ci_failed'), 'CI Failed');
    assert.equal(liveStateLabel('live'), 'LIVE Active');
    assert.equal(prCiLabel('conflict'), 'Merge Conflict');
    assert.equal(presetName('owner'), 'Needs You');
    assert.equal(presetName('closed_window', 14), 'Done (14d)');
    assert.equal(studioTransitionLabel('closed'), 'Marked delivered!');
    assert.equal(formatDuration(90), '1m');
    assert.equal(formatRelative(1000, 1005), 'just now');
    assert.equal(formatWaitAge(1000, 1095), 'Waiting 1m 35s');
  } finally {
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('localizeApiError & http-json: zh-TW returns server message verbatim; en localizes known codes and fallbacks cleanly', () => {
  try {
    setLang('zh-TW', { persist: false, doc: null });
    assert.equal(
      localizeApiError('csrf', '頁面憑證已過期，請重新整理頁面後再送出', '操作未儲存', 403),
      '頁面憑證已過期，請重新整理頁面後再送出',
    );
    assert.equal(formatHttpError(null, 502, '載入失敗'), '載入失敗（HTTP 502）');
    assert.equal(buildInvalidJsonError(200).message, '伺服器回傳格式異常（HTTP 200）');

    setLang('en', { persist: false, doc: null });
    assert.equal(
      localizeApiError('csrf', '頁面憑證已過期，請重新整理頁面後再送出', '操作未儲存', 403),
      'Session CSRF token expired; reload the page and try again.',
    );
    assert.equal(
      localizeApiError('revision_conflict', '版本衝突', '操作未儲存', 409),
      'Revision conflict: data was updated in another tab or CLI.',
    );
    assert.equal(
      localizeApiError('internal', '內部錯誤', '操作未儲存', 500),
      'Internal server error; please try again.',
    );
    assert.equal(
      localizeApiError('unknown_code_xyz', '未知錯誤', '操作未儲存', 500),
      'Changes not saved (HTTP 500)',
    );
    const err = buildHttpError({ code: 'sensitive', message: '含敏感資訊' }, 422, '操作未儲存');
    assert.equal(err.message, 'Blocked: content appears to contain secrets or sensitive data.');
    assert.equal(err.code, 'sensitive');
    assert.equal(err.status, 422);
    assert.equal(buildInvalidJsonError(200).message, 'Invalid response format from server (HTTP 200)');
  } finally {
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('localizeBuiltinPipeline: translates built-in pipelines in en and preserves custom pipelines and keywords verbatim', () => {
  const builtin = {
    id: 'software-factory',
    name: '軟體工程產線',
    builtin: true,
    stages: [
      { key: 'dev', label: '專案開發線', short_label: '開發', staffing: 'per_project', shelf_label: '待開發貨架', short_shelf_label: '待開發', keywords: ['開發', 'code'] },
      { key: 'done', label: '出貨口', short_label: '交付', staffing: 'terminal', shelf_label: '', short_shelf_label: '', keywords: [] },
    ],
  };
  const custom = {
    id: 'my-custom-flow',
    name: '我的自訂產線',
    builtin: false,
    stages: [
      { key: 'dev', label: '自訂開發站', short_label: '自開', staffing: 'per_project', shelf_label: '自訂貨架', short_shelf_label: '自架', keywords: ['自訂'] },
    ],
  };

  try {
    setLang('zh-TW', { persist: false, doc: null });
    assert.equal(localizeBuiltinPipeline(builtin), builtin);
    assert.equal(localizeBuiltinPipeline(custom), custom);

    setLang('en', { persist: false, doc: null });
    const locBuiltin = localizeBuiltinPipeline(builtin);
    assert.equal(locBuiltin.name, 'Software Factory');
    assert.equal(locBuiltin.stages[0].label, 'Dev Line');
    assert.equal(locBuiltin.stages[0].short_label, 'Dev');
    assert.equal(locBuiltin.stages[0].shelf_label, 'Dev Shelf');
    assert.deepEqual(locBuiltin.stages[0].keywords, ['開發', 'code'], 'keywords must never be stripped');
    assert.equal(locBuiltin.stages[1].shelf_label, '');

    // Custom pipeline (builtin !== true) stays 100% verbatim
    const locCustom = localizeBuiltinPipeline(custom);
    assert.equal(locCustom, custom);
    assert.equal(locCustom.name, '我的自訂產線');
    assert.equal(locCustom.stages[0].label, '自訂開發站');
  } finally {
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('Slice 2A views render clean English while keeping dynamic task/group/project titles verbatim', () => {
  try {
    setLang('en', { persist: false, doc: null });

    // 1. Dashboard Overview
    const { doc: dDoc, container: dBox } = createFakeDocument();
    dDoc.createTextNode = (s) => ({ textContent: String(s ?? ''), children: [] });
    const dashPayload = {
      window_days: 7,
      summary: { needs_owner: 1, overdue_cards: 0, blocked_total: 0, blocked: 0, waiting_dep: 0, overdue_active: 0, idle_sessions: 0, open_tasks: 2, running: 1, ready_unblocked: 1 },
      throughput: { window_days: 7, closed_count: 3, merged_count: 2, avg_open_dwell_sec: 1800, avg_lead_sec: 3600, daily: [{ date: '2026-12-29', closed: 3, merged: 2 }] },
      hints: { needs_owner: '中文提示', blocked_total: '中文', idle_sessions: '中文', open_tasks: '中文', throughput: '中文', dwell: '中文', attention_empty: '中文' },
      projects_total: 1,
      projects: [{ id: 'web', label: 'WebApp', health: 'red', health_reason: '中文健康', repo_bound: false, repo_display: '未綁定資料夾', counts: { needs_owner: 1, blocked: 0, overdue: 0, idle: 0, running: 1, review: 0, closed_window: 2, open: 2 } }],
      attention_total: 1,
      attention: [{ task_id: 'T-99', project: 'web', title: '保留中文任務標題', category: 'owner', reason: '等你拍板', since_at: 1000, overdue: false }],
      active_groups_preview: [{ id: 'g-1', project: 'web', title: '保留中文需求群組', status: 'active', priority: 1, progress: { total: 3, merged: 1, closed: 1 }, total_active_run_sec: 7200, bottleneck: { task_id: 'T-99', category: 'owner', reason_zh: '等你決定 12.6 小時', dwell_sec: 45360 } }],
    };
    renderDashboard(dBox, dashPayload, {}, 1200);
    const dashText = dBox.textContent;
    assert.ok(dashText.includes('Project Health'), 'Overview matrix title localized');
    assert.ok(dashText.includes('Needs You'), 'Overview KPI localized');
    assert.ok(dashText.includes('No folder bound'), 'Unbound repo display localized in EN');
    assert.ok(dashText.includes('Awaiting your decision'), 'Attention reason localized in EN');
    assert.ok(dashText.includes('Awaiting decision 12.6h'), 'Bottleneck reason localized in EN');
    assert.ok(dashText.includes('保留中文任務標題'), 'Dynamic task title preserved verbatim in EN');
    assert.ok(dashText.includes('保留中文需求群組'), 'Dynamic group title preserved verbatim in EN');
    assert.equal(localizeAttentionReason({ reason: '流程受阻 1.3 小時 · 等前置任務完成' }), 'Blocked 1.3h · Waiting on prerequisite task');
    assert.equal(localizeBottleneckReason({ reason_zh: '阻塞 2 項下游任務，已停留 3 小時', dwell_sec: 10800 }), 'Blocking 2 downstream tasks (3h)');

    // 2. Trends Report
    assert.equal(formatDeltaBadge({ current: 5, previous: 5, delta: 0 }).text, 'Flat (prev 5)');
    const { container: tBox } = createFakeDocument();
    renderTrendsReport(tBox, {
      window: 14,
      granularity: 'day',
      summary: { pr_count: 2, pr_task_count: 2, delivered_tasks: 3, local_delivered_tasks: 1, active_projects: 1, delivered_projects: 1, daily_delivered_avg: 0.2, daily_pr_avg: 0.1, in_progress_count: 1, decision_count: 0, open_tasks: 1, blocked_count: 0 },
      series: [{ date: '2026-12-29', label: '12/29', pr_count: 2, pr_task_count: 2, local_delivered: 1, total_delivered: 3, top_projects: [] }],
      projects: [],
      available_projects: [],
    });
    assert.ok(tBox.textContent.includes('Development Trends & PR Report'));
    assert.ok(tBox.textContent.includes('Daily Delivery Trend'));

    // 3. Groups View
    const { container: gBox } = createFakeDocument();
    renderGroupsView(gBox, {
      groups: [{
        id: 'grp-1',
        project: 'web',
        title: '保留原始需求群組標題',
        status: 'active',
        priority: 1,
        progress: { total: 1, closed: 0, merged: 0 },
        tasks: [{ id: 'T-1', project: 'web', title: '保留子單標題', state: 'running', priority: 1 }],
      }],
      legacy: { inferred_groups: [], standalone_open: [], closed_ungrouped: [] },
    }, { expandedGroups: new Set(['grp-1']), expandedQuotes: new Set(), expandedInferred: new Set() });
    assert.ok(gBox.textContent.includes('Active'), 'Group status localized');
    assert.ok(gBox.textContent.includes('保留原始需求群組標題'), 'Group title preserved verbatim');
    assert.ok(gBox.textContent.includes('保留子單標題'), 'Task title preserved verbatim');

    // 4. Project form validation
    const pf = validateProjectForm({ id: '' });
    assert.equal(pf.ok, false);
    assert.equal(pf.fieldErrors.id, 'Please enter a project slug.');
  } finally {
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('model-settings rerender() updates labels to EN without discarding dirty edits', async () => {
  const { doc } = createFakeDocument();
  const dialogEl = doc.createElement('dialog');
  dialogEl.open = false;
  dialogEl.showModal = () => { dialogEl.open = true; };
  dialogEl.close = () => { dialogEl.open = false; };
  const ctrl = createGlobalModelSettingsController({
    dialogEl,
    api: async () => ({
      revision: 3,
      persisted: true,
      default_pipeline: 'software-factory',
      pipelines: [{
        id: 'software-factory',
        name: '軟體工程產線',
        builtin: true,
        stages: [
          { key: 'dev', label: '專案開發線', short_label: '開發', staffing: 'per_project' },
          { key: 'done', label: '出貨口', short_label: '交付', staffing: 'terminal' },
        ],
      }],
      catalog: [{ runner: 'codex', model: 'gpt-5.4', efforts: ['medium', 'high'] }],
      diagnostics: [],
      config: { version: 1, revision: 3, default: { runner: 'auto', model: 'default', effort: 'medium', fallback: [] }, stages: {} },
    }),
  });
  try {
    setLang('zh-TW', { persist: false, doc: null });
    await ctrl.open();
    assert.ok(dialogEl.textContent.includes('全域流水線模型與備援設定'));

    // Mutate default runner to make dialog dirty
    const findByAttr = (root, pred) => {
      const out = [];
      const walk = (n) => {
        if (!n) return;
        if (pred(n)) out.push(n);
        for (const c of n.children || []) walk(c);
      };
      walk(root);
      return out;
    };
    const runnerWrap = findByAttr(dialogEl, (n) => n.dataset?.field === 'global-default-runner')[0];
    const runnerInput = findByAttr(runnerWrap, (n) => n.tagName === 'INPUT')[0];
    runnerInput.value = 'codex';
    runnerInput.dispatch('input');
    assert.equal(ctrl.isDirty(), true);

    setLang('en', { persist: false, doc: null });
    ctrl.rerender();
    assert.equal(ctrl.isDirty(), true, 'dirty state preserved across language switch');
    assert.equal(ctrl.getState().draftConfig.default.runner, 'codex', 'unsaved edit preserved');
    assert.ok(dialogEl.textContent.includes('Global Model & Fallback Settings'), 'title localized to EN');
    assert.ok(dialogEl.textContent.includes('Software Factory'), 'built-in pipeline name localized');
  } finally {
    ctrl.dispose();
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('H3 form validation error codes return field-specific English hints via buildHttpError while preserving zh-TW and unknown fallbacks', () => {
  const cases = [
    ['invalid_title', '專案或標題格式不符', /title/i],
    ['invalid_label', '顯示名稱格式不符', /display name/i],
    ['invalid_description', '專案簡介最多 240 字', /description/i],
    ['invalid_alias', '工作區別名格式不符', /alias/i],
  ];
  try {
    setLang('en', { persist: false, doc: null });
    for (const [code, zhMsg, pattern] of cases) {
      const err = buildHttpError({ code, message: zhMsg }, 422, '操作未儲存');
      assert.equal(err.status, 422);
      assert.equal(err.code, code);
      assert.equal(err.serverMessage, zhMsg);
      assert.ok(pattern.test(err.message), `expected ${code} EN message to match ${pattern}, got: ${err.message}`);
      assert.equal(err.message.includes('Changes not saved'), false, `${code} must not degrade to generic fallback`);
    }
    const unk = buildHttpError({ code: 'totally_unknown_code', message: '未知原因' }, 422, '操作未儲存');
    assert.equal(unk.message, 'Changes not saved (HTTP 422)');

    setLang('zh-TW', { persist: false, doc: null });
    for (const [code, zhMsg] of cases) {
      const err = buildHttpError({ code, message: zhMsg }, 422, '操作未儲存');
      assert.equal(err.message, zhMsg);
    }
  } finally {
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('M3 seconds duration and stalled bottleneck translate cleanly in en while preserving unknown free text', () => {
  try {
    setLang('en', { persist: false, doc: null });
    assert.equal(localizeAttentionReason({ reason: '流程受阻 30 秒' }), 'Blocked 30s');
    assert.equal(localizeAttentionReason({ reason: '確認卡逾期 10 秒' }), 'Decision card overdue 10s');
    assert.equal(localizeBottleneckReason({ reason_zh: '進行中已停滯 3 小時', stale_sec: 10800 }), 'Stalled in progress 3h');
    assert.equal(localizeBottleneckReason({ reason_zh: '進行中已停滯 45 秒' }), 'Stalled in progress 45s');
    assert.equal(localizeAttentionReason({ reason: '使用者自訂自由備註內容' }), '使用者自訂自由備註內容');
    assert.equal(localizeBottleneckReason({ reason_zh: '自訂未知瓶頸描述' }), '自訂未知瓶頸描述');

    setLang('zh-TW', { persist: false, doc: null });
    assert.equal(localizeAttentionReason({ reason: '流程受阻 30 秒' }), '流程受阻 30 秒');
    assert.equal(localizeBottleneckReason({ reason_zh: '進行中已停滯 3 小時', stale_sec: 10800 }), '進行中已停滯 3 小時');
  } finally {
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('H2 trends controller & overview error view keep localized error and retry button across bidirectional language switches with zero extra fetches', async () => {
  const { doc, container } = createFakeDocument();
  let calls = 0;
  let shouldFail = true;
  const ctrl = createTrendsController({
    container,
    fetchTrends: async () => {
      calls += 1;
      if (shouldFail) throw buildHttpError(null, 502, '載入失敗');
      return {
        window: { days: 14, label: '近 14 天' },
        kpis: { pr_count: 1, delivered_tasks: 1, local_delivered_tasks: 0, active_projects: 1, delivered_projects: 1, daily_pace: 0.1, pr_pace: 0.1, wip_count: 0, decision_count: 0, open_tasks: 0, blocked_count: 0, deltas: {} },
        daily: [{ date: '2026-12-29', pr_count: 1, local_count: 0, total: 1, by_project: [] }],
        projects: [],
        available_projects: [],
      };
    },
  });
  const findButtons = (root) => {
    const out = [];
    const walk = (n) => {
      if (!n) return;
      if (n.tagName === 'BUTTON') out.push(n);
      for (const c of n.children || []) walk(c);
    };
    walk(root);
    return out;
  };
  try {
    setLang('en', { persist: false, doc: null });
    await ctrl.load();
    assert.equal(calls, 1);
    assert.ok(container.textContent.includes('Failed to load (HTTP 502)'));
    assert.ok(findButtons(container).some((b) => b.textContent === 'Retry'));

    // Switch en -> zh-TW: must NOT show skeleton or fire fetch; must localize error + Retry button
    setLang('zh-TW', { persist: false, doc: null });
    ctrl.draw();
    assert.equal(calls, 1, 'language switch must not trigger extra fetch');
    assert.ok(container.textContent.includes('載入失敗（HTTP 502）'));
    assert.equal(container.textContent.includes('正在彙整'), false, 'must not collapse into loading skeleton');
    assert.ok(findButtons(container).some((b) => b.textContent === '重試'));

    // Switch zh-TW -> en: error + Retry button localize back with 0 extra fetches
    setLang('en', { persist: false, doc: null });
    ctrl.draw();
    assert.equal(calls, 1);
    assert.ok(container.textContent.includes('Failed to load (HTTP 502)'));
    const retryBtn = findButtons(container).find((b) => b.textContent === 'Retry');
    assert.ok(retryBtn);

    // Click Retry after server recovers -> loads report
    shouldFail = false;
    retryBtn.dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls, 2);
    assert.ok(container.textContent.includes('Development Trends & PR Report'));

    // Overview error card bidirectional localization
    const { container: dBox } = createFakeDocument();
    let dashRetries = 0;
    setLang('zh-TW', { persist: false, doc: null });
    renderDashboardError(dBox, () => { dashRetries += 1; });
    assert.ok(dBox.textContent.includes('總覽暫時讀不到資料'));
    assert.ok(findButtons(dBox).some((b) => b.textContent === '再試一次'));

    setLang('en', { persist: false, doc: null });
    renderDashboardError(dBox, () => { dashRetries += 1; });
    assert.ok(dBox.textContent.includes('Unable to load overview right now'));
    const dRetry = findButtons(dBox).find((b) => b.textContent === 'Retry');
    assert.ok(dRetry);
    dRetry.dispatch('click');
    assert.equal(dashRetries, 1);
  } finally {
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('H1 & M1 & M2 app.js source invariants: draftSaveState redraw, safe localStorage router guard, and localized catalog why/reason', () => {
  const appSrc = readFileSync(resolve(STATIC_DIR, 'app.js'), 'utf8');
  assert.ok(appSrc.includes('function renderDraftChrome()'), 'app.js exposes renderDraftChrome');
  assert.ok(appSrc.includes("else if(!$('editor').hidden&&draft)renderDraftChrome()"), 'onLangChange calls renderDraftChrome without resetting draftSaveState');
  assert.ok(appSrc.includes('let safeStorage=null;try{safeStorage=window.localStorage}catch{}'), 'createRouter wraps localStorage access in try/catch');
  assert.ok(appSrc.includes("'catalog.why.no_models'") && appSrc.includes("'catalog.reason.unavailable_until'"), 'catalog availability reasons use i18n keys');
});

test('i18n.js hygiene: zero innerHTML, zero Unicode So emoji, zero native <select>, zero external URLs', () => {
  const src = readFileSync(resolve(STATIC_DIR, 'i18n.js'), 'utf8');
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src), false);
  assert.equal(/createElement\(\s*['"]select['"]|<select/i.test(src), false);
  assert.equal(/https?:\/\//.test(src), false);
  assert.equal(/\p{So}|\p{Extended_Pictographic}/u.test(src), false);
});

test('PR-2 M3 & L3 regressions: same-prefix free text stays verbatim and EN search placeholder is compact', () => {
  try {
    setLang('en', { persist: false, doc: null });
    // M3: same-prefix custom free text must NOT be swallowed by regex
    assert.equal(localizeBottleneckReason({ reason_zh: '進行中已停滯 原因待查' }), '進行中已停滯 原因待查');
    assert.equal(localizeAttentionReason({ reason: '流程受阻 原因待查' }), '流程受阻 原因待查');
    assert.equal(localizeAttentionReason({ reason: '確認卡逾期 老闆出差中' }), '確認卡逾期 老闆出差中');
    assert.equal(localizeBottleneckReason({ reason_zh: '進行中已停滯' }), 'Stalled in progress');
    assert.equal(localizeBottleneckReason({ reason_zh: '進行中已停滯 2 小時 15 分鐘' }), 'Stalled in progress 2h 15m');
    assert.equal(localizeAttentionReason({ reason: '流程受阻 1 天 4 小時' }), 'Blocked 1d 4h');
    // L3: compact EN search placeholder for 390px viewports
    const ph = t('tools.search_placeholder');
    assert.ok(ph.length <= 36, `EN search placeholder too long (${ph.length}): ${ph}`);
    assert.ok(t('tools.search_aria').length > 0);
  } finally {
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('PR-3 Office & Pipeline API error codes return specific English messages via buildHttpError', () => {
  const cases = [
    ['invalid_office_type', '無效的辦公室類型', /office pack/i],
    ['invalid_floor_packs', '樓層辦公室類型格式無效', /floor office/i],
    ['invalid_message', '交辦內容格式無效', /message/i],
    ['runner_failed', '執行器喚醒失敗', /runner/i],
    ['protected_pipeline', '預設軟體工程產線不可刪除或覆寫', /protected/i],
  ];
  try {
    setLang('en', { persist: false, doc: null });
    for (const [code, zhMsg, pattern] of cases) {
      const err = buildHttpError({ code, message: zhMsg }, 400, '操作失敗');
      assert.ok(pattern.test(err.message), `expected ${code} EN message matching ${pattern}, got: ${err.message}`);
    }
    setLang('zh-TW', { persist: false, doc: null });
    for (const [code, zhMsg] of cases) {
      const err = buildHttpError({ code, message: zhMsg }, 400, '操作失敗');
      assert.equal(err.message, zhMsg);
    }
  } finally {
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('PR-3 Office built-in packs localize in EN while custom non-builtin packs stay verbatim', () => {
  const customPack = {
    version: 1,
    id: 'my-custom-pack',
    name: '我的自訂總部',
    description: '絕不應被翻譯的自訂說明',
    builtin: false,
    theme_accent: '#38bdf8',
    counter_labels: ['自訂進', '自訂待', '自訂卡'],
    zone_tints: {},
    rooms: {
      boss: { label: '自訂老闆室', role: 'boss', subtitle: '自訂副標', accent: '#e6b84c', cards: [] },
    },
  };
  try {
    setLang('en', { persist: false, doc: null });
    for (const bp of BUILTIN_OFFICE_PACKS) {
      const loc = localizeBuiltinOfficePack(bp);
      assert.notEqual(loc.name, bp.name, `builtin pack ${bp.id} should localize name in EN`);
      assert.equal(/[\u4e00-\u9fff]/.test(loc.name), false, `builtin pack ${bp.id} EN name should contain no CJK`);
      assert.equal(getCounterLabels(bp).every((s) => !/[\u4e00-\u9fff]/.test(s)), true);
      assert.equal(/[\u4e00-\u9fff]/.test(getRoomPackMeta(bp, { kind: 'boss' }).label), false);
    }
    assert.deepEqual(getCounterLabels(BUILTIN_OFFICE_PACKS[0]), ['Active', 'Queue', 'Stuck']);
    assert.equal(getRoomPackMeta(BUILTIN_OFFICE_PACKS[0], { kind: 'boss' }).label, 'Boss Office');
    assert.equal(getRoomPackMeta(BUILTIN_OFFICE_PACKS[0], { wing: 'top_left' }).label, 'Strategy Room');
    assert.equal(getRoomPackMeta(BUILTIN_OFFICE_PACKS[0], { wing: 'top_right' }).label, 'Review & Design');
    assert.equal(getRoomPackMeta(BUILTIN_OFFICE_PACKS[0], { wing: 'bottom_right' }).label, 'SRE Glass Room');

    // Custom pack (builtin !== true) stays 100% verbatim
    const customLoc = localizeBuiltinOfficePack(customPack);
    assert.equal(customLoc.name, '我的自訂總部');
    assert.equal(customLoc.description, '絕不應被翻譯的自訂說明');
    assert.deepEqual(getCounterLabels(customPack), ['自訂進', '自訂待', '自訂卡']);
    assert.equal(getRoomPackMeta(customPack, { kind: 'boss' }).label, '自訂老闆室');
  } finally {
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('PR-3 Office pure helpers localize cleanly in EN and restore zh-TW cleanly', () => {
  try {
    setLocalSkins([{
      id: 'sample_guest',
      label: '原創客座',
      label_en: 'Original Guest',
      series: 'Custom',
      subtitle: '系統工程師',
      subtitle_en: 'Systems Engineer',
      preview: '/assets/local-skins/custom/special/sample_guest_down_idle.png',
      sprites_base: '/assets/local-skins/custom/special',
      chair_actions_base: '/assets/local-skins/custom/chair_actions',
    }]);
    setLang('en', { persist: false, doc: null });
    assert.equal(describeTaskStatusBadge({ state: 'blocked' }, 'blocked').label, 'Stuck');
    assert.equal(describeTaskStatusBadge({ state: 'decision' }, 'decision').label, 'Decision');
    assert.equal(describeTaskStatusBadge({ state: 'running' }, 'working').label, 'Active');
    assert.equal(specialCharLabel('sample_guest'), 'Original Guest');
    assert.equal(/[\u4e00-\u9fff]/.test(specialCharSubtitle('sample_guest')), false);
    assert.equal(unifyStatusTerms('流程受阻 3 小時'), 'Blocked 3h');
    assert.equal(unifyStatusTerms('目前進度正常'), 'Healthy');
    assert.equal(rateDivergence('1.000000').label, 'Exact Lock');
    assert.match(formatDetailRefHint({ ref: 'docs/plan.md', status: 'not_found' }, 'tt'), /Source project: tt/);
    const verbs = buildOfficeCommandVerbs({
      projects: [{ id: 'tt', label: 'TT' }],
      bots: [{ id: 'b1', name: 'AlphaBot' }],
      totalFloors: 2,
      floorIndex: 0,
      lightingMode: 'night',
    });
    assert.equal(verbs.find((v) => v.kind === 'goto').label, 'Go to TT');
    assert.equal(verbs.find((v) => v.kind === 'talk').label, 'Assign to AlphaBot');
    assert.match(verbs.find((v) => v.kind === 'lighting').label, /Lighting/);
    assert.match(verbs.find((v) => v.kind === 'floor').label, /Switch floor/i);

    setLang('zh-TW', { persist: false, doc: null });
    assert.equal(describeTaskStatusBadge({ state: 'blocked' }, 'blocked').label, '卡住');
    assert.equal(specialCharLabel('sample_guest'), '原創客座');
    assert.equal(unifyStatusTerms('流程受阻 3 小時'), '流程卡住 3 小時');
  } finally {
    setLocalSkins([]);
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('PR-3 Studio EN rendering: 7-bay labels, custom pipeline verbatim, and live lang toggle preserves Quick Dispatch draft', () => {
  const { doc, container } = createFakeDocument();
  const customBp = {
    id: 'my-custom-flow',
    name: '自訂研發工作坊',
    theme: 'factory',
    builtin: false,
    stages: [
      { key: 'intake', label: '自訂收件站', short_label: '收件', room: 'exec_suite', staffing: 'singleton', state_hint: 'running' },
      { key: 'build', label: '自訂製造站', short_label: '製造', room: 'multi_desk', staffing: 'per_project', state_hint: 'running' },
      { key: 'done', label: '自訂結案口', short_label: '結案', room: 'publish_gate', staffing: 'terminal', state_hint: 'closed' },
    ],
  };
  const tasks = [
    { id: 't-1', project: 'tt', title: '保留動態任務標題不動', state: 'running', stage: 'dev', priority: 1, complexity: 'C2' },
  ];
  const findAll = (root, pred) => {
    const out = [];
    const walk = (n) => {
      if (!n) return;
      if (pred(n)) out.push(n);
      for (const c of n.children || []) walk(c);
    };
    walk(root);
    return out;
  };
  try {
    setLang('en', { persist: false, doc: null });
    renderStudio(container, tasks, {
      pipelines: [{ id: 'software-factory', builtin: true, name: '軟體工程產線', stages: [
        { key: 'dispatch', label: '總指揮派工', short_label: '派工', room: 'exec_suite', staffing: 'singleton', state_hint: 'running' },
        { key: 'spec', label: '指揮官室', short_label: '規劃', room: 'exec_suite', staffing: 'singleton', state_hint: 'running' },
        { key: 'dev', label: '專案開發線', short_label: '開發', room: 'multi_desk', staffing: 'per_project', state_hint: 'running' },
        { key: 'test', label: '測試台', short_label: '測試', room: 'studio_lab', staffing: 'singleton', state_hint: 'running' },
        { key: 'review', label: '審查關', short_label: '審查', room: 'review_gallery', staffing: 'singleton', state_hint: 'review' },
        { key: 'deploy', label: 'SRE 部署', short_label: '部署', room: 'studio_lab', staffing: 'singleton', state_hint: 'running' },
        { key: 'done', label: '出貨口', short_label: '交付', room: 'publish_gate', staffing: 'terminal', state_hint: 'closed' },
      ] }, customBp],
      pipelineId: 'software-factory',
      defaultPipeline: 'software-factory',
    });
    const bayNames = findAll(container, (n) => String(n.className || '').includes('st-bay-name')).map((n) => n.textContent);
    assert.deepEqual(bayNames, ['Dispatch', 'Spec', 'Dev Line', 'Test', 'Review', 'Deploy', 'Done']);
    // Dynamic task title preserved verbatim
    assert.ok(container.textContent.includes('保留動態任務標題不動'));
    // Custom pipeline tab name preserved verbatim
    assert.ok(container.textContent.includes('自訂研發工作坊'));

    // Quick Dispatch draft survives en -> zh-TW -> en
    const qdInput = findAll(container, (n) => String(n.className || '').includes('st-df-title'))[0];
    assert.ok(qdInput, 'Quick Dispatch title input exists');
    qdInput.value = '保留未送出快派草稿';
    qdInput.dispatch('input');

    // Switching back to zh-TW updates bays synchronously and preserves Quick Dispatch draft
    setLang('zh-TW', { persist: false, doc: null });
    const bayNamesZh = findAll(container, (n) => String(n.className || '').includes('st-bay-name')).map((n) => n.textContent);
    assert.equal(bayNamesZh.length, 7);
    assert.ok(bayNamesZh.includes('專案開發線'));
    const qdInputZh = findAll(container, (n) => String(n.className || '').includes('st-df-title'))[0];
    assert.equal(qdInputZh.value, '保留未送出快派草稿');
  } finally {
    destroyStudio(container);
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('PR-3 Fix1 H1: Studio Pipeline Builder (Form/JSON errors & drafts) and Roster unsaved fields survive live language switch', () => {
  const { doc, container } = createFakeDocument();
  const findAll = (root, pred) => {
    const out = [];
    const walk = (n) => {
      if (!n) return;
      if (pred(n)) out.push(n);
      for (const c of n.children || []) walk(c);
    };
    walk(root);
    return out;
  };
  const tasks = [
    { id: 't-1', project: 'alpha', title: '測試任務', state: 'running', stage: 'dev', priority: 1 },
  ];
  try {
    setLang('zh-TW', { persist: false, doc: null });
    renderStudio(container, tasks, { pipeEditorOpen: true });

    // Enter invalid ID + draft name in Form tab and submit to trigger local validation error
    const idIn = findAll(container, (n) => n.dataset?.pipeField === 'id')[0];
    const nameIn = findAll(container, (n) => n.dataset?.pipeField === 'name')[0];
    const form = findAll(container, (n) => String(n.className || '').includes('st-pmod-form'))[0];
    assert.ok(idIn && nameIn && form, 'Pipeline Builder form fields rendered');
    idIn.value = 'BAD ID!';
    idIn.dispatch('input');
    nameIn.value = '草稿 QA form';
    nameIn.dispatch('input');
    form.dispatch('submit', { preventDefault() {} });
    const errZh = findAll(container, (n) => String(n.className || '').includes('st-pmod-err'))[0];
    assert.equal(errZh.hidden, false);
    assert.ok(errZh.textContent.length > 0);

    // Switch to EN -> preserves invalid ID, draft name, and re-translates validation error
    setLang('en', { persist: false, doc: null });
    const idInEn = findAll(container, (n) => n.dataset?.pipeField === 'id')[0];
    const nameInEn = findAll(container, (n) => n.dataset?.pipeField === 'name')[0];
    const errEn = findAll(container, (n) => String(n.className || '').includes('st-pmod-err'))[0];
    assert.equal(idInEn.value, 'BAD ID!');
    assert.equal(nameInEn.value, '草稿 QA form');
    assert.equal(errEn.hidden, false);
    assert.notEqual(errEn.textContent, errZh.textContent);

    // Switch to JSON tab, type malformed JSON, trigger parse error, then toggle EN -> zh-TW
    const jsonTabBtn = findAll(container, (n) => n.dataset?.pipeTab === 'json')[0];
    jsonTabBtn.dispatch('click');
    const jsonArea = findAll(container, (n) => n.dataset?.pipeJsonInput === '1')[0];
    const applyJsonBtn = findAll(container, (n) => n.dataset?.pipeApplyJson === '1')[0];
    jsonArea.value = '{草稿 malformed';
    jsonArea.dispatch('input');
    applyJsonBtn.dispatch('click');
    const jsonErrEn = findAll(container, (n) => String(n.className || '').includes('st-pmod-err'))[0];
    assert.equal(jsonErrEn.hidden, false);

    setLang('zh-TW', { persist: false, doc: null });
    const jsonAreaZh = findAll(container, (n) => n.dataset?.pipeJsonInput === '1')[0];
    const jsonErrZh = findAll(container, (n) => String(n.className || '').includes('st-pmod-err'))[0];
    assert.ok(jsonAreaZh, 'stays on JSON tab after lang switch');
    assert.equal(jsonAreaZh.value, '{草稿 malformed');
    assert.equal(jsonErrZh.hidden, false);
    assert.ok(jsonErrZh.textContent.includes('JSON'));

    // Roster modal: focused nickname + unsaved add fields survive lang switch with 0 update POSTs across palette/langToggle/redraw blur
    destroyStudio(container);
    let rosterUpdateCalls = 0;
    if (!doc.documentElement) doc.documentElement = { dataset: {} };
    renderStudio(container, tasks, { rosterOpen: true, projectMeta: { alpha: { id: 'alpha', label: 'Alpha 原名' } } }, {
      onUpdateProject: async () => { rosterUpdateCalls += 1; },
    });
    const addId = findAll(container, (n) => String(n.className || '').includes('st-rmod-id-input'))[0];
    const addLbl = findAll(container, (n) => String(n.className || '').includes('st-rmod-new-label'))[0];
    const rowLbl = findAll(container, (n) => n.dataset?.rosterLabelInput === 'alpha')[0];
    assert.ok(addId && addLbl && rowLbl, 'Roster inputs rendered');
    addId.value = 'new-proj';
    addId.dispatch('input');
    addLbl.value = '新專案暱稱';
    addLbl.dispatch('input');
    rowLbl.value = '編輯中暱稱';
    rowLbl.dispatch('input');
    // Simulate blur when ⌘K opens #palette
    doc.documentElement.dataset.ttPaletteOpening = '1';
    rowLbl.dispatch('blur', { relatedTarget: null });
    delete doc.documentElement.dataset.ttPaletteOpening;
    // Simulate blur when clicking #langToggle
    rowLbl.dispatch('blur', { relatedTarget: { closest: (sel) => (sel.includes('#langToggle') ? {} : null) } });
    // Simulate live language switch redraw (which dispatches blur on teardown in real browsers)
    const origReplace = container.replaceChildren.bind(container);
    container.replaceChildren = (...args) => {
      rowLbl.dispatch('blur', { relatedTarget: null });
      return origReplace(...args);
    };
    setLang('en', { persist: false, doc: null });
    container.replaceChildren = origReplace;
    assert.equal(rosterUpdateCalls, 0, 'opening palette or switching language while focused on Roster nickname must send 0 rename updates');
    assert.equal(findAll(container, (n) => String(n.className || '').includes('st-rmod-id-input'))[0].value, 'new-proj');
    assert.equal(findAll(container, (n) => String(n.className || '').includes('st-rmod-new-label'))[0].value, '新專案暱稱');
    assert.equal(findAll(container, (n) => n.dataset?.rosterLabelInput === 'alpha')[0].value, '編輯中暱稱');
  } finally {
    destroyStudio(container);
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('PR-3 Fix1 H3 & L1: unifyStatusTerms keeps EN health reasons, translates bottlenecks, preserves M3 free text, and caches EN office packs', () => {
  try {
    setLang('en', { persist: false, doc: null });
    assert.equal(unifyStatusTerms('目前進度正常'), 'Healthy');
    assert.equal(unifyStatusTerms('Blocked 1 · Needs you 1'), 'Blocked 1 · Needs you 1');
    assert.equal(unifyStatusTerms('流程受阻 30 分鐘'), 'Blocked 30m');
    assert.equal(unifyStatusTerms('進行中已停滯 2 小時'), 'Stalled in progress 2h');
    assert.equal(unifyStatusTerms('進行中已停滯 原因待查'), '進行中已停滯 原因待查');
    assert.equal(unifyStatusTerms('流程受阻 原因待查'), '流程受阻 原因待查');
    assert.equal(unifyStatusTerms('確認卡逾期 老闆出差中'), '確認卡逾期 老闆出差中');

    // L1: repeated EN lookups reuse WeakMap-cached object reference
    const p1 = localizeBuiltinOfficePack(BUILTIN_OFFICE_PACKS[0]);
    const p2 = localizeBuiltinOfficePack(BUILTIN_OFFICE_PACKS[0]);
    assert.strictEqual(p1, p2);
    assert.equal(p1.name, 'Software Engineering HQ');
  } finally {
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('PR-3 Fix1 H5: user overrides on builtin pipelines, custom dispatch bay, View JSON raw export, and office-layout builtin flag', () => {
  const { doc, container } = createFakeDocument();
  const findAll = (root, pred) => {
    const out = [];
    const walk = (n) => {
      if (!n) return;
      if (pred(n)) out.push(n);
      for (const c of n.children || []) walk(c);
    };
    walk(root);
    return out;
  };
  try {
    setLang('en', { persist: false, doc: null });
    // Overridden content-studio tagged builtin=true by backend _merge_state
    const overriddenContent = {
      id: 'content-studio',
      name: '我的產線',
      builtin: true,
      theme: 'factory',
      stages: [
        { key: 'research', label: '我的工作站', short_label: '我的', room: 'exec_suite', staffing: 'singleton', state_hint: 'running', shelf_label: '我的貨架', short_shelf_label: '我的' },
        { key: 'draft', label: '腳本撰寫', short_label: '撰寫', room: 'multi_desk', staffing: 'per_project', state_hint: 'running', shelf_label: '待撰寫貨架', short_shelf_label: '待撰寫' },
        { key: 'publish', label: '上架發布', short_label: '發布', room: 'publish_gate', staffing: 'terminal', state_hint: 'closed', shelf_label: '', short_shelf_label: '' },
      ],
    };
    const loc = localizeBuiltinPipeline(overriddenContent);
    assert.equal(loc.name, '我的產線');
    assert.equal(loc.stages[0].label, '我的工作站');
    assert.equal(loc.stages[0].short_label, '我的');
    assert.equal(loc.stages[0].shelf_label, '我的貨架');
    // Unmodified builtin default stage still translates
    assert.equal(loc.stages[1].label, 'Script Draft');
    assert.equal(loc.stages[2].label, 'Publish Gate');

    // Custom dispatch bay (builtin=false) must keep author's label even with custom dispatcherLabel
    const customSeven = {
      id: 'custom-7',
      name: '客製七站',
      builtin: false,
      theme: 'factory',
      stages: [
        { key: 'dispatch', label: '客製派工口', short_label: '客派', room: 'exec_suite', staffing: 'singleton', state_hint: 'running' },
        { key: 'spec', label: '客製規格', short_label: '客規', room: 'exec_suite', staffing: 'singleton', state_hint: 'running' },
        { key: 'dev', label: '客製開發', short_label: '客開', room: 'multi_desk', staffing: 'per_project', state_hint: 'running' },
        { key: 'done', label: '客製交付', short_label: '客交', room: 'publish_gate', staffing: 'terminal', state_hint: 'closed' },
      ],
    };
    renderStudio(container, [], {
      pipelines: [customSeven, overriddenContent],
      pipelineId: 'custom-7',
      defaultPipeline: 'custom-7',
      dispatcherLabel: '小明',
      pipeEditorOpen: true,
    });
    const bayNames = findAll(container, (n) => String(n.className || '').includes('st-bay-name')).map((n) => n.textContent);
    assert.equal(bayNames[0], '客製派工口');

    // View JSON exports raw untranslated builtin data
    const viewJsonBtn = findAll(container, (n) => n.dataset?.pipeInspectJson === 'content-studio')[0];
    assert.ok(viewJsonBtn, 'View JSON button present for builtin content-studio');
    viewJsonBtn.dispatch('click');
    const exportedJson = findAll(container, (n) => n.dataset?.pipeJsonInput === '1')[0].value;
    assert.ok(exportedJson.includes('"name": "我的產線"'));
    assert.ok(exportedJson.includes('"label": "腳本撰寫"'), 'raw untranslated ZH stage label preserved in JSON export');

    // Overridden ops-desk (builtin=true) with custom key='dispatch', label='Dispatch' must NEVER get dispatcherLabel prefix in ZH or EN
    const overriddenOpsDesk = {
      id: 'ops-desk',
      name: '我的營運',
      builtin: true,
      theme: 'factory',
      stages: [
        { key: 'dispatch', label: 'Dispatch', short_label: 'Disp', room: 'exec_suite', staffing: 'singleton', state_hint: 'running' },
        { key: 'execute', label: '專案執行', short_label: '執行', room: 'multi_desk', staffing: 'per_project', state_hint: 'running' },
        { key: 'done', label: '完成歸檔', short_label: '歸檔', room: 'publish_gate', staffing: 'terminal', state_hint: 'closed' },
      ],
    };
    for (const lang of ['zh-TW', 'en']) {
      setLang(lang, { persist: false, doc: null });
      destroyStudio(container);
      renderStudio(container, [], {
        pipelines: [overriddenOpsDesk],
        pipelineId: 'ops-desk',
        defaultPipeline: 'ops-desk',
        dispatcherLabel: '小明 總指揮',
      });
      const dispBtn = findAll(container, (n) => n.dataset?.bayKey === 'dispatch')[0];
      const dispName = findAll(container, (n) => String(n.className || '').includes('st-bay-name'))[0];
      assert.equal(dispName.textContent, 'Dispatch', `ops-desk overridden dispatch label stays Dispatch in ${lang}`);
      assert.equal(dispBtn.title, 'Dispatch', `ops-desk overridden dispatch title stays Dispatch in ${lang}`);
    }

    // office-layout buildFloorplan does NOT force builtin=true when omitted
    setLang('en', { persist: false, doc: null });
    const omittedBuiltin = {
      id: 'software-factory',
      name: '自訂同名產線',
      stages: [
        { key: 'dispatch', label: '總指揮派工', short_label: '派工', room: 'exec_suite', staffing: 'singleton' },
        { key: 'dev', label: '專案開發線', short_label: '開發', room: 'multi_desk', staffing: 'per_project' },
        { key: 'done', label: '出貨口', short_label: '交付', room: 'publish_gate', staffing: 'terminal' },
      ],
    };
    const plan = computeOfficeFloorplan(omittedBuiltin, []);
    const topLeftSuite = plan.rooms.find((r) => r.wing === 'top_left');
    assert.ok(topLeftSuite, 'top_left suite exists');
    assert.equal(topLeftSuite.label, '總指揮派工', 'omitted builtin must NOT auto-localize same-ID custom blueprint to EN');
  } finally {
    destroyStudio(container);
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('PR-3 Office view: siteLangBtn mounts in Scene site group, toggles live without resetting Boss coords, and dispose() unsubscribes onLangChange', () => {
  const { doc, container } = createFakeDocument();
  const findAll = (root, pred) => {
    const out = [];
    const walk = (n) => {
      if (!n) return;
      if (pred(n)) out.push(n);
      for (const c of n.children || []) walk(c);
    };
    walk(root);
    return out;
  };
  // Patch fake DOM methods used by office-view.js if missing
  if (!doc.getElementById) doc.getElementById = () => null;
  if (!doc.querySelector) doc.querySelector = () => null;
  if (!doc.addEventListener) doc.addEventListener = () => {};
  if (!doc.removeEventListener) doc.removeEventListener = () => {};
  if (!doc.documentElement) doc.documentElement = { dataset: { theme: 'bauhaus-light' } };
  doc.defaultView = Object.assign(doc.defaultView || {}, {
    addEventListener() {},
    removeEventListener() {},
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    devicePixelRatio: 1,
    innerWidth: 1440,
    innerHeight: 900,
  });
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const node = origCreate(tag);
    if (node.style && !node.style.setProperty) node.style.setProperty = () => {};
    if (!node.after) {
      node.after = (...items) => {
        const p = node.parentNode;
        if (!p) return;
        const idx = p.children.indexOf(node);
        for (let i = 0; i < items.length; i += 1) {
          const it = items[i];
          it.parentNode = p;
          p.children.splice(idx + 1 + i, 0, it);
        }
      };
    }
    if (!node.prepend) {
      node.prepend = (...items) => {
        for (let i = items.length - 1; i >= 0; i -= 1) {
          const it = items[i];
          it.parentNode = node;
          node.children.unshift(it);
        }
      };
    }
    if (!node.replaceWith) {
      node.replaceWith = (next) => {
        const p = node.parentNode;
        if (!p) return;
        const idx = p.children.indexOf(node);
        if (idx >= 0) {
          next.parentNode = p;
          p.children[idx] = next;
          node.parentNode = null;
        }
      };
    }
    if (!node.remove) {
      node.remove = () => {
        const p = node.parentNode;
        if (!p) return;
        const idx = p.children.indexOf(node);
        if (idx >= 0) p.children.splice(idx, 1);
        node.parentNode = null;
      };
    }
    if (!node.querySelector) {
      node.querySelector = () => null;
    }
    if (!node.querySelectorAll) {
      node.querySelectorAll = (sel) => {
        if (!sel || !sel.includes('data-i18n')) return [];
        const attr = sel.match(/\[(data-i18n[a-z-]*)\]/)?.[1];
        if (!attr) return [];
        const prop = attr.replace(/^data-/, '').replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        return findAll(node, (n) => Boolean(n.dataset && n.dataset[prop]));
      };
    }
    if (!node.getBoundingClientRect) {
      node.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 });
    }
    if (!node.contains) {
      node.contains = (target) => {
        if (!target) return false;
        let cur = target;
        while (cur) {
          if (cur === node) return true;
          cur = cur.parentNode;
        }
        return false;
      };
    }
    return node;
  };
  try {
    setLang('zh-TW', { persist: false, doc: null });
    const root = renderOffice(container, [
      { id: 't-office-1', project: 'tt', title: '辦公室動態任務原文', state: 'running', stage: 'dev', priority: 1 },
    ], {});
    assert.ok(root, 'renderOffice returns root');
    const siteLangBtn = findAll(root, (n) => n.dataset?.control === 'site-lang')[0];
    assert.ok(siteLangBtn, 'siteLangBtn is mounted inside Office Scene popover');
    assert.equal(siteLangBtn.textContent, '切換語言：EN');

    const snapBefore = root.getOfficeViewSnapshot();
    const bossXBefore = snapBefore.boss.x;
    const bossYBefore = snapBefore.boss.y;

    // Click siteLangBtn -> toggles zh-TW -> en without resetting Boss position
    siteLangBtn.dispatch('click');
    assert.equal(getLang(), 'en');
    assert.equal(siteLangBtn.textContent, 'Language: 繁中');
    const snapAfter = root.getOfficeViewSnapshot();
    assert.equal(snapAfter.boss.x, bossXBefore, 'Boss X must not reset on lang toggle');
    assert.equal(snapAfter.boss.y, bossYBefore, 'Boss Y must not reset on lang toggle');
    const bossHudBtn = findAll(root, (n) => n.dataset?.control === 'boss-hud')[0];
    assert.equal(bossHudBtn.textContent, 'Deck (B)');

    // Destroy Office and switch language again -> zero exceptions and zero mutations on detached root immediately on first switch
    destroyOffice(container);
    const detachedSnapBefore = `${siteLangBtn.textContent}|${bossHudBtn.textContent}`;
    setLang('zh-TW', { persist: false, doc: null });
    assert.equal(getLang(), 'zh-TW');
    assert.equal(`${siteLangBtn.textContent}|${bossHudBtn.textContent}`, detachedSnapBefore, 'detached Office DOM nodes must stay untouched immediately on first setLang');
    setLang('en', { persist: false, doc: null });
    assert.equal(getLang(), 'en');
    assert.equal(`${siteLangBtn.textContent}|${bossHudBtn.textContent}`, detachedSnapBefore, 'detached Office DOM nodes must stay untouched on subsequent setLang');
  } finally {
    destroyOffice(container);
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('PR-3 Fix1 H2 & H4: Boss Deck focused input keeps focus/caret/draft on lang switch; same-named 決策關卡 project stays verbatim while missing owner translates', async () => {
  const { doc, container } = createFakeDocument();
  const findAll = (root, pred) => {
    const out = [];
    const walk = (n) => {
      if (!n) return;
      if (pred(n)) out.push(n);
      for (const c of n.children || []) walk(c);
    };
    walk(root);
    return out;
  };
  if (!doc.getElementById) doc.getElementById = () => null;
  if (!doc.querySelector) doc.querySelector = () => null;
  if (!doc.addEventListener) doc.addEventListener = () => {};
  if (!doc.removeEventListener) doc.removeEventListener = () => {};
  if (!doc.documentElement) doc.documentElement = { dataset: { theme: 'bauhaus-light' } };
  const mockAsks = [
    {
      ask_id: 'q-named-gate', kind: 'tt_task', project: 'gate-proj', project_label: '決策關卡',
      title: 'Named gate project ask', question: 'Keep name?', can_answer: true,
    },
    {
      ask_id: 'q-missing-owner', kind: 'runner_gate', project: '', project_label: '', bot_name: '',
      title: 'True missing owner gate', question: 'Fallback?', can_answer: true,
    },
    {
      ask_id: 'q-missing-standalone', kind: 'tt_task', project: '', project_label: '', bot_name: '',
      title: 'True missing owner standalone', question: 'Standalone?', can_answer: true,
    },
  ];
  doc.defaultView = Object.assign(doc.defaultView || {}, {
    addEventListener() {},
    removeEventListener() {},
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    fetch: async (url) => {
      if (String(url).includes('/api/office/blocked-asks')) {
        const body = JSON.stringify({ ok: true, asks: mockAsks, now: Math.floor(Date.now() / 1000) });
        return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => body, json: async () => JSON.parse(body) };
      }
      const empty = JSON.stringify({ ok: true });
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => empty, json: async () => ({ ok: true }) };
    },
    devicePixelRatio: 1,
    innerWidth: 1440,
    innerHeight: 900,
  });
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const node = origCreate(tag);
    if (node.style && !node.style.setProperty) node.style.setProperty = () => {};
    if (!node.focus) {
      node.focus = () => { doc.activeElement = node; };
    }
    if (!node.setSelectionRange) {
      node.setSelectionRange = (s, e) => { node.selectionStart = s; node.selectionEnd = e; };
    }
    if (!node.after) {
      node.after = (...items) => {
        const p = node.parentNode;
        if (!p) return;
        const idx = p.children.indexOf(node);
        for (let i = 0; i < items.length; i += 1) {
          const it = items[i];
          it.parentNode = p;
          p.children.splice(idx + 1 + i, 0, it);
        }
      };
    }
    if (!node.prepend) {
      node.prepend = (...items) => {
        for (let i = items.length - 1; i >= 0; i -= 1) {
          const it = items[i];
          it.parentNode = node;
          node.children.unshift(it);
        }
      };
    }
    if (!node.replaceWith) {
      node.replaceWith = (next) => {
        const p = node.parentNode;
        if (!p) return;
        const idx = p.children.indexOf(node);
        if (idx >= 0) {
          next.parentNode = p;
          p.children[idx] = next;
          node.parentNode = null;
        }
      };
    }
    if (!node.remove) {
      node.remove = () => {
        const p = node.parentNode;
        if (!p) return;
        const idx = p.children.indexOf(node);
        if (idx >= 0) p.children.splice(idx, 1);
        node.parentNode = null;
      };
    }
    if (!node.closest) {
      node.closest = (sel) => {
        let cur = node;
        while (cur) {
          if (sel === '[data-ask-id]' && cur.dataset?.askId) return cur;
          if (sel === '[data-task-id]' && cur.dataset?.taskId) return cur;
          if (sel === '[data-agent-id]' && cur.dataset?.agentId) return cur;
          cur = cur.parentNode;
        }
        return null;
      };
    }
    if (!node.querySelector) {
      node.querySelector = (sel) => {
        if (!sel) return null;
        if (sel === '.of-exec-dispatch input[name="title"]') {
          return findAll(node, (n) => n.tagName === 'INPUT' && (n.name === 'title' || n.dataset?.role === 'boss-dispatch-title'))[0] || null;
        }
        const roleM = sel.match(/\[data-role="([^"]+)"\]/);
        if (roleM) return findAll(node, (n) => n.dataset?.role === roleM[1])[0] || null;
        const actM = sel.match(/\[data-action="([^"]+)"\]/);
        if (actM) return findAll(node, (n) => n.dataset?.action === actM[1])[0] || null;
        const clsM = sel.match(/^\.([a-z0-9_-]+)$/i);
        if (clsM) return findAll(node, (n) => String(n.className || '').split(/\s+/).includes(clsM[1]))[0] || null;
        return null;
      };
    }
    if (!node.querySelectorAll) {
      node.querySelectorAll = (sel) => {
        if (!sel) return [];
        if (sel.includes('button, input, textarea')) {
          return findAll(node, (n) => ['BUTTON', 'INPUT', 'TEXTAREA'].includes(n.tagName));
        }
        if (sel.includes('data-ask-id')) {
          return findAll(node, (n) => Boolean(n.dataset?.askId));
        }
        if (sel.includes('data-i18n')) {
          const attr = sel.match(/\[(data-i18n[a-z-]*)\]/)?.[1];
          if (!attr) return [];
          const prop = attr.replace(/^data-/, '').replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          return findAll(node, (n) => Boolean(n.dataset && n.dataset[prop]));
        }
        return [];
      };
    }
    if (!node.getBoundingClientRect) {
      node.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 });
    }
    if (!node.contains) {
      node.contains = (target) => {
        let cur = target;
        while (cur) {
          if (cur === node) return true;
          cur = cur.parentNode;
        }
        return false;
      };
    }
    return node;
  };
  try {
    setLang('en', { persist: false, doc: null });
    const root = renderOffice(container, [
      { id: 't-1', project: 'alpha', title: 'Alpha Task', state: 'running', stage: 'dev', priority: 1 },
    ], {
      dashboard: {
        summary: { needs_owner: 2, blocked_total: 0, waiting_dep: 0, open_tasks: 1 },
        projects: [{ id: 'alpha', label: 'alpha', health: 'normal', counts: { open: 1, running: 1, blocked: 0 } }],
        attention: [],
        active_groups_preview: [
          {
            id: 'g-1', project: 'alpha', title: 'Group 1', priority: 1,
            progress: { total: 2, merged: 0 },
            bottleneck: { reason_zh: '流程受阻 30 分鐘', dwell_sec: 1800 },
          },
        ],
      },
    }, {
      onLoadBlockedAsks: async () => ({ ok: true, asks: mockAsks, now: Math.floor(Date.now() / 1000) }),
    });
    // Open Boss Deck
    const deckBtn = findAll(root, (n) => n.dataset?.control === 'boss-hud')[0];
    deckBtn.dispatch('click');
    const bossHudEl = findAll(root, (n) => String(n.className || '').includes('of-boss-hud'))[0];
    assert.equal(bossHudEl.dataset.bossLang, 'en');

    // H2: Focus Quick Dispatch title input, enter draft + caret, switch en -> zh-TW
    const titleInp = findAll(bossHudEl, (n) => n.tagName === 'INPUT' && (n.name === 'title' || n.dataset?.role === 'boss-dispatch-title'))[0];
    assert.ok(titleInp, 'Boss Deck Quick Dispatch title input exists');
    titleInp.value = '未送 QA boss';
    titleInp.dispatch('input');
    titleInp.focus();
    titleInp.selectionStart = 2;
    titleInp.selectionEnd = 5;
    assert.equal(doc.activeElement, titleInp);

    setLang('zh-TW', { persist: false, doc: null });
    assert.equal(bossHudEl.dataset.bossLang, 'zh-TW', 'Boss Deck re-renders immediately even while input is focused');
    const titleInpZh = findAll(bossHudEl, (n) => n.tagName === 'INPUT' && (n.name === 'title' || n.dataset?.role === 'boss-dispatch-title'))[0];
    assert.equal(titleInpZh.value, '未送 QA boss');
    assert.equal(doc.activeElement, titleInpZh, 'focus restored to Quick Dispatch input');
    assert.equal(titleInpZh.selectionStart, 2);
    assert.equal(titleInpZh.selectionEnd, 5);

    // H4: Switch to Approvals tab in EN and verify project chips
    setLang('en', { persist: false, doc: null });
    const apTab = findAll(bossHudEl, (n) => n.dataset?.bossTab === 'approvals')[0];
    assert.ok(apTab, 'Approvals tab button exists');
    apTab.dispatch('click');
    await new Promise((r) => setTimeout(r, 25));
    const chips = findAll(bossHudEl, (n) => String(n.className || '').includes('of-ask-proj-chip')).map((n) => n.textContent);
    assert.ok(chips.includes('決策關卡'), `same-named project must stay verbatim in EN, got: ${JSON.stringify(chips)}`);
    assert.ok(chips.includes('Gate'), `missing-owner runner_gate translates to Gate in EN, got: ${JSON.stringify(chips)}`);
    assert.ok(chips.includes('Standalone Ask'), `missing-owner non-gate translates to Standalone Ask in EN, got: ${JSON.stringify(chips)}`);

    // H2 & L2 app.js source invariants: palette saves/restores selection range before command callback; no undefined _tr fallback
    const appSrc = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../src/tt/ui/static/app.js'), 'utf8');
    assert.ok(appSrc.includes('palettePrevSel') && appSrc.includes('restorePaletteSelection()'), 'palette saves and restores selection range across ⌘K commands');
    assert.ok(!appSrc.includes("||_tr('"), 'app.js dispatcherLabel fallbacks must use imported tr() instead of undefined _tr()');
  } finally {
    destroyOffice(container);
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('Issue #13: formatQuickDispatchToast only reports bot notified on dispatched, explains invalid_recipient and all non-dispatched reasons in zh-TW and en', () => {
  try {
    setLang('zh-TW', { persist: false, doc: null });

    // Only relay_status === 'dispatched' claims notification
    assert.equal(
      formatQuickDispatchToast({ id: 'alpha-1', relay: { relay_status: 'dispatched', target_bot: 'bot:WebLead' } }),
      '已上架並通知對應 Bot（alpha-1 → bot:WebLead）',
    );
    assert.equal(
      formatQuickDispatchToast({ id: 'alpha-1', relay: { relay_status: 'dispatched' } }),
      '已上架並通知對應 Bot（alpha-1）',
    );

    // Queued & project_busy keep accurate non-dispatched wording
    assert.equal(
      formatQuickDispatchToast({ id: 'alpha-2', relay: { relay_status: 'queued' } }),
      '已上架並排入通知佇列（alpha-2）',
    );
    assert.equal(
      formatQuickDispatchToast({ id: 'alpha-3', relay: { relay_status: 'skipped', reason: 'project_busy', target_bot: 'bot:WebLead' } }),
      '已上架並排入貨架（alpha-3，該專案目前忙碌中）',
    );

    // invalid_recipient (with placeholder bot:Lead and empty owner_bot) must clearly state not notified & point to factory.toml owner_bot
    const invZh = formatQuickDispatchToast({
      id: 'alpha-4',
      relay: { relay_status: 'skipped', reason: 'invalid_recipient', target_bot: 'bot:Lead' },
    });
    assert.match(invZh, /已上架（alpha-4），但未通知到 Bot/);
    assert.match(invZh, /bot:Lead/);
    assert.match(invZh, /factory\.toml/);
    assert.match(invZh, /owner_bot/);
    assert.doesNotMatch(invZh, /已上架並通知/);

    const invEmptyZh = formatQuickDispatchToast({
      id: 'alpha-5',
      relay: { relay_status: 'skipped', reason: 'invalid_recipient', target_bot: '' },
    });
    assert.match(invEmptyZh, /已上架（alpha-5），但未通知到 Bot/);
    assert.match(invEmptyZh, /factory\.toml/);
    assert.match(invEmptyZh, /owner_bot/);
    assert.doesNotMatch(invEmptyZh, /已上架並通知/);

    // Other non-dispatched reasons (mail_unavailable, hub_missing, error, unknown/missing)
    for (const [relay, expectedSubstr] of [
      [{ relay_status: 'skipped', reason: 'mail_unavailable' }, '找不到郵件通知工具'],
      [{ relay_status: 'mail_unavailable' }, '找不到郵件通知工具'],
      [{ relay_status: 'skipped', reason: 'hub_missing' }, '尚未建立 Hub 資料庫'],
      [{ relay_status: 'hub_missing' }, '尚未建立 Hub 資料庫'],
      [{ relay_status: 'skipped', reason: 'error' }, '通知過程發生錯誤'],
      [{ relay_status: 'error' }, '通知過程發生錯誤'],
      [{ relay_status: 'skipped', reason: 'custom_backend_reason' }, 'custom_backend_reason'],
      [{ relay_status: 'mystery_status' }, 'mystery_status'],
      [{ relay_status: 'skipped' }, '未知原因'],
      [undefined, '未知原因'],
    ]) {
      const msg = formatQuickDispatchToast({ id: 'alpha-6', relay });
      assert.match(msg, /已上架（alpha-6），但未通知到 Bot/, `zh-TW must report not notified for ${JSON.stringify(relay)}: ${msg}`);
      assert.ok(msg.includes(expectedSubstr), `expected "${expectedSubstr}" in "${msg}"`);
      assert.doesNotMatch(msg, /已上架並通知/);
    }

    // English parity
    setLang('en', { persist: false, doc: null });
    assert.equal(
      formatQuickDispatchToast({ id: 'alpha-1', relay: { relay_status: 'dispatched', target_bot: 'bot:WebLead' } }),
      'Dispatched and notified bot (alpha-1 -> bot:WebLead)',
    );
    assert.equal(
      formatQuickDispatchToast({ id: 'alpha-1', relay: { relay_status: 'dispatched' } }),
      'Dispatched and notified bot (alpha-1)',
    );
    assert.equal(
      formatQuickDispatchToast({ id: 'alpha-2', relay: { relay_status: 'queued' } }),
      'Placed on shelf and queued bot notification (alpha-2)',
    );
    assert.equal(
      formatQuickDispatchToast({ id: 'alpha-3', relay: { relay_status: 'skipped', reason: 'project_busy' } }),
      'Placed on shelf (alpha-3, project currently busy)',
    );

    const invEn = formatQuickDispatchToast({
      id: 'alpha-4',
      relay: { relay_status: 'skipped', reason: 'invalid_recipient', target_bot: 'bot:Lead' },
    });
    assert.match(invEn, /Placed on shelf \(alpha-4\), but bot was not notified/);
    assert.match(invEn, /bot:Lead/);
    assert.match(invEn, /factory\.toml/);
    assert.match(invEn, /owner_bot/);
    assert.doesNotMatch(invEn, /Dispatched and notified/);

    const invEmptyEn = formatQuickDispatchToast({
      id: 'alpha-5',
      relay: { relay_status: 'skipped', reason: 'invalid_recipient' },
    });
    assert.match(invEmptyEn, /Placed on shelf \(alpha-5\), but bot was not notified/);
    assert.match(invEmptyEn, /factory\.toml/);
    assert.match(invEmptyEn, /owner_bot/);

    for (const [relay, expectedSubstr] of [
      [{ relay_status: 'skipped', reason: 'mail_unavailable' }, 'mail notifier unavailable'],
      [{ relay_status: 'skipped', reason: 'hub_missing' }, 'hub database missing'],
      [{ relay_status: 'skipped', reason: 'error' }, 'notification error'],
      [{ relay_status: 'skipped', reason: 'custom_backend_reason' }, 'custom_backend_reason'],
      [{ relay_status: 'mystery_status' }, 'mystery_status'],
      [{ relay_status: ' dispatched ', target_bot: 'bot:WebLead' }, ' dispatched '],
      [{ relay_status: 'skipped' }, 'unknown reason'],
      [null, 'unknown reason'],
    ]) {
      const msg = formatQuickDispatchToast({ id: 'alpha-6', relay });
      assert.match(msg, /Placed on shelf \(alpha-6\), but bot was not notified/, `en must report not notified for ${JSON.stringify(relay)}: ${msg}`);
      assert.ok(msg.includes(expectedSubstr), `expected "${expectedSubstr}" in "${msg}"`);
      assert.doesNotMatch(msg, /Dispatched and notified/);
    }

    // L1 strict equality in zh-TW + M1 coordinator stage guidance (dispatch/spec mentions dispatcher_bot / owner_bot)
    setLang('zh-TW', { persist: false, doc: null });
    const paddedZh = formatQuickDispatchToast({ id: 'alpha-7', relay: { relay_status: ' dispatched ', target_bot: 'bot:WebLead' } });
    assert.match(paddedZh, /已上架（alpha-7），但未通知到 Bot/);
    assert.doesNotMatch(paddedZh, /已上架並通知/);
    const specInvZh = formatQuickDispatchToast(
      { id: 'alpha-8', relay: { relay_status: 'skipped', reason: 'invalid_recipient', target_bot: 'bot:Lead' } },
      { stage: 'spec' },
    );
    assert.match(specInvZh, /dispatcher_bot \/ owner_bot/);
    assert.match(specInvZh, /factory\.toml/);

    setLang('en', { persist: false, doc: null });
    const dispatchInvEn = formatQuickDispatchToast(
      { id: 'alpha-8', relay: { relay_status: 'skipped', reason: 'invalid_recipient', target_bot: 'bot:Lead' } },
      { stage: 'dispatch' },
    );
    assert.match(dispatchInvEn, /dispatcher_bot \/ owner_bot/);
    assert.match(dispatchInvEn, /factory\.toml/);

    // Source wiring guard: app.js quickDispatchStudio delegates to formatQuickDispatchToast
    const appSrc = readFileSync(resolve(STATIC_DIR, 'app.js'), 'utf8');
    assert.match(appSrc, /notice\(formatQuickDispatchToast\(finalRes,\{stage:normStage\|\|dispatchStage\}\)\);/);
    assert.equal(appSrc.includes('toast.dispatch_plain'), false, 'app.js must not use legacy misleading toast.dispatch_plain');
  } finally {
    setLang('zh-TW', { persist: false, doc: null });
  }
});

test('Issue #13 H1: real app.js quickDispatchStudio uses final-stage relay on two-step non-native dispatch and preserves single-step native dispatch', async () => {
  const appSrc = readFileSync(resolve(STATIC_DIR, 'app.js'), 'utf8');
  const nsStart = appSrc.indexOf('const STAGE_ALIASES=');
  const nsEnd = appSrc.indexOf('function taskStageKey(', nsStart);
  const qdStart = appSrc.indexOf('async function quickDispatchStudio(');
  const qdEnd = appSrc.indexOf('async function registerStudioTrack(', qdStart);
  assert.ok(nsStart > 0 && nsEnd > nsStart && qdStart > 0 && qdEnd > qdStart, 'locate normalizeStage and quickDispatchStudio in app.js');
  const block = `${appSrc.slice(nsStart, nsEnd)}\n${appSrc.slice(qdStart, qdEnd)}\nreturn quickDispatchStudio;`;

  function buildRunner(apiHandler) {
    const calls = [];
    const notices = [];
    let seq = 0;
    const factory = new Function(
      'api', 'crypto', 'refresh', 'loadStudioEvents', 'notice', 'formatQuickDispatchToast',
      block,
    );
    const fn = factory(
      async (path, body) => {
        calls.push({ path, body });
        return await apiHandler(path, body, calls.length);
      },
      { randomUUID: () => `req-${++seq}` },
      async () => {},
      async () => {},
      (msg) => notices.push(msg),
      formatQuickDispatchToast,
    );
    return { fn, calls, notices };
  }

  try {
    // 1) Native single-step dispatch ('dev') keeps single call with wake=true
    setLang('zh-TW', { persist: false, doc: null });
    {
      const { fn, calls, notices } = buildRunner(async () => ({
        id: 'dev-1',
        relay: { relay_status: 'dispatched', target_bot: 'bot:WebLead' },
      }));
      const out = await fn({ project: 'alpha', title: 'Native dev task', priority: 1, stage: 'dev' });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].path, '/api/studio/dispatch');
      assert.equal(calls[0].body.stage, 'dev');
      assert.equal(calls[0].body.wake, true);
      assert.equal(out.id, 'dev-1');
      assert.equal(notices[0], '已上架並通知對應 Bot（dev-1 → bot:WebLead）');
    }

    // 2) Two-step non-native stage ('research'): step 1 dispatched, step 2 skipped/invalid_recipient -> MUST report unnotified
    for (const [lang, expectMatch, forbidMatch] of [
      ['zh-TW', /已上架（cs-1），但未通知到 Bot.*bot:Lead.*factory\.toml.*owner_bot/, /已上架並通知/],
      ['en', /Placed on shelf \(cs-1\), but bot was not notified.*bot:Lead.*owner_bot.*factory\.toml/, /Dispatched and notified/],
    ]) {
      setLang(lang, { persist: false, doc: null });
      const { fn, calls, notices } = buildRunner(async (path) => {
        if (path === '/api/studio/dispatch') {
          return { id: 'cs-1', relay: { relay_status: 'dispatched', target_bot: 'bot:Coordinator' } };
        }
        return {
          ok: true,
          task_id: 'cs-1',
          state: 'ready',
          stage: 'research',
          relay: { relay_status: 'skipped', reason: 'invalid_recipient', target_bot: 'bot:Lead' },
        };
      });
      const out = await fn({ project: 'content-proj', title: 'Research topic', priority: 1, stage: 'research' });
      assert.equal(calls.length, 2);
      assert.equal(calls[0].path, '/api/studio/dispatch');
      assert.equal(calls[0].body.stage, 'spec');
      assert.equal(calls[0].body.wake, false);
      assert.equal(calls[1].path, '/api/studio/task-state');
      assert.deepEqual({ task_id: calls[1].body.task_id, state: calls[1].body.state, stage: calls[1].body.stage }, {
        task_id: 'cs-1',
        state: 'ready',
        stage: 'research',
      });
      assert.equal(out.id, 'cs-1');
      assert.equal(out.relay.reason, 'invalid_recipient');
      assert.match(notices[0], expectMatch);
      assert.doesNotMatch(notices[0], forbidMatch);
    }

    // 3) Two-step non-native stage ('research'): step 1 skipped/invalid_recipient, step 2 dispatched -> MUST report notified project bot
    for (const [lang, expected] of [
      ['zh-TW', '已上架並通知對應 Bot（cs-2 → bot:ProjectLead）'],
      ['en', 'Dispatched and notified bot (cs-2 -> bot:ProjectLead)'],
    ]) {
      setLang(lang, { persist: false, doc: null });
      const { fn, calls, notices } = buildRunner(async (path) => {
        if (path === '/api/studio/dispatch') {
          return { id: 'cs-2', relay: { relay_status: 'skipped', reason: 'invalid_recipient', target_bot: 'bot:Lead' } };
        }
        return {
          ok: true,
          task_id: 'cs-2',
          state: 'ready',
          stage: 'research',
          relay: { relay_status: 'dispatched', target_bot: 'bot:ProjectLead' },
        };
      });
      const out = await fn({ project: 'content-proj', title: 'Research topic 2', priority: 2, stage: 'research' });
      assert.equal(calls.length, 2);
      assert.equal(calls[0].body.wake, false);
      assert.equal(out.id, 'cs-2');
      assert.equal(out.relay.relay_status, 'dispatched');
      assert.equal(out.relay.target_bot, 'bot:ProjectLead');
      assert.equal(notices[0], expected);
    }
  } finally {
    setLang('zh-TW', { persist: false, doc: null });
  }
});
