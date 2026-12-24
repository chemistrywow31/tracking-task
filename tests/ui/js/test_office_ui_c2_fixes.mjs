// Regression tests for Office World C2 fixes:
//   - Scope A: 3-tier status lights & labels (stalled/blocked vs decision vs queued/waiting)
//   - Scope B: North-row fixed desk normalization, chair-actor parity, 13+ desk rebuilds,
//              monitor glow sync, strict project live-stream filtering, case-insensitive project merge,
//              and generic 0-open-task unconfigured project cleanup
//   - Scope C: Paused bot filtering (excluded from actionable counts & submit) and ask card prose deduplication
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BUILTIN_BLUEPRINTS } from '../../../src/tt/ui/static/studio-scene.js';
import {
  OPEN_PLAN_POD_SLOTS,
  computeOfficeFloorplan,
  getRoomForTask,
} from '../../../src/tt/ui/static/office/office-layout.js';
import {
  classifyTaskBucket,
  classifyTaskStatus,
  createOfficeSim,
  createSeededRng,
  isTaskTrueStuck,
} from '../../../src/tt/ui/static/office/office-sim.js';
import {
  OFFICE_RIG_MANIFEST,
} from '../../../src/tt/ui/static/office/office-rig.js';
import {
  createOfficeRenderer,
  isPodActive,
} from '../../../src/tt/ui/static/office/office-render.js';
import {
  createCameraState,
} from '../../../src/tt/ui/static/office/office-camera.js';
import {
  describeTaskStatusBadge,
  renderRoomModularCards,
} from '../../../src/tt/ui/static/office/office-cards.js';
import {
  BUILTIN_OFFICE_PACKS,
} from '../../../src/tt/ui/static/office/office-packs.js';
import {
  asksForProject,
  buildDeckProjectHealthList,
  buildProjectCatalog,
  filterDeckAttention,
  splitBlockedAsks,
  summarizeAskCardProse,
} from '../../../src/tt/ui/static/office/office-chrome-defs.js';

const BP = BUILTIN_BLUEPRINTS['software-factory'];
const FRESH = Object.freeze({ stale_sensor: false, last_sense_at: 1000, active_workers: [], active_bots: [] });

function createMiniDom() {
  class MiniEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.className = '';
      this.dataset = {};
      this.attrs = {};
      this.style = { setProperty() {} };
      this.children = [];
      this._text = '';
      this.hidden = false;
      this.disabled = false;
    }
    set textContent(v) {
      this._text = String(v ?? '');
      this.children = [];
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this.children.map((c) => c.textContent).join('');
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    append(...nodes) {
      for (const n of nodes) {
        if (n) this.children.push(n);
      }
    }
    addEventListener() {}
    querySelector(sel) {
      return this.findAll((n) => (
        (sel.startsWith('.') && n.className.split(/\s+/).includes(sel.slice(1))) ||
        (sel.startsWith('[') && sel.endsWith(']'))
      ))[0] || null;
    }
    findAll(pred, out = []) {
      if (pred(this)) out.push(this);
      for (const c of this.children) {
        if (c && typeof c.findAll === 'function') c.findAll(pred, out);
      }
      return out;
    }
  }
  return {
    createElement(tag) { return new MiniEl(tag); },
  };
}

function makeMockRigBank() {
  const bank = Object.create(null);
  for (const key of Object.keys(OFFICE_RIG_MANIFEST)) {
    bank[key] = { key, name: `rig:${key}`, complete: true, naturalWidth: 80, naturalHeight: 126, width: 80, height: 126 };
  }
  return bank;
}

function makeSpyCtx() {
  const draws = [];
  const fillTexts = [];
  let clips = 0;
  return {
    draws,
    fillTexts,
    get clips() { return clips; },
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    font: '10px monospace',
    textAlign: 'left',
    textBaseline: 'top',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    save() {},
    restore() {},
    translate() {},
    scale() {},
    rotate() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    ellipse() {},
    rect() {},
    clip() { clips += 1; },
    fill() {},
    stroke() {},
    fillRect() {},
    strokeRect() {},
    clearRect() {},
    measureText(text) { return { width: String(text || '').length * 6 }; },
    fillText(text, x, y) { fillTexts.push({ text: String(text), x, y }); },
    drawImage(img, ...args) { draws.push({ key: img?.key || img?.name || 'img', args }); },
    createRadialGradient() { return { addColorStop() {} }; },
    createLinearGradient() { return { addColorStop() {} }; },
  };
}

// ---------------------------------------------------------------- Scope A

test('Scope A: four-state classification separates stalled/blocked, decision, queued (unmet_deps), and waiting (no stall)', () => {
  const tDecision = { id: 'T-dec', project: 'proj-media', title: '關鍵幀三選一', state: 'decision', live_state: 'waiting', stall_reason: 'none' };
  const tQueuedDep = { id: 'T-dep', project: 'proj-media', title: '後製壓片', state: 'waiting', live_state: 'queued', stall_reason: 'none', unmet_deps: ['T-dec'] };
  const tWaiting = { id: 'T-wait', project: 'proj-media', title: '外部素材等待', state: 'waiting', live_state: 'waiting', stall_reason: 'none' };
  const tBlocked = { id: 'T-blk', project: 'proj-core', title: '外部 API 權限受阻', state: 'blocked', live_state: 'stalled', stall_reason: 'blocked' };
  const tStalledRun = { id: 'T-stl', project: 'proj-core', title: '進行中無 worker 卡住', state: 'running', live_state: 'stalled', stall_reason: 'no_active_worker' };

  assert.equal(isTaskTrueStuck(tDecision), false);
  assert.equal(isTaskTrueStuck(tQueuedDep), false);
  assert.equal(isTaskTrueStuck(tWaiting), false);
  assert.equal(isTaskTrueStuck(tBlocked), true);
  assert.equal(isTaskTrueStuck(tStalledRun), true);

  assert.equal(classifyTaskBucket(tDecision), 'decision');
  assert.equal(classifyTaskBucket(tQueuedDep), 'queued');
  assert.equal(classifyTaskBucket(tWaiting), 'queued');
  assert.equal(classifyTaskBucket(tBlocked), 'blocked');
  assert.equal(classifyTaskBucket(tStalledRun), 'blocked');

  assert.deepEqual(classifyTaskStatus(tDecision), { tier: 'decision', bucket: 'decision', label: '待拍板', tone: 'is-decision' });
  assert.deepEqual(classifyTaskStatus(tQueuedDep), { tier: 'waiting', bucket: 'queued', label: '排隊中', tone: 'is-wait' });
  assert.deepEqual(classifyTaskStatus(tWaiting), { tier: 'waiting', bucket: 'queued', label: '等待中', tone: 'is-wait' });
  assert.deepEqual(classifyTaskStatus(tBlocked), { tier: 'stuck', bucket: 'blocked', label: '卡住', tone: 'is-block' });
  assert.deepEqual(classifyTaskStatus(tStalledRun), { tier: 'stuck', bucket: 'blocked', label: '卡住', tone: 'is-block' });

  const sim = createOfficeSim({ blueprint: BP, projects: ['proj-media', 'proj-core'], rng: createSeededRng(701) });
  sim.syncWorldData({
    blueprint: BP,
    projects: ['proj-media', 'proj-core'],
    tasks: [tDecision, tQueuedDep, tWaiting, tBlocked, tStalledRun],
    senseData: FRESH,
  });

  const media = sim.getRoomInspectData('project:dev:proj-media');
  assert.equal(media.blockedCount, 0, 'decision + queued + waiting (stall_reason=none) must yield blockedCount=0');
  assert.equal(media.decisionCount, 1);
  assert.equal(media.queuedCount, 2);
  assert.equal(media.activeCount, 0);
  assert.equal(media.isLit, false, 'non-working project with only decision/waiting stays dark');

  const core = sim.getRoomInspectData('project:dev:proj-core');
  assert.equal(core.blockedCount, 2, 'true blocked + stalled running both count in blockedCount');
  assert.equal(core.stalledCount, 1);
  assert.equal(core.activeCount, 0, 'stalled task without live worker must NOT be double-counted into activeCount');
  assert.equal(core.liveCount, 0);

  // Verify modular card rendering for proj-media: zero red pills, amber 待拍板 + neutral 排隊中 / 等待中
  const doc = createMiniDom();
  const wrap = doc.createElement('div');
  const pack = BUILTIN_OFFICE_PACKS.find((p) => p.id === 'software-factory');
  renderRoomModularCards(wrap, { id: 'project:dev:proj-media', kind: 'project', projectId: 'proj-media' }, pack, {
    doc,
    inspectData: media,
    recentEvents: [],
  });
  const pills = wrap.findAll((el) => el.className.split(/\s+/).includes('of-pill'));
  assert.ok(pills.some((p) => p.className.includes('is-decision') && p.textContent === '待拍板'));
  assert.ok(pills.some((p) => p.className.includes('is-wait') && p.textContent === '排隊中'));
  assert.ok(pills.some((p) => p.className.includes('is-wait') && p.textContent === '等待中'));
  assert.equal(pills.some((p) => p.className.includes('is-block')), false, 'zero red pills on decision/queued/waiting project');

  // Verify stalled working task renders once with red 卡住 pill on proj-core
  const coreWrap = doc.createElement('div');
  renderRoomModularCards(coreWrap, { id: 'project:dev:proj-core', kind: 'project', projectId: 'proj-core' }, pack, {
    doc,
    inspectData: core,
    recentEvents: [],
  });
  const coreRows = coreWrap.findAll((el) => el.className.includes('of-mtask-row'));
  assert.equal(coreRows.length, 2, 'each task renders once (no duplicates)');
  const coreBadges = coreRows.map((r) => r.findAll((n) => n.className.includes('of-pill'))[0]);
  assert.deepEqual(coreBadges.map((b) => b.textContent), ['卡住', '卡住']);
  assert.ok(coreBadges.every((b) => b.className.includes('is-block')));
  assert.equal(describeTaskStatusBadge(tStalledRun, 'working').label, '卡住');
});

// ---------------------------------------------------------------- Scope B

test('Scope B: north-row fixed desk normalization, chair-actor parity when idle/working, 13+ desks & monitor glow sync', () => {
  const northSlots = OPEN_PLAN_POD_SLOTS.filter((s) => s.facing === 'up');
  assert.equal(northSlots.length, 8);
  for (const sl of northSlots) {
    assert.equal(sl.podStyle, 'pod_desk_north');
    assert.equal(sl.layerProp, 'pod_desk_north_fg');
    assert.equal(sl.layerSortY, sl.y + 56);
    assert.ok(sl.seatWy > sl.layerSortY, `${sl.slotId}: north seat must sort in front of monitor strip`);
    assert.ok(sl.entryWy > sl.seatWy, `${sl.slotId}: north entry must lie south of seat`);
  }

  // 14 projects -> spans all 4 rows (Row 0..3), including Row 3 north desks (indices 12, 13)
  const projects = Array.from({ length: 14 }, (_, i) => `proj-${String(i + 1).padStart(2, '0')}`);
  const sim = createOfficeSim({ blueprint: BP, projects, rng: createSeededRng(702) });
  sim.syncWorldData({
    blueprint: BP,
    projects,
    tasks: [
      // Row 3 col 0 (index 12, north desk): live working task -> MUST have seated Chair-Actor + lit monitors
      { id: 'T-13', project: 'proj-13', title: '底排開發任務', state: 'running', stage: 'dev', live_state: 'live', live_worker: 'p13-dev' },
      // Row 3 col 1 (index 13, north desk): waiting/decision only -> MUST have dark monitors
      { id: 'T-14', project: 'proj-14', title: '底排等待任務', state: 'waiting', stage: 'dev', live_state: 'waiting', stall_reason: 'none' },
      // Row 1 col 1 (index 5, north desk): blocked only -> MUST have dark monitors
      { id: 'T-06', project: 'proj-06', title: '二排受阻任務', state: 'blocked', stage: 'dev', live_state: 'stalled', stall_reason: 'blocked' },
    ],
    senseData: {
      ...FRESH,
      active_workers: [{ worktree: 'p13-dev', project: 'proj-13', stage: 'dev', task_id: 'T-13' }],
    },
  });

  // Step enough ticks for idle agents to head to lounge while proj-13 keeps working on Row 3 north desk
  for (let i = 0; i < 40; i += 1) sim.step(1000 / 60);

  const pod13 = sim.state.floorplan.projectPods.find((p) => p.projectId === 'proj-13');
  const pod14 = sim.state.floorplan.projectPods.find((p) => p.projectId === 'proj-14');
  const pod06 = sim.state.floorplan.projectPods.find((p) => p.projectId === 'proj-06');
  assert.equal(pod13.facing, 'up');
  assert.equal(pod13.row, 3);
  assert.equal(pod14.facing, 'up');
  assert.equal(pod06.facing, 'up');

  const ag13 = sim.state.agents.find((a) => a.homeRoomId === pod13.roomId);
  assert.equal(ag13.mode, 'work');
  assert.equal(ag13.pose, 'sit_type');
  assert.equal(ag13.inChair, true);
  assert.equal(ag13.facing, 'up');
  assert.equal(ag13.x, pod13.seatPoint.wx);
  assert.equal(ag13.y, pod13.seatPoint.wy);

  // Monitor glow strictly synced: lit ONLY for seated live working pod13, dark for waiting pod14 and blocked pod06!
  const litRooms = new Set([pod13.roomId, pod14.roomId, pod06.roomId]);
  assert.equal(isPodActive(pod13, sim.state, litRooms), true, 'live working north desk lights dual monitors');
  assert.equal(isPodActive(pod14, sim.state, litRooms), false, 'waiting/idle north desk keeps monitors dark');
  assert.equal(isPodActive(pod06, sim.state, litRooms), false, 'blocked-without-worker north desk keeps monitors dark');

  // Render pass check: an idle agent still sitting in a north chair (inChair=true, pose='idle') MUST render
  // a chair_actions/*_up Chair-Actor sprite (with chair back), NEVER fall back to a chairless standing sprite!
  const ag06 = sim.state.agents.find((a) => a.homeRoomId === pod06.roomId);
  ag06.mode = 'work';
  ag06.pose = 'idle';
  ag06.inChair = true;
  ag06.facing = 'up';
  ag06.x = pod06.seatPoint.wx;
  ag06.y = pod06.seatPoint.wy;
  ag06.avatar = { ...ag06.avatar, characterId: 'cloud' };
  sim.state.occupiedSeatKeys.add(pod06.seatKey);

  const rigBank = makeMockRigBank();
  const renderer = createOfficeRenderer({ disableHdAssets: true, rigAssets: rigBank });
  const cam = createCameraState({ worldW: 2240, worldH: 1472, viewW: 2240, viewH: 1472, x: 1120, y: 736, zoom: 1.0 });
  const ctx = makeSpyCtx();
  renderer.renderWorld(ctx, 2240, 1472, sim.state, cam, { theme: 'dark' });
  assert.ok(
    ctx.draws.some((d) => /^chair_actions\/cloud_[a-z]+_up$/.test(d.key)),
    'idle seated north-desk agent must draw unified Chair-Actor (*_up) with chair back, never chairless standing sprite',
  );
  renderer.dispose();

  // Floorplan shift test: proj-01 grows to 2 parallel seats, shifting proj-13 to a different slot -> NPC follows cleanly!
  sim.syncWorldData({
    blueprint: BP,
    projects,
    tasks: [
      { id: 'T-01a', project: 'proj-01', title: '並行一', state: 'running', stage: 'dev', live_state: 'live', live_worker: 'p1-a' },
      { id: 'T-01b', project: 'proj-01', title: '並行二', state: 'running', stage: 'dev', live_state: 'live', live_worker: 'p1-b' },
      { id: 'T-13', project: 'proj-13', title: '底排開發任務', state: 'running', stage: 'dev', live_state: 'live', live_worker: 'p13-dev' },
    ],
    senseData: {
      ...FRESH,
      active_workers: [
        { worktree: 'p1-a', project: 'proj-01', stage: 'dev', task_id: 'T-01a' },
        { worktree: 'p1-b', project: 'proj-01', stage: 'dev', task_id: 'T-01b' },
        { worktree: 'p13-dev', project: 'proj-13', stage: 'dev', task_id: 'T-13' },
      ],
    },
  });
  const shiftedPod13 = sim.state.floorplan.projectPods.find((p) => p.projectId === 'proj-13');
  const shiftedAg13 = sim.state.agents.find((a) => a.homeRoomId === shiftedPod13.roomId);
  assert.equal(shiftedAg13.x, shiftedPod13.seatPoint.wx);
  assert.equal(shiftedAg13.y, shiftedPod13.seatPoint.wy);
  assert.equal(shiftedAg13.facing, shiftedPod13.facing);
  assert.equal(shiftedAg13.inChair, true);
  assert.equal(shiftedAg13.pose, 'sit_type');
});

test('Scope B: sidebar live_stream filters strictly by selected project (case-insensitive, zero cross-project bleed)', () => {
  const doc = createMiniDom();
  const pack = BUILTIN_OFFICE_PACKS.find((p) => p.id === 'software-factory');
  const events = [
    { id: 'e1', project: 'other-proj', direction: 'ship', title: 'Other project delivery' },
    { id: 'e2', project: 'other-proj', direction: 'dispatch', title: 'Other project dispatch' },
  ];

  // Viewing proj-media when only other-proj has events -> MUST NOT show other-proj events!
  const emptyWrap = doc.createElement('div');
  renderRoomModularCards(emptyWrap, { id: 'project:dev:proj-media', kind: 'project', projectId: 'proj-media' }, pack, {
    doc,
    inspectData: { activeCount: 0, queuedCount: 0, blockedCount: 0 },
    recentEvents: events,
  });
  assert.equal(emptyWrap.textContent.includes('Other project'), false, 'zero cross-project handoff bleed');
  assert.ok(emptyWrap.textContent.includes('本專案尚無近期收發或交接事件'));

  // Case-insensitive match works for merged project casing
  const matchWrap = doc.createElement('div');
  renderRoomModularCards(matchWrap, { id: 'project:dev:Team-X', kind: 'project', projectId: 'Team-X' }, pack, {
    doc,
    inspectData: { activeCount: 0, queuedCount: 0, blockedCount: 0 },
    recentEvents: [
      ...events,
      { id: 'e3', project: 'team-x', direction: 'advance', title: 'Team-X milestone' },
    ],
  });
  assert.ok(matchWrap.textContent.includes('Team-X milestone'));
  assert.equal(matchWrap.textContent.includes('Other project'), false);
});

test('Scope B: case-insensitive project desk merge and generic 0-open-task unconfigured residual filtering', () => {
  const tasks = [
    { id: 'T-1', project: 'Team-X', title: 'Active task 1', state: 'running', stage: 'dev' },
    { id: 'T-2', project: 'team-x', title: 'Queued task 2', state: 'ready', stage: 'dev' },
    { id: 'T-3', project: 'residual-test', title: 'Closed historical task', state: 'closed', stage: 'done' },
  ];
  const catalog = buildProjectCatalog(tasks, {
    configuredProjects: ['configured-idle'],
    projectMeta: {
      'Team-X': { id: 'Team-X', label: 'Team-X', archived: false },
      'team-x': { id: 'team-x', label: 'team-x', archived: false },
      'residual-test': { id: 'residual-test', label: 'residual-test', archived: false },
      'configured-idle': { id: 'configured-idle', label: 'Configured Idle', archived: false },
    },
    dashboard: {
      projects: [
        { id: 'Team-X', label: 'Team-X', registered: false, repo_bound: true, configured: true, archived: false, counts: { open: 1, closed_total: 0 } },
        { id: 'team-x', label: 'team-x', registered: false, repo_bound: false, configured: false, archived: false, counts: { open: 1, closed_total: 2 } },
        { id: 'residual-test', label: 'residual-test', registered: false, repo_bound: false, configured: false, archived: false, counts: { open: 0, closed_total: 4 } },
        { id: 'configured-idle', label: 'Configured Idle', registered: true, repo_bound: true, configured: true, archived: false, counts: { open: 0, closed_total: 0 } },
      ],
    },
  });

  assert.deepEqual(
    catalog.map((p) => p.id),
    ['configured-idle', 'Team-X'],
    'merges case-duplicate desks into canonical representative and hides unconfigured 0-open-task residual project',
  );

  // Sim also merges tasks from both 'team-x' and 'Team-X' onto the single desk without losing counts
  const sim = createOfficeSim({ blueprint: BP, projects: catalog, rng: createSeededRng(703) });
  sim.syncWorldData({ blueprint: BP, projects: catalog, tasks, senseData: null });
  const teamRooms = sim.state.floorplan.rooms.filter((r) => r.kind === 'project' && r.projectId.toLowerCase() === 'team-x');
  assert.equal(teamRooms.length, 1);
  const mTeam = sim.state.roomMetrics[teamRooms[0].id];
  assert.equal(mTeam.activeCount, 1);
  assert.equal(mTeam.queuedCount, 1);
  assert.equal(getRoomForTask(sim.state.floorplan, 'dev', 'team-x')?.id, teamRooms[0].id);
});

// ---------------------------------------------------------------- Scope C

test('Scope C: paused bots excluded from splitBlockedAsks & duplicate card summary prose deduplicated', () => {
  const pausedAsk = {
    ask_id: 'runner_item:46',
    kind: 'runner_item',
    source: 'runner_item',
    bot_name: 'paused-bot',
    project: 'proj-alpha',
    title: '裁決獨立審查方向',
    context: '方向已裁決採納；需解除暫停後再通知。今晚不實作。',
    question: '方向已裁決採納；需解除暫停後再通知。今晚不實作。',
    can_answer: true,
    bot_paused: true,
    approval: false,
  };
  const liveAsk = {
    ask_id: 'runner_item:88',
    kind: 'runner_item',
    source: 'runner_item',
    bot_name: 'active-bot',
    project: 'proj-alpha',
    title: '確認分頁策略',
    context: '方向已裁決採納；請確認分頁預設值。',
    question: '方向已裁決採納；請確認分頁預設值。',
    can_answer: true,
    bot_paused: false,
    approval: true,
  };

  const { cards, taskAsks } = splitBlockedAsks([pausedAsk, liveAsk]);
  assert.deepEqual(cards.map((a) => a.ask_id), ['runner_item:88'], 'paused bot excluded from actionable cards even if can_answer is true');
  assert.equal(taskAsks.size, 0);
  assert.deepEqual(asksForProject(cards, 'PROJ-ALPHA').map((a) => a.ask_id), ['runner_item:88'], 'case-insensitive project ask filter');

  // Exact duplicate context/question -> rendered once
  assert.deepEqual(
    summarizeAskCardProse(liveAsk, false, false),
    { context: '', question: '方向已裁決採納；請確認分頁預設值。' },
  );

  // Whitespace / trailing punctuation difference -> still deduplicated
  assert.deepEqual(
    summarizeAskCardProse({
      title: '標題',
      context: '同一段說明文字  無需重複印出',
      question: '同一段說明文字 無需重複印出。',
    }, false, false),
    { context: '', question: '同一段說明文字 無需重複印出。' },
  );

  // Question already contains context -> drop redundant context
  assert.deepEqual(
    summarizeAskCardProse({
      title: '標題',
      context: '背景摘要內容',
      question: '完整說明：背景摘要內容，請拍板。',
    }, false, false),
    { context: '', question: '完整說明：背景摘要內容，請拍板。' },
  );
});

test('Fix 1: Boss Command Deck filters queued/waiting tasks out of red attention and merges/filters Project Health identically to floorplan', () => {
  const tasks = [
    { id: 't-dec', project: 'proj-media', state: 'decision', live_state: 'waiting', stall_reason: 'none' },
    { id: 't-dep', project: 'proj-media', state: 'waiting', live_state: 'queued', stall_reason: 'none', unmet_deps: ['t-dec'] },
    { id: 't-blk', project: 'proj-core', state: 'blocked', live_state: 'stalled', stall_reason: 'blocked' },
    { id: 't-stl', project: 'proj-core', state: 'running', live_state: 'stalled', stall_reason: 'no_active_worker' },
  ];
  const rawAttention = [
    { task_id: 't-dec', project: 'proj-media', state: 'decision', category: 'owner', reason: '等你拍板' },
    { task_id: 't-blk', project: 'proj-core', state: 'blocked', category: 'blocked', reason: '流程受阻' },
    { task_id: 't-dep', project: 'proj-media', state: 'waiting', category: 'blocked', reason: '等前置任務完成', overdue: false },
  ];
  const filtered = filterDeckAttention(rawAttention, tasks);
  assert.deepEqual(filtered.map((a) => a.task_id), ['t-dec', 't-blk'], 'queued/waiting task with stall_reason=none is excluded from red deck attention');

  const dashProjects = [
    {
      id: 'proj-core', label: 'proj-core', registered: true, configured: true, archived: false,
      counts: { open: 2, needs_owner: 0, blocked: 1, overdue: 0, idle: 0, waiting_dep: 0, running: 1, review: 0, ready: 0, draft: 0, closed_window: 0, closed_total: 0 },
    },
    {
      id: 'proj-media', label: 'proj-media', registered: true, configured: true, archived: false,
      counts: { open: 3, needs_owner: 1, blocked: 0, overdue: 0, idle: 0, waiting_dep: 1, running: 0, review: 0, ready: 0, draft: 0, closed_window: 0, closed_total: 0 },
    },
    {
      id: 'team-alpha', label: 'team-alpha', registered: false, configured: false, archived: false,
      counts: { open: 1, needs_owner: 0, blocked: 0, overdue: 0, idle: 0, waiting_dep: 0, running: 0, review: 0, ready: 1, draft: 0, closed_window: 0, closed_total: 0 },
    },
    {
      id: 'Team-Alpha', label: 'Team-Alpha', registered: true, configured: true, archived: false,
      counts: { open: 1, needs_owner: 0, blocked: 0, overdue: 0, idle: 0, waiting_dep: 0, running: 1, review: 0, ready: 0, draft: 0, closed_window: 0, closed_total: 2 },
    },
    {
      id: 'closed-residual', label: 'closed-residual', registered: false, configured: false, archived: false,
      counts: { open: 0, needs_owner: 0, blocked: 0, overdue: 0, idle: 0, waiting_dep: 0, running: 0, review: 0, ready: 0, draft: 0, closed_window: 0, closed_total: 3 },
    },
  ];
  const merged = buildDeckProjectHealthList(dashProjects, tasks, { senseData: FRESH });
  assert.deepEqual(merged.map((p) => p.id), ['proj-core', 'proj-media', 'Team-Alpha'], 'case duplicate merged and 0-open unconfigured residual filtered');
  const coreRow = merged.find((p) => p.id === 'proj-core');
  assert.equal(coreRow.counts.running, 0, 'undisproved stalled running task moved out of running');
  assert.equal(coreRow.counts.blocked, 2, 'undisproved stalled running task counted in blocked');
  assert.equal(coreRow.health, 'red');
  const mediaRow = merged.find((p) => p.id === 'proj-media');
  assert.equal(mediaRow.health, 'amber', 'decision-only project with 0 blocked is amber, not red');
  const teamRow = merged.find((p) => p.id === 'Team-Alpha');
  assert.equal(teamRow.counts.open, 2);
  assert.equal(teamRow.counts.running, 1);
  assert.equal(teamRow.counts.ready, 1);
});

test('Fix 2: stalled-only yields active=0 blocked=2; live running + blocked yields active=1 blocked=1 with seated NPC & glowing monitors', () => {
  const projects = ['proj-stuck-only', 'proj-mixed'];
  const sim = createOfficeSim({ blueprint: BP, projects, rng: createSeededRng(909) });
  sim.syncWorldData({
    blueprint: BP,
    projects,
    tasks: [
      { id: 'S-1', project: 'proj-stuck-only', title: '受阻任務', state: 'blocked', stage: 'dev', live_state: 'stalled', stall_reason: 'blocked' },
      { id: 'S-2', project: 'proj-stuck-only', title: '逾時無活躍 Worker', state: 'running', stage: 'dev', live_state: 'stalled', stall_reason: 'no_active_worker' },
      { id: 'M-1', project: 'proj-mixed', title: '活體進行中任務', state: 'running', stage: 'dev', live_state: 'live', live_worker: 'mix-dev-1', stall_reason: 'none' },
      { id: 'M-2', project: 'proj-mixed', title: '同專案受阻任務', state: 'blocked', stage: 'dev', live_state: 'stalled', stall_reason: 'blocked' },
    ],
    senseData: {
      ...FRESH,
      active_workers: [{ worktree: 'mix-dev-1', project: 'proj-mixed', stage: 'dev', agent: 'claude', task_id: 'M-1' }],
    },
  });
  for (let i = 0; i < 60; i += 1) sim.step(1000 / 60);

  // (a) blocked + stalled only -> activeCount=0, blockedCount=2, liveCount=0, monitor dark
  const stuckM = sim.getRoomInspectData('project:dev:proj-stuck-only');
  assert.equal(stuckM.activeCount, 0);
  assert.equal(stuckM.blockedCount, 2);
  assert.equal(stuckM.liveCount, 0);
  const stuckPod = sim.state.floorplan.projectPods.find((p) => p.roomId === 'project:dev:proj-stuck-only');
  assert.equal(isPodActive(stuckPod, sim.state, new Set()), false, 'stuck-only desk monitors stay dark');

  // (b) 1 live running + 1 blocked -> activeCount=1, blockedCount=1, liveCount=1, NPC seated typing & monitors lit
  const mixM = sim.getRoomInspectData('project:dev:proj-mixed');
  assert.equal(mixM.activeCount, 1);
  assert.equal(mixM.blockedCount, 1);
  assert.equal(mixM.liveCount, 1);
  const mixAgent = sim.state.agents.find((a) => a.homeRoomId === 'project:dev:proj-mixed');
  assert.equal(mixAgent.mode, 'work');
  assert.equal(mixAgent.pose, 'sit_type');
  assert.equal(mixAgent.inChair, true);
  assert.equal(mixAgent.taskId, 'M-1');
  const mixPod = sim.state.floorplan.projectPods.find((p) => p.roomId === 'project:dev:proj-mixed');
  assert.equal(isPodActive(mixPod, sim.state, new Set(['project:dev:proj-mixed'])), true, 'mixed live+blocked desk keeps NPC seated and monitors lit');
});
