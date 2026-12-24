// Office World: what every NPC shows must be what the live snapshot says (zero fabricated live state).
// Run directly: node --test tests/ui/js/test_office_npc_live_truth.mjs
//
// The rule under test, one line per source of truth:
//   - sensor fresh (senseData present, stale_sensor !== true): a task types only when the sensor says it is live;
//     an in-progress task nobody is on leaves its NPC idle, and the ledger counters keep counting it;
//   - sensor quiet (it reported before, its last reading is too old): its worker and bot lists are dropped and
//     only a claim sighted after its last word still animates; in-progress alone does not;
//   - no sensing at all (it never reported): the ledger state drives the NPC, as on any install without a sensor;
//   - a task the sensor says nothing about (no live_state field) follows the ledger.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { BUILTIN_BLUEPRINTS } from '../../../src/tt/ui/static/studio-scene.js';
import {
  createSeededRng,
  createOfficeSim,
  isSenseFresh,
  isTaskLiveNow,
  senseQuietSince,
} from '../../../src/tt/ui/static/office/office-sim.js';
import { SENSE_STALE_SEC, withClientSenseAge } from '../../../src/tt/ui/static/live.js';

const BP = BUILTIN_BLUEPRINTS['software-factory'];
const FRESH = Object.freeze({ stale_sensor: false, last_sense_at: 1000, active_workers: [], active_bots: [] });

function makeSim(projects = ['alpha', 'beta'], seed = 4242) {
  return createOfficeSim({ blueprint: BP, projects, rng: createSeededRng(seed) });
}
function sync(sim, tasks, senseData, projects = ['alpha', 'beta']) {
  sim.syncWorldData({ blueprint: BP, projects, tasks, senseData });
}
function run(sim, ticks, dt = 1000 / 60) {
  for (let i = 0; i < ticks; i += 1) sim.step(dt);
}
const agentOf = (sim, id) => sim.state.agents.find((a) => a.id === id);
const bubbleOf = (a) => (typeof a.speechBubble === 'object' ? (a.speechBubble?.text || '') : (a.speechBubble || ''));
const isTyping = (a) => a.mode === 'work' && a.pose === 'sit_type';

test('live truth helpers: fresh sensor and per-task liveness', () => {
  assert.equal(isSenseFresh(null), false);
  assert.equal(isSenseFresh({}), true, 'a sense object without the flag counts as fresh (same rule the dispatcher uses)');
  assert.equal(isSenseFresh({ stale_sensor: true }), false);
  assert.equal(isSenseFresh({ stale_sensor: false }), true);

  const running = (extra) => ({ id: 'T', state: 'running', ...extra });
  assert.equal(isTaskLiveNow(running({ live_state: 'live' }), true), true);
  assert.equal(isTaskLiveNow(running({ live_state: 'idle' }), true), false, 'fresh sensor: nobody is on it');
  assert.equal(isTaskLiveNow(running({ live_state: 'stalled' }), true), false);
  assert.equal(isTaskLiveNow(running({ live_state: 'idle' }), false), true, 'no fresh sensor: the ledger decides');
  assert.equal(isTaskLiveNow(running({}), true), true, 'no live_state field: the ledger decides');
  assert.equal(isTaskLiveNow({ id: '__live__:w', state: 'running', _untrackedLive: true }, true), true);

  assert.equal(senseQuietSince(null), null);
  assert.equal(senseQuietSince({ stale_sensor: true, last_sense_at: null }), null, 'never reported is not quiet');
  assert.equal(senseQuietSince({ stale_sensor: false, last_sense_at: 500 }), null);
  assert.equal(senseQuietSince({ stale_sensor: true, last_sense_at: 500 }), 500);
  assert.equal(isTaskLiveNow(running({ live_state: 'idle' }), false, 500), false, 'quiet sensor: in progress is not live');
  assert.equal(isTaskLiveNow(running({ live_state: 'live', live_seen_at: 500 }), false, 500), false);
  assert.equal(isTaskLiveNow(running({ live_state: 'live', live_seen_at: 501 }), false, 500), true, 'sighted after the last reading');
  assert.equal(isTaskLiveNow(running({ live_state: 'live' }), false, 500), true, 'an undated claim is not the sensor\'s');
  assert.equal(isTaskLiveNow(running({}), false, 500), true, 'no live_state field: the ledger decides');
});

test('dev NPC: types only for a live task; a running task whose worker left goes idle while the ledger still counts it', () => {
  const sim = makeSim();
  const dev = () => agentOf(sim, 'agent:project:dev:alpha');
  const task = (live) => ({
    id: 'T-1', project: 'alpha', title: '核心模組', state: 'running', stage: 'dev',
    live_state: live, live_worker: live === 'live' ? 'alpha-dev-1' : null, stall_reason: 'none',
  });

  sync(sim, [task('live')], { ...FRESH, active_workers: [{ worktree: 'alpha-dev-1', project: 'alpha', stage: 'dev' }] });
  run(sim, 30);
  assert.equal(isTyping(dev()), true, 'live worker -> typing at the desk');
  assert.equal(dev().taskId, 'T-1');
  assert.equal(dev().activity, 'work');

  // working -> idle: the worker stopped, the ledger still says running
  sync(sim, [task('idle')], FRESH);
  run(sim, 5);
  const m = sim.state.roomMetrics['project:dev:alpha'];
  assert.equal(m.activeCount, 1, 'the ledger counter keeps the in-progress task');
  assert.equal(m.liveCount, 0, 'nobody is live in the pod');
  assert.equal(dev().pose === 'sit_type', false, 'no typing animation without a live worker');
  assert.equal(dev().activity === 'work', false);
  assert.equal(dev().taskId, null, 'the old task is released');
  assert.equal(dev().taskTitle, '');
  assert.equal(bubbleOf(dev()), '', 'the old bubble is cleared');
  assert.match(dev().activityLabel, /待接手/);

  // ...and the NPC drifts back to its idle routine instead of sitting on the task
  run(sim, 400);
  assert.ok(['lounge', 'to_lounge'].includes(dev().mode), `idle NPC heads for the lounge (mode=${dev().mode})`);

  // idle -> working again: the worker is back
  sync(sim, [task('live')], { ...FRESH, active_workers: [{ worktree: 'alpha-dev-1', project: 'alpha', stage: 'dev' }] });
  run(sim, 900);
  assert.equal(isTyping(dev()), true, 'a returning live worker brings the NPC back to the desk');
  assert.equal(dev().taskId, 'T-1');
});

test('stalled task (no_active_worker): alert, never a typing animation', () => {
  const sim = makeSim();
  sync(sim, [{
    id: 'T-2', project: 'alpha', title: '卡住的任務', state: 'running', stage: 'dev',
    live_state: 'stalled', stall_reason: 'no_active_worker',
  }], FRESH);
  run(sim, 5);
  const dev = agentOf(sim, 'agent:project:dev:alpha');
  const m = sim.state.roomMetrics['project:dev:alpha'];
  assert.equal(dev.pose === 'sit_type', false);
  assert.equal(m.alertCount, 1);
  assert.equal(m.activeCount, 0, 'stalled task without a live worker is not counted in active working');
  assert.equal(m.blockedCount, 1, 'stalled task without a live worker counts in blocked');
  assert.equal(m.liveCount, 0);
});

test('review NPC and commander follow the same rule; a live task takes the seat before a parked one', () => {
  const sim = makeSim();
  sync(sim, [
    { id: 'R-1', project: 'alpha', title: '待審', state: 'review', stage: 'review', live_state: 'idle' },
    { id: 'S-1', project: 'alpha', title: '規劃甲', state: 'running', stage: 'spec', live_state: 'idle' },
    { id: 'S-2', project: 'beta', title: '規劃乙', state: 'running', stage: 'spec', live_state: 'live', live_worker: 'beta-spec' },
  ], FRESH);
  run(sim, 20);
  const architect = agentOf(sim, 'agent:dept:review');
  const cmd = agentOf(sim, 'agent:dept:spec');
  assert.equal(architect.pose === 'sit_type', false, 'a review task nobody is reviewing does not animate the architect');
  assert.equal(sim.state.roomMetrics['dept:review'].activeCount, 1);
  assert.equal(isTyping(cmd), true);
  assert.equal(cmd.taskId, 'S-2', 'the live spec task is the one on the commander desk');

  sync(sim, [
    { id: 'R-1', project: 'alpha', title: '待審', state: 'review', stage: 'review', live_state: 'live', live_stage: 'review', live_worker: 'alpha-rev-1' },
  ], FRESH);
  run(sim, 900);
  assert.equal(isTyping(agentOf(sim, 'agent:dept:review')), true, 'a live reviewer animates the architect');
  assert.equal(agentOf(sim, 'agent:dept:spec').pose === 'sit_type', false, 'the commander lost its live task');
});

test('chief dispatcher: an open dispatch task alone does not animate it while the fresh sensor says the bot is idle', () => {
  const sim = makeSim();
  const disp = () => agentOf(sim, 'agent:dept:dispatch');
  const idleBot = { ...FRESH, dispatcher_status: { active: true, bot_working: false, recent_dispatches: [] } };
  sync(sim, [{ id: 'D-1', project: 'alpha', title: '分流', state: 'running', stage: 'dispatch', live_state: 'idle' }], idleBot);
  run(sim, 10);
  assert.equal(sim.state.dispatcherActive, false);
  assert.equal(disp().pose, 'idle');
  assert.equal(disp().taskId, null);

  sync(sim, [{ id: 'D-1', project: 'alpha', title: '分流', state: 'running', stage: 'dispatch', live_state: 'live', live_stage: 'dispatch' }],
    { ...FRESH, dispatcher_status: { active: true, bot_working: true, recent_dispatches: [] } });
  run(sim, 10);
  assert.equal(sim.state.dispatcherActive, true);
  assert.equal(disp().pose, 'sit_type');
  assert.equal(disp().taskId, 'D-1');

  // No sensor at all: the ledger still drives the dispatcher (an install without sensing)
  sync(sim, [{ id: 'D-1', project: 'alpha', title: '分流', state: 'running', stage: 'dispatch' }], null);
  run(sim, 10);
  assert.equal(sim.state.dispatcherActive, true);
});

test('quiet sensor (reported before, then stopped): its claims are dropped and in-progress work does not animate', () => {
  const sim = makeSim();
  const sense = (stale) => ({
    stale_sensor: stale, last_sense_at: 1000,
    active_workers: [{ worktree: 'beta-live-dev', project: 'beta', stage: 'dev', agent: 'claude' }],
    active_bots: [{ name: 'beta-lead', role: 'project_bot', project: 'beta' }],
  });
  sync(sim, [], sense(false));
  run(sim, 30);
  assert.equal(sim.state.roomMetrics['project:dev:beta'].activeCount, 1, 'fresh: the untracked worker is projected');
  assert.equal(isTyping(agentOf(sim, 'agent:project:dev:beta')), true);

  sync(sim, [], sense(true));
  run(sim, 5);
  const beta = agentOf(sim, 'agent:project:dev:beta');
  assert.equal(sim.state.roomMetrics['project:dev:beta'].activeCount, 0, 'quiet: the claim is gone');
  assert.equal(beta.pose === 'sit_type', false);
  assert.equal(beta.taskId, null);
  assert.equal(bubbleOf(beta), '');
  assert.equal(agentOf(sim, 'agent:dept:spec').pose === 'sit_type', false, 'quiet: a working bot is not shown either');
  assert.equal(sim.state.senseStale, true);
  assert.equal(sim.state.senseQuiet, true);

  // In progress in the ledger is not "somebody is on it": with the sensor gone quiet nobody can say so
  const t9 = (extra) => ({ id: 'T-9', project: 'alpha', title: '帳面進行中', state: 'running', stage: 'dev', ...extra });
  const alpha = () => agentOf(sim, 'agent:project:dev:alpha');
  sync(sim, [t9({ live_state: 'idle' })], sense(true));
  run(sim, 900);
  assert.equal(alpha().pose === 'sit_type', false, 'no typing on a claim nobody can vouch for');
  assert.equal(alpha().taskId, null);
  assert.equal(sim.state.roomMetrics['project:dev:alpha'].activeCount, 1, 'the ledger counter keeps it');
  assert.equal(sim.state.roomMetrics['project:dev:alpha'].liveCount, 0);

  // A live claim the sensor itself made before it went quiet is as old as the sensor: not trusted
  sync(sim, [t9({ live_state: 'live', live_seen_at: 1000 })], sense(true));
  run(sim, 900);
  assert.equal(alpha().pose === 'sit_type', false, 'a claim no newer than the last reading does not animate');
  if (alpha().mode === 'work') assert.match(alpha().activityLabel, /感測待更新/);

  // A claim sighted after the sensor's last word (a direct agent heartbeat) still stands
  sync(sim, [t9({ live_state: 'live', live_seen_at: 1100 })], sense(true));
  run(sim, 900);
  assert.equal(isTyping(alpha()), true);
  assert.equal(alpha().taskId, 'T-9');

  // The sensor reports again: the fresh rule is back at once
  sync(sim, [t9({ live_state: 'idle' })], sense(false));
  run(sim, 5);
  assert.equal(alpha().pose === 'sit_type', false);
  assert.equal(sim.state.senseQuiet, false);
});

test('no sensing at all (never reported): the ledger state drives the NPC as it always did', () => {
  const t9 = { id: 'T-9', project: 'alpha', title: '帳面進行中', state: 'running', stage: 'dev', live_state: 'idle' };
  for (const senseData of [null, { stale_sensor: true, last_sense_at: null, active_workers: [], active_bots: [] }]) {
    const sim = makeSim();
    sync(sim, [t9], senseData);
    run(sim, 30);
    const alpha = agentOf(sim, 'agent:project:dev:alpha');
    assert.equal(isTyping(alpha), true, 'an install without a sensor follows the ledger');
    assert.equal(alpha.taskId, 'T-9');
    assert.equal(sim.state.senseQuiet, false);
    assert.equal(sim.state.senseFresh, false);
  }
});

test('commander: a project or coordinator bot really working is shown at the commander seat, and released when it stops', () => {
  const sim = makeSim();
  const cmd = () => agentOf(sim, 'agent:dept:spec');
  const disp = () => agentOf(sim, 'agent:dept:dispatch');
  const withBots = (bots) => ({ ...FRESH, active_bots: bots, dispatcher_status: { active: false, bot_working: false, recent_dispatches: [] } });

  sync(sim, [], withBots([]));
  run(sim, 10);
  assert.equal(cmd().pose === 'sit_type', false);

  sync(sim, [], withBots([{ name: 'alpha-lead', role: 'project_bot', project: 'alpha', agent: 'claude' }]));
  run(sim, 900);
  assert.equal(isTyping(cmd()), true, 'a working project bot seats the commander');
  assert.equal(cmd().activity, 'work');
  assert.match(cmd().activityLabel, /alpha-lead/);
  assert.match(cmd().activityLabel, /協調中/);
  assert.equal(disp().pose, 'idle', 'the chief dispatcher is a different bot and stays idle');
  assert.equal(sim.state.commanderBots.length, 1);

  sync(sim, [], withBots([
    { name: 'alpha-lead', role: 'project_bot', project: 'alpha' },
    { name: 'arch', role: 'coordinator', project: 'ops' },
    { name: 'chief', role: 'dispatcher', project: 'ops' },
  ]));
  run(sim, 10);
  assert.match(cmd().activityLabel, /2/, 'two coordinating bots are counted; the dispatcher is not one of them');

  // A live spec task outranks the generic "coordinating" line
  sync(sim, [{ id: 'S-9', project: 'alpha', title: '切 PR', state: 'running', stage: 'spec', live_state: 'live' }],
    withBots([{ name: 'alpha-lead', role: 'project_bot', project: 'alpha' }]));
  run(sim, 10);
  assert.equal(cmd().taskId, 'S-9');

  // working -> idle: every bot stopped
  sync(sim, [], withBots([]));
  run(sim, 5);
  assert.equal(cmd().pose === 'sit_type', false, 'no bot working -> the commander stops typing');
  assert.equal(cmd().taskId, null);
  assert.equal(bubbleOf(cmd()), '');
  assert.equal(sim.state.commanderBots.length, 0);
  run(sim, 600);
  assert.ok(['lounge', 'to_lounge', 'work'].includes(cmd().mode));
  assert.equal(cmd().pose === 'sit_type', false);
});

test('SRE: on duty at the console but typing only for real deploy work', () => {
  const sim = makeSim();
  const sre = () => agentOf(sim, 'agent:dept:done');
  sync(sim, [], { ...FRESH, mac_mini_online: true });
  run(sim, 30);
  assert.equal(sre().mode, 'work', 'the SRE stays on duty');
  assert.equal(sre().pose === 'sit_type', false, 'no deploy work -> no typing animation');
  assert.equal(sre().activityLabel, '監控正式機健康度');
  assert.equal(sre().taskId, null);
  sync(sim, [], { ...FRESH, mac_mini_online: false });
  run(sim, 5);
  assert.equal(sre().activityLabel, '監控正式機健康度', 'a sensor that never looked at the remote host says nothing about it');
  sync(sim, [], { ...FRESH, mac_mini_online: false, mac_mini_reported: true });
  run(sim, 5);
  assert.match(sre().activityLabel, /離線/, 'the fresh sensor reported the production host as away');

  // A live deploy task: typing
  sync(sim, [{ id: 'DEP-1', project: 'alpha', title: '上線', state: 'running', stage: 'deploy', live_state: 'live', live_stage: 'deploy' }], FRESH);
  run(sim, 10);
  assert.equal(sre().pose, 'sit_type');
  assert.equal(sre().activity, 'work');
  assert.equal(sre().taskId, 'DEP-1');

  // The deploy task is still open but nobody is on it
  sync(sim, [{ id: 'DEP-1', project: 'alpha', title: '上線', state: 'running', stage: 'deploy', live_state: 'idle' }], FRESH);
  run(sim, 10);
  assert.equal(sre().pose === 'sit_type', false);
  assert.equal(sre().taskId, null);
  assert.match(sre().activityLabel, /待接手/);

  // A working bot that belongs to the sre project is the SRE, not a commander
  sync(sim, [], { ...FRESH, active_bots: [{ name: 'ops-sre', role: 'project_bot', project: 'sre' }] });
  run(sim, 10);
  assert.equal(sre().pose, 'sit_type');
  assert.match(sre().activityLabel, /ops-sre/);
  assert.equal(agentOf(sim, 'agent:dept:spec').pose === 'sit_type', false);

  // An untracked deploy-stage worker (the sensor's SRE heartbeat) lights the SRE as before
  sync(sim, [], { ...FRESH, active_workers: [{ worktree: 'remote:sre', project: 'sre', stage: 'deploy', runner: 'orca-sre' }] });
  run(sim, 10);
  assert.equal(sre().pose, 'sit_type');

  sync(sim, [], FRESH);
  run(sim, 10);
  assert.equal(sre().pose === 'sit_type', false);
  assert.equal(bubbleOf(sre()), '');
});

test('seats: a dev worker and a test worker of one project each get a desk in its pod', () => {
  const sim = makeSim();
  sync(sim, [
    { id: 'T-1', project: 'alpha', title: '開發', state: 'running', stage: 'dev', live_state: 'live', live_worker: 'alpha-dev-1' },
    { id: 'T-2', project: 'alpha', title: '測試', state: 'running', stage: 'test', live_state: 'live', live_stage: 'test', live_worker: 'alpha-test-1' },
  ], FRESH);
  run(sim, 900);
  const pod = sim.state.agents.filter((a) => a.homeRoomId === 'project:dev:alpha');
  assert.equal(sim.state.roomMetrics['project:dev:alpha'].activeCount, 2);
  assert.equal(pod.length, 2, 'two live workers in the pod -> two desks');
  assert.deepEqual(pod.map((a) => a.taskId).sort(), ['T-1', 'T-2']);
  assert.equal(pod.every(isTyping), true);
});

test('no phantom task: an old delivery is not replayed on a later wake-up, and a finished grace window clears the desk', () => {
  const sim = makeSim(['alpha']);
  const dev = () => agentOf(sim, 'agent:project:dev:alpha');
  const runUntil = (pred, max) => { for (let i = 0; i < max && !pred(); i += 1) sim.step(1000 / 60); return pred(); };
  sync(sim, [], FRESH, ['alpha']);
  run(sim, 600);
  assert.ok(['lounge', 'to_lounge'].includes(dev().mode), 'idle NPC is away from the desk');

  // A hand-over arrives for a task that never shows up in the pod's working list
  sim.ingestHandoffs([{
    id: 'h-1', task_id: 'OLD-1', project: 'alpha', title: '舊交接', priority: 2,
    from_stage: 'spec', to_stage: 'dev', direction: 'advance',
  }]);
  assert.equal(runUntil(() => dev().mode === 'to_tray', 3000), true, 'the delivery calls the NPC back');
  assert.equal(dev().taskId, 'OLD-1', 'on the way back it carries the delivered task');
  assert.equal(runUntil(() => dev().mode === 'work', 3000), true, 'the NPC sat down');
  run(sim, 300);
  if (dev().mode === 'work') {
    assert.equal(dev().pose === 'sit_type', false, 'the grace window is over: no typing on an unconfirmed task');
    assert.equal(dev().activity === 'work', false);
    assert.equal(/執行中/.test(dev().activityLabel), false, `no "working" label is left behind (${dev().activityLabel})`);
  }
  assert.equal(dev().taskId, null, 'after the grace window the delivered-but-unconfirmed task is released');
  assert.equal(dev().taskTitle, '');

  assert.equal(runUntil(() => dev().mode === 'lounge', 3000), true, 'and the NPC drifts back to the lounge');

  // A later wake-up without a task of its own (the Boss talks to the bot) must not resurrect OLD-1
  sim.triggerBotReply('agent:project:dev:alpha', '收到', { dispatchCourier: false });
  assert.equal(runUntil(() => dev().mode === 'work', 3000), true, 'the reply calls the NPC back to its desk');
  assert.notEqual(dev().taskId, 'OLD-1');
  assert.equal(/舊交接/.test(dev().activityLabel), false, `the old delivery title is gone (${dev().activityLabel})`);
  assert.equal(/舊交接/.test(dev().taskTitle || ''), false);
});

test('view: a sense snapshot the page could not refresh ages by the time since it arrived, never by comparing clocks', () => {
  const snap = { stale_sensor: false, last_sense_at: 1000, sensor_age_s: 20, active_workers: [{ worktree: 'w' }] };
  assert.equal(withClientSenseAge(snap, 0), snap, 'just fetched: untouched, no copy');
  assert.equal(withClientSenseAge(snap, SENSE_STALE_SEC - 20), snap, 'age at fetch + time on the page still within the limit');
  const aged = withClientSenseAge(snap, SENSE_STALE_SEC - 19);
  assert.equal(aged.stale_sensor, true, 'the two together pass the limit');
  assert.equal(snap.stale_sensor, false, 'the caller snapshot is not mutated');
  assert.deepEqual(aged.active_workers, snap.active_workers);
  assert.equal(withClientSenseAge(aged, 9999), aged, 'already stale: returned as is');

  // A browser clock far from the server's changes nothing: last_sense_at is never compared with the page clock
  const skewed = { stale_sensor: false, last_sense_at: 1, sensor_age_s: 3 };
  assert.equal(withClientSenseAge(skewed, 5), skewed);

  // An older server that sends no sensor_age_s: its flag stood when the answer arrived, so only page time counts
  const legacy = { stale_sensor: false, last_sense_at: 1000 };
  assert.equal(withClientSenseAge(legacy, SENSE_STALE_SEC), legacy);
  assert.equal(withClientSenseAge(legacy, SENSE_STALE_SEC + 1).stale_sensor, true);

  assert.equal(withClientSenseAge(null, 5000), null);
  const noSensing = { stale_sensor: true, last_sense_at: null, sensor_age_s: null };
  assert.equal(withClientSenseAge(noSensing, 5000), noSensing, 'no sensing at all: nothing to age');
  for (const bad of [NaN, undefined, null, -5, 'x']) {
    assert.equal(withClientSenseAge(snap, bad), snap, 'an unusable elapsed time leaves the snapshot alone');
  }
});

test('one stale limit: the page constant equals the server constant', () => {
  const py = readFileSync(new URL('../../../src/tt/ui/sense.py', import.meta.url), 'utf8');
  const m = /^STALE_SENSOR_SEC\s*=\s*(\d+)\s*$/m.exec(py);
  assert.ok(m, 'sense.py defines STALE_SENSOR_SEC as a plain integer');
  assert.equal(SENSE_STALE_SEC, Number(m[1]));
});

test('room inspect data separates ledger counters from who is really on it right now', () => {
  const sim = makeSim();
  const stale = { ...FRESH, stale_sensor: true };
  const t = (live) => ({
    id: 'P-1', project: 'alpha', title: '核心模組', state: 'running', stage: 'dev',
    live_state: live, live_worker: live === 'live' ? 'alpha-dev-1' : null, stall_reason: 'none',
  });
  const podInfo = () => {
    const pod = sim.state.floorplan.rooms.find((r) => r.kind === 'project' && r.projectId === 'alpha');
    assert.ok(pod, 'alpha owns a pod');
    return sim.getRoomInspectData(pod.id);
  };

  sync(sim, [t('idle')], FRESH);
  let info = podInfo();
  assert.equal(info.activeCount, 1, 'the ledger counter keeps the in-progress task');
  assert.equal(info.liveCount, 0, 'nobody is on it right now');
  assert.equal(info.senseFresh, true);

  sync(sim, [t('live')], FRESH);
  info = podInfo();
  assert.equal(info.liveCount, 1, 'a live worker counts as on it');

  // A reconnect that comes back with an old reading may not keep presenting the last fresh picture
  sync(sim, [t('idle')], stale);
  info = podInfo();
  assert.equal(info.senseFresh, false, 'an old reading is not presented as fresh');
  assert.equal(info.senseQuiet, true, 'the card knows the sensor went quiet, so its dot stays on liveness');
  assert.equal(info.activeCount, 1);
  assert.equal(info.liveCount, 0);

  const bots = { ...FRESH, active_bots: [{ name: 'Bot-A', role: 'project_bot', project: 'alpha', status: 'working' }] };
  const warInfo = () => {
    const war = sim.state.floorplan.rooms.find((r) => r.wing === 'top_left' && r.kind === 'dept');
    assert.ok(war, 'the command room exists');
    return sim.getRoomInspectData(war.id);
  };
  sync(sim, [], bots);
  assert.deepEqual(warInfo().workingBots, ['Bot-A'], 'working bots are listed in the room they sit in');
  sync(sim, [], { ...bots, stale_sensor: true });
  assert.deepEqual(warInfo().workingBots, [], 'an old reading cannot keep a bot working');
});

test('project catalog: only a fresh reading may open a room for a worker with no ledger task', async () => {
  const { buildProjectCatalog } = await import('../../../src/tt/ui/static/office/office-chrome-defs.js');
  const workers = { ...FRESH, active_workers: [{ project: 'gamma', worker: 'gamma-dev-1' }] };
  const ids = (senseData) => buildProjectCatalog([], { senseData }).map((p) => p.id);
  assert.ok(ids(workers).includes('gamma'), 'a worker seen just now gets its project room');
  assert.ok(!ids({ ...workers, stale_sensor: true }).includes('gamma'), 'an old reading does not');
});

// ---- A worker seen right now on a task the sensor does not call live (review round 2, H1)
// The sensor and the agents' own heartbeats are two sources. A heartbeat worker bound to a task the sensor wrote
// idle or stalled is still somebody on that task: the task's own NPC types, and the worker is not lost.
const podOf = (sim, pid) => sim.state.agents.filter((a) => a.homeRoomId === `project:dev:${pid}`);
const typingIn = (sim, pid) => podOf(sim, pid).filter(isTyping);
const boundTask = (extra) => ({ id: 'T-1', project: 'alpha', title: '核心模組', state: 'running', stage: 'dev', ...extra });

test('active worker bound by task_id to a task the sensor wrote idle: the task NPC types, one desk, nothing swallowed', () => {
  const sim = makeSim(['alpha']);
  const raw = boundTask({ live_state: 'idle', live_worker: 'wt-x' });
  const workers = [{ worktree: 'wt-x', project: 'alpha', stage: 'dev', agent: 'claude', task_id: 'T-1', source: 'hook' }];
  sync(sim, [raw], { ...FRESH, active_workers: workers }, ['alpha']);
  run(sim, 60);
  assert.equal(typingIn(sim, 'alpha').length, 1, 'somebody is on it, so its NPC types');
  assert.equal(podOf(sim, 'alpha').length, 1, 'the worker is the task\'s worker: no second desk');
  const dev = agentOf(sim, 'agent:project:dev:alpha');
  assert.equal(dev.taskId, 'T-1', 'the task keeps its own title on the desk');
  assert.doesNotMatch(dev.activityLabel, /待接手|無活躍/);
  const m = sim.state.roomMetrics['project:dev:alpha'];
  assert.equal(m.activeCount, 1, 'counted once');
  assert.equal(m.liveCount, 1);
  assert.equal('_workerLive' in raw, false, 'the task object the page shares with other views is not touched');

  // The worker goes away: back to in progress with nobody on it
  sync(sim, [raw], FRESH, ['alpha']);
  run(sim, 5);
  assert.equal(typingIn(sim, 'alpha').length, 0);
  assert.equal(sim.state.roomMetrics['project:dev:alpha'].liveCount, 0);
  assert.equal(agentOf(sim, 'agent:project:dev:alpha').taskId, null);
});

test('active worker matched by name to the live_worker of a task the sensor wrote idle: the task NPC types', () => {
  const sim = makeSim(['alpha']);
  // The sensor sees the worker but could not bind it (no task_id); a heartbeat session left its name on the task
  sync(sim, [boundTask({ live_state: 'idle', live_worker: 'wt-x' })],
    { ...FRESH, active_workers: [{ worktree: 'wt-x', project: 'alpha', stage: 'dev', agent: 'claude' }] }, ['alpha']);
  run(sim, 60);
  assert.equal(typingIn(sim, 'alpha').length, 1);
  assert.equal(podOf(sim, 'alpha').length, 1);
  assert.equal(agentOf(sim, 'agent:project:dev:alpha').taskId, 'T-1');
  assert.equal(sim.state.roomMetrics['project:dev:alpha'].activeCount, 1);
});

test('active worker on a task the sensor wrote stalled (no active worker): typing, and no "nobody on it" wording or alert', () => {
  const sim = makeSim(['alpha']);
  const stalled = boundTask({ live_state: 'stalled', stall_reason: 'no_active_worker', live_worker: 'wt-x' });
  sync(sim, [stalled],
    { ...FRESH, active_workers: [{ worktree: 'wt-x', project: 'alpha', stage: 'dev', agent: 'claude', task_id: 'T-1', source: 'hook' }] }, ['alpha']);
  run(sim, 60);
  const dev = agentOf(sim, 'agent:project:dev:alpha');
  assert.equal(isTyping(dev), true);
  assert.equal(dev.taskId, 'T-1');
  assert.doesNotMatch(dev.activityLabel, /無活躍|待接手/, 'a worker is on it: the stall wording would contradict the snapshot');
  assert.doesNotMatch(bubbleOf(dev), /待接手/);
  assert.equal(sim.state.roomMetrics['project:dev:alpha'].alertCount, 0, 'the only alert was "nobody on it"');

  // Another stall reason is not taken back by a worker being there
  sync(sim, [boundTask({ live_state: 'stalled', stall_reason: 'merge_conflict', live_worker: 'wt-x' })],
    { ...FRESH, active_workers: [{ worktree: 'wt-x', project: 'alpha', stage: 'dev', task_id: 'T-1', source: 'hook' }] }, ['alpha']);
  run(sim, 5);
  assert.equal(sim.state.roomMetrics['project:dev:alpha'].alertCount, 1);

  // Without the worker the same stalled task is an alert and nobody types (unchanged)
  sync(sim, [stalled], FRESH, ['alpha']);
  run(sim, 5);
  assert.equal(typingIn(sim, 'alpha').length, 0);
  assert.equal(sim.state.roomMetrics['project:dev:alpha'].alertCount, 1);
});

test('a worker is bound by its task_id first; its name only counts when it names no task', () => {
  const sim = makeSim(['alpha', 'beta']);
  const t1 = boundTask({ live_state: 'idle', live_worker: 'wt-x' });
  const t2 = { id: 'T-2', project: 'beta', title: '另一件', state: 'running', stage: 'dev', live_state: 'idle' };
  // Named like T-1's old worker, but it says it is on T-2
  sync(sim, [t1, t2], { ...FRESH, active_workers: [{ worktree: 'wt-x', project: 'beta', stage: 'dev', task_id: 'T-2', source: 'hook' }] });
  run(sim, 60);
  assert.equal(typingIn(sim, 'alpha').length, 0, 'a left-over worker name does not light the wrong task');
  assert.equal(typingIn(sim, 'beta').length, 1);
  assert.equal(agentOf(sim, 'agent:project:dev:beta').taskId, 'T-2');

  // It names a task that is not in progress here: it is shown as itself, and T-1 stays unattended
  const sim2 = makeSim(['alpha']);
  sync(sim2, [t1], { ...FRESH, active_workers: [{ worktree: 'wt-x', project: 'alpha', stage: 'dev', task_id: 'T-404', source: 'hook' }] }, ['alpha']);
  run(sim2, 60);
  const typing = typingIn(sim2, 'alpha');
  assert.equal(typing.length, 1, 'an active worker always has an NPC');
  assert.equal(String(typing[0].taskId).startsWith('__live__:'), true);
  assert.equal(sim2.state.roomMetrics['project:dev:alpha'].liveCount, 1);
  assert.equal(sim2.state.roomMetrics['project:dev:alpha'].activeCount, 2, 'the unattended task and the worker are two things');
});

test('no active worker is ever left without an NPC, whatever the bound task says', () => {
  for (const live of ['idle', 'stalled', 'waiting', 'queued', 'live']) {
    for (const viaTaskId of [true, false]) {
      const sim = makeSim(['alpha']);
      const worker = { worktree: 'wt-x', project: 'alpha', stage: 'dev', agent: 'claude' };
      if (viaTaskId) worker.task_id = 'T-1';
      sync(sim, [boundTask({ live_state: live, live_worker: 'wt-x' })], { ...FRESH, active_workers: [worker] }, ['alpha']);
      run(sim, 60);
      assert.equal(sim.state.agents.filter(isTyping).length, 1, `live_state=${live} viaTaskId=${viaTaskId}`);
    }
  }
});

// ---- Review round 3, H2: a worker that names no task stands for one task at most
const twoTasks = (first, second) => [
  { id: 'T-1', project: 'alpha', title: '有人在做', state: 'running', stage: 'dev', live_worker: 'W', ...first },
  { id: 'T-2', project: 'alpha', title: '沒有人在做', state: 'running', stage: 'dev', live_worker: 'W', ...second },
];
const oneUnboundWorker = { ...FRESH, active_workers: [{ worktree: 'W', project: 'alpha', stage: 'dev', agent: 'claude' }] };

test('a worker the sensor already put on a live task does not vouch for a second task that carries its name', () => {
  const [t1, t2] = twoTasks(
    { live_state: 'live', stall_reason: 'none' },
    { live_state: 'stalled', stall_reason: 'no_active_worker' },
  );
  for (const tasks of [[t1, t2], [t2, t1]]) {
    const order = tasks.map((t) => t.id).join(',');
    const sim = makeSim(['alpha']);
    sync(sim, tasks, oneUnboundWorker, ['alpha']);
    run(sim, 60);
    const m = sim.state.roomMetrics['project:dev:alpha'];
    assert.equal(m.liveCount, 1, `one worker, one task attended (${order})`);
    assert.equal(m.alertCount, 1, `the stalled task keeps its alert (${order})`);
    assert.equal(m.activeCount, 1, `only the live task counts as active; the stalled task is blocked (${order})`);
    assert.equal(m.blockedCount, 1, `the stalled task counts in blocked (${order})`);
    const typing = sim.state.agents.filter(isTyping);
    assert.equal(typing.length, 1, `one worker, one NPC typing (${order})`);
    assert.equal(typing[0].taskId, 'T-1', `it is the task the sensor says is live (${order})`);
    assert.equal(sim.state.agents.some((a) => a.taskId === 'T-2'), false, `nobody is seated on the stalled task (${order})`);
  }
});

test('two unattended tasks carrying one worker name: the worker lights one of them, never both', () => {
  const sim = makeSim(['alpha']);
  sync(sim, twoTasks({ live_state: 'idle' }, { live_state: 'idle' }), oneUnboundWorker, ['alpha']);
  run(sim, 60);
  const m = sim.state.roomMetrics['project:dev:alpha'];
  assert.equal(m.liveCount, 1);
  assert.equal(m.activeCount, 2);
  const typing = sim.state.agents.filter(isTyping);
  assert.equal(typing.length, 1, 'no second NPC for the same worker');
  assert.equal(typing[0].taskId, 'T-1', 'the task listed first; the worker is not shown as untracked on top of it');

  // Each task with a worker of its own is still attended: one name per task, not one task per room
  const sim2 = makeSim(['alpha']);
  sync(sim2, twoTasks({ live_state: 'idle' }, { live_state: 'idle', live_worker: 'V' }), {
    ...FRESH,
    active_workers: [
      { worktree: 'W', project: 'alpha', stage: 'dev', agent: 'claude' },
      { worktree: 'V', project: 'alpha', stage: 'dev', agent: 'claude' },
    ],
  }, ['alpha']);
  run(sim2, 60);
  assert.equal(sim2.state.roomMetrics['project:dev:alpha'].liveCount, 2);
  assert.deepEqual(sim2.state.agents.filter(isTyping).map((a) => a.taskId).sort(), ['T-1', 'T-2']);
});

// ---- Review round 3, M1: a worker is one (project, worktree) pair, never a bare worktree name
const sameNameWorkers = {
  ...FRESH,
  active_workers: [
    { worktree: 'dev-1', project: 'alpha', stage: 'dev', agent: 'claude' },
    { worktree: 'dev-1', project: 'beta', stage: 'dev', agent: 'codex' },
  ],
};
const sameNameTask = (id, project, extra) => ({
  id, project, title: `${project} 的工作`, state: 'running', stage: 'dev', live_worker: 'dev-1', ...extra,
});

test('R3-M1: two projects sharing a worktree name (no task_id) each keep their own NPC', () => {
  for (const [first, second] of [['idle', 'idle'], ['stalled', 'idle'], ['live', 'idle'], ['idle', 'live'], ['live', 'live']]) {
    for (const flip of [false, true]) {
      const tasks = [sameNameTask('A-1', 'alpha', { live_state: first }), sameNameTask('B-1', 'beta', { live_state: second })];
      const label = `alpha=${first} beta=${second} flipped=${flip}`;
      const sim = makeSim();
      sync(sim, flip ? tasks.reverse() : tasks, sameNameWorkers);
      run(sim, 60);
      assert.equal(typingIn(sim, 'alpha').length, 1, `alpha's worker has its NPC (${label})`);
      assert.equal(typingIn(sim, 'beta').length, 1, `beta's worker has its NPC (${label})`);
      assert.equal(agentOf(sim, 'agent:project:dev:alpha').taskId, 'A-1', label);
      assert.equal(agentOf(sim, 'agent:project:dev:beta').taskId, 'B-1', label);
      for (const pid of ['alpha', 'beta']) {
        const m = sim.state.roomMetrics[`project:dev:${pid}`];
        assert.equal(m.liveCount, 1, `${pid}: one worker on it (${label})`);
        assert.equal(m.activeCount, 1, `${pid}: counted once, no extra untracked desk (${label})`);
      }
    }
  }
});

test('R3-M1: a same-named worker of another project is shown as itself, not swallowed by the first task', () => {
  // Only alpha has a ledger task carrying the name; beta's worker by that name is an untracked active worker
  for (const live of ['idle', 'live']) {
    const sim = makeSim();
    sync(sim, [sameNameTask('A-1', 'alpha', { live_state: live })], sameNameWorkers);
    run(sim, 60);
    assert.equal(agentOf(sim, 'agent:project:dev:alpha').taskId, 'A-1', `live_state=${live}`);
    const beta = typingIn(sim, 'beta');
    assert.equal(beta.length, 1, `beta's active worker is never left without an NPC (live_state=${live})`);
    assert.equal(String(beta[0].taskId).startsWith('__live__:'), true);
    assert.equal(sim.state.agents.filter(isTyping).length, 2, 'two workers, two NPCs');
  }

  // No ledger task at all: both are untracked, each in its own room, under two different ids
  const sim = makeSim();
  sync(sim, [], sameNameWorkers);
  run(sim, 60);
  const ids = ['alpha', 'beta'].map((pid) => {
    const typing = typingIn(sim, pid);
    assert.equal(typing.length, 1, `${pid}: its own untracked worker`);
    return typing[0].taskId;
  });
  assert.notEqual(ids[0], ids[1], 'the two workers never share one synthetic task id');
});

test('R3-M1: one worker still stands for one task at most across projects, and a worker of another project can vouch by name', () => {
  // One worker only (alpha's): the same name left on a beta task does not light a second NPC
  const one = { ...FRESH, active_workers: [sameNameWorkers.active_workers[0]] };
  const sim = makeSim();
  sync(sim, [sameNameTask('B-1', 'beta', { live_state: 'idle' }), sameNameTask('A-1', 'alpha', { live_state: 'idle' })], one);
  run(sim, 60);
  const typing = sim.state.agents.filter(isTyping);
  assert.equal(typing.length, 1, 'one worker, one NPC');
  assert.equal(typing[0].taskId, 'A-1', 'the task of the worker\'s own project comes before the one listed first');

  // The ledger project and the worker's project differ (a task worked on in another project's worktree):
  // the name still ties them, exactly as before
  const sim2 = makeSim();
  sync(sim2, [sameNameTask('A-1', 'alpha', { live_state: 'idle', live_worker: 'shared-wt' })],
    { ...FRESH, active_workers: [{ worktree: 'shared-wt', project: 'beta', stage: 'dev', agent: 'claude' }] });
  run(sim2, 60);
  assert.equal(agentOf(sim2, 'agent:project:dev:alpha').taskId, 'A-1');
  assert.equal(sim2.state.agents.filter(isTyping).length, 1, 'the worker is the task\'s worker: no second desk');

  // A worker that names no project behaves as it always did
  const sim3 = makeSim(['alpha']);
  sync(sim3, [boundTask({ live_state: 'idle', live_worker: 'wt-x' })],
    { ...FRESH, active_workers: [{ worktree: 'wt-x', stage: 'dev' }, 'wt-x'] }, ['alpha']);
  run(sim3, 60);
  assert.equal(agentOf(sim3, 'agent:project:dev:alpha').taskId, 'T-1');
  assert.equal(sim3.state.agents.filter(isTyping).length, 1);
});

test('R3-M1: a task takes its room from the worker of its own project, not from a same-named one elsewhere', () => {
  // beta's dev-1 is a reviewer and is listed first; alpha's dev-1 is on alpha's dev task
  const workers = {
    ...FRESH,
    active_workers: [
      { worktree: 'dev-1', project: 'beta', stage: 'review', agent: 'codex' },
      { worktree: 'dev-1', project: 'alpha', stage: 'dev', agent: 'claude' },
    ],
  };
  const sim = makeSim();
  sync(sim, [sameNameTask('A-1', 'alpha', { live_state: 'idle' })], workers);
  run(sim, 60);
  assert.equal(agentOf(sim, 'agent:project:dev:alpha').taskId, 'A-1', 'alpha\'s task stays in alpha\'s pod');
  assert.equal(sim.state.roomMetrics['project:dev:alpha'].liveCount, 1);
  const review = sim.state.agents.filter((a) => isTyping(a) && a.homeRoomId !== 'project:dev:alpha');
  assert.equal(review.length, 1, 'beta\'s reviewer is shown once, as itself');
  assert.equal(String(review[0].taskId).startsWith('__live__:'), true);
});

// ---- Review round 2, M4: a commander called back for bot work carries nothing
test('commander called back for bot work walks straight to the seat: no tray stop, no document in hand', () => {
  const sim = makeSim();
  const cmd = () => agentOf(sim, 'agent:dept:spec');
  const withBots = (bots) => ({ ...FRESH, active_bots: bots });
  const bot = [{ name: 'alpha-lead', role: 'project_bot', project: 'alpha' }];
  sync(sim, [], withBots([]));
  let guard = 0;
  while (cmd().mode !== 'lounge' && guard < 4000) { sim.step(1000 / 60); guard += 1; }
  assert.equal(cmd().mode, 'lounge', 'the idle commander settled in the lounge');

  sync(sim, [], withBots(bot));
  const seen = { modes: new Set(), poses: new Set(), labels: new Set(), bubbles: new Set() };
  guard = 0;
  while (!isTyping(cmd()) && guard < 4000) {
    sim.step(1000 / 60);
    guard += 1;
    seen.modes.add(cmd().mode); seen.poses.add(cmd().pose); seen.labels.add(cmd().activityLabel); seen.bubbles.add(bubbleOf(cmd()));
  }
  assert.equal(isTyping(cmd()), true, 'it gets back to the seat');
  assert.equal(seen.modes.has('to_tray'), false, 'there is no document waiting in the tray');
  assert.equal(seen.poses.has('carry_doc'), false, 'nothing in hand');
  assert.equal(seen.poses.has('alert'), false);
  assert.equal([...seen.labels].some((l) => /領取|收到新件/.test(l)), false);
  assert.equal([...seen.bubbles].some((b) => /領取中|開工中/.test(b)), false);
  assert.match(cmd().activityLabel, /alpha-lead/);

  // The bot stops while the commander is still on the way: it sits down with nothing, not "picked up, starting"
  const sim2 = makeSim();
  const cmd2 = () => agentOf(sim2, 'agent:dept:spec');
  sync(sim2, [], withBots([]));
  guard = 0;
  while (cmd2().mode !== 'lounge' && guard < 4000) { sim2.step(1000 / 60); guard += 1; }
  sync(sim2, [], withBots(bot));
  run(sim2, 20);
  assert.equal(cmd2().mode, 'to_desk');
  sync(sim2, [], withBots([]));
  const labels = new Set();
  for (let i = 0; i < 900; i += 1) { sim2.step(1000 / 60); labels.add(cmd2().activityLabel); labels.add(bubbleOf(cmd2())); }
  assert.equal([...labels].some((l) => /已領件開工|開工中|執行中/.test(l)), false);
  assert.equal(cmd2().pose === 'sit_type', false);

  // A real delivery after that is carried as before
  const sim3 = makeSim();
  const dev = () => agentOf(sim3, 'agent:project:dev:alpha');
  sync(sim3, [], FRESH);
  guard = 0;
  while (dev().mode !== 'lounge' && guard < 4000) { sim3.step(1000 / 60); guard += 1; }
  sync(sim3, [{ id: 'T-1', project: 'alpha', title: '核心模組', state: 'running', stage: 'dev', live_state: 'live' }], FRESH);
  const poses = new Set();
  guard = 0;
  while (!isTyping(dev()) && guard < 4000) { sim3.step(1000 / 60); guard += 1; poses.add(dev().pose); }
  assert.equal(poses.has('carry_doc'), true, 'a task that really started is still picked up from the tray');
});
