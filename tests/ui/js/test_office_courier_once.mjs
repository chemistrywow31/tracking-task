// Regression tests for courier dispatch in the Office: one real event sends exactly one courier, at the time of
// the event, and nothing that already happened is ever replayed.
// One event reaches the floor through several channels (the event feed, the task-diff fallback, the local echo
// of a dispatch this page sent, the dispatcher's mail signal). Each used to send its own courier, and events
// hours old were animated after a reload, a reconnect or a return to the tab.
// Run directly: node --test tests/ui/js/test_office_courier_once.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { BUILTIN_BLUEPRINTS } from '../../../src/tt/ui/static/studio-scene.js';
import { createOfficeSim, createSeededRng } from '../../../src/tt/ui/static/office/office-sim.js';
import { createHandoffFeed } from '../../../src/tt/ui/static/live.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = resolve(HERE, '../../../src/tt/ui/static');
const BLUEPRINT = BUILTIN_BLUEPRINTS['software-factory'];
const PROJECTS = ['alpha', 'beta'];
const T0_SEC = 1_800_000_000; // an arbitrary "now" for the injected clock

function makeSim({ clock = null, tasks = [] } = {}) {
  const sim = createOfficeSim({
    blueprint: BLUEPRINT,
    projects: PROJECTS,
    rng: createSeededRng(7),
    ...(clock ? { wallClock: () => clock.ms } : {}),
  });
  sim.syncWorldData({ blueprint: BLUEPRINT, projects: PROJECTS, tasks, senseData: null });
  return sim;
}

// Every courier run writes one "[...]" line to the floor log when it starts
const courierRuns = (sim) => sim.state.recentLogs.filter((l) => l.text.startsWith('[')).length;
const sync = (sim, tasks, senseData = null) => sim.syncWorldData({ blueprint: BLUEPRINT, projects: PROJECTS, tasks, senseData });
const runFor = (sim, seconds) => {
  for (let i = 0; i < seconds * 60; i += 1) sim.step(1000 / 60);
};

const dispatchRow = (id, taskId, extra = {}) => ({
  id,
  task_id: taskId,
  project: 'alpha',
  title: 'dispatched work',
  priority: 1,
  from_stage: 'boss',
  to_stage: 'dev',
  from_state: '',
  to_state: 'ready',
  direction: 'dispatch',
  ...extra,
});

test('briefing a Bot: the instant courier and the feed row of the same dispatch are one delivery, in either order', () => {
  const task = { id: 'alpha-1234abcd', project: 'alpha', title: 'brief', state: 'ready', stage: 'dev' };

  // The order the page really produces: HTTP 201 -> local courier, then the refresh brings the task and its row
  const sim = makeSim();
  runFor(sim, 0.5);
  const bot = sim.state.agents.find((a) => a.homeRoomId === 'project:dev:alpha');
  assert.equal(sim.triggerBotReply(bot.id, 'ok', { project: 'alpha', taskId: task.id, priority: 1, stage: 'dev', title: 'brief' }), true);
  assert.equal(courierRuns(sim), 1, 'the briefing sends its courier at once');
  sync(sim, [task]);
  assert.equal(sim.ingestHandoffs([dispatchRow(501, task.id)]), 0, 'the feed row of that same dispatch sends nobody');
  runFor(sim, 20);
  sync(sim, [task]);
  assert.equal(courierRuns(sim), 1, 'one briefing, one courier run');

  // The other order (a live refresh wins the race against the reply handler)
  const sim2 = makeSim();
  runFor(sim2, 0.5);
  const bot2 = sim2.state.agents.find((a) => a.homeRoomId === 'project:dev:alpha');
  sync(sim2, [task]);
  assert.equal(sim2.ingestHandoffs([dispatchRow(501, task.id)]), 1);
  sim2.triggerBotReply(bot2.id, 'ok', { project: 'alpha', taskId: task.id, priority: 1, stage: 'dev', title: 'brief' });
  assert.equal(courierRuns(sim2), 1, 'the late local echo sends nobody');
  assert.ok(bot2.speechBubble, 'the Bot still answers');
});

test('a live stage move seen by the task diff and by the feed is one delivery, in either order', () => {
  const at = (state, stage) => [{ id: 'T-MOVE', project: 'alpha', title: 'move', state, stage }];
  const row = (id, from, to, direction) => ({ id, task_id: 'T-MOVE', project: 'alpha', title: 'move', from_stage: from, to_stage: to, direction });

  // The order the view uses on every refresh: world first (the task diff fires), then the feed rows
  const sim = makeSim({ tasks: at('running', 'dev') });
  runFor(sim, 0.5);
  sync(sim, at('review', 'review'));
  assert.equal(courierRuns(sim), 1);
  assert.equal(sim.ingestHandoffs([row(601, 'dev', 'review', 'advance')]), 0, 'the feed row repeats what the diff delivered');
  assert.equal(courierRuns(sim), 1);

  // Feed first, world second
  const sim2 = makeSim({ tasks: at('running', 'dev') });
  runFor(sim2, 0.5);
  assert.equal(sim2.ingestHandoffs([row(601, 'dev', 'review', 'advance')]), 1);
  sync(sim2, at('review', 'review'));
  assert.equal(courierRuns(sim2), 1, 'the diff repeats what the feed delivered');

  // The feed row may be minutes late (its fetch failed once): still the same event, no timer involved
  const sim3 = makeSim({ tasks: at('running', 'dev') });
  runFor(sim3, 0.5);
  sync(sim3, at('review', 'review'));
  runFor(sim3, 120);
  assert.equal(sim3.ingestHandoffs([row(601, 'dev', 'review', 'advance')]), 0);
  assert.equal(courierRuns(sim3), 1);
});

test('real repeats still run: a second round trip, and a second feed row for the same destination', () => {
  const at = (state, stage) => [{ id: 'T-LOOP', project: 'alpha', title: 'loop', state, stage }];
  const row = (id, from, to, direction) => ({ id, task_id: 'T-LOOP', project: 'alpha', title: 'loop', from_stage: from, to_stage: to, direction });
  const sim = makeSim({ tasks: at('running', 'dev') });
  runFor(sim, 0.5);

  // dev -> review, back to dev, review again: three real events, each reported by both channels
  sync(sim, at('review', 'review'));
  sim.ingestHandoffs([row(1, 'dev', 'review', 'advance')]);
  assert.equal(courierRuns(sim), 1);
  sync(sim, at('running', 'dev'));
  sim.ingestHandoffs([row(2, 'review', 'dev', 'rework')]);
  assert.equal(courierRuns(sim), 2, 'the rework round is its own delivery');
  sync(sim, at('review', 'review'));
  sim.ingestHandoffs([row(3, 'dev', 'review', 'advance')]);
  assert.equal(courierRuns(sim), 3, 'the second review hand-over is its own delivery');

  // Two different feed rows that end in the same room are two events (re-dispatched without leaving the room)
  const sim2 = makeSim();
  assert.equal(sim2.ingestHandoffs([dispatchRow(10, 'T-AGAIN')]), 1);
  assert.equal(sim2.ingestHandoffs([dispatchRow(11, 'T-AGAIN')]), 1, 'a second row from the feed is a second event');
  assert.equal(courierRuns(sim2), 2);
});

test('a task that passes through two rooms between two refreshes gets one courier per real hop', () => {
  const at = (state, stage) => [{ id: 'T-HOP', project: 'alpha', title: 'hop', state, stage }];
  const row = (id, from, to, direction = 'advance') => ({ id, task_id: 'T-HOP', project: 'alpha', title: 'hop', from_stage: from, to_stage: to, direction });

  for (const [first, via, last, lastState] of [['dev', 'review', 'deploy', 'running'], ['spec', 'dev', 'review', 'review']]) {
    const hops = [row(701, first, via), row(702, via, last)];
    const label = `${first} -> ${via} -> ${last}`;

    // The view's order: the task list first (it only shows the net move), then both feed rows. The hop through
    // the middle room is news; the arrival in the last room is the one the task list already delivered.
    const sim = makeSim({ tasks: at('running', first) });
    runFor(sim, 0.5);
    sync(sim, at(lastState, last));
    assert.equal(courierRuns(sim), 1, label);
    assert.equal(sim.ingestHandoffs(hops), 1, `${label}: only the hop the task list never saw`);
    assert.equal(courierRuns(sim), 2, `${label}: two real events, two runs`);

    // Feed first, task list second
    const sim2 = makeSim({ tasks: at('running', first) });
    runFor(sim2, 0.5);
    assert.equal(sim2.ingestHandoffs(hops), 2, label);
    sync(sim2, at(lastState, last));
    assert.equal(courierRuns(sim2), 2, `${label}: the task list repeats the second hop`);

    // The next real move is still delivered exactly once, whichever of the two reports it
    const back = via === 'dev' ? 'dev' : first;
    sync(sim2, at('running', back));
    sim2.ingestHandoffs([row(703, last, back, 'rework')]);
    assert.equal(courierRuns(sim2), 3, `${label}: back to ${back}`);
    sync(sim, at('running', back));
    sim.ingestHandoffs([row(703, last, back, 'rework')]);
    assert.equal(courierRuns(sim), 3, `${label}: back to ${back} (task list first)`);
  }
});

test('the same snapshot or the same rows again send nobody', () => {
  const tasks = [{ id: 'T-SAME', project: 'alpha', title: 'same', state: 'running', stage: 'dev' }];
  const sense = (list) => ({
    stale_sensor: false,
    active_bots: [],
    dispatcher_status: { active: false, bot_working: false, recent_dispatches: list },
  });
  const mail = { id: 'mail-1', from_agent: 'bot:dispatcher', to_agent: 'dev-alpha', project: 'alpha', status: 'pending', created_at: T0_SEC };
  const sim = makeSim({ tasks });
  sync(sim, tasks, sense([]));
  sync(sim, tasks, sense([mail]));
  assert.equal(sim.ingestHandoffs([dispatchRow(21, 'T-ROW')]), 1);
  assert.equal(courierRuns(sim), 2, 'one mail dispatch and one feed row: two events');

  for (let i = 0; i < 5; i += 1) {
    sync(sim, tasks, sense([mail]));
    assert.equal(sim.ingestHandoffs([dispatchRow(21, 'T-ROW')]), 0, 'a row delivered again (reconnect, overlapping poll) is ignored');
    runFor(sim, 3);
  }
  assert.equal(courierRuns(sim), 2, 'polling the same state five more times sends nobody');
});

test('first load: nothing that is already there is delivered', () => {
  const sim = createOfficeSim({ blueprint: BLUEPRINT, projects: PROJECTS, rng: createSeededRng(7) });
  sync(sim, [
    { id: 'T-OLD-1', project: 'alpha', title: 'old', state: 'running', stage: 'dev' },
    { id: 'T-OLD-2', project: 'beta', title: 'old', state: 'review', stage: 'review' },
  ], {
    stale_sensor: false,
    active_bots: [],
    dispatcher_status: {
      active: false,
      bot_working: false,
      recent_dispatches: [{ id: 'mail-old', to_agent: 'dev-alpha', project: 'alpha', created_at: T0_SEC }],
    },
  });
  runFor(sim, 5);
  assert.equal(courierRuns(sim), 0, 'the first snapshot is the starting state, not news');
});

test('old news is never animated: feed rows past their freshness are kept as seen and skipped', () => {
  const clock = { ms: T0_SEC * 1000 };
  const sim = makeSim({ clock });

  // A reconnect or a return to the tab hands over rows from minutes or hours ago
  const stale = [];
  for (let i = 0; i < 12; i += 1) stale.push(dispatchRow(700 + i, `T-STALE-${i}`, { happened_at: T0_SEC - 3600 + i }));
  assert.equal(sim.ingestHandoffs(stale), 0, 'hour-old rows send nobody');
  assert.equal(sim.ingestHandoffs([dispatchRow(720, 'T-MINUTES', { happened_at: T0_SEC - 61 })]), 0, 'so does one from just over a minute ago');
  assert.equal(sim.ingestHandoffs([dispatchRow(721, 'T-FRESH', { happened_at: T0_SEC - 3 })]), 1, 'a row from seconds ago is live');
  runFor(sim, 30);
  assert.equal(courierRuns(sim), 1);
  assert.equal(sim.ingestHandoffs(stale), 0, 'skipped rows stay seen');

  // With no clock from the host the sim judges nothing stale (plain embedding, older hosts)
  const noClock = makeSim();
  assert.equal(noClock.ingestHandoffs([dispatchRow(700, 'T-STALE-0', { happened_at: T0_SEC - 3600 })]), 1);
});

test('a delivery that waited too long for a courier is dropped, not played late', () => {
  const clock = { ms: T0_SEC * 1000 };
  const sim = makeSim({ clock });
  const burst = [];
  for (let i = 0; i < 6; i += 1) burst.push(dispatchRow(800 + i, `T-BURST-${i}`, { happened_at: T0_SEC - 1 }));
  assert.equal(sim.ingestHandoffs(burst), 6, 'six fresh events are all accepted');
  assert.equal(courierRuns(sim), 3, 'three couriers leave at once, three deliveries wait');

  // The tab is hidden: no frame runs while the wall clock moves on
  clock.ms += 5 * 60 * 1000;
  runFor(sim, 90);
  assert.equal(courierRuns(sim), 3, 'the three that waited five minutes are not played on return');
  assert.equal(sim.state.couriers.every((c) => c.phase === 'idle'), true, 'the couriers are free again');
});

test('dispatcher mail signal: delivered once while fresh, never after a stale sensor or with an old stamp', () => {
  const clock = { ms: T0_SEC * 1000 };
  const sense = (stale, list) => ({
    stale_sensor: stale,
    active_bots: [],
    dispatcher_status: { active: false, bot_working: false, recent_dispatches: list },
  });
  const mail = (id, createdAt) => ({ id, from_agent: 'bot:dispatcher', to_agent: 'dev-alpha', project: 'alpha', status: 'pending', created_at: createdAt });

  // Fresh: exactly once, however often the list is read again
  const sim = makeSim({ clock });
  sync(sim, [], sense(false, []));
  sync(sim, [], sense(false, [mail('m-fresh', T0_SEC - 100)]));
  sync(sim, [], sense(false, [mail('m-fresh', T0_SEC - 100)]));
  assert.equal(courierRuns(sim), 1, 'a dispatch published by the sensor a little late is still live');

  // First seen while the sensor is stale: not delivered then, and not when the sensor comes back
  sync(sim, [], sense(true, [mail('m-fresh', T0_SEC - 100), mail('m-during-stale', T0_SEC - 5)]));
  sync(sim, [], sense(false, [mail('m-fresh', T0_SEC - 100), mail('m-during-stale', T0_SEC - 5)]));
  assert.equal(courierRuns(sim), 1, 'what was skipped is never replayed');

  // An old stamp (the sensor backfilled, the page slept): not news
  sync(sim, [], sense(false, [mail('m-old', T0_SEC - 3600)]));
  assert.equal(courierRuns(sim), 1);

  // A later fresh one is still delivered: the gate only drops what is old
  sync(sim, [], sense(false, [mail('m-next', T0_SEC - 1)]));
  assert.equal(courierRuns(sim), 2);
});

test('dispatcher mail that names its task is the same event as that task arriving through the feed', () => {
  const sense = (list) => ({
    stale_sensor: false,
    active_bots: [],
    dispatcher_status: { active: false, bot_working: false, recent_dispatches: list },
  });
  const handOver = { id: 31, task_id: 'T-HAND', project: 'alpha', title: 'hand over', from_stage: 'dispatch', to_stage: 'dev', direction: 'advance' };
  const mail = { id: 'mail-31', to_agent: 'dev-alpha', project: 'alpha', created_at: T0_SEC, task_id: 'T-HAND' };

  const sim = makeSim();
  sync(sim, [], sense([]));
  assert.equal(sim.ingestHandoffs([handOver]), 1);
  sync(sim, [], sense([mail]));
  assert.equal(courierRuns(sim), 1, 'feed first, mail second: one delivery');

  const sim2 = makeSim();
  sync(sim2, [], sense([]));
  sync(sim2, [], sense([mail]));
  assert.equal(sim2.ingestHandoffs([handOver]), 0, 'mail first, feed second: one delivery');
  assert.equal(courierRuns(sim2), 1);
});

test('a relayed dispatch: the feed row runs at once, the mail about it heard two minutes later sends nobody', () => {
  const clock = { ms: T0_SEC * 1000 };
  const sense = (list) => ({
    stale_sensor: false,
    active_bots: [],
    dispatcher_status: { active: false, bot_working: false, recent_dispatches: list },
  });
  const task = { id: 'alpha-0101-aaaaaa', project: 'alpha', title: 'registered work', state: 'ready', stage: 'dev' };
  const mail = (id, createdAt) => ({ id, from_agent: 'sys:tt-sync', to_agent: 'bot:alpha-owner', project: 'alpha', status: 'pending', created_at: createdAt, task_id: task.id });

  // Registering a task writes its event row and mails the owner in the same second
  const sim = makeSim({ clock });
  sync(sim, [], sense([]));
  sync(sim, [task], sense([]));
  assert.equal(sim.ingestHandoffs([dispatchRow(801, task.id, { happened_at: T0_SEC })]), 1);
  assert.equal(courierRuns(sim), 1, 'the courier leaves with the event');

  // The sensor publishes that mail on its own schedule: the same hand-over, however late it is heard of
  clock.ms += 110_000;
  runFor(sim, 30);
  sync(sim, [task], sense([mail('mail-801', T0_SEC + 1)]));
  runFor(sim, 5);
  assert.equal(courierRuns(sim), 1, 'one dispatch, one courier run');

  // A separate mail about the same task ten minutes later is a new event
  clock.ms += 600_000;
  sync(sim, [task], sense([mail('mail-801', T0_SEC + 1), mail('mail-802', T0_SEC + 700)]));
  assert.equal(courierRuns(sim), 2);

  // So is the first mail ever sent about a task that arrived long ago: it matches no recent hand-over
  const clock2 = { ms: T0_SEC * 1000 };
  const sim2 = makeSim({ clock: clock2 });
  sync(sim2, [], sense([]));
  sync(sim2, [task], sense([]));
  assert.equal(sim2.ingestHandoffs([dispatchRow(811, task.id, { happened_at: T0_SEC })]), 1);
  clock2.ms += 900_000;
  runFor(sim2, 30);
  sync(sim2, [task], sense([mail('mail-812', T0_SEC + 890)]));
  assert.equal(courierRuns(sim2), 2, 'a reminder mailed fifteen minutes after the hand-over runs');
});

test('createHandoffFeed: entering starts at the newest row, each later row is handed out once', async () => {
  const rows = [];
  let serverNowSec = T0_SEC;
  let failNext = false;
  const calls = [];
  const load = async (query) => {
    calls.push(query);
    if (failNext) {
      failNext = false;
      throw new Error('offline');
    }
    const params = new URLSearchParams(query);
    const since = Number(params.get('since') || 0);
    const limit = Number(params.get('limit') || 30);
    const latestId = rows.length ? rows[rows.length - 1].id : 0;
    const page = params.has('since') ? rows.filter((r) => r.id > since).slice(0, limit) : rows.slice(-limit);
    return { ok: true, latest_id: latestId, now: serverNowSec, handoffs: page };
  };
  const addRows = (n) => {
    for (let i = 0; i < n; i += 1) rows.push({ id: (rows.length ? rows[rows.length - 1].id : 0) + 2, task_id: `T-${rows.length}` });
  };
  let localMs = (T0_SEC - 600) * 1000; // this browser's clock is ten minutes behind the server
  const feed = createHandoffFeed({ load, limit: 3, nowMs: () => localMs });

  // Before the first rebase a poll is a rebase: nothing from history
  addRows(5);
  assert.deepEqual(await feed.poll(), []);
  assert.equal(feed.cursor(), rows[rows.length - 1].id);
  assert.deepEqual(await feed.poll(), [], 'nothing new, nothing handed out');

  // New rows are handed out once
  addRows(2);
  const firstBatch = await feed.poll();
  assert.deepEqual(firstBatch.map((r) => r.id), rows.slice(-2).map((r) => r.id));
  assert.deepEqual(await feed.poll(), []);

  // A burst larger than a page is continued by the next poll, in order, with nothing lost
  addRows(7);
  const burstIds = rows.slice(-7).map((r) => r.id);
  const got = [];
  for (let i = 0; i < 4; i += 1) got.push(...(await feed.poll()).map((r) => r.id));
  assert.deepEqual(got, burstIds);

  // A failed poll hands out nothing and keeps its place
  addRows(1);
  failNext = true;
  assert.deepEqual(await feed.poll(), []);
  assert.deepEqual((await feed.poll()).map((r) => r.id), [rows[rows.length - 1].id]);

  // Leaving and coming back: rows that piled up meanwhile are history
  addRows(4);
  assert.deepEqual(await feed.rebase(), []);
  assert.deepEqual(await feed.poll(), [], 'nothing from before the return is replayed');
  addRows(1);
  assert.deepEqual((await feed.poll()).map((r) => r.id), [rows[rows.length - 1].id]);

  // The clock handed to the Office is the server's, whatever this browser's clock says
  assert.equal(Math.round(feed.serverNowMs() / 1000), T0_SEC);
  localMs += 42_000;
  assert.equal(Math.round(feed.serverNowMs() / 1000), T0_SEC + 42, 'and it keeps running between fetches');
  assert.ok(calls.every((q) => /^(limit=1|since=\d+&limit=3)$/.test(q)), 'only the two documented queries are sent');
});

test('wiring: the page owns one feed, re-bases it on entering the Office and hands the server clock to the sim', () => {
  const app = readFileSync(resolve(STATIC_DIR, 'app.js'), 'utf8');
  const view = readFileSync(resolve(STATIC_DIR, 'office/office-view.js'), 'utf8');
  const sim = readFileSync(resolve(STATIC_DIR, 'office/office-sim.js'), 'utf8');

  assert.ok(app.includes("createHandoffFeed({load:query=>api('/api/office/handoffs?'+query)})"));
  assert.ok(app.includes('entering?officeHandoffFeed.rebase():officeHandoffFeed.poll()'), 'entering the Office re-bases, a redraw inside it polls');
  assert.ok(app.includes("view==='office'?officeHandoffFeed.poll():Promise.resolve()"), 'live refreshes poll');
  assert.ok(app.includes("if(v!=='office')officeFeedLive=false;"), 'leaving marks the feed for a re-base');
  assert.ok(app.includes('serverNow:officeHandoffFeed.serverNowMs'));
  assert.ok(view.includes("wallClock: typeof options.serverNow === 'function' ? options.serverNow : null"));

  // Every courier run goes through the one gate; the frame-count timer it replaced is gone
  const enqueueCalls = sim.match(/enqueueCourierJob\(\{/g) || [];
  const channelTags = sim.match(/enqueueCourierJob\(\{\s*channel:/g) || [];
  assert.equal(enqueueCalls.length, 4, 'four sources: task diff (ship, move), mail signal, feed rows');
  assert.equal(channelTags.length, enqueueCalls.length, 'each of them names its channel');
  assert.equal(/TRANSITION_DEDUPE_TICKS|recentTransitionTicks/.test(sim), false);
});
