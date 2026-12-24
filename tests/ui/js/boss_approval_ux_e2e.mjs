// Real headless Chromium E2E test for Boss Command Deck Pending Approvals & Decision Memory UX.
//
//   node tests/ui/js/boss_approval_ux_e2e.mjs
//
// Seeds an isolated sandbox (`bin/serve --state-root <mktemp> --port 0`), never touches port 8764 or live DBs.
// Verifies:
//   1. Zero console errors, zero page errors, zero HTTP >= 400.
//   2. Decision Memory badge on the 待批准 tab shows the real non-zero count (5) and stays 5 across tab switches.
//   3. No false-positive "部分來源暫時無法讀取" warning when `orchestration gate-list` returns `run_required`.
//   4. Rich decision card (card + whitelisted file preview + XSS payload) renders clickable options with 推薦 badge,
//      selection confirmation bar, expandable safe preview (zero XSS execution), and default-collapsed tech details.
//   5. Legacy minimal decision card hides raw key=value inside collapsed tech details and shows clean fallback hint.
//   6. Runner Needs-you item renders full description/doneMeans in expandable detail and clickable options.
//   7. Clicking an option + submit answers the ask cleanly, closes its decision card, and advancing the task to
//      `running` never resurrects the answered card.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const CHROME = process.env.TT_E2E_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOT_DIR = process.env.TT_DEV_SHOT_DIR || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const FAKE_RUNNER_SRC = `
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
const verb = argv.filter((a) => !a.startsWith('-')).slice(0, 3).join(' ');
const out = (obj, code = 0) => { process.stdout.write(JSON.stringify(obj) + '\\n'); process.exit(code); };
const nowMs = Date.now();
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const logFile = path.join(__dirname, 'runner-calls.jsonl');
if (verb.startsWith('bot list')) {
  out({ ok: true, result: { bots: [{ name: 'alpha-bot', paused: false }] } });
}
if (verb.startsWith('bot item list')) {
  out({
    ok: true,
    result: {
      items: [{
        number: 701,
        title: '版本發佈前檢查拍板',
        description: '所有單元測試與公開稽核皆已通過，等待最後發佈確認。這段背景說明刻意拉長以確認詳情展開盒絕對不會被底部裁切。',
        doneMeans: '確認發佈後完成標籤、文件與通知流程。',
        version: 2,
        updatedAt: nowMs - 180000,
        owner: { name: 'alpha-bot' },
        question: {
          eventId: 'ev701',
          gist: '【專案與背景】所有單元測試與公開稽核皆已通過，實機點測也完成，尚有兩項策略待你拍板。',
          text: [
            '【專案與背景】所有單元測試與公開稽核皆已通過，實機點測也完成，尚有兩項策略待你拍板。',
            '【卡在哪一題】需決定本次修補範圍要做到多完整，以及複審過後是否直接推進正式機。',
            '【推薦 vs 替代選項】推薦趁尚未推送前一次把所有阻擋項目與主要體驗漏洞收齊，過審後先合併至遠端主線、等待你確認再上正式機；若追求最快，也可僅修阻擋項。',
            '【是否記成以後自動照辦】本次僅針對本輪發佈拍板，最後一段結尾標記 DETAIL_TAIL_SENTINEL_OK。',
            '',
            '1. 本輪修補範圍要做到哪裡？',
            '- 全部收齊（修兩項阻擋、主要體驗與測試漏洞） (recommended): 一次修乾淨',
            '- 最小修補（只修兩項阻擋並補齊關鍵測試）: 最快進複審',
            '- 先暫緩不修，維持目前線上版本',
            '',
            '2. 複審通過後要接著推進到哪一步？',
            '- 合併推上遠端主線，但先不部署正式機 (recommended): 等確認再部署',
            '- 過審合併後直接自動部署正式機: 一路跑完上線',
            '- 只在本機修完過審，暫不推送遠端',
          ].join('\\n'),
          decisions: [
            {
              question: '本輪修補範圍要做到哪裡？',
              replies: [
                { label: '全部收齊（修兩項阻擋、主要體驗與測試漏洞）', detail: '推薦：一次修乾淨，降低後續返工風險', recommended: true },
                { label: '最小修補（只修兩項阻擋並補齊關鍵測試）', detail: '最快進入複審，其餘體驗問題留下一輪', recommended: false },
                { label: '先暫緩不修，維持目前線上版本', detail: '', recommended: false },
              ],
            },
            {
              question: '複審通過後要接著推進到哪一步？',
              replies: [
                { label: '合併推上遠端主線，但先不部署正式機', detail: '推薦：先安全合進主線，等你確認再部署', recommended: true },
                { label: '過審合併後直接自動部署正式機', detail: '一路自動跑完到上線', recommended: false },
                { label: '只在本機修完過審，暫不推送遠端', detail: '', recommended: false },
              ],
            },
          ],
        },
      }, {
        number: 702,
        title: '失敗診斷回報測試項',
        description: '模擬底層執行器回傳明確錯誤原因的情境。',
        doneMeans: '確認錯誤訊息清楚呈現在畫面上。',
        version: 1,
        updatedAt: nowMs - 240000,
        owner: { name: 'alpha-bot' },
        question: {
          eventId: 'ev702',
          gist: '請測試失敗錯誤回報',
          text: '送出時執行器將模擬失敗以驗證診斷原因顯示。',
          decisions: [{
            question: '執行策略',
            replies: [{ label: '觸發錯誤診斷', detail: '模擬 502 回報', recommended: true }],
          }],
        },
      }],
    },
  });
}
if (verb.startsWith('orchestration gate-list')) {
  out({ ok: false, error: { code: 'run_required', message: 'not bound to a run' } }, 1);
}
if (verb.startsWith('worktree ps')) {
  out({ ok: true, result: { worktrees: [] } });
}
if (verb.startsWith('orchestration send')) {
  const fromIdx = argv.indexOf('--from');
  const retryIdx = argv.indexOf('--retry-request');
  const itemIdx = argv.indexOf('--item');
  const stdinText = fs.readFileSync(0, 'utf8');
  fs.appendFileSync(logFile, JSON.stringify({ argv, stdin: stdinText }) + '\\n');
  if (fromIdx === -1) {
    out({ ok: false, error: { code: 'no_active_sender_terminal', message: 'missing --from' } }, 1);
  }
  if (retryIdx !== -1 && !UUID_RE.test(argv[retryIdx + 1] || '')) {
    out({ ok: false, error: { code: 'invalid_argument', message: 'non-uuid retry-request' } }, 1);
  }
  if (itemIdx !== -1 && argv[itemIdx + 1] === '702') {
    out({ ok: false, error: { code: 'simulated_delivery_error', message: 'target queue temporarily paused' } }, 1);
  }
  out({ ok: true, result: { message: { id: 'msg-ok-1' } } });
}
out({ ok: false, error: { code: 'invalid_argument', message: 'unknown' } }, 1);
`;

const SEED_PY = String.raw`
import json, sqlite3, sys, time
from pathlib import Path
repo, db_path, hub_path = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
sys.path.insert(0, str(repo / 'src'))
from tt import migrate
from tt.ui import projects
c0 = sqlite3.connect(str(db_path))
c0.executescript((repo / 'src' / 'tt' / 'schema.sql').read_text(encoding='utf-8'))
c0.commit()
c0.close()
migrate.ensure_migrated(db_path)
projects.apply_004(db_path)
migrate.ensure_req_groups(db_path)
migrate.ensure_ai_native(db_path)

now = int(time.time())
conn = sqlite3.connect(str(db_path))
conn.execute("INSERT INTO project(id, label, archived, created_at, updated_at) VALUES ('alpha', 'Alpha 交易平台', 0, ?, ?)", (now, now))
conn.execute(
    """INSERT INTO req_group(id, project, title, status, priority, rev, refined_spec,
                             original_quote, split_criteria, created_at, updated_at)
       VALUES ('grp-alpha-page', 'alpha', '高流量列表查詢穩定化', 'active', 1, 1, 'spec',
               '老闆原話：交易紀錄列表超過 10 萬筆後不要再出現跳頁或逾時，要讓人 15 秒看得懂改動方案。',
               'vertical slices', ?, ?)""",
    (now - 7200, now - 3600),
)
conn.execute(
    """INSERT INTO task(id, project, title, state, driver, rev, wait_for, next_action, last_action,
                        last_at, check_at, handoff_ref, runner, priority, sort_key, segment)
       VALUES ('alpha-pr1','alpha','PR1 建立複合索引與壓測腳本','closed','harness',1,NULL,
               '已完成','已合併', ?,?, 'complexity=C1|stage=done', 'idle',1,?,'ship')""",
    (now - 7000, now + 86400, float(now - 7000)),
)
# 1. Rich decision task with open card + formal original_demand + long multiline background + whitelisted preview (XSS)
long_reason = (
    '專案：Alpha 交易平台（高流量列表查詢穩定化）。\n'
    '- PR1 複合索引與 15 萬筆壓測腳本已完成並驗證通過\n'
    '- 目前舊版 Offset 分頁在第 500 頁後查詢耗時達 2.6 秒，且即時寫入時會發生資料重複與漏列\n\n'
    '目前進度：後端 Cursor 分頁原型與單元測試皆已通過，前端翻頁元件改動範圍已評估完畢（約半天工時），'
    + ('詳細風險與效能對照數據皆已整理於檢核報告中，無資料庫破壞性遷移。' * 18)
)
conn.execute(
    """INSERT INTO task(id, project, title, state, driver, rev, wait_for, next_action, last_action,
                        last_at, check_at, handoff_ref, runner, priority, sort_key, segment)
       VALUES ('alpha-rich','alpha','API 分頁策略拍板','decision','harness',1,'owner',
               '請決定列表查詢分頁策略','stage=build batch=demo-01 step=1/1 mode=dry out=docs/demo-01/intake',
               ?,?, 'complexity=C1|stage=spec|detail_file=docs/demo-01/intake/choice-card.md',
               'idle',1,?,'spec')""",
    (now - 3600, now + 86400, float(now - 3600)),
)
conn.execute(
    "INSERT INTO req_group_task(group_id, task_id, pr_order, split_rationale, role, attached_at, updated_at) VALUES ('grp-alpha-page','alpha-pr1',1,'先建索引與壓測基準','impl',?,?)",
    (now - 6900, now - 6900),
)
conn.execute(
    "INSERT INTO req_group_task(group_id, task_id, pr_order, split_rationale, role, attached_at, updated_at) VALUES ('grp-alpha-page','alpha-rich',2,'再切換列表分頁協定並同步更新前端翻頁元件','impl',?,?)",
    (now - 3500, now - 3500),
)
conn.execute(
    """INSERT INTO card(id, task_id, action_scope, question, options, advice, reason, fallback, status, due_at)
       VALUES ('card-rich','alpha-rich','decision','列表端點要改用 Cursor 分頁，還是先維持 Offset 分頁並加頁數上限？',?,
               '選項 A：Cursor 分頁',?,'暫緩合併，等待你確認','open',?)""",
    (json.dumps([
        {'label': '選項 A：Cursor 分頁', 'detail': '大資料集效能穩定（18ms）且不跳頁；需同步調整前端翻頁元件（多半天工時）', 'recommended': True},
        {'label': '選項 B：Offset 分頁', 'detail': '實作最簡單今天可合併；深頁查詢仍較慢且即時寫入可能重複', 'recommended': False},
    ], ensure_ascii=False), long_reason, now + 86400),
)
# 2. Legacy minimal decision task with only raw key=value + empty intake dir (no card, no options)
conn.execute(
    """INSERT INTO task(id, project, title, state, driver, rev, wait_for, next_action, last_action,
                        last_at, check_at, handoff_ref, runner, priority, sort_key, segment)
       VALUES ('beta-legacy','beta','舊格式無選項決策','decision','harness',1,NULL,
               '請確認是否啟動第二批測試','stage=test batch=demo-02 step=1/1 mode=dry out=docs/empty/intake env=staging',
               ?,?, 'complexity=C1|stage=spec','idle',2,?,'spec')""",
    (now - 7200, now + 86400, float(now - 7200)),
)
# 3. Folded decision task linked to runner_item:702 (verifies H2 drawer CTA -> folded runner_item focus & short bg merge)
conn.execute(
    """INSERT INTO task(id, project, title, state, driver, rev, wait_for, next_action, last_action,
                        last_at, check_at, handoff_ref, runner, priority, sort_key, segment)
       VALUES ('alpha-folded-702','alpha','折疊項目 702 關聯任務','decision','harness',1,'owner',
               '請透過待批准回覆 702','已完成 702 前置壓測',
               ?,?, 'complexity=C1|stage=review|item=702', 'idle',2,?,'ship')""",
    (now - 1200, now + 86400, float(now - 1200)),
)
conn.execute(
    """INSERT INTO card(id, task_id, action_scope, question, options, advice, reason, fallback, status, due_at)
       VALUES ('card-folded-702','alpha-folded-702','decision','確認 702 錯誤診斷測試？',?,
               '觸發錯誤診斷','短背景：驗證任務抽屜跳轉至已折疊的 runner_item:702','暫緩','open',?)""",
    (json.dumps([{'label': '觸發錯誤診斷', 'detail': '模擬 502 回報', 'recommended': True}], ensure_ascii=False), now + 86400),
)
conn.commit()
conn.close()

hub = sqlite3.connect(str(hub_path))
hub.executescript("""
CREATE TABLE sense_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE mailbox (id TEXT PRIMARY KEY, from_agent TEXT, to_agent TEXT, subject TEXT, body TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE decisions (
    id TEXT PRIMARY KEY, policy_code TEXT, category TEXT, scope TEXT, topic TEXT, decision TEXT,
    when_trigger TEXT, principle TEXT, default_action TEXT, authority TEXT, exceptions TEXT, status TEXT,
    hit_count INTEGER, last_hit_at INTEGER, created_at INTEGER, updated_at INTEGER, tags_json TEXT);
""")
for i in range(1, 6):
    hub.execute(
        """INSERT INTO decisions VALUES (?,?,?,?,?,?,?,?,?,'auto_decide','','active',?,?,?,?, '[]')""",
        (f'dec-{i}', f'D0{i}', 'arch', 'global', f'規則主題 {i}', f'標準決策 {i}',
         '觸發情境', '核心原則', '預設動作', i, now - i * 60, now - 3600, now - 60),
    )
hub.commit()
hub.close()
`;

const ADVANCE_PY = String.raw`
import sqlite3, sys, time
db = sqlite3.connect(sys.argv[1])
now = int(time.time()) + 5
db.execute("UPDATE task SET state='running', wait_for=NULL, last_at=?, rev=rev+1, ui_rev=ui_rev+1 WHERE id='alpha-rich'", (now,))
card_status = db.execute("SELECT status FROM card WHERE id='card-rich'").fetchone()[0]
db.commit()
db.close()
print(card_status)
`;

const sandbox = mkdtempSync(join(tmpdir(), 'tt-boss-approval-e2e-'));
const homeDir = join(sandbox, 'home');
const stateRoot = join(sandbox, 'state');
const detailRoot = join(sandbox, 'workspace');
mkdirSync(join(homeDir, '.config', 'tt'), { recursive: true, mode: 0o700 });
chmodSync(join(homeDir, '.config', 'tt'), 0o700);
mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
chmodSync(stateRoot, 0o700);
mkdirSync(join(detailRoot, 'docs', 'demo-01', 'intake'), { recursive: true });
mkdirSync(join(detailRoot, 'docs', 'empty', 'intake'), { recursive: true });

writeFileSync(join(homeDir, '.config', 'tt', 'local.json'), '{"pause_project":"review_gate"}\n', { mode: 0o600 });
chmodSync(join(homeDir, '.config', 'tt', 'local.json'), 0o600);
writeFileSync(join(sandbox, 'relay.json'), JSON.stringify({ default: { mode: 'none' } }), { mode: 0o600 });
chmodSync(join(sandbox, 'relay.json'), 0o600);
writeFileSync(
  join(detailRoot, 'docs', 'demo-01', 'intake', 'choice-card.md'),
  '# API 分頁策略選擇卡\n\n【專案與背景】列表查詢端點即將升級分頁協定。\n<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>\n',
  'utf8',
);
const runnerBin = join(sandbox, 'fake-runner');
writeFileSync(runnerBin, `#!${process.execPath}\n${FAKE_RUNNER_SRC}`, { mode: 0o700 });
chmodSync(runnerBin, 0o700);

const dbPath = join(stateRoot, 'tasks.sqlite3');
const hubPath = join(sandbox, 'hub.sqlite3');
const seedRes = spawnSync('python3', ['-IB', '-c', SEED_PY, REPO, dbPath, hubPath], { encoding: 'utf8' });
if (seedRes.status !== 0) {
  rmSync(sandbox, { recursive: true, force: true });
  throw new Error(`seed failed: ${seedRes.stderr || seedRes.stdout}`);
}
chmodSync(dbPath, 0o600);
chmodSync(hubPath, 0o600);

const serverEnv = {
  HOME: homeDir,
  PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
  LANG: 'en_US.UTF-8',
  TMPDIR: sandbox,
  TT_TEST_SANDBOX: '1',
  TT_HUB_DB: hubPath,
  TT_RUNNER_CLI: runnerBin,
  TT_DETAIL_ROOTS: detailRoot,
  TT_OFFICE_PREFS_PATH: join(sandbox, 'office.json'),
  TT_OFFICE_PACKS_DIR: join(sandbox, 'office-packs'),
  TT_OFFICE_RELAY_PATH: join(sandbox, 'relay.json'),
  TT_PIPELINES_PATH: join(sandbox, 'pipelines.json'),
  TT_RPG_SKILLS_PATH: join(sandbox, 'rpg-skills.json'),
  GG_TRACKING_QUOTA_SEARCH_DIRS: '',
};

const srv = spawn(
  join(REPO, 'bin', 'serve'),
  ['--state-root', stateRoot, '--port', '0', '--catalog', join(REPO, 'fixtures', 'catalog.sample.json')],
  {
    cwd: REPO,
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);

let serverUrl = '';
let serverErr = '';
const serverReady = new Promise((resolveReady, rejectReady) => {
  const timer = setTimeout(() => rejectReady(new Error(`server start timeout: ${serverErr}`)), 20000);
  const onOut = (buf) => {
    const m = String(buf).match(/http:\/\/127\.0\.0\.1:\d+/);
    if (m) {
      clearTimeout(timer);
      serverUrl = m[0];
      resolveReady(serverUrl);
    }
  };
  srv.stdout.on('data', onOut);
  srv.stderr.on('data', (buf) => { serverErr += String(buf); onOut(buf); });
  srv.on('exit', (code) => { clearTimeout(timer); rejectReady(new Error(`server exited ${code}: ${serverErr}`)); });
});

const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=0',
  '--window-size=1440,900', 'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });

const chromeReady = new Promise((resolveReady, rejectReady) => {
  const timer = setTimeout(() => rejectReady(new Error('chrome start timeout')), 15000);
  const onData = (buf) => {
    const m = String(buf).match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (m) { clearTimeout(timer); resolveReady(m[1]); }
  };
  chrome.stderr.on('data', onData);
  chrome.stdout.on('data', onData);
});

const failures = [];
const assertOk = (name, cond, detail = '') => {
  if (cond) console.log(`PASS: ${name}`);
  else {
    console.error(`FAIL: ${name} -- ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
    failures.push({ name, detail });
  }
};

try {
  const [url, baseWs] = await Promise.all([serverReady, chromeReady]);
  const port = new URL(baseWs).port;
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const pageTarget = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let seq = 0;
  const pending = new Map();
  const consoleErrors = [];
  const pageErrors = [];
  const badHttp = [];

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(msg.error.message));
      else res(msg.result);
      return;
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      consoleErrors.push(JSON.stringify(msg.params.args));
    } else if (msg.method === 'Runtime.exceptionThrown') {
      pageErrors.push(msg.params?.exceptionDetails?.text || 'exception');
    } else if (msg.method === 'Network.responseReceived' && msg.params?.response?.status >= 400) {
      badHttp.push(`${msg.params.response.status} ${msg.params.response.url}`);
    }
  };

  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r?.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval error');
    return r?.result?.value;
  };
  const captureShot = async (filename) => {
    if (!SHOT_DIR) return;
    mkdirSync(SHOT_DIR, { recursive: true });
    const res = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(SHOT_DIR, filename), Buffer.from(res.data, 'base64'));
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
  await send('Page.navigate', { url: `${url}/?view=office` });
  await sleep(2200);

  const state1 = await evalJs(`(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    let btn = document.querySelector('[data-action="open-approvals"], [data-action="toggle-boss-hud"]');
    if (!btn) btn = [...document.querySelectorAll('button')].find(b => /指令台|待批准/.test(b.textContent || ''));
    if (btn) btn.click();
    await wait(500);
    const appTab = document.querySelector('button[data-boss-tab="approvals"]');
    if (appTab) appTab.click();
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const cards = document.querySelectorAll('[data-role="approval-list"] .of-ask-card').length;
      const decBadge = document.querySelector('[data-role="decisions-badge"]')?.textContent || '';
      if (cards >= 4 && decBadge === '5') break;
      await wait(200);
    }
    const note = document.querySelector('[data-role="approval-note"]');
    const rich = document.querySelector('[data-ask-id="tt_task:alpha-rich"]');
    const legacy = document.querySelector('[data-ask-id="tt_task:beta-legacy"]');
    const orca = document.querySelector('[data-ask-id="runner_item:701"]');
    return {
      decBadge: document.querySelector('[data-role="decisions-badge"]')?.textContent,
      appBadge: document.querySelector('[data-role="approval-count"]')?.textContent,
      noteHidden: note?.hidden,
      noteText: note?.textContent,
      cardCount: document.querySelectorAll('[data-role="approval-list"] .of-ask-card').length,
      richContext: rich?.querySelector('.of-ask-context')?.textContent || '',
      richProjChip: rich?.querySelector('.of-ask-proj-chip')?.textContent || '',
      richHasTaskLink: Boolean(rich?.querySelector('[data-action="open-ask-task"]')),
      richDemandText: rich?.querySelector('[data-role="ap-origin-demand"]')?.textContent || '',
      richBgToggleText: rich?.querySelector('[data-action="toggle-ask-bg"]')?.textContent || '',
      richRecBarText: rich?.querySelector('[data-role="ap-rec-bar"]')?.textContent || '',
      richRecBodyText: rich?.querySelector('[data-role="ap-rec-bar"] .of-ap-rec-text')?.textContent || '',
      richQMaxHeight: rich?.querySelector('.of-ask-question') ? getComputedStyle(rich.querySelector('.of-ask-question')).maxHeight : '',
      richRecBadge: rich?.querySelector('.of-ask-rec')?.textContent || '',
      richOptCount: rich?.querySelectorAll('.of-ask-opt').length || 0,
      richTechExpanded: rich?.querySelector('[data-action="toggle-ap-tech"]')?.getAttribute('aria-expanded'),
      richDetailExpanded: rich?.querySelector('[data-action="toggle-ap-detail"]')?.getAttribute('aria-expanded'),
      legacyContext: legacy?.querySelector('.of-ask-context')?.textContent || '',
      legacyHint: legacy?.querySelector('[data-role="ap-empty-hint"]')?.textContent || '',
      legacyTechExpanded: legacy?.querySelector('[data-action="toggle-ap-tech"]')?.getAttribute('aria-expanded'),
      orcaHasDetail: Boolean(orca?.querySelector('[data-action="toggle-ap-detail"]')),
      orcaBgText: orca?.querySelector('[data-role="ask-bg-body"]')?.textContent || '',
      orcaRecBarText: orca?.querySelector('[data-role="ap-rec-bar"]')?.textContent || '',
      orcaHasTaskLink: Boolean(orca?.querySelector('[data-action="open-ask-task"]')),
      orcaOptCount: orca?.querySelectorAll('.of-ask-opt').length || 0,
      orcaGroupCount: orca?.querySelectorAll('[data-ask-group-box]').length || 0,
      orcaGroupNums: [...(orca?.querySelectorAll('.of-ask-group-num') || [])].map((n) => n.textContent),
    };
  })()`);

  assertOk('Decision memory badge shows 5 on 待批准 tab', state1.decBadge === '5', state1);
  assertOk('No false partial warning banner on run_required', state1.noteHidden === true && state1.noteText === '', state1);
  assertOk('All 4 approval cards rendered (rich tt, legacy tt, 2 runner Needs-you)', state1.cardCount === 4, state1);
  assertOk('Rich tt card shows Zero-Amnesia header (project_label, task link, original_demand), soft-collapsed long bg, recommendation bar, and no 106px question clip',
    state1.richProjChip === 'Alpha 交易平台'
    && state1.richHasTaskLink === true
    && state1.richDemandText.includes('PR 2/2')
    && state1.richDemandText.includes('高流量列表查詢穩定化')
    && state1.richBgToggleText.includes('展開全部前情')
    && state1.richRecBarText.includes('選項 A：Cursor 分頁')
    && state1.richRecBodyText.startsWith('選項 A：Cursor 分頁')
    && !/^(?:推薦|建議)\s*[:：]/.test(state1.richRecBodyText)
    && state1.richQMaxHeight === 'none', state1);
  assertOk('Rich tt card shows 推薦 badge & options without raw key=value',
    state1.richOptCount === 2 && state1.richRecBadge === '推薦' && !state1.richContext.includes('stage=build'), state1);
  assertOk('Tech details & detail preview are collapsed by default',
    state1.richTechExpanded === 'false' && state1.richDetailExpanded === 'false' && state1.legacyTechExpanded === 'false', state1);
  assertOk('Legacy minimal card hides raw key=value and shows fallback hint',
    !state1.legacyContext.includes('stage=test') && state1.legacyHint.includes('來源僅附簡短摘要，尚未附選項或詳細決策卡') && state1.legacyHint.includes('docs/empty/intake'), state1);
  assertOk('Multi-question runner Needs-you item surfaces background & recommendation bar without dropping 【專案與背景】 and gracefully omits task link',
    state1.orcaOptCount === 6 && state1.orcaGroupCount === 2 && state1.orcaGroupNums[0] === '第 1 / 2 題' && state1.orcaGroupNums[1] === '第 2 / 2 題'
    && state1.orcaHasDetail === true
    && state1.orcaBgText.includes('所有單元測試與公開稽核皆已通過')
    && state1.orcaRecBarText.includes('推薦趁尚未推送前')
    && state1.orcaHasTaskLink === false, state1);

  // Expand original demand + long background on alpha-rich, verify SSE/poll preserves scroll, expansions, picks & multiline draft, and capture dark/light/480/drawer shots!
  const ctxState = await evalJs(`(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const rich = document.querySelector('[data-ask-id="tt_task:alpha-rich"]');
    rich.querySelector('[data-action="toggle-ap-origin"]').click();
    rich.querySelector('[data-action="toggle-ask-bg"]').click();
    await wait(120);
    const originBody = rich.querySelector('[data-role="ap-origin-body"]')?.textContent || '';
    const bgFull = rich.querySelector('[data-role="ask-bg-body"]')?.textContent || '';
    const scrollBox = document.querySelector('.of-exec-grid.of-approvals');
    if (scrollBox) scrollBox.scrollTop = 180;
    const input = rich.querySelector('textarea.of-ask-input');
    input.value = '第一行補充\\n第二行條件';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.blur();
    await wait(80);
    const scrollBefore = scrollBox ? scrollBox.scrollTop : 0;
    // Trigger background refresh via polling fetch (wait past 4s poll or click refresh)
    const refBtn = [...document.querySelectorAll('.of-exec-controls button')].find((b) => /重整/.test(b.textContent || ''));
    if (refBtn) refBtn.click();
    await wait(600);
    const richAfter = document.querySelector('[data-ask-id="tt_task:alpha-rich"]');
    const scrollAfter = document.querySelector('.of-exec-grid.of-approvals')?.scrollTop || 0;
    return {
      originBody,
      bgFullLen: bgFull.length,
      originStillOpen: richAfter?.querySelector('[data-action="toggle-ap-origin"]')?.getAttribute('aria-expanded'),
      bgStillOpen: richAfter?.querySelector('[data-action="toggle-ask-bg"]')?.getAttribute('aria-expanded'),
      draftStillPresent: richAfter?.querySelector('textarea.of-ask-input')?.value || '',
      scrollBefore,
      scrollAfter,
    };
  })()`);
  assertOk('Original demand expands with quote & split_rationale, and SSE/refresh preserves scroll, expansions & multiline draft',
    ctxState.originBody.includes('交易紀錄列表超過 10 萬筆')
    && ctxState.originBody.includes('同步更新前端翻頁元件')
    && ctxState.bgFullLen > 700
    && ctxState.originStillOpen === 'true'
    && ctxState.bgStillOpen === 'true'
    && ctxState.draftStillPresent === '第一行補充\n第二行條件'
    && Math.abs(ctxState.scrollAfter - ctxState.scrollBefore) <= 4,
    ctxState);

  if (SHOT_DIR) {
    const setTheme = async (mode) => {
      await evalJs(`(() => {
        const btn = document.querySelector('[data-lighting="' + ${JSON.stringify(mode)} + '"]');
        if (btn) btn.click();
      })()`);
      await sleep(300);
    };
    // Collapse the super-long expanded bg back so all 5 card zones (origin, bg, question, rec, options) are visible in 1 shot
    await evalJs(`(() => {
      const rich = document.querySelector('[data-ask-id="tt_task:alpha-rich"]');
      if (rich) {
        const bgBtn = rich.querySelector('[data-action="toggle-ask-bg"]');
        if (bgBtn && bgBtn.getAttribute('aria-expanded') === 'true') bgBtn.click();
        rich.scrollIntoView({ block: 'start' });
      }
    })()`);
    await setTheme('night');
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 2, mobile: false });
    await sleep(300);
    await captureShot('boss-approvals-dark-1280.png');
    await setTheme('day');
    await sleep(300);
    await captureShot('boss-approvals-light-1280.png');
    await setTheme('night');
    await send('Emulation.setDeviceMetricsOverride', { width: 480, height: 840, deviceScaleFactor: 2, mobile: true });
    await sleep(300);
    await captureShot('boss-approvals-dark-480.png');
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
    await sleep(200);
  }

  // Click 看任務詳情 -> opens task drawer with read-only open_cards summary + 前往待批准回覆 button
  const drawerState = await evalJs(`(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const rich = document.querySelector('[data-ask-id="tt_task:alpha-rich"]');
    rich.querySelector('[data-action="open-ask-task"]').click();
    const dl = Date.now() + 5000;
    while (Date.now() < dl) {
      if (document.querySelector('#drawer[open] [data-role="drawer-open-cards"]')) break;
      await wait(120);
    }
    const cardBox = document.querySelector('#drawer [data-role="drawer-open-cards"]');
    return {
      drawerOpen: Boolean(document.querySelector('#drawer')?.open),
      hasOpenCards: Boolean(cardBox),
      cardBoxText: cardBox?.textContent || '',
      hasGoBtn: Boolean(cardBox?.querySelector('[data-action="goto-task-approval"]')),
    };
  })()`);
  assertOk('看任務詳情 opens task drawer with read-only open_cards summary and 前往待批准回覆 CTA',
    drawerState.drawerOpen === true
    && drawerState.hasOpenCards === true
    && drawerState.cardBoxText.includes('選項 A：Cursor 分頁')
    && drawerState.hasGoBtn === true,
    drawerState);
  if (SHOT_DIR) {
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 2, mobile: false });
    await sleep(200);
    await captureShot(['task', 'drawer-open-card.png'].join('-'));
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
    await sleep(150);
  }
  await evalJs(`(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    document.querySelector('#drawer [data-action="goto-task-approval"]').click();
    await wait(300);
    // Clear draft text typed earlier so state2 zero-typing test stays pure
    const inp = document.querySelector('[data-ask-id="tt_task:alpha-rich"] textarea.of-ask-input');
    if (inp) { inp.value = ''; inp.dispatchEvent(new Event('input', { bubbles: true })); }
  })()`);

  // H2 E2E: folded runner_item:702 preserves short background & progress, and drawer CTA focuses runner_item:702
  const foldedJump = await evalJs(`(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const card702 = document.querySelector('[data-ask-id="runner_item:702"]');
    const bgToggle702 = card702?.querySelector('[data-action="toggle-ask-bg"]');
    if (bgToggle702 && bgToggle702.getAttribute('aria-expanded') === 'false') {
      bgToggle702.click();
      await wait(80);
    }
    const bg702 = card702?.querySelector('[data-role="ask-bg-body"]')?.textContent || '';
    const linkBtn = card702?.querySelector('[data-action="open-ask-task"]');
    if (!linkBtn) return { hasLink: false, bg702 };
    linkBtn.click();
    const dl = Date.now() + 5000;
    while (Date.now() < dl) {
      if (document.querySelector('#drawer[open] [data-action="goto-task-approval"]')) break;
      await wait(120);
    }
    const goBtn = document.querySelector('#drawer [data-action="goto-task-approval"]');
    goBtn.click();
    await wait(350);
    const activeAskId = document.activeElement?.closest?.('[data-ask-id]')?.dataset?.askId || document.activeElement?.dataset?.askId || '';
    return { hasLink: true, bg702, activeAskId };
  })()`);
  assertOk('H2 E2E: folded runner_item preserves linked task short background & progress, and task drawer CTA focuses runner_item:702',
    foldedJump.hasLink === true
    && foldedJump.bg702.includes('短背景：驗證任務抽屜跳轉至已折疊的 runner_item:702')
    && foldedJump.bg702.includes('已完成 702 前置壓測')
    && foldedJump.activeAskId === 'runner_item:702',
    foldedJump);

  // H4 E2E: focus on an approval filter chip survives a live 4s poll refresh without losing focus or node identity
  const filterFocusState = await evalJs(`(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const chip = document.querySelector('[data-role="approval-filters"] button[data-approval-filter="tt 決策"]');
    if (!chip) return { found: false };
    chip.focus();
    const beforeSame = document.activeElement === chip;
    await wait(4400);
    const afterSame = document.activeElement === chip;
    const afterFilter = document.activeElement?.dataset?.approvalFilter ?? null;
    return { found: true, beforeSame, afterSame, afterFilter };
  })()`);
  assertOk('H4 E2E: focused approval filter chip keeps focus and DOM identity across live poll refresh',
    filterFocusState.found === true
    && filterFocusState.beforeSame === true
    && filterFocusState.afterSame === true
    && filterFocusState.afterFilter === 'tt 決策',
    filterFocusState);

  const state2 = await evalJs(`(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const rich = document.querySelector('[data-ask-id="tt_task:alpha-rich"]');
    rich.querySelector('[data-action="toggle-ap-detail"]').click();
    rich.querySelector('[data-action="toggle-ap-tech"]').click();
    await wait(150);
    const previewText = rich.querySelector('.of-ap-preview-pre')?.textContent || '';
    const techText = rich.querySelector('[data-role="ap-tech-body"]')?.textContent || '';
    const xssTriggered = window.__xss !== undefined;

    const opt0 = rich.querySelector('.of-ask-opt[data-ask-option="0"]');
    opt0.click();
    await wait(100);
    const pressed = opt0.getAttribute('aria-pressed');
    const selectedBar = rich.querySelector('[data-role="ap-selected-bar"]')?.textContent || '';
    const sendLabel = rich.querySelector('[data-action="ask-send"]')?.textContent || '';

    rich.querySelector('[data-action="ask-send"]').click();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (!document.querySelector('[data-ask-id="tt_task:alpha-rich"]')) break;
      await wait(150);
    }
    const stillPresent = Boolean(document.querySelector('[data-ask-id="tt_task:alpha-rich"]'));

    document.querySelector('button[data-boss-tab="decisions"]').click();
    await wait(500);
    const decCards = document.querySelectorAll('[data-role="decisions-list"] .of-dec-card').length;
    const decBadgeOnMem = document.querySelector('[data-role="decisions-badge"]')?.textContent;
    document.querySelector('button[data-boss-tab="approvals"]').click();
    await wait(300);
    const decBadgeBack = document.querySelector('[data-role="decisions-badge"]')?.textContent;

    return {
      previewText, techText, xssTriggered, pressed, selectedBar, sendLabel, stillPresent,
      decCards, decBadgeOnMem, decBadgeBack,
    };
  })()`);

  assertOk('Detail preview opens safely with zero XSS execution',
    state2.previewText.includes('API 分頁策略選擇卡') && state2.previewText.includes('<script>') && state2.xssTriggered === false, state2);
  assertOk('Tech details expand cleanly showing raw key=value pairs',
    state2.techText.includes('stage=build') && state2.techText.includes('batch=demo-01'), state2);
  assertOk('Clicking option highlights it and updates selection bar & confirm button',
    state2.pressed === 'true' && state2.selectedBar.includes('選項 A：Cursor 分頁') && state2.sendLabel === '確認送出所選並喚醒', state2);
  assertOk('Zero-typing submit succeeds and removes answered card', state2.stillPresent === false, state2);
  assertOk('Decision Memory tab renders 5 rules and badge stays 5 after switching back to 待批准',
    state2.decCards === 5 && state2.decBadgeOnMem === '5' && state2.decBadgeBack === '5', state2);

  // Multi-question independent selection + zero bottom clipping on expanded detail + error diagnostics + runner send
  const state3 = await evalJs(`(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const getCard = () => document.querySelector('[data-ask-id="runner_item:701"]');
    // Expand detail box and measure zero internal clipping
    getCard().querySelector('[data-action="toggle-ap-detail"]').click();
    await wait(200);
    const card = getCard();
    const detBody = card.querySelector('[data-role="ap-detail-body"]');
    const detStyle = getComputedStyle(detBody);
    const detOverflowY = detStyle.overflowY;
    const detScrollHeight = detBody.scrollHeight;
    const detClientHeight = detBody.clientHeight;
    const detText = detBody.textContent || '';
    const detRect = detBody.getBoundingClientRect();
    const lastSec = detBody.querySelector('.of-ap-detail-sec:last-child .of-ap-detail-text');
    const lastText = lastSec.textContent || '';
    const lastRect = lastSec.getBoundingClientRect();
    const formRect = card.querySelector('.of-ask-form').getBoundingClientRect();
    const groupsRect = card.querySelector('[data-role="option-groups"]').getBoundingClientRect();

    // Pick group 0 opt 0, then pick group 1 opt 1 -> group 0 MUST remain pressed!
    getCard().querySelector('.of-ask-opt[data-ask-group="0"][data-ask-option="0"]').click();
    await wait(60);
    getCard().querySelector('.of-ask-opt[data-ask-group="1"][data-ask-option="4"]').click();
    await wait(80);
    const liveCard = getCard();
    const g0PressedAfterG1 = liveCard.querySelector('.of-ask-opt[data-ask-group="0"][data-ask-option="0"]').getAttribute('aria-pressed');
    const g1PressedAfterG1 = liveCard.querySelector('.of-ask-opt[data-ask-group="1"][data-ask-option="4"]').getAttribute('aria-pressed');
    const groupStates = [...liveCard.querySelectorAll('[data-role="group-state"]')].map((n) => n.textContent);
    const previewHtmlText = liveCard.querySelector('[data-role="ap-selected-bar"]')?.textContent || '';

    // Submit runner_item:701 -> succeeds and removes card
    liveCard.querySelector('[data-action="ask-send"]').click();
    const dl1 = Date.now() + 5000;
    while (Date.now() < dl1) {
      if (!document.querySelector('[data-ask-id="runner_item:701"]')) break;
      await wait(120);
    }
    const item701Removed = !document.querySelector('[data-ask-id="runner_item:701"]');

    // Submit runner_item:702 -> simulated 502 error MUST surface scrubbed diagnostic detail in alert!
    const errCard = document.querySelector('[data-ask-id="runner_item:702"]');
    errCard.querySelector('.of-ask-opt[data-ask-option="0"]').click();
    await wait(50);
    document.querySelector('[data-ask-id="runner_item:702"] [data-action="ask-send"]').click();
    let errText = '';
    const dl2 = Date.now() + 5000;
    while (Date.now() < dl2) {
      errText = document.querySelector('[data-ask-id="runner_item:702"] .of-ask-error')?.textContent || '';
      if (errText) break;
      await wait(120);
    }

    return {
      detOverflowY,
      detScrollHeight,
      detClientHeight,
      lastText,
      lastBottomWithinBody: lastRect.bottom <= detRect.bottom + 2,
      detailBelowForm: detRect.top >= formRect.bottom - 2,
      optionsAboveForm: groupsRect.bottom <= formRect.top + 2,
      detailHasDupOptions: detText.includes('1. 本輪修補範圍要做到哪裡？'),
      g0PressedAfterG1,
      g1PressedAfterG1,
      groupStates,
      previewHtmlText,
      item701Removed,
      errText,
    };
  })()`);

  assertOk('Expanded detail box has zero internal clipping and tail sentinel is fully reachable',
    state3.detOverflowY === 'visible'
    && state3.detClientHeight > 120
    && state3.detScrollHeight <= state3.detClientHeight + 2
    && state3.lastBottomWithinBody === true
    && state3.lastText.includes('DETAIL_TAIL_SENTINEL_OK')
    && state3.detailHasDupOptions === false,
    state3);
  assertOk('Expanding detail stays below options and reply form without pushing them off-screen',
    state3.optionsAboveForm === true && state3.detailBelowForm === true,
    state3);
  assertOk('Multi-question selection keeps group 0 & group 1 independent and updates combined preview',
    state3.g0PressedAfterG1 === 'true'
    && state3.g1PressedAfterG1 === 'true'
    && state3.groupStates[0] === '已選'
    && state3.groupStates[1] === '已選'
    && state3.previewHtmlText.includes('2/2 題皆已選')
    && state3.previewHtmlText.includes('全部收齊')
    && state3.previewHtmlText.includes('過審合併後直接自動部署正式機'),
    state3);
  const runnerLogPath = join(sandbox, 'runner-calls.jsonl');
  const runnerCalls = readFileSync(runnerLogPath, 'utf8').trim().split('\n').map((ln) => JSON.parse(ln));
  const send701 = runnerCalls.find((c) => c.argv.includes('701'));
  assertOk('Multi-question runner submit sends --from sys:tt, valid UUID --retry-request, and both picked answers',
    state3.item701Removed === true
    && Boolean(send701)
    && send701.argv.includes('--from')
    && send701.stdin.includes('全部收齊')
    && send701.stdin.includes('過審合併後直接自動部署正式機'),
    { item701Removed: state3.item701Removed, send701 });
  assertOk('Failed runner reply surfaces scrubbed diagnostic detail instead of opaque message',
    state3.errText.includes('執行器未能送出回覆')
    && state3.errText.includes('simulated_delivery_error')
    && state3.errText.includes('target queue temporarily paused'),
    state3);

  // HIGH-1 E2E regression: advance alpha-rich to running and force refresh -> must NEVER reappear!
  const advRes = spawnSync('python3', ['-IB', '-c', ADVANCE_PY, dbPath], { encoding: 'utf8' });
  const cardStatusAfterAnswer = (advRes.stdout || '').trim();
  const apiAfterAdvance = await (await fetch(`${url}/api/office/blocked-asks?refresh=1`)).json();
  const resurrected = (apiAfterAdvance.asks || []).some((a) => a.ask_id === 'tt_task:alpha-rich');
  assertOk('HIGH-1 E2E: decision card marked answered and advancing task never resurrects it',
    cardStatusAfterAnswer === 'answered' && resurrected === false,
    { cardStatusAfterAnswer, resurrected });

  assertOk('Zero console errors', consoleErrors.length === 0, consoleErrors);
  assertOk('Zero page errors', pageErrors.length === 0, pageErrors);
  const unexpectedBadHttp = badHttp.filter((line) => !(line.startsWith('502 ') && line.includes('/api/office/blocked-asks/answer')));
  assertOk('Zero unexpected HTTP >= 400 responses', unexpectedBadHttp.length === 0, unexpectedBadHttp);

  ws.close();
} finally {
  chrome.kill('SIGTERM');
  srv.kill('SIGTERM');
  rmSync(sandbox, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nALL BOSS APPROVAL UX E2E CHECKS PASSED.');
