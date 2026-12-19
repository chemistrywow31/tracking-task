import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { RPG_DIR } from './rpg_view_family.mjs';
import { createFakeDocument, findAll, hasClass } from './rpg_test_dom.mjs';
import { createRpgView, saveRpgScene, restoreRpgScene } from '../../../src/tt/ui/static/rpg/rpg-view.js';
import { createRpgSim } from '../../../src/tt/ui/static/rpg/rpg-sim.js';
import { createCameraState } from '../../../src/tt/ui/static/rpg/rpg-render.js';
import { buildProjectBriefPayload, createRpgCommand, groupProjectTasks } from '../../../src/tt/ui/static/rpg/rpg-command.js';

const task = (id, project = 'alpha') => ({ id, title: id, project, state: 'running', stage: 'dev', complexity: 'C1' });
const byClass = (root, cls) => findAll(root, hasClass(cls))[0];
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('R5 shared rules are a pure leaf and the entire guild stays local, square and free of office imports', () => {
  const read = (name) => readFileSync(resolve(RPG_DIR, name), 'utf8');
  const leaf = read('shared-command-defs.js').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(leaf, /\bimport\b|\bfrom\s*['"]|\b(?:document|window|fetch)\b/);
  assert.match(read('../office/office-chrome-defs.js'), /from '\.\.\/rpg\/shared-command-defs\.js'/);
  assert.match(read('rpg-command.js'), /from '\.\/shared-command-defs\.js'/);
  for (const name of readdirSync(RPG_DIR).filter(n => /\.(js|css)$/.test(n))) {
    const src = read(name).replaceAll('http://www.w3.org/2000/svg', '');
    assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|<select\b|['"]select['"]|backdrop-filter|\p{So}|https?:\/\/|\.\.\/office\/|\bimport\s*\(/iu, name);
    assert.doesNotMatch(src, /border-radius:\s*[^0\s]/i, name);
  }
});

test('R5 hero click and nearby E open a read-only scroll, lead focus, possession, return and dressing work', async () => {
  const { container, winListeners } = createFakeDocument();
  const posts = [];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false });
  const view = createRpgView({
    container, getTasks: () => [task('a'), task('b', 'beta')],
    api: async () => ({ ok: true, asks: [] }),
    onBotTalk: async data => posts.push(data),
  });
  try {
    const root = view.mount();
    await tick();
    const { sim, camera, closeDrawer } = root._rpgDebug;
    const h = sim.heroes.get('alpha');
    h.x = camera.x;
    h.y = camera.y + 33;
    const canvas = byClass(root, 'rpg-canvas');
    sim.playerInput.clickTarget = { x: 100, y: 120 };
    for (const event of ['pointerdown', 'pointerup']) canvas.dispatch(event, { clientX: 720, clientY: 410 });
    assert.deepEqual(sim.playerInput.clickTarget, { x: 100, y: 120 });
    assert.equal(view.getDebugState().activeDrawer, 'project');
    assert.equal(byClass(root, 'rpg-scroll').dataset.rpgProject, 'alpha');
    assert.equal(byClass(root, 'rpg-control-select'), undefined);
    byClass(root, 'rpg-scroll-focus').click();
    const mob = sim.monsters.get(sim.realTaskToMonsterId.get('a'));
    assert.deepEqual([camera.targetX, camera.targetY], [mob.x, mob.y]);
    const badge = byClass(root, 'rpg-possession');
    assert.equal(badge.hidden, true);
    byClass(root, 'rpg-possess').click();
    assert.equal(sim.controlledId, 'alpha');
    assert.equal(badge.hidden, false);
    assert.equal(badge.textContent, '附身：alpha｜切回會長');
    assert.equal(byClass(root, 'rpg-possess').textContent, '切回會長');
    badge.click();
    assert.equal(sim.controlledId, 'player');
    assert.equal(badge.hidden, true);
    const input = byClass(root, 'rpg-brief-text');
    input.value = 'keep this draft';
    input.dispatch('input');
    closeDrawer();
    sim.player.x = h.x + 4;
    sim.player.y = h.y;
    for (const fn of winListeners.get('keydown')) fn({ code: 'KeyE', preventDefault() {} });
    assert.equal(view.getDebugState().activeDrawer, 'project');
    assert.equal(byClass(root, 'rpg-brief-text').value, input.value);
    assert.deepEqual(posts, []);
    byClass(root, 'rpg-dress').click();
    assert.equal(view.getDebugState().activeDrawer, 'wardrobe');
    const target = findAll(root, n => n.getAttribute('aria-label') === '換裝對象')[0];
    assert.ok(target.textContent.includes(h.name));
  } finally {
    view.unmount();
    globalThis.fetch = oldFetch;
  }
});

test('R5 briefing validates the flattened message, isolates projects and locks a retry to its UUID', async () => {
  const { doc, container } = createFakeDocument();
  const posts = [], toasts = [];
  let release;
  const c = createRpgCommand({
    doc, showToast: text => toasts.push(text), getProject: projectId => ({ projectId, tasks: [] }),
    onBotTalk(payload) {
      posts.push(payload);
      return new Promise(resolve => { release = resolve; });
    },
  });
  assert.equal(buildProjectBriefPayload('alpha', { text: '  ' }).ok, false);
  assert.equal(buildProjectBriefPayload('alpha', { text: 'a'.repeat(497) + '\nb' }).ok, false);
  assert.equal(buildProjectBriefPayload('alpha', { text: '任'.repeat(500) }).ok, true);
  c.mountScroll(container, 'alpha');
  const input = byClass(container, 'rpg-brief-text');
  input.value = ' A\n B ';
  input.dispatch('input');
  findAll(container, hasClass('rpg-chip-btn'))[2].click();
  const send = byClass(container, 'rpg-brief-send');
  send.click();
  assert.equal(send.disabled, true);
  assert.equal(input.disabled, true);
  assert.equal(await c.submitBrief('alpha'), false);
  assert.equal(posts.length, 1);
  assert.match(posts[0].request_id, /^[a-f0-9-]{36}$/);
  assert.deepEqual(posts[0], { message: 'A ／ B', priority: 3, project: 'alpha', target_role: 'dev', request_id: posts[0].request_id });
  c.mountScroll(container, 'beta');
  assert.equal(byClass(container, 'rpg-brief-text').value, '');
  release({ ok: false });
  await tick();
  c.mountScroll(container, 'alpha');
  assert.equal(byClass(container, 'rpg-brief-text').value, ' A\n B ');
  const retry = c.submitBrief('alpha');
  assert.deepEqual(posts[1], posts[0]);
  release({ ok: true, task_id: 'new-task', relay: { status: 'task_only' }, replayed: true });
  assert.equal(await retry, true);
  assert.equal(byClass(container, 'rpg-brief-text').value, '');
  assert.deepEqual(toasts, ['已建立任務排隊（new-task）']);
  c.getBrief('alpha').text = ' A\n B ';
  const another = c.submitBrief('alpha');
  assert.notEqual(posts[2].request_id, posts[0].request_id);
  release({ ok: false });
  await another;
  c.getBrief('alpha').priority = 2;
  const edited = c.submitBrief('alpha');
  assert.notEqual(posts[3].request_id, posts[2].request_id);
  release({ ok: true, task_id: 'next', relay: { status: 'queued', target: 'dev' } });
  await edited;
  assert.equal(toasts[1], '已建立任務並排入送出佇列（dev）');
  c.dispose();
});

test('R5 inline answers share the bounty draft, submit once and stamp the seal', async () => {
  const { doc, container } = createFakeDocument();
  const asks = ['alpha', 'beta'].map(project => ({ project, kind: 'tt_task', ask_id: 'ask-' + project, task_id: project }));
  const posts = [];
  let stamps = 0;
  const c = createRpgCommand({
    doc, sim: { playSealStamp() { stamps++; } }, getProject: projectId => ({ projectId, tasks: [] }),
    async callApi(path, body) {
      if (!body) return { ok: true, asks: asks.slice(stamps) };
      posts.push(body);
      return { ok: true };
    },
  });
  await c.refresh();
  c.mountDrawer(container);
  const text = byClass(container, 'rpg-ask-text');
  text.value = 'yes';
  text.dispatch('input');
  c.mountScroll(container, 'alpha');
  assert.equal(findAll(container, hasClass('rpg-ask-card')).length, 1);
  assert.equal(byClass(container, 'rpg-ask-text').value, 'yes');
  byClass(container, 'rpg-ask-send').click();
  assert.equal(await c.submit('ask-alpha'), false);
  await tick();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].answer_text, 'yes');
  assert.ok(posts[0].request_id);
  assert.equal(stamps, 1);
  assert.equal(c.getCount(), 1);
  c.dispose();
});

test('R5 scene is consumed once, URL project wins, blocked coordinates and missing heroes keep safe spawn', () => {
  const state = new Map();
  const win = { sessionStorage: { getItem: k => state.get(k), setItem: (k, v) => state.set(k, v), removeItem: k => state.delete(k) } };
  const make = () => {
    const sim = createRpgSim();
    sim.syncTasks([task('a'), task('b', 'beta')]);
    return sim;
  };
  const sim = make();
  sim.possessHero('alpha');
  const camera = createCameraState({ zoom: 1.48, followActive: false, x: 830, y: 680 });
  saveRpgScene(win, sim, camera);
  const key = 'tt.rpg.scene.v1';
  const saved = JSON.parse(state.get(key));
  const dest = make();
  const cam = createCameraState();
  restoreRpgScene(win, dest, cam);
  assert.equal(state.has(key), false);
  assert.equal(dest.controlledId, 'alpha');
  assert.deepEqual([cam.zoom, cam.followActive, cam.x, cam.y], [1.48, false, 830, 680]);
  for (const patch of [{ x: -4 }, { y: null }, { possessedProjectId: 'missing' }]) {
    state.set(key, JSON.stringify({ ...saved, ...patch }));
    const fresh = make();
    const spawn = [fresh.player.x, fresh.player.y];
    restoreRpgScene(win, fresh, createCameraState());
    assert.deepEqual([fresh.controlledId, fresh.player.x, fresh.player.y], ['player', ...spawn]);
    assert.equal(state.has(key), false);
  }
  state.set(key, JSON.stringify(saved));
  const fresh = make();
  const beta = fresh.heroes.get('beta');
  restoreRpgScene(win, fresh, cam, 'beta');
  assert.equal(fresh.controlledId, 'player');
  assert.deepEqual([cam.targetX, cam.targetY, cam.followActive], [beta.x, beta.y, false]);
  assert.equal(state.has(key), false);
  state.set(key, '{');
  assert.doesNotThrow(() => restoreRpgScene(win, fresh, cam));
  assert.doesNotThrow(() => restoreRpgScene({ get sessionStorage() { throw Error(); } }, fresh, cam));
});

test('R5 open tasks group by stage, and every project has at most one banner even across habitats', () => {
  const sim = createRpgSim();
  sim.syncTasks(Array.from({ length: 18 }, (_, i) => ({ ...task('t' + i, 'p' + i % 3), complexity: 'C' + Math.floor(i / 3) % 3 })));
  const banners = [...sim.banners.values()];
  const habitats = new Set([...sim.monsters.values()].filter(m => m.aggregated && m.projectId === 'p0').map(m => m.habitat));
  assert.ok(habitats.size > 1);
  assert.equal(banners.length, 3);
  assert.equal(new Set(banners.map(b => b.projectId)).size, banners.length);
  assert.equal(banners.reduce((n, b) => n + b.count, 0), 15);
  const groups = groupProjectTasks([{ taskId: 'a', stage: 'review' }, { taskId: 'b', stage: 'dev' }, { taskId: 'c', stage: 'dev', flags: ['decision'] }]);
  assert.deepEqual(groups.map(g => g.tasks.map(t => t.taskId)), [['c', 'b'], ['a']]);
});

test('R5 approaching the beacon queue still leaves E available for the station outside talking distance', () => {
  const sim = createRpgSim();
  sim.syncTasks([task('a')]);
  const beacon = sim.world.stations.emergency_beacon;
  Object.assign(sim.heroes.get('alpha'), { x: beacon.x, y: beacon.y + 34 });
  Object.assign(sim.player, { x: beacon.x + 64, y: beacon.y + 48 });
  assert.equal(sim.interactNearest().id, 'emergency_beacon');
  sim.player.x = beacon.x + 20;
  assert.equal(sim.interactNearest().projectId, 'alpha');
});
