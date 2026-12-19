import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  STAGE_W,
  DEFAULT_SOFTWARE_BLUEPRINT,
  STUDIO_DEFAULT_SOFTWARE_BLUEPRINT,
  BUILTIN_BLUEPRINTS,
  computePipelineGeometry,
  isDispatcherSignalActive,
  bayIndexForStage,
  classifyShelfForTask,
  computeStageLayout,
  computeShelfLayout,
  inferWorkerStage,
} from '../../../src/tt/ui/static/studio-scene.js';
import {
  classifyStage,
  getBlueprintStageActions,
  buildBlueprintPayload,
  renderStudio,
  destroyStudio,
} from '../../../src/tt/ui/static/studio.js';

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
        contains(c) {
          return self._className.split(/\s+/).includes(c);
        },
      };
    }
    get className() { return this._className; }
    set className(v) { this._className = String(v || ''); }
    get textContent() {
      return this.children.length
        ? this.children.map(c => c.textContent).join('')
        : this._text;
    }
    set textContent(v) {
      this._text = String(v ?? '');
      this.children = [];
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        this.children.push(typeof n === 'string' ? new FakeNode('#text', n) : n);
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === 'class') this._className = String(v);
    }
    getAttribute(k) { return this.attrs[k] ?? null; }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
    removeEventListener(name, fn) {
      this.listeners[name] = (this.listeners[name] || []).filter(f => f !== fn);
    }
    click() {
      for (const fn of this.listeners.click || []) fn({ preventDefault() {}, stopPropagation() {}, target: this });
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
  const container = new FakeNode('section');
  return { doc, container };
}

test('PR-D1 studio-scene: 7-stage software-factory geometry sums to 480 with zero shelf/bot overlap across 1..8 projects & 8-stage cap', () => {
  const geom7 = computePipelineGeometry(STUDIO_DEFAULT_SOFTWARE_BLUEPRINT);
  assert.equal(geom7.stageCount, 7);
  assert.equal(geom7.isGoldenSoftware, true);
  assert.equal(geom7.isGoldenSoftware7, true);
  assert.equal(geom7.isGoldenSoftware6, false);
  assert.deepEqual(
    geom7.stages.map(s => s.key),
    ['dispatch', 'spec', 'dev', 'test', 'review', 'deploy', 'done'],
  );
  assert.deepEqual(
    geom7.bays.map(b => `${b.code} ${b.label}`),
    ['01 總指揮派工', '02 指揮官室', '03 專案開發線', '04 測試台', '05 審查關', '06 SRE 部署', '07 出貨口'],
  );
  assert.equal(geom7.shelves.length, 6);
  assert.equal(geom7.shelves[0].label, '待派工貨架');
  assert.equal(geom7.bayRects.reduce((sum, r) => sum + r.w, 0), STAGE_W);

  // Zero 2D overlap between shelves and agents across 1..8 visible projects
  for (let pCount = 1; pCount <= 8; pCount += 1) {
    const projects = Array.from({ length: pCount }, (_, i) => `proj${i + 1}`);
    const layout = computeStageLayout([], { projects, blueprint: STUDIO_DEFAULT_SOFTWARE_BLUEPRINT });
    const shelves = computeShelfLayout([], [], { projects, layout, blueprint: STUDIO_DEFAULT_SOFTWARE_BLUEPRINT });
    for (const agent of layout.agents) {
      assert.ok(agent.x >= 0 && agent.x + agent.w <= STAGE_W, `p=${pCount} agent ${agent.id} within stage bounds`);
      for (const sh of shelves) {
        const horizOverlap = agent.x < sh.x + sh.w && agent.x + agent.w > sh.x;
        const vertOverlap = agent.y < sh.y + sh.h && agent.y + agent.h > sh.y;
        assert.equal(
          horizOverlap && vertOverlap,
          false,
          `p=${pCount}: agent ${agent.id} (${agent.x}..${agent.x + agent.w}) overlaps shelf ${sh.key} (${sh.x}..${sh.x + sh.w})`,
        );
      }
    }
    const devAgents = layout.agents.filter(a => a.bayIndex === 2);
    assert.equal(devAgents.length, pCount);
    for (let i = 0; i < devAgents.length; i += 1) {
      for (let j = i + 1; j < devAgents.length; j += 1) {
        const a = devAgents[i];
        const b = devAgents[j];
        if (a.row !== b.row) continue;
        assert.equal(a.x < b.x + b.w && a.x + a.w > b.x, false, `p=${pCount}: dev bots ${a.id} & ${b.id} overlap`);
      }
    }
  }

  // PR-D2: BUILTIN_BLUEPRINTS['software-factory'] is unified with STUDIO_DEFAULT_SOFTWARE_BLUEPRINT (canonical 7-stage),
  // while legacy DEFAULT_SOFTWARE_BLUEPRINT keeps 6-stage golden baseline for 6-bay pixel-parity tests.
  assert.equal(BUILTIN_BLUEPRINTS['software-factory'], STUDIO_DEFAULT_SOFTWARE_BLUEPRINT);
  assert.equal(BUILTIN_BLUEPRINTS['software-factory'].stages.length, 7);
  assert.deepEqual(
    BUILTIN_BLUEPRINTS['software-factory'].stages.map(s => s.key),
    ['dispatch', 'spec', 'dev', 'test', 'review', 'deploy', 'done'],
  );
  assert.equal(DEFAULT_SOFTWARE_BLUEPRINT.stages.length, 6);

  // PR-D2 Advisory 1: stale_sensor MUST suppress sensor-only LIVE indicator in Studio
  assert.equal(
    isDispatcherSignalActive({
      stale_sensor: true,
      dispatcher_status: { active: true, bot_working: true },
      active_bots: [{ name: 'disp', role: 'dispatcher' }],
    }),
    false,
  );
  assert.equal(
    isDispatcherSignalActive({
      stale_sensor: true,
      dispatcher_status: { active: true, bot_working: true },
    }, [{ id: 'T-DISP-LIVE' }]),
    true,
  );

  // 7-stage & 8-stage custom blueprints pass buildBlueprintPayload; 9-stage rejected
  const mkCustom = count => {
    const work = Array.from({ length: count - 1 }, (_, i) => ({
      key: `step_${i + 1}`,
      label: `工作站${i + 1}`,
      short_label: `站${i + 1}`,
      room: i === 0 ? 'exec_suite' : i === 1 ? 'multi_desk' : 'studio_lab',
      staffing: i === 1 ? 'per_project' : 'singleton',
      state_hint: 'running',
      shelf_label: `待站${i + 1}貨架`,
      short_shelf_label: `待站${i + 1}`,
      keywords: [],
    }));
    work.push({
      key: 'finish',
      label: '終點交付',
      short_label: '交付',
      room: 'publish_gate',
      staffing: 'terminal',
      state_hint: 'closed',
      shelf_label: '',
      short_shelf_label: '',
      keywords: [],
    });
    return { id: `custom-${count}`, name: `自訂${count}站`, theme: 'factory', stages: work };
  };
  for (const n of [7, 8]) {
    const built = buildBlueprintPayload(mkCustom(n));
    assert.equal(built.ok, true, `${n}-stage custom blueprint should pass: ${built.errors.join('; ')}`);
    const customGeom = computePipelineGeometry(built.payload);
    assert.equal(customGeom.stageCount, n);
    assert.equal(customGeom.bayRects.reduce((s, r) => s + r.w, 0), STAGE_W);
  }
  const tooMany = buildBlueprintPayload(mkCustom(9));
  assert.equal(tooMany.ok, false);
  assert.ok(tooMany.errors.some(e => e.includes('3') && e.includes('8')));
});

test('PR-D1 studio: dispatch/triage/assign routing, actions & 100% backward compatibility with legacy spec/dev tasks', () => {
  const geom7 = computePipelineGeometry(STUDIO_DEFAULT_SOFTWARE_BLUEPRINT);

  // Explicit dispatch & aliases triage / assign route to Bay 0 / Shelf 0
  for (const rawStage of ['dispatch', 'triage', 'assign']) {
    const task = { id: `t-${rawStage}`, project: 'alpha', state: 'running', stage: rawStage, segment: 'spec' };
    assert.equal(classifyStage(task), 'dispatch');
    assert.equal(bayIndexForStage(task, 'dispatch', geom7), 0);
    assert.equal(classifyShelfForTask({ ...task, state: 'ready' }, 'queue', geom7), 0);
  }
  assert.equal(inferWorkerStage('alpha-triage-1'), 'dispatch');
  assert.equal(inferWorkerStage('alpha-dispatch-intake'), 'dispatch');
  assert.equal(inferWorkerStage('alpha-assign-router'), 'dispatch');

  // Legacy tasks without stage='dispatch' keep exact spec/dev/test/review/deploy/done placement
  const legacySpec = { id: 'leg-spec', project: 'alpha', state: 'running', segment: 'spec', next_action: '拆解規格藍圖' };
  assert.equal(classifyStage(legacySpec), 'spec');
  assert.equal(bayIndexForStage(legacySpec, 'spec', geom7), 1);
  assert.equal(classifyShelfForTask({ ...legacySpec, state: 'ready' }, 'queue', geom7), 1);

  const legacyDev = { id: 'leg-dev', project: 'alpha', state: 'ready', segment: 'dev', next_action: '可隨時派工' };
  assert.equal(classifyShelfForTask(legacyDev, 'queue', geom7), 2);
  assert.equal(bayIndexForStage({ ...legacyDev, state: 'running' }, 'dev', geom7), 2);
  assert.equal(bayIndexForStage({ id: 't-rev', project: 'alpha', state: 'review', segment: 'ship' }, 'review', geom7), 4);
  assert.equal(bayIndexForStage({ id: 't-dep', project: 'alpha', state: 'running', stage: 'deploy', segment: 'ship' }, 'deploy', geom7), 5);
  assert.equal(bayIndexForStage({ id: 't-done', project: 'alpha', state: 'closed' }, 'done', geom7), 6);

  // Next stage action from dispatch advances to spec (指揮官室)
  const actions = getBlueprintStageActions(
    { id: 't-d1', project: 'alpha', state: 'running', stage: 'dispatch', segment: 'spec' },
    'dispatch',
    geom7,
  );
  assert.ok(actions.nextAction);
  assert.equal(actions.nextAction.stage, 'spec');
  assert.equal(actions.nextAction.fromStage, 'dispatch');
  assert.equal(actions.nextAction.label, '送往指揮官室');
});

test('PR-D1 studio (#D12 Zero Fake Animation): 01 dispatch bay activates strictly on real signals and renders dynamic dispatcher_label', () => {
  const now = 1_800_000_000;
  const idleTasks = [
    { id: 'alpha-1', project: 'alpha', title: '既有開發項', state: 'running', priority: 1, segment: 'dev', last_at: now - 60, next_action: '實作核心' },
  ];

  // 1) Idle (no dispatcher_status.active, no dispatcher active_bot, no dispatch task) + fallback label '總指揮'
  {
    const { container } = makeFakeDoc('bauhaus-light');
    const root = renderStudio(container, idleTasks, {
      senseData: {
        active_workers: [],
        active_bots: [{ name: 'proj-coord', role: 'project_bot', project: 'alpha' }],
        dispatcher_status: { active: false, bot_working: false, bot_name: '', active_dispatch_tasks: [], recent_dispatches: [] },
        dispatcher_name: '',
        dispatcher_label: '總指揮',
      },
    }, {}, now);
    const bayHeads = root.findAll(n => n.dataset && n.dataset.bayKey);
    assert.deepEqual(
      bayHeads.map(n => n.dataset.bayKey),
      ['dispatch', 'spec', 'dev', 'test', 'review', 'deploy', 'done'],
    );
    const dispBay = bayHeads[0];
    assert.equal(dispBay.dataset.dispatcherLabel, '總指揮');
    assert.equal(dispBay.dataset.dispatcherActive, 'false');
    assert.ok(dispBay.className.includes('is-quiet'));
    assert.equal(dispBay.className.includes('is-working'), false);
    assert.ok(dispBay.textContent.includes('01') && dispBay.textContent.includes('總指揮派工'));

    const dispPin = root.findAll(n => n.dataset && n.dataset.role === 'dispatcher')[0];
    assert.ok(dispPin);
    assert.ok(dispPin.className.includes('is-standby'), 'idle dispatcher pin MUST stay standby');
    assert.ok(dispPin.textContent.includes('總指揮') && dispPin.textContent.includes('待命'));
    destroyStudio(container);
  }

  // 2) Real signal #1: dispatcher_status.active === true + dynamic dispatcherLabel 'Nova 總指揮' (dark theme)
  {
    const { container } = makeFakeDoc('bauhaus-dark');
    const senseData = {
      active_workers: [],
      active_bots: [],
      dispatcher_status: {
        active: true,
        bot_working: true,
        bot_name: 'bot:nova',
        active_dispatch_tasks: [],
        recent_dispatches: [{ id: 'm1', from_agent: 'bot:nova', to_agent: 'bot:alpha', project: 'alpha', status: 'pending', created_at: now - 5 }],
      },
      dispatcher_name: 'Nova',
      dispatcher_label: 'Nova 總指揮',
    };
    assert.equal(isDispatcherSignalActive(senseData), true);
    const root = renderStudio(container, idleTasks, {
      dispatcherName: 'Nova',
      dispatcherLabel: 'Nova 總指揮',
      senseData,
    }, {}, now);
    const dispBay = root.findAll(n => n.dataset && n.dataset.bayKey === 'dispatch')[0];
    assert.equal(dispBay.dataset.dispatcherLabel, 'Nova 總指揮');
    assert.equal(dispBay.dataset.dispatcherActive, 'true');
    assert.ok(dispBay.className.includes('is-working'));
    assert.equal(dispBay.className.includes('is-quiet'), false);
    assert.ok(dispBay.textContent.includes('Nova 總指揮派工'));

    const dispPin = root.findAll(n => n.dataset && n.dataset.role === 'dispatcher')[0];
    assert.ok(dispPin && !dispPin.className.includes('is-standby'));
    assert.ok(dispPin.className.includes('is-working'));
    assert.ok(dispPin.textContent.includes('Nova 總指揮') && dispPin.textContent.includes('LIVE'));

    // Hover card exposes only metadata (never secrets/body)
    (dispPin.listeners.mouseenter || []).forEach(fn => fn());
    const hoverCard = root.findAll(n => n.className.includes('st-hover-card'))[0];
    assert.ok(hoverCard && !hoverCard.hidden);
    assert.ok(hoverCard.textContent.includes('Nova 總指揮'));
    assert.ok(hoverCard.textContent.includes('近期派工 1 筆'));
    destroyStudio(container);
  }

  // 3) Real signal #2: active_bots entry with role === 'dispatcher'
  {
    const { container } = makeFakeDoc('bauhaus-light');
    const senseData = {
      active_workers: [],
      active_bots: [{ name: 'lead-dispatcher', role: 'dispatcher', project: '' }],
      dispatcher_status: { active: false, bot_working: false, bot_name: '', active_dispatch_tasks: [], recent_dispatches: [] },
      dispatcher_name: '',
      dispatcher_label: '總指揮',
    };
    assert.equal(isDispatcherSignalActive(senseData), true);
    const root = renderStudio(container, idleTasks, { senseData }, {}, now);
    const dispBay = root.findAll(n => n.dataset && n.dataset.bayKey === 'dispatch')[0];
    assert.equal(dispBay.dataset.dispatcherActive, 'true');
    assert.ok(dispBay.className.includes('is-working'));
    destroyStudio(container);
  }

  // 4) Real signal #3: active task in stage === 'dispatch'
  {
    const { container } = makeFakeDoc('bauhaus-light');
    const tasksWithDispatch = [
      ...idleTasks,
      { id: 'alpha-disp-1', project: 'alpha', title: '跨專案需求受理分派', state: 'running', stage: 'dispatch', segment: 'spec', priority: 0, last_at: now - 20, next_action: '分派至開發線' },
    ];
    const root = renderStudio(container, tasksWithDispatch, { senseData: null }, {}, now);
    const dispBay = root.findAll(n => n.dataset && n.dataset.bayKey === 'dispatch')[0];
    assert.equal(dispBay.dataset.dispatcherActive, 'true');
    assert.ok(dispBay.className.includes('is-working'));
    const dispCard = root.findAll(n => n.className.startsWith('st-station ') && n.dataset.id === 'alpha-disp-1')[0];
    assert.ok(dispCard && dispCard.dataset.stage === 'dispatch');
    const steps = dispCard.findAll(n => n.className === 'st-step-lbl').map(n => n.textContent);
    assert.deepEqual(steps, ['派工', '規劃', '開發', '測試', '審查', '部署', '交付']);
    destroyStudio(container);
  }
});

test('PR-D1/PR-D2 app.js: stage badges/labels/filters recognize dispatch + aliases, Office gets native 7-stage pipelines & senseSig strips volatile age_text', () => {
  const appJs = readFileSync(new URL('../../../src/tt/ui/static/app.js', import.meta.url), 'utf8');

  const sliceFn = (startMarker, endMarker) => {
    const s = appJs.indexOf(startMarker);
    assert.ok(s >= 0, `missing marker ${startMarker}`);
    const e = appJs.indexOf(endMarker, s);
    assert.ok(e > s, `missing end marker ${endMarker}`);
    return appJs.slice(s, e);
  };

  // Extract pure stage helpers directly from app.js and execute them
  const stageBlock = sliceFn('const STAGE_ALIASES=', 'const STALL_REASON_ZH=');
  const helpers = new Function(`${stageBlock}\nreturn { STAGE_ALIASES, stageNames, normalizeStage, taskStageKey, stageLabelZh };`)();

  assert.equal(helpers.stageNames.dispatch, '派工');
  assert.equal(helpers.normalizeStage('dispatch'), 'dispatch');
  assert.equal(helpers.normalizeStage('triage'), 'dispatch');
  assert.equal(helpers.normalizeStage('assign'), 'dispatch');
  assert.equal(helpers.normalizeStage('sre'), 'deploy');
  assert.equal(helpers.normalizeStage('ship'), 'deploy');
  assert.equal(helpers.stageLabelZh('dispatch'), '派工');
  assert.equal(helpers.stageLabelZh('triage'), '派工');
  assert.equal(helpers.stageLabelZh('assign'), '派工');
  assert.equal(helpers.stageLabelZh('spec'), '規劃');
  assert.equal(helpers.stageLabelZh('dev'), '開發');
  assert.equal(helpers.stageLabelZh('test'), '測試');
  assert.equal(helpers.stageLabelZh('review'), '審查');
  assert.equal(helpers.stageLabelZh('deploy'), '部署');
  assert.equal(helpers.stageLabelZh('done'), '交付');

  // taskStageKey preserves 100% backward compatibility with legacy segment-only tasks
  assert.equal(helpers.taskStageKey({ state: 'running', stage: 'dispatch', segment: 'spec' }), 'dispatch');
  assert.equal(helpers.taskStageKey({ state: 'ready', stage: 'triage', segment: 'spec' }), 'dispatch');
  assert.equal(helpers.taskStageKey({ state: 'running', segment: 'spec' }), 'spec');
  assert.equal(helpers.taskStageKey({ state: 'running', segment: 'dev' }), 'dev');
  assert.equal(helpers.taskStageKey({ state: 'review', segment: 'ship' }), 'review');
  assert.equal(helpers.taskStageKey({ state: 'running', stage: 'deploy', segment: 'ship' }), 'deploy');
  assert.equal(helpers.taskStageKey({ state: 'closed', segment: 'dev' }), 'done');

  // PR-D2: temporary Option (A) Office compat bridge is removed; Office natively receives pipelinesData.pipelines + dispatcherLabel
  assert.equal(appJs.includes('officeCompatPipelines'), false, 'temporary Option (A) compat bridge must be removed in PR-D2');
  const drawOfficeBlock = sliceFn('function drawOffice(', 'function ensureRpgCss(');
  assert.ok(drawOfficeBlock.includes('pipelines:pipelinesData.pipelines,'));
  assert.ok(drawOfficeBlock.includes('dispatcherName:pipelinesData.dispatcher_name||senseData?.dispatcher_name'));
  assert.ok(drawOfficeBlock.includes('dispatcherLabel:pipelinesData.dispatcher_label||senseData?.dispatcher_label'));

  // PR-D2 Advisory 2: loadSense redraw fingerprint excludes volatile active_bots[].age_text & reacts to stale_sensor
  const fpBlock = sliceFn('const VOLATILE_KEY=', 'const LIVE_REDRAW_MAX_AGE_MS=');
  const loadSenseBlock = sliceFn('async function loadSense(', 'async function runSenseNow(');
  assert.ok(loadSenseBlock.includes('dataFingerprint('), 'loadSense senseSig must reuse dataFingerprint');
  const { dataFingerprint } = new Function(`${fpBlock}\nreturn { dataFingerprint };`)();
  const senseSig = (s) => dataFingerprint({
    active_workers: s?.active_workers || [],
    active_bots: s?.active_bots || [],
    stale_sensor: Boolean(s?.stale_sensor),
    dispatcher_status: s?.dispatcher_status || null,
    dispatcher_label: s?.dispatcher_label || '',
  });
  const s1 = {
    stale_sensor: false,
    active_workers: [{ name: 'w1', state: 'active', age_text: '12s' }],
    active_bots: [{ name: 'bot-a', role: 'dispatcher', age_text: '12s' }],
    dispatcher_status: { active: true, bot_working: true },
    dispatcher_label: 'Nova 總指揮',
  };
  const s2 = {
    ...s1,
    active_workers: [{ name: 'w1', state: 'active', age_text: '48s' }],
    active_bots: [{ name: 'bot-a', role: 'dispatcher', age_text: '48s' }],
  };
  assert.equal(senseSig(s1), senseSig(s2), 'volatile age_text tick must not trigger redundant redraws');
  assert.notEqual(senseSig(s1), senseSig({ ...s1, stale_sensor: true }), 'stale_sensor flip must trigger redraw');

  // Verify app.js wires stage filter chips, stage badges, detail drawer stage row, and Studio dispatcherLabel
  assert.ok(appJs.includes("['stage','階段',stageList]"));
  assert.ok(appJs.includes("'stage-badge is-'+stKey"));
  assert.ok(appJs.includes("'階段':stageLabelZh(taskStageKey(t))"));
  assert.ok(appJs.includes('dispatcherLabel:pipelinesData.dispatcher_label||senseData?.dispatcher_label'));
});
