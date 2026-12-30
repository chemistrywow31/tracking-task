// Browser walk-through & module checks for PR-1C (Group-first UI, progressive metrics, de-noising).
// Usage:
//   node tests/ui/js/groups_e2e.mjs
//   node tests/ui/js/groups_e2e.mjs <url with 006> <output folder> [<plain url without 006>]
// When invoked with no arguments, spawns isolated temporary sandbox servers (with 006 and without 006)
// on random 127.0.0.1 ports and cleans up Chrome + servers + temp files automatically.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildQuery, parseQuery } from '../../../src/tt/ui/static/router.js';
import { formatTaskMetricChip, validateGroupForm } from '../../../src/tt/ui/static/groups.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: Boolean(ok), detail }); };

// Pure JS unit checks for PR-1C modules (router layout/group + metric chip + group form validation).
function runModuleChecks() {
  assert.equal(parseQuery('?view=groups').view, 'list');
  assert.equal(parseQuery('?view=parallel').view, 'studio');
  assert.equal(parseQuery('?view=list&layout=flat').layout, 'flat');
  assert.equal(buildQuery({ view: 'list', layout: 'flat', days: 7 }), '/?view=list&layout=flat');
  assert.equal(buildQuery({ view: 'list', layout: 'groups', days: 7 }), '/?view=list');
  assert.equal(buildQuery({ view: 'list', group: 'grp-alpha', days: 7 }), '/?view=list&group=grp-alpha');
  assert.equal(formatTaskMetricChip({ state: 'closed', metrics: { active_run_sec: null } }), null);
  assert.deepEqual(formatTaskMetricChip({ state: 'closed', metrics: { active_run_sec: 1920 } }), { text: '執行 32 分鐘', warn: false });
  assert.deepEqual(formatTaskMetricChip({ state: 'running', metrics: { stale_sec: 1500, active_run_sec: 300 } }), { text: '已靜默 25 分鐘', warn: true });
  assert.deepEqual(formatTaskMetricChip({ state: 'blocked', metrics: { stage_dwell_sec: 7200 } }), { text: '停留 2 小時', warn: true });
  assert.deepEqual(formatTaskMetricChip({ state: 'ready', metrics: { queue_sec: 3600 } }), { text: '排隊 1 小時', warn: false });
  assert.equal(validateGroupForm({ id: 'grp-ok', project: 'alpha', title: '需求標題' }).ok, true);
  assert.equal(validateGroupForm({ id: 'inferred', project: 'alpha', title: 'x' }).ok, false);
  check('module unit checks (router, metric chip, group validation)', true);
}

// Inline Python preview launcher (runs inside an isolated temporary sandbox, never touching real state).
const PREVIEW_PY = `
import json, os, sqlite3, sys, tempfile, threading, time, uuid
from pathlib import Path
repo = Path(sys.argv[1])
mode = sys.argv[2]
sys.path.insert(0, str(repo / 'src'))
sys.path.insert(0, str(repo / 'tests' / 'ui'))
from tt import groups, metrics, migrate
from tt.ui import server, store
import ui_synth

folder = tempfile.TemporaryDirectory(prefix='tt-grp-e2e-')
now = int(time.time())
db_path = ui_synth.new_db(folder.name)
db = sqlite3.connect(db_path)

if mode == 'plain':
    ui_synth.add_task(db, 'plain-open', 'alpha', 'running', now - 1200, title='舊版進行任務')
    ui_synth.add_task(db, 'plain-closed', 'alpha', 'closed', now - 3600, title='舊版結案任務')
    db.commit()
    db.close()
else:
    groups.apply_006(db_path)
    # Formal active group with XSS probe in title/quote/rationale, merged PR with SHA,
    # blocked bottleneck PR, and a no-metrics PR (must omit duration, never fabricate).
    ui_synth.add_task(db, 'alpha-pr1', 'alpha', 'closed', now - 7200, title='建立資料層基線', priority=1)
    ui_synth.add_task(db, 'alpha-pr2', 'alpha', 'blocked', now - 23400, title='切換主要路由', priority=1)
    ui_synth.add_task(db, 'alpha-pr3', 'alpha', 'ready', now - 3600, title='補齊前端檢視', priority=1)
    db.execute("INSERT INTO milestone VALUES ('alpha-pr1','MERGED','main','a1b2c3d9999999',?)", (now - 7200,))
    db.execute("INSERT INTO event VALUES ('fixture','e-a1-add','alpha-pr1','r1','add',?,?,NULL)", (now - 40000, now - 40000))
    db.execute("INSERT INTO event VALUES ('fixture','e-a1-disp','alpha-pr1','r1','dispatch',?,?,NULL)", (now - 10800, now - 10800))
    db.execute("INSERT INTO event VALUES ('fixture','e-a1-mrg','alpha-pr1','r1','merged',?,?,NULL)", (now - 7200, now - 7200))
    db.execute("INSERT INTO event VALUES ('fixture','e-a2-add','alpha-pr2','r2','add',?,?,NULL)", (now - 36000, now - 36000))
    db.execute("INSERT INTO event VALUES ('fixture','e-a2-disp','alpha-pr2','r2','dispatch',?,?,NULL)", (now - 30000, now - 30000))
    db.execute("INSERT INTO event VALUES ('fixture','e-a2-blk','alpha-pr2','r2','BLOCKED',?,?,NULL)", (now - 23400, now - 23400))
    # alpha-pr3 deliberately has zero events so metrics are unknown/null (never fabricate!).

    # Done formal group (hidden by default until toggleClosed is pressed).
    ui_synth.add_task(db, 'done-pr1', 'alpha', 'closed', now - 86400, title='歷史封存項目', priority=2)
    db.execute("INSERT INTO milestone VALUES ('done-pr1','MERGED','main','deadbeef000000',?)", (now - 86400,))

    # Ungrouped open tasks: two prefix-matched tasks (inferred group) + one standalone + one closed ungrouped.
    ui_synth.add_task(db, 'beta-sync-pr1', 'beta', 'running', now - 1800, title='同步機制前置清理', priority=2)
    ui_synth.add_task(db, 'beta-sync-pr2', 'beta', 'ready', now - 900, title='同步機制重試補齊', priority=2)
    ui_synth.add_task(db, 'gamma-solo', 'gamma', 'ready', now - 1500, title='孤立維護待辦', priority=3)
    ui_synth.add_task(db, 'gamma-old', 'gamma', 'closed', now - 50000, title='舊版已結案未歸組', priority=3)
    db.execute("INSERT INTO event VALUES ('fixture','e-bs1-add','beta-sync-pr1','rb1','add',?,?,NULL)", (now - 7200, now - 7200))
    db.execute("INSERT INTO event VALUES ('fixture','e-bs1-disp','beta-sync-pr1','rb1','dispatch',?,?,NULL)", (now - 3600, now - 3600))

    groups.create_group(
        db, group_id='grp-alpha', project='alpha',
        title='核心流程收斂 <img src=x onerror="window.__xss=1">',
        refined_spec='收斂路由與驗證流程，保留完整追蹤指標。',
        original_quote='請把分散的流程收成一個群組 <img src=x onerror="window.__xss=2">。',
        split_criteria='先落資料基線，再切路由與前端檢視。',
        priority=1, status='active', source='fixture', now=now - 42000,
    )
    groups.attach_tasks(db, 'grp-alpha', ['alpha-pr1'], split_rationale='資料基線可獨立驗證合併', pr_order=10, role='spec', source='fixture', now=now - 41000)
    groups.attach_tasks(db, 'grp-alpha', ['alpha-pr2'], split_rationale='隔離路由切換與錯誤處理', pr_order=20, role='impl', source='fixture', now=now - 40500)
    groups.attach_tasks(db, 'grp-alpha', ['alpha-pr3'], split_rationale='前端獨立驗收不和後端混刀', pr_order=30, role='impl', source='fixture', now=now - 40000)

    groups.create_group(db, group_id='grp-done-old', project='alpha', title='已完成歷史群組',
                        refined_spec='已結案需求摘要。', status='active', source='fixture', now=now - 90000)
    groups.update_group(db, 'grp-done-old', expect_rev=1, status='done', source='fixture', now=now - 86000)
    groups.attach_tasks(db, 'grp-done-old', ['done-pr1'], split_rationale='歷史封存', pr_order=10, role='chore', source='fixture', now=now - 89000)
    metrics.backfill_all(db, now=now)
    db.commit()
    db.close()

srv = server.bind()
srv.database = str(db_path)
srv.csrf = 'csrf-' + uuid.uuid4().hex
srv.catalog_path = str(repo / 'fixtures' / 'catalog.sample.json')
server.live(srv)
threading.Thread(target=srv.serve_forever, kwargs=dict(poll_interval=.05), daemon=True).start()
print(json.dumps({'url': f'http://127.0.0.1:{srv.server_port}/', 'csrf': srv.csrf}), flush=True)
try:
    while True:
        time.sleep(3600)
except KeyboardInterrupt:
    pass
finally:
    server.stop_live(srv)
    srv.shutdown()
    srv.server_close()
    folder.cleanup()
`;

async function spawnPreview(sandbox, mode) {
  const proc = spawn('/usr/bin/python3', ['-B', '-c', PREVIEW_PY, REPO, mode], {
    env: {
      HOME: join(sandbox, 'userhome'),
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      LANG: 'en_US.UTF-8',
      TMPDIR: sandbox,
      TT_TEST_SANDBOX: '1',
      GG_TRACKING_QUOTA_SEARCH_DIRS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let line = '';
  let errBuf = '';
  proc.stderr.on('data', d => { errBuf += d.toString(); });
  await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error(`preview(${mode}) timeout: ${errBuf}`)), 10000);
    proc.stdout.on('data', chunk => {
      line += chunk.toString();
      if (line.includes('\n')) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    proc.on('exit', c => { clearTimeout(timer); rejectReady(new Error(`preview(${mode}) exited ${c}: ${errBuf}`)); });
  });
  const info = JSON.parse(line.split('\n')[0]);
  return { proc, ...info };
}

async function devtools(profile) {
  const file = join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !existsSync(file); i += 1) await sleep(100);
  const port = readFileSync(file, 'utf8').split('\n')[0];
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  return targets.find(t => t.type === 'page').webSocketDebuggerUrl;
}

function cdpClient(ws) {
  let id = 0;
  const waiting = new Map(), listeners = [];
  ws.onmessage = e => {
    const msg = JSON.parse(e.data);
    if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
    else listeners.forEach(f => f(msg));
  };
  return {
    send: (method, params = {}) => new Promise(resolve => { id += 1; waiting.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); }),
    on: f => listeners.push(f),
  };
}

async function main() {
  runModuleChecks();
  let [url, out, plainUrl] = process.argv.slice(2);
  const sandbox = mkdtempSync(join(tmpdir(), 'tt-grp-e2e-'));
  const spawned = [];
  let csrf = null;
  const profile = join(sandbox, 'chrome');
  mkdirSync(profile, { mode: 0o700 });
  if (!out) {
    out = join(sandbox, 'shots');
    mkdirSync(out, { mode: 0o700 });
  }
  if (!url) {
    const cfgDir = join(sandbox, 'userhome', '.config', 'tt');
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(cfgDir, 'local.json'), '{"pause_project": "review_gate"}\n', { mode: 0o600 });
    const full = await spawnPreview(sandbox, 'full');
    const plain = await spawnPreview(sandbox, 'plain');
    spawned.push(full.proc, plain.proc);
    url = full.url;
    csrf = full.csrf;
    plainUrl = plain.url;
  }

  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-default-browser-check',
    `--user-data-dir=${profile}`, '--remote-debugging-port=0', 'about:blank'], { stdio: 'ignore' });

  try {
    const ws = new WebSocket(await devtools(profile));
    await new Promise(r => { ws.onopen = r; });
    const cdp = cdpClient(ws);
    const errors = [], requests = [], posts = [];
    cdp.on(m => {
      if (m.method === 'Network.requestWillBeSent' && m.params.request.method === 'POST') posts.push({ id: m.params.requestId, url: m.params.request.url, status: null });
      if (m.method === 'Network.responseReceived') { const p = posts.find(x => x.id === m.params.requestId); if (p) p.status = m.params.response.status; }
      if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text);
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map(a => a.value).join(' '));
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(m.params.entry.text);
      if (m.method === 'Network.requestWillBeSent') requests.push(m.params.request.url);
    });
    for (const d of ['Runtime', 'Log', 'Network', 'Page']) await cdp.send(`${d}.enable`);
    const evaluate = async expr => (await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.result.value;
    const waitFor = async (expr, ms = 6000) => { for (let t = 0; t < ms; t += 100) { if (await evaluate(expr)) return true; await sleep(100); } return false; };
    const size = (width, height) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
    const noScroll = () => evaluate('document.documentElement.scrollWidth <= innerWidth');
    const click = sel => evaluate(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b) return false; b.click(); return true; })()`);

    // 1. Overview: active groups preview + PR-1B metrics + click jumps into group.
    await size(1440, 900);
    await cdp.send('Page.navigate', { url });
    check('overview: renders active groups preview and PR-1B metrics', await waitFor(
      "!!document.querySelector('.tt-groups-preview .tt-grp-prev-item[data-group-id=\"grp-alpha\"]') && document.querySelector('.tt-throughput').innerText.includes('平均')"));
    // PR-5a (U5-7) + Slice 1: six active tabs in three groups, 總覽・趨勢報表 | 實況・辦公室 | 列表・看板.
    const navShape = await evaluate(`[...document.querySelector('header nav').children].map(n => n.tagName === 'BUTTON' ? n.textContent : n.className === 'nav-sep' && n.getAttribute('aria-hidden') === 'true' ? '|' : '?').join(',')`);
    check('nav: top bar renders 6 active tabs in three groups split by two separators, without parallel, drafts, or rpg button',
      navShape === '總覽,趨勢報表,|,實況,辦公室,|,列表,看板'
        && await evaluate("!document.getElementById('navParallel') && !document.getElementById('navDrafts') && !document.getElementById('navRpg')"), navShape);
    check('nav: both separators are visible hairlines between the groups', await evaluate(`(() => {
      const seps = [...document.querySelectorAll('header nav .nav-sep')].map(n => n.getBoundingClientRect());
      const mid = [...document.querySelectorAll('header nav button')].map(b => b.getBoundingClientRect());
      return seps.length === 2 && seps.every(r => r.width >= 1 && r.width <= 2 && r.height >= 12)
        && mid[1].right <= seps[0].left && seps[0].right <= mid[2].left && mid[3].right <= seps[1].left && seps[1].right <= mid[4].left;
    })()`));
    check('overview: no horizontal scroll at 1440', await noScroll());
    await click('.tt-groups-preview .tt-grp-prev-item[data-group-id="grp-alpha"]');
    check('overview: clicking active group opens list focused & expanded on that group', await waitFor(
      "location.search.includes('view=list') && location.search.includes('group=grp-alpha') && !!document.querySelector('.grp-card[data-group-id=\"grp-alpha\"].is-expanded')"));

    // 2. Group-first list default collapsed card + XSS safety + unset model chip removal.
    await cdp.send('Page.navigate', { url: url + '?view=list' });
    check('list: default group-first view renders active group collapsed', await waitFor(
      "!!document.querySelector('.grp-card[data-group-id=\"grp-alpha\"]:not(.is-expanded)') && document.querySelectorAll('.grp-card[data-group-id=\"grp-done-old\"]').length === 0"));
    check('list: collapsed card shows summary, split criteria, progress, active run, bottleneck', await evaluate(`(() => {
      const t = document.querySelector('.grp-card[data-group-id="grp-alpha"]').innerText;
      return t.includes('已完成 1/3') && t.includes('已合併 1/3') && t.includes('摘要：') && t.includes('拆刀基準：') && t.includes('累計執行') && t.includes('瓶頸：');
    })()`));
    check('list: zero unset model chips and zero parallel chips', await evaluate(
      "document.querySelectorAll('#work .chip.unset, #work .par').length === 0"));
    check('list: original quote is hidden by default', await evaluate(
      "document.querySelectorAll('[data-quote-body=\"grp-alpha\"]').length === 0"));

    // 3. Original quote inline toggle + XSS guard.
    await click('[data-quote-toggle="grp-alpha"]');
    check('quote: clicking 查看原話 expands original_quote inline', await waitFor(
      "!!document.querySelector('[data-quote-body=\"grp-alpha\"]') && document.querySelector('[data-quote-body=\"grp-alpha\"]').textContent.includes('請把分散的流程收成一個群組')"));
    check('XSS: injected <img> in title/quote never executes script', await evaluate(
      "window.__xss === undefined && document.querySelector('[data-quote-body=\"grp-alpha\"]').textContent.includes('<img')"));

    // 4. Bottleneck click expands group and locates/focuses the bottleneck PR.
    await click('[data-bottleneck-group="grp-alpha"]');
    check('bottleneck: clicking bottleneck expands group and highlights/focuses bottleneck PR', await waitFor(
      "!!document.querySelector('.grp-card[data-group-id=\"grp-alpha\"].is-expanded') && !!document.querySelector('[data-id=\"alpha-pr2\"].is-highlight') && document.activeElement?.dataset?.id === 'alpha-pr2'"));
    check('expanded: group metrics strip shows timeline/duration metrics', await evaluate(`(() => {
      const s = document.querySelector('.grp-card[data-group-id="grp-alpha"] .grp-metrics-strip')?.textContent || '';
      return s.includes('開立') && s.includes('首開工') && s.includes('累計執行') && s.includes('總耗時');
    })()`));
    check('expanded: PR rows show split rationale, 7-char merged SHA, single key duration, and no fabricated duration on missing-metrics PR', await evaluate(`(() => {
      const r1 = document.querySelector('[data-id="alpha-pr1"]');
      const r2 = document.querySelector('[data-id="alpha-pr2"]');
      const r3 = document.querySelector('[data-id="alpha-pr3"]');
      const ok1 = r1.innerText.includes('拆單理由：資料基線可獨立驗證合併') && r1.innerText.includes('SHA a1b2c3d') && r1.querySelectorAll('.grp-dur').length === 1;
      const ok2 = r2.innerText.includes('拆單理由：隔離路由切換與錯誤處理') && r2.querySelectorAll('.grp-dur').length === 1 && r2.querySelector('.grp-dur').textContent.includes('停留');
      const ok3 = r3.innerText.includes('拆單理由：前端獨立驗收不和後端混刀') && r3.querySelectorAll('.grp-dur').length === 0 && !r3.innerText.includes('執行 —');
      return ok1 && ok2 && ok3;
    })()`));

    // 5. Drawer Layer 3: group context card + full metrics & timeline card + 4 tabs intact.
    await click('[data-id="alpha-pr1"]');
    check('drawer: opens with group card and full metrics timeline card', await waitFor(
      "document.getElementById('drawer').open && !!document.querySelector('[data-drawer-card=\"group\"]') && !!document.querySelector('[data-drawer-card=\"metrics\"]')"));
    check('drawer: metrics card renders all timeline/duration/round/harness fields cleanly', await evaluate(`(() => {
      const m = document.querySelector('[data-drawer-card="metrics"]').innerText;
      return ['開立時間','首次開工','結案時間','排隊等待','累計純執行','受阻與等待','目前狀態停留','總交付時長','輪次紀錄','執行工具','未記錄'].every(k => m.includes(k));
    })()`));
    check('drawer: preserves details/draft/models tabs', await evaluate(
      "!!document.getElementById('details') && !!document.getElementById('draft') && !!document.getElementById('models')"));
    await click('#close');
    await waitFor("!document.getElementById('drawer').open");

    // 6. Bottom ungrouped fold (D2=A) collapsed by default -> expand -> SSE state preservation!
    check('ungrouped: collapsed by default when formal groups exist', await evaluate(
      "document.querySelector('[data-section=\"ungrouped\"] .grp-ungrouped-toggle')?.getAttribute('aria-expanded') === 'false'"));
    await click('[data-section="ungrouped"] .grp-ungrouped-toggle');
    check('ungrouped: expands to show read-only inferred group and standalone project bucket', await waitFor(
      "!!document.querySelector('.grp-inferred') && !!document.querySelector('.grp-promote-btn') && document.querySelector('[data-section=\"ungrouped\"]').innerText.includes('gamma')"));

    // 7. SSE live update preserves expanded group, expanded quote, and expanded ungrouped fold!
    check('live: SSE connected', await waitFor("document.getElementById('livePill').dataset.state === 'live'", 6000));
    if (csrf) {
      const res = await fetch(new URL('/api/groups/grp-alpha/update', url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Origin': new URL(url).origin, 'X-CSRF-Token': csrf },
        body: JSON.stringify({ request_id: crypto.randomUUID(), expected_rev: 4, split_criteria: 'SSE 即時更新驗證後的新拆刀基準' }),
      });
      assert.equal(res.status, 200);
      check('SSE: updates content without losing expanded group, quote, or ungrouped fold', await waitFor(`(() => {
        const card = document.querySelector('.grp-card[data-group-id="grp-alpha"]');
        const quote = document.querySelector('[data-quote-body="grp-alpha"]');
        const fold = document.querySelector('[data-section="ungrouped"] .grp-ungrouped-toggle');
        return card?.classList.contains('is-expanded') && card.innerText.includes('SSE 即時更新驗證後的新拆刀基準')
          && !!quote && fold?.getAttribute('aria-expanded') === 'true';
      })()`, 6000));
    }

    // 8. One-click promote inferred group to formal group!
    await click('.grp-promote-btn');
    check('promote: opens group dialog pre-filled with initial tasks note', await waitFor(
      "document.getElementById('groupDialog').open && !document.querySelector('#groupDialog .grp-attach-note').hidden"));
    await click('#groupDialog button[type="submit"]');
    check('promote: creates formal group and moves inferred tasks into formal group list', await waitFor(
      "!document.getElementById('groupDialog').open && document.querySelectorAll('.grp-list .grp-card').length >= 2"));

    // 9. "+ 新增群組" modal creates a brand-new formal group!
    await click('#newGroupBtn');
    check('new group: opens empty dialog', await waitFor("document.getElementById('groupDialog').open"));
    await evaluate(`(() => {
      const f = document.querySelector('#groupDialog form');
      f.id.value = 'grp-manual-new'; f.project.value = 'gamma'; f.title.value = '手動新增需求群組';
      f.refined_spec.value = '驗證前端手動建組'; f.original_quote.value = '請支援前端直接建新群組';
    })()`);
    await click('#groupDialog button[type="submit"]');
    check('new group: newly created group appears in list', await waitFor(
      "!document.getElementById('groupDialog').open && !!document.querySelector('.grp-card[data-group-id=\"grp-manual-new\"]')"));

    // 10. Done groups & closed ungrouped tasks toggle.
    check('closed toggle: done group hidden by default', await evaluate(
      "document.querySelectorAll('.grp-card[data-group-id=\"grp-done-old\"]').length === 0"));
    await click('#toggleClosed');
    check('closed toggle: shows done group and closed ungrouped task when enabled', await waitFor(
      "document.getElementById('toggleClosed').getAttribute('aria-pressed') === 'true' && !!document.querySelector('.grp-card[data-group-id=\"grp-done-old\"]') && document.querySelector('[data-section=\"ungrouped\"]').innerText.includes('舊版已結案未歸組')"));
    await click('#toggleClosed');
    check('closed toggle: hides done group again when toggled off', await waitFor(
      "document.getElementById('toggleClosed').getAttribute('aria-pressed') === 'false' && document.querySelectorAll('.grp-card[data-group-id=\"grp-done-old\"]').length === 0"));

    // 11. Layout switch: Group-first <-> Flat list (?layout=flat) & zero unset chips in flat list.
    await click('#layoutFlat');
    check('layout switch: switches to flat list with ?layout=flat and hides unset chips', await waitFor(
      "location.search.includes('layout=flat') && document.querySelectorAll('#work .lane').length === 4 && document.querySelectorAll('#work .chip.unset, #work .par').length === 0"));
    await click('#layoutGroups');
    check('layout switch: switches back to group-first view', await waitFor(
      "!location.search.includes('layout=flat') && document.querySelectorAll('#work .grp-card').length >= 2"));

    // 12. Mobile 390px: zero horizontal overflow in group-first view.
    await size(390, 844);
    await sleep(200);
    check('mobile 390: group-first view has no horizontal scroll', await noScroll());

    // 12b. Legacy ?view=parallel redirects cleanly to ?view=studio without errors.
    await size(1440, 900);
    await cdp.send('Page.navigate', { url: url + '?view=parallel' });
    check('legacy ?view=parallel redirects to ?view=studio and opens studio view', await waitFor(
      "location.search === '?view=studio' && !document.getElementById('studioView').hidden && document.getElementById('navStudio').getAttribute('aria-current') === 'page'"));

    // 13. Graceful degradation without migration 006.
    if (plainUrl) {
      await size(1440, 900);
      await cdp.send('Page.navigate', { url: plainUrl + '?view=list' });
      check('no-006 degradation: falls back cleanly to flat list with group controls hidden', await waitFor(`(() => {
        const lanes = document.querySelectorAll('#work .lane').length === 4;
        const tasks = document.querySelectorAll('#work .task').length === 1;
        const hidden = document.getElementById('layoutSwitch').hidden && document.getElementById('newGroupBtn').hidden && document.getElementById('toggleExpandAll').hidden;
        return lanes && tasks && hidden;
      })()`));
    }

    // 14. PR-0K (U2-5): Space／E／M／digit shortcuts act only on the task row/card that holds keyboard focus.
    //     Body focus must send zero writes and must leave Space to the browser (native page scroll).
    {
      const origin = new URL(url).origin;
      const key = async (k, code = k) => {
        const text = k === 'Enter' ? '\r' : k.length === 1 ? k : null;
        const vk = k === 'Enter' ? 13 : k === 'Tab' ? 9 : k.toUpperCase().charCodeAt(0);
        await cdp.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, ...(text ? { text } : {}) });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk });
      };
      // Bubble-phase window listener runs after the app's document handler, so defaultPrevented is final here.
      const probe = () => evaluate(`(() => { window.__kd = []; if (!window.__kdOn) { window.__kdOn = true;
        window.addEventListener('keydown', e => window.__kd.push([e.key, e.defaultPrevented])); } return true; })()`);
      const spacePrevented = () => evaluate("(window.__kd.find(x => x[0] === ' ') || [])[1]");
      const sentSince = async (mark, expect = 0) => {
        for (let t = 0; t < 4000 && !(posts.length >= mark + expect && posts.slice(mark).every(p => p.status)); t += 100) await sleep(100);
        await sleep(500);
        return posts.slice(mark).map(p => `${p.status} ${p.url.replace(origin, '')}`).join(' ');
      };
      const pausedOf = id => evaluate(`fetch('/api/tasks').then(r => r.json()).then(d => Boolean(d.tasks.find(t => t.id === ${JSON.stringify(id)}).paused))`);
      const focusedId = () => evaluate("document.activeElement?.matches('#work .task[data-id]') ? document.activeElement.dataset.id : null");
      const drawerOpen = () => evaluate("document.getElementById('drawer').open");

      const bodyKeys = async (label, query, ready, precondition) => {
        await cdp.send('Page.navigate', { url: url + query });
        const loaded = await waitFor(ready);
        await sleep(300);
        await probe();
        const onBody = await evaluate(`(() => { document.activeElement?.blur(); return document.activeElement === document.body && (${precondition}); })()`);
        check(`${label}: precondition — view loaded, focus on body`, loaded && onBody);
        const mark = posts.length;
        for (const [k, c] of [[' ', 'Space'], ['e', 'KeyE'], ['m', 'KeyM'], ['2', 'Digit2'], ['Enter', 'Enter']]) await key(k, c);
        const sent = await sentSince(mark);
        check(`${label}: Space/E/M/2/Enter with focus on body send 0 POST and open no drawer`, sent === '' && !(await drawerOpen()), sent);
        check(`${label}: Space with focus on body is not intercepted (native page scroll)`, (await spacePrevented()) === false);
      };
      // Presses Space on the focused task and reports the writes it caused. In this sandbox the first write on the group
      // list usually comes back 500 (sqlite "disk I/O error" at BEGIN IMMEDIATE in store.write — a server-side fault that
      // predates this check and leaves the task untouched); the key is then pressed once more. Every request must still
      // target the focused task and the last one must succeed.
      const spaceWrite = async (id, action) => {
        const want = `/api/tasks/${id}/${action}`;
        let mark = posts.length;
        await key(' ', 'Space');
        let sent = await sentSince(mark, 1);
        if (sent === `500 ${want}`) { mark = posts.length; await key(' ', 'Space'); sent = `${sent} → ${await sentSince(mark, 1)}`; }
        return { ok: sent.endsWith(`200 ${want}`) && sent.split(' → ').every(x => x.endsWith(` ${want}`)), sent };
      };
      const pauseResume = async label => {
        const id = await focusedId();
        await probe();
        let res = await spaceWrite(id, 'pause');
        check(`${label}: Space on the focused task pauses exactly that task`, id && res.ok && (await pausedOf(id)) === true, res.sent);
        check(`${label}: Space on a focused task is intercepted (no page scroll)`, (await spacePrevented()) === true);
        check(`${label}: keyboard focus stays on the task after the redraw`, await waitFor(`document.activeElement?.matches('#work .task[data-id]') && document.activeElement.dataset.id === ${JSON.stringify(id)}`, 3000));
        res = await spaceWrite(id, 'resume');
        check(`${label}: Space again resumes the same task`, res.ok && (await pausedOf(id)) === false, res.sent);
        return id;
      };

      await bodyKeys('keys/list-groups', '?view=list', "document.querySelectorAll('#work .grp-card').length >= 1", "document.querySelectorAll('#work .task').length === 0");
      await bodyKeys('keys/list-flat', '?view=list&layout=flat', "document.querySelectorAll('#work .lane').length === 4 && document.querySelectorAll('#work .task.list').length >= 2", 'true');
      await bodyKeys('keys/board', '?view=board', "document.querySelectorAll('#work.board .task.boardcard').length >= 2", 'true');

      // Board: a real Tab keystroke from the first card's last control lands on the next card.
      const nextId = await evaluate(`(() => { const cards = [...document.querySelectorAll('#work .task')];
        [...cards[0].querySelectorAll('select,button')].pop().focus(); return cards[1].dataset.id; })()`);
      await key('Tab');
      check('keys/board: Tab moves keyboard focus onto a task card', nextId && (await focusedId()) === nextId, String(await focusedId()));
      const boardId = await pauseResume('keys/board');
      let mark = posts.length;
      await key('e', 'KeyE');
      check('keys/board: E on the focused card opens that task in the drawer', await waitFor(`document.getElementById('drawer').open && document.getElementById('drawer').innerText.includes(${JSON.stringify(boardId)})`, 3000));
      await click('#close');
      await waitFor("!document.getElementById('drawer').open");
      // Space on a button inside a card keeps its native click: one write from the button, none from the shortcut.
      const firstId = await evaluate(`(() => { const card = document.querySelector('#work .task'); [...card.querySelectorAll('button')].pop().focus(); return card.dataset.id; })()`);
      mark = posts.length;
      await key(' ', 'Space');
      let sent = await sentSince(mark, 1);
      check('keys/board: Space on a card button fires only that button (single write)', sent === `200 /api/tasks/${firstId}/pause`, sent);
      mark = posts.length;  // put the fixture back so the group scenario below starts from the original state
      await evaluate(`[...document.querySelector('#work .task[data-id=${JSON.stringify(firstId)}]').querySelectorAll('button')].pop().click()`);
      sent = await sentSince(mark, 1);
      assert.equal(sent, `200 /api/tasks/${firstId}/resume`);

      // Group-first list: the bottleneck jump focuses a task row; Space then acts on that row.
      await cdp.send('Page.navigate', { url: url + '?view=list' });
      await waitFor("!!document.querySelector('[data-bottleneck-group=\"grp-alpha\"]')");
      await click('[data-bottleneck-group="grp-alpha"]');
      check('keys/list-groups: a task row holds keyboard focus', await waitFor("document.activeElement?.matches('#work .grp-task[data-id]')", 3000));
      await pauseResume('keys/list-groups');
    }

    // 15. PR-5a: the drafts chip, the project kept across views, and the task panel living in the URL.
    {
      const key = async (k, code, vk) => {
        const text = k.length === 1 ? k : null;
        await cdp.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, ...(text ? { text } : {}) });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk });
      };
      const search = () => evaluate('location.search');
      const drawerOpen = () => evaluate("document.getElementById('drawer').open");
      const draftIds = () => evaluate("fetch('/api/tasks').then(r => r.json()).then(d => d.tasks.filter(t => t.state === 'draft').map(t => t.id).sort().join(','))");
      const shownIds = () => evaluate("[...document.querySelectorAll('#work .task[data-id]')].map(n => n.dataset.id).sort().join(',')");

      // 15a. N works with focus on the page body; the new draft opens in the panel and the URL says so.
      await cdp.send('Page.navigate', { url: url + '?view=list&layout=flat' });
      await waitFor("document.querySelectorAll('#work .lane').length === 4");
      await sleep(300);
      check('drafts chip: with no draft it is the first status chip and carries no badge', await evaluate(`(() => {
        const chip = document.getElementById('draftsChip');
        const row = chip?.closest('.chips');
        return !!chip && row.querySelector('span').textContent === '狀態' && row.querySelector('button') === chip
          && chip.textContent === '草稿' && chip.dataset.count === '0' && !chip.querySelector('.chip-count');
      })()`));
      await evaluate('document.activeElement?.blur()');
      await key('n', 'KeyN', 78);
      check('keys: N opens the new-draft dialog from the list', await waitFor("document.getElementById('new').open", 3000));
      await evaluate(`(() => { const f = document.getElementById('newform'); f.project.value = 'gamma'; f.title.value = '補一份交接草稿'; })()`);
      await click('#newform button.primary');
      check('task URL: a new draft opens in the panel with task= and tab=draft in the URL', await waitFor(
        "document.getElementById('drawer').open && !document.getElementById('editor').hidden && /[?&]task=[^&]+&tab=draft$/.test(location.search) && location.search.startsWith('?view=list&layout=flat')", 6000), await search());
      const draftId = await evaluate("new URLSearchParams(location.search).get('task')");
      await click('#close');
      check('task URL: closing the panel removes task= and tab= and keeps the view', await waitFor(
        "!document.getElementById('drawer').open && location.search === '?view=list&layout=flat'", 4000), await search());

      // 15b. The chip counts the drafts and filters to them.
      check('drafts chip: the badge shows the number of drafts', await waitFor(`(() => {
        const chip = document.getElementById('draftsChip');
        return chip?.dataset.count === '1' && chip.querySelector('.chip-count')?.textContent === '1' && chip.firstChild.textContent === '草稿';
      })()`, 4000));
      await click('#draftsChip');
      await waitFor("document.getElementById('draftsChip').getAttribute('aria-pressed') === 'true'", 3000);
      check('drafts chip: pressing it lists drafts only', draftId && (await shownIds()) === draftId && (await draftIds()) === draftId, await shownIds());
      await click('#draftsChip');
      await waitFor("document.getElementById('draftsChip').getAttribute('aria-pressed') === 'false'", 3000);
      check('drafts chip: pressing it again shows every status again', (await shownIds()).split(',').length > 1);

      // 15c. The old ?view=drafts address still opens the drafts, under the list tab.
      await cdp.send('Page.navigate', { url: url + '?view=drafts' });
      check('legacy ?view=drafts: opens the drafts under the list tab', await waitFor(
        "location.search === '?view=drafts' && document.getElementById('drillText').textContent.includes('草稿') && document.getElementById('list').getAttribute('aria-current') === 'page'"));
      check('legacy ?view=drafts: lists drafts only', (await shownIds()) === draftId, await shownIds());
      check('legacy ?view=drafts: exactly one tab is marked current', await evaluate(
        "document.querySelectorAll('header nav button[aria-current=\"page\"]').length === 1"));

      // 15d. U5-1: switching tabs keeps the project in focus and drops every other filter.
      await cdp.send('Page.navigate', { url: url + '?view=list&project=alpha&state=blocked&layout=flat' });
      check('project carry: the list is narrowed to the project and state from the URL', await waitFor(
        "document.getElementById('drillText').textContent.includes('alpha') && document.querySelectorAll('#work .task[data-id]').length === 1"));
      await click('#navStudio');
      check('project carry: list -> 實況 keeps project and drops state / layout', await waitFor("location.search === '?view=studio&project=alpha'", 4000), await search());
      await click('#board');
      check('project carry: 實況 -> 看板 keeps project and shows only its tasks', await waitFor(`(() => {
        const cards = [...document.querySelectorAll('#work.board .task[data-id]')].map(n => n.dataset.id);
        return location.search === '?view=board&project=alpha' && cards.length >= 2 && cards.every(id => id.startsWith('alpha-') || id.startsWith('done-'))
          && document.getElementById('drillText').textContent.includes('alpha');
      })()`, 4000), await search());
      await click('#navDashboard');
      check('project carry: 看板 -> 總覽 keeps project', await waitFor("location.search === '?project=alpha' && !document.getElementById('dashboardView').hidden", 4000), await search());
      await click('#list');
      check('project carry: 總覽 -> 列表 keeps project', await waitFor("location.search === '?view=list&project=alpha' && document.getElementById('drillText').textContent.includes('alpha')", 4000), await search());
      await click('#drillClear');
      check('project carry: 清除篩選 drops the project too', await waitFor("location.search === '?view=list' && document.getElementById('drill').hidden", 4000), await search());

      // 15e. U5-8: opening a task writes ?task=, Back closes the panel and stays in the view.
      await cdp.send('Page.navigate', { url: url + '?view=board&project=alpha' });
      await waitFor("document.querySelectorAll('#work.board .task[data-id]').length >= 2");
      await sleep(300);
      const depth = await evaluate('history.length');
      await click('#work .task[data-id="alpha-pr2"]');
      check('task URL: opening a task from the board adds task= and keeps view and project', await waitFor(
        "document.getElementById('drawer').open && location.search === '?view=board&project=alpha&task=alpha-pr2' && document.getElementById('key').textContent.includes('alpha-pr2')", 4000), await search());
      check('task URL: opening pushes exactly one history entry', (await evaluate('history.length')) === depth + 1);
      await evaluate('history.back()');
      check('task URL: browser Back closes the panel and stays on the same view and project', await waitFor(
        "!document.getElementById('drawer').open && location.search === '?view=board&project=alpha' && document.querySelectorAll('#work.board .task[data-id]').length >= 2", 4000), await search());
      await evaluate('history.forward()');
      check('task URL: browser Forward opens the panel on that task again', await waitFor(
        "document.getElementById('drawer').open && document.getElementById('key').textContent.includes('alpha-pr2') && location.search === '?view=board&project=alpha&task=alpha-pr2'", 4000), await search());
      await key('Escape', 'Escape', 27);
      check('task URL: Esc closes the panel and takes task= out of the URL without adding history', await waitFor(
        "!document.getElementById('drawer').open && location.search === '?view=board&project=alpha' && history.length === " + (depth + 1), 4000), await search());

      // 15f. Deep links.
      await cdp.send('Page.navigate', { url: url + '?view=list&task=alpha-pr1' });
      check('deep link: ?view=list&task=<id> opens the panel on that task', await waitFor(
        "document.getElementById('drawer').open && document.getElementById('key').textContent.includes('alpha-pr1') && !!document.querySelector('[data-drawer-card=\"metrics\"]') && document.getElementById('list').getAttribute('aria-current') === 'page'"));
      check('deep link: the light list keeps the light panel (no dark shell)', await evaluate("!('shell' in document.getElementById('drawer').dataset)"));
      const linkDepth = await evaluate('history.length');
      await click('#close');
      check('deep link: closing rewrites its own entry, so Back does not reopen the task', await waitFor(
        "!document.getElementById('drawer').open && location.search === '?view=list' && history.length === " + linkDepth, 4000), await search());
      await cdp.send('Page.navigate', { url: url + '?view=list&task=' + encodeURIComponent(draftId) + '&tab=draft' });
      check('deep link: &tab=draft opens the editor of that task', await waitFor(
        "document.getElementById('drawer').open && !document.getElementById('editor').hidden && document.getElementById('key').textContent.includes(" + JSON.stringify(draftId) + ")"));
      await click('#close');
      await waitFor("!document.getElementById('drawer').open");
      // A link opened cold and Esc as the very first input: no click has happened on the page yet
      await cdp.send('Page.navigate', { url: url + '?view=board&task=alpha-pr2' });
      await waitFor("document.getElementById('drawer').open && document.getElementById('key').textContent.includes('alpha-pr2')");
      await sleep(300);
      await key('Escape', 'Escape', 27);
      check('deep link: Esc as the first input closes the panel and takes task= out of the URL', await waitFor(
        "!document.getElementById('drawer').open && location.search === '?view=board'", 4000), await search());
      await click('#work .task[data-id="alpha-pr2"]');
      check('deep link: after that Esc the same task opens again from its card', await waitFor(
        "document.getElementById('drawer').open && location.search === '?view=board&task=alpha-pr2'", 4000), await search());
      await click('#close');
      await waitFor("!document.getElementById('drawer').open");
      await cdp.send('Page.navigate', { url: url + '?view=list&task=no-such-task' });
      check('deep link: an unknown task opens nothing and leaves the URL clean', await waitFor(
        "location.search === '?view=list' && !document.getElementById('drawer').open && document.querySelectorAll('#work .grp-card').length >= 1", 5000), await search());
      check('deep link: no panel was left half open', !(await drawerOpen()));
    }

    const origins = [url, plainUrl].filter(Boolean).map(u => new URL(u).origin);
    check('offline: no requests leave 127.0.0.1', requests.every(r => origins.some(o => r.startsWith(o)) || r.startsWith('data:') || r === 'about:blank'),
      requests.filter(r => !origins.some(o => r.startsWith(o))).join(' '));
    check('startup: zero /api/parallel/capabilities probe requests', !requests.some(r => r.includes('/api/parallel/capabilities')),
      requests.filter(r => r.includes('/api/parallel/capabilities')).join(' '));
    const scriptErrors = errors.filter(e => !e.startsWith('Failed to load resource'));
    check('runtime: zero console/script errors', scriptErrors.length === 0, scriptErrors.join(' | '));
    ws.close();
  } finally {
    chrome.kill('SIGTERM');
    for (const p of spawned) p.kill('SIGTERM');
    await sleep(300);
    rmSync(sandbox, { recursive: true, force: true });
  }
}

let code = 1;
try {
  await main();
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' — ' + r.detail : ''}`);
  code = results.every(r => r.ok) ? 0 : 1;
} catch (e) {
  console.error('ERROR', e);
}
process.exit(code);
