// PR-5b structural split of office-view.js (P2-5). Nothing here is about behaviour: the split moved code, and the
// unit tests and the real-browser E2E that were green before it are the proof of that. These checks keep the shape:
//   - office-view.js stays the single entry point with the same public surface, and stays small
//   - every file of the family is covered by the hygiene scans (the list cannot silently miss a new module)
//   - imports only go one way: office-view.js -> feature modules -> office-chrome-defs.js -> engine modules
//   - the shared state object: every state.<name> a module reads or writes has exactly one owner that publishes
//     it, and is writable only where a sibling really writes it
//   - every name a feature module takes from ctx is one the view (or a sibling) really provides
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { OFFICE_DIR, OFFICE_VIEW_FAMILY, readOfficeViewFamily } from './office_view_family.mjs';

const STATIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../src/tt/ui/static');
const read = (name) => readFileSync(resolve(OFFICE_DIR, name), 'utf8');
const SRC = Object.fromEntries(OFFICE_VIEW_FAMILY.map((name) => [name, read(name)]));

const VIEW = 'office-view.js';
const DEFS = 'office-chrome-defs.js';
const SNAPSHOT = 'office-snapshot.js';
// name on `const <name> = create…(ctx)` in the view -> file
const FEATURES = Object.freeze({
  dialogue: 'office-dialogue.js',
  panels: 'office-panels.js',
  popovers: 'office-popovers.js',
  input: 'office-input.js',
});
const ENGINE = Object.freeze([
  'office-audio.js', 'office-avatar.js', 'office-camera.js', 'office-cards.js', 'office-layout.js', 'office-packs.js',
  'office-pathfind.js', 'office-render.js', 'office-rig.js', 'office-sim.js',
]);

const PUBLIC_SURFACE = Object.freeze([
  'ASK_ANSWER_MAX_CHARS', 'ASK_OPTION_MAX_CHARS', 'BLOCKED_ASKS_STALE_MS', 'BOSS_CHAIR_REACH_PX', 'BOT_TALK_REACH_PX',
  'BRIEFING_LINE_JOINER', 'BRIEFING_MAX_CHARS', 'COMMAND_DECK_WIDTH_PX', 'DECK_ASK_PREVIEW', 'DECK_ATTENTION_PREVIEW',
  'E_CARD_ACTIONS', 'LIGHTING_MODE_ZH', 'OFFICE_LIGHTING_DEFAULT', 'OFFICE_LIGHTING_MODES', 'OFFICE_LIGHTING_STORAGE_KEY',
  'OFFICE_SCENE_STORAGE_KEY', 'SEAT_PUSH_MIN_ZOOM', 'SEAT_PUSH_MS', 'STATUS_DOCK', 'askAnswerSignature', 'askSignature',
  'askSourceLabel', 'asksForProject', 'botTalkSignature', 'buildAskAnswerPayload', 'buildOfficeCommandVerbs',
  'buildSceneSnapshot', 'createOfficeSelect', 'describeAskPicks', 'destroyOffice', 'easeInOutCubic', 'flattenBriefing',
  'formatAskAnsweredToast', 'formatDecisionSummary', 'groupAskOptions', 'isBossNearChair', 'loadLightingMode',
  'loadSceneSnapshot', 'makeAskRequestId', 'makeBotTalkRequestId', 'mergeHandoffHistory', 'nextLightingMode',
  'normalizeLightingMode', 'normalizeSceneSnapshot', 'renderOffice', 'resolveBossHudToggle', 'resolveBotTalkPlan',
  'resolveDraftRequestId', 'resolveLightingTheme', 'resolveOfficeEAction', 'resolveSceneRestore', 'resolveSeatCameraPose',
  'resolveStatusDockRect', 'resolveTalkTarget', 'saveLightingMode', 'saveSceneSnapshot', 'splitBlockedAsks',
  'unifyStatusTerms',
]);

const names = (block) => block.split(/[\s,]+/).filter(Boolean);
const importsOf = (src) => [...src.matchAll(/from '\.\/([\w-]+\.js)'/g)].map((m) => m[1]);

test('PR-5b entry point: app.js still loads the office through office-view.js alone, with the same exports as before the split', async () => {
  const appJs = readFileSync(resolve(STATIC_DIR, 'app.js'), 'utf8');
  const indexHtml = readFileSync(resolve(STATIC_DIR, 'index.html'), 'utf8');
  // One mention of an office module in the page shell, and it is the lazy import: the list page pays for none of it
  assert.deepEqual(appJs.match(/office\/[\w-]+\.js/g), ['office/office-view.js']);
  assert.match(appJs, /office:\(\)=>import\('\.\/office\/office-view\.js'\)/);
  assert.equal(/office\/[\w-]+\.js/.test(indexHtml), false, 'index.html preloads no office module');

  const view = await import('../../../src/tt/ui/static/office/office-view.js');
  assert.deepEqual(Object.keys(view).sort(), [...PUBLIC_SURFACE].sort());
  // The helpers are re-exported, not copied: the view and the modules run the very same functions
  const defs = await import('../../../src/tt/ui/static/office/office-chrome-defs.js');
  for (const name of PUBLIC_SURFACE) {
    if (name === 'renderOffice' || name === 'destroyOffice') continue;
    assert.equal(view[name], defs[name], `${name} is the office-chrome-defs.js export`);
  }
  assert.equal(typeof view.renderOffice, 'function');
  assert.equal(typeof view.destroyOffice, 'function');
  assert.equal(view.renderOffice(null), null, 'no container, no controller');
});

test('PR-5b size: the coordinator is at most 2,200 lines and no file of the family is a new monolith', () => {
  const lines = (name) => SRC[name].split('\n').length - 1;
  assert.ok(lines(VIEW) <= 2200, `office-view.js has ${lines(VIEW)} lines`);
  for (const name of OFFICE_VIEW_FAMILY) assert.ok(lines(name) <= 2200, `${name} has ${lines(name)} lines`);
});

test('PR-5b family: every office module is either an engine module or a listed member of the office-view family', () => {
  const onDisk = readdirSync(OFFICE_DIR).filter((f) => f.endsWith('.js')).sort();
  assert.deepEqual(onDisk, [...ENGINE, ...OFFICE_VIEW_FAMILY].sort());
  assert.deepEqual([...OFFICE_VIEW_FAMILY].sort(), [DEFS, VIEW, SNAPSHOT, ...Object.values(FEATURES)].sort());
  assert.equal(readOfficeViewFamily(), OFFICE_VIEW_FAMILY.map((name) => SRC[name]).join('\n'));
});

test('PR-5b hygiene: every file of the family has zero innerHTML, zero Unicode So emoji, zero native <select>, and no URL beyond the ones the single file already had', () => {
  // Only the two files that inherited the lounge TV code spell out a URL at all; the divergence meter adds one, the
  // href of its "open the site" link, which only a user click ever follows
  const ALLOWED_URLS = {
    [DEFS]: [
      'http://www.w3.org/2000/svg', 'https://www.youtube.com/watch?v=', 'https://www.youtube-nocookie.com/embed/',
      'https://chemistry-wow.com/worldline-detector/',
    ],
    'office-popovers.js': ['https://youtu.be/jfKfPfyJRdk'],
  };
  for (const name of OFFICE_VIEW_FAMILY) {
    const src = SRC[name];
    assert.equal(/(?:\.innerHTML|\.outerHTML|insertAdjacentHTML\s*\()/i.test(src), false, `${name} must not use innerHTML/outerHTML`);
    assert.equal(/innerHTML/.test(src), false, `${name} does not even mention innerHTML`);
    assert.equal(/\p{So}/u.test(src), false, `${name} must not contain Unicode So emoji`);
    assert.equal(/createElement\(\s*['"]select['"]/i.test(src), false, `${name} must not create a native <select>`);
    assert.equal(/@import|\bfetch\(\s*['"`]https?:/.test(src), false, `${name} loads nothing from outside`);
    const urls = src.match(/https?:\/\/[^\s'"`)]*/gi) || [];
    const allowed = ALLOWED_URLS[name] || [];
    for (const url of urls) assert.ok(allowed.some((prefix) => url.startsWith(prefix)), `${name}: unexpected URL ${url}`);
    if (!allowed.length) assert.deepEqual(urls, [], `${name} spells out no URL`);
  }
});

test('PR-5b imports: one way only (view -> feature modules -> chrome defs -> engine), and the whole office directory has no cycle', () => {
  const family = new Set(OFFICE_VIEW_FAMILY);
  const features = Object.values(FEATURES);
  // Engine modules know nothing of the view family
  for (const name of ENGINE) {
    assert.deepEqual(importsOf(read(name)).filter((dep) => family.has(dep)), [], `${name} imports no view-family module`);
  }
  // The leaf: engine modules only
  assert.deepEqual(importsOf(SRC[DEFS]).filter((dep) => family.has(dep)), []);
  // Feature modules and the snapshot: engine modules and the leaf, never the view and never each other
  for (const name of [...features, SNAPSHOT]) {
    assert.deepEqual(importsOf(SRC[name]).filter((dep) => family.has(dep) && dep !== DEFS), [], `${name} imports no sibling`);
  }
  // The coordinator is the only one that pulls the feature modules in, and it pulls in all of them
  const viewDeps = importsOf(SRC[VIEW]);
  for (const name of [...features, SNAPSHOT, DEFS]) assert.ok(viewDeps.includes(name), `office-view.js imports ${name}`);
  // No cycle anywhere under office/
  const graph = Object.fromEntries(readdirSync(OFFICE_DIR).filter((f) => f.endsWith('.js')).map((f) => [f, importsOf(read(f))]));
  const mark = {};
  const visit = (file, trail) => {
    assert.notEqual(mark[file], 'open', `import cycle: ${[...trail, file].join(' -> ')}`);
    if (mark[file]) return;
    mark[file] = 'open';
    for (const dep of graph[file] || []) visit(dep, [...trail, file]);
    mark[file] = 'done';
  };
  Object.keys(graph).forEach((file) => visit(file, []));
});

test('PR-5b shared state: each state.<name> has exactly one owner publishing it, writable only where a sibling writes it', () => {
  const ACCESSOR = /^ {4}(\w+): \{ get: \(\) => (\w+)(?:, set: \(v\) => \{ (\w+) = v; \})? \},$/gm;
  // `state.x` on the shared object; `sim.state.x` and the like are other objects
  const USE = /(?<![\w\])]\.)(?<!\w)state\.(\w+)\b(\s*(?:[-+*/|&]|\|\||&&|\?\?)?=(?!=)|\s*(?:\+\+|--))?/g;
  const owners = new Map();
  for (const name of OFFICE_VIEW_FAMILY) {
    for (const m of SRC[name].matchAll(ACCESSOR)) {
      assert.equal(m[2], m[1], `${name}: accessor ${m[1]} reads its own variable`);
      if (m[3]) assert.equal(m[3], m[1], `${name}: accessor ${m[1]} writes its own variable`);
      assert.equal(owners.has(m[1]), false, `state.${m[1]} is published once`);
      // The owner really declares it as a variable of its own
      assert.match(SRC[name], new RegExp(`^  let ${m[1]}\\b`, 'm'), `${name} owns ${m[1]}`);
      owners.set(m[1], { file: name, writable: Boolean(m[3]) });
    }
  }
  assert.ok(owners.size >= 40, `shared state is published through accessors (${owners.size})`);
  const used = new Map();
  for (const name of OFFICE_VIEW_FAMILY) {
    assert.equal(/(?:\+\+|--)\s*state\./.test(SRC[name]), false, `${name}: no prefix update on shared state`);
    for (const m of SRC[name].matchAll(USE)) {
      const owner = owners.get(m[1]);
      assert.ok(owner, `${name}: state.${m[1]} is published by nobody`);
      assert.notEqual(owner.file, name, `${name} owns ${m[1]} and uses the variable itself`);
      if (m[2]) assert.ok(owner.writable, `${name} writes state.${m[1]}, which is published read-only`);
      const u = used.get(m[1]) || used.set(m[1], { written: false }).get(m[1]);
      if (m[2]) u.written = true;
    }
  }
  for (const [name, owner] of owners) {
    assert.ok(used.has(name), `state.${name} is published by ${owner.file} and read by a sibling`);
    assert.equal(owner.writable, used.get(name).written, `state.${name} has a setter exactly when a sibling writes it`);
  }
});

test('PR-5b wiring: every name a module takes from ctx is provided, and the link() list matches the late-bound names', () => {
  const view = SRC[VIEW];
  const ctxBlock = view.match(/\n  const ctx = \{\n([\s\S]*?)\n  \};\n/);
  assert.ok(ctxBlock, 'the view builds one ctx object');
  const fromView = new Set(names(ctxBlock[1]));
  // What the view hands over exists when the factories run: declared above the ctx object, or a hoisted function
  const wiringAt = view.indexOf('  // ---------------- Module wiring');
  const ctxAt = view.indexOf(ctxBlock[0]);
  assert.ok(wiringAt > 0 && ctxAt > wiringAt);
  for (const name of fromView) {
    const decl = view.search(new RegExp(`^  (?:const|let) ${name}\\b`, 'm'));
    const isParam = new RegExp(`function createOfficeController\\([^)]*\\b${name}\\b`).test(view);
    const isFn = new RegExp(`^  (?:async )?function ${name}\\(`, 'm').test(view);
    assert.ok(isParam || isFn || (decl >= 0 && decl < ctxAt), `ctx.${name} exists before the modules are created`);
  }
  const provided = new Set(fromView);
  const apiOf = {};
  for (const [key, file] of Object.entries(FEATURES)) {
    const api = SRC[file].match(/\n    api: \{\n([\s\S]*?)\n    \},\n/);
    assert.ok(api, `${file} returns an api`);
    apiOf[key] = names(api[1]);
    for (const name of apiOf[key]) {
      assert.match(SRC[file], new RegExp(`^  (?:(?:async )?function ${name}\\(|(?:const|let) ${name}\\b)`, 'm'), `${file} defines ${name}`);
      assert.equal(provided.has(name), false, `${name} is provided once`);
      provided.add(name);
    }
    assert.ok(view.includes(`const ${key} = `), `the view creates ${key}`);
  }
  // Created first, then every api goes on ctx, then every module is linked: only after that may anything run
  const created = view.indexOf('const modules = [dialogue, panels, popovers, input];');
  const assigned = view.indexOf('for (const mod of modules) Object.assign(ctx, mod.api);');
  const linked = view.indexOf('for (const mod of modules) mod.link();');
  assert.ok(created > wiringAt && assigned > created && linked > assigned);

  for (const file of Object.values(FEATURES)) {
    const src = SRC[file];
    const early = src.match(/\(ctx\) \{\n  const \{\n([\s\S]*?)\n  \} = ctx;\n/);
    assert.ok(early, `${file} takes its dependencies from ctx`);
    // Taken while the factory runs: only what the view itself provides is there yet
    for (const name of names(early[1])) assert.ok(fromView.has(name), `${file}: ctx.${name} exists when the factory runs`);
    const late = src.match(/bound by link\(\) once all exist\.\n  let ([^;]*?);\n/);
    const link = src.match(/\n    link\(\) \{\n      \(\{\n([\s\S]*?)\n      \} = ctx\);\n    \},\n/);
    if (!link) {
      assert.ok(src.includes('\n    link() {},\n'), `${file} has nothing to link`);
      continue;
    }
    const linkNames = names(link[1]);
    assert.ok(late, `${file} declares its late-bound names`);
    assert.deepEqual(names(late[1]).sort(), [...linkNames].sort(), `${file}: link() binds exactly the names declared for it`);
    for (const name of linkNames) {
      assert.ok(provided.has(name) && !fromView.has(name), `${file}: ${name} comes from a sibling's api`);
      assert.equal(new RegExp(`^  (?:async )?function ${name}\\(`, 'm').test(src), false, `${file} does not also define ${name}`);
    }
  }
  // The view takes sibling functions from the api objects, each from the module that defines it
  for (const [key, file] of Object.entries(FEATURES)) {
    const taken = view.match(new RegExp(`\\n  const \\{\\n((?: {4}.*\\n)+) {2}\\} = ${key}\\.api;\\n`));
    assert.ok(taken, `the view reads ${key}.api`);
    for (const name of names(taken[1])) assert.ok(apiOf[key].includes(name), `${file} provides ${name}`);
  }
  // The snapshot runs after the wiring, so it may read anything that is on ctx by then
  const snap = SRC[SNAPSHOT].match(/\(ctx\) \{\n  const \{\n([\s\S]*?)\n  \} = ctx;\n/);
  for (const name of names(snap[1])) assert.ok(provided.has(name), `office-snapshot.js: ctx.${name} is provided`);
  assert.ok(view.indexOf('installOfficeViewSnapshot(ctx);') > linked);
});
