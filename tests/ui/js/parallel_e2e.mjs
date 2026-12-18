// Browser walk-through of the task-parallel tab, driven over the DevTools protocol with Node's built-in WebSocket.
// Usage: node tests/ui/js/parallel_e2e.mjs <preview url> <output folder> <seeded timeout request id> [<plain url>]
// The previews (tests/ui/parallel_preview.py --serve, and --serve --plain for the database without 003) must
// already run on 127.0.0.1. Chrome gets a temporary profile, no background networking, and is stopped by its own
// process id when the check ends.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [url, out, timeoutRequest, plainUrl] = process.argv.slice(2);
const LOCAL = /^http:\/\/127\.0\.0\.1:\d+\/?$/;
if (!url || !LOCAL.test(url) || !out || !/^[0-9a-f-]{36}$/.test(timeoutRequest || '') || (plainUrl && !LOCAL.test(plainUrl))) {
  console.error('usage: parallel_e2e.mjs http://127.0.0.1:<port>/ <output folder> <request id> [http://127.0.0.1:<port>/]');
  process.exit(2);
}
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const profile = mkdtempSync(join(tmpdir(), 'tt-e2e-'));
const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
  '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-default-browser-check',
  `--user-data-dir=${profile}`, '--remote-debugging-port=0', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: Boolean(ok), detail }); };

async function devtools() {
  const file = join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !existsSync(file); i += 1) await sleep(100);
  const port = readFileSync(file, 'utf8').split('\n')[0];
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  return targets.find(t => t.type === 'page').webSocketDebuggerUrl;
}

function client(ws) {
  let id = 0;
  const waiting = new Map(), listeners = [];
  ws.onmessage = e => {
    const msg = JSON.parse(e.data);
    if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); } else listeners.forEach(f => f(msg));
  };
  return {
    send: (method, params = {}) => new Promise(resolve => { id += 1; waiting.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); }),
    on: f => listeners.push(f),
  };
}

async function main() {
  const ws = new WebSocket(await devtools());
  await new Promise(r => { ws.onopen = r; });
  const cdp = client(ws);
  const errors = [], requests = [];
  cdp.on(m => {
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map(a => a.value).join(' '));
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(m.params.entry.text);
    if (m.method === 'Network.requestWillBeSent') requests.push(m.params.request.url);
  });
  for (const d of ['Runtime', 'Log', 'Network', 'Page']) await cdp.send(`${d}.enable`);
  const evaluate = async expr => (await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.result.value;
  const waitFor = async (expr, ms = 5000) => { for (let t = 0; t < ms; t += 100) { if (await evaluate(expr)) return true; await sleep(100); } return false; };
  const shot = async name => {
    const { result } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    writeFileSync(join(out, name), Buffer.from(result.data, 'base64'));
  };
  const size = (width, height) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
  const key = async (k, code = k) => {
    for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: k === 'Enter' ? 13 : k.charCodeAt(0), ...(type === 'keyDown' ? { text: k === 'Enter' ? '\r' : k } : {}) });
  };
  const mouseClick = async sel => {
    const r = await evaluate(`(() => { const b = document.querySelector('${sel}'); b.scrollIntoView({block: 'center'}); const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: r[0], y: r[1], button: 'left', clickCount: 1 });
  };
  const noScroll = () => evaluate('document.documentElement.scrollWidth <= innerWidth');
  const clickable = sel => evaluate(`(() => { const b = document.querySelector('${sel}'); if (!b) return false; b.scrollIntoView({block: 'center'});
    const r = b.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && (hit === b || b.contains(hit)); })()`);
  const hintsFit = () => evaluate(`[...document.querySelectorAll('#scopeEditor .padd input[placeholder]')].filter(i => !i.hidden && i.offsetWidth)
    .every(i => { const c = document.createElement('canvas').getContext('2d'); const st = getComputedStyle(i); c.font = st.font;
      return c.measureText(i.placeholder).width <= i.clientWidth - parseFloat(st.paddingLeft) - parseFloat(st.paddingRight) + 1; })`);
  const parText = "document.getElementById('parallelView').innerText";
  // Words that must not reach the tab: internal role names, raw codes, the gate release token.
  const BAD = String.raw`/協調者|擁有者|派工者|challenge|c-synthetic|must_serial|can_parallel|unmet_dependency|judged_serial|wait_for|owner/`;
  const openParallel = async () => {
    await evaluate("document.getElementById('navParallel').click()");
    return waitFor("document.querySelectorAll('#parallelView .pcard').length >= 6 && !!document.querySelector('#parallelView .pgatehead')");
  };

  // 1440: the tab, its sections and the read-only gate.
  await size(1440, 900);
  await cdp.send('Page.navigate', { url });
  check('1440: tab appears when 003 is installed', await waitFor("!document.getElementById('navParallel').hidden && document.querySelectorAll('.task').length > 0"));
  check('1440: parallel view renders groups, blocked and pending', await openParallel());
  await evaluate(`localStorage.setItem('gg.tracking.parallel.v1', JSON.stringify({'demo-new': ['${timeoutRequest}']}))`);
  await evaluate("document.querySelector('#parallelView .phead button').click()");
  check('timed-out request restored after reload', await waitFor(`${parText}.includes('逾時')`));
  await evaluate('scrollTo(0,0)');
  await shot('parallel-1440.png');
  check('1440: blocked cards keep their own height', await evaluate(`(() => { const cards = [...document.querySelectorAll('#parallelView .pcard[data-task]')];
    return cards.every(c => c.getBoundingClientRect().bottom - c.lastElementChild.getBoundingClientRect().bottom <= 20); })()`));
  check('1440: no horizontal scroll', await noScroll());
  const text = await evaluate(parText);
  check('external occupancy shown as untracked', text.includes('外部占用') && text.includes('未追蹤'));
  check('gate says it waits for you and to use the command line', text.includes('等你決定') && text.includes('track spec gate resolve demo-spec'));
  check('no gate release button', await evaluate("![...document.querySelectorAll('#parallelView button')].some(b => /解除|核准|approve/.test(b.textContent))"));
  check('no internal names or raw codes on the tab', await evaluate(`!${BAD}.test(${parText})`), (text.match(new RegExp(BAD.slice(1, -1))) || [''])[0]);
  check('manual limit source shown', text.includes('人工判斷要依序'));
  check('group lists both members', await evaluate("[...document.querySelectorAll('#parallelView .pcard')][0].innerText.includes('demo-ui') && [...document.querySelectorAll('#parallelView .pcard')][0].innerText.includes('demo-docs')"));

  // Keys meant for the list must not act on the hidden list while the tab is open.
  const before = await evaluate("fetch('/api/tasks').then(r => r.json()).then(d => JSON.stringify(d.tasks.map(t => [t.id, t.priority, t.paused])))");
  await evaluate('document.activeElement.blur()');
  await key('3'); await key(' ', 'Space'); await sleep(400);
  const after = await evaluate("fetch('/api/tasks').then(r => r.json()).then(d => JSON.stringify(d.tasks.map(t => [t.id, t.priority, t.paused])))");
  check('list shortcuts do nothing on the parallel tab', before === after);

  // Retry the timed-out request, then send another task to the external judge.
  await evaluate("[...document.querySelectorAll('#parallelView .preq button')].find(b => b.textContent === '重試').click()");
  check('retry queues a new attempt', await waitFor(`${parText}.includes('第 2 次') && document.getElementById('parallelLive').textContent.includes('已重新送出')`));
  await evaluate(`(() => { const card = document.querySelector('#parallelView .pcard[data-task="demo-api"]'); const d = card.querySelector('details'); d.open = true;
    const f = d.querySelector('form'); f.harness.value = 'offline-check'; f.requestSubmit(); })()`);
  check('judge request queued from the tab', await waitFor(`document.querySelector('#parallelView .pcard[data-task="demo-api"] .preqs')?.innerText.includes('排隊中')`));
  await evaluate(`document.querySelector('#parallelView .pcard[data-task="demo-api"]').scrollIntoView({block: 'center'})`);
  await shot('parallel-judge-1440.png');
  await evaluate("document.querySelector('#parallelView .pgate').scrollIntoView({block: 'center'})");
  await shot('parallel-gate-1440.png');
  // A background refresh must not wipe a form you are typing in, nor fold the panel you opened.
  await evaluate(`(() => { const f = document.querySelector('#parallelView .pcard[data-task="demo-api"] details form');
    f.harness.value = 'typing-now'; f.harness.focus(); })()`);
  await evaluate("window.dispatchEvent(new Event('focus'))"); await sleep(800);
  check('focus refresh keeps your typing', await evaluate(`document.querySelector('#parallelView .pcard[data-task="demo-api"] details form').harness.value === 'typing-now'`));
  await evaluate('document.activeElement.blur()');
  await evaluate("window.dispatchEvent(new Event('focus'))"); await sleep(800);
  check('focus refresh keeps an unsent value after you click away', await evaluate(`document.querySelector('#parallelView .pcard[data-task="demo-api"] details form').harness.value === 'typing-now'`));
  await evaluate(`(() => { const s = document.querySelector('#parallelView .pcard[data-task="demo-api"] details summary'); s.focus(); })()`);
  await evaluate("document.querySelector('#parallelView .pcard[data-task=\"demo-api\"] details form').harness.value = ''");
  await evaluate("window.dispatchEvent(new Event('focus'))"); await sleep(800);
  check('focus refresh leaves focus on the control you were on', await evaluate("document.activeElement && document.activeElement.tagName === 'SUMMARY'"));
  await evaluate('document.activeElement.blur()');
  await evaluate("document.querySelector('#parallelView .phead button').click()"); await sleep(800);
  check('refresh keeps the opened panel open', await evaluate(`document.querySelector('#parallelView .pcard[data-task="demo-api"] details').open`));

  // Work scope drawer: save, 422 on the field, 409 keeps the edit.
  await evaluate(`document.querySelector('#parallelView .pcard[data-task="demo-new"] .plink').click()`);
  check('scope drawer opens from the tab', await waitFor("!document.getElementById('scopeEditor').hidden && document.querySelectorAll('#scopeEditor fieldset').length === 3"));
  check('empty scope shows all three as pending', await evaluate("[...document.querySelectorAll('#scopeEditor input[type=radio]:checked')].map(r => r.value).join() === 'unknown,unknown,unknown'"));
  // After a refused save the focus belongs on the field's add-row input or its legend, never on the state radios.
  // {input: true}: the field has an add row, so only its input counts (not the legend).
  const focusOnField = (field, { input = false } = {}) => evaluate(`(() => { const a = document.activeElement, fs = document.querySelector('#scopeEditor fieldset[data-field=${field}]');
    if (!a || !fs || !fs.contains(a) || a.type === 'radio') return false;
    return (a.tagName === 'INPUT' && !!a.closest('.padd')) || (${!input} && a.tagName === 'LEGEND' && a.parentNode === fs); })()`);
  // The focused element draws the same ring as :focus-visible (2px solid, offset 2px), even after a mouse click.
  const focusRing = "(() => { const s = getComputedStyle(document.activeElement); return s.outlineStyle === 'solid' && s.outlineWidth === '2px' && s.outlineOffset === '2px'; })()";
  // The next POST to /inputs answers 422 with this field; every other request goes to the real fetch.
  const stub422 = field => evaluate(`(() => { const real = window.fetch; window.fetch = function (u, o) {
    if (o && o.method === 'POST' && String(u).includes('/inputs')) { window.fetch = real;
      return Promise.resolve(new Response(JSON.stringify({code: 'scope_invalid', field: ${JSON.stringify(field)}, message: 'e2e'}), {status: 422, headers: {'Content-Type': 'application/json'}})); }
    return real.apply(this, arguments); }; })()`);
  const focusDesc = "(() => { const a = document.activeElement; return a ? a.tagName + (a.type ? '[' + a.type + ']' : '') + ' ' + (a.getAttribute('aria-label') || a.value || a.textContent || '').slice(0, 20) : 'none'; })()";
  const pick = (name, value) => evaluate(`(() => { const r = document.querySelector('#scopeEditor input[name=${name}][value=${value}]'); r.checked = true; r.dispatchEvent(new Event('change')); })()`);
  await pick('dep', 'none'); await pick('res', 'set'); await pick('touch', 'none');
  await evaluate("document.querySelector('#scopeEditor form').requestSubmit()");
  check('"有內容" with nothing added is not saved as empty', await waitFor("!!document.querySelector('#scopeEditor fieldset[data-field=resources] .perr') && document.getElementById('scopeStatus').textContent.includes('沒有儲存')"));
  check('"有內容" with nothing added puts focus on that field\'s add-row input', await focusOnField('resources', { input: true }), await evaluate(focusDesc));
  await pick('res', 'none'); await pick('touch', 'set');
  check('scope tab shows as selected', await evaluate("document.getElementById('scopeTab').getAttribute('aria-pressed') === 'true'"));
  check('1440: add-row hints are not clipped', await hintsFit());
  await shot('scope-1440.png');
  const addTouch = async (domain, path) => evaluate(`(() => { const a = document.querySelector('#scopeEditor fieldset[data-field=touches] .padd');
    const [d, p] = a.querySelectorAll('input'); d.value = '${domain}'; p.value = '${path}'; [...a.querySelectorAll('button')].pop().click(); })()`);
  const save = () => evaluate("document.querySelector('#scopeEditor form').requestSubmit()");
  await addTouch('nowhere', 'src/new/'); await save();
  check('422 is shown on the range field', await waitFor("!!document.querySelector('#scopeEditor fieldset[data-field=touches] .perr')"));
  check('422 focus is on the failing add-row input, not a radio', await focusOnField('touches', { input: true }), await evaluate(focusDesc));
  await shot('scope-invalid-1440.png');
  await evaluate("document.querySelector('#scopeEditor fieldset[data-field=touches] .plist button').click()");
  await addTouch('app', 'src/new/'); await save();
  check('scope saves', await waitFor("document.getElementById('scopeStatus').textContent.includes('已儲存')"));
  await shot('scope-saved-1440.png');
  // A 422 on a field with no add row (依賴 is 「已確認沒有」) focuses that field's legend; saved with a real mouse click.
  await stub422('depends_known'); await mouseClick('#scopeEditor footer .primary');
  check('422 without an add row focuses the field legend', await waitFor("!!document.querySelector('#scopeEditor fieldset[data-field=add_edges] .perr')")
    && await evaluate("document.activeElement.tagName === 'LEGEND' && document.activeElement.parentNode.dataset.field === 'add_edges'"), await evaluate(focusDesc));
  check('legend focused after a mouse save shows the keyboard focus ring', await evaluate(focusRing), await evaluate(focusDesc));
  const onLegend = "document.activeElement.tagName === 'LEGEND' && document.activeElement.parentNode.dataset.field === 'add_edges'";
  const onFormError = "document.activeElement !== document.body && document.activeElement.matches('#scopeEditor form > .perr')";
  await stub422('remove_edges'); await save();
  check('422 on remove_edges focuses the 依賴 legend, not <body>', await waitFor(onLegend), await evaluate(focusDesc));
  check('422 on remove_edges is shown in the 依賴 field, not repeated on the form', await evaluate("document.querySelectorAll('#scopeEditor fieldset[data-field=add_edges] .perr').length === 1 && !document.querySelector('#scopeEditor form > .perr')")
    && await evaluate("document.getElementById('scopeStatus').textContent === '沒有儲存：請看上面標示的欄位'"), await evaluate("[...document.querySelectorAll('#scopeEditor .perr')].map(p => (p.closest('fieldset') ? 'fs:' + p.closest('fieldset').dataset.field : p.parentNode.tagName) + ' ' + p.textContent).join(' | ')"));
  await stub422(''); await save();
  check('422 without a field focuses the form message, not <body>', await waitFor(onFormError) && await evaluate(focusRing), await evaluate(focusDesc));
  await stub422('mystery'); await save();
  check('422 on an unknown field focuses the form message, not <body>', await waitFor(onFormError) && await evaluate(focusRing), await evaluate(focusDesc));
  // Someone else edits the scope; your unsaved edit must survive the 409.
  await evaluate(`(async () => { const s = await (await fetch('/api/parallel/tasks/demo-new/scope')).json();
    await fetch('/api/parallel/tasks/demo-new/inputs', {method: 'POST', headers: {'Content-Type': 'application/json',
      'X-CSRF-Token': document.querySelector('meta[name=csrf]').content}, body: JSON.stringify({request_id: crypto.randomUUID(),
      expected_ui_rev: s.ui_rev, scope: {revision: s.revision, resources: [{key: 'shared-runner', mode: 'shared', units: 1}]}})}); })()`);
  await addTouch('app', 'src/mine/'); await save();
  check('409 keeps your edit and shows the latest', await waitFor("!!document.querySelector('#scopeEditor .platest') && document.getElementById('scopeEditor').innerText.includes('src/mine/') && document.getElementById('scopeEditor').innerText.includes('shared-runner')"));
  check('1440: "改用最新內容" and save are not covered', await clickable('#scopeEditor .platest button') && await clickable('#scopeEditor footer .primary'));
  await evaluate("document.querySelector('#scopeEditor .platest button').scrollIntoView({block: 'end'})");
  await shot('scope-conflict-1440.png');
  await save();
  check('second save after the conflict succeeds', await waitFor("document.getElementById('scopeStatus').textContent.includes('第 3 版')"));
  await evaluate("document.getElementById('close').click()");
  check('closing the drawer returns to the tab', await waitFor("!document.getElementById('drawer').open && !document.getElementById('parallelView').hidden"));

  // Keyboard: the tab button is reachable and opens the view with Enter.
  await evaluate("document.getElementById('list').click()");
  check('list view comes back unchanged', await waitFor("document.getElementById('parallelView').hidden && !document.getElementById('work').hidden && document.querySelectorAll('.task').length === 8"));
  await evaluate("document.getElementById('navParallel').focus()");
  await key('Enter');
  check('keyboard opens the parallel tab', await waitFor("!document.getElementById('parallelView').hidden && document.activeElement.id === 'parallelTitle'"));

  for (const [width, height] of [[640, 900], [390, 844]]) {
    await size(width, height);
    await evaluate("document.querySelector('#parallelView .phead button').click()");
    await waitFor(`${parText}.includes('逾時')`);
    await evaluate('scrollTo(0,0)');
    await sleep(200);
    check(`${width}: no horizontal scroll on the tab`, await noScroll());
    if (width === 390) {
      await shot('parallel-390.png');
      await evaluate("document.querySelector('#parallelView .pgate').scrollIntoView({block: 'start'})");
      await shot('parallel-gate-390.png');
      await evaluate(`document.querySelector('#parallelView .pcard[data-task="demo-next"] .plink').click()`);
      await waitFor("!document.getElementById('scopeEditor').hidden");
      await pick('touch', 'set');
      check('390: add-row hints are not clipped', await hintsFit());
      await shot('scope-390.png');
      check('390: drawer has no horizontal scroll', await evaluate("document.getElementById('drawer').scrollWidth <= document.getElementById('drawer').clientWidth"));
      await addTouch('nowhere', 'docs/x/'); await save();
      check('390: 422 shown on the field', await waitFor("!!document.querySelector('#scopeEditor fieldset[data-field=touches] .perr')"));
      check('390: 422 focus is on the failing add-row input, not a radio', await focusOnField('touches', { input: true }), await evaluate(focusDesc));
      await evaluate("document.querySelector('#scopeEditor fieldset[data-field=touches] .perr').scrollIntoView({block: 'center'})");
      await shot('scope-invalid-390.png');
      await evaluate("[...document.querySelectorAll('#scopeEditor fieldset[data-field=touches] .plist button')].pop().click()");
      await evaluate(`(async () => { const s = await (await fetch('/api/parallel/tasks/demo-next/scope')).json();
        await fetch('/api/parallel/tasks/demo-next/inputs', {method: 'POST', headers: {'Content-Type': 'application/json',
          'X-CSRF-Token': document.querySelector('meta[name=csrf]').content}, body: JSON.stringify({request_id: crypto.randomUUID(),
          expected_ui_rev: s.ui_rev, scope: {revision: s.revision, resources: [{key: 'shared-runner', mode: 'shared', units: 1}]}})}); })()`);
      await addTouch('app', 'src/settings/menu/'); await save();
      check('390: 409 keeps your edit', await waitFor("!!document.querySelector('#scopeEditor .platest') && document.getElementById('scopeEditor').innerText.includes('src/settings/menu/')"));
      check('390: "改用最新內容" and save are not covered', await clickable('#scopeEditor .platest button') && await clickable('#scopeEditor footer .primary'));
      await evaluate("document.querySelector('#scopeEditor .platest button').scrollIntoView({block: 'end'})");
      await shot('scope-conflict-390.png');
      await evaluate("document.getElementById('close').click()");
    }
  }

  if (plainUrl) {  // Without 003 the tab stays hidden and the list is unchanged.
    await size(1440, 900);
    await cdp.send('Page.navigate', { url: plainUrl });
    check('without 003: list renders', await waitFor("document.querySelectorAll('.task').length === 8"));
    await sleep(500);
    check('without 003: tab and drawer tab hidden', await evaluate("document.getElementById('navParallel').hidden && document.getElementById('scopeTab').hidden"));
    await shot('plain-1440.png');
  }

  const allowed = [new URL(url).origin, plainUrl && new URL(plainUrl).origin].filter(Boolean);
  check('no requests leave 127.0.0.1', requests.every(r => allowed.some(o => r.startsWith(o)) || r.startsWith('data:') || r === 'about:blank'),
    requests.filter(r => !allowed.some(o => r.startsWith(o))).join(' '));
  // Expected HTTP answers (the 422/409 this walk provokes, the preview's missing model catalog) are not script errors.
  const scriptErrors = errors.filter(e => !e.startsWith('Failed to load resource'));
  check('no script errors', scriptErrors.length === 0, scriptErrors.join(' | '));
  ws.close();
}

let code = 1;
try {
  await main();
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' — ' + r.detail : ''}`);
  code = results.every(r => r.ok) ? 0 : 1;
} catch (e) {
  console.error('ERROR', e);
} finally {
  chrome.kill('SIGTERM');
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
process.exit(code);
