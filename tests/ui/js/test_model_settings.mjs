// Unit & static-hygiene tests for Shared Global Model Settings Modal + Redesigned Task "模型" Tab (Slice S4).
// Run directly: node --test tests/ui/js/test_model_settings.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EFFORT_OPTIONS,
  EXECUTION_STATUS_META,
  createCustomSelect,
  createDropdownManager,
  createGlobalModelSettingsController,
  createTaskModelTabController,
  describeEffectiveSource,
  describeExecutionStatus,
  resolveStagePreview,
} from '../../../src/tt/ui/static/model-settings.js';
import { createFakeDocument, findAll } from './rpg_test_dom.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = resolve(HERE, '../../../src/tt/ui/static');

function makeDialog(doc) {
  const dlg = doc.createElement('dialog');
  dlg.open = false;
  dlg.showModal = () => { dlg.open = true; };
  dlg.close = () => {
    dlg.open = false;
    dlg.dispatch('close');
  };
  return dlg;
}

function makePipelines() {
  return [
    {
      id: 'ops-3',
      name: '維運三站',
      stages: [
        { key: 'intake', label: '受理', staffing: 'shared' },
        { key: 'act', label: '處理', staffing: 'per_project' },
        { key: 'done', label: '完成', staffing: 'terminal' },
      ],
    },
    {
      id: 'software-factory',
      name: '軟體開發工坊',
      stages: [
        { key: 'dispatch', label: '派工', staffing: 'shared' },
        { key: 'spec', label: '規劃', staffing: 'shared' },
        { key: 'dev', label: '開發', staffing: 'per_project' },
        { key: 'test', label: '測試', staffing: 'shared' },
        { key: 'review', label: '審查', staffing: 'shared' },
        { key: 'deploy', label: '部署', staffing: 'shared' },
        { key: 'done', label: '交付', staffing: 'terminal' },
      ],
    },
    {
      id: 'custom-8',
      name: '八站客製流程',
      stages: [
        { key: 'intake', label: '收件', staffing: 'shared' },
        { key: 'brief', label: '簡報', staffing: 'shared' },
        { key: 'wireframe', label: '線框', staffing: 'per_project' },
        { key: 'build', label: '建置', staffing: 'per_project' },
        { key: 'qa', label: '品保', staffing: 'shared' },
        { key: 'audit', label: '稽核', staffing: 'shared' },
        { key: 'release', label: '發布', staffing: 'shared' },
        { key: 'ship', label: '歸檔', staffing: 'terminal' },
      ],
    },
  ];
}

function makeGlobalResponse(overrides = {}) {
  return {
    ok: true,
    config: {
      version: 1,
      revision: 2,
      default: {
        runner: 'claude-code',
        model: 'sonnet',
        effort: 'medium',
        fallback: [
          { runner: 'codex', model: 'gpt-5', effort: 'high' },
          { runner: 'agy', model: 'gemini-pro', effort: 'medium' },
        ],
      },
      stages: {
        review: { runner: 'codex', model: 'gpt-5', effort: 'xhigh' },
      },
    },
    revision: 2,
    persisted: true,
    catalog: [
      { runner: 'claude-code', model: 'sonnet', efforts: ['low', 'medium', 'high'] },
      { runner: 'claude-code', model: 'opus', efforts: ['medium', 'high', 'max'] },
      { runner: 'codex', model: 'gpt-5', efforts: ['medium', 'high', 'xhigh'] },
      { runner: 'agy', model: 'gemini-pro', efforts: ['low', 'medium', 'high'] },
    ],
    pipelines: makePipelines(),
    default_pipeline: 'software-factory',
    project_bindings: { alpha: 'custom-8' },
    diagnostics: [],
    ...overrides,
  };
}

function makeTaskDetail(overrides = {}) {
  return {
    id: 'task-101',
    project: 'alpha',
    title: '重構模型設定 UI',
    state: 'running',
    stage: 'dev',
    segment: 'dev',
    effective_model_config: {
      stage_key: 'dev',
      pipeline_id: 'software-factory',
      effective_model: { runner: 'claude-code', model: 'sonnet', effort: 'medium' },
      effective_fallback: [{ runner: 'codex', model: 'gpt-5', effort: 'high' }],
      source: 'global',
      sources: { primary: 'global.default', fallback: 'global.default' },
      mode: 'inherit',
      config_revision: 'abc123def456789012345678',
      execution_status: 'configured',
      execution_receipt: null,
      diagnostics: [],
      dispatchable: true,
    },
    task_model_config: {
      revision: 3,
      task_override: null,
      execution_receipt: null,
      diagnostics: [],
    },
    global_model_config: makeGlobalResponse().config,
    launch_hints: {
      argv: ['--runner', 'claude-code', '--model', 'sonnet', '--effort', 'medium'],
      fallback: [['--runner', 'codex', '--model', 'gpt-5', '--effort', 'high']],
    },
    routes: {
      spec: { harness: null, model: null, effort: null, locked: false, snapshot: null },
      dev: {
        harness: 'claude-code',
        model: 'sonnet',
        effort: 'medium',
        origin: 'default',
        locked: true,
        snapshot: { harness: 'claude-code', model: 'sonnet', label: 'Claude Sonnet (medium)', locked_at: 1700000000 },
      },
      ship: { harness: null, model: null, effort: null, locked: false, snapshot: null },
    },
    route_fallback: {},
    fallback: {},
    parallel: { dev: { value: 'serial', source: 'builtin' } },
    ...overrides,
  };
}

test('global model settings: renders dynamic 3/7/8-station pipelines, hides diagnostics when clean, and keeps unsaved edits across switches', async () => {
  const { doc } = createFakeDocument();
  const dialog = makeDialog(doc);
  const snapshot = makeGlobalResponse();
  const calls = [];
  const ctrl = createGlobalModelSettingsController({
    dialogEl: dialog,
    api: async (path, body) => {
      calls.push({ path, body });
      if (path === '/api/config/models' && !body) return snapshot;
      throw new Error(`unexpected ${path}`);
    },
  });

  await ctrl.open();
  assert.equal(dialog.open, true);
  assert.equal(calls.length, 1);
  assert.equal(findAll(dialog, (n) => n.dataset?.role === 'ms-diagnostics-banner').length, 0, 'no fabricated diagnostics when empty');

  // Default 7-stage software-factory has 6 non-terminal stations
  let rows = findAll(dialog, (n) => Boolean(n.dataset?.stageRow));
  assert.deepEqual(rows.map((r) => r.dataset.stageRow), ['dispatch', 'spec', 'dev', 'test', 'review', 'deploy']);

  // review has custom override badge, dev inherits default
  const reviewRow = rows.find((r) => r.dataset.stageRow === 'review');
  const devRow = rows.find((r) => r.dataset.stageRow === 'dev');
  assert.equal(findAll(reviewRow, (n) => n.dataset?.role === 'stage-source')[0].textContent, '此站專屬');
  assert.equal(findAll(devRow, (n) => n.dataset?.role === 'stage-source')[0].textContent, '沿用保底');

  // Edit global default model -> dirty flag becomes true
  const defModelCombo = findAll(dialog, (n) => n.dataset?.field === 'global-default-model')[0];
  const defModelInput = findAll(defModelCombo, (n) => n.tagName === 'INPUT')[0];
  defModelInput.value = 'opus-custom-1';
  defModelInput.dispatch('input');
  assert.equal(ctrl.isDirty(), true);

  // Switch pipeline to 3-station (2 non-terminal) via custom dropdown
  const pipeWrap = findAll(dialog, (n) => n.dataset?.role === 'pipeline-switcher')[0];
  const pipeTrigger = findAll(pipeWrap, (n) => n.getAttribute('role') === 'combobox')[0];
  pipeTrigger.click();
  const opt3 = findAll(pipeWrap, (n) => n.getAttribute('role') === 'option' && n.dataset.value === 'ops-3')[0];
  opt3.click();
  rows = findAll(dialog, (n) => Boolean(n.dataset?.stageRow));
  assert.deepEqual(rows.map((r) => r.dataset.stageRow), ['intake', 'act']);
  assert.equal(ctrl.isDirty(), true, 'unsaved edits preserved across pipeline switch');
  assert.equal(ctrl.getState().draftConfig.default.model, 'opus-custom-1');

  // Switch pipeline to 8-station (7 non-terminal)
  const pipeWrap2 = findAll(dialog, (n) => n.dataset?.role === 'pipeline-switcher')[0];
  findAll(pipeWrap2, (n) => n.getAttribute('role') === 'combobox')[0].click();
  findAll(pipeWrap2, (n) => n.getAttribute('role') === 'option' && n.dataset.value === 'custom-8')[0].click();
  rows = findAll(dialog, (n) => Boolean(n.dataset?.stageRow));
  assert.deepEqual(rows.map((r) => r.dataset.stageRow), ['intake', 'brief', 'wireframe', 'build', 'qa', 'audit', 'release']);
  ctrl.dispose();
});

test('global model settings: fallback reorder/add/remove, stage fallback disable ([]), stage reset, and POST payload contract', async () => {
  const { doc } = createFakeDocument();
  const dialog = makeDialog(doc);
  const snapshot = makeGlobalResponse();
  let savedPayload = null;
  let onSavedCount = 0;

  const ctrl = createGlobalModelSettingsController({
    dialogEl: dialog,
    api: async (path, body) => {
      if (path === '/api/config/models' && !body) return snapshot;
      if (path === '/api/config/models' && body) {
        savedPayload = body;
        return { ok: true, config: { ...body.config, revision: 3 }, revision: 3, persisted: true, replayed: false };
      }
      throw new Error(`unexpected ${path}`);
    },
    onSaved: () => { onSavedCount += 1; },
  });

  await ctrl.open();

  // Reorder global fallback: move item #2 up -> agy/gemini-pro becomes #1
  const defSec = findAll(dialog, (n) => n.dataset?.section === 'global-default')[0];
  const upBtns = findAll(defSec, (n) => n.dataset?.action === 'fallback-up');
  assert.equal(upBtns[0].disabled, true);
  assert.equal(upBtns[1].disabled, false);
  upBtns[1].click();
  assert.equal(ctrl.getState().draftConfig.default.fallback[0].runner, 'agy');
  assert.equal(ctrl.getState().draftConfig.default.fallback[1].runner, 'codex');

  // Add a custom fallback link
  const addRunner = findAll(defSec, (n) => n.dataset?.field === 'fallback-runner')[0];
  const addModel = findAll(defSec, (n) => n.dataset?.field === 'fallback-model')[0];
  const rInp = findAll(addRunner, (n) => n.tagName === 'INPUT')[0];
  const mInp = findAll(addModel, (n) => n.tagName === 'INPUT')[0];
  rInp.value = 'my-runner';
  rInp.dispatch('input');
  mInp.value = 'my-model-v2';
  mInp.dispatch('input');
  findAll(defSec, (n) => n.dataset?.action === 'fallback-add')[0].click();
  assert.equal(ctrl.getState().draftConfig.default.fallback.length, 3);
  assert.equal(ctrl.getState().draftConfig.default.fallback[2].model, 'my-model-v2');

  // Remove the 2nd fallback (codex)
  findAll(defSec, (n) => n.dataset?.action === 'fallback-remove')[1].click();
  assert.equal(ctrl.getState().draftConfig.default.fallback.length, 2);

  // Expand 'dev' station and explicitly disable fallback (fallback: [])
  findAll(dialog, (n) => n.dataset?.action === 'stage-edit' && n.dataset.stageKey === 'dev')[0].click();
  findAll(dialog, (n) => n.dataset?.stageFbMode === 'dev:disabled')[0].click();
  assert.deepEqual(ctrl.getState().draftConfig.stages.dev.fallback, []);

  // Reset 'review' station back to Global Default
  findAll(dialog, (n) => n.dataset?.action === 'stage-reset' && n.dataset.stageKey === 'review')[0].click();
  assert.equal(ctrl.getState().draftConfig.stages.review, undefined);

  // Save -> check exact POST payload
  const saveBtn = findAll(dialog, (n) => n.dataset?.action === 'ms-save')[0];
  assert.equal(saveBtn.disabled, false);
  saveBtn.click();
  await new Promise((r) => setTimeout(r, 0));

  assert.ok(savedPayload, 'POST /api/config/models called');
  assert.equal(typeof savedPayload.request_id, 'string');
  assert.equal(savedPayload.expected_revision, 2);
  assert.deepEqual(savedPayload.config.stages.dev.fallback, []);
  assert.equal(savedPayload.config.stages.review, undefined);
  assert.equal(ctrl.isDirty(), false);
  assert.equal(ctrl.getState().loadedRevision, 3);
  assert.equal(onSavedCount, 1);
  ctrl.dispose();
});

test('global model settings: 409 conflict banner + one-click reload latest, corrupted file read-only guard, and unsaved close protection', async () => {
  const { doc } = createFakeDocument();
  const dialog = makeDialog(doc);
  let loadCount = 0;

  const ctrl = createGlobalModelSettingsController({
    dialogEl: dialog,
    api: async (path, body) => {
      if (path === '/api/config/models' && !body) {
        loadCount += 1;
        return makeGlobalResponse({ revision: loadCount === 1 ? 2 : 5, config: { ...makeGlobalResponse().config, revision: loadCount === 1 ? 2 : 5 } });
      }
      if (path === '/api/config/models' && body) {
        const err = new Error('revision conflict');
        err.code = 'revision_conflict';
        err.status = 409;
        throw err;
      }
      throw new Error(`unexpected ${path}`);
    },
  });

  await ctrl.open();

  // Make dirty
  const defModelCombo = findAll(dialog, (n) => n.dataset?.field === 'global-default-model')[0];
  const inp = findAll(defModelCombo, (n) => n.tagName === 'INPUT')[0];
  inp.value = 'conflict-model';
  inp.dispatch('input');
  assert.equal(ctrl.isDirty(), true);

  // Unsaved close protection: first close click shows inline confirmation and keeps dialog open
  findAll(dialog, (n) => n.dataset?.action === 'ms-close')[0].click();
  assert.equal(dialog.open, true, 'dialog stays open when dirty');
  assert.equal(findAll(dialog, (n) => n.dataset?.role === 'ms-unsaved-confirm').length, 1);

  // Clicking "繼續編輯" dismisses confirm bar
  findAll(dialog, (n) => n.dataset?.action === 'ms-confirm-stay')[0].click();
  assert.equal(findAll(dialog, (n) => n.dataset?.role === 'ms-unsaved-confirm').length, 0);
  assert.equal(ctrl.isDirty(), true);

  // Trigger 409 conflict on save
  findAll(dialog, (n) => n.dataset?.action === 'ms-save')[0].click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(findAll(dialog, (n) => n.dataset?.role === 'ms-conflict-banner').length, 1);

  // One-click reload latest resolves conflict and updates revision to 5
  findAll(dialog, (n) => n.dataset?.action === 'ms-reload-latest')[0].click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(findAll(dialog, (n) => n.dataset?.role === 'ms-conflict-banner').length, 0);
  assert.equal(ctrl.getState().loadedRevision, 5);
  assert.equal(ctrl.isDirty(), false);

  // Dirty again then confirm discard & close
  const inp2 = findAll(findAll(dialog, (n) => n.dataset?.field === 'global-default-model')[0], (n) => n.tagName === 'INPUT')[0];
  inp2.value = 'discard-me';
  inp2.dispatch('input');
  findAll(dialog, (n) => n.dataset?.action === 'ms-close')[0].click();
  findAll(dialog, (n) => n.dataset?.action === 'ms-confirm-discard-close')[0].click();
  assert.equal(dialog.open, false);
  ctrl.dispose();

  // Corrupted file diagnostics -> read-only guard disables save and shows diagnostics banner
  const { doc: doc2 } = createFakeDocument();
  const dlg2 = makeDialog(doc2);
  const ctrl2 = createGlobalModelSettingsController({
    dialogEl: dlg2,
    api: async () => makeGlobalResponse({ diagnostics: [{ code: 'invalid_model_config', message: 'bad json' }] }),
  });
  await ctrl2.open();
  assert.equal(findAll(dlg2, (n) => n.dataset?.role === 'ms-diagnostics-banner').length, 1);
  assert.equal(findAll(dlg2, (n) => n.dataset?.action === 'ms-save')[0].disabled, true);
  ctrl2.dispose();
});

test('task model tab: inherit -> override -> restore flow, collapsed <details>, and honest execution status', async () => {
  const { doc, container } = createFakeDocument();
  const requests = [];
  let openedGlobal = null;

  const ctrl = createTaskModelTabController({
    container,
    api: async (path, body) => {
      requests.push({ path, body });
      if (path === '/api/tasks/task-101/model/config') {
        const effRule = body.config.stages?.dev || body.config.default || {};
        return {
          ok: true,
          replayed: false,
          revision: 4,
          effective_model_config: {
            ...makeTaskDetail().effective_model_config,
            effective_model: {
              runner: effRule.runner || 'claude-code',
              model: effRule.model || 'sonnet',
              effort: effRule.effort || 'medium',
            },
            effective_fallback: Array.isArray(effRule.fallback) ? effRule.fallback : makeTaskDetail().effective_model_config.effective_fallback,
            source: 'task_override',
            sources: { primary: 'task_override', fallback: 'task_override' },
            mode: 'override',
          },
          task_model_config: { revision: 4, task_override: body.config, execution_receipt: null, diagnostics: [] },
          global_model_config: makeGlobalResponse().config,
          launch_hints: { argv: ['--runner', effRule.runner || 'claude-code', '--model', effRule.model || 'sonnet'], fallback: [] },
        };
      }
      if (path === '/api/tasks/task-101/model/inherit') {
        return {
          ok: true,
          replayed: false,
          revision: 5,
          effective_model_config: makeTaskDetail().effective_model_config,
          task_model_config: { revision: 5, task_override: { mode: 'inherit' }, execution_receipt: null, diagnostics: [] },
          global_model_config: makeGlobalResponse().config,
          launch_hints: makeTaskDetail().launch_hints,
        };
      }
      throw new Error(`unexpected ${path}`);
    },
    onOpenGlobal: (opts) => { openedGlobal = opts; },
  });

  const initial = makeTaskDetail();
  ctrl.setData(initial, { catalog: makeGlobalResponse().catalog, pipelines: { pipelines: makePipelines(), default_pipeline: 'software-factory' } });

  // First screen: effective preview shows honest status (NEVER "已使用" without receipt) & Global shortcut works
  const srcBadge = findAll(container, (n) => n.dataset?.role === 'eff-source')[0];
  const execBadge = findAll(container, (n) => n.dataset?.role === 'eff-exec-status')[0];
  assert.equal(srcBadge.textContent, '沿用全域預設');
  assert.equal(execBadge.textContent, '已配置待派工');
  assert.equal(container.textContent.includes('已使用'), false, 'never claims 已使用 without receipt');

  // <details> starts collapsed
  const adv = findAll(container, (n) => n.dataset?.role === 'tm-advanced')[0];
  assert.equal(adv.tagName, 'DETAILS');
  assert.equal(adv.open, false);

  // Shortcut to open global settings passes pipelineId
  findAll(container, (n) => n.dataset?.action === 'open-global-settings')[0].click();
  assert.equal(openedGlobal?.pipelineId, 'software-factory');

  // Switch to custom override mode
  findAll(container, (n) => n.dataset?.mode === 'override')[0].click();
  assert.equal(findAll(container, (n) => n.dataset?.role === 'tm-override-panel').length, 1);

  // Edit model and disable fallback (defaults to current stage 'dev', never polluting task default)
  const modelCombo = findAll(container, (n) => n.dataset?.field === 'tm-override-model')[0];
  const mInput = findAll(modelCombo, (n) => n.tagName === 'INPUT')[0];
  mInput.value = 'opus';
  mInput.dispatch('input');
  findAll(container, (n) => n.dataset?.tmFbMode === 'disabled')[0].click();

  // Save task override -> verify exact payload & expected_revision from task_model_config.revision (3)
  findAll(container, (n) => n.dataset?.action === 'tm-save-override')[0].click();
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/api/tasks/task-101/model/config');
  assert.equal(requests[0].body.expected_revision, 3);
  assert.equal(requests[0].body.config.mode, 'override');
  assert.deepEqual(requests[0].body.config.default, {});
  assert.equal(requests[0].body.config.stages.dev.model, 'opus');
  assert.deepEqual(requests[0].body.config.stages.dev.fallback, []);
  assert.equal(findAll(container, (n) => n.dataset?.role === 'eff-source')[0].textContent, '此任務自訂覆蓋');

  // Restore to Global Default -> verify POST /inherit with ONLY { request_id, expected_revision: 4 }
  findAll(container, (n) => n.dataset?.action === 'tm-restore-inherit')[0].click();
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(requests.length, 2);
  assert.equal(requests[1].path, '/api/tasks/task-101/model/inherit');
  assert.deepEqual(Object.keys(requests[1].body).sort(), ['expected_revision', 'request_id']);
  assert.equal(requests[1].body.expected_revision, 4);
  assert.equal(findAll(container, (n) => n.dataset?.role === 'eff-source')[0].textContent, '沿用全域預設');
  assert.equal(findAll(container, (n) => n.dataset?.role === 'tm-inherit-panel').length, 1);

  // Verify zero native <select> in rendered Task Models DOM
  assert.equal(findAll(container, (n) => n.tagName === 'SELECT').length, 0);
  ctrl.dispose();
});

test('task model tab: honest source & execution_status labels + legacy restore CTA', () => {
  assert.equal(describeEffectiveSource({ sources: { primary: 'global.default', fallback: 'global.default' } }).label, '沿用全域預設');
  assert.equal(describeEffectiveSource({ sources: { primary: 'global.stage', fallback: 'global.default' } }).label, '沿用全域站點設定');
  assert.equal(describeEffectiveSource({ sources: { primary: 'task_override', fallback: 'global.default' } }).label, '此任務自訂覆蓋');
  assert.equal(describeEffectiveSource({ sources: { primary: 'legacy_task', fallback: 'legacy_task' } }).label, '舊版任務設定');

  assert.deepEqual(
    Object.keys(EXECUTION_STATUS_META).map((k) => [k, describeExecutionStatus(k).label]),
    [
      ['configured', '已配置待派工'],
      ['dispatched', '已派發'],
      ['adopted', '已採用'],
      ['fallback_used', '已切換備援'],
      ['unsupported', '不支援'],
    ],
  );
  assert.deepEqual(EFFORT_OPTIONS.map((o) => o.value), ['default', 'low', 'medium', 'high', 'xhigh', 'ultra', 'max']);

  // Stage preview distinguishes inherit vs custom vs disabled
  const cfg = makeGlobalResponse().config;
  cfg.stages.test = { fallback: [] };
  assert.equal(resolveStagePreview(cfg, 'dev').fallbackMode, 'inherit');
  assert.equal(resolveStagePreview(cfg, 'test').fallbackMode, 'disabled');
  assert.equal(resolveStagePreview(cfg, 'review').isCustom, true);

  // Legacy task shows 舊版任務設定 and restore button
  const { doc, container } = createFakeDocument();
  const ctrl = createTaskModelTabController({ container, api: async () => ({}) });
  ctrl.setData(makeTaskDetail({
    effective_model_config: {
      ...makeTaskDetail().effective_model_config,
      source: 'task_override',
      sources: { primary: 'legacy_task', fallback: 'legacy_task' },
      mode: 'override',
      execution_status: 'fallback_used',
      execution_receipt: { status: 'fallback_used', runner: 'codex', model: 'gpt-5', effort: 'high' },
    },
  }));
  assert.equal(findAll(container, (n) => n.dataset?.role === 'eff-source')[0].textContent, '舊版任務設定');
  assert.equal(findAll(container, (n) => n.dataset?.role === 'eff-exec-status')[0].textContent, '已切換備援');
  assert.equal(findAll(container, (n) => n.dataset?.action === 'tm-restore-inherit').length, 1);
  ctrl.dispose();
});

test('custom select: keyboard navigation (ArrowDown/Enter/Escape) works with zero native <select>', () => {
  const { doc } = createFakeDocument();
  const mgr = createDropdownManager(doc);
  let picked = '';
  const sel = createCustomSelect({
    doc,
    manager: mgr,
    ariaLabel: '推理強度',
    options: EFFORT_OPTIONS,
    value: 'medium',
    onChange: (v) => { picked = v; },
  });
  assert.equal(findAll(sel.el, (n) => n.tagName === 'SELECT').length, 0);
  sel.trigger.dispatch('keydown', { key: 'ArrowDown' });
  assert.equal(sel.listbox.hidden, false);
  sel.trigger.dispatch('keydown', { key: 'ArrowDown' });
  sel.trigger.dispatch('keydown', { key: 'Enter' });
  assert.equal(picked, 'high');
  assert.equal(sel.getValue(), 'high');
  assert.equal(sel.listbox.hidden, true);
  mgr.dispose();
});

test('static hygiene: zero innerHTML, zero Unicode So, zero native <select>, dual-theme CSS, and clean wiring', () => {
  const js = readFileSync(resolve(STATIC_DIR, 'model-settings.js'), 'utf8');
  const css = readFileSync(resolve(STATIC_DIR, 'model-settings.css'), 'utf8');
  const html = readFileSync(resolve(STATIC_DIR, 'index.html'), 'utf8');
  const appJs = readFileSync(resolve(STATIC_DIR, 'app.js'), 'utf8');
  const officePanels = readFileSync(resolve(STATIC_DIR, 'office/office-panels.js'), 'utf8');
  const serverPy = readFileSync(resolve(STATIC_DIR, '../server.py'), 'utf8');

  // Strict DOM & content hygiene on new files
  assert.equal(/(?:\.innerHTML|\.outerHTML|insertAdjacentHTML|document\.write)/i.test(js), false, 'no innerHTML/outerHTML/insertAdjacentHTML/document.write');
  assert.equal(/\p{So}/u.test(js), false, 'zero Unicode So emoji in model-settings.js');
  assert.equal(/\p{So}/u.test(css), false, 'zero Unicode So emoji in model-settings.css');
  assert.equal(/createElement\(\s*['"]select['"]/i.test(js), false, 'zero native <select> in model-settings.js');
  assert.equal(/<select\b/i.test(js), false, 'zero <select> markup in model-settings.js');
  assert.equal(/linear-gradient|radial-gradient/i.test(css), false, 'zero cheap gradients in model-settings.css');
  assert.ok(css.includes('tabular-nums'), 'tabular-nums alignment in model-settings.css');
  assert.ok(css.includes('[data-theme="dark"]'), 'dark theme fallback tokens in model-settings.css');
  assert.ok(css.includes('@media (max-width: 900px)'), 'responsive narrow breakpoint in model-settings.css');
  assert.match(css, /\.ms-badge\[hidden\][\s\S]*?display:\s*none;/, 'L1: .ms-badge[hidden] enforces display: none');

  // No unexpected external URLs in model-settings.js/css
  const urls = js.match(/https?:\/\/[^\s'"`)]*/gi) || [];
  assert.deepEqual(urls, ['http://www.w3.org/2000/svg']);
  assert.equal(/https?:\/\//i.test(css), false, 'zero external URLs in model-settings.css');

  // Wiring checks
  assert.ok(serverPy.includes("'/model-settings.js'"), 'server.py serves /model-settings.js');
  assert.ok(serverPy.includes("'/model-settings.css'"), 'server.py serves /model-settings.css');
  assert.ok(html.includes('href="/model-settings.css"'), 'index.html loads model-settings.css');
  assert.ok(html.includes('id="modelSettingsBtn"'), 'index.html has topbar Global Model Settings button');
  assert.ok(html.includes('id="modelSettingsDialog"'), 'index.html mounts shared Global Model Settings dialog');
  assert.ok(officePanels.includes("open-model-settings"), 'office-panels.js mounts Office entry to shared editor');
  assert.ok(appJs.includes("from './model-settings.js'"), 'app.js imports model-settings.js');
  assert.ok(appJs.includes('onOpenModelSettings'), 'app.js passes shared editor opener into Office');
  assert.ok(appJs.includes('guardTaskModelLeave'), 'M1: app.js guards drawer tab switches against losing dirty task model drafts');
  assert.ok(appJs.includes('taskModelTab.requestLeave'), 'M1: app.js guards drawer close/Esc against losing dirty task model drafts');
  assert.ok(appJs.includes('invalidateModelLoads'), 'H5: app.js invalidates in-flight model loads on drawer close / task switch / tab switch');
  assert.ok(appJs.includes('taskModelTab.beginRequest(expectedTaskId)'), 'H5: showModels binds generation token and expected taskId');
  assert.ok(appJs.includes('drawerNavSeq'), 'H5: open/closeDrawer/syncTaskDrawer guard async task opens with drawerNavSeq');
  assert.ok(appJs.includes('taskModelTab?.getTaskId()===opened'), 'M1/H7: repeat click guard lives on models tab click handler');
  assert.equal(/⚠|🔒/.test(appJs), false, 'legacy So emoji removed from app.js task model tab');
});

test('H1 regression: editing review stage preserves dev stage override and keeps default & spec stage unpolluted (verified against S3 resolver)', async () => {
  const { container } = createFakeDocument();
  let savedConfig = null;
  const globalCfg = makeGlobalResponse().config;
  const pipes = { pipelines: makePipelines(), default_pipeline: 'software-factory', project_bindings: {} };

  const taskWithDevOnly = makeTaskDetail({
    stage: 'dev',
    effective_model_config: {
      ...makeTaskDetail().effective_model_config,
      stage_key: 'dev',
      effective_model: { runner: 'codex', model: 'dev-only', effort: 'high' },
      effective_fallback: [],
      source: 'task_override',
      sources: { primary: 'task_override', fallback: 'task_override' },
      mode: 'override',
    },
    task_model_config: {
      revision: 3,
      task_override: {
        mode: 'override',
        default: {},
        stages: {
          dev: { runner: 'codex', model: 'dev-only', effort: 'high', fallback: [] },
        },
      },
      execution_receipt: null,
      diagnostics: [],
    },
    global_model_config: globalCfg,
  });

  const ctrl = createTaskModelTabController({
    container,
    api: async (path, body) => {
      assert.equal(path, '/api/tasks/task-101/model/config');
      savedConfig = body.config;
      return {
        ok: true,
        replayed: false,
        revision: 4,
        effective_model_config: taskWithDevOnly.effective_model_config,
        task_model_config: { revision: 4, task_override: body.config, execution_receipt: null, diagnostics: [] },
        global_model_config: globalCfg,
        launch_hints: taskWithDevOnly.launch_hints,
      };
    },
  });

  ctrl.setData(taskWithDevOnly, { catalog: makeGlobalResponse().catalog, pipelines: pipes });

  // Edit ONLY review stage inside <details> (never touching dev or default)
  const reviewModelWrap = findAll(container, (n) => n.dataset?.field === 'tm-stage-review-model')[0];
  assert.ok(reviewModelWrap, 'review stage override input exists in advanced section');
  const reviewModelInp = findAll(reviewModelWrap, (n) => n.tagName === 'INPUT')[0];
  reviewModelInp.value = 'review-only-v1';
  reviewModelInp.dispatch('input');

  findAll(container, (n) => n.dataset?.action === 'tm-save-override')[0].click();
  await new Promise((r) => setTimeout(r, 0));

  assert.ok(savedConfig, 'override saved');
  assert.deepEqual(savedConfig.default, {}, 'task default stays empty and is NEVER polluted by dev stage');
  assert.deepEqual(savedConfig.stages.dev, { runner: 'codex', model: 'dev-only', effort: 'high', fallback: [] });
  assert.deepEqual(savedConfig.stages.review, { model: 'review-only-v1' });
  assert.equal(savedConfig.stages.spec, undefined);

  // Verify saved override against the real Python S3 resolver across dev / review / spec
  const pyOut = execFileSync(
    'python3',
    [
      '-c',
      `import json, sys; sys.path.insert(0, 'src'); from tt.model_config import resolve_effective_model_config
payload = json.loads(sys.stdin.read())
out = {}
for st in ('dev', 'review', 'spec'):
    out[st] = resolve_effective_model_config(payload['global'], pipelines=payload['pipes'], stage_key=st, task_override=payload['override'])
print(json.dumps(out))`,
    ],
    {
      cwd: resolve(HERE, '../../..'),
      input: JSON.stringify({ global: globalCfg, pipes, override: savedConfig }),
      encoding: 'utf8',
    },
  );
  const resolved = JSON.parse(pyOut);
  assert.deepEqual(resolved.dev.effective_model, { runner: 'codex', model: 'dev-only', effort: 'high' });
  assert.deepEqual(resolved.dev.effective_fallback, []);
  assert.equal(resolved.review.effective_model.model, 'review-only-v1');
  assert.equal(resolved.review.effective_model.runner, 'codex', 'review inherits runner from global.stages.review');
  assert.deepEqual(resolved.spec.effective_model, { runner: 'claude-code', model: 'sonnet', effort: 'medium' }, 'spec remains clean global default');
  assert.equal(resolved.spec.source, 'global', 'spec is unpolluted by dev/review overrides');
  assert.equal(resolved.spec.effective_fallback.length, 2, 'spec keeps global fallback chain');
  ctrl.dispose();
});

test('H2 regression: dirty task draft pins original draftBaseRevision across quiet refresh and triggers 409 instead of bypassing it', async () => {
  const { container } = createFakeDocument();
  const sentRevisions = [];
  const ctrl = createTaskModelTabController({
    container,
    api: async (_path, body) => {
      sentRevisions.push(body.expected_revision);
      const err = new Error('revision conflict');
      err.code = 'revision_conflict';
      err.status = 409;
      throw err;
    },
  });

  const rev3Task = makeTaskDetail({
    task_model_config: { revision: 3, task_override: null, execution_receipt: null, diagnostics: [] },
  });
  ctrl.setData(rev3Task, { catalog: makeGlobalResponse().catalog, pipelines: { pipelines: makePipelines(), default_pipeline: 'software-factory' } });
  assert.equal(ctrl.getDraftBaseRevision(), 3);

  // User starts editing at r3
  findAll(container, (n) => n.dataset?.mode === 'override')[0].click();
  const mInp = findAll(findAll(container, (n) => n.dataset?.field === 'tm-override-model')[0], (n) => n.tagName === 'INPUT')[0];
  mInp.value = 'my-r3-edit';
  mInp.dispatch('input');
  assert.equal(ctrl.isDirty(), true);

  // Quiet refresh arrives after someone else saved r4 (or Global save triggered quiet showModels)
  const rev4Task = makeTaskDetail({
    task_model_config: { revision: 4, task_override: { mode: 'override', default: { model: 'other-tab-r4' }, stages: {} }, execution_receipt: null, diagnostics: [] },
  });
  ctrl.setData(rev4Task, { catalog: makeGlobalResponse().catalog, pipelines: { pipelines: makePipelines(), default_pipeline: 'software-factory' }, preserveDraft: true });

  // Draft base revision MUST stay pinned at 3, NOT silently bumped to 4!
  assert.equal(ctrl.getDraftBaseRevision(), 3);
  assert.equal(findAll(container, (n) => n.dataset?.role === 'tm-stale-banner').length, 1);

  // Submitting sends expected_revision=3 and surfaces 409 conflict banner
  findAll(container, (n) => n.dataset?.action === 'tm-save-override')[0].click();
  await new Promise((r) => setTimeout(r, 0));

  assert.deepEqual(sentRevisions, [3]);
  assert.equal(findAll(container, (n) => n.dataset?.role === 'tm-conflict-banner').length, 1);
  ctrl.dispose();
});

test('H3 regression: empty global default fallback ([]) still allows adding a per-stage custom fallback chain without flipping to disabled', async () => {
  const { doc } = createFakeDocument();
  const dialog = makeDialog(doc);
  let savedPayload = null;
  const freshEmpty = makeGlobalResponse({
    config: {
      version: 1,
      revision: 0,
      default: { runner: 'auto', model: 'default', effort: 'medium', fallback: [] },
      stages: {},
    },
    revision: 0,
    persisted: false,
  });

  const ctrl = createGlobalModelSettingsController({
    dialogEl: dialog,
    api: async (path, body) => {
      if (path === '/api/config/models' && !body) return freshEmpty;
      if (path === '/api/config/models' && body) {
        savedPayload = body;
        return { ok: true, config: { ...body.config, revision: 1 }, revision: 1, persisted: true, replayed: false };
      }
      throw new Error(`unexpected ${path}`);
    },
  });

  await ctrl.open();

  // Expand dev station and click '此站自訂備援' when global default fallback is []
  findAll(dialog, (n) => n.dataset?.action === 'stage-edit' && n.dataset.stageKey === 'dev')[0].click();
  findAll(dialog, (n) => n.dataset?.stageFbMode === 'dev:custom')[0].click();

  const customBtn = findAll(dialog, (n) => n.dataset?.stageFbMode === 'dev:custom')[0];
  const disabledBtn = findAll(dialog, (n) => n.dataset?.stageFbMode === 'dev:disabled')[0];
  assert.equal(customBtn.getAttribute('aria-pressed'), 'true', 'custom mode stays selected even with 0 items');
  assert.equal(disabledBtn.getAttribute('aria-pressed'), 'false', 'must NOT flip to disabled');

  const stageEditor = findAll(dialog, (n) => n.dataset?.stageEditor === 'dev')[0];
  const addBtn = findAll(stageEditor, (n) => n.dataset?.action === 'fallback-add')[0];
  assert.ok(addBtn, 'add fallback button is rendered');
  assert.equal(addBtn.disabled, false);

  // Attempting to save custom mode with 0 items blocks with clear error instead of silently writing fallback: []
  findAll(dialog, (n) => n.dataset?.action === 'ms-save')[0].click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(savedPayload, null, 'must not silently save fallback: [] when custom mode has 0 items');
  assert.equal(findAll(dialog, (n) => n.dataset?.role === 'ms-error-banner').length, 1);

  // Re-query current stageEditor DOM node after validation-error re-render, then add one fallback link and save cleanly
  const freshStageEditor = findAll(dialog, (n) => n.dataset?.stageEditor === 'dev')[0];
  assert.ok(freshStageEditor, 're-rendered stageEditor for dev exists');
  const rInp = findAll(findAll(freshStageEditor, (n) => n.dataset?.field === 'fallback-runner')[0], (n) => n.tagName === 'INPUT')[0];
  const mInp = findAll(findAll(freshStageEditor, (n) => n.dataset?.field === 'fallback-model')[0], (n) => n.tagName === 'INPUT')[0];
  rInp.value = 'codex';
  rInp.dispatch('input');
  mInp.value = 'gpt-5';
  mInp.dispatch('input');
  findAll(freshStageEditor, (n) => n.dataset?.action === 'fallback-add')[0].click();

  findAll(dialog, (n) => n.dataset?.action === 'ms-save')[0].click();
  await new Promise((r) => setTimeout(r, 0));

  assert.ok(savedPayload, 'saved cleanly after adding link');
  assert.deepEqual(savedPayload.config.default.fallback, []);
  assert.deepEqual(savedPayload.config.stages.dev.fallback, [{ runner: 'codex', model: 'gpt-5', effort: 'medium' }]);
  ctrl.dispose();
});

test('H4 regression: locked model_claim snapshots without receipt and needs_manual never claim adopted or fallback_used', () => {
  const { container } = createFakeDocument();
  const ctrl = createTaskModelTabController({ container, api: async () => ({}) });

  // Case A: locked claim with NO matching receipt + Case B: needs_manual=true with used=false
  ctrl.setData(makeTaskDetail({
    effective_model_config: {
      ...makeTaskDetail().effective_model_config,
      execution_status: 'configured',
      execution_receipt: { status: 'adopted', runner: 'codex', model: 'old', effort: 'high', config_revision: 'older_rev', stage_key: 'dev' },
    },
    routes: {
      spec: { harness: 'claude-code', model: 'sonnet', effort: 'medium', locked: true, snapshot: { label: 'Claude Sonnet', locked_at: 1700000000 } },
      dev: { harness: 'claude-code', model: 'sonnet', effort: 'medium', locked: true, snapshot: { label: 'Claude Sonnet', locked_at: 1700000000 } },
      ship: { harness: null, model: null, effort: null, locked: false, snapshot: null },
    },
    route_fallback: {
      dev: { used: false, needs_manual: true, index: 0, requested_label: 'Claude Sonnet', effective_label: 'Claude Sonnet' },
    },
  }));

  const specSnap = findAll(container, (n) => n.dataset?.role === 'legacy-snap-spec')[0].textContent;
  assert.ok(specSnap.includes('已鎖定領取（待執行回執確認）'), `unexpected spec snap: ${specSnap}`);
  assert.equal(/已領取使用|已採用|已改用備援/.test(specSnap), false, 'locked claim without receipt must not claim adoption');

  const devSnap = findAll(container, (n) => n.dataset?.role === 'legacy-snap-dev')[0].textContent;
  assert.ok(devSnap.includes('需人工處理'), `needs_manual must state 需人工處理: ${devSnap}`);
  assert.equal(/已改用備援|已切換備援|已領取使用/.test(devSnap), false, 'used=false needs_manual=true must never claim fallback adoption');

  // Historical mismatched receipt must be clearly flagged as historical and hero stays 已配置待派工
  assert.equal(findAll(container, (n) => n.dataset?.role === 'eff-exec-status')[0].textContent, '已配置待派工');
  assert.ok(container.textContent.includes('歷史回執（不符目前設定版本）'));

  // Case C: matching execution_receipt honestly displays 已切換備援
  ctrl.setData(makeTaskDetail({
    effective_model_config: {
      ...makeTaskDetail().effective_model_config,
      config_revision: 'match_rev_12345678901234',
      stage_key: 'dev',
      execution_status: 'fallback_used',
      execution_receipt: { status: 'fallback_used', runner: 'codex', model: 'gpt-5', effort: 'high', config_revision: 'match_rev_12345678901234', stage_key: 'dev' },
    },
  }));
  assert.equal(findAll(container, (n) => n.dataset?.role === 'eff-exec-status')[0].textContent, '已切換備援');
  assert.ok(container.textContent.includes('執行器回報：已切換備援'));
  ctrl.dispose();
});

test('M1 & M2 regressions: task tab leave guard, global modal reopen preserves dirty edits, and manual override mode survives background poll', async () => {
  // M1 (Task Tab) + M2 (Override mode survives quiet refresh when dirty=false)
  const { container } = createFakeDocument();
  const ctrl = createTaskModelTabController({ container, api: async () => ({}) });
  const task = makeTaskDetail();
  const pipes = { pipelines: makePipelines(), default_pipeline: 'software-factory' };
  ctrl.setData(task, { catalog: makeGlobalResponse().catalog, pipelines: pipes });

  // Switch to override without typing yet (dirty=false)
  findAll(container, (n) => n.dataset?.mode === 'override')[0].click();
  assert.equal(ctrl.isDirty(), false);
  assert.equal(findAll(container, (n) => n.dataset?.role === 'tm-override-panel').length, 1);

  // M2: Background 10s poll / SSE quiet refresh must NOT kick user back to inherit
  ctrl.setData(makeTaskDetail(), { catalog: makeGlobalResponse().catalog, pipelines: pipes, preserveDraft: true });
  assert.equal(findAll(container, (n) => n.dataset?.role === 'tm-override-panel').length, 1, 'M2: override mode preserved');

  // Make dirty -> M1 requestLeave blocks until confirmed
  const mInp = findAll(findAll(container, (n) => n.dataset?.field === 'tm-override-model')[0], (n) => n.tagName === 'INPUT')[0];
  mInp.value = 'unsaved-work';
  mInp.dispatch('input');
  let left = 0;
  assert.equal(ctrl.requestLeave(() => { left += 1; }), false);
  assert.equal(left, 0);
  assert.equal(findAll(container, (n) => n.dataset?.role === 'tm-unsaved-confirm').length, 1);

  findAll(container, (n) => n.dataset?.action === 'tm-confirm-stay')[0].click();
  assert.equal(findAll(container, (n) => n.dataset?.role === 'tm-unsaved-confirm').length, 0);
  assert.equal(left, 0);

  ctrl.requestLeave(() => { left += 1; });
  findAll(container, (n) => n.dataset?.action === 'tm-confirm-discard-leave')[0].click();
  assert.equal(left, 1);
  assert.equal(ctrl.isDirty(), false);
  ctrl.dispose();

  // M1 (Global Modal): reopening while already open & dirty (e.g. Ctrl+K) must NOT wipe unsaved edits
  const { doc } = createFakeDocument();
  const dialog = makeDialog(doc);
  let fetchCount = 0;
  const gCtrl = createGlobalModelSettingsController({
    dialogEl: dialog,
    api: async () => { fetchCount += 1; return makeGlobalResponse(); },
  });
  await gCtrl.open();
  assert.equal(fetchCount, 1);
  const gInp = findAll(findAll(dialog, (n) => n.dataset?.field === 'global-default-model')[0], (n) => n.tagName === 'INPUT')[0];
  gInp.value = 'keep-my-draft';
  gInp.dispatch('input');
  await gCtrl.open();
  assert.equal(fetchCount, 1, 'must not refetch and wipe dirty edits when already open');
  assert.equal(gCtrl.getState().draftConfig.default.model, 'keep-my-draft');
  gCtrl.dispose();
});

test('H5 regression: delayed background GET for task A arriving after switching to task B never replaces B, preserves B draft, and saves strictly to B', async () => {
  const { container } = createFakeDocument();
  const posts = [];
  const pipes = { pipelines: makePipelines(), default_pipeline: 'software-factory' };
  const catalog = makeGlobalResponse().catalog;

  const taskA = makeTaskDetail({
    id: 'task-A',
    title: '任務 A',
    task_model_config: { revision: 1, task_override: null, execution_receipt: null, diagnostics: [] },
  });
  const taskB = makeTaskDetail({
    id: 'task-B',
    title: '任務 B',
    task_model_config: { revision: 7, task_override: null, execution_receipt: null, diagnostics: [] },
  });

  const ctrl = createTaskModelTabController({
    container,
    api: async (path, body) => {
      posts.push({ path, body });
      return {
        ok: true,
        replayed: false,
        revision: 8,
        effective_model_config: {
          ...taskB.effective_model_config,
          effective_model: { runner: 'claude-code', model: body.config.stages?.dev?.model || 'b-draft-model', effort: 'medium' },
          source: 'task_override',
          sources: { primary: 'task_override', fallback: 'global.default' },
          mode: 'override',
        },
        task_model_config: { revision: 8, task_override: body.config, execution_receipt: null, diagnostics: [] },
        global_model_config: makeGlobalResponse().config,
        launch_hints: taskB.launch_hints,
      };
    },
  });

  // 1. Open task A and start a delayed background GET for task A
  ctrl.setData(taskA, { catalog, pipelines: pipes });
  const tokenA = ctrl.beginRequest('task-A');
  let resolveSlowGetA;
  const slowGetA = new Promise((r) => { resolveSlowGetA = r; });

  // 2. Switch to task B (invalidates generation) and begin editing B's draft
  ctrl.invalidateRequests();
  const tokenB = ctrl.beginRequest('task-B');
  assert.equal(ctrl.setData(taskB, { catalog, pipelines: pipes, requestToken: tokenB }), true);
  findAll(container, (n) => n.dataset?.mode === 'override')[0].click();
  const mInp = findAll(findAll(container, (n) => n.dataset?.field === 'tm-override-model')[0], (n) => n.tagName === 'INPUT')[0];
  mInp.value = 'b-draft-model';
  mInp.dispatch('input');
  assert.equal(ctrl.getTaskId(), 'task-B');
  assert.equal(ctrl.isDirty(), true);
  assert.equal(ctrl.getDraftBaseRevision(), 7);

  // 3. Delayed GET for task A finally resolves -> MUST be dropped!
  resolveSlowGetA(taskA);
  const staleTaskA = await slowGetA;
  assert.equal(
    ctrl.setData(staleTaskA, { catalog, pipelines: pipes, preserveDraft: true, requestToken: tokenA }),
    false,
    'stale generation token for task A must be rejected',
  );
  assert.equal(
    ctrl.setData(staleTaskA, { catalog, pipelines: pipes, preserveDraft: true }),
    false,
    'quiet refresh for wrong taskId must be rejected even without token',
  );

  // 4. Verify controller and DOM still hold task B and its unsaved draft intact
  assert.equal(ctrl.getTaskId(), 'task-B');
  assert.equal(ctrl.isDirty(), true);
  assert.equal(ctrl.getDraftBaseRevision(), 7);
  const currentInput = findAll(findAll(container, (n) => n.dataset?.field === 'tm-override-model')[0], (n) => n.tagName === 'INPUT')[0];
  assert.equal(currentInput.value, 'b-draft-model');

  // 5. Saving posts strictly to /api/tasks/task-B/model/config with B's revision (7), NEVER task-A!
  findAll(container, (n) => n.dataset?.action === 'tm-save-override')[0].click();
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, '/api/tasks/task-B/model/config');
  assert.equal(posts[0].body.expected_revision, 7);
  assert.equal(posts[0].body.config.stages.dev.model, 'b-draft-model');
  ctrl.dispose();
});

function buildAppModelIntegrationHarness({ apiImpl, initialRoute = { task: null, tab: null } }) {
  const appJs = readFileSync(resolve(STATIC_DIR, 'app.js'), 'utf8');
  const sliceBetween = (startMark, endMark) => {
    const a = appJs.indexOf(startMark);
    const b = appJs.indexOf(endMark, a);
    assert.ok(a >= 0 && b > a, `missing slice ${startMark} .. ${endMark}`);
    return appJs.slice(a, b);
  };

  const openBlock = sliceBetween("async function open(id,tab='detail'){", 'async function showDraft(){');
  const closeAndSyncBlock = sliceBetween('async function closeDrawer(opts){', 'let shownRoute=null;');
  const modelsClickLine = appJs.match(/\$\('models'\)\.onclick=[^\n]+;/);
  assert.ok(modelsClickLine, 'models tab onclick wiring must exist in app.js');
  const modelWiringBlock = sliceBetween('let modelCatalogSuggestions=null,modelLoadGen=0;', '// 新增草稿的模型列');

  const { doc } = createFakeDocument();
  const nodes = {};
  for (const [id, tag] of [
    ['drawer', 'dialog'],
    ['routing', 'section'],
    ['detail', 'section'],
    ['editor', 'section'],
    ['scopeEditor', 'section'],
    ['key', 'span'],
    ['title', 'h2'],
    ['draft', 'button'],
    ['details', 'button'],
    ['models', 'button'],
    ['scopeTab', 'button'],
    ['close', 'button'],
    ['issues', 'div'],
  ]) {
    const el = tag === 'dialog' ? makeDialog(doc) : doc.createElement(tag);
    el.id = id;
    el.querySelector = () => null;
    nodes[id] = el;
  }
  nodes.routing.hidden = true;
  const $ = (id) => nodes[id] || null;

  let route = { ...initialRoute };
  const routeNavs = [];
  const router = {
    get: () => route,
    navigate: (patch) => {
      route = { ...route, ...patch };
      routeNavs.push({ ...route });
    },
    openTask: (id, tab) => {
      route = { ...route, task: id, tab: tab || null };
      routeNavs.push({ ...route });
    },
    closeTask: async () => {
      route = { ...route, task: null, tab: null };
      routeNavs.push({ ...route });
    },
  };

  let refreshCount = 0;
  const notices = [];
  const run = (fn) => async (ev) => fn(ev);
  const node = (tag, text, cls) => {
    const n = doc.createElement(tag);
    if (text != null) n.textContent = String(text);
    if (cls) n.className = cls;
    return n;
  };
  const button = (name, fn) => {
    const b = node('button', name);
    b.onclick = run(fn);
    return b;
  };

  const factory = new Function(
    'document', '$', 'api', 'router', 'run', 'node', 'button', 'createTaskModelTabController',
    'createGlobalModelSettingsController', 'renderDrawerExtras', 'pipelinesData', 'notice', 'refresh',
    `
    let selected=null,opened=null,drawerNavSeq=0,draft=null,editing=false,pendingSave=null,models=null;
    let tasksEtag='',tasksText='',globalCatalog=null,view='list';
    const drawnData={fprint:''},studioUi={pipelineId:'software-factory'},officeUi={pipelineId:'software-factory'};
    const stateNames={running:'執行中',ready:'可派工',closed:'已結案'};
    const LIVE_STATE_ZH={},STALL_REASON_ZH={},PR_CI_ZH={},COMPLEXITY_TITLES={C0:'C0',C1:'C1',C2:'C2',C3:'C3'};
    const url=id=>'/api/tasks/'+encodeURIComponent(id);
    const time=sec=>String(sec||'');
    const flush=async()=>{};
    const markDrawerTab=active=>{for(const id of ['details','draft','models','scopeTab']){const el=$(id);if(el)el.setAttribute('aria-pressed',String(id===active))}};
    const taskStageKey=t=>t?.stage||'dev';
    const stageLabelZh=k=>k||'dev';
    const complexityKey=()=>'';
    const showDraft=async()=>{};
    const showScope=async()=>{};
    const reorder=async()=>{};
    const pause=async()=>{};
    const makeNudgeBtn=()=>node('button','催辦');
    ${openBlock}
    ${closeAndSyncBlock}
    ${modelWiringBlock}
    ${modelsClickLine[0]}
    return {
      open,
      closeDrawer,
      syncTaskDrawer,
      showModels,
      taskModelTab,
      getOpened: () => opened,
      getDrawerNavSeq: () => drawerNavSeq,
      clickModelsTab: () => $('models').onclick(),
    };
    `,
  );

  const app = factory(
    doc,
    $,
    apiImpl,
    router,
    run,
    node,
    button,
    createTaskModelTabController,
    createGlobalModelSettingsController,
    () => ({ groupCard: null, metricsCard: null }),
    { pipelines: makePipelines(), default_pipeline: 'software-factory' },
    (m) => notices.push(m),
    async () => { refreshCount += 1; },
  );

  return {
    ...app,
    nodes,
    doc,
    setRoute: (next) => { route = { ...route, ...next }; },
    getRoute: () => route,
    routeNavs,
    getRefreshCount: () => refreshCount,
    notices,
  };
}

test('H5 app.js integration (a): delayed initial open(A) settling after open(B) + edit never overwrites opened, closes drawer, or wipes B draft', async () => {
  let resolveGetA;
  const slowGetA = new Promise((r) => { resolveGetA = r; });
  const posts = [];

  const taskA = makeTaskDetail({
    id: 'task-A',
    title: '任務 A',
    dependencies: [],
    events: [],
    last_at: 1700000000,
    task_model_config: { revision: 1, task_override: null, execution_receipt: null, diagnostics: [] },
  });
  const taskB = makeTaskDetail({
    id: 'task-B',
    title: '任務 B',
    dependencies: [],
    events: [],
    last_at: 1700000000,
    task_model_config: { revision: 7, task_override: null, execution_receipt: null, diagnostics: [] },
  });

  const harness = buildAppModelIntegrationHarness({
    initialRoute: { task: 'task-A', tab: 'models' },
    apiImpl: async (path, body) => {
      if (path === '/api/config/models') return makeGlobalResponse();
      if (path === '/api/tasks/task-A' && !body) return slowGetA;
      if (path === '/api/tasks/task-B' && !body) return taskB;
      if (body) {
        posts.push({ path, body });
        return {
          ok: true,
          replayed: false,
          revision: 8,
          effective_model_config: {
            ...taskB.effective_model_config,
            effective_model: { runner: 'claude-code', model: body.config.stages?.dev?.model || 'b-live-draft', effort: 'medium' },
            source: 'task_override',
            sources: { primary: 'task_override', fallback: 'global.default' },
            mode: 'override',
          },
          task_model_config: { revision: 8, task_override: body.config, execution_receipt: null, diagnostics: [] },
          global_model_config: makeGlobalResponse().config,
          launch_hints: taskB.launch_hints,
        };
      }
      throw new Error(`unexpected ${path}`);
    },
  });

  // 1. Start initial open(A, 'models') via syncTaskDrawer; GET A is still in flight
  const syncA = harness.syncTaskDrawer({ task: 'task-A', tab: 'models' });
  await new Promise((r) => setTimeout(r, 0));

  // 2. Before A arrives, switch route to B and open B; user edits B draft
  harness.setRoute({ task: 'task-B', tab: 'models' });
  await harness.syncTaskDrawer({ task: 'task-B', tab: 'models' });
  assert.equal(harness.nodes.drawer.open, true);
  assert.equal(harness.getOpened(), 'task-B');
  assert.equal(harness.taskModelTab.getTaskId(), 'task-B');

  findAll(harness.nodes.routing, (n) => n.dataset?.mode === 'override')[0].click();
  const bInput = findAll(findAll(harness.nodes.routing, (n) => n.dataset?.field === 'tm-override-model')[0], (n) => n.tagName === 'INPUT')[0];
  bInput.value = 'b-live-draft';
  bInput.dispatch('input');
  assert.equal(harness.taskModelTab.isDirty(), true);

  // 3. Delayed GET A finally resolves and syncA finishes -> B drawer, opened, and B draft MUST remain intact
  resolveGetA(taskA);
  await syncA;
  assert.equal(harness.nodes.drawer.open, true, 'stale syncTaskDrawer(A) must NOT close B drawer');
  assert.equal(harness.getOpened(), 'task-B', 'stale open(A) must NOT overwrite opened');
  assert.equal(harness.taskModelTab.getTaskId(), 'task-B');
  assert.equal(harness.taskModelTab.isDirty(), true);
  const stillBInput = findAll(findAll(harness.nodes.routing, (n) => n.dataset?.field === 'tm-override-model')[0], (n) => n.tagName === 'INPUT')[0];
  assert.equal(stillBInput.value, 'b-live-draft');

  // 4. Save strictly targets task-B with B's revision
  findAll(harness.nodes.routing, (n) => n.dataset?.action === 'tm-save-override')[0].click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, '/api/tasks/task-B/model/config');
  assert.equal(posts[0].body.expected_revision, 7);
  harness.taskModelTab.dispose();
});

test('H6 app.js integration (b): save override and restore inherit clear saving cleanly across onTaskUpdated refresh and allow immediate second edit & save', async () => {
  let serverTask = makeTaskDetail({
    id: 'task-B',
    dependencies: [],
    events: [],
    last_at: 1700000000,
    task_model_config: { revision: 3, task_override: null, execution_receipt: null, diagnostics: [] },
  });
  const posts = [];

  const harness = buildAppModelIntegrationHarness({
    initialRoute: { task: 'task-B', tab: 'models' },
    apiImpl: async (path, body) => {
      if (path === '/api/config/models') return makeGlobalResponse();
      if (path === '/api/tasks/task-B' && !body) return JSON.parse(JSON.stringify(serverTask));
      if (path === '/api/tasks/task-B/model/config') {
        posts.push({ path, body });
        const nextRev = serverTask.task_model_config.revision + 1;
        serverTask = {
          ...serverTask,
          effective_model_config: {
            ...serverTask.effective_model_config,
            effective_model: { runner: 'claude-code', model: body.config.stages?.dev?.model || 'sonnet', effort: 'medium' },
            source: 'task_override',
            sources: { primary: 'task_override', fallback: 'global.default' },
            mode: 'override',
          },
          task_model_config: { revision: nextRev, task_override: body.config, execution_receipt: null, diagnostics: [] },
        };
        return { ok: true, replayed: false, revision: nextRev, ...serverTask };
      }
      if (path === '/api/tasks/task-B/model/inherit') {
        posts.push({ path, body });
        const nextRev = serverTask.task_model_config.revision + 1;
        serverTask = {
          ...serverTask,
          effective_model_config: makeTaskDetail().effective_model_config,
          task_model_config: { revision: nextRev, task_override: { mode: 'inherit' }, execution_receipt: null, diagnostics: [] },
        };
        return { ok: true, replayed: false, revision: nextRev, ...serverTask };
      }
      throw new Error(`unexpected ${path}`);
    },
  });

  await harness.open('task-B', 'models');

  // 1. First override save -> triggers app.js onTaskUpdated -> refresh -> showModels GET
  findAll(harness.nodes.routing, (n) => n.dataset?.mode === 'override')[0].click();
  const inp1 = findAll(findAll(harness.nodes.routing, (n) => n.dataset?.field === 'tm-override-model')[0], (n) => n.tagName === 'INPUT')[0];
  inp1.value = 'first-save';
  inp1.dispatch('input');
  findAll(harness.nodes.routing, (n) => n.dataset?.action === 'tm-save-override')[0].click();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(harness.taskModelTab.isSaving(), false, 'saving must be cleared after saveOverride + onTaskUpdated refresh');
  const saveBtn1 = findAll(harness.nodes.routing, (n) => n.dataset?.action === 'tm-save-override')[0];
  assert.equal(saveBtn1.disabled, false, 'save button must NOT remain disabled');
  assert.equal(saveBtn1.textContent, '儲存此任務覆蓋', 'save button text must NOT stick on 儲存中…');

  // 2. Immediately perform a SECOND edit & save -> succeeds with revision 4
  const inp2 = findAll(findAll(harness.nodes.routing, (n) => n.dataset?.field === 'tm-override-model')[0], (n) => n.tagName === 'INPUT')[0];
  inp2.value = 'second-save';
  inp2.dispatch('input');
  saveBtn1.click();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(posts.length, 2);
  assert.equal(posts[1].body.expected_revision, 4);
  assert.equal(posts[1].body.config.stages.dev.model, 'second-save');
  assert.equal(harness.taskModelTab.isSaving(), false);

  // 3. One-click restore inherit -> clears saving cleanly and allows switching back to override & saving again
  findAll(harness.nodes.routing, (n) => n.dataset?.action === 'tm-restore-inherit')[0].click();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(posts.length, 3);
  assert.equal(posts[2].path, '/api/tasks/task-B/model/inherit');
  assert.equal(harness.taskModelTab.isSaving(), false, 'saving must be cleared after resetToInherit + refresh');
  const ovBtn = findAll(harness.nodes.routing, (n) => n.dataset?.mode === 'override')[0];
  assert.equal(ovBtn.disabled, false);

  ovBtn.click();
  const inp3 = findAll(findAll(harness.nodes.routing, (n) => n.dataset?.field === 'tm-override-model')[0], (n) => n.tagName === 'INPUT')[0];
  inp3.value = 'after-restore';
  inp3.dispatch('input');
  findAll(harness.nodes.routing, (n) => n.dataset?.action === 'tm-save-override')[0].click();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(posts.length, 4);
  assert.equal(posts[3].body.expected_revision, 6);
  assert.equal(posts[3].body.config.stages.dev.model, 'after-restore');
  assert.equal(harness.taskModelTab.isSaving(), false);
  harness.taskModelTab.dispose();
});

test('H7 app.js integration (c): 409 conflict reload button issues real GET, updates revision, clears banner & dirty, while repeat tab click keeps draft', async () => {
  let serverRev = 3;
  let taskGetCount = 0;

  const makeRevTask = (rev) => makeTaskDetail({
    id: 'task-B',
    dependencies: [],
    events: [],
    last_at: 1700000000,
    task_model_config: { revision: rev, task_override: null, execution_receipt: null, diagnostics: [] },
  });

  const harness = buildAppModelIntegrationHarness({
    initialRoute: { task: 'task-B', tab: 'models' },
    apiImpl: async (path, body) => {
      if (path === '/api/config/models') return makeGlobalResponse();
      if (path === '/api/tasks/task-B' && !body) {
        taskGetCount += 1;
        return makeRevTask(serverRev);
      }
      if (path === '/api/tasks/task-B/model/config') {
        const err = new Error('revision conflict');
        err.code = 'revision_conflict';
        err.status = 409;
        throw err;
      }
      throw new Error(`unexpected ${path}`);
    },
  });

  await harness.open('task-B', 'models');
  assert.equal(taskGetCount, 1);

  // Switch to override and type dirty draft
  findAll(harness.nodes.routing, (n) => n.dataset?.mode === 'override')[0].click();
  const inp = findAll(findAll(harness.nodes.routing, (n) => n.dataset?.field === 'tm-override-model')[0], (n) => n.tagName === 'INPUT')[0];
  inp.value = 'stale-r3-draft';
  inp.dispatch('input');
  assert.equal(harness.taskModelTab.isDirty(), true);

  // Repeat click on active 模型 tab button skips reload and preserves draft
  await harness.clickModelsTab();
  assert.equal(taskGetCount, 1, 'repeat click on active 模型 tab issues 0 GETs');
  assert.equal(harness.taskModelTab.isDirty(), true);

  // Server advances to rev 5; saving triggers 409 conflict banner
  serverRev = 5;
  findAll(harness.nodes.routing, (n) => n.dataset?.action === 'tm-save-override')[0].click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(findAll(harness.nodes.routing, (n) => n.dataset?.role === 'tm-conflict-banner').length, 1);

  // Clicking 409 reload button MUST issue a real GET /api/tasks/task-B, update revision to 5, clear banner & dirty!
  findAll(harness.nodes.routing, (n) => n.dataset?.action === 'tm-reload-latest')[0].click();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(taskGetCount, 2, '409 reload button must issue GET /api/tasks/task-B');
  assert.equal(harness.taskModelTab.getDraftBaseRevision(), 5);
  assert.equal(findAll(harness.nodes.routing, (n) => n.dataset?.role === 'tm-conflict-banner').length, 0);
  assert.equal(harness.taskModelTab.isDirty(), false);
  harness.taskModelTab.dispose();
});

test('H5 early-return regression: B open -> delayed open(A) -> route back to B -> A arrives never overwrites B', async () => {
  let resolveGetA;
  const slowGetA = new Promise((res) => { resolveGetA = res; });

  const taskA = makeTaskDetail({
    id: 'task-A',
    title: '任務 A',
    dependencies: [],
    events: [],
    last_at: 1700000000,
    task_model_config: { revision: 2, task_override: null, execution_receipt: null, diagnostics: [] },
  });
  const taskB = makeTaskDetail({
    id: 'task-B',
    title: '任務 B',
    dependencies: [],
    events: [],
    last_at: 1700000000,
    task_model_config: { revision: 6, task_override: null, execution_receipt: null, diagnostics: [] },
  });

  const harness = buildAppModelIntegrationHarness({
    initialRoute: { task: 'task-B', tab: 'models' },
    apiImpl: async (path, body) => {
      if (path === '/api/config/models') return makeGlobalResponse();
      if (path === '/api/tasks/task-B' && !body) return taskB;
      if (path === '/api/tasks/task-A' && !body) return slowGetA;
      throw new Error(`unexpected ${path}`);
    },
  });

  // 1. Open B cleanly
  await harness.syncTaskDrawer({ task: 'task-B', tab: 'models' });
  assert.equal(harness.nodes.drawer.open, true);
  assert.equal(harness.getOpened(), 'task-B');
  assert.equal(harness.taskModelTab.getTaskId(), 'task-B');

  // 2. Navigate to A -> slow GET /api/tasks/task-A starts in flight (opened is still task-B)
  harness.setRoute({ task: 'task-A', tab: 'models' });
  const syncA = harness.syncTaskDrawer({ task: 'task-A', tab: 'models' });
  await new Promise((r) => setTimeout(r, 0));

  // 3. Before A returns, route switches back to B -> hits early-return branch (opened===s.task && drawer.open),
  //    which MUST bump drawerNavSeq to cancel the in-flight open(A)!
  harness.setRoute({ task: 'task-B', tab: 'models' });
  await harness.syncTaskDrawer({ task: 'task-B', tab: 'models' });

  // 4. Slow GET A finally arrives -> MUST be ignored; B stays open and untouched
  resolveGetA(taskA);
  await syncA;
  assert.equal(harness.nodes.drawer.open, true);
  assert.equal(harness.getOpened(), 'task-B', 'delayed open(A) must not overwrite B after early-return back to B');
  assert.equal(harness.taskModelTab.getTaskId(), 'task-B');
  assert.equal(harness.nodes.title.textContent, '任務 B');
  harness.taskModelTab.dispose();
});

test('H6 interleaved write regression: slow post-save refresh blocks overlapping 2nd POST and stale write finally never clears saving for newer write', async () => {
  const { doc } = createFakeDocument();
  const root = doc.createElement('div');
  const postDeferreds = [];
  let releaseRefresh1;
  const slowRefresh1 = new Promise((res) => { releaseRefresh1 = res; });
  let updatedCount = 0;

  const taskB = makeTaskDetail({
    id: 'task-B',
    task_model_config: { revision: 3, task_override: null, execution_receipt: null, diagnostics: [] },
  });
  const taskC = makeTaskDetail({
    id: 'task-C',
    task_model_config: { revision: 1, task_override: null, execution_receipt: null, diagnostics: [] },
  });

  const makeSaveResponse = (id, rev, modelName) => ({
    ok: true,
    replayed: false,
    revision: rev,
    effective_model_config: {
      ...taskB.effective_model_config,
      effective_model: { runner: 'claude-code', model: modelName, effort: 'medium' },
      source: 'task_override',
      sources: { primary: 'task_override', fallback: 'global.default' },
      mode: 'override',
    },
    task_model_config: {
      revision: rev,
      task_override: { mode: 'override', stages: { dev: { model: modelName } } },
      execution_receipt: null,
      diagnostics: [],
    },
    global_model_config: makeGlobalResponse().config,
    launch_hints: taskB.launch_hints,
  });

  const ctrl = createTaskModelTabController({
    container: root,
    api: async (path, body) => {
      let resolvePost;
      const promise = new Promise((res) => { resolvePost = res; });
      postDeferreds.push({ path, body, resolve: resolvePost });
      return promise;
    },
    onTaskUpdated: async () => {
      updatedCount += 1;
      if (updatedCount === 1) await slowRefresh1;
    },
  });

  ctrl.setData(taskB, { catalog: makeGlobalResponse().catalog, pipelines: makeGlobalResponse().pipelines });

  // Part 1: Write #1 POST finishes, but its onTaskUpdated refresh is still pending -> saving stays true & blocks 2nd POST
  findAll(root, (n) => n.dataset?.mode === 'override')[0].click();
  const inp1 = findAll(findAll(root, (n) => n.dataset?.field === 'tm-override-model')[0], (n) => n.tagName === 'INPUT')[0];
  inp1.value = 'write-one';
  inp1.dispatch('input');
  findAll(root, (n) => n.dataset?.action === 'tm-save-override')[0].click();
  assert.equal(postDeferreds.length, 1);
  assert.equal(ctrl.isSaving(), true);

  postDeferreds[0].resolve(makeSaveResponse('task-B', 4, 'write-one'));
  await new Promise((r) => setTimeout(r, 10));

  // Refresh #1 is still in flight: saving MUST remain true and clicking save again MUST NOT launch a 2nd POST
  assert.equal(ctrl.isSaving(), true, 'saving must remain true until onTaskUpdated refresh completes');
  const saveDuringRefresh = findAll(root, (n) => n.dataset?.action === 'tm-save-override')[0];
  assert.equal(saveDuringRefresh.disabled, true);
  saveDuringRefresh.click();
  assert.equal(postDeferreds.length, 1, 'overlapping 2nd POST must be blocked while 1st write refresh is in flight');

  // Complete refresh #1 -> saving cleanly unlocks
  releaseRefresh1();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.isSaving(), false);

  // Part 2: Interleaved stale write #2 (in flight) -> switch away to C & back to B -> start write #3 (in flight) ->
  //         stale write #2 resolves -> its finally MUST NOT clear saving while write #3 is still in flight!
  const inp2 = findAll(findAll(root, (n) => n.dataset?.field === 'tm-override-model')[0], (n) => n.tagName === 'INPUT')[0];
  inp2.value = 'stale-write-two';
  inp2.dispatch('input');
  findAll(root, (n) => n.dataset?.action === 'tm-save-override')[0].click();
  assert.equal(postDeferreds.length, 2);
  assert.equal(ctrl.isSaving(), true);

  // Switch away to C and back to B (bumps activeWriteSeq), then start write #3
  ctrl.setData(taskC, { catalog: makeGlobalResponse().catalog, pipelines: makeGlobalResponse().pipelines });
  ctrl.setData(makeSaveResponse('task-B', 4, 'write-one') && {
    ...taskB,
    effective_model_config: makeSaveResponse('task-B', 4, 'write-one').effective_model_config,
    task_model_config: makeSaveResponse('task-B', 4, 'write-one').task_model_config,
  }, { catalog: makeGlobalResponse().catalog, pipelines: makeGlobalResponse().pipelines });

  const inp3 = findAll(findAll(root, (n) => n.dataset?.field === 'tm-override-model')[0], (n) => n.tagName === 'INPUT')[0];
  inp3.value = 'fresh-write-three';
  inp3.dispatch('input');
  findAll(root, (n) => n.dataset?.action === 'tm-save-override')[0].click();
  assert.equal(postDeferreds.length, 3);
  assert.equal(ctrl.isSaving(), true);

  // Now stale write #2 finally settles while write #3 is still pending
  postDeferreds[1].resolve(makeSaveResponse('task-B', 5, 'stale-write-two'));
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(ctrl.isSaving(), true, 'stale write finally must NEVER clear saving for newer active write');
  assert.equal(updatedCount, 1, 'stale write callback must NOT fire onTaskUpdated');
  assert.equal(findAll(root, (n) => n.dataset?.action === 'tm-save-override')[0].disabled, true);

  // Write #3 settles -> saving clears cleanly and applies write #3
  postDeferreds[2].resolve(makeSaveResponse('task-B', 6, 'fresh-write-three'));
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(ctrl.isSaving(), false);
  assert.equal(updatedCount, 2);
  assert.equal(ctrl.getDraftBaseRevision(), 6);
  const finalInp = findAll(findAll(root, (n) => n.dataset?.field === 'tm-override-model')[0], (n) => n.tagName === 'INPUT')[0];
  assert.equal(finalInp.value, 'fresh-write-three');
  ctrl.dispose();
});

test('fallback chain inline edit: edits existing row in place, cancels cleanly, validates empty & duplicates, and auto-links runner', async () => {
  const { doc } = createFakeDocument();
  const dialogEl = doc.createElement('dialog');
  const snap = makeGlobalResponse({
    catalog: [
      { runner: 'codex', model: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
      { runner: 'codex', model: 'gpt-6.2-sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
      { runner: 'agy', model: 'gemini-4-neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { runner: 'claude-code', model: 'opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    ],
    config: {
      version: 1,
      revision: 3,
      default: {
        runner: 'claude-code',
        model: 'opus',
        effort: 'high',
        fallback: [
          { runner: 'codex', model: 'gpt-6.2-sol', effort: 'medium' },
          { runner: 'agy', model: 'gemini-4-neon', effort: 'low' },
        ],
      },
      stages: {},
    },
  });
  let savedPayload = null;
  const ctrl = createGlobalModelSettingsController({
    dialogEl,
    api: async (path, body) => {
      if (body) {
        savedPayload = body;
        return { ok: true, revision: 4, config: { ...body.config, revision: 4 } };
      }
      return snap;
    },
  });
  await ctrl.open();

  const defSec = findAll(dialogEl, (n) => n.dataset?.section === 'global-default')[0];

  // 1. Blank click on "+加入備援" shows friendly empty runner message (NOT format error)
  findAll(defSec, (n) => n.dataset?.action === 'fallback-add')[0].click();
  const errEl = findAll(defSec, (n) => (n.className || '').includes('ms-inline-error'))[0];
  assert.equal(errEl.hidden, false);
  assert.equal(errEl.textContent, '請先選擇或輸入執行器');

  // 2. Selecting a catalog model in add row auto-links runner from blank -> codex
  const addRunnerInp = findAll(findAll(defSec, (n) => n.dataset?.field === 'fallback-runner')[0], (n) => n.tagName === 'INPUT')[0];
  const addModelInp = findAll(findAll(defSec, (n) => n.dataset?.field === 'fallback-model')[0], (n) => n.tagName === 'INPUT')[0];
  addModelInp.value = 'gpt-6.3-astra';
  addModelInp.dispatch('input');
  assert.equal(addRunnerInp.value, 'codex', 'selecting unique catalog model auto-links runner');
  assert.equal(errEl.hidden, true, 'typing clears previous inline error');

  // Duplicate candidate attempt on add row is blocked with explicit duplicate message (M3)
  addRunnerInp.value = 'agy';
  addRunnerInp.dispatch('input');
  addModelInp.value = 'gemini-4-neon';
  addModelInp.dispatch('input');
  const addEffTrigger = findAll(findAll(defSec, (n) => n.dataset?.field === 'fallback-effort')[0], (n) => n.tagName === 'BUTTON')[0];
  addEffTrigger.click();
  findAll(findAll(defSec, (n) => n.dataset?.field === 'fallback-effort')[0], (n) => n.dataset?.value === 'low')[0].click();
  findAll(defSec, (n) => n.dataset?.action === 'fallback-add')[0].click();
  assert.equal(errEl.hidden, false);
  assert.equal(errEl.textContent, '備援鏈中已存在相同候選');

  // 3. Edit existing #1 fallback row (codex / gpt-6.2-sol | medium) -> gpt-6.3-astra | high
  findAll(defSec, (n) => n.dataset?.action === 'fallback-edit')[0].click();
  const editModelInp = findAll(findAll(defSec, (n) => n.dataset?.field === 'fallback-edit-model')[0], (n) => n.tagName === 'INPUT')[0];
  editModelInp.value = 'gpt-6.3-astra';
  editModelInp.dispatch('input');

  // Cancel restores original item untouched
  findAll(defSec, (n) => n.dataset?.action === 'fallback-edit-cancel')[0].click();
  assert.equal(ctrl.getState().draftConfig.default.fallback[0].model, 'gpt-6.2-sol');

  // Edit again and test empty validation on save
  findAll(defSec, (n) => n.dataset?.action === 'fallback-edit')[0].click();
  const editModelInp2 = findAll(findAll(defSec, (n) => n.dataset?.field === 'fallback-edit-model')[0], (n) => n.tagName === 'INPUT')[0];
  editModelInp2.value = '';
  editModelInp2.dispatch('input');
  findAll(defSec, (n) => n.dataset?.action === 'fallback-edit-save')[0].click();
  assert.equal(errEl.hidden, false);
  assert.equal(errEl.textContent, '請先選擇或輸入模型 ID');

  // Fill valid gpt-6.3-astra and save in place -> preserves order (#1 edited, #2 unchanged)
  editModelInp2.value = 'gpt-6.3-astra';
  editModelInp2.dispatch('input');
  findAll(defSec, (n) => n.dataset?.action === 'fallback-edit-save')[0].click();
  assert.equal(errEl.hidden, true);
  assert.deepEqual(ctrl.getState().draftConfig.default.fallback, [
    { runner: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
    { runner: 'agy', model: 'gemini-4-neon', effort: 'low' },
  ]);

  findAll(dialogEl, (n) => n.dataset?.action === 'ms-save')[0].click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(savedPayload.config.default.fallback[0].model, 'gpt-6.3-astra');
  assert.equal(savedPayload.config.default.fallback[1].model, 'gemini-4-neon');
  ctrl.dispose();
});

test('auto runner hint and auto-link on Global Default + SSE silent reload preserves scrollTop and dirty edits', async () => {
  const { doc } = createFakeDocument();
  const dialogEl = doc.createElement('dialog');
  let serverRev = 2;
  const makeSnap = (rev) => makeGlobalResponse({
    catalog: [
      { runner: 'codex', model: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
      { runner: 'agy', model: 'gemini-4-neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
    ],
    config: {
      version: 1,
      revision: rev,
      default: { runner: 'auto', model: 'gemini-4-neon', effort: 'medium', fallback: [] },
      stages: {},
    },
  });
  const ctrl = createGlobalModelSettingsController({
    dialogEl,
    api: async () => makeSnap(serverRev),
  });
  await ctrl.open();

  // Existing auto + gemini-4-neon displays clear guidance hint for agy
  const defSec = findAll(dialogEl, (n) => n.dataset?.section === 'global-default')[0];
  const hint = findAll(defSec, (n) => n.dataset?.role === 'auto-runner-hint')[0];
  assert.equal(hint.hidden, false);
  assert.ok(hint.textContent.includes('agy'), 'auto+concrete model shows suggested runner hint');

  // Scroll down inside .ms-body
  const bodyEl = findAll(dialogEl, (n) => (n.className || '').includes('ms-body'))[0];
  bodyEl.scrollTop = 260;

  // Silent SSE reload with unchanged data: zero DOM rebuild, scrollTop intact
  await ctrl.reload({ silent: true });
  const bodyAfterSame = findAll(dialogEl, (n) => (n.className || '').includes('ms-body'))[0];
  assert.equal(bodyAfterSame, bodyEl, 'unchanged silent reload must not rebuild modal DOM');
  assert.equal(bodyAfterSame.scrollTop, 260, 'scrollTop must stay 260');

  // Make dirty edit by picking gpt-6.3-astra -> auto-links runner to codex & clears auto hint
  const defModelInp = findAll(findAll(defSec, (n) => n.dataset?.field === 'global-default-model')[0], (n) => n.tagName === 'INPUT')[0];
  const defRunnerInp = findAll(findAll(defSec, (n) => n.dataset?.field === 'global-default-runner')[0], (n) => n.tagName === 'INPUT')[0];
  defModelInp.value = 'gpt-6.3-astra';
  defModelInp.dispatch('input');
  assert.equal(defRunnerInp.value, 'codex');
  assert.equal(hint.hidden, true);
  assert.equal(ctrl.isDirty(), true);

  // Silent SSE reload with NEW revision while dirty: must NOT overwrite draft or reset scrollTop
  serverRev = 3;
  await ctrl.reload({ silent: true });
  assert.equal(ctrl.getState().draftConfig.default.model, 'gpt-6.3-astra');
  assert.equal(ctrl.getState().draftConfig.default.runner, 'codex');
  assert.equal(bodyEl.scrollTop, 260);
  ctrl.dispose();
});

test('task model tab: quiet background refresh skips DOM rebuild when unchanged and preserves scrollTop', () => {
  const { doc } = createFakeDocument();
  const root = doc.createElement('div');
  root.scrollTop = 180;
  const cat = [
    { runner: 'codex', model: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  ];
  const taskObj = makeTaskDetail();
  const ctrl = createTaskModelTabController({ container: root, api: async () => ({}) });
  ctrl.setData(taskObj, { catalog: cat, pipelines: makeGlobalResponse().pipelines });
  const firstChild = root.children[0];
  root.scrollTop = 180;

  // Background poll / SSE with identical data: must skip render and keep exact DOM + scrollTop
  ctrl.setData({ ...taskObj }, { catalog: cat, pipelines: makeGlobalResponse().pipelines, preserveDraft: true });
  assert.equal(root.children[0], firstChild, 'unchanged quiet refresh must not rebuild task model DOM');
  assert.equal(root.scrollTop, 180);
  ctrl.dispose();
});

test('H2 regression: focused clean task tab defers r4/v4 without poisoning lastRenderedSig and applies on blur', async () => {
  const { doc } = createFakeDocument();
  const root = doc.createElement('div');
  const cat = [{ runner: 'codex', model: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high'] }];
  const makeVer = (rev, modelName) => ({
    ...makeTaskDetail(),
    effective_model_config: {
      ...makeTaskDetail().effective_model_config,
      effective_model: { runner: 'codex', model: modelName, effort: 'high' },
      source: 'task_override',
      sources: { primary: 'task_override', fallback: 'global.default' },
      mode: 'override',
      config_revision: `rev-${rev}`,
    },
    task_model_config: {
      revision: rev,
      task_override: { mode: 'override', default: { runner: 'codex', model: modelName, effort: 'high' }, stages: {} },
      execution_receipt: null,
      diagnostics: [],
    },
  });
  const ctrl = createTaskModelTabController({ container: root, api: async () => ({}) });
  ctrl.setData(makeVer(3, 'v3'), { catalog: cat, pipelines: makeGlobalResponse().pipelines });

  // Focus model input without changing value (dirty=false)
  const modelInp = findAll(findAll(root, (n) => n.dataset?.field === 'tm-override-model')[0], (n) => n.tagName === 'INPUT')[0];
  doc.activeElement = modelInp;

  // Receive r4/v4 while focused: must NOT wipe focused input
  ctrl.setData(makeVer(4, 'v4'), { catalog: cat, pipelines: makeGlobalResponse().pipelines, preserveDraft: true });
  assert.equal(ctrl.getDraftBaseRevision(), 3);
  assert.equal(modelInp.value, 'v3');

  // Blur input -> deferred r4/v4 applies immediately!
  doc.activeElement = null;
  root.dispatch('focusout');
  await Promise.resolve();
  assert.equal(ctrl.getDraftBaseRevision(), 4);
  const updatedInp = findAll(findAll(root, (n) => n.dataset?.field === 'tm-override-model')[0], (n) => n.tagName === 'INPUT')[0];
  assert.equal(updatedInp.value, 'v4');

  // Subsequent poll of same r4/v4 skips rebuild cleanly
  const renderedRoot = root.children[0];
  ctrl.setData(makeVer(4, 'v4'), { catalog: cat, pipelines: makeGlobalResponse().pipelines, preserveDraft: true });
  assert.equal(root.children[0], renderedRoot);
  ctrl.dispose();
});

test('H3 regression: stale silent GET (r2) arriving after save (r3) never rolls back Global modal', async () => {
  const { doc } = createFakeDocument();
  const dialogEl = doc.createElement('dialog');
  let resolveStaleGet = null;
  let getCount = 0;
  const snapR2 = makeGlobalResponse({
    config: { version: 1, revision: 2, default: { runner: 'claude-code', model: 'sonnet', effort: 'medium', fallback: [] }, stages: {} },
  });
  const ctrl = createGlobalModelSettingsController({
    dialogEl,
    api: async (path, body) => {
      if (body) {
        return { ok: true, revision: 3, config: { ...body.config, revision: 3 } };
      }
      getCount += 1;
      if (getCount === 1) return snapR2;
      return new Promise((res) => { resolveStaleGet = res; });
    },
  });
  await ctrl.open();
  assert.equal(ctrl.getState().loadedRevision, 2);

  // Start silent GET (will return stale r2 later)
  const stalePromise = ctrl.reload({ silent: true });
  assert.ok(resolveStaleGet);

  // User edits model to gpt-6.3-astra and saves -> reaches r3
  const defSec = findAll(dialogEl, (n) => n.dataset?.section === 'global-default')[0];
  const defModelInp = findAll(findAll(defSec, (n) => n.dataset?.field === 'global-default-model')[0], (n) => n.tagName === 'INPUT')[0];
  defModelInp.value = 'gpt-6.3-astra';
  defModelInp.dispatch('input');
  findAll(dialogEl, (n) => n.dataset?.action === 'ms-save')[0].click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ctrl.getState().loadedRevision, 3);
  assert.equal(ctrl.getState().draftConfig.default.model, 'gpt-6.3-astra');

  // Stale r2 GET now resolves late -> MUST be dropped by loadGen
  resolveStaleGet(snapR2);
  await stalePromise;
  assert.equal(ctrl.getState().loadedRevision, 3);
  assert.equal(ctrl.getState().draftConfig.default.model, 'gpt-6.3-astra');
  ctrl.dispose();
});

test('H6 + M1 + M2 regressions: addDraft survives blur+refresh, model switch resets unsupported effort, fallback edit shows auto hint', async () => {
  const { doc } = createFakeDocument();
  const dialogEl = doc.createElement('dialog');
  let serverRev = 1;
  const cat = [
    { runner: 'gemini-cli', model: 'gemini-2.5-pro', efforts: ['default'] },
    { runner: 'codex', model: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  ];
  const makeSnap = (rev) => makeGlobalResponse({
    catalog: cat,
    config: {
      version: 1,
      revision: rev,
      default: {
        runner: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'high',
        fallback: [{ runner: 'auto', model: 'gemini-2.5-pro', effort: 'default' }],
      },
      stages: {},
    },
  });
  const ctrl = createGlobalModelSettingsController({
    dialogEl,
    api: async () => makeSnap(serverRev),
  });
  await ctrl.open();

  const defSec = findAll(dialogEl, (n) => n.dataset?.section === 'global-default')[0];

  // M1: typing gemini-2.5-pro in add row auto-links gemini-cli AND resets effort from medium -> default
  const addModelInp = findAll(findAll(defSec, (n) => n.dataset?.field === 'fallback-model')[0], (n) => n.tagName === 'INPUT')[0];
  const addRunnerInp = findAll(findAll(defSec, (n) => n.dataset?.field === 'fallback-runner')[0], (n) => n.tagName === 'INPUT')[0];
  const addEffVal = findAll(findAll(defSec, (n) => n.dataset?.field === 'fallback-effort')[0], (n) => (n.className || '').includes('ms-select-val'))[0];
  addModelInp.value = 'gemini-2.5-pro';
  addModelInp.dispatch('input');
  assert.equal(addRunnerInp.value, 'gemini-cli');
  assert.ok(addEffVal.textContent.includes('default'), 'M1: effort resets to valid model effort default');

  // H6: blur input and trigger silent reload with NEW revision -> addDraft MUST survive!
  doc.activeElement = null;
  serverRev = 2;
  await ctrl.reload({ silent: true });
  const addModelAfter = findAll(findAll(dialogEl, (n) => n.dataset?.field === 'fallback-model')[0], (n) => n.tagName === 'INPUT')[0];
  assert.equal(addModelAfter.value, 'gemini-2.5-pro', 'H6: unadded addDraft survives blur + silent reload');

  // M2: editing existing auto / gemini-2.5-pro fallback row shows auto-runner-hint for gemini-cli
  findAll(defSec, (n) => n.dataset?.action === 'fallback-edit')[0].click();
  const editItem = findAll(defSec, (n) => n.dataset?.editing === '1')[0];
  const editHint = findAll(editItem, (n) => n.dataset?.role === 'auto-runner-hint')[0];
  assert.equal(editHint.hidden, false);
  assert.ok(editHint.textContent.includes('gemini-cli'), 'M2: fallback inline edit displays auto-runner-hint');
  ctrl.dispose();
});

test('M1 regression: Task advanced other-stage override resets unsupported effort when switching model (review codex/gpt-5/high -> gemini-cli/gemini-2.5-pro/default)', async () => {
  const { container } = createFakeDocument();
  const posts = [];
  const cat = [
    { runner: 'codex', model: 'gpt-5', efforts: ['low', 'medium', 'high'] },
    { runner: 'gemini-cli', model: 'gemini-2.5-pro', efforts: ['default'] },
  ];
  const pipes = { pipelines: makePipelines(), default_pipeline: 'software-factory' };
  const taskObj = makeTaskDetail({
    id: 'task-m1-adv',
    stage: 'dev',
    effective_model_config: {
      ...makeTaskDetail().effective_model_config,
      stage_key: 'dev',
      source: 'task_override',
      mode: 'override',
    },
    task_model_config: {
      revision: 2,
      task_override: {
        mode: 'override',
        default: { runner: 'codex', model: 'gpt-5', effort: 'high' },
        stages: {
          review: { runner: 'codex', model: 'gpt-5', effort: 'high' },
        },
      },
      execution_receipt: null,
      diagnostics: [],
    },
  });

  const ctrl = createTaskModelTabController({
    container,
    api: async (path, body) => {
      posts.push({ path, body });
      return {
        ok: true,
        revision: 3,
        effective_model_config: taskObj.effective_model_config,
        task_model_config: { revision: 3, task_override: body.config, execution_receipt: null, diagnostics: [] },
        global_model_config: makeGlobalResponse().config,
        launch_hints: taskObj.launch_hints,
      };
    },
  });
  ctrl.setData(taskObj, { catalog: cat, pipelines: pipes });

  const reviewRow = findAll(container, (n) => n.dataset?.tmStageOverride === 'review')[0];
  assert.ok(reviewRow, 'review other-stage override row must render');
  const revRunnerInp = findAll(findAll(reviewRow, (n) => n.dataset?.field === 'tm-stage-review-runner')[0], (n) => n.tagName === 'INPUT')[0];
  const revModelInp = findAll(findAll(reviewRow, (n) => n.dataset?.field === 'tm-stage-review-model')[0], (n) => n.tagName === 'INPUT')[0];
  const revEffVal = findAll(findAll(reviewRow, (n) => n.dataset?.field === 'tm-stage-review-effort')[0], (n) => (n.className || '').includes('ms-select-val'))[0];
  assert.ok(revEffVal.textContent.includes('high'), 'initial load preserves saved high effort');

  // Switch review stage from codex/gpt-5/high -> gemini-cli/gemini-2.5-pro
  revRunnerInp.value = 'gemini-cli';
  revRunnerInp.dispatch('input');
  revModelInp.value = 'gemini-2.5-pro';
  revModelInp.dispatch('input');
  assert.ok(revEffVal.textContent.includes('default'), 'switching to gemini-2.5-pro resets unsupported high effort to default');

  findAll(container, (n) => n.dataset?.action === 'tm-save-override')[0].click();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body.config.stages.review, {
    runner: 'gemini-cli',
    model: 'gemini-2.5-pro',
    effort: 'default',
  });
  ctrl.dispose();
});

test('fresh install catalog_missing skips /api/catalog and hides #catalogBanner; H1/M1 safe fallback & stale drop', async () => {
  const appJs = readFileSync(resolve(STATIC_DIR, 'app.js'), 'utf8');
  const start = appJs.indexOf('let models=null,globalCatalog=null,legacyCatalogStatus=null,catalogLoadSeq=0,catalogAppliedSeq=0,latestCatalogPromise=null,catalogs={};');
  const end = appJs.indexOf('function chips(t){', start);
  assert.ok(start > 0 && end > start, 'catalog loader & reason block must exist in app.js');

  const calls = [];
  const dom = { catalogBanner: { hidden: true }, catalogBannerText: { textContent: '' }, catalogReload: { onclick: null } };
  let cfgResp = makeGlobalResponse({ legacy_catalog_status: 'catalog_missing', legacy_catalog_message: null });
  const catResp = { status: 'ok', harnesses: [{ id: 'claude-code', short: 'Claude', models: [] }], defaults: {} };
  let catThrows = null, cfgHandler = null;
  const api = async (path) => {
    calls.push(path);
    if (path === '/api/config/models') return cfgHandler ? cfgHandler() : cfgResp;
    if (path.startsWith('/api/catalog')) { if (catThrows) throw catThrows; return catResp; }
    throw new Error(`unexpected api call: ${path}`);
  };
  const fmtTime = (sec) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(sec * 1000));
  let h;
  h = new Function('api', '$', 'run', 'time', 'refresh', 'showModels',
    `let modelCatalogSuggestions=null,modelSuggestionsSeq=0,latestSuggestionsPromise=null;\n${appJs.slice(start, end)}\nreturn { loadGlobalCatalog, reason, why, entry, getState: () => ({ globalCatalog, modelCatalogSuggestions }), reloadBtn: $('catalogReload') };`,
  )(api, (id) => dom[id], (fn) => fn, fmtTime, async () => h.loadGlobalCatalog(), async () => {});

  await h.loadGlobalCatalog();
  assert.deepEqual(calls, ['/api/config/models']);
  assert.equal(dom.catalogBanner.hidden, true);
  assert.equal(h.getState().globalCatalog.status, 'fallback');
  assert.ok(h.getState().globalCatalog.harnesses.length > 0 && h.getState().modelCatalogSuggestions.length > 0);

  // H1 regression: catalog_missing fallback with claim_error=unavailable & missing/invalid unavailable_until never throws RangeError
  const fbCat = h.getState().globalCatalog;
  assert.equal(h.reason(fbCat, 'unavailable', 'agy', 'gemini-pro', 'medium'), '暫停使用');
  assert.equal(h.why('unavailable', fbCat.harnesses[0], { unavailable_until: 'not-a-date' }), '（暫停使用）');
  assert.equal(h.reason(fbCat, 'harness_not_allowed', 'agy', 'gemini-pro', 'medium'), 'agy 不開放給此專案');

  for (const [code, msg] of [['catalog_invalid', '模型目錄格式錯誤'], ['catalog_permission', '模型目錄權限不符']]) {
    calls.length = 0;
    cfgResp = makeGlobalResponse({ legacy_catalog_status: code, legacy_catalog_message: msg });
    await h.loadGlobalCatalog();
    assert.deepEqual(calls, ['/api/config/models']);
    assert.equal(dom.catalogBanner.hidden, false);
    assert.ok(dom.catalogBannerText.textContent.includes(code) && dom.catalogBannerText.textContent.includes(msg));
  }

  // M1 regression: stale in-flight error arriving after newer ok reload never re-opens banner or overwrites globalCatalog
  calls.length = 0;
  let resolveStale;
  cfgHandler = () => { cfgHandler = null; return new Promise((r) => { resolveStale = r; }); };
  const staleRun = h.loadGlobalCatalog();
  cfgResp = makeGlobalResponse({ legacy_catalog_status: 'ok', legacy_catalog_message: null });
  await h.reloadBtn.onclick();
  assert.equal(dom.catalogBanner.hidden, true);
  assert.equal(h.getState().globalCatalog.status, 'ok');
  resolveStale(makeGlobalResponse({ legacy_catalog_status: 'catalog_invalid', legacy_catalog_message: '模型目錄格式錯誤' }));
  await staleRun;
  assert.equal(dom.catalogBanner.hidden, true);
  assert.equal(h.getState().globalCatalog.status, 'ok');

  calls.length = 0;
  catThrows = Object.assign(new Error('目錄讀取中斷'), { code: 'catalog_invalid' });
  await h.loadGlobalCatalog();
  assert.deepEqual(calls, ['/api/config/models', '/api/catalog']);
  assert.equal(dom.catalogBanner.hidden, false);
  assert.match(dom.catalogBannerText.textContent, /catalog_invalid/);
});

test('H3 & M1 interleaving: draft initial load vs project input never hits /api/catalog (0 calls) and stale suggestion load never overwrites newer', async () => {
  const appJs = readFileSync(resolve(STATIC_DIR, 'app.js'), 'utf8');
  const catStart = appJs.indexOf('let models=null,globalCatalog=null,legacyCatalogStatus=null,catalogLoadSeq=0,catalogAppliedSeq=0,latestCatalogPromise=null,catalogs={};');
  const catEnd = appJs.indexOf('function chips(t){', catStart);
  const sugStart = appJs.indexOf('let modelCatalogSuggestions=null,modelLoadGen=0;');
  const sugEnd = appJs.indexOf('const modelSettingsModal=', sugStart);
  const draftStart = appJs.indexOf('const newRoutes=(()=>{');
  const draftEnd = appJs.indexOf('// ---- Stage C：', draftStart);
  assert.ok(catStart > 0 && catEnd > catStart && sugStart > 0 && sugEnd > sugStart && draftStart > 0 && draftEnd > draftStart);

  const catalogCalls = [];
  const resolvers = [];
  const dom = {
    catalogBanner: { hidden: true }, catalogBannerText: { textContent: '' }, catalogReload: { onclick: null },
    newrows: { hidden: false, replaceChildren() {}, append() {} },
    newcatalog: { hidden: true, textContent: '' },
    newform: { project: { addEventListener() {} } },
  };
  const api = async (path) => {
    if (path.startsWith('/api/catalog')) { catalogCalls.push(path); throw Object.assign(new Error('503'), { code: 'catalog_missing' }); }
    if (path === '/api/config/models') return new Promise((resolve) => { resolvers.push(resolve); });
    throw new Error(`unexpected: ${path}`);
  };
  const h = new Function('api', '$', 'run', 'time', 'refresh', 'showModels', 'SEGS', 'segNames', 'node', 'select', 'harnessOptions', 'modelOptions', 'effortOptions',
    `${appJs.slice(catStart, catEnd)}\n${appJs.slice(sugStart, sugEnd)}\n${appJs.slice(draftStart, draftEnd)}\nreturn { loadGlobalCatalog, loadModelCatalogSuggestions, newRoutes, getSuggestions: () => modelCatalogSuggestions };`,
  )(api, (id) => dom[id], (fn) => fn, () => '', async () => {}, async () => {}, ['spec', 'dev', 'ship'], { spec: '規格', dev: '開發', ship: '交付' }, () => ({ append() {} }), () => ({}), () => [], () => [], () => []);

  // H3: initial draft load('') overlaps with a concurrent loadGlobalCatalog() + 300ms project input load('demo'), both catalog_missing
  const g1 = h.loadGlobalCatalog();
  const d1 = h.newRoutes.load('');
  const g2 = h.loadGlobalCatalog();
  const d2 = h.newRoutes.load('demo');
  assert.equal(resolvers.length, 2, 'draft loads share latestCatalogPromise without extra /api/config/models churn');
  const missingResp = makeGlobalResponse({ legacy_catalog_status: 'catalog_missing', legacy_catalog_message: null });
  // Early-resolve superseded request #1 BEFORE request #2 finishes
  resolvers[0](missingResp);
  await Promise.resolve();
  assert.equal(catalogCalls.length, 0, 'superseded request #1 must not fall through to /api/catalog');
  resolvers[1](missingResp);
  await Promise.all([g1, g2, d1, d2]);
  assert.equal(catalogCalls.length, 0, 'zero /api/catalog requests across interleaved draft loads');
  assert.equal(dom.catalogBanner.hidden, true);
  assert.equal(dom.newcatalog.hidden, false);
  assert.match(dom.newcatalog.textContent, /沿用全域模型設定/);

  // M1: two overlapping force-loads of model suggestions; stale response #1 resolves AFTER newer response #2
  resolvers.length = 0;
  const s1 = h.loadModelCatalogSuggestions(true);
  const s2 = h.loadModelCatalogSuggestions(true);
  assert.equal(resolvers.length, 2);
  const newer = [{ runner: 'codex', model: 'gpt-6.3-astra', efforts: ['high'] }];
  const stale = [{ runner: 'old-runner', model: 'old-model', efforts: ['low'] }];
  resolvers[1](makeGlobalResponse({ catalog: newer }));
  assert.deepEqual(await s2, newer);
  resolvers[0](makeGlobalResponse({ catalog: stale }));
  assert.deepEqual(await s1, newer);
  assert.deepEqual(h.getSuggestions(), newer);
});

function createAppCatalogHarness(api) {
  const appJs = readFileSync(resolve(STATIC_DIR, 'app.js'), 'utf8');
  const catStart = appJs.indexOf('let models=null,globalCatalog=null,legacyCatalogStatus=null,catalogLoadSeq=0,catalogAppliedSeq=0,latestCatalogPromise=null,catalogs={};');
  const catEnd = appJs.indexOf('function chips(t){', catStart);
  const sugStart = appJs.indexOf('let modelCatalogSuggestions=null,modelLoadGen=0;');
  const sugEnd = appJs.indexOf('const modelSettingsModal=', sugStart);
  const draftStart = appJs.indexOf('const newRoutes=(()=>{');
  const draftEnd = appJs.indexOf('// ---- Stage C：', draftStart);
  assert.ok(catStart > 0 && catEnd > catStart && sugStart > 0 && sugEnd > sugStart && draftStart > 0 && draftEnd > draftStart);
  const dom = {
    catalogBanner: { hidden: true }, catalogBannerText: { textContent: '' }, catalogReload: { onclick: null },
    newrows: { hidden: false, replaceChildren() {}, append() {} },
    newcatalog: { hidden: true, textContent: '' },
    newform: { project: { addEventListener() {} } },
  };
  const h = new Function('api', '$', 'run', 'time', 'refresh', 'showModels', 'SEGS', 'segNames', 'node', 'select', 'harnessOptions', 'modelOptions', 'effortOptions',
    `${appJs.slice(catStart, catEnd)}\n${appJs.slice(sugStart, sugEnd)}\n${appJs.slice(draftStart, draftEnd)}\nreturn { loadGlobalCatalog, catalogFor, loadModelCatalogSuggestions, newRoutes, getState: () => ({ legacyCatalogStatus, globalCatalog, modelCatalogSuggestions }) };`,
  )(api, (id) => dom[id], (fn) => fn, () => '', async () => {}, async () => {}, ['spec', 'dev', 'ship'], { spec: '規格', dev: '開發', ship: '交付' }, () => ({ append() {} }), () => ({}), () => [], () => [], () => []);
  return { h, dom };
}

test('H3 both completion orders: initial catalog_missing vs newer /api/config/models failure never probes /api/catalog and preserves catalog_missing', async () => {
  const missingResp = makeGlobalResponse({ legacy_catalog_status: 'catalog_missing', legacy_catalog_message: null });

  // Order 1: initial catalog_missing resolves FIRST, newer config request rejects SECOND
  {
    const catalogCalls = [];
    const pending = [];
    const { h, dom } = createAppCatalogHarness(async (path) => {
      if (path.startsWith('/api/catalog')) { catalogCalls.push(path); throw Object.assign(new Error('503'), { code: 'catalog_missing' }); }
      if (path === '/api/config/models') return new Promise((resolve, reject) => pending.push({ resolve, reject }));
      throw new Error(`unexpected: ${path}`);
    });
    const g1 = h.loadGlobalCatalog();
    const g2 = h.loadGlobalCatalog();
    const d1 = h.newRoutes.load('demo');
    assert.equal(pending.length, 2);
    pending[0].resolve(missingResp);
    await Promise.resolve();
    pending[1].reject(new Error('500 transient failure'));
    await Promise.all([g1, g2, d1]);
    await h.newRoutes.load('demo');
    assert.equal(catalogCalls.length, 0, 'Order 1 must issue 0 /api/catalog calls (including ?project=demo)');
    assert.equal(dom.catalogBanner.hidden, true);
    assert.equal(h.getState().legacyCatalogStatus, 'catalog_missing');
    assert.equal(h.getState().globalCatalog?.status, 'fallback');
    assert.equal(dom.newcatalog.hidden, false);
    assert.match(dom.newcatalog.textContent, /沿用全域模型設定/);
  }

  // Order 2: newer config request rejects FIRST, initial catalog_missing resolves SECOND
  {
    const catalogCalls = [];
    const pending = [];
    const { h, dom } = createAppCatalogHarness(async (path) => {
      if (path.startsWith('/api/catalog')) { catalogCalls.push(path); throw Object.assign(new Error('503'), { code: 'catalog_missing' }); }
      if (path === '/api/config/models') return new Promise((resolve, reject) => pending.push({ resolve, reject }));
      throw new Error(`unexpected: ${path}`);
    });
    const g1 = h.loadGlobalCatalog();
    const g2 = h.loadGlobalCatalog();
    const d1 = h.newRoutes.load('demo');
    assert.equal(pending.length, 2);
    pending[1].reject(new Error('500 transient failure'));
    await Promise.all([g2, d1]);
    assert.equal(catalogCalls.length, 0, 'Order 2 must not probe /api/catalog when newer config load fails first');
    pending[0].resolve(missingResp);
    await g1;
    await h.newRoutes.load('demo');
    assert.equal(catalogCalls.length, 0, 'Order 2 must issue 0 /api/catalog calls overall');
    assert.equal(dom.catalogBanner.hidden, true);
    assert.equal(h.getState().legacyCatalogStatus, 'catalog_missing');
    assert.equal(h.getState().globalCatalog?.status, 'fallback');
    assert.equal(dom.newcatalog.hidden, false);
    assert.match(dom.newcatalog.textContent, /沿用全域模型設定/);
  }
});

test('H3 unknown-state failure: initial /api/config/models failure never probes /api/catalog in global or draft loaders', async () => {
  const catalogCalls = [];
  const { h, dom } = createAppCatalogHarness(async (path) => {
    if (path.startsWith('/api/catalog')) { catalogCalls.push(path); throw Object.assign(new Error('503'), { code: 'catalog_missing' }); }
    if (path === '/api/config/models') throw new Error('network down');
    throw new Error(`unexpected: ${path}`);
  });
  await h.loadGlobalCatalog();
  await h.newRoutes.load('demo');
  assert.equal(await h.catalogFor('demo'), null);
  assert.equal(catalogCalls.length, 0, 'unknown state + config failure must never call /api/catalog');
  assert.equal(dom.catalogBanner.hidden, true);
  assert.equal(h.getState().legacyCatalogStatus, null);
  assert.equal(h.getState().globalCatalog, null);
});

test('M1 cross-loader ordering: earlier loadGlobalCatalog never invalidates or overwrites newer loadModelCatalogSuggestions in either completion order', async () => {
  const stale = [{ runner: 'old-runner', model: 'old-model', efforts: ['low'] }];
  const newer = [{ runner: 'codex', model: 'gpt-6.3-astra', efforts: ['high'] }];

  // Order A (早回): earlier loadGlobalCatalog resolves BEFORE newer loadModelCatalogSuggestions
  {
    const resolvers = [];
    const { h } = createAppCatalogHarness(async (path) => {
      if (path === '/api/config/models') return new Promise((resolve) => resolvers.push(resolve));
      throw new Error(`unexpected: ${path}`);
    });
    const g = h.loadGlobalCatalog();
    const s = h.loadModelCatalogSuggestions(true);
    assert.equal(resolvers.length, 2);
    resolvers[0](makeGlobalResponse({ legacy_catalog_status: 'catalog_missing', catalog: stale }));
    await g;
    resolvers[1](makeGlobalResponse({ legacy_catalog_status: 'catalog_missing', catalog: newer }));
    assert.deepEqual(await s, newer, 'earlier global load must not invalidate newer suggestions load');
    assert.deepEqual(h.getState().modelCatalogSuggestions, newer);
  }

  // Order B (晚回): newer loadModelCatalogSuggestions resolves BEFORE earlier loadGlobalCatalog
  {
    const resolvers = [];
    const { h } = createAppCatalogHarness(async (path) => {
      if (path === '/api/config/models') return new Promise((resolve) => resolvers.push(resolve));
      throw new Error(`unexpected: ${path}`);
    });
    const g = h.loadGlobalCatalog();
    const s = h.loadModelCatalogSuggestions(true);
    assert.equal(resolvers.length, 2);
    resolvers[1](makeGlobalResponse({ legacy_catalog_status: 'catalog_missing', catalog: newer }));
    assert.deepEqual(await s, newer);
    resolvers[0](makeGlobalResponse({ legacy_catalog_status: 'catalog_missing', catalog: stale }));
    await g;
    assert.deepEqual(h.getState().modelCatalogSuggestions, newer, 'late global load must not overwrite newer suggestions cache');
  }

  // Reverse start order: earlier loadModelCatalogSuggestions vs newer loadGlobalCatalog (no self-await deadlock)
  {
    const resolvers = [];
    const { h } = createAppCatalogHarness(async (path) => {
      if (path === '/api/config/models') return new Promise((resolve) => resolvers.push(resolve));
      throw new Error(`unexpected: ${path}`);
    });
    const s = h.loadModelCatalogSuggestions(true);
    const g = h.loadGlobalCatalog();
    assert.equal(resolvers.length, 2);
    resolvers[0](makeGlobalResponse({ legacy_catalog_status: 'catalog_missing', catalog: stale }));
    resolvers[1](makeGlobalResponse({ legacy_catalog_status: 'catalog_missing', catalog: newer }));
    const [sRes] = await Promise.all([s, g]);
    assert.deepEqual(sRes, newer);
    assert.deepEqual(h.getState().modelCatalogSuggestions, newer);
  }
});
