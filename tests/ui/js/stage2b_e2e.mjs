// Browser walk-through of the main page after Stage 2b, driven over the DevTools protocol with Node's built-in WebSocket.
// Usage: node tests/ui/js/stage2b_e2e.mjs <preview url> <output folder> [<url of a preview without 003>]
// The preview (tests/ui/stage2b_preview.py --serve) must already run on 127.0.0.1. Chrome gets a temporary profile,
// no background networking, and is stopped by its own process id when the check ends.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [url, out, plainUrl] = process.argv.slice(2);
if (!url || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(url) || !out || (plainUrl && !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(plainUrl))) {
  console.error('usage: stage2b_e2e.mjs http://127.0.0.1:<port>/ <output folder>');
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
  const noScroll = () => evaluate('document.documentElement.scrollWidth <= innerWidth');
  const click = sel => evaluate(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b) return false; b.click(); return true; })()`);
  const rows = () => evaluate("[...document.querySelectorAll('#work .task')].length");
  const kpi = kind => evaluate(`+document.querySelector('.tt-kpi[data-kind="${kind}"] .tt-kpi-value')?.textContent`);
  // The overview re-renders once its fresh data arrives; wait for that so clicks hit the current nodes.
  const overview = async () => { const ok = await waitFor("!document.getElementById('dashboardView').hidden && !!document.querySelector('#dashboardView .tt-kpis .tt-kpi') && document.getElementById('work').hidden"); await sleep(800); return ok; };
  const live = (ms = 8000) => waitFor("document.getElementById('livePill').dataset.state === 'live'", ms);
  // Copy that must not reach the page: internal role names and raw codes.
  const BAD = /too_many_streams|state=|wait_for|runner=|term_idle/;

  for (const [w, h] of [[1440, 900], [390, 844]]) {
    const tag = w;
    await size(w, h);
    await cdp.send('Page.navigate', { url });
    check(`${tag}: bare / opens the overview`, await overview());
    check(`${tag}: live pill turns live`, await live());
    check(`${tag}: overview has no horizontal scroll`, await noScroll());
    const text = await evaluate("document.body.innerText");
    check(`${tag}: no internal names or raw codes`, !BAD.test(text), (text.match(BAD) || [''])[0]);
    check(`${tag}: tabs 總覽/列表/看板/草稿/平行 and one primary button`, await evaluate(`(() => {
      const names = [...document.querySelectorAll('header nav button')].filter(b => !b.hidden).map(b => b.textContent).join(',');
      return names === '總覽,列表,看板,草稿,平行' && document.querySelectorAll('header .primary').length === 1; })()`));
    if (w === 1440) {
      const caps = await evaluate("fetch('/api/dashboard').then(r => r.json()).then(d => d.capabilities)");
      check('1440: 003 and 004 together: both capabilities true', caps.task_parallel === true && caps.projects_table === true);
      // Board left on screen under another view: #work must really disappear.
      await click('#board');
      await waitFor("document.getElementById('work').classList.contains('board')");
      await click('#navDashboard');
      check('1440: board → overview hides the board', await overview() && await evaluate("getComputedStyle(document.getElementById('work')).display === 'none'"));
      await click('#board');
      await waitFor("document.getElementById('work').classList.contains('board')");
      await click('#navParallel');
      check('1440: board → parallel hides the board', await waitFor("!document.getElementById('parallelView').hidden && getComputedStyle(document.getElementById('work')).display === 'none'"));
      await cdp.send('Page.navigate', { url });
      check('1440: bare / with board saved still shows only the overview', await overview() && await evaluate("getComputedStyle(document.getElementById('work')).display === 'none'"));
      // Matrix overdue cell lists exactly its own count.
      const overdue = await evaluate("+document.querySelector('.tt-matrix li.tt-row .tt-cell[data-kind=\"overdue\"] .tt-cell-num').textContent");
      await click('.tt-matrix li.tt-row .tt-cell[data-kind="overdue"]');
      check(`1440: matrix overdue cell lists its ${overdue} task(s)`, await waitFor(`location.search.includes('preset=overdue') && document.querySelectorAll('#work .task').length === ${overdue}`), String(await rows()));
      await evaluate('history.back()');
      await overview();
      check('1440: trend sits under the matrix in the left column', await evaluate(`(() => {
        const m = document.querySelector('.tt-matrix').getBoundingClientRect(), t = document.querySelector('.tt-throughput').getBoundingClientRect(),
          a = document.querySelector('.tt-attention').getBoundingClientRect();
        return Math.abs(m.left - t.left) < 2 && t.top > m.bottom && t.right < a.left; })()`));
    } else {
      check('390: each figure hint pair stays on one line', await evaluate(`[...document.querySelectorAll('.tt-kpi-hint .tt-nowrap')].every(s => s.getClientRects().length === 1)`));
    }
    await evaluate('scrollTo(0,0)');
    await shot(`overview-${tag}.png`);

    // Figure drill-down: the list shows exactly the tasks the figure counted.
    const owners = await kpi('needs_owner');
    await click('.tt-kpi[data-kind="needs_owner"]');
    check(`${tag}: figure drill-down opens the list with the preset in the URL`,
      await waitFor("location.search.includes('preset=owner') && !document.getElementById('work').hidden && !document.getElementById('drill').hidden"));
    check(`${tag}: drill-down rows equal the figure (${owners})`, await waitFor(`document.querySelectorAll('#work .task').length === ${owners}`), String(await rows()));
    check(`${tag}: list has no horizontal scroll`, await noScroll());
    await evaluate('history.back()');
    check(`${tag}: back returns to the overview`, await overview());

    // Project drill-down from the health matrix.
    await click('.tt-matrix li.tt-row button.tt-cell-name');
    check(`${tag}: project drill-down`, await waitFor("location.search.includes('project=alpha') && document.getElementById('drillText').textContent.includes('alpha')"));
    check(`${tag}: project rows are that project only`, await waitFor("[...document.querySelectorAll('#work .task')].length > 0 && [...document.querySelectorAll('#work .task')].every(t => t.innerText.includes('alpha'))"));
    await evaluate('scrollTo(0,0)');
    await shot(`project-${tag}.png`);
    await evaluate('history.back()');
    await overview();

    // New project dialog.
    await click('#newProject');
    check(`${tag}: new-project dialog opens`, await waitFor("document.getElementById('projectDialog').open"), await evaluate("location.search + ' ' + !!document.getElementById('newProject')"));
    check(`${tag}: dialog has no horizontal scroll`, await noScroll());
    await shot(`project-dialog-${tag}.png`);
    await evaluate("document.getElementById('projectDialog').close()");

    // Parallel tab, from the top bar and straight from the URL.
    await click('#navParallel');
    check(`${tag}: parallel tab opens from the top bar`, await waitFor("location.search.includes('view=parallel') && !document.getElementById('parallelView').hidden && document.getElementById('dashboardView').hidden && !!document.getElementById('parallelTitle')"));
    check(`${tag}: parallel tab has no horizontal scroll`, await noScroll());
    check(`${tag}: pressed 平行 tab is an underline, not a filled button`, await evaluate(`(() => { const st = getComputedStyle(document.getElementById('navParallel'));
      return st.backgroundColor === 'rgba(0, 0, 0, 0)' && st.borderBottomWidth === '2px'; })()`));
    await evaluate('scrollTo(0,0)');
    await shot(`full-parallel-${tag}.png`);
    await cdp.send('Page.navigate', { url: url + '?view=parallel' });
    check(`${tag}: /?view=parallel opens the tab on load`, await waitFor("!document.getElementById('parallelView').hidden && !!document.getElementById('parallelTitle') && document.getElementById('dashboardView').hidden"));
    await cdp.send('Page.navigate', { url: url + '?view=drafts' }); // PR-5a: 草稿 left the top bar, the address still works
    check(`${tag}: ?view=drafts lists drafts only`, await waitFor("location.search.includes('view=drafts') && document.getElementById('drillText').textContent.includes('草稿')"));
  }

  // Full server: hold every stream slot, reload, expect polling; release the slots and expect live streaming again.
  // Streams of pages navigated away from free their slot on the next heartbeat, so fill twice around that.
  const holders = [];
  let refused = null;
  const fill = async () => {
    for (let i = 0; i < 17; i += 1) {
      const ctrl = new AbortController();
      const res = await fetch(url + 'api/events', { signal: ctrl.signal });
      if (res.status !== 200) { refused = res; await res.text(); return; }
      await res.body.getReader().read();
      holders.push({ ctrl });
    }
  };
  await fill();
  await sleep(16000);
  await fill();
  check('a full server answers 503 with Retry-After 5', refused && refused.status === 503 && refused.headers.get('retry-after') === '5');
  check('at most 16 streams at once', holders.length <= 16, String(holders.length));
  for (const [w, h] of [[1440, 900], [390, 844]]) {
    await size(w, h);
    await cdp.send('Page.navigate', { url });
    await overview();
    check(`${w}: full server switches to polling with a plain banner`,
      await waitFor("document.getElementById('livePill').dataset.state === 'polling' && !document.getElementById('liveBanner').hidden && document.getElementById('liveBanner').innerText.includes('每 15 秒')", 15000));
    check(`${w}: polling view has no horizontal scroll`, await noScroll());
    await evaluate('scrollTo(0,0)');
    await shot(`polling-${w}.png`);
  }
  for (const hold of holders) { hold.ctrl.abort(); }
  const back = Date.now();
  check('after slots free up the page returns to live streaming', await live(40000), `${Math.round((Date.now() - back) / 1000)} s`);
  check('banner hidden again', await evaluate("document.getElementById('liveBanner').hidden"));

  if (plainUrl) {  // without 003: no 平行 tab, the overview still works
    await size(390, 844);
    await cdp.send('Page.navigate', { url: plainUrl });
    check('390 without 003: overview renders and 平行 stays hidden', await overview() && await evaluate("document.getElementById('navParallel').hidden"));
    check('390 without 003: no horizontal scroll', await noScroll());
    await evaluate('scrollTo(0,0)');
    await shot('plain-overview-390.png');
  }
  const origins = [url, plainUrl].filter(Boolean).map(u => new URL(u).origin);
  check('no requests leave 127.0.0.1', requests.every(r => origins.some(o => r.startsWith(o)) || r.startsWith('data:') || r === 'about:blank'),
    requests.filter(r => !origins.some(o => r.startsWith(o))).join(' '));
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
