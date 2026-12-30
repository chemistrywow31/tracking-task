// Collab bot UI tests: Studio video-line (worktree_roles=false) LIVE badges + stage resolution,
// Office splitWorkingBots dedupe + desk/station live truth without untracked noise, and sense bar tooltip.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { BUILTIN_BLUEPRINTS } from '../../../src/tt/ui/static/studio-scene.js';
import {
  resolveStageForBlueprint,
  projectUntrackedLiveWorkers,
  renderStudio,
  destroyStudio,
} from '../../../src/tt/ui/static/studio.js';
import {
  createSeededRng,
  createOfficeSim,
} from '../../../src/tt/ui/static/office/office-sim.js';

const VIDEO_BP = Object.freeze({
  id: 'video-line',
  name: 'Video Studio',
  theme: 'studio',
  sensing: Object.freeze({ worktree_roles: false, pr_ci: false }),
  fast_tracks: [],
  stages: [
    { key: 'brief', label: 'Research & Brief', short_label: 'Brief', room: 'exec_suite', staffing: 'singleton', state_hint: 'running', shelf_label: 'Brief Queue', short_shelf_label: 'Brief', keywords: ['research'] },
    { key: 'lookdev', label: 'Lookdev Cleanup', short_label: 'Look', room: 'multi_desk', staffing: 'per_project', state_hint: 'running', shelf_label: 'Look Queue', short_shelf_label: 'Look', keywords: ['lookdev'] },
    { key: 'storyboard', label: 'Script & Prompts', short_label: 'Board', room: 'multi_desk', staffing: 'per_project', state_hint: 'running', shelf_label: 'Board Queue', short_shelf_label: 'Board', keywords: ['script'] },
    { key: 'render', label: 'Motion Render', short_label: 'Render', room: 'studio_lab', staffing: 'per_project', state_hint: 'running', shelf_label: 'Render Queue', short_shelf_label: 'Render', keywords: ['render'] },
    { key: 'gate', label: 'Indep. QC Gate', short_label: 'Gate', room: 'review_gallery', staffing: 'singleton', state_hint: 'review', shelf_label: 'QC Queue', short_shelf_label: 'Gate', keywords: ['qc'] },
    { key: 'audio', label: 'Music & SFX', short_label: 'Audio', room: 'studio_lab', staffing: 'per_project', state_hint: 'running', shelf_label: 'Audio Queue', short_shelf_label: 'Audio', keywords: ['audio'] },
    { key: 'finish', label: 'Edit & Sign-Off', short_label: 'Finish', room: 'exec_suite', staffing: 'singleton', state_hint: 'review', shelf_label: 'Finish Queue', short_shelf_label: 'Finish', keywords: ['edit'] },
    { key: 'publish', label: 'Publish Handoff', short_label: 'Live', room: 'publish_gate', staffing: 'terminal', state_hint: 'closed', shelf_label: '', short_shelf_label: '', keywords: [] },
  ],
});

const SW_BP = BUILTIN_BLUEPRINTS['software-factory'];

function makeFakeDoc(theme = 'bauhaus-light') {
  let doc = null;
  class FakeNode {
    constructor(tag, text = null) {
      this.tag = tag;
      this.children = [];
      this.attrs = {};
      this.dataset = {};
      this.style = {};
      this.listeners = {};
      this._className = '';
      this._text = text ?? '';
      this.hidden = false;
      this.disabled = false;
      this.value = '';
      this.checked = false;
      this.isConnected = true;
      this.ownerDocument = doc;
      const self = this;
      this.classList = {
        add(...cs) {
          const set = new Set(self._className.split(/\s+/).filter(Boolean));
          for (const c of cs) if (c) set.add(c);
          self._className = [...set].join(' ');
        },
        remove(...cs) {
          const drop = new Set(cs);
          self._className = self._className.split(/\s+/).filter(c => c && !drop.has(c)).join(' ');
        },
        toggle(c, force) {
          const has = self.classList.contains(c);
          const next = force === undefined ? !has : Boolean(force);
          if (next) self.classList.add(c);
          else self.classList.remove(c);
          return next;
        },
        contains(c) { return self._className.split(/\s+/).includes(c); },
      };
    }
    get className() { return this._className; }
    set className(v) { this._className = String(v || ''); }
    get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : this._text; }
    set textContent(v) { this._text = String(v ?? ''); this.children = []; }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        this.children.push(typeof n === 'string' ? new FakeNode('#text', n) : n);
      }
    }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this._className = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
    removeEventListener(name, fn) {
      this.listeners[name] = (this.listeners[name] || []).filter(f => f !== fn);
    }
    dispatch(name) {
      for (const fn of this.listeners[name] || []) fn({ preventDefault() {}, stopPropagation() {}, target: this });
    }
    findAll(pred, out = []) {
      if (pred(this)) out.push(this);
      for (const c of this.children) if (c.findAll) c.findAll(pred, out);
      return out;
    }
  }
  doc = {
    documentElement: { dataset: { theme } },
    body: null,
    hidden: false,
    defaultView: null,
    createElement: tag => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createTextNode: txt => new FakeNode('#text', txt),
    addEventListener() {},
    removeEventListener() {},
  };
  doc.body = new FakeNode('body');
  return { doc, container: new FakeNode('section') };
}

test('Studio video-line: resolveStageForBlueprint honors valid live_stage without breaking 8-stage classifier', () => {
  // live_state=live + valid live_stage wins over older task.stage
  const liveTask = { id: 'vid-1', project: 'video-studio', state: 'running', stage: 'brief', live_state: 'live', live_stage: 'storyboard' };
  assert.equal(resolveStageForBlueprint(liveTask, VIDEO_BP), 'storyboard');

  // Non-live task ignores stale live_stage and follows explicit task.stage
  const idleTask = { id: 'vid-2', project: 'video-studio', state: 'running', stage: 'lookdev', live_state: 'idle', live_stage: 'storyboard' };
  assert.equal(resolveStageForBlueprint(idleTask, VIDEO_BP), 'lookdev');

  // Unknown live_stage (e.g. software 'dev') is ignored on video-line; falls back to task.stage
  const foreignStageTask = { id: 'vid-3', project: 'video-studio', state: 'running', stage: 'gate', live_state: 'live', live_stage: 'dev' };
  assert.equal(resolveStageForBlueprint(foreignStageTask, VIDEO_BP), 'gate');

  // Untracked live workers are never synthesized when worktree_roles === false, nor for collab_bot even on software-factory
  const untrackedVid = projectUntrackedLiveWorkers(
    [{ worktree: 'researcher', project: 'video-studio', stage: 'brief', role: 'collab_bot' }],
    new Set(),
    null,
    VIDEO_BP,
  );
  assert.deepEqual(untrackedVid, []);
  const untrackedSw = projectUntrackedLiveWorkers(
    [{ worktree: 'researcher', project: 'video-studio', stage: 'brief', role: 'collab_bot' }],
    new Set(),
    null,
    SW_BP,
  );
  assert.deepEqual(untrackedSw, []);
});

test('Studio video-line: renders LIVE badge on cards, pins, and hover card when matched even with worktree_roles=false', () => {
  const { container } = makeFakeDoc();
  const nowSec = 1_800_100_000;
  const tasks = [
    {
      id: 'vid-live-1',
      project: 'video-studio',
      title: 'Episode 1 Storyboard',
      state: 'running',
      priority: 1,
      stage: 'storyboard',
      live_state: 'live',
      live_stage: 'storyboard',
      live_worker: 'Board·storyboard-director#c714',
      live_seen_at: nowSec - 10,
      last_at: nowSec - 120,
    },
    {
      id: 'vid-idle-1',
      project: 'video-studio',
      title: 'Episode 2 Brief',
      state: 'running',
      priority: 2,
      stage: 'brief',
      live_state: 'idle',
      live_worker: null,
      last_at: nowSec - 180,
    },
  ];
  const senseData = {
    stale_sensor: false,
    last_sense_at: nowSec - 5,
    active_workers: [
      {
        worktree: 'Board·storyboard-director#c714',
        project: 'video-studio',
        agent: 'codex',
        stage: 'storyboard',
        task_id: 'vid-live-1',
        role: 'collab_bot',
        label: 'Board',
      },
      {
        worktree: 'researcher',
        project: 'video-studio',
        agent: 'antigravity',
        stage: 'brief',
        task_id: '',
        role: 'collab_bot',
      },
    ],
    active_bots: [
      { name: 'storyboard-director', project: 'video-studio', role: 'collab_bot', stage: 'storyboard', label: 'Board' },
    ],
  };

  renderStudio(
    container,
    tasks,
    {
      senseData,
      pipelines: [SW_BP, VIDEO_BP],
      projectBindings: { 'video-studio': 'video-line' },
      pipelineId: 'video-line',
    },
    {},
    nowSec,
  );

  try {
    // No untracked synthetic tasks
    const untrackedBadges = container.findAll(n => n.classList?.contains('st-untracked-badge'));
    assert.equal(untrackedBadges.length, 0);

    // Live station card shows LIVE · worker chip, idle task card does not
    const stationCards = container.findAll(n => n.classList?.contains('st-station'));
    const liveCard = stationCards.find(c => c.textContent.includes('vid-live-1'));
    const idleCard = stationCards.find(c => c.textContent.includes('vid-idle-1'));
    assert.ok(liveCard, 'live station card rendered');
    assert.ok(idleCard, 'idle station card rendered');
    assert.match(liveCard.textContent, /LIVE · Board·storyboard-director#c714/);
    assert.doesNotMatch(idleCard.textContent, /LIVE/);

    // Trigger hover card on live agent pin and verify LIVE · worker chip appears
    const livePin = container.findAll(n => n.classList?.contains('st-pin') && n.dataset?.agentId === 'vid-live-1')[0];
    assert.ok(livePin, 'live agent pin rendered');
    assert.match(livePin.textContent, /LIVE/);
    livePin.dispatch('mouseenter');
    const hoverCard = container.findAll(n => n.classList?.contains('st-hover-card'))[0];
    assert.ok(hoverCard && !hoverCard.hidden, 'hover card shown on mouseenter');
    assert.match(hoverCard.textContent, /LIVE · Board·storyboard-director#c714/);
  } finally {
    destroyStudio(container);
  }
});

test('Studio video-line H7: two live tasks in the same stage strictly show their own LIVE x1 worker without cross-mixing', () => {
  const { container } = makeFakeDoc();
  const nowSec = 1_800_100_000;
  const tasks = [
    {
      id: 'vid-a',
      project: 'video-studio',
      title: 'Film A Storyboard',
      state: 'running',
      priority: 1,
      stage: 'storyboard',
      live_state: 'live',
      live_stage: 'storyboard',
      live_worker: 'Board·storyboard-director#c714',
      live_seen_at: nowSec - 10,
      last_at: nowSec - 120,
    },
    {
      id: 'vid-b',
      project: 'video-studio',
      title: 'Film B Storyboard',
      state: 'running',
      priority: 1,
      stage: 'storyboard',
      live_state: 'live',
      live_stage: 'storyboard',
      live_worker: 'Board·storyboard-director#a902',
      live_seen_at: nowSec - 10,
      last_at: nowSec - 130,
    },
  ];
  const senseData = {
    stale_sensor: false,
    last_sense_at: nowSec - 5,
    active_workers: [
      {
        worktree: 'Board·storyboard-director#c714',
        project: 'video-studio',
        agent: 'codex',
        stage: 'storyboard',
        task_id: 'vid-a',
        role: 'collab_bot',
        label: 'Board',
      },
      {
        worktree: 'Board·storyboard-director#a902',
        project: 'video-studio',
        agent: 'codex',
        stage: 'storyboard',
        task_id: 'vid-b',
        role: 'collab_bot',
        label: 'Board',
      },
    ],
    active_bots: [],
  };

  renderStudio(
    container,
    tasks,
    {
      senseData,
      pipelines: [SW_BP, VIDEO_BP],
      projectBindings: { 'video-studio': 'video-line' },
      pipelineId: 'video-line',
    },
    {},
    nowSec,
  );

  try {
    const cards = container.findAll(n => n.classList?.contains('st-station'));
    const cardA = cards.find(c => c.textContent.includes('vid-a'));
    const cardB = cards.find(c => c.textContent.includes('vid-b'));
    assert.ok(cardA && cardB, 'both same-stage station cards rendered');
    assert.match(cardA.textContent, /LIVE · Board·storyboard-director#c714/);
    assert.doesNotMatch(cardA.textContent, /LIVE ×2|a902/);
    assert.match(cardB.textContent, /LIVE · Board·storyboard-director#a902/);
    assert.doesNotMatch(cardB.textContent, /LIVE ×2|c714/);

    const pinA = container.findAll(n => n.classList?.contains('st-pin') && n.dataset?.agentId === 'vid-a')[0];
    assert.ok(pinA, 'pin for vid-a rendered');
    assert.doesNotMatch(pinA.textContent, /×2/);
    pinA.dispatch('mouseenter');
    const hoverCard = container.findAll(n => n.classList?.contains('st-hover-card'))[0];
    assert.ok(hoverCard && !hoverCard.hidden, 'hover card shown for vid-a');
    assert.match(hoverCard.textContent, /LIVE · Board·storyboard-director#c714/);
    assert.doesNotMatch(hoverCard.textContent, /a902/);
  } finally {
    destroyStudio(container);
  }
});

test('Office World: collab_bot excluded from commanderBots, desks/stations light up without untracked noise', () => {
  const senseData = {
    stale_sensor: false,
    last_sense_at: 1000,
    active_workers: [
      { worktree: 'Board·storyboard-director#c714', project: 'video-studio', stage: 'storyboard', task_id: 'vid-1', role: 'collab_bot', label: 'Board' },
      { worktree: 'Board·storyboard-director#a902', project: 'video-studio', stage: 'storyboard', task_id: 'vid-2', role: 'collab_bot', label: 'Board' },
      { worktree: 'researcher', project: 'video-studio', stage: 'brief', task_id: '', role: 'collab_bot' },
    ],
    active_bots: [
      { name: 'storyboard-director', project: 'video-studio', role: 'collab_bot', stage: 'storyboard', label: 'Board' },
      { name: 'researcher', project: 'video-studio', role: 'collab_bot', stage: 'brief' },
      { name: 'studio-lead', project: 'video-studio', role: 'project_bot' },
    ],
  };
  const tasks = [
    { id: 'vid-1', project: 'video-studio', title: 'Film A', state: 'running', stage: 'storyboard', live_state: 'live', live_stage: 'storyboard', live_worker: 'Board·storyboard-director#c714' },
    { id: 'vid-2', project: 'video-studio', title: 'Film B', state: 'running', stage: 'storyboard', live_state: 'live', live_stage: 'storyboard', live_worker: 'Board·storyboard-director#a902' },
  ];

  // 1) video-line view
  const simVid = createOfficeSim({ blueprint: VIDEO_BP, projects: ['video-studio'], rng: createSeededRng(77) });
  simVid.syncWorldData({ blueprint: VIDEO_BP, projects: ['video-studio'], tasks, senseData });
  for (let i = 0; i < 30; i += 1) simVid.step(1000 / 60);

  // collab_bot must NOT appear in commanderBots; project_bot studio-lead may still appear once
  assert.deepEqual(simVid.state.commanderBots.map(b => b.name), ['studio-lead']);
  // Zero untracked synthetic tasks when video-line has worktree_roles: false
  const allVidRoomTasks = Object.values(simVid.state.roomMetrics).flatMap(m => m.tasks || []);
  assert.equal(allVidRoomTasks.filter(t => t._untrackedLive).length, 0);
  // Storyboard project desk lights up with 2 live tasks and 2 typing parallel seats
  const vidRoom = simVid.state.roomMetrics['project:storyboard:video-studio'];
  assert.ok(vidRoom, 'video-studio storyboard room exists in video-line');
  assert.equal(vidRoom.liveCount, 2);
  const vidTyping = simVid.state.agents.filter(
    a => a.homeRoomId === 'project:storyboard:video-studio' && a.mode === 'work' && a.pose === 'sit_type',
  );
  assert.equal(vidTyping.length, 2, '2 parallel seats typing in storyboard pod');

  // 2) default software-factory view (company-wide floor)
  const simSw = createOfficeSim({ blueprint: SW_BP, projects: ['video-studio'], rng: createSeededRng(88) });
  simSw.syncWorldData({ blueprint: SW_BP, projects: ['video-studio'], tasks, senseData });
  for (let i = 0; i < 30; i += 1) simSw.step(1000 / 60);

  assert.deepEqual(simSw.state.commanderBots.map(b => b.name), ['studio-lead']);
  const allSwRoomTasks = Object.values(simSw.state.roomMetrics).flatMap(m => m.tasks || []);
  assert.equal(allSwRoomTasks.filter(t => t._untrackedLive).length, 0, 'unmatched collab_bot emits zero untracked tasks even on software-factory');
  const swRoom = simSw.state.roomMetrics['project:dev:video-studio'];
  assert.ok(swRoom, 'video-studio open-plan desk exists in software-factory view');
  assert.equal(swRoom.liveCount, 2);
  const swTyping = simSw.state.agents.filter(
    a => a.homeRoomId === 'project:dev:video-studio' && a.mode === 'work' && a.pose === 'sit_type',
  );
  assert.equal(swTyping.length, 2, '2 parallel seats typing in software-factory open-plan desk');
});

test('app.js renderSenseBar includes active_bots label or stage in tooltip', () => {
  const appSrc = readFileSync(new URL('../../../src/tt/ui/static/app.js', import.meta.url), 'utf8');
  assert.match(appSrc, /b\.label\|\|b\.stage/);
});
