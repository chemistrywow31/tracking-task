// Browser check of the overview preview, driven over the DevTools protocol with Node's built-in WebSocket.
// Usage: node tests/ui/js/stage2a_e2e.mjs <stub url> <output folder>
// The stub (tests/ui/stage2a_stub.py --serve-preview) must already run on 127.0.0.1. Chrome gets a temporary
// profile and is stopped by its own process id when the check ends.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [url, out] = process.argv.slice(2);
if (!url || !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(url) || !out) {
  console.error('usage: stage2a_e2e.mjs http://127.0.0.1:<port>/ <output folder>');
  process.exit(2);
}
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const profile = mkdtempSync(join(tmpdir(), 'tt-e2e-'));
const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
  `--user-data-dir=${profile}`, '--remote-debugging-port=0', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const RUN = Date.now().toString(36);  // fresh project ids on every run against the same stub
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
  const TECH = String.raw`/state=|wait_for|term_idle|runner|draft_rev|body_hash|sha256|\bbytes?\b|\bKB\b|needs_migration|too_many|\d\s*(?:h|m|min|s|sec|d)\b/i`;

  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
    await cdp.send('Page.navigate', { url });
    check(`${width}: overview renders`, await waitFor("document.querySelectorAll('.tt-kpi[data-kind]').length === 5"));
    await waitFor("document.getElementById('livePill').dataset.state === 'live'", 4000);
    await shot(`stage2a-${width}.png`);
    check(`${width}: no horizontal scroll`, await evaluate('document.documentElement.scrollWidth <= innerWidth'));
    check(`${width}: help text at least 13px`, await evaluate(`[...document.querySelectorAll('.tt-kpi-hint,.tt-muted,.tt-attn-reason,.tt-bar-day')]
      .every(n => parseFloat(getComputedStyle(n).fontSize) >= 13)`));
    check(`${width}: no technical strings`, await evaluate(`!${TECH}.test(document.body.innerText)`));
  }
  check('live pill shows live', await evaluate("document.getElementById('livePill').dataset.state === 'live'"));

  // Drill-down changes the URL; Back returns to the overview.
  await evaluate("document.querySelector('.tt-kpi[data-kind=needs_owner]').click()");
  check('drill-down updates URL', await waitFor("location.search === '?view=list&preset=owner'"));
  await evaluate('history.back()');
  check('back returns to overview', await waitFor("location.search === '' && !document.getElementById('dashboardView').hidden"));
  await waitFor("document.querySelectorAll('.tt-kpi[data-kind]').length === 5");

  // Open the dialog, type, let a background write arrive over SSE: the dialog stays open with its text.
  await evaluate("document.getElementById('newProject').click()");
  await waitFor("document.getElementById('projectDialog').open");
  await evaluate(`(() => { const i = document.querySelector('#projectDialog input[name=id]'); i.value = 'epsilon-${RUN}'; i.dispatchEvent(new Event('input')); })()`);
  const before = await evaluate("document.querySelector('.tt-dashboard') && window.ttPreview.live.getState().lastRev");
  await fetch(new URL('/api/projects', url), { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ request_id: crypto.randomUUID(), id: `bg-${RUN}`, label: `背景寫入 ${RUN}` }) });
  check('SSE delivers the background write', await waitFor(`window.ttPreview.live.getState().lastRev !== ${JSON.stringify(before)}`, 6000));
  await waitFor(`[...document.querySelectorAll('.tt-cell-name')].some(n => n.textContent.includes('背景寫入 ${RUN}'))`, 3000);
  check('dialog stays open with its text', await evaluate(`document.getElementById('projectDialog').open &&
    document.querySelector('#projectDialog input[name=id]').value === 'epsilon-${RUN}'`));
  await shot('stage2a-dialog.png');
  await evaluate("document.querySelector('#projectDialog button[type=submit]').click()");
  check('created project appears in the matrix', await waitFor(`[...document.querySelectorAll('.tt-cell-name')].some(n => n.textContent.includes('epsilon-${RUN}'))`));
  check('copyable bind line shown', await evaluate(`(document.querySelector('#projectDialog .tt-command')||{}).textContent?.startsWith('track project bind epsilon-${RUN} ')`));
  await shot('stage2a-created.png');
  await evaluate("[...document.querySelectorAll('#projectDialog .tt-done button')].find(b => b.textContent === '完成').click()");
  check('focus returns to the new-project button', await waitFor("!document.getElementById('projectDialog').open && document.activeElement && document.activeElement.id === 'newProject'"));

  const origin = new URL(url).origin;
  check('no requests leave the stub', requests.every(r => r.startsWith(origin) || r.startsWith('data:') || r === 'about:blank'),
    requests.filter(r => !r.startsWith(origin)).join(' '));
  check('no console errors', errors.length === 0, errors.join(' | '));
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
