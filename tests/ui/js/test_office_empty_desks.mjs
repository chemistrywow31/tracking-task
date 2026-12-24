// Tests for reversible Office empty-desk preferences (display.hidden_empty_projects):
//   - normalization, deduplication, and prefs defaults
//   - strict eligibility: only 0 open tasks (paused/waiting/blocked/decision/draft all count as open) and no
//     credible active worker / bot; insufficient data or any conflicting source stays visible
//   - auto-reappear + pruning of persisted hidden_empty_projects on new open work or fresh worker
//   - floorplan desk filtering in office-sim.js & Boss Health Matrix filtering in office-chrome-defs.js
//   - coexistence with active_projects_only, unaffected Quick Dispatch project catalog, and plain-language UI copy
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  MAX_HIDDEN_EMPTY_PROJECTS,
  normalizeHiddenEmptyProjects,
  normalizeInitialPrefs,
  canHideEmptyProject,
  reconcileHiddenProjects,
  resolveHiddenProjectEntries,
  buildProjectCatalog,
  buildDeckProjectHealthList,
  resolveProjectFocusFloor,
  findProjectFocusRoom,
} from '../../../src/tt/ui/static/office/office-chrome-defs.js';
import { createOfficeSim } from '../../../src/tt/ui/static/office/office-sim.js';
import { readOfficeViewFamily } from './office_view_family.mjs';

test('normalizeHiddenEmptyProjects & normalizeInitialPrefs sanitize, lowercase, dedup, and cap', () => {
  assert.deepEqual(normalizeHiddenEmptyProjects(null), []);
  assert.deepEqual(normalizeHiddenEmptyProjects('alpha'), []);
  assert.deepEqual(
    normalizeHiddenEmptyProjects([' Alpha ', 'BETA', 'alpha', '../evil', 'a/b', '', 42, 'gamma_1', 'beta']),
    ['alpha', 'beta', 'gamma_1'],
  );

  const oversized = Array.from({ length: MAX_HIDDEN_EMPTY_PROJECTS + 25 }, (_, i) => `proj_${i}`);
  assert.equal(normalizeHiddenEmptyProjects(oversized).length, MAX_HIDDEN_EMPTY_PROJECTS);

  const prefs = normalizeInitialPrefs({
    display: { active_projects_only: true, hidden_empty_projects: ['Alpha', 'ALPHA', 'beta'] },
  });
  assert.equal(prefs.display.active_projects_only, true);
  assert.equal(prefs.display.show_path_preview, true);
  assert.deepEqual(prefs.display.hidden_empty_projects, ['alpha', 'beta']);

  const emptyPrefs = normalizeInitialPrefs({});
  assert.deepEqual(emptyPrefs.display.hidden_empty_projects, []);
});

test('canHideEmptyProject enforces strict 0-open and no-credible-worker rules across all non-closed states', () => {
  const closedOnly = [{ id: 't-done', project: 'alpha', state: 'closed' }];
  const freshIdleSense = { stale_sensor: false, active_workers: [], active_bots: [] };

  // Eligible when only closed tasks and no active workers
  assert.deepEqual(
    canHideEmptyProject('Alpha', { tasks: closedOnly, options: { senseData: freshIdleSense } }),
    { eligible: true, reason: 'empty', id: 'alpha' },
  );

  // Every non-closed state blocks hiding (including paused, waiting, blocked, decision, draft)
  const nonClosedCases = [
    { id: 't1', project: 'alpha', state: 'draft' },
    { id: 't2', project: 'alpha', state: 'waiting' },
    { id: 't3', project: 'alpha', state: 'blocked' },
    { id: 't4', project: 'alpha', state: 'decision' },
    { id: 't5', project: 'alpha', state: 'ready' },
    { id: 't6', project: 'alpha', state: 'running' },
    { id: 't7', project: 'alpha', state: 'review' },
    { id: 't8', project: 'alpha', state: 'running', paused: true },
    { id: 't9', project: 'ALPHA', state: 'waiting', paused: true },
  ];
  for (const task of nonClosedCases) {
    const res = canHideEmptyProject('alpha', { tasks: [task], options: { senseData: freshIdleSense } });
    assert.equal(res.eligible, false, `must not hide with state=${task.state} paused=${Boolean(task.paused)}`);
    assert.equal(res.reason, 'open_tasks');
  }

  // Insufficient data (tasks not array) stays visible
  assert.equal(canHideEmptyProject('alpha', { tasks: null, options: {} }).eligible, false);
  assert.equal(canHideEmptyProject('alpha', { tasks: undefined, options: {} }).reason, 'insufficient_data');

  // Dashboard reporting open > 0 blocks hiding even when tasks list has no open row yet
  const dashOpen = { dashboard: { projects: [{ id: 'alpha', counts: { open: 1 } }] }, senseData: freshIdleSense };
  assert.equal(canHideEmptyProject('alpha', { tasks: closedOnly, options: dashOpen }).eligible, false);
  assert.equal(canHideEmptyProject('alpha', { tasks: closedOnly, options: dashOpen }).reason, 'dashboard_open');

  // Credible fresh active worker or bot blocks hiding
  const freshWorker = { senseData: { stale_sensor: false, active_workers: [{ project: 'ALPHA', worktree: 'dev-1' }] } };
  assert.equal(canHideEmptyProject('alpha', { tasks: closedOnly, options: freshWorker }).eligible, false);
  assert.equal(canHideEmptyProject('alpha', { tasks: closedOnly, options: freshWorker }).reason, 'active_worker');

  const freshBot = { senseData: { stale_sensor: false, active_workers: [], active_bots: [{ name: 'b1', project: 'alpha' }] } };
  assert.equal(canHideEmptyProject('alpha', { tasks: closedOnly, options: freshBot }).eligible, false);
  assert.equal(canHideEmptyProject('alpha', { tasks: closedOnly, options: freshBot }).reason, 'active_worker');

  // Stale sensor worker list is not credible and does not block hiding an empty desk
  const staleWorker = { senseData: { stale_sensor: true, active_workers: [{ project: 'alpha', worktree: 'dev-1' }] } };
  assert.equal(canHideEmptyProject('alpha', { tasks: closedOnly, options: staleWorker }).eligible, true);

  // Room inspect metrics showing activity also block hiding
  assert.equal(
    canHideEmptyProject('alpha', { tasks: closedOnly, options: {}, roomInfo: { queuedCount: 1 } }).eligible,
    false,
  );
});

test('reconcileHiddenProjects auto-reappears and prunes revived projects while keeping insufficient data safe', () => {
  // Insufficient data: hides nothing on screen and does not prune persisted list
  const insuf = reconcileHiddenProjects(['alpha', 'beta'], { tasks: null, options: {} });
  assert.deepEqual(insuf.effectiveHidden, []);
  assert.deepEqual(insuf.persistedHidden, ['alpha', 'beta']);
  assert.equal(insuf.changed, false);

  // New open task revives alpha and prunes it from persisted hidden list, keeping beta hidden
  const revivedTask = reconcileHiddenProjects(['alpha', 'beta'], {
    tasks: [{ id: 'a-new', project: 'ALPHA', state: 'draft' }],
    options: { senseData: { stale_sensor: false, active_workers: [] } },
  });
  assert.deepEqual(revivedTask.effectiveHidden, ['beta']);
  assert.deepEqual(revivedTask.revived, ['alpha']);
  assert.equal(revivedTask.changed, true);

  // Credible active worker revives beta
  const revivedWorker = reconcileHiddenProjects(['beta'], {
    tasks: [],
    options: { senseData: { stale_sensor: false, active_workers: [{ project: 'beta', worktree: 'dev-1' }] } },
  });
  assert.deepEqual(revivedWorker.effectiveHidden, []);
  assert.deepEqual(revivedWorker.revived, ['beta']);
  assert.equal(revivedWorker.changed, true);

  // Closed-only task keeps beta hidden
  const stillEmpty = reconcileHiddenProjects(['beta'], {
    tasks: [{ id: 'b-done', project: 'beta', state: 'closed' }],
    options: { senseData: { stale_sensor: false, active_workers: [] } },
  });
  assert.deepEqual(stillEmpty.effectiveHidden, ['beta']);
  assert.deepEqual(stillEmpty.revived, []);
  assert.equal(stillEmpty.changed, false);
});

test('office-sim floorplan and Boss Health Matrix hide empty desks, auto-reappear, and leave Quick Dispatch catalog untouched', () => {
  const projects = [
    { id: 'Alpha', label: 'Alpha Core' },
    { id: 'beta', label: 'Beta Lab' },
    { id: 'gamma', label: 'Gamma Ops' },
  ];
  const baseTasks = [
    { id: 'a-1', project: 'Alpha', state: 'running', stage: 'dev', title: '開發核心' },
    { id: 'b-old', project: 'beta', state: 'closed', stage: 'done', title: '舊需求' },
    { id: 'g-old', project: 'gamma', state: 'closed', stage: 'done', title: '完成需求' },
  ];
  const dashProjects = [
    { id: 'Alpha', label: 'Alpha Core', configured: true, counts: { open: 1, running: 1, closed_total: 0 } },
    { id: 'beta', label: 'Beta Lab', configured: true, counts: { open: 0, running: 0, closed_total: 1 } },
    { id: 'gamma', label: 'Gamma Ops', configured: true, counts: { open: 0, running: 0, closed_total: 1 } },
  ];
  const freshQuietSense = { stale_sensor: false, active_workers: [], active_bots: [] };
  const sim = createOfficeSim({ projects });

  // 1. Hide beta only -> Alpha & gamma stay on floor, beta hidden; activeProjectsOnly=false stays independent
  sim.syncWorldData({
    tasks: baseTasks,
    projects,
    senseData: freshQuietSense,
    activeProjectsOnly: false,
    hiddenEmptyProjects: ['BETA'],
  });
  const podIds1 = sim.state.floorplan.rooms.filter((r) => r.kind === 'project').map((r) => r.projectId).sort();
  assert.deepEqual(podIds1, ['Alpha', 'gamma']);

  // Boss Health Matrix matches floorplan: Alpha & gamma visible, beta hidden
  const health1 = buildDeckProjectHealthList(dashProjects, baseTasks, {
    configuredProjects: ['Alpha', 'beta', 'gamma'],
    senseData: freshQuietSense,
    hiddenEmptyProjects: ['beta'],
  });
  assert.deepEqual(health1.map((p) => p.id), ['Alpha', 'gamma']);

  // Quick Dispatch catalog is NOT affected by hidden_empty_projects
  const catalog1 = buildProjectCatalog(baseTasks, {
    configuredProjects: ['Alpha', 'beta', 'gamma'],
    dashboard: { projects: dashProjects },
    senseData: freshQuietSense,
    hiddenEmptyProjects: ['beta'],
  });
  assert.deepEqual(catalog1.map((p) => p.id), ['Alpha', 'beta', 'gamma']);

  // resolveHiddenProjectEntries preserves display label for UI restore list
  assert.deepEqual(
    resolveHiddenProjectEntries(['beta'], {
      tasks: baseTasks,
      options: { configuredProjects: ['Alpha', 'beta', 'gamma'], dashboard: { projects: dashProjects } },
    }),
    [{ key: 'beta', id: 'beta', label: 'Beta Lab' }],
  );

  // 2. activeProjectsOnly=true works independently (hides gamma too while beta stays hidden)
  sim.syncWorldData({
    tasks: baseTasks,
    projects,
    senseData: freshQuietSense,
    activeProjectsOnly: true,
    hiddenEmptyProjects: ['beta'],
  });
  assert.deepEqual(
    sim.state.floorplan.rooms.filter((r) => r.kind === 'project').map((r) => r.projectId),
    ['Alpha'],
  );

  // Turning activeProjectsOnly back off brings gamma back while beta remains hidden
  sim.syncWorldData({
    tasks: baseTasks,
    projects,
    senseData: freshQuietSense,
    activeProjectsOnly: false,
    hiddenEmptyProjects: ['beta'],
  });
  assert.deepEqual(
    sim.state.floorplan.rooms.filter((r) => r.kind === 'project').map((r) => r.projectId).sort(),
    ['Alpha', 'gamma'],
  );

  // 3. New open task in beta -> beta immediately reappears on floor & in Health Matrix even if stale hidden list passed
  const tasksWithBeta = [...baseTasks, { id: 'b-new', project: 'beta', state: 'waiting', stage: 'dev', title: '新待辦' }];
  sim.syncWorldData({
    tasks: tasksWithBeta,
    projects,
    senseData: freshQuietSense,
    activeProjectsOnly: false,
    hiddenEmptyProjects: ['beta'],
  });
  assert.deepEqual(
    sim.state.floorplan.rooms.filter((r) => r.kind === 'project').map((r) => r.projectId).sort(),
    ['Alpha', 'beta', 'gamma'],
  );
  const healthWithBeta = buildDeckProjectHealthList(dashProjects, tasksWithBeta, {
    configuredProjects: ['Alpha', 'beta', 'gamma'],
    senseData: freshQuietSense,
    hiddenEmptyProjects: ['beta'],
  });
  assert.deepEqual(healthWithBeta.map((p) => p.id), ['Alpha', 'beta', 'gamma']);

  // 4. Fresh active worker in beta -> beta immediately reappears on floor & in Health Matrix
  const senseWithBetaWorker = {
    stale_sensor: false,
    active_workers: [{ project: 'beta', worktree: 'dev-1', stage: 'dev' }],
    active_bots: [],
  };
  sim.syncWorldData({
    tasks: baseTasks,
    projects,
    senseData: senseWithBetaWorker,
    activeProjectsOnly: false,
    hiddenEmptyProjects: ['beta'],
  });
  assert.deepEqual(
    sim.state.floorplan.rooms.filter((r) => r.kind === 'project').map((r) => r.projectId).sort(),
    ['Alpha', 'beta', 'gamma'],
  );
  const healthWithWorker = buildDeckProjectHealthList(dashProjects, baseTasks, {
    configuredProjects: ['Alpha', 'beta', 'gamma'],
    senseData: senseWithBetaWorker,
    hiddenEmptyProjects: ['beta'],
  });
  assert.deepEqual(healthWithWorker.map((p) => p.id), ['Alpha', 'beta', 'gamma']);
});

test('Office empty-desk UI copy is plain and reversible, never calls project-update or implies deletion', () => {
  const src = readOfficeViewFamily();
  assert.ok(src.includes('隱藏空桌'), 'drawer provides 隱藏空桌 button');
  assert.ok(src.includes('已隱藏空桌'), 'Boss Deck & Scene menu provide 已隱藏空桌 section');
  assert.ok(src.includes('恢復顯示'), 'provides per-project 恢復顯示 button');
  assert.ok(src.includes('全部恢復'), 'provides 全部恢復 button');
  assert.equal(/\/api\/studio\/project-update/.test(src), false, 'office family never calls project-update');
  assert.equal(/刪除專案|永久封存/.test(src), false, 'office family never implies project deletion or permanent archive');
});

test('H2 deep link: focusProject temporarily exempts hidden empty desk without modifying persisted prefs, and applyProjectFocus retries until room exists', () => {
  const projects = [
    { id: 'Alpha', label: 'Alpha Core' },
    { id: 'beta', label: 'Beta Lab' },
  ];
  const closedTasks = [
    { id: 'a-done', project: 'Alpha', state: 'closed', stage: 'done' },
    { id: 'b-done', project: 'beta', state: 'closed', stage: 'done' },
  ];
  const dashProjects = [
    { id: 'Alpha', label: 'Alpha Core', configured: true, counts: { open: 0, running: 0, closed_total: 1 } },
    { id: 'beta', label: 'Beta Lab', configured: true, counts: { open: 0, running: 0, closed_total: 1 } },
  ];
  const sense = { stale_sensor: false, active_workers: [], active_bots: [] };

  // reconcileHiddenProjects keeps persistedHidden intact while exempting focusProject from effectiveHidden
  const rec = reconcileHiddenProjects(['alpha', 'beta'], {
    tasks: closedTasks,
    options: { senseData: sense, focusProject: 'alpha', tasksLoaded: true },
  });
  assert.deepEqual(rec.persistedHidden, ['alpha', 'beta']);
  assert.deepEqual(rec.effectiveHidden, ['beta']);
  assert.equal(rec.changed, false);

  // If beta revives while alpha is focused, only beta is pruned from persistedHidden; alpha stays persisted-hidden
  const recRevived = reconcileHiddenProjects(['alpha', 'beta'], {
    tasks: [...closedTasks, { id: 'b-new', project: 'beta', state: 'ready', stage: 'dev' }],
    options: { senseData: sense, focusProject: 'alpha', tasksLoaded: true },
  });
  assert.deepEqual(recRevived.persistedHidden, ['alpha']);
  assert.deepEqual(recRevived.effectiveHidden, []);
  assert.deepEqual(recRevived.revived, ['beta']);
  assert.equal(recRevived.changed, true);

  // office-sim floorplan & case-insensitive focus helpers find focused hidden desk
  const sim = createOfficeSim({ projects });
  sim.syncWorldData({
    tasks: closedTasks,
    tasksLoaded: true,
    projects,
    senseData: sense,
    hiddenEmptyProjects: ['alpha', 'beta'],
    focusProject: 'alpha',
  });
  const podIds = sim.state.floorplan.rooms.filter((r) => r.kind === 'project').map((r) => r.projectId);
  assert.deepEqual(podIds, ['Alpha']);
  assert.equal(resolveProjectFocusFloor(sim.state.floorplan, 'alpha'), 0);
  assert.equal(findProjectFocusRoom(sim.state.floorplan, 'alpha')?.projectId, 'Alpha');

  // Boss Health Matrix also temporarily shows the focused project
  const health = buildDeckProjectHealthList(dashProjects, closedTasks, {
    configuredProjects: ['Alpha', 'beta'],
    senseData: sense,
    hiddenEmptyProjects: ['alpha', 'beta'],
    focusProject: 'alpha',
    tasksLoaded: true,
  });
  assert.deepEqual(health.map((p) => p.id), ['Alpha']);

  // Leaving the deep link returns alpha to hidden
  sim.syncWorldData({
    tasks: closedTasks,
    tasksLoaded: true,
    projects,
    senseData: sense,
    hiddenEmptyProjects: ['alpha', 'beta'],
    focusProject: '',
  });
  assert.deepEqual(sim.state.floorplan.rooms.filter((r) => r.kind === 'project').map((r) => r.projectId), []);

  // applyProjectFocus only locks lastFocusProject AFTER focusProjectRoom succeeds
  const src = readOfficeViewFamily();
  const focusFn = src.slice(src.indexOf('function applyProjectFocus('), src.indexOf('// ---------------- U5-4'));
  const failIdx = focusFn.indexOf('if (!focusProjectRoom(pid)) return false;');
  const lockIdx = focusFn.indexOf('lastFocusProject = pid;');
  assert.ok(failIdx > 0 && lockIdx > failIdx, 'applyProjectFocus must not lock lastFocusProject before focusProjectRoom succeeds');
});

test('M1 tasksLoaded=false and L1 200-cap guard protect unloaded state and cap boundaries', () => {
  const projects = [{ id: 'alpha', label: 'Alpha' }];
  const dashProjects = [{ id: 'alpha', label: 'Alpha', configured: true, counts: { open: 0, running: 0 } }];
  const sense = { stale_sensor: false, active_workers: [], active_bots: [] };

  // Unloaded tasks ([], tasksLoaded: false) must be treated as insufficient_data everywhere
  const hideRes = canHideEmptyProject('alpha', { tasks: [], options: { tasksLoaded: false, senseData: sense } });
  assert.equal(hideRes.eligible, false);
  assert.equal(hideRes.reason, 'insufficient_data');

  const recRes = reconcileHiddenProjects(['alpha'], { tasks: [], options: { tasksLoaded: false, senseData: sense } });
  assert.deepEqual(recRes.effectiveHidden, []);
  assert.deepEqual(recRes.persistedHidden, ['alpha']);
  assert.equal(recRes.changed, false);

  const health = buildDeckProjectHealthList(dashProjects, [], {
    configuredProjects: ['alpha'],
    senseData: sense,
    hiddenEmptyProjects: ['alpha'],
    tasksLoaded: false,
  });
  assert.deepEqual(health.map((p) => p.id), ['alpha']);

  const sim = createOfficeSim({ projects });
  sim.syncWorldData({
    tasks: [],
    tasksLoaded: false,
    projects,
    senseData: sense,
    hiddenEmptyProjects: ['alpha'],
  });
  assert.deepEqual(sim.state.floorplan.rooms.filter((r) => r.kind === 'project').map((r) => r.projectId), ['alpha']);

  // L1: office-panels explicitly guards MAX_HIDDEN_EMPTY_PROJECTS cap before persisting
  const src = readOfficeViewFamily();
  assert.ok(src.includes('prevHidden.length >= MAX_HIDDEN_EMPTY_PROJECTS'), 'hideEmptyProject enforces MAX_HIDDEN_EMPTY_PROJECTS cap');
  assert.ok(src.includes('已達隱藏空桌上限'), 'hideEmptyProject warns explicitly when at cap');
});
