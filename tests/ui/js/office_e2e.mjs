// Real Headless Browser E2E Verification for tt Office World 2.0 Wave B (?view=office).
// Spins up an isolated `bin/serve --fixtures --state-root <mktemp>` with isolated
// TT_OFFICE_PREFS_PATH, TT_OFFICE_PACKS_DIR, TT_OFFICE_RELAY_PATH, and seeded TT_HUB_DB
// (never touches live port 8764 or real DB), drives Chrome headless via CDP at 1440x900,
// verifies:
//   - Pluggable Office Pack switching (software-hq -> creative-studio -> custom sandbox pack)
//   - Declarative Modular Role Cards in Room Inspector Drawer (SRE / War Room)
//   - Boss Executive Console 2-tab header with searchable Decision Memory Tab (D01-D05)
//   - Walk-Up-to-Bot Fire-and-Forget RPG Dialogue ([T] near Bot -> POST /api/office/bot-talk 201
//     -> Bot bubble "收到，馬上處理！" -> dialogue auto-close -> courier & counter update)
//   - Wave B Polish Addendum: ~1.35x character scale, Back-to-Back 4-Desk Workbench Islands
//     (complete 4-desk rows, empty chairs, 2 parallel workers on adjacent real chairs),
//     TV wall Pass 3 Y-sort (y > 834 in front of TV), chair-free Charcoal Sofa seating,
//     autonomous roaming empty-handed idle couriers & 5 proximity frameless glass doors
//   - W2 input & display correctness: scroll-proportional wheel zoom, DPR change without a resize event,
//     E opens the room the Boss stands in (never a stale selection), B as a pure Boss HUD toggle,
//     status card hidden while the bot dialogue is open, one handoff-log row per dispatch
//   - PR-2B Boss seat: boots seated behind the Boss desk; desk click, E by the chair and B inside the suite end in
//     the same seated state; Esc never stands the Boss up; a sit-opened Boss HUD collapses on stand-up while a
//     B-opened one stays; seated emotion follows the HUD with a short success burst after a sign-off dispatch
//   - PR-3A toolbar & stage: one-row top HUD (<= 46px) at 1440x900 and 1280x800 with the stage filling the viewport
//     (re-based by PR-3D: >= 896px / >= 796px, no page scroll, nothing under the office or the guild view), no floor button on a
//     single-floor office, no ticker while nothing happened, every relocated control reachable from the Scene menu,
//     three-way lighting that follows the site theme by default and survives a reload through localStorage, a "?"
//     toggle (button and key) for the shortcut strip, and a seat-triggered Boss HUD that leaves open popovers alone
//   - PR-3B art & beacons: 23 walnut desk / tabletop prop / table / nameplate PNGs served at native size; below
//     zoom 0.6 one screen-space beacon per project (name + blocked count, >= 12px, red board when blocked); a
//     blocked project out of view gets an arrow on the nearest edge, and clicking it flies the camera there and
//     opens the room drawer on its blocked tasks; the War Room display shows the Boss-console counts and the
//     review whiteboard the real pending-review tasks -> 5 more screenshots (01..05 panoramic / zoomed / screens)
//   - PR-3C command deck: zero-radius pixel shell (computed radius / blur / backdrop scan of the whole office);
//     Command Deck flush right, full height, 420px, >= 420px of scrolling middle, never shown with the room drawer;
//     project cards fly the camera and keep the deck open; decision digest with a fixed unfiltered denominator;
//     seat push-in (zoom >= 1.25, Boss on the left third, restored on stand-up or deck close, instant under
//     prefers-reduced-motion); status card docked bottom-left with 交辦 / 詳情 / 對焦; one click selects a character
//     and never opens the dialogue; 交辦 walks the Boss over first; multi-line briefing with its own empty-input
//     message, per-Bot draft and a 查看任務 toast; task list blocked -> working -> queued with a "還有 N 筆" tail;
//     M toggles the minimap -> 4 more screenshots (01-boss-seated-command-deck .. 04-drawer-blocked-first-zero-radius)
//   - PR-3D immersive stage: office and guild stages are 100% of the window at 1440x900 and 1280x800 (no frame,
//     no main padding, no page scroll); lens deck top-left and command strip top-right are zero-radius boards that
//     never overlap; the Command Deck, the room drawer, the Scene menu and the page notices all start under them;
//     F fits the whole building at zoom >= 0.56; the palette (strip button, Cmd+K, Ctrl+K) and the Scene menu both
//     reach new draft and the theme toggle; 總覽 / 列表 get their header and page layout back untouched
//     -> 4 more screenshots (01-office-immersive-1440x900-panorama .. 04-rpg-immersive-1440x900)
//   - PR-3E Default Boss art: 36 sprite / zone-map / inbox PNGs served byte-identical to the delivery; the Default
//     Boss draws boss_* sheets standing and walking in all four directions (left = mirrored right) and seated
//     (review while the Command Deck is open, a ~0.8s stamp on sign-off, think while a decision waits, rock when the
//     desk is quiet); a special character keeps their own sheets with think / happy standing in; the Boss desk
//     inbox shows empty / docs / alert by day and night on one fixed 40x28 rect -> 4 more screenshots
//     (01-boss-seated-review-and-alert-inbox-day .. 04-boss-inbox-empty-and-docs) plus two art-palette extras
//   - PR-3F blocked asks: a fake runner CLI (TT_RUNNER_CLI, sandbox only) lists agent questions; they lead 等你決定
//     as zero-radius answer cards (option keys with the asker's 建議 mark, an answer box, 送出回覆並喚醒); a pick
//     plus a typed note is sent with one real click as a CSRF-protected POST carrying a request id, the fake CLI
//     receives it on stdin (--body-file -), the toast names the woken Bot, the seated Boss stamps for ~0.8s and
//     the card leaves although the runner still lists the item; a second submit while one is out sends nothing;
//     a project drawer shows its own questions under the header (Enter sends) and a tracked task is answered
//     from its own row -> 3 more screenshots (01-command-deck-blocked-asks-day .. 03-drawer-inline-ask-card)
//   - PR-5a cross-view continuity: the office scene (standing Boss, zoom, floor, follow) is kept in sessionStorage
//     between visits and falls back to the default seat on a point inside a wall, an unreadable entry or a missing
//     floor; ?project= travels with every tab switch and takes the office camera (also over the remembered scene);
//     the command palette lists 前往 / 派工給 / 切日夜 (切樓層 with more than one floor) only while the office is
//     mounted; `/` and N work in the office; a task panel writes ?task= as one history entry (Back closes it, the
//     office is not rebuilt), deep links open it, and it wears the dark shell over a night office and the guild
//     -> 4 more screenshots (01-header-3groups-list .. 04-rpg-dark-task-drawer)
//   - SG slice: 48 kurisu / kyouma sheets and the 2 side-table props served as PNG; both characters offered in the
//     picker, walking the four directions and the four diagonals on their own sheets as the Boss, and cast onto the two
//     Command Room seats from the drawer; the divergence meter table by the Boss doorway (live 0.HHMMSS tubes, the door
//     left clear, pointer + warm frame on hover) opens a zero-radius modal by click or by E from the floor in front of
//     it: 01 時間 / 02 世界線 with reading, 1.048596 target, error, fate index and verdict, 重新觀測世界線, 收束至 1.048596,
//     Esc / close button / backdrop, no roll under prefers-reduced-motion, the detector site only as a new-tab link
//     that is never requested; Command Room wall display, both console seats (a running spec task seats the
//     commander), 交辦 and T still work
//     -> 7 more screenshots (sg-01-character-picker-sg .. sg-07-commander-room-sg-cast)
//   - Cast slice: 216 sheets of nine more special characters (Hunter x Hunter, Attack on Titan, Jujutsu Kaisen) served
//     as PNG; the picker shows its 17 cards at once (equal cards, whole one-line labels, nothing under the footer, the
//     bottom rows clickable); one prefs save casts the nine onto nine staff seats and the reopened office shows them
//     by day and by night with no chroma-key pixel in the frame; one of them walks the floor as the Boss
//     -> 6 more screenshots (cast-01-character-picker-16 .. cast-06-closeup-jjk)
//   - 0 console errors, 0 page errors, 0 AudioContext autoplay warnings, 0 external network requests
//     on default boot, 0 native <select>
//   - Saves its 1440x900 screenshots to the directory given as argv[2] (or TT_OFFICE_E2E_SHOTS_DIR)
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PR3E_ART_FILES } from './pr3e_art_files.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOTS_DIR = process.argv[2]
  || process.env.TT_OFFICE_E2E_SHOTS_DIR
  || join(homedir(), '.cache', 'claude-tmp', 'office-v9-openplan', 'wave-b-shots');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
};

function seedSandboxDecisionsDb(hubPath) {
  const pyCode = `
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute("""
CREATE TABLE decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    policy_code TEXT, category TEXT, scope TEXT, topic TEXT, decision TEXT,
    when_trigger TEXT, principle TEXT, default_action TEXT, authority TEXT,
    exceptions TEXT, status TEXT, hit_count INTEGER, last_hit_at TEXT,
    created_at TEXT, updated_at TEXT, tags_json TEXT
)
""")
rows = [
    ('D01', 'architecture', 'global', '可插拔零鎖定介面', '所有外部整合透過標準 adapter 注入', '新增外部工具整合時', '保持主程式可攜且無供應商鎖定', '定義抽象介面與本地 fallback', 'owner', '無', 'active', 12, '2026-12-10T08:00:00Z', '2026-11-01T00:00:00Z', '2026-12-10T08:00:00Z', '["adapter","portable"]'),
    ('D02', 'security', 'global', '公開倉庫零私密外洩', '禁止提交本機路徑、金鑰或內部代碼', '提交任何變更前', '程式碼庫須完全可攜公開', '執行 audit-public 檢查達零告警', 'owner', '無', 'active', 9, '2026-12-11T09:00:00Z', '2026-11-02T00:00:00Z', '2026-12-11T09:00:00Z', '["security","hygiene"]'),
    ('D03', 'ui', 'office', '安全宣告式元件渲染', '所有前端卡片使用純 DOM API 建構', '擴充辦公室模組卡片時', '禁止字串拼裝 HTML 與原生下拉選單', '使用 office-cards.js 白名單元件', 'owner', '無', 'active', 7, '2026-12-12T10:00:00Z', '2026-11-03T00:00:00Z', '2026-12-12T10:00:00Z', '["ui","dom","xss"]'),
    ('D04', 'ops', 'global', '沙盒雙環境驗證門檻', '所有功能須在隔離沙盒驗證並保持零停機', '發版與合併前', '絕不直接寫入正式執行埠或主資料庫', '啟動 mktemp 沙盒執行雙版本與 E2E 測試', 'owner', '緊急止血除外', 'active', 6, '2026-12-13T11:00:00Z', '2026-11-04T00:00:00Z', '2026-12-13T11:00:00Z', '["ops","sandbox"]'),
    ('D05', 'workflow', 'office', '辦公室任務即時閉環', '透過對話交辦即建立正式待辦並派信差送達', '在辦公室與員工互動交辦時', '不顯示冗長聊天紀錄，保持簡潔派單體驗', '建立 ready 任務並顯示收到馬上處理泡泡', 'owner', '無', 'active', 5, '2026-12-14T12:00:00Z', '2026-11-05T00:00:00Z', '2026-12-14T12:00:00Z', '["workflow","office"]'),
]
db.executemany(
    """INSERT INTO decisions
       (policy_code, category, scope, topic, decision, when_trigger, principle, default_action,
        authority, exceptions, status, hit_count, last_hit_at, created_at, updated_at, tags_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
    rows,
)
db.commit()
db.close()
`;
  execFileSync('python3', ['-c', pyCode, hubPath], { stdio: 'inherit' });
}

function seedCustomOfficePack(packsDir) {
  const packDir = join(packsDir, 'indie-lab');
  mkdirSync(packDir, { recursive: true, mode: 0o700 });
  const packManifest = {
    version: 1,
    id: 'indie-lab',
    name: '獨立研發實驗室',
    description: '沙盒外掛測試包：自訂紫色主題與研發實驗室卡片',
    theme_accent: '#a78bfa',
    counter_labels: ['實驗', '佇列', '異常'],
    zone_tints: {
      war: 'rgba(167, 139, 250, 0.14)',
      sre: 'rgba(139, 92, 246, 0.14)',
    },
    rooms: {
      war: {
        label: '原型設計室',
        subtitle: '實驗構想與架構驗證',
        cards: [
          { type: 'kpi_strip', title: '實驗室指標' },
          { type: 'decision_feed', title: '設計原則', limit: 3 },
          { type: 'quick_dispatch', title: '新增實驗單', stage: 'spec' },
        ],
      },
      sre: {
        label: '壓測監控中控',
        subtitle: '實驗環境穩定度追蹤',
        cards: [
          { type: 'kpi_strip', title: '機房狀態' },
          { type: 'status_matrix', title: '專案矩陣' },
          { type: 'task_list', title: '交付任務' },
        ],
      },
      pod: {
        label: '實驗工位',
        subtitle: '快速迭代開發中',
        cards: [
          { type: 'kpi_strip', title: '工位指標' },
          { type: 'task_list', title: '工位任務' },
          { type: 'quick_dispatch', title: '直接交辦' },
        ],
      },
    },
  };
  writeFileSync(join(packDir, 'pack.json'), JSON.stringify(packManifest, null, 2), { mode: 0o600 });
}

// PR-3F: a stand-in for the multi-agent runner CLI, living in the sandbox only. It answers the read-only queries
// from runner/state.json (empty until the PR-3F section fills it, so every earlier check sees no agent question)
// and logs each call (argv, stdin, the session variables it could see) to runner/calls.jsonl. Sending an answer
// never changes its state: the item stays listed, as it does on a real runner until the Bot acts.
const FAKE_RUNNER_SRC = `
const fs = require('fs');
const path = require('path');
let state = {};
try { state = JSON.parse(fs.readFileSync(path.join(__dirname, 'state.json'), 'utf8')); } catch { state = {}; }
const argv = process.argv.slice(2);
const verb = argv[0] === 'bot' && argv[1] === 'item' ? argv.slice(0, 3).join(' ') : argv.slice(0, 2).join(' ');
let stdin = '';
if (argv.includes('-')) { try { stdin = fs.readFileSync(0, 'utf8'); } catch { stdin = ''; } }
fs.appendFileSync(path.join(__dirname, 'calls.jsonl'), JSON.stringify({
  argv, verb, stdin,
  sessionEnv: Object.keys(process.env).filter((k) => k === 'ORCA_SESSION_ID' || k === 'ORCA_TERMINAL_HANDLE'),
}) + '\\n');
const out = (result) => { process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n'); process.exit(0); };
if (verb === 'worktree ps') out({ worktrees: [] });
if (verb === 'bot list') out({ bots: state.bots || [] });
if (verb === 'bot item list') out({ items: (state.items || {})[argv[argv.indexOf('--bot') + 1]] || [] });
if (verb === 'orchestration gate-list') out({ gates: state.gates || [] });
if (verb === 'orchestration send') out({ message: { id: 'msg_e2e_' + Date.now() } });
if (verb === 'orchestration gate-resolve') out({ gate: { id: argv[argv.indexOf('--id') + 1], status: 'resolved' } });
process.stdout.write(JSON.stringify({ ok: false, error: { code: 'invalid_argument', message: 'unknown command' } }) + '\\n');
process.exit(1);
`;

function seedFakeRunner(sandbox) {
  const runnerDir = join(sandbox, 'runner');
  mkdirSync(runnerDir, { recursive: true, mode: 0o700 });
  const cli = join(runnerDir, 'fake-runner');
  writeFileSync(cli, `#!${process.execPath}\n${FAKE_RUNNER_SRC}`, { mode: 0o700 });
  writeFileSync(join(runnerDir, 'state.json'), '{}', { mode: 0o600 });
  return { runnerDir, cli };
}

async function startFixtureServer(sandbox) {
  const stateRoot = join(sandbox, 'state');
  const userHome = join(sandbox, 'userhome');
  const cfgDir = join(userHome, '.config', 'tt');
  const prefsPath = join(sandbox, 'office.json');
  const pipePath = join(sandbox, 'pipelines.json');
  const packsDir = join(sandbox, 'office-packs');
  const relayPath = join(sandbox, 'relay.json');
  const hubPath = join(sandbox, 'hub.sqlite3');

  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  mkdirSync(packsDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(cfgDir, 'local.json'), '{"pause_project":"review_gate"}\n', { mode: 0o600 });
  writeFileSync(relayPath, JSON.stringify({ default: { mode: 'none' } }), { mode: 0o600 });
  seedSandboxDecisionsDb(hubPath);
  seedCustomOfficePack(packsDir);
  const fakeRunner = seedFakeRunner(sandbox);

  const proc = spawn(join(REPO, 'bin', 'serve'), ['--fixtures', '--state-root', stateRoot, '--port', '0'], {
    cwd: REPO,
    env: {
      HOME: userHome,
      PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
      LANG: 'en_US.UTF-8',
      TMPDIR: sandbox,
      TT_TEST_SANDBOX: '1',
      TT_OFFICE_PREFS_PATH: prefsPath,
      TT_OFFICE_PACKS_DIR: packsDir,
      TT_OFFICE_RELAY_PATH: relayPath,
      TT_HUB_DB: hubPath,
      TT_PIPELINES_PATH: pipePath,
      TT_RUNNER_CLI: fakeRunner.cli,
      GG_TRACKING_QUOTA_SEARCH_DIRS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  proc.stderr.on('data', (d) => { stderrBuf += d.toString(); });

  const url = await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      rejectReady(new Error(`fixture server timeout: ${stderrBuf}`));
    }, 12000);
    proc.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString();
      const line = stdoutBuf.split('\n')[0].trim();
      if (stdoutBuf.includes('\n') && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(line)) {
        clearTimeout(timer);
        resolveReady(line);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`fixture server exited (${code}): ${stderrBuf}`));
    });
  });

  return { proc, url, prefsPath, packsDir, hubPath, runnerDir: fakeRunner.runnerDir };
}

async function waitDevtoolsUrl(profile) {
  const file = join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !existsSync(file); i += 1) await sleep(100);
  if (!existsSync(file)) throw new Error('Chrome DevToolsActivePort did not appear');
  const port = readFileSync(file, 'utf8').split('\n')[0].trim();
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  return targets.find((t) => t.type === 'page').webSocketDebuggerUrl;
}

function createCdpClient(ws) {
  let seq = 0;
  const waiting = new Map();
  const listeners = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && waiting.has(msg.id)) {
      waiting.get(msg.id)(msg);
      waiting.delete(msg.id);
    } else {
      for (const fn of listeners) fn(msg);
    }
  };
  return {
    send: (method, params = {}) => new Promise((resolveCmd) => {
      seq += 1;
      waiting.set(seq, resolveCmd);
      ws.send(JSON.stringify({ id: seq, method, params }));
    }),
    on: (fn) => listeners.push(fn),
  };
}

async function main() {
  const sandbox = mkdtempSync(join(tmpdir(), 'tt-office-wb-e2e-'));
  const profile = join(sandbox, 'chrome');
  mkdirSync(profile, { mode: 0o700 });
  mkdirSync(SHOTS_DIR, { recursive: true, mode: 0o755 });

  const srv = await startFixtureServer(sandbox);
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--hide-scrollbars',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--no-default-browser-check',
      `--user-data-dir=${profile}`,
      '--remote-debugging-port=0',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  try {
    const ws = new WebSocket(await waitDevtoolsUrl(profile));
    await new Promise((r) => { ws.onopen = r; });
    const cdp = createCdpClient(ws);

    const errors = [];
    const audioWarnings = [];
    const requests = [];
    const botTalkResponses = [];
    const packsResponses = [];
    const decisionsResponses = [];
    const prefsWriteBodies = [];
    const httpFailures = [], failedRequests = [], navigationAborts = [];
    const botTalkBodies = [];
    const handoffFeedAsks = [];
    const botTalkAnsweredAt = [];
    const askGets = [];
    const askPosts = [];
    const askResponses = [];

    cdp.on((m) => {
      if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        errors.push(d.exception?.description || d.text || 'Runtime.exceptionThrown');
      }
      if (m.method === 'Runtime.consoleAPICalled') {
        const text = (m.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (m.params.type === 'error') errors.push(text);
        if (/AudioContext/i.test(text)) audioWarnings.push(text);
      }
      if (m.method === 'Log.entryAdded') {
        const text = m.params.entry?.text || '';
        if (m.params.entry?.level === 'error') errors.push(text || 'Log error');
        // Autoplay-policy warnings arrive at "warning" level, so they are collected at every level
        if (/AudioContext/i.test(text)) audioWarnings.push(text);
      }
      if (m.method === 'Network.requestWillBeSent') {
        requests.push(m.params.request.url);
        const req = m.params.request;
        if (req.url.includes('/api/office/prefs') && req.method !== 'GET') prefsWriteBodies.push(req.postData || '');
        if (req.url.includes('/api/office/bot-talk')) botTalkBodies.push(req.postData || '');
        if (req.url.includes('/api/office/handoffs')) handoffFeedAsks.push({ at: Date.now(), query: req.url.split('?')[1] || '' });
        if (req.url.includes('/api/office/blocked-asks')) {
          if (req.method === 'POST') askPosts.push({ url: req.url, headers: req.headers || {}, body: req.postData || '' });
          else askGets.push(req.url.replace(/^https?:\/\/[^/]+/, ''));
        }
      }
      if (m.method === 'Network.loadingFailed') {
        const { canceled, errorText } = m.params;
        (canceled && errorText === 'net::ERR_ABORTED' ? navigationAborts : failedRequests).push(errorText);
      }
      if (m.method === 'Network.responseReceived') {
        const res = m.params.response;
        if (res.status >= 400) httpFailures.push(`${res.status} ${res.url.replace(/^https?:\/\/[^/]+/, '')}`);
        if (res.url.includes('/api/office/bot-talk')) botTalkResponses.push(res.status);
        if (res.url.includes('/api/office/bot-talk')) botTalkAnsweredAt.push(Date.now());
        if (res.url.includes('/api/office/packs')) packsResponses.push(res.status);
        if (res.url.includes('/api/office/decisions')) decisionsResponses.push(res.status);
        if (res.url.includes('/api/office/blocked-asks')) askResponses.push(`${res.status} ${res.url.replace(/^https?:\/\/[^/]+/, '')}`);
      }
    });

    for (const domain of ['Runtime', 'Log', 'Network', 'Page']) {
      await cdp.send(`${domain}.enable`);
    }

    const evaluate = async (expression) => {
      const resp = await cdp.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (resp.result?.exceptionDetails) {
        throw new Error(resp.result.exceptionDetails.exception?.description || resp.result.exceptionDetails.text);
      }
      return resp.result?.result?.value;
    };

    const waitFor = async (expression, timeoutMs = 10000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await evaluate(expression)) return true;
        await sleep(100);
      }
      return false;
    };

    const clickSel = (sel) => evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return false;
      el.click();
      return true;
    })()`);

    // PR-3A: the occasional controls live in the Scene menu. el.click() also "succeeds" on a node that is not laid
    // out, so the menu is opened for real first and the target must have a box before it is clicked.
    const SCENE_OPEN = "document.querySelector('#officeView [data-panel=\"scene-pop\"]')?.hidden === false";
    const openScene = async () => {
      if (!(await evaluate(SCENE_OPEN))) await clickSel('#officeView [data-control="scene"]');
      return waitFor(SCENE_OPEN, 3000);
    };
    const closeScene = async () => {
      if (await evaluate(SCENE_OPEN)) await clickSel('#officeView [data-control="scene"]');
      return waitFor(`!(${SCENE_OPEN})`, 3000);
    };
    const isLaidOut = (sel) => evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    })()`);
    const sceneClick = async (sel) => {
      const ready = (await openScene()) && (await isLaidOut(sel));
      if (ready) await clickSel(sel);
      return ready;
    };
    const pickOfficeType = async (packId) => {
      const trigger = '#officeView [data-panel="scene-pop"] [data-control="office-type"] .of-cselect-trigger';
      const menuOpen = "document.querySelector('#officeView [data-control=\"office-type\"] .of-cselect-menu')?.hidden === false";
      const opened = (await sceneClick(trigger)) && (await waitFor(menuOpen, 3000));
      const option = `#officeView [data-control="office-type"] .of-cselect-option[data-value="${packId}"]`;
      const picked = opened && (await isLaidOut(option));
      if (picked) await clickSel(option);
      await closeScene();
      return picked;
    };

    // PR-3A layout probe, re-based on the PR-3D floating boards: the toolbar is the command strip (one pixel board
    // top-right), the stage is the whole window, and nothing at all is left under the office root
    const OFFICE_LAYOUT = `(() => {
      const box = (el) => {
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, w: r.width, h: r.height };
      };
      const hud = document.querySelector('#officeView .of-command-strip');
      const controls = [...hud.querySelectorAll(':scope > .of-hud-group > *')]
        .filter((el) => el.getBoundingClientRect().width > 0)
        .map((el) => ({ key: el.dataset.control || el.dataset.role || '', ...box(el) }));
      return {
        inner: [innerWidth, innerHeight],
        scrollW: document.documentElement.scrollWidth,
        scrollH: document.documentElement.scrollHeight,
        hud: box(hud),
        lens: box(document.querySelector('body > header')),
        stage: box(document.querySelector('#officeView .of-stage-wrap')),
        root: box(document.querySelector('#officeView .of-root')),
        mainPadBottom: parseFloat(getComputedStyle(document.querySelector('main')).paddingBottom),
        controls,
      };
    })()`;
    const layoutVerdict = (m, minStageH) => {
      const row = [...m.controls].sort((a, b) => a.left - b.left);
      const v = {
        keys: row.map((c) => c.key),
        // one row: every control vertically overlaps every other one, none overlaps its neighbour sideways,
        // and all of them sit inside the bar
        singleRow: row.length > 0 && Math.max(...row.map((c) => c.top)) < Math.min(...row.map((c) => c.bottom)),
        noOverlap: row.every((c, i) => i === 0 || c.left >= row[i - 1].right - 0.5),
        insideBar: row.every((c) => c.left >= m.hud.left - 0.5 && c.right <= m.hud.right + 0.5
          && c.top >= m.hud.top - 0.5 && c.bottom <= m.hud.bottom + 0.5),
        hudH: Math.round(m.hud.h * 10) / 10,
        stageH: Math.round(m.stage.h * 10) / 10,
        noScroll: m.scrollH <= m.inner[1] && m.scrollW <= m.inner[0],
        bottomGap: Math.round((m.inner[1] - m.root.bottom) * 10) / 10,
        mainPadBottom: m.mainPadBottom,
        // PR-3D: the strip stays inside the window and strictly right of the lens deck
        boardGap: Math.round((m.hud.left - m.lens.right) * 10) / 10,
        stripInView: m.hud.left >= 0 && m.hud.right <= m.inner[0] && m.hud.top >= 0,
      };
      v.toolbarOk = v.singleRow && v.noOverlap && v.insideBar && v.hudH <= 46 && v.boardGap > 0 && v.stripInView;
      // 100% stage: the office root ends exactly at the bottom of the window, main keeps no padding
      v.stageOk = v.stageH >= minStageH && v.noScroll && Math.abs(v.bottomGap) <= 0.5 && v.mainPadBottom === 0;
      return v;
    };

    const captureShot = async (filename) => {
      const { result } = await cdp.send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: false,
      });
      const dest = join(SHOTS_DIR, filename);
      writeFileSync(dest, Buffer.from(result.data, 'base64'));
      return dest;
    };

    // PR-3D helpers. boxesOf: rects (x / y / w / h), computed radius and hit-test of a named set of elements.
    // hit = the element (or something inside it) is what a click at its centre lands on.
    const boxesOf = (map) => evaluate(`(() => {
      const out = {};
      for (const [name, sel] of Object.entries(${JSON.stringify(map)})) {
        const el = document.querySelector(sel);
        if (!el) { out[name] = null; continue; }
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        const top = r.width > 0 && r.height > 0 ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
        out[name] = {
          x: Math.round(r.left * 10) / 10, y: Math.round(r.top * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10,
          radius: cs.borderRadius, border: cs.borderTopWidth + ' ' + cs.borderTopStyle, position: cs.position,
          shown: r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none',
          hit: !!top && (top === el || el.contains(top)),
        };
      }
      return out;
    })()`);
    const boxHit = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
    const boxInView = (b, vw, vh) => b.x >= 0 && b.y >= 0 && b.x + b.w <= vw && b.y + b.h <= vh;
    const pageFrame = () => evaluate(`({
      inner: [innerWidth, innerHeight],
      scroll: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
      scrolled: [scrollX, scrollY],
      mainPad: getComputedStyle(document.querySelector('main')).padding,
    })`);
    // Cmd/Ctrl + K the way a keyboard sends it (modifier bit 4 = Meta, 2 = Ctrl)
    const sendPaletteChord = async (modifiers) => {
      const ev = { key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75, modifiers };
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...ev });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...ev });
    };
    const PALETTE_OPEN = "document.getElementById('palette').open === true";
    const paletteFind = (query) => evaluate(`(() => {
      const find = document.getElementById('find');
      find.value = ${JSON.stringify(query)};
      find.dispatchEvent(new Event('input', { bubbles: true }));
      return [...document.querySelectorAll('#commands button')].map((b) => b.textContent);
    })()`);
    const paletteRun = (label) => evaluate(`(() => {
      const btn = [...document.querySelectorAll('#commands button')].find((b) => b.textContent === ${JSON.stringify(label)});
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    const closePalette = () => evaluate("(() => { const d = document.getElementById('palette'); if (d.open) d.close(); return !d.open; })()");
    const CMD_NEW_DRAFT = '新增草稿\u3000N';
    const CMD_THEME = '切換淺色／深色主題';

    const sendKey = async (key, code, holdMs = 0) => {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, text: key.length === 1 ? key : '' });
      if (holdMs > 0) await sleep(holdMs);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code });
    };

    const moveMouse = async (clientX, clientY) => {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: clientX, y: clientY, button: 'none' });
    };

    const clickCanvasPoint = async (clientX, clientY) => {
      await moveMouse(clientX, clientY);
      await sleep(40);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: clientX, y: clientY, button: 'left', clickCount: 1 });
      await sleep(40);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: clientX, y: clientY, button: 'left', clickCount: 1 });
    };

    const wheelAt = (clientX, clientY, deltaY) => cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: clientX, y: clientY, deltaX: 0, deltaY,
    });

    const SNAP = "document.querySelector('#officeView .of-root').getOfficeViewSnapshot()";
    // PR-3D: side panels start right under the floating top boards (8px inset + 42px board + 6px gap)
    const PANEL_TOP = 56;

    const worldToClient = (wx, wy) => evaluate(`(() => {
      const snap = document.querySelector('#officeView .of-root').getOfficeViewSnapshot();
      const stage = document.querySelector('#officeView .of-stage').getBoundingClientRect();
      const cam = snap.camera;
      return {
        x: stage.left + (Number(${wx}) - cam.x) * cam.zoom + cam.viewW * 0.5,
        y: stage.top + (Number(${wy}) - cam.y) * cam.zoom + cam.viewH * 0.5,
      };
    })()`);

    const clearToastAndCard = () => evaluate(`(() => {
      const t = document.getElementById('toast');
      if (t) { t.classList.remove('show'); t.textContent = ''; }
      const card = document.querySelector('#officeView .of-status-card');
      if (card) card.hidden = true;
    })()`);

    const focusCameraWorldAt = async (wx, wy, targetZoom = 1.25) => {
      await sendKey('f', 'KeyF');
      await sleep(340);
      const clickMm = async () => {
        const pt = await evaluate(`(() => {
          const snap = document.querySelector('#officeView .of-root').getOfficeViewSnapshot();
          const mm = document.querySelector('#officeView .of-minimap-canvas');
          const r = mm.getBoundingClientRect();
          const sc = Math.min((r.width - 12) / snap.worldW, (r.height - 12) / snap.worldH);
          const ox = (r.width - snap.worldW * sc) * 0.5;
          const oy = (r.height - snap.worldH * sc) * 0.5;
          return { x: r.left + ox + ${wx} * sc, y: r.top + oy + ${wy} * sc };
        })()`);
        await clickCanvasPoint(pt.x, pt.y);
      };
      await clickMm();
      await sleep(180);
      for (let k = 0; k < 14; k += 1) {
        const z = await evaluate("document.querySelector('#officeView .of-root').getOfficeViewSnapshot().cameraZoom || 1");
        if (z >= targetZoom - 0.04) break;
        await sendKey('+', 'Equal');
        await sleep(110);
      }
      await clickMm();
      await sleep(420);
    };

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // =========================================================================
    // 1. Direct boot /?view=office -> Verify zero external reqs, 4-desk islands,
    //    roaming empty-handed idle couriers & custom sandbox Office Pack discovered
    // =========================================================================
    await cdp.send('Page.navigate', { url: `${srv.url}?view=office` });
    check(
      'wave B boot: mounts 2240x1472 office canvas, fetches /api/office/packs (3 built-in + custom indie-lab) & 0 native <select>',
      await waitFor(`(() => {
        const root = document.querySelector('#officeView .of-root');
        const snap = root?.getOfficeViewSnapshot?.();
        return !!root && !document.getElementById('officeView').hidden
          && !!snap && snap.worldW === 2240 && snap.worldH === 1472
          && Array.isArray(snap.availablePacks) && snap.availablePacks.includes('indie-lab')
          && document.querySelectorAll('#officeView select').length === 0;
      })()`, 12000),
    );
    await sleep(700);

    const bootOrigin = new URL(srv.url).origin;
    const bootExternalReqs = requests.filter((u) => !u.startsWith(bootOrigin) && !u.startsWith('data:') && u !== 'about:blank');

    // =========================================================================
    // PR-2B S1. Right after boot, before any input: the Boss is already seated behind the Boss desk facing out,
    //           the camera follows him, the Boss HUD is closed and no status card covers the scene
    // =========================================================================
    const bossSeat = () => evaluate(`(() => {
      const s = ${SNAP};
      const b = s.boss;
      const card = document.querySelector('#officeView .of-status-card');
      const eBtn = card.querySelector('.of-rc-actions [data-slot="detail"]');
      return {
        seat: {
          inChair: b.inChair, phase: b.interactPhase, station: b.interactStationId, pose: b.pose, facing: b.facing,
          x: Math.round(b.x), y: Math.round(b.y),
        },
        x: b.x, y: b.y, pathLen: b.pathLen, inBossSuite: b.inBossSuite, emotion: b.seatEmotion,
        onScreen: b.screenX > 0 && b.screenX < s.camera.viewW && b.screenY > 0 && b.screenY < s.camera.viewH,
        followBoss: s.camera.followBoss,
        hudOpen: s.bossHud.open, hudAuto: s.bossHud.autoOpened, pending: s.bossHud.pendingDecisions,
        eAction: s.eAction,
        cardVisible: !card.hidden && s.statusPopover.visible,
        eLabel: eBtn ? eBtn.textContent : '', eDataAction: eBtn ? eBtn.dataset.action : '',
      };
    })()`);
    const BOSS_SEATED = { inChair: true, phase: 'PERFORMING', station: 'boss_desk', pose: 'sit_type', facing: 'down', x: 902, y: 396 };
    const CHAIR_ENTRY = { x: 902, y: 352 }; // boss_desk entryPoint: the 48px E reach is measured from here
    const isSeated = (st) => JSON.stringify(st.seat) === JSON.stringify(BOSS_SEATED);
    // Seated action table (S4, PR-3E): reviewing the clipboard while the HUD is open, thinking while decisions wait
    // with it closed, relaxed otherwise
    const deskEmotion = (st) => (st.hudOpen ? 'review' : (st.pending > 0 ? 'think' : 'rock'));
    const waitSeated = (want, timeoutMs = 8000) => waitFor(`${SNAP}.boss.inChair === ${want}`, timeoutMs);
    const waitHud = (open, timeoutMs = 3000) => waitFor(`${SNAP}.bossHud.open === ${open}`, timeoutMs);

    const bootSeat = await bossSeat();
    const shotBootSeated = await captureShot('01-boot-boss-seated.png');
    // The fixture dashboard carries decisions waiting for the owner, so the seated emotion here is the reviewing one;
    // the relaxed branch (nothing pending, HUD closed) is locked by the office-sim unit tests.
    check(
      'PR-2B S1 boot: Boss seated in the Boss chair facing down, camera following, Boss HUD closed, no status card',
      isSeated(bootSeat) && bootSeat.followBoss && bootSeat.onScreen && !bootSeat.hudOpen && !bootSeat.cardVisible
        && bootSeat.emotion === deskEmotion(bootSeat) && existsSync(shotBootSeated),
      JSON.stringify(bootSeat),
    );

    // =========================================================================
    // PR-3A boot. Still before any input: one-row toolbar, viewport-filling stage, no lone F1, no idle ticker,
    //             lighting following the site theme, trimmed minimap head -> Screenshot 01-1440x900-toolbar-stage
    // =========================================================================
    const bootLayout = layoutVerdict(await evaluate(OFFICE_LAYOUT), 896);
    check(
      'PR-3A 1440x900 toolbar: single row, command strip <= 46px and clear of the lens deck, holds exactly pipeline + scene + trends-report | boss-hud + audio + palette',
      bootLayout.toolbarOk && bootLayout.keys.join(',') === 'pipeline,scene,trends-report,boss-hud,audio,palette',
      JSON.stringify(bootLayout),
    );
    check(
      'PR-3A / PR-3D 1440x900 stage: >= 896px tall (the whole window), no page scroll, nothing under the office root',
      bootLayout.stageOk,
      JSON.stringify({ stageH: bootLayout.stageH, noScroll: bootLayout.noScroll, bottomGap: bootLayout.bottomGap }),
    );
    const bootChrome = await evaluate(`(() => {
      const root = document.querySelector('#officeView .of-root');
      const snap = root.getOfficeViewSnapshot();
      const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width, h: r.height }; };
      const ticker = root.querySelector('[data-role="ticker"]');
      const audioBtn = root.querySelector('[data-control="audio"]');
      const mm = root.querySelector('.of-minimap-box');
      const head = [...root.querySelectorAll('.of-minimap-head > *')];
      const help = root.querySelector('[data-control="hotkeys"]');
      const stage = root.querySelector('.of-stage-wrap');
      return {
        totalFloors: root.dataset.totalFloors,
        floorNodes: root.querySelectorAll('.of-floor-switcher, .of-floor-tab, [data-control="floor-switcher"]').length,
        ticker: { hidden: ticker.hidden, ...box(ticker), display: getComputedStyle(ticker).display, events: snap.ticker.events },
        lighting: { mode: snap.lightingMode, render: snap.renderTheme, attr: root.dataset.lighting, ofTheme: root.dataset.ofTheme,
          stored: localStorage.getItem('tt.office.lighting.v1'), site: document.documentElement.dataset.theme },
        audio: { text: audioBtn.textContent, svg: audioBtn.querySelectorAll('svg').length, label: audioBtn.getAttribute('aria-label') || '', title: audioBtn.title || '' },
        minimap: {
          head: head.map((el) => ({ tag: el.tagName, text: el.textContent, action: el.dataset.action || '', h: el.getBoundingClientRect().height })),
          boxW: box(mm).w, canvasW: box(root.querySelector('.of-minimap-canvas')).w, box: box(mm),
          mapBtnInside: mm.querySelectorAll('[data-action="open-map"]').length,
        },
        help: box(help), stage: box(stage), scene: snap.scenePopoverOpen,
      };
    })()`);
    check(
      'PR-3A single floor: no floor switcher or floor tab anywhere in the DOM',
      bootChrome.totalFloors === '1' && bootChrome.floorNodes === 0,
      JSON.stringify({ totalFloors: bootChrome.totalFloors, floorNodes: bootChrome.floorNodes }),
    );
    check(
      'PR-3A ticker: with no events the whole button is hidden and takes no toolbar space',
      bootChrome.ticker.events === 0 && bootChrome.ticker.hidden && bootChrome.ticker.display === 'none' && bootChrome.ticker.w === 0,
      JSON.stringify(bootChrome.ticker),
    );
    check(
      'PR-3A lighting default: follows the site theme (system -> light site -> day) with nothing stored yet',
      bootChrome.lighting.mode === 'system' && bootChrome.lighting.attr === 'system' && bootChrome.lighting.stored === null
        && bootChrome.lighting.site === 'bauhaus-light' && bootChrome.lighting.render === 'light' && bootChrome.lighting.ofTheme === 'day',
      JSON.stringify(bootChrome.lighting),
    );
    check(
      'PR-3A audio toggle: icon-only button that keeps a full aria-label and title',
      bootChrome.audio.text === '' && bootChrome.audio.svg === 1 && bootChrome.audio.label.length >= 6 && bootChrome.audio.title === bootChrome.audio.label,
      JSON.stringify(bootChrome.audio),
    );
    const mmButtons = bootChrome.minimap.head.filter((n) => n.tag === 'BUTTON');
    check(
      'PR-3A minimap head: zoom-out, readout, zoom-in, fit, follow, collapse only; buttons >= 24px tall; full map moved out',
      mmButtons.length === 5 && bootChrome.minimap.head.length === 6
        && mmButtons.map((b) => b.action).join(',') === 'zoom-out,zoom-in,fit-all,follow-boss,toggle-minimap'
        && mmButtons.every((b) => b.h >= 24) && /^\d+%$/.test(bootChrome.minimap.head[1].text)
        && bootChrome.minimap.mapBtnInside === 0 && bootChrome.minimap.boxW <= bootChrome.minimap.canvasW + 16,
      JSON.stringify(bootChrome.minimap),
    );
    check(
      'PR-3A "?" toggle: sits in the bottom-left corner of the stage, clear of the bottom-right minimap; Scene menu closed on boot',
      bootChrome.help.w >= 24 && bootChrome.help.h >= 24 && bootChrome.help.left - bootChrome.stage.left < 40
        && bootChrome.stage.bottom - bootChrome.help.bottom < 40 && bootChrome.help.right < bootChrome.minimap.box.left
        && bootChrome.scene === false,
      JSON.stringify({ help: bootChrome.help, minimap: bootChrome.minimap.box, scene: bootChrome.scene }),
    );
    const shotToolbar1440 = await captureShot('01-1440x900-toolbar-stage.png');
    check('PR-3A screenshot: saved 01-1440x900-toolbar-stage.png', existsSync(shotToolbar1440), shotToolbar1440);

    // =========================================================================
    // W2-a. Before any real user gesture: wheel zoom is proportional to the scroll amount (P1-3) and neither the
    //       wheel nor a scripted click may create / resume an AudioContext (P2-8)
    // =========================================================================
    const stageBox = await evaluate(`(() => {
      const r = document.querySelector('#officeView .of-stage').getBoundingClientRect();
      return { cx: r.left + r.width * 0.5, cy: r.top + r.height * 0.5 };
    })()`);
    const settledZoom = async () => {
      await sleep(800); // camera zoom eases toward its target; read it once it has converged
      return evaluate(`${SNAP}.camera.zoom`);
    };
    const zoomBoot = await settledZoom();
    for (let i = 0; i < 12; i += 1) {
      await wheelAt(stageBox.cx, stageBox.cy, -2);
      await sleep(16);
    }
    const zoomTrackpad = await settledZoom();
    await wheelAt(stageBox.cx, stageBox.cy, -100);
    const zoomNotch = await settledZoom();
    check(
      'W2 P1-3 wheel zoom: 12 tiny trackpad events zoom gently (~x1.04, was x3.9) & one mouse notch stays ~x1.11',
      zoomTrackpad / zoomBoot > 1.02 && zoomTrackpad / zoomBoot < 1.07
        && zoomNotch / zoomTrackpad > 1.09 && zoomNotch / zoomTrackpad < 1.13,
      JSON.stringify({ zoomBoot, zoomTrackpad, zoomNotch }),
    );
    await clickSel('#officeView [data-action="fit-all"]');
    await sleep(200);
    check(
      'W2 P2-8 audio: wheel + scripted click before any real gesture raise 0 AudioContext warnings',
      audioWarnings.length === 0,
      audioWarnings.slice(0, 2).join(' | '),
    );

    // =========================================================================
    // W2-b. DPR change with an unchanged CSS size (window dragged between a Retina and a 1x display): the canvas
    //       backing store must follow without any window resize event (P0-6)
    // =========================================================================
    const canvasDims = () => evaluate(`(() => {
      const c = document.querySelector('#officeView canvas.of-canvas');
      const m = document.querySelector('#officeView .of-minimap-canvas');
      return {
        w: c.width, h: c.height, cssW: Math.round(c.getBoundingClientRect().width), miniW: m.width,
        dpr: window.devicePixelRatio, resizes: window.__w2ResizeCount || 0,
      };
    })()`);
    await evaluate(`(() => {
      window.__w2ResizeCount = 0;
      window.addEventListener('resize', () => { window.__w2ResizeCount += 1; });
    })()`);
    const dimsDpr1 = await canvasDims();
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
    const dprUpOk = await waitFor(`(() => {
      const c = document.querySelector('#officeView canvas.of-canvas');
      return window.devicePixelRatio === 2 && c.width === ${dimsDpr1.w} * 2 && c.height === ${dimsDpr1.h} * 2;
    })()`, 3000);
    const dimsDpr2 = await canvasDims();
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const dprDownOk = await waitFor(`(() => {
      const c = document.querySelector('#officeView canvas.of-canvas');
      return window.devicePixelRatio === 1 && c.width === ${dimsDpr1.w} && c.height === ${dimsDpr1.h};
    })()`, 3000);
    check(
      'W2 P0-6 DPR 1 -> 2 -> 1 with unchanged CSS size: stage + minimap backing stores follow with no resize event',
      dprUpOk && dprDownOk
        && dimsDpr2.cssW === dimsDpr1.cssW && dimsDpr2.miniW === dimsDpr1.miniW * 2 && dimsDpr2.resizes === 0,
      JSON.stringify({ dimsDpr1, dimsDpr2 }),
    );

    // =========================================================================
    // PR-2B S1-S6. Stand up only by moving, three sit paths with one seated state, Esc keeps the seat, and the Boss
    //              HUD follows the chair (auto-opened by sitting -> collapses on stand-up; opened with B -> stays)
    // =========================================================================
    const standUpWithW = async () => {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'w', code: 'KeyW', text: 'w' });
      const stood = await waitFor(`(() => { const b = ${SNAP}.boss; return !b.inChair && b.interactPhase === 'NONE'; })()`, 3000);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'w', code: 'KeyW' });
      await sleep(250);
      return stood;
    };
    await focusCameraWorldAt(902, 420, 1.0); // W2-a left the camera on the full-office fit; bring the Boss suite up close
    await moveMouse(20, 10); // hover outranks the chair in the E priority: keep the pointer off the stage
    await sleep(120);
    const seatedBeforeFirstKey = isSeated(await bossSeat());

    // S1 / S5: the first movement key stands the Boss up next to the chair; the status card now offers "入座 (E)"
    const stoodFromBoot = await standUpWithW();
    const nearChair = await bossSeat();
    const shotNearChair = await captureShot('02-near-chair-e-prompt.png');
    check(
      'PR-2B S1/S2 first W stands the Boss up within 48px of the chair entry & the status card E button reads 入座 (E)',
      seatedBeforeFirstKey && stoodFromBoot && !nearChair.seat.inChair && Math.hypot(nearChair.x - CHAIR_ENTRY.x, nearChair.y - CHAIR_ENTRY.y) <= 48
        && nearChair.eAction === 'sit' && nearChair.cardVisible && nearChair.eLabel === '入座 (E)'
        && nearChair.eDataAction === 'card-sit-boss-chair' && !nearChair.hudOpen && existsSync(shotNearChair),
      JSON.stringify(nearChair),
    );

    // S2b: E sits the Boss down and sitting opens the Boss HUD; S4: HUD open -> reviewing
    await sendKey('e', 'KeyE');
    const satByE = await waitSeated(true);
    await waitHud(true);
    const seatedByE = await bossSeat();
    check(
      'PR-2B S2b E by the chair: same seated state as boot, Boss HUD auto-opened, seated action = review',
      satByE && isSeated(seatedByE) && seatedByE.hudOpen && seatedByE.hudAuto && seatedByE.emotion === 'review',
      JSON.stringify(seatedByE),
    );

    // S5: Esc closes the HUD and never stands the Boss up (a second Esc with nothing open changes nothing either)
    await sendKey('Escape', 'Escape');
    const hudClosedByEsc = await waitHud(false);
    await sendKey('Escape', 'Escape');
    await sleep(500);
    const afterEsc = await bossSeat();
    check(
      'PR-2B S5 Esc: closes the Boss HUD, Boss stays seated; S4 seated emotion follows the desk state again',
      hudClosedByEsc && isSeated(afterEsc) && !afterEsc.hudOpen && afterEsc.emotion === deskEmotion(afterEsc),
      JSON.stringify(afterEsc),
    );

    // S6: a HUD that sitting opened collapses when the Boss stands up
    await standUpWithW();
    await sendKey('e', 'KeyE');
    await waitSeated(true);
    const autoHudOpen = await waitHud(true);
    const stoodWithAutoHud = await standUpWithW();
    const autoHudCollapsed = await waitHud(false);
    check(
      'PR-2B S6 stand-up collapses a Boss HUD that sitting opened',
      autoHudOpen && stoodWithAutoHud && autoHudCollapsed,
      JSON.stringify({ autoHudOpen, stoodWithAutoHud, autoHudCollapsed }),
    );

    // S2c / S3: B inside the Boss suite opens the HUD and seats the Boss
    const beforeBInSuite = await bossSeat();
    await sendKey('b', 'KeyB');
    const satByB = await waitSeated(true);
    const seatedByB = await bossSeat();
    check(
      'PR-2B S2c/S3 B inside the Boss suite: opens the Boss HUD (not auto) & seats the Boss in the same seated state',
      beforeBInSuite.inBossSuite && !beforeBInSuite.seat.inChair && satByB && isSeated(seatedByB)
        && seatedByB.hudOpen && !seatedByB.hudAuto && seatedByB.emotion === 'review',
      JSON.stringify({ beforeBInSuite, seatedByB }),
    );

    // S6: a HUD the user opened with B stays open across a stand-up; B again closes it without moving the Boss
    const stoodWithManualHud = await standUpWithW();
    await sleep(400);
    const standingWithHud = await bossSeat();
    await sendKey('b', 'KeyB');
    const manualHudClosed = await waitHud(false);
    await sleep(300);
    const afterSecondB = await bossSeat();
    check(
      'PR-2B S3/S6 B-opened Boss HUD survives the stand-up; pressing B again closes it and the Boss does not move',
      stoodWithManualHud && standingWithHud.hudOpen && !standingWithHud.seat.inChair && manualHudClosed
        && !afterSecondB.seat.inChair && afterSecondB.pathLen === 0
        && Math.hypot(afterSecondB.x - standingWithHud.x, afterSecondB.y - standingWithHud.y) < 1,
      JSON.stringify({ standingWithHud, afterSecondB }),
    );

    // S6: closing the HUD while the Boss is still walking to the chair is final: sitting down does not reopen it
    const suiteFrontPt = await worldToClient(930, 536);
    await clickCanvasPoint(suiteFrontPt.x, suiteFrontPt.y);
    await waitFor(`(() => { const b = ${SNAP}.boss; return b.pathLen === 0 && b.interactPhase === 'NONE'; })()`, 8000);
    await moveMouse(20, 10);
    await sendKey('b', 'KeyB');
    const hudOpenOnApproach = await waitHud(true, 1500);
    const midApproach = await bossSeat();
    await sendKey('Escape', 'Escape');
    const satAfterDismiss = await waitSeated(true);
    await sleep(500);
    const afterDismiss = await bossSeat();
    check(
      'PR-2B S6 Boss HUD closed with Esc during the walk to the chair stays closed once the Boss sits down',
      hudOpenOnApproach && !midApproach.seat.inChair && midApproach.hudOpen && satAfterDismiss
        && isSeated(afterDismiss) && !afterDismiss.hudOpen,
      JSON.stringify({ midApproach, afterDismiss }),
    );
    await standUpWithW();

    // S2a: clicking the Boss desk
    const deskPt = await worldToClient(902, 430);
    await clickCanvasPoint(deskPt.x, deskPt.y);
    const satByClick = await waitSeated(true);
    await waitHud(true);
    await moveMouse(20, 10);
    const seatedByClick = await bossSeat();
    check(
      'PR-2B S2a desk click: same seated state as E / B / boot, Boss HUD auto-opened',
      satByClick && isSeated(seatedByClick) && seatedByClick.hudOpen && seatedByClick.hudAuto
        && JSON.stringify(seatedByClick.seat) === JSON.stringify(seatedByE.seat)
        && JSON.stringify(seatedByClick.seat) === JSON.stringify(seatedByB.seat)
        && JSON.stringify(seatedByClick.seat) === JSON.stringify(bootSeat.seat),
      JSON.stringify(seatedByClick),
    );
    await sendKey('Escape', 'Escape');
    await waitHud(false);

    // =========================================================================
    // W2-c. E opens the room the Boss is standing in, never a stale earlier selection (P0-5); the status card's E
    //       label names that same action; closing the drawer clears the selection; B is a pure toggle (P1-5)
    // =========================================================================
    const bossFocus = () => evaluate(`(() => { const b = ${SNAP}.boss; return b.nearRoomId || b.roomId || ''; })()`);
    await sendKey('f', 'KeyF');
    await sleep(420);
    const suiteFloorPt = await worldToClient(930, 536);
    await clickCanvasPoint(suiteFloorPt.x, suiteFloorPt.y);
    const selectedSuite = await waitFor("document.querySelector('#officeView .of-root').dataset.selectedRoom === 'boss'", 3000);
    // The Boss starts this step seated: the floor click first stands him up (0.25s), then walks him round the desk
    const walkedFromSeat = await waitFor(`(() => { const b = ${SNAP}.boss; return b.pathLen === 0 && b.interactPhase === 'NONE'; })()`, 8000);
    const afterFloorClick = await bossSeat();
    check(
      'PR-2B S5 floor click stands the Boss up and walks him to the clicked spot; Boss HUD stays closed',
      walkedFromSeat && !afterFloorClick.seat.inChair && !afterFloorClick.hudOpen
        && Math.hypot(afterFloorClick.x - 930, afterFloorClick.y - 536) < 24,
      JSON.stringify(afterFloorClick),
    );
    await moveMouse(20, 10); // leave the stage: hover has top priority and would mask the stale-selection bug
    await sleep(120);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 's', code: 'KeyS', text: 's' });
    const walkedIntoOtherRoom = await waitFor(`(() => {
      const b = ${SNAP}.boss;
      const focus = b.nearRoomId || b.roomId || '';
      return !b.inBossSuite && focus !== '' && focus !== 'boss';
    })()`, 6000);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 's', code: 'KeyS' });
    await sleep(400);
    const focusRoom = await bossFocus();
    const cardBeforeE = await evaluate(`(() => {
      const card = document.querySelector('#officeView .of-status-card');
      const btn = card.querySelector('[data-action="card-open-drawer"]');
      return { hidden: card.hidden, roomId: card.dataset.roomId || '', label: btn ? btn.textContent : '' };
    })()`);
    await sendKey('e', 'KeyE');
    await waitFor("document.querySelector('#officeView .of-drawer')?.hidden === false", 3000);
    const drawerRoom = await evaluate("document.querySelector('#officeView .of-drawer').dataset.roomId || ''");
    check(
      'W2 P0-5 E key: after clicking the Boss suite then walking into another room, E opens the CURRENT room & the card label matches',
      selectedSuite && walkedIntoOtherRoom && focusRoom !== '' && focusRoom !== 'boss' && drawerRoom === focusRoom
        && !cardBeforeE.hidden && cardBeforeE.roomId === focusRoom && cardBeforeE.label === '詳情 (E)',
      JSON.stringify({ selectedSuite, walkedIntoOtherRoom, focusRoom, drawerRoom, cardBeforeE }),
    );
    await sendKey('Escape', 'Escape');
    await waitFor("document.querySelector('#officeView .of-drawer')?.hidden === true", 3000);
    const selectionCleared = await waitFor("document.querySelector('#officeView .of-root').dataset.selectedRoom === ''", 3000);
    check('W2 P0-5 closing the Room Inspector Drawer clears the selected room', selectionCleared);

    const hudHidden = () => evaluate("document.querySelector('#officeView [data-panel=\"boss-hud\"]').hidden");
    const bossBeforeB = await evaluate(`(() => { const b = ${SNAP}.boss; return { x: b.x, y: b.y }; })()`);
    await sendKey('b', 'KeyB');
    await sleep(500);
    const bossAfterB = await evaluate(`(() => { const b = ${SNAP}.boss; return { x: b.x, y: b.y, pathLen: b.pathLen, inBossSuite: b.inBossSuite }; })()`);
    const hudOpenedByB = (await hudHidden()) === false;
    await sendKey('b', 'KeyB');
    await sleep(250);
    const hudClosedByB = (await hudHidden()) === true;
    check(
      'W2 P1-5 B key: pure Boss HUD toggle outside the Boss suite — opens without walking the Boss back, closes on the 2nd press',
      hudOpenedByB && hudClosedByB && bossAfterB.pathLen === 0 && bossAfterB.inBossSuite === false
        && Math.hypot(bossAfterB.x - bossBeforeB.x, bossAfterB.y - bossBeforeB.y) < 1,
      JSON.stringify({ hudOpenedByB, hudClosedByB, bossBeforeB, bossAfterB }),
    );

    // Seed 2 PARALLEL running tasks on project 'nova' + 2 more running projects so
    // Back-to-Back 4-Desk Workbench Islands show 2 parallel workers sitting side-by-side + empty chairs!
    await evaluate(`(async () => {
      const csrf = document.querySelector('meta[name=csrf]')?.content || '';
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      const tasksToSeed = [
        { project: 'nova', title: '並發核心 Worker #1：API 同步', priority: 1 },
        { project: 'nova', title: '並發核心 Worker #2：視覺微調', priority: 1 },
        { project: 'pulse', title: '建置模組化卡片引擎', priority: 1 },
        { project: 'orbit', title: '驗收決策記憶庫查詢', priority: 2 },
      ];
      for (const item of tasksToSeed) {
        const res = await fetch('/api/studio/dispatch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
          body: JSON.stringify({
            request_id: crypto.randomUUID(),
            project: item.project,
            title: item.title,
            priority: item.priority,
            stage: 'dev',
            wake: false,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data?.id) {
          await pause(100);
          await fetch('/api/studio/task-state', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
            body: JSON.stringify({
              request_id: crypto.randomUUID(),
              task_id: data.id,
              state: 'running',
              stage: 'dev',
            }),
          });
        }
        await pause(100);
      }
    })()`);

    // Wait for 'nova' to occupy 2 adjacent real desk seats side-by-side!
    const parallelSeatsOk = await waitFor(`(() => {
      const snap = document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot?.();
      const novaPods = (snap?.projectPods || []).filter((p) => p.projectId === 'nova');
      return novaPods.length >= 2 && (snap.projectPods || []).length % 4 === 0;
    })()`, 8000);

    // Assign Special Characters (Boss=Cloud, nova/pulse/orbit=Tifa/MJ/Heisenberg/Saul) for crisp visual proof
    await evaluate(`(async () => {
      const csrf = document.querySelector('meta[name=csrf]')?.content || '';
      const snap = document.querySelector('#officeView .of-root').getOfficeViewSnapshot();
      const devAgents = (snap.agents || []).filter((a) => String(a.homeRoomId || '').startsWith('project:dev:'));
      const chars = ['tifa', 'mj', 'heisenberg', 'saul'];
      const patch = {};
      for (let i = 0; i < Math.min(devAgents.length, chars.length); i += 1) {
        patch[devAgents[i].id] = chars[i];
      }
      await fetch('/api/office/prefs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({
          boss_avatar: { character_id: 'cloud' },
          agent_characters: patch,
        }),
      });
    })()`);
    await waitFor("document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot?.().boss?.characterId === 'cloud'", 5000);
    await sleep(400);

    const islandStats = await evaluate(`(() => {
      const snap = document.querySelector('#officeView .of-root').getOfficeViewSnapshot();
      const pods = snap.projectPods || [];
      const novaPods = pods.filter((p) => p.projectId === 'nova');
      const idleCouriers = (snap.couriers || []).filter((c) => c.phase === 'idle');
      return {
        podCount: pods.length,
        occupiedCount: pods.filter((p) => !p.empty).length,
        emptyCount: pods.filter((p) => p.empty).length,
        novaSeatCount: novaPods.length,
        minPodX: Math.min(...pods.map((p) => p.podRect?.x ?? 999)),
        windowLeftCount: pods.filter((p) => p.podStyle === 'pod_window_left').length,
        idleCouriersEmptyHanded: idleCouriers.every((c) => c.carrying === false),
        doorKeys: Object.keys(snap.doorOpen || {}).sort(),
      };
    })()`);

    check(
      'back-to-back 4-desk islands + parallel seats + empty chairs + roaming empty-handed couriers + 5 glass doors',
      parallelSeatsOk
        && islandStats.podCount % 4 === 0
        && islandStats.novaSeatCount >= 2
        && islandStats.windowLeftCount === 0
        && islandStats.minPodX >= 290
        && islandStats.idleCouriersEmptyHanded
        && islandStats.doorKeys.join(',') === 'balcony,boss,review,sre,war',
      JSON.stringify(islandStats),
    );

    // =========================================================================
    // 2. Live Office Type Switching: software-hq -> creative-studio -> indie-lab
    //    -> Screenshot #1 (Creative Studio!)
    // =========================================================================
    const pickedCreative = await pickOfficeType('creative-studio');
    const switchedCreative = await waitFor(`(() => {
      const snap = document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot?.();
      return snap && snap.officeType === 'creative-studio'
        && Array.isArray(snap.counterLabels) && snap.counterLabels[0] === '製作';
    })()`, 4000);

    await sendKey('f', 'KeyF');
    await sleep(550);
    await moveMouse(20, 10);
    await clearToastAndCard();
    await sleep(220);

    check(
      'live office type switch (Scene > View) -> creative-studio: updates pack, amber accent & counter labels [製作/排程/待修]',
      pickedCreative && switchedCreative && packsResponses.includes(200),
    );

    const shot1 = await captureShot('01-wb-office-type-creative-studio.png');
    check('screenshot 1: saved 01-wb-office-type-creative-studio.png', existsSync(shot1), shot1);

    // Also verify switching to custom sandbox pack 'indie-lab' works live!
    const pickedCustom = await pickOfficeType('indie-lab');
    const switchedCustom = await waitFor(`(() => {
      const snap = document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot?.();
      return snap && snap.officeType === 'indie-lab'
        && Array.isArray(snap.counterLabels) && snap.counterLabels[0] === '實驗';
    })()`, 4000);
    check('live office type switch -> custom sandbox pack indie-lab works seamlessly', pickedCustom && switchedCustom);

    // Switch back to software-hq for SRE Modular Cards, Boss Decision Memory & Walk-Up Dialogue!
    await pickOfficeType('software-hq');
    await waitFor("document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot?.().officeType === 'software-hq'", 4000);
    await sleep(250);

    // =========================================================================
    // 3. Modular Role Cards in Room Inspector Drawer (SRE Bay) -> Screenshot #2!
    // =========================================================================
    await sendKey('f', 'KeyF');
    await sleep(420);
    const srePt = await worldToClient(1750, 1280);
    await clickCanvasPoint(srePt.x, srePt.y);
    await waitFor(`(() => {
      const b = document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot?.().boss;
      return !!b && (b.roomId === 'dept:done' || b.nearRoomId === 'dept:done');
    })()`, 15000);
    await sendKey('e', 'KeyE');
    const sreDrawerOk = await waitFor(`(() => {
      const d = document.querySelector('#officeView .of-drawer');
      if (!d || d.hidden) return false;
      const cards = d.querySelectorAll('.of-mcard');
      const types = [...cards].map((c) => c.dataset.cardType);
      return cards.length >= 3 && types.includes('kpi_strip') && types.includes('status_matrix');
    })()`, 5000);
    const sreCardTypes = await evaluate(`(() => {
      const d = document.querySelector('#officeView .of-drawer');
      return [...(d?.querySelectorAll('.of-mcard') || [])].map((c) => c.dataset.cardType);
    })()`);
    check(
      'modular role cards in Room Inspector Drawer (SRE Bay): renders declarative widgets with zero <select>',
      sreDrawerOk && (await evaluate("document.querySelectorAll('#officeView select').length === 0")),
      sreCardTypes.join(', '),
    );
    await moveMouse(20, 10);
    await clearToastAndCard();
    await sleep(220);

    const shot2 = await captureShot('02-wb-modular-role-cards-sre.png');
    check('screenshot 2: saved 02-wb-modular-role-cards-sre.png', existsSync(shot2), shot2);

    // Close Room Drawer cleanly
    await sendKey('Escape', 'Escape');
    await waitFor("document.querySelector('#officeView .of-drawer')?.hidden === true", 3000);

    // =========================================================================
    // 4. Boss Executive Console -> 「決策記憶庫」Tab -> Search & D01-D05 -> Screenshot #3!
    // =========================================================================
    await clickSel('#officeView [data-control="boss-hud"]');
    await waitFor("document.querySelector('#officeView [data-panel=\"boss-hud\"]')?.hidden === false", 4000);
    await clickSel('#officeView [data-panel="boss-hud"] [data-boss-tab="decisions"]');
    const decLoaded = await waitFor(`(() => {
      const list = document.querySelector('#officeView [data-role="decisions-list"]');
      const txt = list ? list.textContent : '';
      return txt.includes('D01') && txt.includes('D05');
    })()`, 5000);

    // Test instant search filtering -> '沙盒' should match D04!
    await evaluate(`(() => {
      const inp = document.querySelector('#officeView [data-role="decision-search"]');
      if (!inp) return;
      inp.value = '沙盒';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const decFiltered = await waitFor(`(() => {
      const cards = document.querySelectorAll('#officeView [data-role="decisions-list"] .of-dec-card');
      const txt = document.querySelector('#officeView [data-role="decisions-list"]')?.textContent || '';
      return cards.length === 1 && txt.includes('D04');
    })()`, 4000);

    // Clear search back to full D01-D05 list for Screenshot #3
    await evaluate(`(() => {
      const inp = document.querySelector('#officeView [data-role="decision-search"]');
      if (!inp) return;
      inp.value = '';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor(`(() => document.querySelectorAll('#officeView [data-role="decisions-list"] .of-dec-card').length === 5)()`, 4000);
    await moveMouse(20, 10);
    await clearToastAndCard();
    await sleep(220);

    check(
      'boss executive console 決策記憶庫 tab: loads D01-D05 & filters cleanly via /api/office/decisions',
      decLoaded && decFiltered && decisionsResponses.includes(200),
    );

    const shot3 = await captureShot('03-wb-boss-decision-memory.png');
    check('screenshot 3: saved 03-wb-boss-decision-memory.png', existsSync(shot3), shot3);

    // Close Boss HUD cleanly
    await sendKey('Escape', 'Escape');
    await waitFor("document.querySelector('#officeView [data-panel=\"boss-hud\"]')?.hidden === true", 3000);

    // =========================================================================
    // 5. Walk-Up-to-Bot RPG Dialogue -> Submit -> Bot Reply "收到，馬上處理！"
    //    -> Screenshot #4 (Dialogue Open) & Screenshot #5 (Reply Bubble + Courier!)
    // =========================================================================
    // Find an active Open-Plan dev Bot and walk Boss right next to them!
    const targetBotInfo = await evaluate(`(() => {
      const snap = document.querySelector('#officeView .of-root').getOfficeViewSnapshot();
      const ag = (snap.agents || []).find((a) => a.homeRoomId === 'project:dev:nova')
        || (snap.agents || []).find((a) => String(a.homeRoomId || '').startsWith('project:dev:'));
      if (!ag) return null;
      const room = (snap.rooms || []).find((r) => r.id === ag.homeRoomId);
      const proj = ag.homeRoomId.split(':')[2] || 'nova';
      const beforeCount = (snap.roomMetrics?.[ag.homeRoomId]?.queuedCount || 0)
        + (snap.roomMetrics?.[ag.homeRoomId]?.activeCount || 0);
      return {
        id: ag.id,
        roomId: ag.homeRoomId,
        project: proj,
        x: ag.x,
        y: ag.y,
        walkX: 1074,
        walkY: 816,
        beforeCount,
      };
    })()`);

    // Click walkable aisle right east of nova's desk (1074, 816) so Boss (Cloud) walks straight up beside Saul & activates nearbyBot!
    await sendKey('f', 'KeyF');
    await sleep(360);
    const walkTargetClient = await worldToClient(targetBotInfo.walkX, targetBotInfo.walkY);
    await clickCanvasPoint(walkTargetClient.x, walkTargetClient.y);
    const bossReachedBot = await waitFor(`(() => {
      const snap = document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot?.();
      const b = snap?.boss;
      return !!b && b.pathLen === 0 && !!snap?.nearbyBot
        && Math.hypot(b.x - ${targetBotInfo.walkX}, b.y - ${targetBotInfo.walkY}) < 60;
    })()`, 24000);

    // Zoom camera nicely on Boss + Open-Plan Bot + Back-to-Back 4-Desk Island!
    await focusCameraWorldAt(targetBotInfo.x + 80, targetBotInfo.y + 40, 1.25);
    await sleep(250);

    // U2-2: hovering the Bot's room shows the status card; it must get out of the way once the dialogue opens
    const statusCardVisible = "document.querySelector('#officeView .of-status-card').hidden === false";
    const hoverBotRoom = async () => {
      const pt = await worldToClient(targetBotInfo.x, targetBotInfo.y);
      await moveMouse(pt.x, pt.y);
    };
    await hoverBotRoom();
    const cardVisibleBeforeTalk = await waitFor(statusCardVisible, 3000);

    // Press 'T' to open the Walk-Up-to-Bot RPG Dialogue Popover!
    await sendKey('t', 'KeyT');
    const dialogueOpened = await waitFor(`(() => {
      const pop = document.querySelector('#officeView [data-panel="bot-dialogue"]');
      return !!pop && !pop.hidden && !!pop.querySelector('[data-role="bot-talk-input"]');
    })()`, 4000);
    await sleep(350); // > the 110 ms HUD sync tick, so a card that wrongly stays up would have re-rendered by now
    const cardHiddenWhileTalking = await evaluate(`(() => {
      const card = document.querySelector('#officeView .of-status-card');
      return card.hidden === true && ${SNAP}.statusPopover.visible === false;
    })()`);
    check(
      'W2 U2-2 status card: visible while hovering the Bot room, hidden while the bot dialogue is open',
      cardVisibleBeforeTalk && dialogueOpened && cardHiddenWhileTalking,
      JSON.stringify({ cardVisibleBeforeTalk, dialogueOpened, cardHiddenWhileTalking }),
    );
    await evaluate(`(() => {
      const inp = document.querySelector('#officeView [data-role="bot-talk-input"]');
      if (inp) {
        inp.value = '優化智慧工廠派單與桌邊計數器';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      }
    })()`);
    await moveMouse(20, 10);
    await clearToastAndCard();
    await sleep(220);

    check(
      'walk-up-to-bot RPG dialogue: Boss approaches Bot, nearbyBot activates & [T] opens anchored dialogue popover',
      bossReachedBot && dialogueOpened,
      JSON.stringify({ bossReachedBot, dialogueOpened, bot: targetBotInfo?.id }),
    );

    const shot4 = await captureShot('04-wb-walkup-bot-dialogue.png');
    check('screenshot 4: saved 04-wb-walkup-bot-dialogue.png', existsSync(shot4), shot4);

    // Courier run counter: samples the read-only snapshot and notes every time a courier sets off (a run starts at
    // pickup, or straight at deliver when the courier already stands at the pickup point)
    const COURIERS_NOW = "(document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot?.()?.couriers || [])";
    const COURIERS_IDLE = `(() => { const cs = ${COURIERS_NOW}; return cs.length > 0 && cs.every((c) => c.phase === 'idle'); })()`;
    const watchCouriers = () => evaluate(`(() => {
      const w = window.__courierWatch || (window.__courierWatch = { runs: [], last: {}, timer: 0 });
      clearInterval(w.timer);
      w.runs = [];
      w.last = Object.fromEntries(${COURIERS_NOW}.map((c) => [c.id, c.phase]));
      w.timer = setInterval(() => {
        for (const c of ${COURIERS_NOW}) {
          const was = w.last[c.id] || 'idle';
          if (c.phase !== was && (c.phase === 'pickup' || (c.phase === 'deliver' && was !== 'pickup'))) {
            w.runs.push({ courier: c.id, room: c.targetRoomId, task: c.taskId, at: Date.now() });
          }
          w.last[c.id] = c.phase;
        }
      }, 30);
      return true;
    })()`);
    const courierRuns = () => evaluate('(window.__courierWatch?.runs || []).slice()');
    const waitUntil = async (probe, timeoutMs = 10000) => {
      const until = Date.now() + timeoutMs;
      while (Date.now() < until) {
        if (probe()) return true;
        await sleep(60);
      }
      return Boolean(probe());
    };
    await watchCouriers();

    // Submit the RPG Dialogue -> verify HTTP 201, dialogue auto-closes, Bot displays "收到，馬上處理！", courier launches!
    await clickSel('#officeView [data-panel="bot-dialogue"] button[type="submit"]');
    const replyVerified = await waitFor(`(() => {
      const pop = document.querySelector('#officeView [data-panel="bot-dialogue"]');
      const snap = document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot?.();
      const hasReplyBubble = (snap?.agents || []).some((a) => {
        const b = a.speechBubble;
        const txt = typeof b === 'string' ? b : (b?.text || '');
        return txt.includes('收到，馬上處理');
      });
      const hasActiveCourier = (snap?.couriers || []).some((c) => c.phase !== 'idle');
      const m = snap?.roomMetrics?.[${JSON.stringify(targetBotInfo.roomId)}] || {};
      const cnt = (m.queuedCount || 0) + (m.activeCount || 0);
      return !!pop && pop.hidden && hasReplyBubble && hasActiveCourier && cnt >= ${targetBotInfo.beforeCount} + 1;
    })()`, 6000);
    await sleep(320);

    const afterTalkCount = await evaluate(`(() => {
      const snap = document.querySelector('#officeView .of-root').getOfficeViewSnapshot();
      const m = snap.roomMetrics?.[${JSON.stringify(targetBotInfo.roomId)}] || {};
      return (m.queuedCount || 0) + (m.activeCount || 0);
    })()`);

    check(
      'bot-talk submit: HTTP 201, dialogue auto-closes, Bot shows 收到，馬上處理！, courier dashes & counter increments',
      replyVerified && botTalkResponses.includes(201) && afterTalkCount >= targetBotInfo.beforeCount + 1,
      JSON.stringify({ botTalkResponses, before: targetBotInfo.beforeCount, after: afterTalkCount }),
    );

    const shot5 = await captureShot('05-wb-bot-reply-bubble.png');
    check('screenshot 5: saved 05-wb-bot-reply-bubble.png', existsSync(shot5), shot5);

    // U2-2 (cont.): once the dialogue is closed the status card comes back.
    // U2-4: one dispatch = exactly one row in the room drawer's project handoff log (after bot-talk + refresh poll).
    await hoverBotRoom();
    const cardBackAfterTalk = await waitFor(statusCardVisible, 3000);
    check('W2 U2-2 status card returns after the bot dialogue closes', cardBackAfterTalk);
    const talkTitle = '優化智慧工廠派單與桌邊計數器';
    await sendKey('e', 'KeyE'); // hover has top priority: opens the hovered Bot room
    await waitFor("document.querySelector('#officeView .of-drawer')?.hidden === false", 3000);
    const handoffRowCount = `[...document.querySelectorAll('#officeView .of-drawer [data-card-type="live_stream"] .of-mstream-row')]
      .filter((r) => r.textContent.includes(${JSON.stringify(talkTitle)})).length`;
    const handoffLogged = await waitFor(`${handoffRowCount} >= 1`, 8000);
    await sleep(2500); // let any overlapping refresh / poll deliver its copy of the same handoff
    const handoffRows = await evaluate(handoffRowCount);
    const handoffDrawerRoom = await evaluate("document.querySelector('#officeView .of-drawer').dataset.roomId || ''");
    check(
      'W2 U2-4 handoff log: dispatching once shows exactly 1 row in the project handoff log (no duplicate)',
      handoffLogged && handoffRows === 1 && handoffDrawerRoom === targetBotInfo.roomId,
      JSON.stringify({ handoffLogged, handoffRows, handoffDrawerRoom }),
    );
    // One dispatch = one courier run. The instant local run and the same hand-over coming back through the event feed
    // (and through the task list) are one event: after the feed has been asked again and every courier is home,
    // exactly one courier has set off for that room.
    const talkAnsweredAt = botTalkAnsweredAt[botTalkAnsweredAt.length - 1] || 0;
    const feedAskedAfterTalk = await waitUntil(() => talkAnsweredAt > 0 && handoffFeedAsks.some((a) => a.at > talkAnsweredAt), 12000);
    const talkRowOnServer = await evaluate(`fetch('/api/office/handoffs?limit=100').then((r) => r.json())
      .then((d) => d.handoffs.filter((h) => String(h.title || '').includes(${JSON.stringify(talkTitle)})).length)`);
    await sleep(1200); // the answer to that ask is applied, and a second courier would have set off by now
    const talkCouriersHome = await waitFor(COURIERS_IDLE, 40000);
    const talkRuns = (await courierRuns()).filter((r) => r.room === targetBotInfo.roomId);
    check(
      'dispatch once: one bot-talk dispatch sends exactly 1 courier to that room, although the event feed reports the same hand-over again',
      feedAskedAfterTalk && talkRowOnServer === 1 && talkCouriersHome && talkRuns.length === 1,
      JSON.stringify({ feedAskedAfterTalk, talkRowOnServer, talkCouriersHome, runs: talkRuns.map((r) => [r.courier, r.task]) }),
    );
    await sendKey('Escape', 'Escape');
    await waitFor("document.querySelector('#officeView .of-drawer')?.hidden === true", 3000);

    // =========================================================================
    // 6. Daylight Software HQ Full Check + Lounge Scale / TV Z-Sort / Sofa Verification
    //    -> Screenshot #6 (Daylight Full Overview) + Bonus Lounge Closeup!
    // =========================================================================
    const LIGHT = (mode) => `#officeView [data-panel="scene-pop"] [data-control="lighting"] [data-lighting="${mode}"]`;
    const lightingState = () => evaluate(`(() => {
      const root = document.querySelector('#officeView .of-root');
      return {
        mode: root.getOfficeViewSnapshot().lightingMode, ofTheme: root.dataset.ofTheme,
        stored: localStorage.getItem('tt.office.lighting.v1'),
        pressed: [...root.querySelectorAll('[data-control="lighting"] [data-lighting]')]
          .filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.lighting).join(','),
        labels: [...root.querySelectorAll('[data-control="lighting"] [data-lighting]')].map((b) => b.textContent).join('|'),
      };
    })()`);
    const nightClicked = await sceneClick(LIGHT('night'));
    await waitFor("document.querySelector('#officeView .of-root')?.dataset.ofTheme === 'night'", 4000);
    const nightState = await lightingState();
    const dayClicked = await sceneClick(LIGHT('day'));
    await waitFor("document.querySelector('#officeView .of-root')?.dataset.ofTheme === 'day'", 4000);
    const dayState = await lightingState();
    const sceneStayedOpen = await evaluate(SCENE_OPEN);
    await closeScene();
    check(
      'PR-3A lighting: 夜間 / 日間 / 跟隨全站主題 are three side-by-side choices; each click applies at once and is stored in localStorage',
      nightClicked && dayClicked && sceneStayedOpen && nightState.labels === '夜間|日間|跟隨全站主題'
        && nightState.mode === 'night' && nightState.ofTheme === 'night' && nightState.stored === 'night' && nightState.pressed === 'night'
        && dayState.mode === 'day' && dayState.ofTheme === 'day' && dayState.stored === 'day' && dayState.pressed === 'day',
      JSON.stringify({ nightState, dayState, sceneStayedOpen }),
    );
    await sendKey('f', 'KeyF');
    await sleep(550);
    await moveMouse(20, 10);
    await clearToastAndCard();
    await sleep(220);

    const shot6 = await captureShot('06-wb-daylight-software-hq.png');
    check('screenshot 6: saved 06-wb-daylight-software-hq.png', existsSync(shot6), shot6);

    // Walk Boss to the legal floor just left-front of the TV wall (1596, 918 > sortY=834; the TV front buffer ends at
    // y=902 and the coffee table + sofa block is solid) & take closeup of Lounge (Espresso Bar + TV + Chair-Free Sofa + Nap Bed)!
    const frontTvClient = await worldToClient(1596, 918);
    await clickCanvasPoint(frontTvClient.x, frontTvClient.y);
    await waitFor(`(() => {
      const b = document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot?.().boss;
      return !!b && b.pathLen === 0 && Math.hypot(b.x - 1596, b.y - 918) < 40;
    })()`, 18000);
    await focusCameraWorldAt(1710, 880, 1.32);
    await moveMouse(20, 10);
    await clearToastAndCard();
    await sleep(320);
    await captureShot('07-wb-closeup-lounge-scale.png');

    // Verify zero sofa office chairs (any agent with pose === 'tv' has inChair === false)
    const sofaChairCheck = await evaluate(`(() => {
      const snap = document.querySelector('#officeView .of-root').getOfficeViewSnapshot();
      const tvAgents = (snap.agents || []).filter((a) => a.pose === 'tv' || a.activity === 'tv');
      return tvAgents.every((a) => !a.inChair);
    })()`);
    check('charcoal sofa chair-free invariant: zero office chair rendered on sofa', sofaChairCheck);

    // =========================================================================
    // PR-2B S4. Sign-off dispatch from the seat: stamp burst (~0.8s, never the old 4.5s), then back to the desk-state
    //           emotion. Runs last because it adds a task. Walking in from the lounge also proves the suite doorway
    //           alone opens nothing: the HUD appears only once the Boss is seated.
    // =========================================================================
    await focusCameraWorldAt(902, 420, 1.0);
    const deskPt2 = await worldToClient(902, 430);
    await clickCanvasPoint(deskPt2.x, deskPt2.y);
    await moveMouse(20, 10);
    let hudOpenBeforeSeated = false;
    let satForDispatch = false;
    for (let i = 0; i < 300 && !satForDispatch; i += 1) {
      const st = await evaluate(`(() => { const s = ${SNAP}; return { inChair: s.boss.inChair, hud: s.bossHud.open }; })()`);
      if (st.inChair) satForDispatch = true;
      else if (st.hud) hudOpenBeforeSeated = true;
      else await sleep(100);
    }
    await waitHud(true);
    await clickSel('#officeView [data-panel="boss-hud"] [data-boss-tab="overview"]');
    await waitFor("!!document.querySelector('#officeView [data-panel=\"boss-hud\"] input[name=\"title\"]')", 3000);
    const beforeDispatch = await bossSeat();
    await evaluate(`(() => {
      const root = document.querySelector('#officeView .of-root');
      window.__pr2bEmotions = [];
      window.__pr2bTimer = setInterval(() => {
        const b = root.getOfficeViewSnapshot().boss;
        window.__pr2bEmotions.push([performance.now(), b.seatEmotion, b.inChair]);
      }, 40);
      const inp = document.querySelector('#officeView [data-panel="boss-hud"] input[name="title"]');
      inp.value = '入座簽核派發驗證';
      inp.form.requestSubmit();
    })()`);
    await waitFor("window.__pr2bEmotions.some((e) => e[1] === 'stamp')", 5000);
    await sleep(3200);
    const burst = await evaluate(`(() => {
      clearInterval(window.__pr2bTimer);
      const rows = window.__pr2bEmotions;
      const runs = [];
      let start = null;
      for (let i = 0; i < rows.length; i += 1) {
        const happy = rows[i][1] === 'stamp';
        if (happy && start === null) start = rows[i][0];
        if (!happy && start !== null) { runs.push(Math.round(rows[i][0] - start)); start = null; }
      }
      return { runs, openEnded: start !== null, alwaysSeated: rows.every((r) => r[2]), last: rows[rows.length - 1][1] };
    })()`);
    const afterDispatch = await bossSeat();
    check(
      'PR-2B S4 sign-off dispatch from the seat: stamp burst of ~0.8s per success, then back to the desk-state action, still seated',
      satForDispatch && !hudOpenBeforeSeated && beforeDispatch.hudAuto && beforeDispatch.emotion === 'review'
        && burst.runs.length >= 1 && burst.runs.every((ms) => ms >= 500 && ms <= 1700) && !burst.openEnded
        && burst.alwaysSeated && isSeated(afterDispatch) && afterDispatch.emotion === deskEmotion(afterDispatch)
        && burst.last === afterDispatch.emotion,
      JSON.stringify({ satForDispatch, hudOpenBeforeSeated, burst, afterDispatch }),
    );

    // =========================================================================
    // PR-3A. Scene menu reachability & mutual exclusion, seat-triggered Boss HUD vs open popovers, "?" shortcut
    //        toggle, lighting persistence across a reload, 1280x800 and the guild view. Runs last: it reloads the page.
    // =========================================================================
    for (let i = 0; i < 3; i += 1) { // fold away whatever the dispatch left open; Esc never stands the Boss up
      await sendKey('Escape', 'Escape');
      await sleep(120);
    }
    const PANEL_OPEN = (panel) => `document.querySelector('#officeView [data-panel="${panel}"]')?.hidden === false`;
    const SCENE_SEL = (sel) => `#officeView [data-panel="scene-pop"] ${sel}`;

    // -- Scene menu opens from the toolbar and holds the four groups with every relocated control laid out inside it
    const sceneOpened = await openScene();
    const sceneInfo = await evaluate(`(() => {
      const pop = document.querySelector('#officeView [data-panel="scene-pop"]');
      const pr = pop.getBoundingClientRect();
      const sr = document.querySelector('#officeView .of-stage-wrap').getBoundingClientRect();
      const groups = [...pop.querySelectorAll('[data-scene-group]')].map((g) => ({
        key: g.dataset.sceneGroup,
        title: g.querySelector('.of-scene-title').textContent,
        controls: [...g.querySelectorAll('[data-control], [data-action]')].map((el) => {
          const r = el.getBoundingClientRect();
          return {
            key: el.dataset.control || el.dataset.action,
            inside: r.width > 0 && r.height > 0 && r.left >= pr.left && r.right <= pr.right && r.top >= pr.top && r.bottom <= pr.bottom,
          };
        }),
      }));
      return {
        groups,
        insideStage: pr.left >= sr.left && pr.right <= sr.right && pr.top >= sr.top && pr.bottom <= sr.bottom,
        expanded: document.querySelector('#officeView [data-control="scene"]').getAttribute('aria-expanded'),
        nativeSelects: document.querySelectorAll('#officeView select').length,
      };
    })()`);
    const sceneShape = sceneInfo.groups.map((g) => `${g.title}:${g.controls.map((c) => c.key).join('+')}`).join(' / ');
    check(
      'PR-3A Scene menu: 檢視 / 外觀 / 展示 / 進階 hold office type, lighting, active-only, avatar, sign, TV wall, demo & path preview, all laid out inside the popover (PR-3C: no full-map entry; PR-3D: 全站 adds the site theme toggle and new draft)',
      sceneOpened && sceneInfo.expanded === 'true' && sceneInfo.insideStage && sceneInfo.nativeSelects === 0
        && sceneShape === '檢視:office-type+lighting+active-only / 外觀:avatar+company-sign+lounge-tv / 展示:demo / 進階:path-preview / 全站:site-theme+new-draft'
        && sceneInfo.groups.every((g) => g.controls.every((c) => c.inside)),
      JSON.stringify({ sceneOpened, sceneShape, sceneInfo }),
    );
    const shotScene = await captureShot('03-scene-popover-open.png');
    check('PR-3A screenshot: saved 03-scene-popover-open.png', existsSync(shotScene), shotScene);

    // -- Toggles that keep the menu open: active-only & path preview flip their pressed state and flip back
    const pressedOf = (sel) => evaluate(`document.querySelector(${JSON.stringify(sel)})?.getAttribute('aria-pressed')`);
    const toggleTrail = {};
    for (const key of ['active-only', 'path-preview']) {
      const sel = SCENE_SEL(`[data-control="${key}"]`);
      const before = await pressedOf(sel);
      const clickedOn = await sceneClick(sel);
      await sleep(150);
      const on = await pressedOf(sel);
      const clickedOff = await sceneClick(sel);
      await sleep(150);
      toggleTrail[key] = { before, on, after: await pressedOf(sel), clicked: clickedOn && clickedOff, sceneOpen: await evaluate(SCENE_OPEN) };
    }
    check(
      'PR-3A Scene toggles: 僅顯示活躍 & 走道預覽 switch on and back off from the menu, which stays open',
      Object.values(toggleTrail).every((t) => t.clicked && t.before === 'false' && t.on === 'true' && t.after === 'false' && t.sceneOpen),
      JSON.stringify(toggleTrail),
    );

    // -- Launchers: each opens its own panel and folds the Scene menu away (mutually exclusive); Esc closes the panel
    const launchTrail = {};
    for (const [key, panel] of [['avatar', 'avatar-pop'], ['company-sign', 'sign-pop'], ['lounge-tv', 'lounge-tv-pop']]) {
      const clicked = await sceneClick(SCENE_SEL(`[data-control="${key}"]`));
      const opened = await waitFor(PANEL_OPEN(panel), 3000);
      const sceneClosed = !(await evaluate(SCENE_OPEN));
      await sendKey('Escape', 'Escape');
      const closed = await waitFor(`!(${PANEL_OPEN(panel)})`, 3000);
      launchTrail[key] = { clicked, opened, sceneClosed, closed };
    }
    check(
      'PR-3A Scene launchers: 老闆造型 / 公司招牌 / 電視牆 open their panels and close the menu',
      Object.values(launchTrail).every((t) => t.clicked && t.opened && t.sceneClosed && t.closed),
      JSON.stringify(launchTrail),
    );

    // -- Mutual exclusion with the audio popover, Esc and an outside click
    await clickSel('#officeView [data-control="audio"]');
    const audioOpened = await waitFor(PANEL_OPEN('audio-pop'), 3000);
    const sceneOverAudio = await openScene();
    const audioFolded = !(await evaluate(PANEL_OPEN('audio-pop')));
    await clickSel('#officeView [data-control="audio"]');
    const audioReopened = await waitFor(PANEL_OPEN('audio-pop'), 3000);
    const sceneFolded = !(await evaluate(SCENE_OPEN));
    await sendKey('Escape', 'Escape');
    await waitFor(`!(${PANEL_OPEN('audio-pop')})`, 3000);
    await openScene();
    await sendKey('Escape', 'Escape');
    const sceneClosedByEsc = await waitFor(`!(${SCENE_OPEN})`, 3000);
    await openScene();
    const hudGap = await evaluate(`(() => { // a bare spot of the command strip, between its left and right groups
      const strip = document.querySelector('#officeView .of-command-strip');
      const hud = strip.getBoundingClientRect();
      const left = document.querySelector('#officeView .of-hud-left').getBoundingClientRect();
      const right = document.querySelector('#officeView .of-hud-right').getBoundingClientRect();
      const x = (left.right + right.left) / 2;
      const y = hud.top + hud.height / 2;
      return { x, y, room: right.left - left.right, onBoard: document.elementFromPoint(x, y) === strip };
    })()`);
    await clickCanvasPoint(hudGap.x, hudGap.y);
    const sceneClosedByOutside = await waitFor(`!(${SCENE_OPEN})`, 3000);
    await moveMouse(20, 10);
    check(
      'PR-3A Scene exclusivity: opening it folds the audio popover (and vice versa); Esc and a click outside both close it',
      audioOpened && sceneOverAudio && audioFolded && audioReopened && sceneFolded && sceneClosedByEsc
        && hudGap.room >= 4 && hudGap.onBoard && sceneClosedByOutside,
      JSON.stringify({ audioOpened, sceneOverAudio, audioFolded, audioReopened, sceneFolded, sceneClosedByEsc, hudGap, sceneClosedByOutside }),
    );

    // -- Sitting down while a popover is open must not auto-open the Boss HUD over it (S2b proves E-sit opens it otherwise)
    await focusCameraWorldAt(902, 420, 1.0);
    await moveMouse(20, 10);
    await sleep(120);
    const seatedBeforeScene = (await bossSeat()).seat.inChair;
    const stoodForScene = await standUpWithW();
    const sceneForSeat = await openScene();
    await sendKey('e', 'KeyE');
    const satWithScene = await waitSeated(true);
    await sleep(500);
    const seatWithScene = await evaluate(`(() => { const s = ${SNAP}; return { inChair: s.boss.inChair, hud: s.bossHud.open, scene: s.scenePopoverOpen }; })()`);
    check(
      'PR-3A seat vs popover: the Boss sits down with the Scene menu open -> the Boss HUD does not auto-open and the menu stays up',
      seatedBeforeScene && stoodForScene && sceneForSeat && satWithScene && seatWithScene.inChair && !seatWithScene.hud && seatWithScene.scene,
      JSON.stringify({ seatedBeforeScene, stoodForScene, sceneForSeat, satWithScene, seatWithScene }),
    );
    await closeScene();

    // -- "?" toggle: the strip folded itself away after boot; the button and the "?" key both expand / collapse it,
    //    and the key no longer falls through to the page-level command palette
    const hintState = () => evaluate(`(() => {
      const hint = document.querySelector('#officeView .of-controls-hint');
      const btn = document.querySelector('#officeView [data-control="hotkeys"]');
      const r = hint.getBoundingClientRect();
      return {
        shown: !hint.hidden && r.width > 0 && getComputedStyle(hint).opacity === '1',
        hidden: hint.hidden, expanded: btn.getAttribute('aria-expanded'),
        text: hint.textContent, dialog: !!document.querySelector('dialog[open]'),
      };
    })()`);
    const HINT_SHOWN = "(() => { const h = document.querySelector('#officeView .of-controls-hint'); return !h.hidden && getComputedStyle(h).opacity === '1'; })()";
    const HINT_HIDDEN = "document.querySelector('#officeView .of-controls-hint').hidden === true";
    const hintFolded = await hintState();
    await clickSel('#officeView [data-control="hotkeys"]');
    const shownByBtn = (await waitFor(HINT_SHOWN, 2000)) && (await hintState());
    await clickSel('#officeView [data-control="hotkeys"]');
    const hiddenByBtn = (await waitFor(HINT_HIDDEN, 2000)) && (await hintState());
    await sendKey('?', 'Slash');
    const shownByKey = (await waitFor(HINT_SHOWN, 2000)) && (await hintState());
    await sendKey('?', 'Slash');
    const hiddenByKey = (await waitFor(HINT_HIDDEN, 2000)) && (await hintState());
    check(
      'PR-3A "?" toggle: strip is folded after boot; the button and the ? key each expand and collapse it; no dialog opens',
      hintFolded.hidden && hintFolded.expanded === 'false'
        && shownByBtn && shownByBtn.shown && shownByBtn.expanded === 'true' && /WASD/.test(shownByBtn.text)
        && hiddenByBtn && hiddenByBtn.hidden && hiddenByBtn.expanded === 'false'
        && shownByKey && shownByKey.shown && shownByKey.expanded === 'true' && !shownByKey.dialog
        && hiddenByKey && hiddenByKey.hidden && hiddenByKey.expanded === 'false' && !hiddenByKey.dialog,
      JSON.stringify({ hintFolded, shownByBtn, hiddenByBtn, shownByKey, hiddenByKey }),
    );

    // -- "Follow the site theme" really follows the header theme toggle, live
    const prefsWritesBeforeLighting = prefsWriteBodies.length;
    const systemClicked = await sceneClick(SCENE_SEL('[data-control="lighting"] [data-lighting="system"]'));
    await closeScene();
    const themeTrail = [await lightingState()];
    for (const want of ['night', 'day']) {
      await clickSel('#themeToggle');
      await waitFor(`document.querySelector('#officeView .of-root').dataset.ofTheme === '${want}'`, 3000);
      themeTrail.push({ ...(await lightingState()), site: await evaluate('document.documentElement.dataset.theme') });
    }
    check(
      'PR-3A lighting 跟隨全站主題: stored as system, and the office flips to night / back to day with the site theme toggle',
      systemClicked && themeTrail[0].mode === 'system' && themeTrail[0].stored === 'system' && themeTrail[0].ofTheme === 'day'
        && themeTrail[1].site === 'bauhaus-dark' && themeTrail[1].ofTheme === 'night' && themeTrail[1].mode === 'system'
        && themeTrail[2].site === 'bauhaus-light' && themeTrail[2].ofTheme === 'day' && themeTrail[2].stored === 'system',
      JSON.stringify(themeTrail),
    );

    // -- Persistence: pick night, reload, the choice is still there (night differs from what the light site would give)
    const nightPicked = await sceneClick(SCENE_SEL('[data-control="lighting"] [data-lighting="night"]'));
    await waitFor("document.querySelector('#officeView .of-root').dataset.ofTheme === 'night'", 3000);
    await sleep(400); // a server write, if there were one, would have left by now
    const prefsWritesAfterLighting = prefsWriteBodies.length;
    await evaluate('window.__pr3aBeforeReload = true');
    await cdp.send('Page.reload');
    const remounted = await waitFor(`(() => {
      if (window.__pr3aBeforeReload) return false;
      return !!document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot;
    })()`, 12000);
    const mountedAt = Date.now();
    const hintOnEntry = await hintState();
    const afterReload = await lightingState();
    check(
      'PR-3A lighting persistence: night survives a page reload via localStorage (site theme still light)',
      nightPicked && remounted && afterReload.mode === 'night' && afterReload.ofTheme === 'night' && afterReload.stored === 'night'
        && afterReload.pressed === 'night' && (await evaluate('document.documentElement.dataset.theme')) === 'bauhaus-light',
      JSON.stringify({ nightPicked, remounted, afterReload }),
    );
    check(
      'PR-3A lighting stays client-side: picking a mode sends no preference write, and no write in the run carries a lighting field',
      prefsWriteBodies.length >= 1 && prefsWritesAfterLighting === prefsWritesBeforeLighting
        && prefsWriteBodies.every((b) => !/lighting/i.test(b)),
      `${prefsWriteBodies.length} preference write(s) inspected, ${prefsWritesAfterLighting - prefsWritesBeforeLighting} during lighting changes`,
    );
    const autoFolded = await waitFor(HINT_HIDDEN, 9000);
    const foldedAfterMs = Date.now() - mountedAt;
    check(
      'PR-3A shortcut strip on entry: fully shown right after mount, folds itself away about 5s later',
      hintOnEntry.shown && hintOnEntry.expanded === 'true' && autoFolded && foldedAfterMs >= 3000 && foldedAfterMs <= 8000,
      JSON.stringify({ hintOnEntry, autoFolded, foldedAfterMs }),
    );

    // -- Worst case for the single row: demo running, so the ticker is back next to the Boss HUD button and its badge
    const demoClicked = await sceneClick(SCENE_SEL('[data-control="demo"]'));
    const demoOn = await waitFor(`${SNAP}.demoMode === true`, 3000);
    const tickerBack = await waitFor(`(() => { const s = ${SNAP}; return s.ticker.visible && s.ticker.events > 0; })()`, 12000);
    const demoSceneClosed = !(await evaluate(SCENE_OPEN));
    await sleep(300);
    const demoLayout1440 = layoutVerdict(await evaluate(OFFICE_LAYOUT), 896);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(700);
    const demoLayout1280 = layoutVerdict(await evaluate(OFFICE_LAYOUT), 796);
    const hudBadge = await evaluate("document.querySelectorAll('#officeView [data-control=\"boss-hud\"] .of-hud-badge').length");
    check(
      'PR-3A toolbar worst case: ticker visible + Boss HUD badge still one row <= 46px and clear of the lens deck at 1440x900 and 1280x800',
      demoClicked && demoOn && tickerBack && demoSceneClosed && hudBadge === 1
        && demoLayout1440.toolbarOk && demoLayout1440.keys.join(',') === 'pipeline,scene,trends-report,ticker,boss-hud,audio,palette'
        && demoLayout1280.toolbarOk && demoLayout1280.keys.join(',') === 'pipeline,scene,trends-report,ticker,boss-hud,audio,palette',
      JSON.stringify({ demoClicked, demoOn, tickerBack, demoSceneClosed, hudBadge, demoLayout1440, demoLayout1280 }),
    );
    await clickSel('#officeView .of-demo-bar button');
    const demoOff = await waitFor(`${SNAP}.demoMode === false`, 3000);
    const tickerGone = await waitFor(`(() => { const s = ${SNAP}; return !s.ticker.visible && s.ticker.events === 0; })()`, 3000);
    check('PR-3A demo exit: Demo stops from its caption bar and the ticker hides again once there are no events', demoOff && tickerGone);

    // -- 1280x800: same guarantees on the smaller target viewport -> Screenshot 02-1280x800-toolbar-stage
    await sendKey('f', 'KeyF');
    await moveMouse(20, 10);
    await clearToastAndCard();
    await sleep(600);
    const layout1280 = layoutVerdict(await evaluate(OFFICE_LAYOUT), 796);
    check(
      'PR-3A 1280x800 toolbar: single row, command strip <= 46px and clear of the lens deck',
      layout1280.toolbarOk && layout1280.keys.join(',') === 'pipeline,scene,trends-report,boss-hud,audio,palette',
      JSON.stringify(layout1280),
    );
    check(
      'PR-3A / PR-3D 1280x800 stage: >= 796px tall (the whole window), no page scroll, nothing under the office root',
      layout1280.stageOk,
      JSON.stringify({ stageH: layout1280.stageH, noScroll: layout1280.noScroll, bottomGap: layout1280.bottomGap }),
    );
    const shotToolbar1280 = await captureShot('02-1280x800-toolbar-stage.png');
    check('PR-3A screenshot: saved 02-1280x800-toolbar-stage.png', existsSync(shotToolbar1280), shotToolbar1280);

    // -- Guild view shares the same viewport-filling chain
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: `${srv.url}?view=rpg` });
    const rpgMounted = await waitFor("!!document.querySelector('#rpgView .rpg-root .rpg-canvas') && !document.getElementById('rpgView').hidden", 12000);
    await sleep(1500);
    // PR-3D: the guild is immersive too. Stage = the whole window; the lens deck, the tools board, the palette board
    // and the character row are four separate pixel boards that never touch -> Screenshot 04-rpg-immersive-1440x900
    const RPG_BOARDS = {
      lens: 'body > header', tools: '#rpgView .rpg-hud-tools', palette: '#command',
      profile: '#rpgView .rpg-hud-profile',
      stage: '#rpgView .rpg-stage', root: '#rpgView .rpg-root', minimap: '#rpgView .rpg-minimap-box',
    };
    const rpgVerdict = async (vw, vh) => {
      const b = await boxesOf(RPG_BOARDS);
      const frame = await pageFrame();
      const boards = ['lens', 'tools', 'palette', 'profile'];
      const overlaps = [];
      for (let i = 0; i < boards.length; i += 1) {
        for (let j = i + 1; j < boards.length; j += 1) {
          if (boxHit(b[boards[i]], b[boards[j]])) overlaps.push(`${boards[i]}x${boards[j]}`);
        }
      }
      const v = {
        stage: b.stage, lens: b.lens, tools: b.tools, palette: b.palette, profile: b.profile, frame, overlaps,
        fullBleed: b.stage.x === 0 && b.stage.y === 0 && b.stage.w === vw && b.stage.h >= vh - 4 && b.stage.h <= vh
          && b.root.h === b.stage.h && frame.mainPad === '0px',
        noScroll: frame.scroll[0] <= vw && frame.scroll[1] <= vh && frame.scrolled.join(',') === '0,0',
        inView: boards.every((k) => b[k].shown && boxInView(b[k], vw, vh)) && boxInView(b.minimap, vw, vh),
        square: ['lens', 'tools', 'palette', 'profile'].every((k) => b[k].radius === '0px' && b[k].border === '2px solid'),
        clickable: boards.every((k) => b[k].hit),
        corners: b.lens.x < 20 && b.lens.y < 20 && vw - (b.palette.x + b.palette.w) < 20 && b.palette.y < 20
          && b.tools.y < 20 && b.tools.x > b.lens.x + b.lens.w && b.profile.y >= b.lens.y + b.lens.h
          && vw - (b.minimap.x + b.minimap.w) < 20 && vh - (b.minimap.y + b.minimap.h) < 20,
      };
      const clean = await evaluate("!document.querySelector('#rpgView .rpg-control-select') && document.querySelector('#rpgView .rpg-possession')?.hidden === true");
      v.ok = clean && v.fullBleed && v.noScroll && v.inView && v.square && v.clickable && v.corners && overlaps.length === 0;
      return v;
    };
    const rpg1440 = await rpgVerdict(1440, 900);
    const rpgOfficeGone = await evaluate("!document.querySelector('#officeView .of-root')");
    check(
      'PR-3D guild 1440x900: stage is the whole window (>= 896px, no frame, no main padding, no page scroll); lens deck, tools, palette and character boards sit in view, zero radius, and never overlap',
      rpgMounted && rpgOfficeGone && rpg1440.ok && rpg1440.stage.h >= 896,
      JSON.stringify(rpg1440),
    );
    await moveMouse(720, 520);
    await sleep(200);
    const shotRpg = await captureShot('04-rpg-immersive-1440x900.png');
    check('PR-3D screenshot: saved 04-rpg-immersive-1440x900.png', existsSync(shotRpg), shotRpg);

    // -- A guild drawer opens under the top-right boards: the tool that opened it stays in reach to close it again
    // (real pointer clicks: the guild creates its audio context on the first click, which has to be a user gesture)
    const rpgSkillsBtn = (await boxesOf({ skills: '#rpgView [data-rpg-tool="skills"]' })).skills;
    await clickCanvasPoint(rpgSkillsBtn.x + rpgSkillsBtn.w / 2, rpgSkillsBtn.y + rpgSkillsBtn.h / 2);
    const rpgDrawerOpen = await waitFor("document.querySelector('#rpgView .rpg-drawer')?.hidden === false", 3000);
    await sleep(200);
    const rpgDrawer = await boxesOf({ drawer: '#rpgView .rpg-drawer', tools: '#rpgView .rpg-hud-tools', palette: '#command', skills: '#rpgView [data-rpg-tool="skills"]' });
    await clickCanvasPoint(rpgSkillsBtn.x + rpgSkillsBtn.w / 2, rpgSkillsBtn.y + rpgSkillsBtn.h / 2);
    const rpgDrawerClosed = await waitFor("document.querySelector('#rpgView .rpg-drawer')?.hidden === true", 3000);
    check(
      'PR-3D guild drawer: starts below the tools and palette boards, covers neither, and its own tool button stays clickable',
      rpgDrawerOpen && rpgDrawerClosed && rpgDrawer.drawer.y >= rpgDrawer.tools.y + rpgDrawer.tools.h
        && rpgDrawer.drawer.y >= rpgDrawer.palette.y + rpgDrawer.palette.h
        && !boxHit(rpgDrawer.drawer, rpgDrawer.tools) && !boxHit(rpgDrawer.drawer, rpgDrawer.palette) && rpgDrawer.skills.hit,
      JSON.stringify(rpgDrawer),
    );

    // -- The palette board (the site button, re-homed top-right) and the keyboard chord both open the palette here
    const rpgPalettePt = await boxesOf({ palette: '#command' });
    await clickCanvasPoint(rpgPalettePt.palette.x + rpgPalettePt.palette.w / 2, rpgPalettePt.palette.y + rpgPalettePt.palette.h / 2);
    const rpgPaletteByBoard = await waitFor(PALETTE_OPEN, 3000);
    const rpgDraftCmd = await paletteFind('草稿');
    const rpgThemeCmd = await paletteFind('主題');
    await closePalette();
    await sendPaletteChord(4);
    const rpgPaletteByChord = await waitFor(PALETTE_OPEN, 3000);
    await closePalette();
    check(
      'PR-3D guild palette: the top-right palette board and Cmd+K both open it, and it lists new draft and the theme toggle',
      rpgPaletteByBoard && rpgPaletteByChord && rpgDraftCmd.includes(CMD_NEW_DRAFT) && rpgThemeCmd.includes(CMD_THEME),
      JSON.stringify({ rpgPaletteByBoard, rpgPaletteByChord, rpgDraftCmd, rpgThemeCmd }),
    );

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(700);
    const rpg1280 = await rpgVerdict(1280, 800);
    check(
      'PR-3D guild 1280x800: stage is the whole window (>= 796px) and the four boards still never overlap',
      rpg1280.ok && rpg1280.stage.h >= 796,
      JSON.stringify(rpg1280),
    );
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(300);

    // =========================================================================
    // PR-3B. Walnut desks, tables & nameplates; zoom tiers with screen-space project beacons; off-screen blocked
    //        arrows with click-through; live numbers on the War Room display and the review whiteboard
    //        -> Screenshots 01-panoramic-beacons-night .. 05-offscreen-alert-arrow-and-blocked-drawer
    // =========================================================================
    await cdp.send('Page.navigate', { url: `${srv.url}?view=office` });
    const pr3bMounted = await waitFor("!!document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot", 12000);
    await waitFor(`${SNAP}.rooms.some((r) => r.kind === 'project')`, 8000);
    await waitFor(HINT_HIDDEN, 9000); // the entry shortcut strip folds away by itself
    await sendKey('Escape', 'Escape');

    // -- Art: every delivered file is served as a PNG at its native size, and the desks use the new sprite family
    const PR3B_ART = [
      ['props/pod_desk_south_day.png', 184, 100], ['props/pod_desk_south_night.png', 184, 100],
      ['props/pod_desk_south_fg_day.png', 184, 100], ['props/pod_desk_south_fg_night.png', 184, 100],
      ['props/pod_desk_north_day.png', 184, 130], ['props/pod_desk_north_night.png', 184, 130],
      ['props/pod_desk_north_fg_day.png', 184, 130], ['props/pod_desk_north_fg_night.png', 184, 130],
      ['props/prop_mug.png', 19, 17], ['props/prop_succulent.png', 19, 23], ['props/prop_notebook.png', 32, 22],
      ['props/prop_lamp_day.png', 28, 36], ['props/prop_lamp_night.png', 46, 52],
      ['props/plaque_compact_day.png', 132, 28], ['props/plaque_compact_night.png', 132, 28],
      ['props/plaque_wide_day.png', 176, 28], ['props/plaque_wide_night.png', 176, 28],
      ['diorama/hq_openplan_day.png', 2240, 1472], ['diorama/hq_openplan_night.png', 2240, 1472],
      ['diorama/masks/v2_war_table_day.png', 216, 176], ['diorama/masks/v2_war_table_night.png', 216, 176],
      ['diorama/masks/v2_review_table_day.png', 256, 136], ['diorama/masks/v2_review_table_night.png', 256, 136],
    ];
    const artProbe = await evaluate(`Promise.all(${JSON.stringify(PR3B_ART)}.map(async ([rel, w, h]) => {
      try {
        const res = await fetch('/assets/office/' + rel);
        const blob = await res.blob();
        const bmp = await createImageBitmap(blob);
        const ok = res.status === 200 && blob.type === 'image/png' && bmp.width === w && bmp.height === h;
        return ok ? null : [rel, res.status, blob.type, bmp.width, bmp.height];
      } catch (err) {
        return [rel, String(err)];
      }
    }))`);
    const artBad = artProbe.filter(Boolean);
    const podStyles = await evaluate(`[...new Set(${SNAP}.projectPods.map((p) => p.podStyle + ':' + p.podRect.w + 'x' + p.podRect.h))].sort()`);
    check(
      'PR-3B art: 23 desk / prop / table / nameplate PNGs are served at native size, desks use the walnut sprite family',
      pr3bMounted && artProbe.length === 23 && artBad.length === 0
        && podStyles.join(',') === 'pod_desk_north:184x130,pod_desk_south:184x100',
      JSON.stringify({ files: artProbe.length, bad: artBad, podStyles }),
    );

    // Canvas-space helpers: beacons live in stage-canvas CSS pixels (the canvas text itself is not in the DOM, so the
    // renderer's per-frame telemetry is the source and real pixels are sampled to prove it was painted)
    const frameOf = () => evaluate(`${SNAP}.frame`);
    const canvasBox = () => evaluate(`(() => {
      const r = document.querySelector('#officeView .of-canvas').getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    })()`);
    const canvasPixel = (cx, cy) => evaluate(`(() => {
      const c = document.querySelector('#officeView .of-canvas');
      const k = c.width / c.clientWidth;
      return [...c.getContext('2d').getImageData(Math.round(${cx} * k), Math.round(${cy} * k), 1, 1).data];
    })()`);
    const isAlertRed = (px) => px[0] >= 170 && px[1] <= 70 && px[2] <= 100;
    const rectsHit = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
    const dragCanvas = async (x0, y0, x1, y1) => {
      await moveMouse(x0, y0);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x0, y: y0, button: 'left', buttons: 1, clickCount: 1 });
      for (let i = 1; i <= 12; i += 1) {
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved', x: x0 + ((x1 - x0) * i) / 12, y: y0 + ((y1 - y0) * i) / 12, button: 'left', buttons: 1,
        });
        await sleep(16);
      }
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x1, y: y1, button: 'left', buttons: 0, clickCount: 1 });
      await sleep(400);
    };
    const settleForShot = async () => {
      await moveMouse(20, 10);
      await clearToastAndCard();
      await sleep(350);
    };

    // -- Panorama (F): below zoom 0.6 every project gets a screen-space beacon -> Screenshots 01 (night) / 02 (day)
    await sendKey('f', 'KeyF');
    const panoramaOn = await waitFor(`(() => { const s = ${SNAP}; return s.cameraZoom < 0.6 && s.frame.tier === 'panorama' && s.frame.beacons.length > 0; })()`, 5000);
    await settleForShot();
    const panoSnap = await evaluate(`(() => {
      const s = ${SNAP};
      return {
        zoom: s.cameraZoom, theme: document.querySelector('#officeView .of-root').dataset.ofTheme, frame: s.frame,
        projects: s.rooms.filter((r) => r.kind === 'project').map((r) => ({ id: r.id, blocked: s.roomMetrics[r.id]?.blockedCount || 0 })),
      };
    })()`);
    const panoBox = await canvasBox();
    const panoBeacons = panoSnap.frame.beacons;
    const beaconByRoom = Object.fromEntries(panoBeacons.map((b) => [b.roomId, b]));
    const panoBeaconsOk = panoBeacons.length === panoSnap.projects.length
      && panoSnap.projects.every((proj) => {
        const b = beaconByRoom[proj.id];
        return !!b && b.kind === 'pod' && b.fontPx >= 12 && b.h >= 20 && b.label === b.projectId && proj.id.endsWith(`:${b.projectId}`)
          && b.blocked === proj.blocked && b.countText === (proj.blocked > 0 ? `卡${proj.blocked}` : '')
          && b.x >= 0 && b.y >= 0 && b.x + b.w <= panoBox.w && b.y + b.h <= panoBox.h;
      })
      && panoBeacons.every((a, i) => panoBeacons.every((b, j) => i === j || !rectsHit(a, b)));
    const panoPixels = [];
    for (const b of panoBeacons) panoPixels.push({ id: b.projectId, blocked: b.blocked, px: await canvasPixel(b.x + 3, b.y + 3) });
    check(
      'PR-3B panorama: below zoom 0.6 each project has one screen-space beacon (name + blocked count, >= 12px, no overlap)',
      panoramaOn && panoSnap.zoom < 0.6 && panoSnap.projects.some((proj) => proj.id === 'project:dev:clay') && panoBeaconsOk,
      JSON.stringify({ zoom: panoSnap.zoom, projects: panoSnap.projects, beacons: panoBeacons.map((b) => [b.projectId, b.kind, b.countText, b.fontPx, b.x, b.y, b.w, b.h]) }),
    );
    check(
      'PR-3B panorama: a blocked project paints a red beacon board, a calm one a quiet dark board (real canvas pixels)',
      panoPixels.some((p) => p.blocked > 0)
        && panoPixels.every((p) => (p.blocked > 0 ? isAlertRed(p.px) : p.px[0] <= 70 && p.px[1] <= 70 && p.px[2] <= 80)),
      JSON.stringify(panoPixels),
    );
    const shotPanoNight = await captureShot('01-panoramic-beacons-night.png');
    check('PR-3B screenshot: saved 01-panoramic-beacons-night.png (night lighting)', existsSync(shotPanoNight) && panoSnap.theme === 'night', `${shotPanoNight} theme=${panoSnap.theme}`);

    const dayPicked = await sceneClick('#officeView [data-panel="scene-pop"] [data-control="lighting"] [data-lighting="day"]');
    await closeScene();
    const dayOn = await waitFor("document.querySelector('#officeView .of-root').dataset.ofTheme === 'day'", 3000);
    await settleForShot();
    const panoDay = await evaluate(`(() => { const s = ${SNAP}; return { tier: s.frame.tier, beacons: s.frame.beacons.length, zoom: s.cameraZoom }; })()`);
    const shotPanoDay = await captureShot('02-panoramic-beacons-day.png');
    check(
      'PR-3B screenshot: saved 02-panoramic-beacons-day.png (day lighting, beacons unchanged)',
      dayPicked && dayOn && existsSync(shotPanoDay) && panoDay.tier === 'panorama' && panoDay.beacons === panoBeacons.length,
      `${shotPanoDay} ${JSON.stringify(panoDay)}`,
    );

    // -- Detail tier: at zoom >= 0.9 the desks, counter stands and nameplates take over, beacons are gone -> Screenshot 03
    await focusCameraWorldAt(860, 630, 0.96); // suite nameplates at the top, two desk rows below
    await settleForShot();
    const detailSnap = await evaluate(`(() => { const s = ${SNAP}; return { zoom: s.cameraZoom, tier: s.frame.tier, beacons: s.frame.beacons.length, emptyHint: s.frame.emptyHint }; })()`);
    check(
      'PR-3B detail tier: at zoom >= 0.9 with every desk on screen there is no beacon and no empty-state hint',
      detailSnap.zoom >= 0.9 && detailSnap.tier === 'detail' && detailSnap.beacons === 0 && !detailSnap.emptyHint,
      JSON.stringify(detailSnap),
    );
    const shotPods = await captureShot('03-zoomed-pods-plaques-day.png');
    check('PR-3B screenshot: saved 03-zoomed-pods-plaques-day.png', existsSync(shotPods), shotPods);

    // -- War Room display: its four numbers are the Boss-console numbers -> Screenshot 04
    await focusCameraWorldAt(909, 372, 1.0);
    await settleForShot();
    const shotScreens = await captureShot('04-war-review-rooms-screens.png');
    check('PR-3B screenshot: saved 04-war-review-rooms-screens.png', existsSync(shotScreens), shotScreens);

    await sendKey('b', 'KeyB');
    await waitFor("document.querySelectorAll('#officeView [data-kpi=\"needs_owner\"] .of-kpi-val').length === 1", 4000);
    const WAR_PROBE = `(async () => {
      const snap = ${SNAP};
      const summary = (await (await fetch('/api/dashboard?days=7')).json()).summary;
      const kpi = (key, cls) => document.querySelector('#officeView [data-kpi="' + key + '"] ' + cls)?.textContent || '';
      // PR-3C: the KPI strip is one compact row; the longer reading of a tile lives in its data-hint / tooltip
      const hint = document.querySelector('#officeView [data-kpi="open_tasks"]')?.dataset.hint || '';
      return {
        board: snap.frame.warBoard,
        summary: { running: summary.running, ready_unblocked: summary.ready_unblocked, blocked_total: summary.blocked_total, needs_owner: summary.needs_owner },
        bossConsole: {
          needsOwner: kpi('needs_owner', '.of-kpi-val'), blocked: kpi('blocked_total', '.of-kpi-val'),
          running: (/執行中 (\\d+) 項/.exec(hint) || [])[1] ?? '', hint,
        },
      };
    })()`;
    let warProbe = await evaluate(WAR_PROBE);
    const warAgrees = (w) => !!w.board && w.board.source === 'summary'
      && w.board.active === w.summary.running && w.board.queued === w.summary.ready_unblocked
      && w.board.blocked === w.summary.blocked_total && w.board.pending === w.summary.needs_owner
      && String(w.board.pending) === w.bossConsole.needsOwner && String(w.board.blocked) === w.bossConsole.blocked
      && String(w.board.active) === w.bossConsole.running;
    for (let i = 0; i < 20 && !warAgrees(warProbe); i += 1) { // the page polls the dashboard; give one refresh a chance
      await sleep(500);
      warProbe = await evaluate(WAR_PROBE);
    }
    check(
      'PR-3B War Room display: 進行 / 排隊 / 卡住 / 等你決定 are the dashboard summary numbers the Boss console KPIs show',
      warAgrees(warProbe),
      JSON.stringify(warProbe),
    );
    await sendKey('b', 'KeyB');
    await waitFor(`${SNAP}.bossHud.open === false`, 3000);

    // -- Off-screen alert: look away from clay at normal zoom -> an arrow beacon on the edge; click it -> fly + drawer
    await focusCameraWorldAt(1850, 330, 1.0);
    const arrowShown = await waitFor(`${SNAP}.frame.beacons.some((b) => b.projectId === 'clay' && b.kind === 'edge')`, 5000);
    const awaySnap = await evaluate(`(() => { const s = ${SNAP}; return { zoom: s.cameraZoom, tier: s.frame.tier, camera: s.camera, beacons: s.frame.beacons }; })()`);
    const awayBox = await canvasBox();
    const clayArrow = awaySnap.beacons.find((b) => b.projectId === 'clay' && b.kind === 'edge') || null;
    const clayArrowPx = clayArrow ? await canvasPixel(clayArrow.x + 3, clayArrow.y + 3) : [];
    check(
      'PR-3B off-screen alert: with clay out of view at zoom >= 0.6 a red arrow beacon (name + blocked count, >= 12px) hugs the nearest edge',
      arrowShown && awaySnap.tier === 'detail' && awaySnap.zoom >= 0.6 && !!clayArrow
        && clayArrow.blocked > 0 && clayArrow.countText === `卡${clayArrow.blocked}` && clayArrow.fontPx >= 12
        && ['left', 'right', 'up', 'down'].includes(clayArrow.dir)
        && clayArrow.x >= 0 && clayArrow.y >= 0 && clayArrow.x + clayArrow.w <= awayBox.w && clayArrow.y + clayArrow.h <= awayBox.h
        && (clayArrow.x <= 12 || clayArrow.y <= 12 || clayArrow.x + clayArrow.w >= awayBox.w - 12 || clayArrow.y + clayArrow.h >= awayBox.h - 12)
        && awaySnap.beacons.every((b) => b.kind === 'edge' && b.blocked > 0)
        && isAlertRed(clayArrowPx),
      JSON.stringify({ zoom: awaySnap.zoom, camera: awaySnap.camera, beacons: awaySnap.beacons.map((b) => [b.projectId, b.kind, b.dir, b.countText, b.x, b.y, b.w, b.h]), clayArrowPx }),
    );

    if (clayArrow) await clickCanvasPoint(awayBox.x + clayArrow.x + clayArrow.w / 2, awayBox.y + clayArrow.y + clayArrow.h / 2);
    const flewToClay = await waitFor(`(() => {
      const s = ${SNAP};
      if (s.drawer.roomId !== 'project:dev:clay' || s.drawer.tab !== 'blocked') return false;
      const pod = s.projectPods.find((p) => p.projectId === 'clay');
      const cam = s.camera;
      const sx = (pod.podRect.x + pod.podRect.w / 2 - cam.x) * cam.zoom + cam.viewW / 2;
      const sy = (pod.podRect.y + pod.podRect.h / 2 - cam.y) * cam.zoom + cam.viewH / 2;
      return sx > 0 && sx < cam.viewW && sy > 0 && sy < cam.viewH && !s.frame.beacons.some((b) => b.projectId === 'clay');
    })()`, 6000);
    const clayDrawer = await evaluate(`(() => {
      const s = ${SNAP};
      const d = document.querySelector('#officeView .of-drawer');
      return {
        drawer: s.drawer, hidden: d.hidden, domRoom: d.dataset.roomId, followBoss: s.camera.followBoss,
        focusBucket: d.querySelector('.of-mtask-list')?.dataset.focusBucket || '',
        rows: [...d.querySelectorAll('.of-mtask-row')].map((row) => row.className.replace('of-mtask-row ', '')),
        blocked: s.roomMetrics['project:dev:clay']?.blockedCount || 0,
      };
    })()`);
    check(
      'PR-3B beacon click: the camera flies to clay and the room drawer opens on its blocked tasks (blocked rows lead the list)',
      flewToClay && clayDrawer.hidden === false && clayDrawer.domRoom === 'project:dev:clay' && clayDrawer.drawer.tab === 'blocked'
        && clayDrawer.focusBucket === 'blocked' && clayDrawer.blocked > 0
        && clayDrawer.rows.slice(0, Math.min(clayDrawer.blocked, clayDrawer.rows.length)).every((cls) => cls === 'is-blocked'),
      JSON.stringify(clayDrawer),
    );

    // -- Look away again with the drawer still open: zoom in one step and drag the view to the top-left corner, so
    //    the desks are below the view and the bottom-edge arrow of the right-most blocked desk would land in the
    //    drawer's column. It has to be pushed clear of the drawer -> Screenshot 05
    await sleep(700); // let the fly-to finish before grabbing the canvas
    await sendKey('+', 'Equal');
    await sleep(300);
    const dragBox = await canvasBox();
    await dragCanvas(dragBox.x + 300, dragBox.y + 120, dragBox.x + 900, dragBox.y + 720);
    const arrowBack = await waitFor(`(() => { const s = ${SNAP}; return s.drawer.roomId === 'project:dev:clay' && s.frame.beacons.some((b) => b.projectId === 'clay' && b.kind === 'edge'); })()`, 5000);
    await settleForShot();
    const besideDrawer = await evaluate(`(() => {
      const s = ${SNAP};
      const c = document.querySelector('#officeView .of-canvas').getBoundingClientRect();
      const d = document.querySelector('#officeView .of-drawer').getBoundingClientRect();
      const drawer = { x: d.left - c.left, y: d.top - c.top, w: d.width, h: d.height };
      const hit = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      const cam = s.camera;
      return {
        drawer, tab: s.drawer.tab, zoom: cam.zoom,
        beacons: s.frame.beacons.map((b) => {
          const pod = s.projectPods.find((p) => p.projectId === b.projectId && p.isPrimary) || s.projectPods.find((p) => p.projectId === b.projectId);
          // where the arrow would sit with nothing in the way: straight under / beside its desk
          const naturalX = Math.round((pod.podRect.x + pod.podRect.w / 2 - cam.x) * cam.zoom + cam.viewW / 2);
          return {
            id: b.projectId, kind: b.kind, dir: b.dir, x: b.x, y: b.y, w: b.w, h: b.h, naturalX,
            wouldBeUnderDrawer: naturalX + b.w / 2 > drawer.x && naturalX - b.w / 2 < drawer.x + drawer.w, covered: hit(b, drawer),
          };
        }),
      };
    })()`);
    const shotArrow = await captureShot('05-offscreen-alert-arrow-and-blocked-drawer.png');
    check(
      'PR-3B off-screen alert beside an open drawer: an arrow whose own spot is under the drawer is pushed clear of it, none is covered',
      arrowBack && besideDrawer.tab === 'blocked' && besideDrawer.beacons.length >= 2
        && besideDrawer.beacons.every((b) => b.kind === 'edge' && !b.covered)
        && besideDrawer.beacons.some((b) => b.wouldBeUnderDrawer)
        && besideDrawer.beacons.every((a, i) => besideDrawer.beacons.every((b, j) => i === j || !rectsHit(a, b))),
      JSON.stringify(besideDrawer),
    );
    check('PR-3B screenshot: saved 05-offscreen-alert-arrow-and-blocked-drawer.png', existsSync(shotArrow), shotArrow);
    await sendKey('Escape', 'Escape');
    await waitFor(`${SNAP}.drawer.roomId === ''`, 3000);

    // -- Review whiteboard: the listed projects are the pending-review tasks the review drawer lists, in the same order
    //    (last, because the click that opens the room drawer also sends the Boss walking)
    await sendKey('f', 'KeyF'); // whole floor in view, so the review room floor is clear of every overlay
    await sleep(500);
    const reviewFloor = await worldToClient(1520, 560);
    await moveMouse(reviewFloor.x, reviewFloor.y);
    for (const clickCount of [1, 2]) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: reviewFloor.x, y: reviewFloor.y, button: 'left', clickCount });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: reviewFloor.x, y: reviewFloor.y, button: 'left', clickCount });
    }
    const reviewDrawerOpen = await waitFor(`${SNAP}.drawer.roomId === 'dept:review'`, 4000);
    const reviewProbe = await evaluate(`(async () => {
      const snap = ${SNAP};
      const tasks = (await (await fetch('/api/tasks')).json()).tasks || [];
      const byId = Object.fromEntries(tasks.map((t) => [String(t.id), t]));
      const board = snap.frame.reviewBoard;
      return {
        board,
        drawerIds: [...document.querySelectorAll('#officeView .of-drawer .of-mtask-row')].map((row) => row.dataset.taskId),
        taskProjects: board.entries.map((e) => byId[e.taskId]?.project ?? null),
        taskStates: board.entries.map((e) => byId[e.taskId]?.state ?? null),
      };
    })()`);
    const boardEntries = reviewProbe.board?.entries || [];
    check(
      'PR-3B review whiteboard: lists the real pending-review tasks by project, same tasks and order as the review drawer',
      reviewDrawerOpen && reviewProbe.board.roomId === 'dept:review' && boardEntries.length >= 1 && boardEntries.length <= 5
        && boardEntries.length === Math.min(5, reviewProbe.board.total)
        && boardEntries.every((e, i) => e.project && e.project === reviewProbe.taskProjects[i] && e.taskId === reviewProbe.drawerIds[i])
        && reviewProbe.drawerIds.length === Math.min(6, reviewProbe.board.total),
      JSON.stringify({ reviewDrawerOpen, reviewFloor, ...reviewProbe }),
    );
    await sendKey('Escape', 'Escape');
    await waitFor(`${SNAP}.drawer.roomId === ''`, 3000);

    // =========================================================================
    // PR-3C. Zero-radius pixel shell; Command Deck flush right at full height; seat push-in; status card docked in
    //        the bottom-left corner with 交辦 / 詳情 / 對焦; one click selects, 交辦 walks over first; multi-line briefing
    //        with a per-Bot draft; task list stuck -> moving -> waiting; M toggles the minimap -> 4 screenshots
    // =========================================================================
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor(`${SNAP}.boss.pathLen === 0`, 20000); // the review-room click above is still walking the Boss
    await moveMouse(20, 10);
    await sleep(200);

    const rectOf = (sel) => evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height,
        shown: el.hidden !== true && cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0,
      };
    })()`);
    // A real mouse press + release at the element's centre: unlike el.click() it only lands if nothing covers it
    const mouseClickSel = async (sel) => {
      const r = await rectOf(sel);
      if (!r || !r.shown) return false;
      await clickCanvasPoint(r.left + r.w / 2, r.top + r.h / 2);
      return true;
    };
    const textOf = (sel) => evaluate(`document.querySelector(${JSON.stringify(sel)})?.textContent ?? null`);
    const near = (a, b, tol = 1) => Math.abs(a - b) <= tol;

    // Computed-style scan of everything the office currently has in the DOM: no rounded corner outside the two round
    // status dots, no blurred (soft) shadow outside the sign-style preview, no backdrop blur, three text sizes only.
    const SHELL_AUDIT = `(() => {
      const root = document.querySelector('#officeView .of-root');
      const ROUND_OK = ['of-tv-live-dot', 'of-mmatrix-dot'];
      const TIERS = [11, 12.5, 14];
      const name = (el) => {
        const cls = typeof el.className === 'string' ? el.className : (el.className?.baseVal || '');
        return el.tagName.toLowerCase() + (cls.trim() ? '.' + cls.trim().split(/\\s+/).join('.') : '');
      };
      const bad = { radius: [], blur: [], backdrop: [], font: [] };
      let seen = 0;
      for (const el of root.querySelectorAll('*')) {
        const cs = getComputedStyle(el);
        seen += 1;
        const radii = [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomLeftRadius, cs.borderBottomRightRadius];
        if (radii.some((v) => v.split(' ').some((p) => parseFloat(p) > 0)) && !ROUND_OK.some((c) => el.classList.contains(c))) {
          bad.radius.push(name(el) + ' ' + radii[0]);
        }
        if ((cs.backdropFilter || 'none') !== 'none') bad.backdrop.push(name(el));
        if (cs.boxShadow && cs.boxShadow !== 'none' && !el.closest('.of-sign-preview')) {
          let flat = cs.boxShadow;
          while (/\\([^()]*\\)/.test(flat)) flat = flat.replace(/\\([^()]*\\)/g, '');
          for (const layer of flat.split(',')) {
            const lens = layer.match(/-?[\\d.]+px/g) || [];
            if (lens.length >= 3 && parseFloat(lens[2]) > 0) bad.blur.push(name(el) + ' ' + cs.boxShadow);
          }
        }
        const ownText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim() !== '');
        if (ownText && el.getClientRects().length > 0 && !el.closest('svg, .of-sign-preview')) {
          const px = Math.round(parseFloat(cs.fontSize) * 100) / 100;
          if (!TIERS.includes(px)) bad.font.push(name(el) + ' ' + px + 'px');
        }
      }
      return { seen, ...bad };
    })()`;
    const shellBad = { radius: new Set(), blur: new Set(), backdrop: new Set(), font: new Set() };
    const shellScans = [];
    const auditShell = async (label) => {
      const res = await evaluate(SHELL_AUDIT);
      shellScans.push(`${label}:${res.seen}`);
      for (const key of Object.keys(shellBad)) for (const item of res[key]) shellBad[key].add(item);
    };
    // The unified status word: nothing on screen may still say 受阻 / 阻擋, nor name the removed panels
    const staleWords = new Set();
    const auditWords = async () => {
      const found = await evaluate(`(() => {
        const txt = document.querySelector('#officeView .of-root').textContent;
        return ['受阻', '阻擋', '總控', '全貌地圖'].filter((w) => txt.includes(w));
      })()`);
      for (const w of found) staleWords.add(w);
    };
    await auditShell('idle');
    await auditWords();

    // -- M: expands / collapses the bottom-right minimap; the old text-list full-map modal and its button are gone
    const mmProbe = () => evaluate(`(() => {
      const root = document.querySelector('#officeView .of-root');
      const box = root.querySelector('.of-minimap-box');
      return {
        open: root.getOfficeViewSnapshot().minimapOpen,
        collapsed: box.classList.contains('is-collapsed'),
        canvasH: Math.round(box.querySelector('.of-minimap-canvas-wrap').getBoundingClientRect().height),
        expanded: box.querySelector('[data-action="toggle-minimap"]').getAttribute('aria-expanded'),
        mapUi: document.querySelectorAll('[data-panel="map-modal"], [data-action="open-map"], [class*="of-map-"]').length,
        hint: root.querySelector('[data-role="hotkeys"]').textContent,
      };
    })()`);
    const mm0 = await mmProbe();
    await sendKey('m', 'KeyM');
    await sleep(220);
    const mm1 = await mmProbe();
    await sendKey('m', 'KeyM');
    await sleep(220);
    const mm2 = await mmProbe();
    check(
      'PR-3C M key: collapses and re-expands the bottom-right minimap; no full-map modal or 全貌地圖 button is left anywhere',
      mm0.open && !mm0.collapsed && mm0.canvasH > 100 && mm0.expanded === 'true'
        && !mm1.open && mm1.collapsed && mm1.canvasH === 0 && mm1.expanded === 'false'
        && mm2.open && !mm2.collapsed && mm2.canvasH > 100 && mm2.expanded === 'true'
        && [mm0, mm1, mm2].every((m) => m.mapUi === 0) && mm0.hint.includes('M 小地圖') && !mm0.hint.includes('全貌'),
      JSON.stringify({ mm0, mm1, mm2 }),
    );

    // -- Command Deck: flush right, full stage height, 420px, zero radius; KPI strip on one row; three blocks in order
    const DECK_PROBE = `(() => {
      const root = document.querySelector('#officeView .of-root');
      const snap = root.getOfficeViewSnapshot();
      const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height }; };
      const deckEl = root.querySelector('[data-panel="boss-hud"]');
      const grid = deckEl.querySelector('.of-exec-grid');
      const cs = getComputedStyle(deckEl);
      return {
        open: snap.bossHud.open, stage: box(root.querySelector('.of-stage-wrap')), deck: box(deckEl),
        deckHidden: deckEl.hidden, drawerHidden: root.querySelector('.of-drawer').hidden,
        title: deckEl.querySelector('.of-exec-title')?.textContent || '',
        radius: [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomLeftRadius, cs.borderBottomRightRadius].join(' '),
        edge: cs.borderLeftWidth + ' ' + cs.borderLeftStyle, shadow: cs.boxShadow,
        gridH: grid ? grid.clientHeight : 0, gridScrollH: grid ? grid.scrollHeight : 0,
        kpis: [...deckEl.querySelectorAll('[data-kpi]')].map((k) => ({
          key: k.dataset.kpi, top: Math.round(k.getBoundingClientRect().top), h: Math.round(k.getBoundingClientRect().height),
          val: k.querySelector('.of-kpi-val')?.textContent || '', hint: k.dataset.hint || '',
          clipped: [...k.querySelectorAll('.of-kpi-label, .of-kpi-val')].some((n) => n.scrollWidth > n.clientWidth),
        })),
        gridBox: grid ? box(grid) : null,
        blocks: [...deckEl.querySelectorAll('[data-deck-section], [data-deck-fold]')].map((n) => ({
          key: n.dataset.deckSection || ('fold:' + n.dataset.deckFold), top: Math.round(n.getBoundingClientRect().top),
          bottom: Math.round(n.getBoundingClientRect().bottom), inScroll: !!grid && grid.contains(n),
          title: n.querySelector('.of-exec-sec-title, .of-exec-fold-title, .of-exec-disp-label')?.textContent || '',
        })),
        attnRows: deckEl.querySelectorAll('.of-attn-item').length,
        attnMore: deckEl.querySelector('[data-action="deck-attn-more"]')?.textContent || '',
        folds: [...deckEl.querySelectorAll('[data-deck-fold]')].map((f) => ({
          key: f.dataset.deckFold, expanded: f.querySelector('.of-exec-fold-toggle').getAttribute('aria-expanded'),
          bodyH: Math.round(f.querySelector('.of-exec-fold-body').getBoundingClientRect().height),
          h: Math.round(f.getBoundingClientRect().height), rows: f.querySelectorAll('.of-grp-item, .of-load-row').length,
        })),
        minimap: box(root.querySelector('.of-minimap-box')), sidePanelWidth: snap.sidePanelWidth,
      };
    })()`;
    await clickSel('#officeView [data-control="boss-hud"]');
    await waitHud(true);
    await sleep(350);
    const deck = await evaluate(DECK_PROBE);
    await auditShell('deck');
    await auditWords();
    check(
      'PR-3C Command Deck shell: flush against the right edge, from just under the command strip (PR-3D) to the stage bottom, 420px wide, zero radius, 2px hard edge; the drawer is closed and the minimap steps aside',
      deck.open && !deck.deckHidden && deck.drawerHidden && deck.title === '老闆指令台'
        && near(deck.deck.right, deck.stage.right, 0.5) && near(deck.deck.top, deck.stage.top + PANEL_TOP, 0.5) && near(deck.deck.bottom, deck.stage.bottom, 0.5)
        && near(deck.deck.w, 420, 0.5) && deck.sidePanelWidth === 420
        && deck.radius === '0px 0px 0px 0px' && deck.edge === '2px solid'
        && deck.minimap.right <= deck.deck.left,
      JSON.stringify({ stage: deck.stage, deck: deck.deck, radius: deck.radius, edge: deck.edge, shadow: deck.shadow, minimap: deck.minimap, title: deck.title }),
    );
    check(
      'PR-3C Command Deck layout at 1440x900: 5 KPI tiles on one compact row with no text cut off; 等你決定 -> 專案健康 -> 需求群組 / 科室負荷 (folded) -> 快速開單; scrolling middle >= 420px tall',
      deck.kpis.length === 5 && deck.kpis.every((k) => near(k.top, deck.kpis[0].top) && k.h <= 48 && k.val !== '' && k.hint !== '' && !k.clipped)
        && deck.kpis.map((k) => k.key).join(',') === 'needs_owner,blocked_total,open_tasks,closed_count,avg_dwell'
        && deck.blocks.map((b) => b.key).join(',') === 'decide,health,fold:groups,fold:load,dispatch'
        && deck.blocks.map((b) => b.title).join(',') === '等你決定,專案健康,需求群組,科室負荷,快速開單'
        // the four scrolling blocks stack top to bottom, 等你決定 and 專案健康 both start inside the visible middle,
        // and 快速開單 is pinned under the scrolling area
        && deck.blocks.slice(0, 4).every((b, i) => b.inScroll && (i === 0 || b.top >= deck.blocks[i - 1].bottom))
        && deck.blocks[0].top >= deck.gridBox.top && deck.blocks[1].top < deck.gridBox.bottom - 60
        && !deck.blocks[4].inScroll && deck.blocks[4].top >= deck.gridBox.bottom - 0.5
        && deck.attnRows >= 1 && deck.attnRows <= 4
        && deck.folds.length === 2 && deck.folds.every((f) => f.expanded === 'false' && f.bodyH === 0 && f.h <= 36)
        && deck.gridH >= 420,
      JSON.stringify({ gridH: deck.gridH, gridScrollH: deck.gridScrollH, gridBox: deck.gridBox, kpis: deck.kpis, blocks: deck.blocks, folds: deck.folds, attnRows: deck.attnRows, attnMore: deck.attnMore }),
    );

    // -- The two fold rows open and close on a click
    const clickInDeck = async (sel) => { // scroll the deck's middle to the control, then press it with the real mouse
      await evaluate(`document.querySelector(${JSON.stringify(sel)})?.scrollIntoView({ block: 'nearest' })`);
      await sleep(120);
      return mouseClickSel(sel);
    };
    const foldClicks = [
      await clickInDeck('#officeView [data-action="deck-fold-groups"]'),
      await clickInDeck('#officeView [data-action="deck-fold-load"]'),
    ];
    await sleep(200);
    const deckUnfolded = await evaluate(DECK_PROBE);
    await auditShell('deck-unfolded');
    await auditWords();
    foldClicks.push(await clickInDeck('#officeView [data-action="deck-fold-load"]'));
    foldClicks.push(await clickInDeck('#officeView [data-action="deck-fold-groups"]'));
    await sleep(200);
    const deckRefolded = await evaluate(DECK_PROBE);
    // 等你決定 lists four rows until its "還有 N 項" is pressed, and folds back to four
    const attnMoreBefore = deck.attnMore;
    const attnExpandClicked = attnMoreBefore ? await clickInDeck('#officeView [data-action="deck-attn-more"]') : false;
    await sleep(200);
    const deckAttnOpen = await evaluate(DECK_PROBE);
    if (attnExpandClicked) await clickInDeck('#officeView [data-action="deck-attn-more"]');
    await sleep(200);
    const deckAttnClosed = await evaluate(DECK_PROBE);
    await evaluate(`document.querySelector('#officeView [data-panel="boss-hud"] .of-exec-grid').scrollTop = 0`);
    check(
      'PR-3C Command Deck fold rows: 需求群組 and 科室負荷 expand on a click (aria-expanded, rows listed) and collapse again; the middle keeps >= 420px',
      foldClicks.every(Boolean) && deckUnfolded.folds.every((f) => f.expanded === 'true' && f.bodyH > 0)
        && deckUnfolded.folds.find((f) => f.key === 'load').rows >= 3 && deckUnfolded.gridH >= 420
        && deckRefolded.folds.every((f) => f.expanded === 'false' && f.bodyH === 0)
        && (!attnMoreBefore || (/^還有 \d+ 項$/.test(attnMoreBefore) && attnExpandClicked && deckAttnOpen.attnRows > 4
          && deckAttnOpen.attnMore === '收合' && deckAttnClosed.attnRows === 4 && deckAttnClosed.attnMore === attnMoreBefore)),
      JSON.stringify({ foldClicks, unfolded: deckUnfolded.folds, gridH: deckUnfolded.gridH, refolded: deckRefolded.folds,
        attn: { before: [deck.attnRows, attnMoreBefore], open: [deckAttnOpen.attnRows, deckAttnOpen.attnMore], closed: [deckAttnClosed.attnRows, deckAttnClosed.attnMore] } }),
    );

    // -- Deck and room drawer share the right edge: opening one folds the other
    const PANELS = `(() => {
      const root = document.querySelector('#officeView .of-root');
      const s = root.getOfficeViewSnapshot();
      const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height }; };
      const d = root.querySelector('.of-drawer');
      const cs = getComputedStyle(d);
      return {
        deckOpen: s.bossHud.open, deckHidden: root.querySelector('[data-panel="boss-hud"]').hidden,
        drawerRoom: s.drawer.roomId, drawerHidden: d.hidden, drawer: box(d), stage: box(root.querySelector('.of-stage-wrap')),
        drawerRadius: cs.borderTopLeftRadius + ' ' + cs.borderBottomLeftRadius, drawerEdge: cs.borderLeftWidth + ' ' + cs.borderLeftStyle,
        sidePanelWidth: s.sidePanelWidth, minimap: box(root.querySelector('.of-minimap-box')),
      };
    })()`;
    await sendKey('e', 'KeyE'); // E with the deck open: the room the Boss stands in
    await waitFor(`${SNAP}.drawer.roomId !== ''`, 3000);
    await sleep(200);
    const drawerOverDeck = await evaluate(PANELS);
    await clickSel('#officeView [data-control="boss-hud"]');
    await waitHud(true);
    await sleep(200);
    const deckOverDrawer = await evaluate(PANELS);
    check(
      'PR-3C deck / drawer mutual exclusion: opening the room drawer folds the deck and opening the deck folds the drawer; the drawer wears the same flush-right shell (380px), starting under the command strip (PR-3D)',
      drawerOverDeck.drawerRoom !== '' && !drawerOverDeck.drawerHidden && !drawerOverDeck.deckOpen && drawerOverDeck.deckHidden
        && near(drawerOverDeck.drawer.right, drawerOverDeck.stage.right, 0.5) && near(drawerOverDeck.drawer.top, drawerOverDeck.stage.top + PANEL_TOP, 0.5)
        && near(drawerOverDeck.drawer.bottom, drawerOverDeck.stage.bottom, 0.5) && near(drawerOverDeck.drawer.w, 380, 0.5)
        && drawerOverDeck.drawerRadius === '0px 0px' && drawerOverDeck.drawerEdge === '2px solid' && drawerOverDeck.sidePanelWidth === 380
        && drawerOverDeck.minimap.right <= drawerOverDeck.drawer.left
        && deckOverDrawer.deckOpen && !deckOverDrawer.deckHidden && deckOverDrawer.drawerRoom === '' && deckOverDrawer.drawerHidden,
      JSON.stringify({ drawerOverDeck, deckOverDrawer }),
    );

    // -- Project health cards: a click flies the camera there and selects the project; the deck stays open, twice in a row
    const deckProjects = await evaluate(`(() => {
      const s = ${SNAP};
      const cards = [...document.querySelectorAll('#officeView [data-panel="boss-hud"] [data-exec-project]')];
      return {
        ids: cards.map((b) => b.dataset.execProject),
        stats: cards.map((b) => b.querySelector('.of-proj-stats')?.textContent || ''),
        withRoom: cards.map((b) => b.dataset.execProject).filter((id) => s.rooms.some((r) => r.kind === 'project' && r.projectId === id)),
      };
    })()`);
    const flyByCard = async (pid) => {
      const sel = `#officeView [data-panel="boss-hud"] [data-exec-project="${pid}"]`;
      await evaluate(`document.querySelector(${JSON.stringify(sel)}).scrollIntoView({ block: 'nearest' })`);
      await sleep(120);
      const clicked = await mouseClickSel(sel);
      const ROOM = `s.rooms.find((r) => r.kind === 'project' && r.projectId === ${JSON.stringify(pid)})`;
      const flown = await waitFor(`(() => {
        const s = ${SNAP};
        const room = ${ROOM};
        return document.querySelector('#officeView .of-root').dataset.selectedRoom === room.id
          && Math.abs(s.camera.zoom - s.seatCamera.targetZoom) < 0.01 && room.screenX > 0 && room.screenX < s.camera.viewW - 420;
      })()`, 6000);
      await sleep(500); // a deck that closed itself after the flight would have done so by now
      return evaluate(`(() => {
        const s = ${SNAP};
        const room = ${ROOM};
        return {
          pid: ${JSON.stringify(pid)}, clicked: ${clicked}, flown: ${flown}, deckOpen: s.bossHud.open,
          deckHidden: document.querySelector('#officeView [data-panel="boss-hud"]').hidden, drawer: s.drawer.roomId,
          selected: document.querySelector('#officeView .of-root').dataset.selectedRoom, roomId: room.id,
          screenX: Math.round(room.screenX), screenY: Math.round(room.screenY), freeW: s.camera.viewW - 420, zoom: s.cameraZoom,
        };
      })()`);
    };
    const flights = [];
    for (const pid of deckProjects.withRoom.slice(0, 2)) flights.push(await flyByCard(pid));
    check(
      'PR-3C project health cards: two clicks in a row fly the camera to each project (centred in the stage the deck leaves free) and select it; the deck never closes and no drawer opens',
      deckProjects.withRoom.length >= 2 && flights.length === 2 && flights[0].roomId !== flights[1].roomId
        && flights.every((f) => f.clicked && f.flown && f.deckOpen && !f.deckHidden && f.drawer === '' && f.selected === f.roomId
          && f.screenX > 0 && f.screenX < f.freeW && f.zoom >= 1.2)
        && deckProjects.stats.length >= 2 && deckProjects.stats.every((t) => /^卡住 \d+ · 進行 \d+ · 未結 \d+$/.test(t)),
      JSON.stringify({ deckProjects, flights }),
    );

    // -- Decision digest: "shown / total" where the total is the unfiltered one, whatever the search or category
    const decisionReadout = () => evaluate(`(() => {
      const deckEl = document.querySelector('#officeView [data-panel="boss-hud"]');
      const s = ${SNAP};
      return {
        digest: deckEl.querySelector('[data-role="decisions-digest"]')?.textContent ?? null,
        summary: deckEl.querySelector('[data-role="decisions-summary"]')?.textContent ?? null,
        badge: deckEl.querySelector('[data-role="decisions-badge"]')?.textContent ?? null,
        cards: deckEl.querySelectorAll('[data-role="decisions-list"] .of-dec-card').length,
        snap: s.bossHud.decisionsSummary, total: s.bossHud.decisionsCount,
      };
    })()`);
    const setDecisionSearch = async (q, wantCards) => {
      await evaluate(`(() => {
        const inp = document.querySelector('#officeView [data-role="decision-search"]');
        inp.value = ${JSON.stringify(q)};
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor(`document.querySelectorAll('#officeView [data-role="decisions-list"] .of-dec-card').length === ${wantCards}`, 4000);
      await sleep(150);
      return decisionReadout();
    };
    await waitFor(`/\\d+ \\/ \\d+/.test(document.querySelector('#officeView [data-role="decisions-digest"]')?.textContent || '')`, 4000);
    const decOverview = await decisionReadout();
    await clickSel('#officeView [data-panel="boss-hud"] [data-boss-tab="decisions"]');
    await waitFor(`document.querySelectorAll('#officeView [data-role="decisions-list"] .of-dec-card').length === 5`, 4000);
    const decAll = await decisionReadout();
    const decSearch = await setDecisionSearch('沙盒', 1);
    const decNone = await setDecisionSearch('沒有這條決策-zz', 0);
    await setDecisionSearch('', 5);
    await clickSel('#officeView [data-panel="boss-hud"] .of-dec-chip[data-dec-category="security"]');
    await waitFor(`document.querySelectorAll('#officeView [data-role="decisions-list"] .of-dec-card').length === 1`, 4000);
    await sleep(150);
    const decCategory = await decisionReadout();
    await clickSel('#officeView [data-panel="boss-hud"] .of-dec-chip[data-dec-category=""]');
    await waitFor(`document.querySelectorAll('#officeView [data-role="decisions-list"] .of-dec-card').length === 5`, 4000);
    await auditShell('deck-decisions');
    await clickSel('#officeView [data-panel="boss-hud"] [data-boss-tab="overview"]');
    await sleep(200);
    const decBack = await decisionReadout();
    check(
      'PR-3C decision digest: the denominator is the unfiltered total under a search, an empty result and a category filter (5 / 5, 1 / 5, 0 / 5, 1 / 5); the tab badge keeps the total',
      decOverview.digest === '決策記憶 5 / 5' && decAll.summary === '顯示 5 / 5 條決策規則' && decAll.badge === '5'
        && decSearch.summary === '顯示 1 / 5 條決策規則' && decSearch.badge === '5' && decSearch.snap === '1 / 5'
        && decNone.summary === '顯示 0 / 5 條決策規則' && decNone.badge === '5' && decNone.total === 5
        && decCategory.summary === '顯示 1 / 5 條決策規則' && decCategory.badge === '5'
        && decBack.digest === '決策記憶 5 / 5',
      JSON.stringify({ decOverview, decAll, decSearch, decNone, decCategory, decBack }),
    );

    // -- Quick dispatch names its destinations after the active office type, not after the pipeline's default rooms
    const stageLabels = () => evaluate(`[...document.querySelectorAll('#officeView [data-panel="boss-hud"] [data-select-field="stage"] .of-cselect-opt-text')].map((n) => n.textContent)`);
    const hqStageLabels = await stageLabels();
    await pickOfficeType('indie-lab');
    await waitFor(`${SNAP}.officeType === 'indie-lab'`, 4000);
    if (!(await evaluate(`${SNAP}.bossHud.open`))) await clickSel('#officeView [data-control="boss-hud"]');
    await waitHud(true);
    await sleep(250);
    const labStageLabels = await stageLabels();
    await pickOfficeType('software-hq');
    await waitFor(`${SNAP}.officeType === 'software-hq'`, 4000);
    check(
      'PR-3C quick dispatch: destination names follow the office type (custom pack 原型設計室 / 實驗工位), no hard-coded default room name',
      hqStageLabels.length === 2 && labStageLabels.length === 2
        && labStageLabels[0] === '送原型設計室（規劃）' && labStageLabels[1] === '直送實驗工位（開發）'
        && hqStageLabels[0] !== labStageLabels[0] && hqStageLabels[1] !== labStageLabels[1]
        && /^送.+（規劃）$/.test(hqStageLabels[0]) && /^直送.+（開發）$/.test(hqStageLabels[1]),
      JSON.stringify({ hqStageLabels, labStageLabels }),
    );
    if (await evaluate(`${SNAP}.bossHud.open`)) await clickSel('#officeView [data-action="close-boss-hud"]');
    await waitHud(false);

    // -- Seat push-in (N3): seated with the deck open, the camera eases in to zoom >= 1.25 with the Boss on the left
    //    third of the stage the deck leaves free -> Screenshot 01
    const SEAT_CAM = `(() => {
      const root = document.querySelector('#officeView .of-root');
      const s = root.getOfficeViewSnapshot();
      const stage = root.querySelector('.of-stage-wrap').getBoundingClientRect();
      const deckEl = root.querySelector('[data-panel="boss-hud"]');
      return {
        phase: s.seatCamera.phase, released: s.seatCamera.released, saved: s.seatCamera.saved, anchorX: s.seatCamera.anchorX,
        zoom: s.camera.zoom, targetZoom: s.seatCamera.targetZoom, camX: s.camera.x, camY: s.camera.y, followBoss: s.camera.followBoss,
        bossX: s.boss.x, bossY: s.boss.y, bossScreenX: s.boss.screenX, bossScreenY: s.boss.screenY, inChair: s.boss.inChair,
        viewW: s.camera.viewW, viewH: s.camera.viewH, freeW: s.camera.viewW - s.sidePanelWidth,
        deckOpen: s.bossHud.open, deckLeft: deckEl.hidden ? null : deckEl.getBoundingClientRect().left - stage.left,
      };
    })()`;
    // PR-3D: the stage is the whole window now, so at the pre-seat zoom the top of the world reaches the top of the
    // view before the camera can centre on the Boss desk; "onto the Boss" means as close as the world edge allows
    const followY = (c) => Math.max(c.bossY, c.viewH / (2 * c.zoom));
    const startSeatTrace = () => evaluate(`(() => {
      const root = document.querySelector('#officeView .of-root');
      const trace = [];
      window.__seatTrace = trace;
      const tick = (t) => {
        if (window.__seatTrace !== trace) return;
        const s = root.getOfficeViewSnapshot();
        trace.push({ t, phase: s.seatCamera.phase, zoom: s.camera.zoom, x: s.camera.x });
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    })()`);
    const stopSeatTrace = () => evaluate(`(() => {
      const trace = window.__seatTrace || [];
      window.__seatTrace = null;
      const firstIn = trace.findIndex((e) => e.phase === 'in');
      const firstHeld = trace.findIndex((e) => e.phase === 'held');
      const inFrames = trace.filter((e) => e.phase === 'in');
      return {
        frames: trace.length, inFrames: inFrames.length,
        pushMs: firstIn >= 0 && firstHeld > firstIn ? Math.round(trace[firstHeld].t - trace[firstIn].t) : null,
        zoomBefore: firstIn > 0 ? trace[firstIn - 1].zoom : (trace[0]?.zoom ?? null),
        zoomAtHeld: firstHeld >= 0 ? trace[firstHeld].zoom : null,
        monotonic: inFrames.every((e, i) => i === 0 || e.zoom >= inFrames[i - 1].zoom - 1e-9),
      };
    })()`);
    const waitSeatPhase = (phase, timeoutMs = 4000) => waitFor(`${SNAP}.seatCamera.phase === '${phase}'`, timeoutMs);
    const waitZoom = (zoom, timeoutMs = 5000) => waitFor(`Math.abs(${SNAP}.camera.zoom - ${zoom}) < 0.004`, timeoutMs);

    await focusCameraWorldAt(902, 420, 1.0);
    await moveMouse(20, 10);
    await startSeatTrace();
    const seatDeskPt = await worldToClient(902, 430);
    await clickCanvasPoint(seatDeskPt.x, seatDeskPt.y);
    const satForPush = await waitSeated(true, 15000);
    await waitHud(true);
    const pushHeld = await waitSeatPhase('held');
    await sleep(120);
    const pushTrace = await stopSeatTrace();
    const pushed = await evaluate(SEAT_CAM);
    await moveMouse(20, 10);
    await sleep(250);
    const shotDeck = await captureShot('01-boss-seated-command-deck.png');
    await auditShell('deck-seated');
    const preSeatZoom = pushed.saved ? pushed.saved.zoom : null;
    check(
      'PR-3C seat push-in: seated with the deck open the camera eases (~320ms, zoom rising monotonically) to zoom >= 1.25 and holds the Boss on the left third of the visible stage, clear of the 420px deck',
      satForPush && pushHeld && pushed.inChair && pushed.deckOpen && pushed.phase === 'held'
        && pushed.zoom >= 1.25 - 1e-6 && near(pushed.bossScreenX, pushed.freeW / 3, 2) && near(pushed.anchorX, pushed.freeW / 3, 0.5)
        && pushed.freeW === pushed.viewW - 420 && pushed.bossScreenX + 60 < pushed.deckLeft
        && pushed.bossScreenY > 80 && pushed.bossScreenY < pushed.viewH - 80
        && pushTrace.inFrames >= 3 && pushTrace.monotonic && pushTrace.pushMs >= 240 && pushTrace.pushMs <= 520
        && preSeatZoom !== null && preSeatZoom < 1.2 && pushed.saved.followBoss === true,
      JSON.stringify({ pushed, pushTrace }),
    );
    check('PR-3C screenshot: saved 01-boss-seated-command-deck.png', existsSync(shotDeck), shotDeck);

    // -- Folding the deck (Boss still seated) hands the camera back: pre-seat zoom, following the Boss again
    await sendKey('Escape', 'Escape');
    await waitHud(false);
    const restoredOnClose = (await waitSeatPhase('idle')) && (await waitZoom(preSeatZoom));
    await sleep(900);
    const afterDeckClose = await evaluate(SEAT_CAM);
    check(
      'PR-3C seat push-in restore (deck closed): camera eases back to the pre-seat zoom and onto the Boss, who stays seated',
      restoredOnClose && afterDeckClose.inChair && !afterDeckClose.deckOpen && afterDeckClose.phase === 'idle'
        && near(afterDeckClose.zoom, preSeatZoom, 0.004) && afterDeckClose.followBoss === true
        && near(afterDeckClose.camX, afterDeckClose.bossX, 2) && near(afterDeckClose.camY, followY(afterDeckClose), 2),
      JSON.stringify({ preSeatZoom, afterDeckClose }),
    );

    // -- From a hand-placed camera (follow off): B pushes in, B again restores that exact zoom and position
    const panBox = await canvasBox();
    await dragCanvas(panBox.x + 640, panBox.y + 300, panBox.x + 560, panBox.y + 250);
    await sleep(900);
    const handPlaced = await evaluate(SEAT_CAM);
    await sendKey('b', 'KeyB');
    await waitHud(true);
    const pushHeldB = await waitSeatPhase('held');
    await sleep(120);
    const pushedB = await evaluate(SEAT_CAM);
    await sendKey('b', 'KeyB');
    await waitHud(false);
    await waitSeatPhase('idle');
    await waitFor(`(() => { const c = ${SNAP}.camera; return Math.abs(c.zoom - ${handPlaced.zoom}) < 0.004 && Math.abs(c.x - ${handPlaced.camX}) < 1.5 && Math.abs(c.y - ${handPlaced.camY}) < 1.5; })()`, 6000);
    const restoredB = await evaluate(SEAT_CAM);
    check(
      'PR-3C seat push-in restore (hand-placed camera): B pushes in on the seated Boss, B again restores the exact pre-push zoom and position with follow still off',
      handPlaced.inChair && handPlaced.followBoss === false && pushHeldB && pushedB.zoom >= 1.25 - 1e-6
        && near(pushedB.bossScreenX, pushedB.freeW / 3, 2)
        && restoredB.phase === 'idle' && restoredB.followBoss === false && near(restoredB.zoom, handPlaced.zoom, 0.004)
        && near(restoredB.camX, handPlaced.camX, 1.5) && near(restoredB.camY, handPlaced.camY, 1.5),
      JSON.stringify({ handPlaced, pushedB, restoredB }),
    );

    // -- prefers-reduced-motion: no tween, the camera is placed directly (both ways)
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await startSeatTrace();
    await sendKey('b', 'KeyB');
    await waitHud(true);
    const heldReduced = await waitSeatPhase('held');
    await sleep(150);
    const reducedTrace = await stopSeatTrace();
    const pushedReduced = await evaluate(SEAT_CAM);
    await sendKey('b', 'KeyB');
    await waitHud(false);
    await waitSeatPhase('idle');
    await sleep(120); // well under the eased restore, which takes about a second
    const restoredReduced = await evaluate(SEAT_CAM);
    await cdp.send('Emulation.setEmulatedMedia', { features: [] });
    check(
      'PR-3C seat push-in under prefers-reduced-motion: no eased frames, the camera jumps straight to the seat pose and straight back',
      heldReduced && reducedTrace.inFrames === 0 && reducedTrace.zoomAtHeld >= 1.25 - 1e-6
        && pushedReduced.zoom === pushedReduced.targetZoom && near(pushedReduced.bossScreenX, pushedReduced.freeW / 3, 2)
        && near(restoredReduced.zoom, handPlaced.zoom, 1e-6) && near(restoredReduced.camX, handPlaced.camX, 0.01)
        && near(restoredReduced.camY, handPlaced.camY, 0.01),
      JSON.stringify({ reducedTrace, pushedReduced, restoredReduced }),
    );

    // -- Standing up with the deck still open (B-opened decks survive the stand-up) also restores the zoom
    await sendKey('b', 'KeyB');
    await waitHud(true);
    await waitSeatPhase('held');
    const stoodFromPush = await standUpWithW();
    const zoomBackOnStand = await waitZoom(handPlaced.zoom);
    const afterStand = await evaluate(SEAT_CAM);
    check(
      'PR-3C seat push-in restore (stand-up): the Boss walks off, the zoom returns to its pre-push value and the camera follows him; the deck he opened with B stays',
      stoodFromPush && zoomBackOnStand && !afterStand.inChair && afterStand.phase === 'idle' && afterStand.deckOpen
        && afterStand.followBoss === true && near(afterStand.zoom, handPlaced.zoom, 0.004),
      JSON.stringify({ afterStand, want: handPlaced.zoom }),
    );
    await sendKey('b', 'KeyB');
    await waitHud(false);

    // -- Status card: docked in the bottom-left corner whatever it is about; one row of three keys
    const pair = await evaluate(`(() => {
      const s = ${SNAP};
      const devs = s.agents.filter((a) => String(a.homeRoomId || '').startsWith('project:dev:') && a.inChair);
      for (const a of devs) {
        for (const b of devs) {
          const dx = Math.abs(a.x - b.x), dy = Math.abs(a.y - b.y);
          if (a.homeRoomId !== b.homeRoomId && dx >= 150 && dx <= 620 && dy <= 320) return { a, b };
        }
      }
      return null;
    })()`);
    await focusCameraWorldAt((pair.a.x + pair.b.x) / 2, (pair.a.y + pair.b.y) / 2, 1.0);
    await moveMouse(20, 10);
    await sleep(300);
    if (!(await evaluate(`${SNAP}.hotkeysOpen`))) await clickSel('#officeView [data-control="hotkeys"]'); // measure against the open hotkey strip
    await sleep(500);
    const CARD_PROBE = `(() => {
      const root = document.querySelector('#officeView .of-root');
      const s = root.getOfficeViewSnapshot();
      const stage = root.querySelector('.of-stage-wrap').getBoundingClientRect();
      const card = root.querySelector('.of-status-card');
      const rel = (el) => { const r = el.getBoundingClientRect(); return { x: r.left - stage.left, y: r.top - stage.top, w: r.width, h: r.height }; };
      const c = rel(card);
      const cs = getComputedStyle(card);
      const agentBox = (id) => {
        const a = s.agents.find((x) => x.id === id);
        if (!a) return null;
        const z = s.camera.zoom;
        const sx = (a.x - s.camera.x) * z + s.camera.viewW / 2;
        const sy = (a.y - s.camera.y) * z + s.camera.viewH / 2;
        return { x: sx - 34 * z, y: sy - 104 * z, w: 68 * z, h: 120 * z, sx: Math.round(sx), sy: Math.round(sy) };
      };
      return {
        visible: s.statusPopover.visible, anchor: s.statusPopover.anchor, agentId: s.statusPopover.agentId, roomId: s.statusPopover.roomId,
        covered: s.statusPopover.covered, placement: s.statusPopover.placement,
        left: Math.round(c.x * 10) / 10, bottomGap: Math.round((stage.height - c.y - c.h) * 10) / 10, w: Math.round(c.w * 10) / 10, h: Math.round(c.h * 10) / 10,
        card: c, position: cs.position, radius: cs.borderTopLeftRadius, title: card.querySelector('.of-rc-title')?.textContent || '',
        buttons: [...card.querySelectorAll('.of-rc-actions > button')].map((b) => ({
          slot: b.dataset.slot, text: b.textContent, action: b.dataset.action, disabled: b.disabled, ...rel(b),
        })),
        fields: card.querySelectorAll('input, textarea, form').length,
        help: rel(root.querySelector('[data-control="hotkeys"]')), hint: rel(root.querySelector('[data-role="hotkeys"]')),
        minimap: rel(root.querySelector('.of-minimap-box')),
        target: s.statusPopover.agentId ? agentBox(s.statusPopover.agentId) : null,
        selectedAgentId: s.selectedAgentId, dialogueOpen: s.botDialogueOpen, pendingTalk: s.pendingTalk,
        boss: { x: s.boss.x, y: s.boss.y, pathLen: s.boss.pathLen },
      };
    })()`;
    const hoverAgent = async (agent) => {
      const pt = await worldToClient(agent.x, agent.y - 40);
      await moveMouse(pt.x, pt.y);
      const shown = await waitFor(`(() => { const p = ${SNAP}.statusPopover; return p.visible && p.agentId === ${JSON.stringify(agent.id)}; })()`, 3000);
      await sleep(150);
      return { shown, pt, card: await evaluate(CARD_PROBE) };
    };
    const hoverA = await hoverAgent(pair.a);
    const hoverB = await hoverAgent(pair.b);
    const dockOk = (c) => c.visible && c.position === 'absolute' && c.placement === 'bottom-left' && c.left === 12 && c.bottomGap === 46
      && c.w === 320 && c.h <= 172 && c.radius === '0px' && !c.covered
      && !rectsHit(c.card, c.help) && !(c.hint.w > 0 && rectsHit(c.card, c.hint)) && !rectsHit(c.card, c.minimap)
      && !!c.target && !rectsHit(c.card, c.target);
    const threeKeys = (c) => c.buttons.length === 3 && c.buttons.map((b) => b.slot).join(',') === 'talk,detail,focus'
      && c.buttons.every((b) => near(b.y, c.buttons[0].y) && b.x >= c.card.x && b.x + b.w <= c.card.x + c.card.w
        && b.y >= c.card.y && b.y + b.h <= c.card.y + c.card.h)
      && c.buttons[0].x < c.buttons[1].x && c.buttons[1].x < c.buttons[2].x;
    check(
      'PR-3C status card dock: hovering two characters far apart shows the same card box in the stage bottom-left corner (left 12, 46px above the bottom, 320 wide), above the ? button and hotkey strip, clear of the minimap and of the character it describes',
      hoverA.shown && hoverB.shown && hoverA.card.anchor === 'hover' && hoverB.card.anchor === 'hover'
        && hoverA.card.agentId === pair.a.id && hoverB.card.agentId === pair.b.id
        && Math.hypot(hoverA.pt.x - hoverB.pt.x, hoverA.pt.y - hoverB.pt.y) >= 140
        && dockOk(hoverA.card) && dockOk(hoverB.card) && hoverA.card.hint.w > 0
        && hoverA.card.left === hoverB.card.left && hoverA.card.bottomGap === hoverB.card.bottomGap && hoverA.card.w === hoverB.card.w,
      JSON.stringify({ a: hoverA.card, b: hoverB.card, ptA: hoverA.pt, ptB: hoverB.pt }),
    );

    // -- One click on a character = select: the card shows the three keys, no dialogue opens, the Boss stays put
    const bossBeforeSelect = (await evaluate(CARD_PROBE)).boss;
    const selPt = await worldToClient(pair.a.x, pair.a.y - 40);
    await clickCanvasPoint(selPt.x, selPt.y);
    const selectedA = await waitFor(`${SNAP}.selectedAgentId === ${JSON.stringify(pair.a.id)}`, 3000);
    await sleep(400);
    const selCard = await evaluate(CARD_PROBE);
    await moveMouse(20, 10); // the selection is sticky: leaving the stage does not drop the card
    await sleep(450);
    const stickyCard = await evaluate(CARD_PROBE);
    await auditShell('card-selected');
    const shotCard = await captureShot('02-bottom-left-fixed-card-action-bar.png');
    check(
      'PR-3C click = select: the docked card shows 交辦 (T) / 詳情 (E) / 對焦 on one row, with no input and no dialogue; the Boss does not move and the card stays after the pointer leaves',
      selectedA && selCard.anchor === 'select' && selCard.agentId === pair.a.id && dockOk(selCard) && threeKeys(selCard)
        && selCard.buttons.map((b) => b.text).join('|') === '交辦 (T)|詳情 (E)|對焦'
        && selCard.buttons.map((b) => b.action).join('|') === 'card-bot-talk|card-open-drawer|card-focus'
        && selCard.buttons.every((b) => !b.disabled) && selCard.fields === 0 && !selCard.dialogueOpen && selCard.pendingTalk === null
        && selCard.boss.pathLen === 0 && Math.hypot(selCard.boss.x - bossBeforeSelect.x, selCard.boss.y - bossBeforeSelect.y) < 1
        && stickyCard.visible && stickyCard.anchor === 'select' && stickyCard.agentId === pair.a.id && dockOk(stickyCard),
      JSON.stringify({ selCard, sticky: { visible: stickyCard.visible, anchor: stickyCard.anchor, agentId: stickyCard.agentId } }),
    );
    check('PR-3C screenshot: saved 02-bottom-left-fixed-card-action-bar.png', existsSync(shotCard), shotCard);

    // -- 對焦: centres the selected character; the card does not move
    await mouseClickSel('#officeView .of-status-card [data-slot="focus"]');
    const FOCUS_STATE = `(() => {
      const s = ${SNAP};
      const a = s.agents.find((x) => x.id === ${JSON.stringify(pair.a.id)});
      const cam = s.camera;
      // the camera centre it should reach: the character itself, held inside the world edge
      const halfW = cam.viewW / 2 / cam.zoom, halfH = cam.viewH / 2 / cam.zoom;
      const wantX = Math.min(Math.max(a.x, halfW), s.worldW - halfW), wantY = Math.min(Math.max(a.y, halfH), s.worldH - halfH);
      return { zoom: cam.zoom, camX: cam.x, camY: cam.y, wantX, wantY, followBoss: cam.followBoss,
        ok: cam.zoom >= 1.25 - 0.004 && Math.abs(cam.x - wantX) < 2 && Math.abs(cam.y - wantY) < 2 };
    })()`;
    const focused = await waitFor(`${FOCUS_STATE}.ok`, 5000);
    const focusState = await evaluate(FOCUS_STATE);
    const focusCard = await evaluate(CARD_PROBE);
    check(
      'PR-3C 對焦: the camera centres on the selected character (as far as the world edge allows) at zoom >= 1.25 while the card stays docked on it',
      focused && focusState.followBoss === false && focusCard.anchor === 'select' && focusCard.agentId === pair.a.id
        && dockOk(focusCard) && threeKeys(focusCard),
      JSON.stringify({ focused, focusState, left: focusCard.left, bottomGap: focusCard.bottomGap, target: focusCard.target }),
    );

    // -- 交辦 from afar: the Boss walks to within 115px of the character first, then the dialogue opens
    const BOT_DIALOGUE = '#officeView [data-panel="bot-dialogue"]';
    const dialogueOpenFor = (id) => `(() => {
      const pop = document.querySelector(${JSON.stringify(BOT_DIALOGUE)});
      return !!pop && !pop.hidden && pop.dataset.botId === ${JSON.stringify(id)} && !!pop.querySelector('[data-role="bot-talk-input"]');
    })()`;
    const talkDistance = () => evaluate(`(() => {
      const s = ${SNAP};
      const a = s.agents.find((x) => x.id === ${JSON.stringify(pair.a.id)});
      return { d: Math.hypot(a.x - s.boss.x, a.y - s.boss.y), bossX: s.boss.x, bossY: s.boss.y, pathLen: s.boss.pathLen, pending: s.pendingTalk, dialogueOpen: s.botDialogueOpen };
    })()`);
    const farBefore = await talkDistance();
    const talkClicked = await mouseClickSel('#officeView .of-status-card [data-slot="talk"]');
    await sleep(250);
    const walkingOver = await talkDistance();
    const walkingLabel = await textOf('#officeView .of-status-card [data-slot="talk"]');
    const openedOnArrival = await waitFor(dialogueOpenFor(pair.a.id), 30000);
    const arrived = await talkDistance();
    check(
      'PR-3C 交辦 from afar: the card button sends the Boss walking (no dialogue yet, button reads 走近中…); the dialogue opens once he is within 115px of the character',
      farBefore.d > 115 && talkClicked && walkingOver.pending?.agentId === pair.a.id && !walkingOver.dialogueOpen
        && walkingOver.pathLen > 0 && walkingLabel === '走近中…'
        && openedOnArrival && arrived.d <= 115 && arrived.pending === null
        && Math.hypot(arrived.bossX - farBefore.bossX, arrived.bossY - farBefore.bossY) > 60,
      JSON.stringify({ farBefore, walkingOver, walkingLabel, arrived }),
    );

    // -- Dialogue: a two-line textarea that grows, its own empty-input message, Enter / Shift+Enter, per-Bot draft
    const DIALOGUE_PROBE = `(() => {
      const pop = document.querySelector(${JSON.stringify(BOT_DIALOGUE)});
      const s = ${SNAP};
      if (!pop || pop.hidden) return { open: false, drafts: s.botDialogueDrafts };
      const inp = pop.querySelector('[data-role="bot-talk-input"]');
      const err = pop.querySelector('[data-role="bot-talk-error"]');
      const hint = pop.querySelector('[data-role="bot-talk-hint"]');
      const form = pop.querySelector('form');
      const stage = document.querySelector('#officeView .of-stage-wrap').getBoundingClientRect();
      const r = pop.getBoundingClientRect();
      const ecs = getComputedStyle(err);
      return {
        open: true, botId: pop.dataset.botId, tag: inp.tagName, rows: inp.rows, placeholder: inp.placeholder,
        required: inp.required || inp.hasAttribute('required'), noValidate: form.noValidate, valid: inp.validity.valid,
        invalidNodes: pop.querySelectorAll(':invalid').length, ariaInvalid: inp.getAttribute('aria-invalid'),
        value: inp.value, lines: inp.value.split('\\n').length,
        clientH: inp.clientHeight, scrollH: inp.scrollHeight, boxH: Math.round(inp.getBoundingClientRect().height),
        hint: hint ? hint.textContent : null, hintPx: hint ? parseFloat(getComputedStyle(hint).fontSize) : 0,
        hintBelowInput: hint ? hint.getBoundingClientRect().top >= inp.getBoundingClientRect().bottom - 0.5 : false,
        errShown: !err.hidden && err.getBoundingClientRect().height > 0, errText: err.textContent,
        errBelowInput: err.getBoundingClientRect().top >= inp.getBoundingClientRect().bottom - 0.5,
        errStyle: { radius: ecs.borderTopLeftRadius, border: ecs.borderTopWidth + ' ' + ecs.borderTopStyle, px: parseFloat(ecs.fontSize) },
        insideStage: r.left >= stage.left && r.right <= stage.right && r.top >= stage.top && r.bottom <= stage.bottom,
        focused: document.activeElement === inp, drafts: s.botDialogueDrafts,
      };
    })()`;
    const shiftEnter = async () => {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 8, text: '\r' });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 8 });
    };
    const plainEnter = async () => {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    };
    const dlgFresh = await evaluate(DIALOGUE_PROBE);
    const postsBeforeEmpty = botTalkResponses.length;
    const emptyClicked = await mouseClickSel(`${BOT_DIALOGUE} [data-action="submit-bot-talk"]`);
    await sleep(250);
    const dlgEmptyClick = await evaluate(DIALOGUE_PROBE);
    await mouseClickSel(`${BOT_DIALOGUE} [data-role="bot-talk-input"]`);
    await plainEnter(); // Enter on an empty box: same message, still nothing sent
    await sleep(250);
    const dlgEmptyEnter = await evaluate(DIALOGUE_PROBE);
    check(
      'PR-3C dialogue input: a 2-row textarea (placeholder 交代任務…) with the key hint as small text under it; an empty send (button or Enter) shows the dialogue\'s own hard-edged message under the input, with no native validation and nothing posted',
      dlgFresh.open && dlgFresh.botId === pair.a.id && dlgFresh.tag === 'TEXTAREA' && dlgFresh.rows === 2 && dlgFresh.placeholder === '交代任務…'
        && dlgFresh.hint === 'Enter 送出 · Shift+Enter 換行' && dlgFresh.hintPx === 11 && dlgFresh.hintBelowInput
        && dlgFresh.value === '' && !dlgFresh.errShown && dlgFresh.focused && dlgFresh.insideStage
        && !dlgFresh.required && dlgFresh.noValidate === true
        && emptyClicked && [dlgEmptyClick, dlgEmptyEnter].every((d) => d.open && d.errShown && d.errText === '請先輸入要交代的任務內容'
          && d.errBelowInput && d.valid === true && d.invalidNodes === 0 && d.ariaInvalid === 'true'
          && d.errStyle.radius === '0px' && d.errStyle.border === '1px solid' && d.errStyle.px === 11)
        && botTalkResponses.length === postsBeforeEmpty,
      JSON.stringify({ dlgFresh, dlgEmptyClick, posts: [postsBeforeEmpty, botTalkResponses.length] }),
    );

    const draftLines = ['第一行：整理本週卡住的項目', '第二行：列出每一項的前置任務', '第三行：週五前回報處理順序'];
    await mouseClickSel(`${BOT_DIALOGUE} [data-role="bot-talk-input"]`);
    for (let i = 0; i < draftLines.length; i += 1) {
      if (i > 0) await shiftEnter();
      await cdp.send('Input.insertText', { text: draftLines[i] });
      await sleep(60);
    }
    await sleep(250);
    const dlgTyped = await evaluate(DIALOGUE_PROBE);
    await moveMouse(20, 10);
    await sleep(200);
    await auditShell('dialogue');
    const shotDialogue = await captureShot('03-bot-dialogue-multiline-draft.png');
    await sendKey('Escape', 'Escape');
    const closedWithDraft = await waitFor(`${SNAP}.botDialogueOpen === false`, 3000);
    const draftKept = await evaluate(DIALOGUE_PROBE);
    await sleep(200);
    await sendKey('t', 'KeyT'); // the character is still selected and the Boss stands next to it: opens at once
    const reopenedAtOnce = await waitFor(dialogueOpenFor(pair.a.id), 1200);
    const reopenTalk = await talkDistance();
    await sleep(200);
    const dlgReopened = await evaluate(DIALOGUE_PROBE);
    check(
      'PR-3C dialogue draft: Shift+Enter breaks the line without sending, three lines are fully visible (the box grew, no inner scroll), and closing then reopening the same Bot restores the text',
      dlgTyped.open && dlgTyped.value === draftLines.join('\n') && dlgTyped.lines === 3 && !dlgTyped.errShown
        && dlgTyped.clientH >= dlgTyped.scrollH && dlgTyped.boxH > dlgFresh.boxH + 10 && dlgTyped.insideStage
        && botTalkResponses.length === postsBeforeEmpty
        && closedWithDraft && draftKept.open === false && draftKept.drafts === 1
        && dlgReopened.open && dlgReopened.botId === pair.a.id && dlgReopened.value === draftLines.join('\n')
        && dlgReopened.clientH >= dlgReopened.scrollH && dlgReopened.boxH === dlgTyped.boxH && dlgReopened.focused,
      JSON.stringify({ typed: { lines: dlgTyped.lines, clientH: dlgTyped.clientH, scrollH: dlgTyped.scrollH, boxH: dlgTyped.boxH, freshBoxH: dlgFresh.boxH }, drafts: draftKept.drafts, reopened: { value: dlgReopened.value, boxH: dlgReopened.boxH } }),
    );
    check('PR-3C screenshot: saved 03-bot-dialogue-multiline-draft.png', existsSync(shotDialogue), shotDialogue);
    check(
      'PR-3C 交辦 within reach: T on the selected character 115px or closer opens the dialogue at once, without walking',
      reopenedAtOnce && reopenTalk.d <= 115 && reopenTalk.pending === null
        && Math.hypot(reopenTalk.bossX - arrived.bossX, reopenTalk.bossY - arrived.bossY) < 1,
      JSON.stringify({ reopenedAtOnce, reopenTalk }),
    );

    // -- Enter sends; the toast offers 查看任務, which opens that task through the host's own detail view
    await mouseClickSel(`${BOT_DIALOGUE} [data-role="bot-talk-input"]`);
    await plainEnter();
    const sentByEnter = await waitFor(`${SNAP}.botDialogueOpen === false`, 6000);
    await waitFor(`!!document.querySelector('#officeView [data-role="floor-toast"] [data-action="toast-open-task"]')`, 4000);
    const toast = await evaluate(`(() => {
      const t = document.querySelector('#officeView [data-role="floor-toast"]');
      const btn = t.querySelector('[data-action="toast-open-task"]');
      const stage = document.querySelector('#officeView .of-stage-wrap').getBoundingClientRect();
      const r = t.getBoundingClientRect();
      return {
        shown: !t.hidden && r.height > 0, text: t.querySelector('.of-floor-toast-text')?.textContent || '',
        button: btn ? btn.textContent : null, pointerEvents: getComputedStyle(t).pointerEvents,
        radius: getComputedStyle(t).borderTopLeftRadius, insideStage: r.left >= stage.left && r.right <= stage.right,
        drafts: ${SNAP}.botDialogueDrafts,
      };
    })()`);
    const toastTaskId = (/（([^）]+)）/.exec(toast.text) || [])[1] || '';
    // The API takes one line: the three lines travel joined by a full-width slash
    let sentMessage = '';
    try { sentMessage = JSON.parse(botTalkBodies[botTalkBodies.length - 1] || '{}').message || ''; } catch { /* keep '' */ }
    const toastClicked = await mouseClickSel('#officeView [data-role="floor-toast"] [data-action="toast-open-task"]');
    const taskOpened = await waitFor(`(() => {
      const d = document.getElementById('drawer');
      return !!d && d.open && (document.getElementById('key')?.textContent || '').includes(${JSON.stringify(toastTaskId)});
    })()`, 6000);
    const toastGone = await evaluate(`document.querySelector('#officeView [data-role="floor-toast"]').hidden === true`);
    await clickSel('#close');
    await waitFor(`document.getElementById('drawer').open === false`, 3000);
    await sleep(200);
    await sendKey('t', 'KeyT');
    await waitFor(dialogueOpenFor(pair.a.id), 2000);
    const dlgAfterSend = await evaluate(DIALOGUE_PROBE);
    await sendKey('Escape', 'Escape');
    await waitFor(`${SNAP}.botDialogueOpen === false`, 3000);
    check(
      'PR-3C dialogue send: Enter posts the three-line briefing (201) and closes the dialogue; the toast carries a 查看任務 button that opens the new task; the draft is cleared',
      sentByEnter && botTalkResponses.length === postsBeforeEmpty + 1 && botTalkResponses[botTalkResponses.length - 1] === 201
        && sentMessage === draftLines.join(' ／ ')
        && toast.shown && toast.button === '查看任務' && toast.pointerEvents === 'auto' && toast.radius === '0px' && toast.insideStage
        && toastTaskId !== '' && toast.drafts === 0 && toastClicked && taskOpened && toastGone
        && dlgAfterSend.open && dlgAfterSend.value === '' && dlgAfterSend.boxH === dlgFresh.boxH,
      JSON.stringify({ toast, toastTaskId, sentMessage, toastClicked, taskOpened, toastGone, posts: botTalkResponses.slice(-2), afterSend: { value: dlgAfterSend.value, boxH: dlgAfterSend.boxH } }),
    );

    // -- Esc drops the selection; a click on the floor drops it too and still walks the Boss
    const selBeforeEsc = await evaluate(`${SNAP}.selectedAgentId`);
    await sendKey('Escape', 'Escape');
    await sleep(250);
    const selAfterEsc = await evaluate(`${SNAP}.selectedAgentId`);
    const reselPt = await worldToClient(pair.a.x, pair.a.y - 40);
    await clickCanvasPoint(reselPt.x, reselPt.y);
    const reselected = await waitFor(`${SNAP}.selectedAgentId === ${JSON.stringify(pair.a.id)}`, 3000);
    const bossAtBot = await evaluate(`(() => { const b = ${SNAP}.boss; return { x: b.x, y: b.y }; })()`);
    const floorPt = await worldToClient(bossAtBot.x + 150, bossAtBot.y);
    await clickCanvasPoint(floorPt.x, floorPt.y);
    await sleep(700);
    const afterFloor = await evaluate(`(() => { const s = ${SNAP}; return { sel: s.selectedAgentId, x: s.boss.x, y: s.boss.y, dialogueOpen: s.botDialogueOpen, anchor: s.statusPopover.anchor }; })()`);
    check(
      'PR-3C selection: Esc clears it, and a single click on the floor clears it too while still walking the Boss there',
      selBeforeEsc === pair.a.id && selAfterEsc === '' && reselected && afterFloor.sel === '' && !afterFloor.dialogueOpen
        && afterFloor.anchor !== 'select' && Math.hypot(afterFloor.x - bossAtBot.x, afterFloor.y - bossAtBot.y) > 20,
      JSON.stringify({ selBeforeEsc, selAfterEsc, reselected, bossAtBot, afterFloor }),
    );
    await waitFor(`${SNAP}.boss.pathLen === 0`, 8000);

    // -- Room drawer: stuck -> moving -> waiting, with a tail line when the list is cut -> Screenshot 04
    await evaluate(`(async () => {
      const csrf = document.querySelector('meta[name=csrf]')?.content || '';
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 1; i <= 8; i += 1) {
        await fetch('/api/studio/dispatch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
          body: JSON.stringify({ request_id: crypto.randomUUID(), project: 'clay', title: '排隊中的補充工作 #' + i, priority: 2, stage: 'dev', wake: false }),
        });
        await pause(150); // same pacing as the seeding at the top of this run
      }
    })()`);
    const CLAY = 'project:dev:clay';
    const clayFull = await waitFor(`(() => {
      const m = ${SNAP}.roomMetrics[${JSON.stringify(CLAY)}] || {};
      return m.blockedCount > 0 && m.activeCount + m.queuedCount + m.blockedCount > 8;
    })()`, 12000);
    await sendKey('f', 'KeyF');
    await sleep(500);
    await moveMouse(20, 10);
    const clayPt = await evaluate(`(() => {
      const s = ${SNAP};
      const pod = s.projectPods.find((p) => p.projectId === 'clay' && p.isPrimary) || s.projectPods.find((p) => p.projectId === 'clay');
      const stage = document.querySelector('#officeView .of-stage').getBoundingClientRect();
      const cam = s.camera;
      return {
        x: stage.left + (pod.podRect.x + pod.podRect.w / 2 - cam.x) * cam.zoom + cam.viewW / 2,
        y: stage.top + (pod.podRect.y + pod.podRect.h / 2 - cam.y) * cam.zoom + cam.viewH / 2,
      };
    })()`);
    await moveMouse(clayPt.x, clayPt.y);
    for (const clickCount of [1, 2]) { // double-click on a desk still opens its room drawer
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: clayPt.x, y: clayPt.y, button: 'left', clickCount });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: clayPt.x, y: clayPt.y, button: 'left', clickCount });
    }
    const clayOpen = await waitFor(`${SNAP}.drawer.roomId === ${JSON.stringify(CLAY)}`, 4000);
    await moveMouse(20, 10);
    await sleep(500);
    const clayList = await evaluate(`(() => {
      const root = document.querySelector('#officeView .of-root');
      const s = root.getOfficeViewSnapshot();
      const d = root.querySelector('.of-drawer');
      const stage = root.querySelector('.of-stage-wrap').getBoundingClientRect();
      const r = d.getBoundingClientRect();
      const m = s.roomMetrics[${JSON.stringify(CLAY)}];
      const list = d.querySelector('.of-mtask-list');
      const rows = [...list.querySelectorAll('.of-mtask-row')];
      const more = list.querySelector('.of-mtask-more');
      return {
        tab: s.drawer.tab, deckOpen: s.bossHud.open, selected: s.selectedAgentId,
        box: { right: stage.right - r.right, top: r.top - stage.top, bottom: stage.bottom - r.bottom, w: r.width },
        badge: d.querySelector('.of-drawer-title-wrap .of-pill')?.textContent || '',
        focusBucket: list.dataset.focusBucket || '',
        rows: rows.map((row) => row.className.replace('of-mtask-row ', '')),
        pills: rows.map((row) => row.querySelector('.of-pill')?.textContent || ''),
        more: more ? more.textContent : null, moreIsLast: more ? list.lastElementChild === more : false,
        morePx: more ? parseFloat(getComputedStyle(more).fontSize) : 0,
        total: m.activeCount + m.queuedCount + m.blockedCount, blocked: m.blockedCount, active: m.activeCount,
        text: d.textContent,
      };
    })()`);
    await auditShell('drawer');
    await auditWords();
    // Frame the list for the screenshot. At 1440x900 the drawer's scrolling area (below the pinned roster) is shorter
    // than eight rows, so this one shot is taken in a taller window where the first 卡住 row and the tail fit together.
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1160, deviceScaleFactor: 1, mobile: false });
    await sleep(350);
    const clayFrame = await evaluate(`(() => {
      const d = document.querySelector('#officeView .of-root .of-drawer');
      const list = d.querySelector('.of-mtask-list');
      const first = list.querySelector('.of-mtask-row');
      const more = list.querySelector('.of-mtask-more');
      const scroller = d.querySelector('.of-drawer-mcards');
      scroller.scrollTop += first.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 44;
      const sr = scroller.getBoundingClientRect();
      const fr = first.getBoundingClientRect();
      const mr = more ? more.getBoundingClientRect() : null;
      return {
        firstVisible: fr.top >= sr.top && fr.bottom <= sr.bottom,
        moreVisible: !!mr && mr.top >= sr.top && mr.bottom <= sr.bottom,
        firstPill: first.querySelector('.of-pill')?.textContent || '', more: more ? more.textContent : null,
        scrollerH: Math.round(sr.height), listH: mr ? Math.round(mr.bottom - fr.top) : null,
      };
    })()`);
    await sleep(150);
    const shotDrawer = await captureShot('04-drawer-blocked-first-zero-radius.png');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(350);
    const bucketRank = { 'is-blocked': 0, 'is-working': 1, 'is-queued': 2 };
    const clayRanks = clayList.rows.map((cls) => bucketRank[cls]);
    const clayMoreN = Number((/^還有 (\d+) 筆$/.exec(clayList.more || '') || [])[1] || 0);
    check(
      'PR-3C room drawer: double-click opens it; the task list reads 卡住 -> 進行 -> 排隊 whatever the room holds, and a list cut at its limit ends with 還有 N 筆 (N = the tasks left out)',
      clayFull && clayOpen && clayList.tab === 'blocked' && clayList.focusBucket === 'blocked' && !clayList.deckOpen
        && near(clayList.box.right, 0, 0.5) && near(clayList.box.top, PANEL_TOP, 0.5) && near(clayList.box.bottom, 0, 0.5) && near(clayList.box.w, 380, 0.5)
        && clayList.rows.length === 8 && clayRanks.every((r, i) => r !== undefined && (i === 0 || r >= clayRanks[i - 1]))
        && clayRanks[0] === 0 && clayRanks.filter((r) => r === 0).length === Math.min(8, clayList.blocked)
        && clayRanks.includes(2) && clayList.pills[0] === '卡住' && clayList.badge === '有卡住'
        && clayMoreN >= 1 && clayMoreN === clayList.total - clayList.rows.length && clayList.moreIsLast && clayList.morePx === 11
        && !/受阻|阻擋/.test(clayList.text),
      JSON.stringify({ ...clayList, text: undefined, clayMoreN }),
    );
    check(
      'PR-3C screenshot: saved 04-drawer-blocked-first-zero-radius.png with the first 卡住 row and the 還有 N 筆 tail both in view',
      existsSync(shotDrawer) && clayFrame.firstVisible && clayFrame.moreVisible,
      JSON.stringify({ shotDrawer, clayFrame }),
    );
    await sendKey('Escape', 'Escape');
    await waitFor(`${SNAP}.drawer.roomId === ''`, 3000);

    // =========================================================================
    // PR-3D. Immersive stage (tt Command Deck): the office owns 100% of the window at 1440x900 and 1280x800; the
    //        site header is the lens deck top-left, the toolbar the command strip top-right, and they never
    //        overlap; side panels, popovers and page notices all start under them; F shows the whole building
    //        at a clearly larger zoom; the palette (strip button or Cmd/Ctrl+K) still reaches new draft and the
    //        theme toggle; every other view gets its header and page layout back untouched
    //        -> Screenshots 01-office-immersive-1440x900-panorama / 02-...-1280x800-night / 03-...-command-deck-open
    // =========================================================================
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: `${srv.url}?view=office` });
    const d3Mounted = await waitFor(`!!document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot?.() && document.body.classList.contains('is-office-view')`, 12000);
    await sleep(900);
    // Starting point: light site theme (earlier sections leave it that way)
    const d3Start = await evaluate(`({ site: document.documentElement.dataset.theme, lighting: ${SNAP}.lightingMode, render: ${SNAP}.renderTheme })`);

    const OFFICE_BOARDS = {
      lens: 'body > header', strip: '#officeView .of-command-strip', lane: '#officeView .of-hud-top',
      stage: '#officeView .of-stage-wrap', root: '#officeView .of-root', canvas: '#officeView .of-canvas',
      minimap: '#officeView .of-minimap-box', help: '#officeView .of-help-btn',
      mark: 'body > header .bh-mark', nav: 'body > header nav', pill: '#livePill',
      themeToggle: '#themeToggle', create: '#create', siteCommand: '#command',
      pipeline: '#officeView [data-control="pipeline"]', scene: '#officeView [data-control="scene"]',
      bossHud: '#officeView [data-control="boss-hud"]', audio: '#officeView [data-control="audio"]',
      palette: '#officeView [data-control="palette"]',
    };
    const officeVerdict = async (vw, vh) => {
      const b = await boxesOf(OFFICE_BOARDS);
      const frame = await pageFrame();
      const extra = await evaluate(`(() => {
        const root = document.querySelector('#officeView .of-root');
        const cs = getComputedStyle(root);
        const lens = document.querySelector('body > header');
        const strip = root.querySelector('.of-command-strip');
        const lane = root.querySelector('.of-hud-top');
        const lr = lens.getBoundingClientRect();
        const sr = strip.getBoundingClientRect();
        // The stretch of the top row between the two boards belongs to the stage: a click there lands on the canvas
        const between = document.elementFromPoint((lr.right + sr.left) / 2, lr.top + lr.height / 2);
        return {
          rootBorder: cs.borderTopWidth, rootShadow: cs.boxShadow,
          navButtons: [...lens.querySelectorAll('nav button')].filter((el) => el.getBoundingClientRect().width > 0).map((el) => el.textContent),
          navSeps: [...lens.querySelectorAll('nav .nav-sep')].filter((el) => el.getBoundingClientRect().height > 0).length,
          pressed: lens.querySelector('nav button[aria-pressed="true"]')?.id || '',
          laneEvents: getComputedStyle(lane).pointerEvents, stripEvents: getComputedStyle(strip).pointerEvents,
          laneBg: getComputedStyle(lane).backgroundColor, stripBg: getComputedStyle(strip).backgroundColor,
          lensBg: getComputedStyle(lens).backgroundColor, lensBlur: getComputedStyle(lens).backdropFilter,
          betweenIsCanvas: !!between && between.classList.contains('of-canvas'),
          paletteLabel: root.querySelector('[data-control="palette"]').textContent,
          siteLabel: document.getElementById('command').textContent,
        };
      })()`);
      const v = {
        lens: b.lens, strip: b.strip, stage: b.stage, minimap: b.minimap, help: b.help, frame, extra,
        // 100%: the stage box is the window box
        fullBleed: b.stage.x === 0 && b.stage.y === 0 && b.stage.w === vw && b.stage.h >= vh - 4 && b.stage.h <= vh
          && b.root.h === b.stage.h && b.canvas.h === b.stage.h && frame.mainPad === '0px'
          && extra.rootBorder === '0px' && extra.rootShadow === 'none',
        noScroll: frame.scroll[0] <= vw && frame.scroll[1] <= vh && frame.scrolled.join(',') === '0,0',
        // Two top boards: in view, strictly apart, zero radius, 2px hard edge, translucent dark, no frosted glass
        boardGap: Math.round((b.strip.x - (b.lens.x + b.lens.w)) * 10) / 10,
        boardsApart: !boxHit(b.lens, b.strip) && b.strip.x > b.lens.x + b.lens.w,
        boardsInView: boxInView(b.lens, vw, vh) && boxInView(b.strip, vw, vh),
        boardsSquare: b.lens.radius === '0px' && b.strip.radius === '0px' && b.lens.border === '2px solid' && b.strip.border === '2px solid'
          && b.lens.position === 'fixed' && /^rgba\(/.test(extra.lensBg) && /^rgba\(/.test(extra.stripBg) && extra.lensBlur === 'none',
        boardsCorner: b.lens.x <= 12 && b.lens.y <= 12 && vw - (b.strip.x + b.strip.w) <= 12 && b.strip.y <= 12 && b.lens.h === b.strip.h,
        // Lens deck: mark + seven views in three groups (two separators) + live pill; new draft, theme toggle and the site palette button are out of it
        lensHolds: b.mark.shown && b.pill.shown && extra.navButtons.length === 7 && extra.navSeps === 2 && extra.pressed === 'navOffice'
          && [b.mark, b.nav, b.pill].every((x) => x.x >= b.lens.x && x.x + x.w <= b.lens.x + b.lens.w),
        lensDrops: !b.themeToggle.shown && !b.create.shown && !b.siteCommand.shown,
        // Command strip: a click-through lane with one board; every control on it takes its own click
        stripHolds: ['pipeline', 'scene', 'bossHud', 'audio', 'palette'].every((k) => b[k].shown && b[k].hit
          && b[k].x >= b.strip.x && b[k].x + b[k].w <= b.strip.x + b.strip.w),
        lane: extra.laneEvents === 'none' && extra.stripEvents === 'auto' && extra.laneBg === 'rgba(0, 0, 0, 0)' && extra.betweenIsCanvas,
        paletteLabel: extra.paletteLabel !== '' && extra.paletteLabel === extra.siteLabel,
        // Bottom corners: "?" left, minimap right, both inside the window and apart
        bottomCorners: b.help.x <= 16 && vh - (b.help.y + b.help.h) <= 16 && vw - (b.minimap.x + b.minimap.w) <= 16
          && vh - (b.minimap.y + b.minimap.h) <= 16 && !boxHit(b.help, b.minimap) && boxInView(b.minimap, vw, vh),
      };
      v.ok = v.fullBleed && v.noScroll && v.boardsApart && v.boardsInView && v.boardsSquare && v.boardsCorner
        && v.lensHolds && v.lensDrops && v.stripHolds && v.lane && v.paletteLabel && v.bottomCorners;
      return v;
    };
    // Whole building in view: the four world corners land inside the window at the zoom F settles on
    const panorama = async () => {
      await sendKey('f', 'KeyF');
      await moveMouse(20, 400);
      const zoom = await settledZoom();
      const corners = await evaluate(`(() => {
        const s = ${SNAP};
        const st = document.querySelector('#officeView .of-stage').getBoundingClientRect();
        const cam = s.camera;
        const at = (wx, wy) => [st.left + (wx - cam.x) * cam.zoom + cam.viewW * 0.5, st.top + (wy - cam.y) * cam.zoom + cam.viewH * 0.5];
        const [l, t] = at(0, 0);
        const [r, btm] = at(s.worldW, s.worldH);
        return { l, t, r, b: btm, viewW: cam.viewW, viewH: cam.viewH, tier: s.screenSpace ? s.screenSpace.zoomTier : undefined };
      })()`);
      return {
        zoom: Math.round(zoom * 1000) / 1000, corners,
        whole: corners.l >= 0 && corners.t >= 0 && corners.r <= corners.viewW && corners.b <= corners.viewH,
      };
    };

    const office1440 = await officeVerdict(1440, 900);
    check(
      'PR-3D office 1440x900: stage is the whole window (>= 896px, no frame, no main padding, no page scroll)',
      d3Mounted && office1440.fullBleed && office1440.noScroll && office1440.stage.h >= 896,
      JSON.stringify({ stage: office1440.stage, frame: office1440.frame, rootBorder: office1440.extra.rootBorder }),
    );
    check(
      'PR-3D office 1440x900 boards: lens deck top-left and command strip top-right are in view, strictly apart, zero radius with a 2px hard edge; the row between them clicks through to the stage',
      office1440.boardsApart && office1440.boardsInView && office1440.boardsSquare && office1440.boardsCorner && office1440.lane && office1440.boardGap >= 6,
      JSON.stringify({ lens: office1440.lens, strip: office1440.strip, boardGap: office1440.boardGap, extra: office1440.extra }),
    );
    check(
      'PR-3D lens deck & command strip contents: mark + six views in three groups + live pill stay, new draft / theme toggle / site palette button leave; the strip holds pipeline, scene, Command Deck, audio and a palette button, each taking its own click',
      office1440.lensHolds && office1440.lensDrops && office1440.stripHolds && office1440.paletteLabel && office1440.bottomCorners,
      JSON.stringify({ nav: office1440.extra.navButtons, pressed: office1440.extra.pressed, paletteLabel: office1440.extra.paletteLabel, help: office1440.help, minimap: office1440.minimap }),
    );
    const pano1440 = await panorama();
    check(
      'PR-3D panorama 1440x900: F fits the whole 2240x1472 building in the window at zoom >= 0.56 (was 0.456 behind the old chrome)',
      pano1440.whole && pano1440.zoom >= 0.56,
      JSON.stringify(pano1440),
    );
    await auditShell('pr3d-immersive');
    await clearToastAndCard();
    await sleep(200);
    const shotPano = await captureShot('01-office-immersive-1440x900-panorama.png');
    check('PR-3D screenshot: saved 01-office-immersive-1440x900-panorama.png', existsSync(shotPano), shotPano);

    // -- Palette from the strip button: lists both commands; running the theme toggle flips the site theme.
    //    Earlier sections leave the lighting pinned, so it is put back on "follow the site theme" first.
    const d3LightingSet = await sceneClick(SCENE_SEL('[data-lighting="system"]'));
    await closeScene();
    const d3Lighting = await evaluate(`({ mode: ${SNAP}.lightingMode, render: ${SNAP}.renderTheme })`);
    const d3PaletteClicked = await mouseClickSel('#officeView [data-control="palette"]');
    const d3PaletteByButton = await waitFor(PALETTE_OPEN, 3000);
    const d3DraftCmd = await paletteFind('草稿');
    const d3ThemeCmd = await paletteFind('主題');
    const d3ThemeRan = await paletteRun(CMD_THEME);
    const d3WentDark = await waitFor("document.documentElement.dataset.theme === 'bauhaus-dark'", 3000);
    const d3PaletteClosed = !(await evaluate(PALETTE_OPEN));
    const d3NightFollows = await waitFor(`${SNAP}.renderTheme === 'dark'`, 3000);
    check(
      'PR-3D palette (strip button): opens the command palette, lists 新增草稿 and 切換淺色／深色主題, and the theme command flips the site theme (the office lighting follows it)',
      d3Start.site === 'bauhaus-light' && d3LightingSet && d3Lighting.mode === 'system' && d3Lighting.render === 'light'
        && d3PaletteClicked && d3PaletteByButton
        && d3DraftCmd.includes(CMD_NEW_DRAFT) && d3ThemeCmd.includes(CMD_THEME) && d3ThemeRan && d3WentDark && d3PaletteClosed && d3NightFollows,
      JSON.stringify({ d3Start, d3Lighting, d3PaletteClicked, d3PaletteByButton, d3DraftCmd, d3ThemeCmd, d3ThemeRan, d3WentDark, d3PaletteClosed, d3NightFollows }),
    );

    // -- 1280x800, night: same guarantees on the smaller target window -> Screenshot 02
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(700);
    const office1280 = await officeVerdict(1280, 800);
    const pano1280 = await panorama();
    check(
      'PR-3D office 1280x800: stage is the whole window (>= 796px, no page scroll) and F still shows the whole building',
      office1280.fullBleed && office1280.noScroll && office1280.stage.h >= 796 && pano1280.whole && pano1280.zoom >= 0.5,
      JSON.stringify({ stage: office1280.stage, frame: office1280.frame, pano1280 }),
    );
    check(
      'PR-3D office 1280x800 boards: lens deck and command strip strictly apart, in view, zero radius; contents and bottom corners intact',
      office1280.ok && office1280.boardGap >= 6,
      JSON.stringify({ lens: office1280.lens, strip: office1280.strip, boardGap: office1280.boardGap, help: office1280.help, minimap: office1280.minimap }),
    );
    await clearToastAndCard();
    await evaluate('document.activeElement && document.activeElement.blur()'); // the palette hands focus back to its button
    await sleep(200);
    const shotNight = await captureShot('02-office-immersive-1280x800-night.png');
    check('PR-3D screenshot: saved 02-office-immersive-1280x800-night.png', existsSync(shotNight), shotNight);

    // -- Scene menu (now under its own button, top-right): 全站 flips the theme back and opens the new-draft dialog
    const d3SceneOpened = await openScene();
    const d3ScenePop = await boxesOf({ pop: '#officeView [data-panel="scene-pop"]', strip: '#officeView .of-command-strip', lens: 'body > header', scene: '#officeView [data-control="scene"]', stage: '#officeView .of-stage-wrap' });
    const d3ThemeFromScene = await sceneClick(SCENE_SEL('[data-control="site-theme"]'));
    const d3BackLight = await waitFor("document.documentElement.dataset.theme === 'bauhaus-light'", 3000);
    const d3SceneStays = await evaluate(SCENE_OPEN);
    const d3DraftFromScene = await sceneClick(SCENE_SEL('[data-control="new-draft"]'));
    const d3NewDialog = await waitFor("document.getElementById('new').open === true", 3000);
    const d3SceneFolded = !(await evaluate(SCENE_OPEN));
    await evaluate("document.getElementById('new').close()");
    check(
      'PR-3D Scene menu: opens below the command strip without covering either board or its own button; 全站 switches the site theme (menu stays) and opens the new-draft dialog (menu folds)',
      d3SceneOpened && d3ScenePop.pop.y >= d3ScenePop.strip.y + d3ScenePop.strip.h && !boxHit(d3ScenePop.pop, d3ScenePop.strip)
        && !boxHit(d3ScenePop.pop, d3ScenePop.lens) && d3ScenePop.scene.hit && boxInView(d3ScenePop.pop, 1280, 800)
        && 1280 - (d3ScenePop.pop.x + d3ScenePop.pop.w) <= 12
        && d3ThemeFromScene && d3BackLight && d3SceneStays && d3DraftFromScene && d3NewDialog && d3SceneFolded,
      JSON.stringify({ d3SceneOpened, d3ScenePop, d3ThemeFromScene, d3BackLight, d3SceneStays, d3DraftFromScene, d3NewDialog, d3SceneFolded }),
    );

    // -- Cmd+K and Ctrl+K: both chords open the palette in the game view; 新增草稿 opens the new-draft dialog
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(500);
    await sendPaletteChord(4);
    const d3PaletteByMeta = await waitFor(PALETTE_OPEN, 3000);
    await paletteFind('新增');
    const d3DraftRan = await paletteRun(CMD_NEW_DRAFT);
    const d3DraftDialog = await waitFor("document.getElementById('new').open === true && !document.getElementById('palette').open", 3000);
    await evaluate("document.getElementById('new').close()");
    await sendPaletteChord(2);
    const d3PaletteByCtrl = await waitFor(PALETTE_OPEN, 3000);
    await closePalette();
    const d3BossStill = await evaluate(`(() => { const b = ${SNAP}.boss; return { inChair: b.inChair, pathLen: b.pathLen }; })()`);
    check(
      'PR-3D palette (keyboard): Cmd+K and Ctrl+K open it in the office view; 新增草稿 opens the new-draft dialog; typing in the palette never moves the Boss',
      d3PaletteByMeta && d3DraftRan && d3DraftDialog && d3PaletteByCtrl && d3BossStill.inChair && d3BossStill.pathLen === 0,
      JSON.stringify({ d3PaletteByMeta, d3DraftRan, d3DraftDialog, d3PaletteByCtrl, d3BossStill }),
    );

    // -- Room drawer (380px): starts under the command strip; the Scene menu then docks left, under the lens deck
    await sendKey('f', 'KeyF');
    await sleep(700);
    const d3RoomPt = await evaluate(`(() => {
      const s = ${SNAP};
      const pod = s.projectPods.find((p) => p.isPrimary) || s.projectPods[0];
      const st = document.querySelector('#officeView .of-stage').getBoundingClientRect();
      const cam = s.camera;
      return {
        project: pod.projectId,
        x: st.left + (pod.podRect.x + pod.podRect.w / 2 - cam.x) * cam.zoom + cam.viewW * 0.5,
        y: st.top + (pod.podRect.y + pod.podRect.h / 2 - cam.y) * cam.zoom + cam.viewH * 0.5,
      };
    })()`);
    await moveMouse(d3RoomPt.x, d3RoomPt.y);
    await sleep(60);
    for (const clickCount of [1, 2]) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: d3RoomPt.x, y: d3RoomPt.y, button: 'left', clickCount });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: d3RoomPt.x, y: d3RoomPt.y, button: 'left', clickCount });
      await sleep(60);
    }
    const d3DrawerOpen = await waitFor(`${SNAP}.drawer.roomId !== ''`, 4000);
    await sleep(350);
    const TOP_BUTTONS = { scene: '#officeView [data-control="scene"]', bossHud: '#officeView [data-control="boss-hud"]', audio: '#officeView [data-control="audio"]', palette: '#officeView [data-control="palette"]' };
    const d3Drawer = await boxesOf({ panel: '#officeView .of-drawer', strip: '#officeView .of-command-strip', lens: 'body > header', minimap: '#officeView .of-minimap-box', ...TOP_BUTTONS });
    await openScene();
    const d3SceneLeft = await boxesOf({ pop: '#officeView [data-panel="scene-pop"]', panel: '#officeView .of-drawer', strip: '#officeView .of-command-strip', lens: 'body > header', scene: '#officeView [data-control="scene"]' });
    // The "new build" pill hangs under the lens deck, right where a left-docked popover opens: the popover steps down
    await evaluate("document.getElementById('assetUpdatePill').hidden = false");
    await sleep(150);
    const d3PillVsPop = await boxesOf({ pill: '#assetUpdatePill', pop: '#officeView [data-panel="scene-pop"]', lens: 'body > header' });
    await evaluate("document.getElementById('assetUpdatePill').hidden = true");
    await closeScene();
    const panelClear = (p) => p.panel.shown && p.panel.y >= p.strip.y + p.strip.h && !boxHit(p.panel, p.strip) && !boxHit(p.panel, p.lens)
      && near(p.panel.x + p.panel.w, 1440, 0.5) && near(p.panel.y + p.panel.h, 900, 0.5)
      && ['scene', 'bossHud', 'audio', 'palette'].every((k) => p[k].hit) && p.minimap.x + p.minimap.w <= p.panel.x;
    check(
      'PR-3D room drawer: its top edge sits below the command strip (no overlap with either board), every strip button stays clickable, the minimap steps aside; the Scene menu docks left under the lens deck without touching the drawer, and steps down for the update pill when that shows',
      d3DrawerOpen && panelClear(d3Drawer) && near(d3Drawer.panel.w, 380, 0.5)
        && d3SceneLeft.pop.shown && d3SceneLeft.pop.y >= d3SceneLeft.lens.y + d3SceneLeft.lens.h && !boxHit(d3SceneLeft.pop, d3SceneLeft.lens)
        && !boxHit(d3SceneLeft.pop, d3SceneLeft.strip) && !boxHit(d3SceneLeft.pop, d3SceneLeft.panel) && d3SceneLeft.scene.hit
        && d3PillVsPop.pill.shown && d3PillVsPop.pill.hit && !boxHit(d3PillVsPop.pill, d3PillVsPop.pop) && !boxHit(d3PillVsPop.pill, d3PillVsPop.lens)
        && d3PillVsPop.pop.y >= d3PillVsPop.pill.y + d3PillVsPop.pill.h && boxInView(d3PillVsPop.pop, 1440, 900),
      JSON.stringify({ project: d3RoomPt.project, d3DrawerOpen, d3Drawer, d3SceneLeft, d3PillVsPop }),
    );
    await sendKey('Escape', 'Escape');
    await waitFor(`${SNAP}.drawer.roomId === ''`, 3000);

    // -- Command Deck (420px) with a selected character: deck under the strip, status card bottom-left -> Screenshot 03
    await waitFor(`${SNAP}.boss.pathLen === 0`, 8000);
    await sendKey('b', 'KeyB');
    const d3DeckOpen = await waitHud(true);
    await sleep(500);
    await sendKey('f', 'KeyF');
    await sleep(900);
    const d3Agent = await evaluate(`(() => {
      const s = ${SNAP};
      // A seated project worker in the left half, the one furthest up: well clear of the bottom-left dock (the card
      // steps aside for a character standing under it)
      const a = s.agents.filter((x) => String(x.homeRoomId || '').startsWith('project:') && x.inChair && x.x < s.worldW * 0.45)
        .sort((p, q) => p.y - q.y)[0];
      return a ? { id: a.id, x: a.x, y: a.y } : null;
    })()`);
    const d3AgentPt = await worldToClient(d3Agent.x, d3Agent.y - 40);
    await clickCanvasPoint(d3AgentPt.x, d3AgentPt.y);
    const d3Selected = await waitFor(`${SNAP}.selectedAgentId === ${JSON.stringify(d3Agent.id)}`, 3000);
    await moveMouse(20, 400);
    await sleep(700);
    const d3DeckKept = await evaluate(`${SNAP}.bossHud.open === true`);
    const d3Deck = await boxesOf({ panel: '#officeView .of-boss-hud', strip: '#officeView .of-command-strip', lens: 'body > header', minimap: '#officeView .of-minimap-box',
      card: '#officeView .of-status-card', help: '#officeView .of-help-btn', ...TOP_BUTTONS });
    const d3DeckBody = await evaluate(`(() => {
      const deck = document.querySelector('#officeView .of-boss-hud');
      const body = deck.querySelector('.of-exec-scroll');
      return { h: Math.round(body.getBoundingClientRect().height), pressed: document.querySelector('#officeView [data-control="boss-hud"]').getAttribute('aria-pressed') };
    })()`);
    await auditShell('pr3d-deck');
    const shotDeck3d = await captureShot('03-office-immersive-command-deck-open.png');
    check(
      'PR-3D Command Deck: its top edge sits below the command strip (no overlap with either board), 420px flush right down to the stage bottom with >= 420px of scrolling middle, every strip button stays clickable, the minimap steps aside; selecting a character keeps it open',
      d3DeckOpen && d3DeckKept && panelClear(d3Deck) && near(d3Deck.panel.w, 420, 0.5) && d3DeckBody.pressed === 'true' && d3DeckBody.h >= 420,
      JSON.stringify({ d3Deck, d3DeckBody }),
    );
    check(
      'PR-3D bottom-left with the deck open: the status card of the selected character is docked bottom-left, inside the stage, clear of the "?" button, the minimap and the deck',
      d3Selected && d3Deck.card.shown && d3Deck.card.x <= 16 && boxInView(d3Deck.card, 1440, 900)
        && !boxHit(d3Deck.card, d3Deck.help) && !boxHit(d3Deck.card, d3Deck.minimap) && !boxHit(d3Deck.card, d3Deck.panel)
        && !boxHit(d3Deck.card, d3Deck.lens) && d3Deck.help.hit,
      JSON.stringify({ d3Agent, d3Selected, card: d3Deck.card, help: d3Deck.help, minimap: d3Deck.minimap }),
    );
    check('PR-3D screenshot: saved 03-office-immersive-command-deck-open.png', existsSync(shotDeck3d), shotDeck3d);

    // -- Page notices: the disconnect banner, the "new build" pill and the page toast float over the stage, clear of
    //    both boards and of the open deck, each on top at its own centre; the stage keeps its full height
    const d3Notices = await evaluate(`(() => {
      const banner = document.getElementById('liveBanner');
      const kept = { bannerHidden: banner.hidden, bannerNodes: [...banner.childNodes] };
      const text = document.createElement('span');
      text.textContent = '即時連線中斷 12 秒，正在重新連線';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = '立即重連';
      banner.replaceChildren(text, retry);
      banner.hidden = false;
      const pill = document.getElementById('assetUpdatePill');
      const pillWasHidden = pill.hidden;
      pill.hidden = false;
      const toast = document.getElementById('toast');
      const toastWas = toast.textContent;
      toast.textContent = '已建立草稿 demo-1';
      const probe = (el) => {
        const r = el.getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { x: r.left, y: r.top, w: r.width, h: r.height, radius: getComputedStyle(el).borderRadius, position: getComputedStyle(el).position,
          hit: !!top && (top === el || el.contains(top)) };
      };
      const out = {
        banner: probe(banner), pill: probe(pill), toast: probe(toast),
        stageH: document.querySelector('#officeView .of-stage-wrap').getBoundingClientRect().height,
        scrollH: document.documentElement.scrollHeight,
        demoTop: getComputedStyle(document.querySelector('#officeView .of-demo-bar')).top,
      };
      banner.replaceChildren(...kept.bannerNodes);
      banner.hidden = kept.bannerHidden;
      pill.hidden = pillWasHidden;
      toast.textContent = toastWas;
      return out;
    })()`);
    const noticeClear = (n) => n.w > 0 && n.h > 0 && n.hit && boxInView(n, 1440, 900) && n.position === 'fixed' && n.radius === '0px'
      && !boxHit(n, d3Deck.lens) && !boxHit(n, d3Deck.strip) && !boxHit(n, d3Deck.panel);
    check(
      'PR-3D page notices: #liveBanner, #assetUpdatePill and #toast are visible over the stage, clear of the lens deck, the command strip and the open Command Deck; none takes a row from the stage, and the demo caption steps down under the banner',
      noticeClear(d3Notices.banner) && noticeClear(d3Notices.pill) && noticeClear(d3Notices.toast)
        && !boxHit(d3Notices.banner, d3Notices.pill) && !boxHit(d3Notices.banner, d3Notices.toast) && !boxHit(d3Notices.pill, d3Notices.toast)
        && !boxHit(d3Notices.toast, d3Deck.minimap) && !boxHit(d3Notices.toast, d3Deck.card)
        && d3Notices.stageH === 900 && d3Notices.scrollH <= 900 && parseFloat(d3Notices.demoTop) >= d3Notices.banner.y + d3Notices.banner.h,
      JSON.stringify(d3Notices),
    );
    await sendKey('b', 'KeyB');
    await waitHud(false);

    // -- Leaving the game view: 總覽 and 列表 get the full-width in-flow header back, with all of its buttons
    const SITE_CHROME = `(() => {
      const header = document.querySelector('body > header');
      const hs = getComputedStyle(header);
      const hr = header.getBoundingClientRect();
      const ms = getComputedStyle(document.querySelector('main'));
      const shown = (id) => { const r = document.getElementById(id).getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.left >= hr.left && r.right <= hr.right; };
      return {
        bodyClass: document.body.className, bodyOverflow: getComputedStyle(document.body).overflowY, bodyDisplay: getComputedStyle(document.body).display,
        position: hs.position, x: hr.left, y: hr.top, w: hr.width, h: Math.round(hr.height * 10) / 10, innerW: innerWidth,
        padding: hs.paddingTop + ' ' + hs.paddingLeft, borderBottom: hs.borderBottomWidth, borderTop: hs.borderTopWidth, boxShadow: hs.boxShadow,
        background: hs.backgroundColor, rail: getComputedStyle(document.documentElement).getPropertyValue('--bg-rail').trim(),
        h1: getComputedStyle(header.querySelector('h1')).fontSize, navFont: getComputedStyle(header.querySelector('nav button')).fontSize,
        navPad: getComputedStyle(header.querySelector('nav button')).paddingLeft,
        buttons: { themeToggle: shown('themeToggle'), command: shown('command'), create: shown('create'), livePill: shown('livePill') },
        commandPosition: getComputedStyle(document.getElementById('command')).position,
        mainPadding: ms.padding, mainMaxWidth: ms.maxWidth,
        pressed: header.querySelector('nav button[aria-pressed="true"]')?.id || '',
      };
    })()`;
    const hexToRgb = (hex) => { const n = parseInt(hex.replace('#', ''), 16); return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`; };
    const chromeRestored = (c, pressedId) => !/is-(office|rpg)-view/.test(c.bodyClass) && c.bodyOverflow === 'visible' && c.bodyDisplay === 'block'
      && c.position === 'static' && c.x === 0 && c.y === 0 && c.w === c.innerW && c.h >= 48
      && c.padding === '10px 60px' && c.borderBottom === '2px' && c.borderTop === '0px' && c.boxShadow === 'none'
      && c.background === hexToRgb(c.rail) && c.h1 === '20px' && c.navFont === '15px' && c.navPad === '12px'
      && c.buttons.themeToggle && c.buttons.command && c.buttons.create && c.buttons.livePill && c.commandPosition === 'static'
      && c.mainPadding === '16px 24px 36px' && c.mainMaxWidth === '1368px' && c.pressed === pressedId;
    await clickSel('#navDashboard');
    const d3DashShown = await waitFor("!document.getElementById('dashboardView').hidden && !document.body.classList.contains('is-office-view')", 5000);
    await sleep(400);
    const d3DashChrome = await evaluate(SITE_CHROME);
    await clickSel('#list');
    const d3ListShown = await waitFor("!document.getElementById('work').hidden && document.getElementById('dashboardView').hidden", 5000);
    await sleep(400);
    const d3ListChrome = await evaluate(SITE_CHROME);
    const d3OfficeGone = await evaluate("!document.querySelector('#officeView .of-root') && document.getElementById('officeView').hidden");
    check(
      'PR-3D other views untouched: back on 總覽 and 列表 the header is the full-width in-flow rail again (static, 10px padding, 2px bottom rule, 20px wordmark, 15px views) with theme toggle, palette and new-draft buttons, and main keeps its 1368px column and padding',
      d3DashShown && d3ListShown && d3OfficeGone && chromeRestored(d3DashChrome, 'navDashboard') && chromeRestored(d3ListChrome, 'list'),
      JSON.stringify({ d3DashChrome, d3ListChrome }),
    );
    // Back in the office for the closing scans
    await clickSel('#navOffice');
    await waitFor(`!!document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot?.()`, 12000);
    await sleep(600);

    // =========================================================================
    // PR-5a. One product across the views: the office remembers its scene for the tab (Boss position, zoom, floor,
    //        follow) and degrades to the default seat when the memory is unusable; the project in the URL travels
    //        with every tab switch and takes the camera on entering the office; the command palette gains the
    //        office verbs while the office is mounted; a task panel lives in the URL (?task=) so Back closes it and
    //        a deep link opens it; over a night office and over the guild the panel wears the dark shell
    //        -> 4 more screenshots (01-header-3groups-list .. 04-rpg-dark-task-drawer)
    // =========================================================================
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const UX_READY = `!!document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot && ${SNAP}.rooms.some((r) => r.kind === 'project')`;
    const UX_GONE = "!document.querySelector('#officeView .of-root') && document.getElementById('officeView').hidden";
    const UX_SCENE_KEY = 'tt.office.scene.v1';
    const UX_TOAST_GONE = "document.querySelector('#officeView [data-role=\"floor-toast\"]')?.hidden !== false";
    const UX_TASK_PANEL = "document.getElementById('drawer').open === true";
    const uxStored = () => evaluate(`(() => {
      const raw = sessionStorage.getItem('${UX_SCENE_KEY}');
      if (raw === null) return null;
      try { return JSON.parse(raw); } catch { return 'unreadable'; }
    })()`);
    const uxStore = (value) => evaluate(`sessionStorage.setItem('${UX_SCENE_KEY}', ${JSON.stringify(typeof value === 'string' ? value : JSON.stringify(value))})`);
    const uxState = () => evaluate(`(() => {
      const s = ${SNAP};
      return {
        x: s.boss.x, y: s.boss.y, inChair: s.boss.inChair, phase: s.boss.interactPhase, station: s.boss.interactStationId,
        zoom: s.seatCamera.targetZoom, follow: s.camera.followBoss, floor: s.floorIndex, floors: s.totalFloors,
        scene: s.scene, search: location.search,
      };
    })()`);
    const uxBlur = () => evaluate('(() => { const a = document.activeElement; if (a && a !== document.body && a.blur) a.blur(); return true; })()');
    const uxEnter = async (sel = '#navOffice') => {
      await clickSel(sel);
      const ok = await waitFor(UX_READY, 12000);
      await sleep(600);
      return ok;
    };
    const uxLeave = async (sel = '#list') => {
      await clickSel(sel);
      return waitFor(UX_GONE, 6000);
    };
    const uxBoot = async (query) => {
      await cdp.send('Page.navigate', { url: `${srv.url}${query}` });
      const ok = await waitFor(UX_READY, 12000);
      await sleep(700);
      return ok;
    };
    const UX_BOSS_IDLE = `(() => { const b = ${SNAP}.boss; return b.pathLen === 0 && b.interactPhase === 'NONE' && !b.inChair; })()`;
    // Holds one movement key after another until the Boss has really gone somewhere (which way is free depends on
    // where he stands, so every direction gets a turn)
    const uxWalk = async (from, minDist = 40) => {
      await uxBlur();
      for (const [k, c] of [['s', 'KeyS'], ['a', 'KeyA'], ['d', 'KeyD'], ['w', 'KeyW']]) {
        await sendKey(k, c, 900);
        await waitFor(UX_BOSS_IDLE, 5000);
        const now = await uxState();
        if (Math.hypot(now.x - from.x, now.y - from.y) >= minDist) return now;
      }
      return uxState();
    };
    const uxDist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    // Is the stage really being painted? Two animation frames must arrive and the last frame must have drawn the Boss
    const uxProbes = [];
    const uxPainting = async (label) => {
      const probe = await evaluate(`new Promise((resolve) => {
        let done = false;
        const t0 = performance.now();
        requestAnimationFrame(() => requestAnimationFrame(() => {
          done = true;
          const root = document.querySelector('#officeView .of-root');
          resolve({ raf: true, ms: Math.round(performance.now() - t0), hidden: document.hidden, sprite: root ? !!root.getOfficeViewSnapshot().frame.bossSprite : null });
        }));
        setTimeout(() => { if (!done) resolve({ raf: false, hidden: document.hidden, vis: document.visibilityState, focus: document.hasFocus() }); }, 2000);
      })`);
      uxProbes.push({ label, ...probe });
      return probe;
    };
    // Esc for a native <dialog>: the browser only closes it on a key event that carries the virtual key code.
    // (No nativeVirtualKeyCode: 27 is not Escape in the host's native table, and headless Chrome answered that
    // event by putting the page in the background, which stops every animation frame after it.)
    const uxEscDialog = async () => {
      const ev = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 };
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...ev });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...ev });
    };
    const uxSeatedAtDesk = (st) => st.inChair && st.phase === 'PERFORMING' && st.station === 'boss_desk';
    // The lighting is switched the way PR-5a adds it: the 切日夜 verb in the command palette
    const uxLighting = async (mode) => {
      for (let i = 0; i < 3 && (await evaluate(`${SNAP}.lightingMode`)) !== mode; i += 1) {
        await uxBlur();
        await sendPaletteChord(4);
        await waitFor(PALETTE_OPEN, 3000);
        const verb = (await paletteFind('切日夜')).find((label) => label.startsWith('切日夜（'));
        if (!verb || !(await paletteRun(verb))) return false;
        await waitFor(`!(${PALETTE_OPEN})`, 3000);
        await sleep(200);
      }
      await waitFor(UX_TOAST_GONE, 8000);
      return (await evaluate(`${SNAP}.lightingMode`)) === mode;
    };
    // Colours of the task panel as the browser painted them (0 = black, 1 = white; null = transparent)
    const UX_PANEL_LOOK = `(() => {
      const lum = (c) => {
        const m = /rgba?\\(([^)]+)\\)/.exec(c);
        if (!m) return null;
        const p = m[1].split(',').map(Number);
        if (p.length === 4 && p[3] === 0) return null;
        return Math.round(((0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]) / 255) * 1000) / 1000;
      };
      const d = document.getElementById('drawer');
      const cs = getComputedStyle(d);
      const look = (el) => (el ? { bg: lum(getComputedStyle(el).backgroundColor), fg: lum(getComputedStyle(el).color) } : null);
      const r = d.getBoundingClientRect();
      return {
        open: d.open, shell: d.dataset.shell || '', bg: lum(cs.backgroundColor), fg: lum(cs.color),
        title: look(document.getElementById('title')), key: document.getElementById('key').textContent,
        cards: [...d.querySelectorAll('#detail [data-drawer-card], #detail .card, #detail section')].slice(0, 8).map(look),
        body: look(document.getElementById('body')), tabs: look(document.getElementById('details')),
        inView: r.width > 300 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5,
        search: location.search,
      };
    })()`;
    const uxDarkPanel = (p) => p.open && p.shell === 'dark' && p.bg !== null && p.bg < 0.2 && p.fg > 0.7 && p.title.fg > 0.7 && p.inView
      && p.cards.every((c) => c.bg === null || c.bg < 0.3) && p.cards.every((c) => c.fg > 0.55);

    // -- 5a-1. Scene memory (U5-2): walk away from the desk, zoom in, leave for the list, come back
    const uxBooted = await uxBoot('?view=office');
    const uxLightBefore = await evaluate(`${SNAP}.lightingMode`);
    const uxSeat = await uxState();
    await uxWalk(uxSeat);
    await sendKey('+', 'Equal');
    await sleep(150);
    await sendKey('+', 'Equal');
    await sleep(900);
    const uxWalked = await uxState();
    const uxLeft = await uxLeave('#list');
    const uxSaved = await uxStored();
    const uxCameBack = await uxEnter();
    const uxRestored = await uxState();
    const uxUsedOnce = await uxStored();
    const uxMovedOn = await uxWalk(uxRestored, 24);
    await uxPainting('scene-memory');
    check(
      'PR-5a scene memory: leaving the office stores the standing Boss (x, y), the zoom, the floor and the follow flag in sessionStorage',
      uxBooted && uxSeatedAtDesk(uxSeat) && uxSeat.scene.restored === false
        && !uxWalked.inChair && uxWalked.phase === 'NONE' && uxDist(uxWalked, uxSeat) >= 40 && uxWalked.zoom > uxSeat.zoom + 0.1 && uxWalked.follow === true
        && uxLeft && !!uxSaved && uxSaved.v === 1 && near(uxSaved.x, uxWalked.x, 0.01) && near(uxSaved.y, uxWalked.y, 0.01)
        && near(uxSaved.zoom, uxWalked.zoom, 0.001) && uxSaved.floor === uxWalked.floor && uxSaved.follow === true
        && uxSaved.seated === false && uxSaved.settled === true,
      JSON.stringify({ seat: uxSeat, walked: uxWalked, saved: uxSaved }),
    );
    check(
      'PR-5a scene memory: back in the office the Boss stands where he was left, at the same zoom, floor and follow; the stored scene is used once; he walks on from there',
      uxCameBack && uxRestored.scene.restored === true && uxRestored.scene.bossStanding === true
        && uxDist(uxRestored, uxWalked) < 2 && !uxRestored.inChair && uxRestored.phase === 'NONE'
        && near(uxRestored.zoom, uxWalked.zoom, 0.02) && uxRestored.follow === uxWalked.follow && uxRestored.floor === uxWalked.floor
        && uxUsedOnce === null && uxDist(uxMovedOn, uxRestored) >= 24,
      JSON.stringify({ walked: uxWalked, restored: uxRestored, usedOnce: uxUsedOnce, movedOn: { x: uxMovedOn.x, y: uxMovedOn.y } }),
    );

    // A remembered point he cannot stand on (inside the outer wall): the zoom comes back, the Boss takes his seat
    await uxLeave('#list');
    const uxWall = { v: 1, x: 3, y: 3, facing: 'down', seated: false, settled: true, zoom: 1.5, follow: true, cx: 3, cy: 3, floor: 0, deck: false, deckAuto: false };
    await uxStore(uxWall);
    await uxEnter();
    const uxFromWall = await uxState();
    const uxWallWalk = await uxWalk(uxFromWall, 24);
    // Unreadable entry, and a floor this office does not have: an ordinary boot
    await uxLeave('#list');
    await uxStore('{oops');
    await uxEnter();
    const uxFromGarbage = await uxState();
    const uxGarbageCleared = await uxStored();
    await uxLeave('#list');
    await uxStore({ ...uxWall, x: uxWalked.x, y: uxWalked.y, floor: 9 });
    await uxEnter();
    const uxFromBadFloor = await uxState();
    check(
      'PR-5a scene memory fallback: a point inside a wall puts the Boss back on his default seat (never in the wall) with the remembered zoom, and he can walk away',
      uxFromWall.scene.restored === true && uxFromWall.scene.bossStanding === false && uxSeatedAtDesk(uxFromWall)
        && uxDist(uxFromWall, uxSeat) < 2 && near(uxFromWall.zoom, 1.5, 0.02) && uxDist(uxWallWalk, uxFromWall) >= 24 && !uxWallWalk.inChair,
      JSON.stringify({ fromWall: uxFromWall, walked: { x: uxWallWalk.x, y: uxWallWalk.y } }),
    );
    check(
      'PR-5a scene memory fallback: an unreadable entry or a floor that does not exist is dropped and the office boots as usual (Boss seated, first floor)',
      uxFromGarbage.scene.restored === false && uxSeatedAtDesk(uxFromGarbage) && uxDist(uxFromGarbage, uxSeat) < 2 && uxGarbageCleared === null
        && uxFromBadFloor.scene.restored === false && uxSeatedAtDesk(uxFromBadFloor) && uxFromBadFloor.floor === 0,
      JSON.stringify({ garbage: uxFromGarbage.scene, cleared: uxGarbageCleared, badFloor: { scene: uxFromBadFloor.scene, floor: uxFromBadFloor.floor } }),
    );

    // -- 5a-2. Project context (U5-1): the project in the URL follows every tab switch and takes the office camera
    const uxProjects = await evaluate(`${SNAP}.rooms.filter((r) => r.kind === 'project' && r.projectId).map((r) => r.projectId)`);
    const uxA = uxProjects.includes('clay') ? 'clay' : uxProjects[0];
    const uxB = uxProjects.includes('nova') ? 'nova' : uxProjects.find((p) => p !== uxA);
    const uxOnProject = (pid) => `(() => {
      const s = ${SNAP};
      const room = s.rooms.find((r) => r.kind === 'project' && r.projectId === ${JSON.stringify(pid)});
      if (!room) return false;
      const cam = s.camera;
      return s.scene.focusProject === ${JSON.stringify(pid)} && cam.followBoss === false && cam.zoom >= 1.2
        && room.screenX > cam.viewW * 0.25 && room.screenX < cam.viewW * 0.75
        && room.screenY > cam.viewH * 0.2 && room.screenY < cam.viewH * 0.8;
    })()`;
    // A standing, followed Boss is what the tab remembers when the office is left here
    const uxStand = await uxWalk(await uxState());
    await uxLeave('#list');
    await cdp.send('Page.navigate', { url: `${srv.url}?view=list&project=${uxA}&state=blocked` });
    const uxListDrill = await waitFor(`document.getElementById('drillText').textContent.includes(${JSON.stringify(uxA)}) && !document.getElementById('drill').hidden`, 8000);
    await uxEnter();
    const uxFlew = await waitFor(uxOnProject(uxA), 6000);
    const uxCarried = await uxState();
    await uxBlur();
    await sendKey(' ', 'Space');
    await sleep(2600);
    const uxFollowing = await uxState();
    await uxLeave('#board');
    const uxBoardSearch = await evaluate('location.search');
    await clickSel('#navStudio');
    await waitFor("!document.getElementById('studioView').hidden", 6000);
    const uxStudioSearch = await evaluate('location.search');
    await uxEnter();
    const uxFlewAgain = await waitFor(uxOnProject(uxA), 6000);
    const uxDeepLinked = (await uxBoot(`?view=office&project=${uxB}`)) && (await waitFor(uxOnProject(uxB), 6000));
    const uxDeepSearch = await evaluate('location.search');
    await uxPainting('project-carry');
    check(
      'PR-5a project carry: 列表 -> 辦公室 keeps ?project= (the other filters go), and the camera flies to that project pod instead of the remembered camera while the Boss is restored where he stood',
      uxProjects.length >= 2 && !!uxB && uxListDrill && uxCarried.search === `?view=office&project=${uxA}` && uxFlew
        && uxCarried.scene.restored === true && uxCarried.scene.bossStanding === true && uxDist(uxCarried, uxStand) < 2 && uxCarried.follow === false,
      JSON.stringify({ projects: uxProjects, carried: uxCarried, stand: { x: uxStand.x, y: uxStand.y } }),
    );
    check(
      'PR-5a project carry: Space hands the camera back to the Boss and live refreshes do not pull it to the project again; 看板 / 實況 keep the project; returning or deep-linking ?view=office&project= flies there',
      uxFollowing.follow === true && uxFollowing.scene.focusProject === uxA
        && uxBoardSearch === `?view=board&project=${uxA}` && uxStudioSearch === `?view=studio&project=${uxA}`
        && uxFlewAgain && uxDeepLinked && uxDeepSearch === `?view=office&project=${uxB}`,
      JSON.stringify({ following: { follow: uxFollowing.follow, scene: uxFollowing.scene }, uxBoardSearch, uxStudioSearch, uxFlewAgain, uxDeepLinked, uxDeepSearch }),
    );

    // -- 5a-3. Office verbs in the command palette (U5-4), listed and run in a night office
    const uxNight = await uxLighting('night');
    const uxVerbs = await evaluate(`(() => {
      const s = ${SNAP};
      return { verbs: s.commandVerbs, floors: s.totalFloors, agents: s.agents.map((a) => a.label), mode: s.lightingMode };
    })()`);
    await uxBlur();
    await sendPaletteChord(4);
    const uxPaletteOpen = await waitFor(PALETTE_OPEN, 3000);
    const uxListed = await evaluate(`(() => {
      const find = document.getElementById('find');
      find.value = '';
      find.dispatchEvent(new Event('input', { bubbles: true }));
      const list = document.getElementById('commands');
      return {
        shell: document.getElementById('palette').dataset.shell || '',
        entries: [...list.querySelectorAll('button')].map((b) => ({ text: b.textContent, group: b.dataset.group || '' })),
        scrolls: getComputedStyle(list).overflowY, fits: list.getBoundingClientRect().bottom <= innerHeight,
      };
    })()`);
    await sleep(300);
    const shotVerbs = await captureShot('02-office-cmdk-verbs.png');
    const uxGoto = uxVerbs.verbs.filter((v) => v.startsWith('前往 '));
    const uxTalk = uxVerbs.verbs.filter((v) => v.startsWith('派工給 '));
    const uxOfficeEntries = uxListed.entries.filter((e) => e.group === '辦公室').map((e) => e.text);
    check(
      'PR-5a palette verbs: in the office the palette lists 前往 <project> for every pod, 派工給 <Bot> for every Bot on the floor, one 切日夜, and 切樓層 only when there is more than one floor, ahead of the site commands',
      uxNight && uxPaletteOpen && uxGoto.length === uxProjects.length && uxTalk.length >= 1
        && uxTalk.every((v) => uxVerbs.agents.includes(v.slice('派工給 '.length)))
        && uxVerbs.verbs.filter((v) => v.startsWith('切日夜（')).join('|') === '切日夜（夜間 → 日間）'
        && uxVerbs.verbs.filter((v) => v.startsWith('切樓層')).length === (uxVerbs.floors > 1 ? 1 : 0)
        && uxVerbs.verbs.length === uxGoto.length + uxTalk.length + 1 + (uxVerbs.floors > 1 ? 1 : 0)
        && uxOfficeEntries.join('|') === uxVerbs.verbs.join('|')
        && uxListed.entries.slice(0, uxVerbs.verbs.length).every((e) => e.group === '辦公室')
        && uxListed.entries.some((e) => e.text === CMD_NEW_DRAFT && e.group === '')
        && uxListed.shell === 'dark' && uxListed.scrolls === 'auto' && uxListed.fits,
      JSON.stringify({ floors: uxVerbs.floors, goto: uxGoto, talk: uxTalk.length, shell: uxListed.shell, total: uxListed.entries.length, fits: uxListed.fits }),
    );
    check('PR-5a screenshot: saved 02-office-cmdk-verbs.png', existsSync(shotVerbs), shotVerbs);

    // 前往: the camera follows the Boss first, so the fly is the verb's doing
    await closePalette();
    await uxBlur();
    await sendKey(' ', 'Space');
    await sleep(700);
    const uxDepthBefore = await evaluate('history.length');
    await sendPaletteChord(4);
    await waitFor(PALETTE_OPEN, 3000);
    const uxGotoFound = await paletteFind('前往');
    const uxGotoTarget = uxGoto.find((v) => v !== `前往 ${uxB}`) || uxGoto[0];
    const uxGotoRan = await paletteRun(uxGotoTarget);
    await waitFor(`!(${PALETTE_OPEN})`, 3000);
    await waitFor(`${SNAP}.camera.followBoss === false`, 3000);
    const uxGotoPid = await evaluate(`${SNAP}.scene.focusProject`);
    const uxGotoFlew = await waitFor(uxOnProject(uxGotoPid), 6000);
    const uxGotoUrl = await evaluate('({ search: location.search, depth: history.length })');
    // 派工給: the briefing dialogue of that Bot
    await sendPaletteChord(4);
    await waitFor(PALETTE_OPEN, 3000);
    await paletteFind('派工給');
    const uxTalkRan = await paletteRun(uxTalk[0]);
    const uxTalkOpen = await waitFor(`${SNAP}.botDialogueOpen === true`, 4000);
    const uxTalkBot = await evaluate(`(() => { const s = ${SNAP}; return s.agents.find((a) => a.id === s.selectedAgentId)?.label || ''; })()`);
    await sendKey('Escape', 'Escape');
    const uxTalkClosed = await waitFor(`${SNAP}.botDialogueOpen === false`, 3000);
    await uxBlur();
    // 切日夜: night -> day, and the verb now names the next step
    await sendPaletteChord(4);
    await waitFor(PALETTE_OPEN, 3000);
    await paletteFind('切日夜');
    const uxLightRan = await paletteRun('切日夜（夜間 → 日間）');
    const uxWentDay = await waitFor(`${SNAP}.lightingMode === 'day' && document.querySelector('#officeView .of-root').dataset.ofTheme === 'day'`, 4000);
    const uxNextLabel = await evaluate(`${SNAP}.commandVerbs.find((v) => v.startsWith('切日夜（'))`);
    check(
      'PR-5a palette verbs: 前往 flies the camera to that project and writes it to the URL without a new history entry; 派工給 opens that Bot\'s briefing; 切日夜 steps the lighting and the verb names the next step',
      uxGotoFound.includes(uxGotoTarget) && uxGotoRan && !!uxGotoPid && uxGotoFlew
        && uxGotoUrl.search === `?view=office&project=${uxGotoPid}` && uxGotoUrl.depth === uxDepthBefore
        && uxTalkRan && uxTalkOpen && `派工給 ${uxTalkBot}` === uxTalk[0] && uxTalkClosed
        && uxLightRan && uxWentDay && uxNextLabel === '切日夜（日間 → 跟隨主題）',
      JSON.stringify({ uxGotoTarget, uxGotoPid, uxGotoFlew, uxGotoUrl, uxDepthBefore, talk: uxTalk[0], uxTalkBot, uxTalkOpen, uxWentDay, uxNextLabel }),
    );

    // -- 5a-3b. Keys (U5-3): `/` and N work in the office; Space only follows; leaving takes the verbs away
    await waitFor(UX_TOAST_GONE, 8000);
    await uxBlur();
    const uxKeyBoss = await uxState();
    await sendKey('/', 'Slash');
    const uxSlashPalette = await waitFor(PALETTE_OPEN, 3000);
    await closePalette();
    await uxBlur();
    await sendKey('n', 'KeyN');
    const uxNewDialog = await waitFor("document.getElementById('new').open === true", 3000);
    const uxNewShell = await evaluate("document.getElementById('new').dataset.shell || ''");
    await evaluate("document.getElementById('new').close()");
    await uxBlur();
    const uxKeyBossAfter = await uxState();
    await uxLeave('#list');
    await sleep(300);
    await uxBlur();
    await sendPaletteChord(4);
    await waitFor(PALETTE_OPEN, 3000);
    const uxListPalette = await evaluate(`[...document.querySelectorAll('#commands button')].map((b) => ({ text: b.textContent, group: b.dataset.group || '' }))`);
    await closePalette();
    await uxBlur();
    await sendKey('/', 'Slash');
    const uxSlashSearch = await waitFor("document.activeElement?.id === 'search' && document.getElementById('palette').open === false", 3000);
    await uxBlur();
    const uxListSearch = await evaluate('location.search');
    await uxEnter();
    const uxVerbsBack = await evaluate(`${SNAP}.commandVerbs.length`);
    await uxPainting('verbs');
    check(
      'PR-5a keys: in the office `/` opens the palette and N the new-draft dialog (light shell under day lighting) without moving the Boss; on the list `/` still focuses the search box',
      uxSlashPalette && uxNewDialog && uxNewShell === '' && uxDist(uxKeyBossAfter, uxKeyBoss) < 1 && uxSlashSearch,
      JSON.stringify({ uxSlashPalette, uxNewDialog, uxNewShell, uxSlashSearch }),
    );
    check(
      'PR-5a palette verbs: they leave with the office (none on the list, which keeps the carried project) and are back on return',
      uxListPalette.length > 0 && uxListPalette.every((e) => e.group === '' && !/^(派工給 |切日夜|切樓層)/.test(e.text))
        && !uxListPalette.some((e) => uxGoto.includes(e.text)) && uxListSearch === `?view=list&project=${uxGotoPid}`
        && uxVerbsBack === uxVerbs.verbs.length,
      JSON.stringify({ listEntries: uxListPalette.length, uxListSearch, uxVerbsBack }),
    );

    // -- 5a-4. Task panel in the URL (U5-8) and its dark shell (U5-6)
    const uxTask = await evaluate(`fetch('/api/tasks').then((r) => r.json()).then((d) => (d.tasks.find((t) => t.project === ${JSON.stringify(uxA)} && t.state !== 'closed') || d.tasks[0]).id)`);
    await uxLighting('night');
    // Deep link into a night office
    const uxDeepBoot = await uxBoot(`?view=office&task=${encodeURIComponent(uxTask)}`);
    const uxDeepOpen = await waitFor(`${UX_TASK_PANEL} && document.getElementById('key').textContent.includes(${JSON.stringify(uxTask)})`, 8000);
    await sleep(500);
    const uxDeepLook = await evaluate(UX_PANEL_LOOK);
    const uxDeepOffice = await evaluate(`(() => { const s = ${SNAP}; return { theme: document.querySelector('#officeView .of-root').dataset.ofTheme, immersive: document.body.classList.contains('is-office-view'), rooms: s.rooms.length }; })()`);
    const shotOfficePanel = await captureShot('03-office-dark-task-drawer.png');
    await clickSel('#models');
    await waitFor("!document.getElementById('routing').hidden", 4000);
    await sleep(300);
    const uxModelsLook = await evaluate(`(() => { const p = ${UX_PANEL_LOOK}; const el = document.getElementById('routing'); return { ...p, routingFg: getComputedStyle(el).color }; })()`);
    await clickSel('#draft');
    await waitFor("!document.getElementById('editor').hidden", 4000);
    await sleep(300);
    const uxEditorLook = await evaluate(UX_PANEL_LOOK);
    await clickSel('#details');
    await waitFor("!document.getElementById('detail').hidden", 4000);
    const uxDeepDepth = await evaluate('history.length');
    await clickSel('#close');
    const uxDeepClosed = await waitFor(`!(${UX_TASK_PANEL}) && location.search === '?view=office'`, 4000);
    const uxDeepAfter = await evaluate(`({ depth: history.length, mounted: ${UX_READY} })`);
    await uxPainting('deep-link-closed');
    check(
      'PR-5a deep link: ?view=office&task=<id> opens the office and the task panel on it; over the night office the panel is dark (dark surface, light text, cards and editor included)',
      uxDeepBoot && uxDeepOpen && uxDeepLook.search === `?view=office&task=${encodeURIComponent(uxTask)}` && uxDeepOffice.theme === 'night' && uxDeepOffice.immersive
        && uxDarkPanel(uxDeepLook) && uxDarkPanel(uxModelsLook) && uxDarkPanel(uxEditorLook)
        && uxEditorLook.body.bg !== null && uxEditorLook.body.bg < 0.3 && uxEditorLook.body.fg > 0.7,
      JSON.stringify({ url: uxDeepLook.search, look: uxDeepLook, editor: uxEditorLook.body, office: uxDeepOffice }),
    );
    check('PR-5a screenshot: saved 03-office-dark-task-drawer.png (night office, URL carries task=)', existsSync(shotOfficePanel) && /[?&]task=/.test(uxDeepLook.search), `${shotOfficePanel} @ ${uxDeepLook.search}`);
    check(
      'PR-5a deep link: closing the panel takes task= out of the URL in place (no new history entry) and the office stays mounted',
      uxDeepClosed && uxDeepAfter.depth === uxDeepDepth && uxDeepAfter.mounted,
      JSON.stringify({ uxDeepClosed, uxDeepDepth, uxDeepAfter }),
    );

    // Opened from inside the office (a task row of the project drawer), then closed with the browser's Back
    await uxBlur();
    await sendKey('f', 'KeyF');
    await sleep(500);
    await moveMouse(20, 10);
    const uxPodPt = await evaluate(`(() => {
      const s = ${SNAP};
      const pod = s.projectPods.find((p) => p.projectId === ${JSON.stringify(uxA)} && p.isPrimary) || s.projectPods.find((p) => p.projectId === ${JSON.stringify(uxA)});
      const stage = document.querySelector('#officeView .of-stage').getBoundingClientRect();
      const cam = s.camera;
      return {
        x: stage.left + (pod.podRect.x + pod.podRect.w / 2 - cam.x) * cam.zoom + cam.viewW / 2,
        y: stage.top + (pod.podRect.y + pod.podRect.h / 2 - cam.y) * cam.zoom + cam.viewH / 2,
      };
    })()`);
    await moveMouse(uxPodPt.x, uxPodPt.y);
    for (const clickCount of [1, 2]) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: uxPodPt.x, y: uxPodPt.y, button: 'left', clickCount });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: uxPodPt.x, y: uxPodPt.y, button: 'left', clickCount });
    }
    const uxRoomOpen = await waitFor(`${SNAP}.drawer.roomId !== '' && !!document.querySelector('#officeView .of-drawer .of-mtask-row[data-task-id]')`, 5000);
    await moveMouse(20, 10);
    await sleep(400);
    const uxRow = await evaluate(`(() => {
      const root = document.querySelector('#officeView .of-root');
      root.__uxSameOffice = true;
      const row = [...root.querySelectorAll('.of-drawer .of-mtask-row[data-task-id]')].find((r) => [...r.querySelectorAll('button')].some((b) => b.textContent === '詳情'));
      const s = root.getOfficeViewSnapshot();
      return { taskId: row?.dataset.taskId || '', room: s.drawer.roomId, cam: s.camera, depth: history.length };
    })()`);
    const uxRowClicked = await evaluate(`(() => {
      const row = document.querySelector('#officeView .of-drawer .of-mtask-row[data-task-id=${JSON.stringify(uxRow.taskId)}]');
      const btn = row && [...row.querySelectorAll('button')].find((b) => b.textContent === '詳情');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    const uxInAppOpen = await waitFor(`${UX_TASK_PANEL} && document.getElementById('key').textContent.includes(${JSON.stringify(uxRow.taskId)})`, 6000);
    const uxInApp = await evaluate(`({ search: location.search, depth: history.length, shell: document.getElementById('drawer').dataset.shell || '' })`);
    await evaluate('history.back()');
    const uxBackClosed = await waitFor(`!(${UX_TASK_PANEL}) && location.search === '?view=office'`, 4000);
    await sleep(300);
    const uxAfterBack = await evaluate(`(() => {
      const root = document.querySelector('#officeView .of-root');
      const s = root.getOfficeViewSnapshot();
      return { same: root.__uxSameOffice === true, room: s.drawer.roomId, cam: s.camera, immersive: document.body.classList.contains('is-office-view'), depth: history.length };
    })()`);
    await uxPainting('after-back');
    await evaluate('history.forward()');
    const uxForwardOpen = await waitFor(`${UX_TASK_PANEL} && location.search === ${JSON.stringify(`?view=office&task=${encodeURIComponent(uxRow.taskId)}`)}`, 6000);
    await uxEscDialog();
    const uxEscClosed = await waitFor(`!(${UX_TASK_PANEL}) && location.search === '?view=office'`, 4000);
    await uxPainting('after-esc');
    check(
      'PR-5a task URL: a task opened from the office writes ?task= as one history entry; browser Back closes the panel and leaves the same office (not rebuilt: same room drawer, same camera); Forward reopens it and Esc closes it again',
      uxRoomOpen && uxRow.taskId !== '' && uxRowClicked && uxInAppOpen
        && uxInApp.search === `?view=office&task=${encodeURIComponent(uxRow.taskId)}` && uxInApp.depth === uxRow.depth + 1 && uxInApp.shell === 'dark'
        && uxBackClosed && uxAfterBack.same && uxAfterBack.immersive && uxAfterBack.room === uxRow.room
        && near(uxAfterBack.cam.x, uxRow.cam.x, 2) && near(uxAfterBack.cam.y, uxRow.cam.y, 2) && near(uxAfterBack.cam.zoom, uxRow.cam.zoom, 0.01)
        && uxForwardOpen && uxEscClosed,
      JSON.stringify({ uxRow, uxInApp, uxBackClosed, uxAfterBack, uxForwardOpen, uxEscClosed }),
    );

    // Day lighting on a light site: the same panel keeps the paper shell
    await sendKey('Escape', 'Escape');
    await waitFor(`${SNAP}.drawer.roomId === ''`, 3000);
    const uxSite = await evaluate("document.documentElement.dataset.theme || ''");
    const uxDay = await uxLighting('day');
    await cdp.send('Page.navigate', { url: `${srv.url}?view=office&task=${encodeURIComponent(uxTask)}` });
    await waitFor(`${UX_READY} && ${UX_TASK_PANEL}`, 12000);
    await sleep(400);
    const uxDayLook = await evaluate(UX_PANEL_LOOK);
    await clickSel('#close');
    await waitFor(`!(${UX_TASK_PANEL})`, 4000);
    await uxPainting('day-panel-closed');
    check(
      'PR-5a dark shell scope: under day lighting the task panel carries no dark shell and follows the site theme',
      uxDay && uxDayLook.open && uxDayLook.shell === '' && (uxSite === 'bauhaus-dark' ? uxDayLook.bg < 0.2 : uxDayLook.bg > 0.8 && uxDayLook.fg < 0.3),
      JSON.stringify({ uxSite, shell: uxDayLook.shell, bg: uxDayLook.bg, fg: uxDayLook.fg }),
    );

    // The guild is always a dark stage
    await cdp.send('Page.navigate', { url: `${srv.url}?view=rpg&task=${encodeURIComponent(uxTask)}` });
    const uxRpgOpen = await waitFor(`!!document.querySelector('#rpgView .rpg-root') && document.body.classList.contains('is-rpg-view') && ${UX_TASK_PANEL} && document.getElementById('key').textContent.includes(${JSON.stringify(uxTask)})`, 15000);
    await sleep(900);
    const uxRpgLook = await evaluate(UX_PANEL_LOOK);
    const shotRpgPanel = await captureShot('04-rpg-dark-task-drawer.png');
    await clickSel('#close');
    const uxRpgClosed = await waitFor(`!(${UX_TASK_PANEL}) && location.search === '?view=rpg' && !!document.querySelector('#rpgView .rpg-root')`, 4000);
    check(
      'PR-5a deep link: ?view=rpg&task=<id> opens the guild with the task panel in the dark shell; closing it leaves ?view=rpg and the guild mounted',
      uxRpgOpen && uxDarkPanel(uxRpgLook) && uxRpgLook.search === `?view=rpg&task=${encodeURIComponent(uxTask)}` && uxRpgClosed,
      JSON.stringify({ look: uxRpgLook, uxRpgClosed }),
    );
    check('PR-5a screenshot: saved 04-rpg-dark-task-drawer.png', existsSync(shotRpgPanel), shotRpgPanel);

    // The list: three nav groups, the drafts chip, a light panel
    await cdp.send('Page.navigate', { url: `${srv.url}?view=list&task=${encodeURIComponent(uxTask)}` });
    const uxListOpen = await waitFor(`${UX_TASK_PANEL} && !!document.getElementById('draftsChip')`, 10000);
    const uxListLook = await evaluate(UX_PANEL_LOOK);
    await clickSel('#close');
    await waitFor(`!(${UX_TASK_PANEL}) && location.search === '?view=list'`, 4000);
    await sleep(400);
    const uxHeader = await evaluate(`fetch('/api/tasks').then((r) => r.json()).then((d) => {
      const nav = document.querySelector('header nav');
      const chip = document.getElementById('draftsChip');
      const row = chip.closest('.chips');
      return {
        shape: [...nav.children].map((n) => (n.tagName === 'BUTTON' ? n.textContent : n.className === 'nav-sep' ? '|' : '?')).join(','),
        seps: [...nav.querySelectorAll('.nav-sep')].map((n) => { const r = n.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; }),
        current: [...nav.querySelectorAll('button[aria-current="page"]')].map((b) => b.id),
        chipFirst: row.querySelector('button') === chip && row.querySelector('span').textContent === '狀態',
        chipLabel: chip.firstChild.textContent, chipCount: chip.dataset.count, badge: chip.querySelector('.chip-count')?.textContent ?? null,
        drafts: d.tasks.filter((t) => t.state === 'draft').length,
      };
    })`);
    const shotHeader = await captureShot('01-header-3groups-list.png');
    check(
      'PR-5a nav and drafts: the top bar is 總覽・趨勢報表 | 實況・辦公室・魔導公會 | 列表・看板 with two hairline separators; 草稿 is the first status chip and its badge is the number of drafts; the list keeps the light panel',
      uxListOpen && uxListLook.shell === '' && uxHeader.shape === '總覽,趨勢報表,|,實況,辦公室,魔導公會,|,列表,看板'
        && uxHeader.seps.length === 2 && uxHeader.seps.every(([w, h]) => w === 1 && h >= 12) && uxHeader.current.join(',') === 'list'
        && uxHeader.chipFirst && uxHeader.chipLabel === '草稿' && uxHeader.chipCount === String(uxHeader.drafts)
        && uxHeader.badge === (uxHeader.drafts > 0 ? String(uxHeader.drafts) : null),
      JSON.stringify({ header: uxHeader, listShell: uxListLook.shell }),
    );
    check('PR-5a screenshot: saved 01-header-3groups-list.png', existsSync(shotHeader), shotHeader);

    // Hand the office back the way this section found it: stored lighting, no remembered scene, a plain boot
    await uxBoot('?view=office');
    const uxLightRestored = await uxLighting(uxLightBefore);
    await evaluate(`sessionStorage.removeItem('${UX_SCENE_KEY}')`);
    await uxBoot('?view=office');
    const uxHandBack = await uxPainting('hand-back');
    check('PR-5a hand-back: lighting is back to what it was, the office boots plainly for the closing scans, and the stage kept painting through the whole section (never hidden, frames arriving at every stop)',
      uxLightRestored && uxSeatedAtDesk(await uxState()) && (await evaluate('location.search')) === '?view=office'
        && uxHandBack.raf === true && uxHandBack.sprite === true && uxProbes.every((p) => p.raf === true && p.hidden === false),
      JSON.stringify({ uxLightBefore, probes: uxProbes }));

    // =========================================================================
    // PR-3E. Default-Boss art kit in the real page: the 36 delivered files are served byte-for-byte; the Default Boss
    //        is one person standing, walking in four directions and seated (review with the deck open, a ~0.8s stamp
    //        on dispatch, think / rock with it closed); special characters keep their own sheets; the Boss desk inbox
    //        tray shows empty / docs / alert in day and night art at one fixed rect. Runs last: it rewrites the
    //        dashboard summary on the wire, changes the Boss avatar and adds tasks.
    // =========================================================================
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const blurActive = () => evaluate('(() => { const a = document.activeElement; if (a && a !== document.body && a.blur) a.blur(); return true; })()');
    await blurActive();
    for (let i = 0; i < 3; i += 1) {
      await sendKey('Escape', 'Escape');
      await sleep(120);
    }

    const DECK = '#officeView [data-panel="boss-hud"]';
    const DECK_RELOAD = `${DECK} button[title="重新整理指令台"]`;
    // The Boss look is changed the way a user changes it: Scene menu -> 老闆造型 -> pick cards / swatches -> 儲存造型.
    // (The office reads its preferences when the view opens, so a bare POST would not show until the next visit.)
    const AVATAR_POP = '#officeView [data-panel="avatar-pop"]';
    const AVATAR_OPEN = `document.querySelector('${AVATAR_POP}')?.hidden === false`;
    const clickInAvatarPop = (pick) => evaluate(`(() => {
      const pop = document.querySelector('${AVATAR_POP}');
      const pick = ${JSON.stringify(pick)};
      const el = pick.startsWith('text:')
        ? [...pop.querySelectorAll('button')].find((b) => b.textContent === pick.slice(5))
        : pop.querySelector(pick);
      if (!el) return false;
      el.click();
      return true;
    })()`);
    const saveBossLook = async (picks) => {
      await blurActive();
      let ok = (await sceneClick('#officeView [data-control="avatar"]')) && (await waitFor(AVATAR_OPEN, 3000));
      for (const pick of picks) ok = (await clickInAvatarPop(pick)) && ok;
      ok = (await clickInAvatarPop('[data-action="save-avatar"]')) && ok;
      const closed = await waitFor(`!(${AVATAR_OPEN})`, 5000);
      await sleep(350);
      return ok && closed;
    };
    const setBossCharacter = async (cid) => {
      if ((await evaluate(`${SNAP}.boss.characterId`)) === cid) return true;
      const saved = await saveBossLook([`[data-boss-char-card="${cid}"]`]);
      return saved && (await waitFor(`${SNAP}.boss.characterId === ${JSON.stringify(cid)}`, 5000));
    };
    // The deck's reload button re-reads the dashboard summary
    const reloadOfficeFromDeck = async () => {
      await clickSel(`${DECK} [data-boss-tab="overview"]`);
      await waitFor(`!!document.querySelector('${DECK_RELOAD}')`, 3000);
      await clickSel(DECK_RELOAD);
    };
    // What the last painted frame says about the Boss and the tray, next to the sim state it was painted from
    const tele = () => evaluate(`(() => {
      const s = ${SNAP};
      return {
        inChair: s.boss.inChair, emotion: s.boss.seatEmotion, pose: s.boss.pose, facing: s.boss.facing,
        characterId: s.boss.characterId, x: Math.round(s.boss.x), y: Math.round(s.boss.y),
        sprite: s.frame.bossSprite, inbox: s.frame.bossInbox,
        pending: s.bossHud.pendingDecisions, hudOpen: s.bossHud.open, theme: s.renderTheme, seatCam: s.seatCamera.phase,
      };
    })()`);
    const spriteIs = (t, layer, stem, flipX = false) => !!t.sprite && t.sprite.layer === layer && t.sprite.stem === stem && t.sprite.flipX === flipX;
    const inboxIs = (t, state, theme) => {
      const b = t.inbox;
      return !!b && b.state === state && b.theme === theme && b.key === `boss_inbox_${state}_${theme}` && b.drawn === true
        && b.x === 948 && b.y === 389 && b.w === 40 && b.h === 28;
    };
    const ensureDeck = async (open) => {
      await blurActive();
      if ((await evaluate(`${SNAP}.bossHud.open`)) !== open) await sendKey(open ? 'b' : 'Escape', open ? 'KeyB' : 'Escape');
      const ok = await waitHud(open);
      if (open) await waitFor(`${SNAP}.seatCamera.phase === 'held'`, 5000);
      await sleep(open ? 350 : 900);
      return ok;
    };
    const setLighting = async (mode) => {
      const clicked = await sceneClick(LIGHT(mode));
      const applied = await waitFor(`document.querySelector('#officeView .of-root')?.dataset.ofTheme === '${mode}'`, 4000);
      await closeScene();
      return clicked && applied;
    };
    // Canvas pixels of the tray (plus a 6px world margin around it), kept in the page under a name so two states
    // painted through the same held camera can be compared pixel by pixel. red = the alert beacon, paper = sheets.
    const grabTray = (name) => evaluate(`(() => {
      const root = document.querySelector('#officeView .of-root');
      const s = root.getOfficeViewSnapshot();
      const box = s.frame.bossInbox;
      const cv = root.querySelector('canvas.of-canvas');
      if (!box || !cv) return null;
      const stage = root.querySelector('.of-stage').getBoundingClientRect();
      const cr = cv.getBoundingClientRect();
      const k = cv.width / cr.width;
      const cam = s.camera;
      const px = (wx) => Math.round((stage.left - cr.left + (wx - cam.x) * cam.zoom + cam.viewW * 0.5) * k);
      const py = (wy) => Math.round((stage.top - cr.top + (wy - cam.y) * cam.zoom + cam.viewH * 0.5) * k);
      const pad = 6;
      const x0 = px(box.x - pad), y0 = py(box.y - pad), x1 = px(box.x + box.w + pad), y1 = py(box.y + box.h + pad);
      const inner = { x0: px(box.x) - x0, y0: py(box.y) - y0, x1: px(box.x + box.w) - x0, y1: py(box.y + box.h) - y0 };
      const w = x1 - x0, h = y1 - y0;
      const d = cv.getContext('2d').getImageData(x0, y0, w, h).data;
      let red = 0, paper = 0;
      for (let y = inner.y0; y < inner.y1; y += 1) {
        for (let x = inner.x0; x < inner.x1; x += 1) {
          const i = (y * w + x) * 4;
          const r = d[i], g = d[i + 1], b = d[i + 2];
          if (r >= 120 && g <= r * 0.55 && b <= r * 0.6) red += 1;
          if (r >= 150 && g >= 140 && b >= 110 && Math.abs(r - g) <= 40) paper += 1;
        }
      }
      window.__pr3eTray = window.__pr3eTray || {};
      window.__pr3eTray[${JSON.stringify(name)}] = { d, w, h, inner, x0, y0 };
      return { x0, y0, w, h, inner, red, paper, zoom: cam.zoom };
    })()`);
    // Where two grabbed tray images differ: pixel count and bounding box, measured from the tray's own top-left
    // corner (so a box inside 0..w / 0..h means nothing outside the tray moved)
    const diffTray = (a, b) => evaluate(`(() => {
      const A = window.__pr3eTray?.[${JSON.stringify(a)}], B = window.__pr3eTray?.[${JSON.stringify(b)}];
      if (!A || !B) return null;
      if (A.w !== B.w || A.h !== B.h || A.x0 !== B.x0 || A.y0 !== B.y0) return { sameFrame: false };
      let n = 0, outside = 0, minX = 1e9, minY = 1e9, maxX = -1, maxY = -1;
      for (let y = 0; y < A.h; y += 1) {
        for (let x = 0; x < A.w; x += 1) {
          const i = (y * A.w + x) * 4;
          if (A.d[i] === B.d[i] && A.d[i + 1] === B.d[i + 1] && A.d[i + 2] === B.d[i + 2]) continue;
          n += 1;
          if (x < A.inner.x0 || x >= A.inner.x1 || y < A.inner.y0 || y >= A.inner.y1) outside += 1;
          minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
        }
      }
      return {
        sameFrame: true, n, outside,
        box: n ? [minX - A.inner.x0, minY - A.inner.y0, maxX - A.inner.x0, maxY - A.inner.y0] : null,
        tray: [A.inner.x1 - A.inner.x0, A.inner.y1 - A.inner.y0],
      };
    })()`);
    const inboxProbe = async (name) => {
      await moveMouse(20, 10);
      await sleep(260);
      return { t: await tele(), px: await grabTray(name) };
    };
    const clipOfWorld = async (wx0, wy0, wx1, wy1) => {
      const a = await worldToClient(wx0, wy0);
      const b = await worldToClient(wx1, wy1);
      return { x: Math.round(a.x), y: Math.round(a.y), width: Math.round(b.x - a.x), height: Math.round(b.y - a.y) };
    };
    const captureClip = async (clip, scale = 1) => {
      const { result } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, clip: { ...clip, scale } });
      return result.data;
    };
    // Several real captures side by side in one labelled sheet. Built in the page from the PNG bytes themselves
    // (Blob -> ImageBitmap -> OffscreenCanvas), so it needs no data: URL and nothing leaves the origin.
    const saveContactSheet = async (filename, cells, cols) => {
      const b64 = await evaluate(`(async () => {
        const cells = ${JSON.stringify(cells)};
        const cols = ${Number(cols)};
        const bitmaps = [];
        for (const c of cells) {
          const bin = atob(c.png);
          const u8 = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i += 1) u8[i] = bin.charCodeAt(i);
          bitmaps.push(await createImageBitmap(new Blob([u8], { type: 'image/png' })));
        }
        const cw = Math.max(...bitmaps.map((b) => b.width)), ch = Math.max(...bitmaps.map((b) => b.height)), bar = 44;
        const rows = Math.ceil(cells.length / cols);
        const sheet = new OffscreenCanvas(cw * cols, (ch + bar) * rows);
        const g = sheet.getContext('2d');
        g.fillStyle = '#14161a';
        g.fillRect(0, 0, sheet.width, sheet.height);
        g.font = '15px monospace';
        g.textBaseline = 'middle';
        bitmaps.forEach((bm, i) => {
          const x = (i % cols) * cw, y = Math.floor(i / cols) * (ch + bar);
          g.fillStyle = '#f2f2f2';
          g.fillText(cells[i].label, x + 8, y + 13);
          g.fillStyle = '#a9b4c2';
          g.fillText(cells[i].note || '', x + 8, y + 31);
          g.drawImage(bm, x, y + bar);
        });
        const blob = await sheet.convertToBlob({ type: 'image/png' });
        const buf = new Uint8Array(await blob.arrayBuffer());
        let s = '';
        for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        return btoa(s);
      })()`);
      const dest = join(SHOTS_DIR, filename);
      writeFileSync(dest, Buffer.from(b64, 'base64'));
      return dest;
    };

    // -- 1. The delivery itself, as the browser receives it: 36 files, image/png, pinned size and SHA-256
    const e3ArtProbe = await evaluate(`(async () => {
      const files = ${JSON.stringify(PR3E_ART_FILES)};
      const bad = [];
      for (const [rel, w, h, sha] of files) {
        const res = await fetch('/assets/office/' + rel, { cache: 'no-store' });
        const buf = await res.arrayBuffer();
        const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map((b) => b.toString(16).padStart(2, '0')).join('');
        let dims = '';
        try {
          const bm = await createImageBitmap(new Blob([buf], { type: 'image/png' }));
          dims = bm.width + 'x' + bm.height;
        } catch { dims = 'undecodable'; }
        const type = res.headers.get('content-type') || '';
        if (res.status !== 200 || !type.startsWith('image/png') || dims !== w + 'x' + h || digest !== sha) {
          bad.push([rel, res.status, type, dims, digest.slice(0, 12)].join(' '));
        }
      }
      return { count: files.length, bad };
    })()`);
    check(
      'PR-3E art delivery: all 36 PNGs (16 Boss stand / walk, 14 Boss chair-actors, 6 inbox trays) are served as image/png, decode at the pinned size and match the delivered SHA-256 byte for byte',
      e3ArtProbe.count === 36 && e3ArtProbe.bad.length === 0,
      JSON.stringify(e3ArtProbe),
    );

    // -- 2. Default Boss seated, deck open, day: reviewing the clipboard, alert tray on the desk
    const defaultBossSet = await setBossCharacter('');
    if (!(await evaluate(`${SNAP}.boss.inChair`))) {
      await focusCameraWorldAt(902, 420, 1.0);
      const seatPt = await worldToClient(902, 430);
      await clickCanvasPoint(seatPt.x, seatPt.y);
      await waitSeated(true, 30000);
    }
    const e3DayApplied = await setLighting('day');
    const e3DeckOpened = await ensureDeck(true);
    await clearToastAndCard();
    const e3ReviewDay = await inboxProbe('day-alert');
    const shotE1 = await captureShot('01-boss-seated-review-and-alert-inbox-day.png');
    check(
      'PR-3E seated review (day): the Default Boss sits in his own chair-actor reading the clipboard while the deck is open, and the desk tray is the day alert art at (948, 389) 40x28 with its red beacon on the canvas',
      defaultBossSet && e3DayApplied && e3DeckOpened && e3ReviewDay.t.inChair && e3ReviewDay.t.characterId === ''
        && e3ReviewDay.t.emotion === 'review' && spriteIs(e3ReviewDay.t, 'chair', 'boss_review_down')
        && e3ReviewDay.t.pending > 0 && inboxIs(e3ReviewDay.t, 'alert', 'day') && e3ReviewDay.px.red >= 4
        && existsSync(shotE1),
      JSON.stringify(e3ReviewDay),
    );

    // -- 3. Night, sign-off dispatch from the seat: ~0.8s of stamping, then back to the clipboard
    const e3NightApplied = await setLighting('night');
    await ensureDeck(true);
    const e3AlertNight = await inboxProbe('night-alert');
    await clickSel(`${DECK} [data-boss-tab="overview"]`);
    await waitFor(`!!document.querySelector('${DECK} input[name="title"]')`, 3000);
    const startSeatSampler = () => evaluate(`(() => {
      const root = document.querySelector('#officeView .of-root');
      clearInterval(window.__pr3eSeatTimer);
      window.__pr3eSeat = [];
      window.__pr3eSeatTimer = setInterval(() => {
        const s = root.getOfficeViewSnapshot();
        window.__pr3eSeat.push([performance.now(), s.boss.seatEmotion, s.frame.bossSprite?.stem || '', s.boss.inChair]);
      }, 30);
    })()`);
    const stopSeatSampler = () => evaluate(`(() => {
      clearInterval(window.__pr3eSeatTimer);
      const rows = window.__pr3eSeat;
      return {
        samples: rows.length, alwaysSeated: rows.every((r) => r[3]),
        stems: [...new Set(rows.map((r) => r[2]))], emotions: [...new Set(rows.map((r) => r[1]))],
        last: rows.length ? rows[rows.length - 1].slice(1, 3) : [],
      };
    })()`);
    const seatRuns = (col, want) => evaluate(`(() => {
      const rows = window.__pr3eSeat;
      const runs = [];
      let start = null;
      for (const row of rows) {
        const on = row[${col}] === ${JSON.stringify(want)};
        if (on && start === null) start = row[0];
        if (!on && start !== null) { runs.push(Math.round(row[0] - start)); start = null; }
      }
      return { runs, openEnded: start !== null };
    })()`);
    const dispatchFromDeck = (title) => evaluate(`(() => {
      const inp = document.querySelector('${DECK} input[name="title"]');
      if (!inp) return false;
      inp.value = ${JSON.stringify(title)};
      inp.form.requestSubmit();
      return true;
    })()`);
    const stemNow = () => evaluate(`${SNAP}.frame.bossSprite?.stem || ''`);
    await moveMouse(20, 10);
    await startSeatSampler();
    // The shot has to land inside the 0.8s burst: it counts only when the frame before and the frame after it are
    // both the stamp sheet; otherwise one more task is dispatched and it is taken again
    let shotE2 = '';
    let stampInShot = false;
    let e3Dispatches = 0;
    for (let attempt = 0; attempt < 4 && !stampInShot; attempt += 1) {
      await waitFor(`!!document.querySelector('${DECK} input[name="title"]')`, 3000);
      if (!(await dispatchFromDeck(`蓋章簽核驗證 ${attempt + 1}`))) break;
      e3Dispatches += 1;
      const deadline = Date.now() + 5000;
      let before = '';
      while (Date.now() < deadline && before !== 'boss_stamp_down') before = await stemNow();
      shotE2 = await captureShot('02-boss-seated-stamp-night.png');
      stampInShot = before === 'boss_stamp_down' && (await stemNow()) === 'boss_stamp_down';
      await sleep(1700);
    }
    const e3Stamp = await stopSeatSampler();
    const e3StampRuns = await seatRuns(2, 'boss_stamp_down');
    const e3StampEmotionRuns = await seatRuns(1, 'stamp');
    const e3AfterStamp = await tele();
    check(
      'PR-3E stamp (night): each dispatch from the seat plays the Default Boss stamp sheet for ~0.8s and returns to the clipboard, still seated; the night alert tray sits at the same rect; the screenshot is inside the burst',
      e3NightApplied && inboxIs(e3AlertNight.t, 'alert', 'night') && e3AlertNight.px.red >= 4
        && e3Dispatches >= 1 && stampInShot && existsSync(shotE2)
        && e3StampRuns.runs.length === e3Dispatches && e3StampRuns.runs.every((ms) => ms >= 500 && ms <= 1700) && !e3StampRuns.openEnded
        && e3StampEmotionRuns.runs.length === e3Dispatches && e3Stamp.alwaysSeated
        && e3Stamp.stems.every((s) => s === 'boss_review_down' || s === 'boss_stamp_down')
        && e3AfterStamp.emotion === 'review' && spriteIs(e3AfterStamp, 'chair', 'boss_review_down'),
      JSON.stringify({ e3Dispatches, stampInShot, e3StampRuns, e3StampEmotionRuns, e3Stamp, inbox: e3AlertNight }),
    );

    // -- 4. Inbox tray states. The fixture always has decisions waiting, so the dashboard summary is rewritten on
    //       the wire (response stage, same origin) to reach the quiet states; the deck's own reload button pulls it.
    let dashSummaryPatch = null;
    let dashRewrites = 0;
    cdp.on((m) => {
      if (m.method !== 'Fetch.requestPaused') return;
      const { requestId, responseStatusCode, responseHeaders } = m.params;
      (async () => {
        try {
          if (dashSummaryPatch && responseStatusCode === 200) {
            const got = (await cdp.send('Fetch.getResponseBody', { requestId })).result;
            const data = JSON.parse(got.base64Encoded ? Buffer.from(got.body, 'base64').toString('utf8') : got.body);
            data.summary = { ...data.summary, ...dashSummaryPatch };
            dashRewrites += 1;
            await cdp.send('Fetch.fulfillRequest', {
              requestId,
              responseCode: 200,
              responseHeaders: (responseHeaders || []).filter((h) => !/^content-(length|encoding)$/i.test(h.name)),
              body: Buffer.from(JSON.stringify(data), 'utf8').toString('base64'),
            });
            return;
          }
        } catch { /* fall through: hand the untouched response back */ }
        await cdp.send('Fetch.continueRequest', { requestId });
      })();
    });
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/dashboard*', requestStage: 'Response' }] });
    const QUIET = { needs_owner: 0, running: 0, ready_unblocked: 0, blocked_total: 0, review: 0 };
    const reloadDashboard = async (patch, state) => {
      dashSummaryPatch = patch;
      await ensureDeck(true);
      await reloadOfficeFromDeck();
      const ok = await waitFor(`${SNAP}.frame.bossInbox?.state === '${state}'`, 8000);
      await clearToastAndCard();
      return ok;
    };
    const deskClip = () => clipOfWorld(826, 292, 1026, 482);
    const trayCell = async (label, note) => ({ label, note, png: await captureClip(await deskClip(), 2) });

    const nightEmptyOk = await reloadDashboard(QUIET, 'empty');
    const e3EmptyNight = await inboxProbe('night-empty');
    const cellEmptyNight = await trayCell('night lighting', 'boss_inbox_empty_night');
    // Deck folded with nothing waiting: the relaxed seat (rocking, or the coffee break of the idle rhythm)
    await ensureDeck(false);
    const e3QuietClosed = await tele();
    const nightDocsOk = await reloadDashboard({ ...QUIET, running: 2 }, 'docs');
    const e3DocsNight = await inboxProbe('night-docs');
    const cellDocsNight = await trayCell('night lighting', 'boss_inbox_docs_night');
    // Work that is only waiting for review also counts as paperwork on the desk
    const nightReviewOnlyOk = await reloadDashboard({ ...QUIET, review: 1 }, 'docs');
    const e3ReviewOnlyNight = await inboxProbe('night-docs-review');
    const nightBackToEmptyOk = await reloadDashboard(QUIET, 'empty');

    await setLighting('day');
    await ensureDeck(true);
    const e3EmptyDay = await inboxProbe('day-empty');
    const cellEmptyDay = await trayCell('day lighting', 'boss_inbox_empty_day');
    const dayDocsOk = await reloadDashboard({ ...QUIET, running: 2 }, 'docs');
    const e3DocsDay = await inboxProbe('day-docs');
    const cellDocsDay = await trayCell('day lighting', 'boss_inbox_docs_day');
    // Back to the real fixture summary: the alert tray returns, and with the deck folded the Boss thinks it over
    const dayAlertBackOk = await reloadDashboard(null, 'alert');
    const e3AlertDayAgain = await inboxProbe('day-alert-again');
    await cdp.send('Fetch.disable');
    await ensureDeck(false);
    const e3PendingClosed = await tele();
    const shotE4 = await saveContactSheet('04-boss-inbox-empty-and-docs.png', [cellEmptyDay, cellDocsDay, cellEmptyNight, cellDocsNight], 2);

    const trayDiffs = {
      dayEmptyDocs: await diffTray('day-empty', 'day-docs'),
      dayEmptyAlert: await diffTray('day-empty', 'day-alert-again'),
      dayDocsAlert: await diffTray('day-docs', 'day-alert-again'),
      nightEmptyDocs: await diffTray('night-empty', 'night-docs'),
      nightEmptyAlert: await diffTray('night-empty', 'night-alert'),
      nightDocsReviewOnly: await diffTray('night-docs', 'night-docs-review'),
      dayNightEmpty: await diffTray('day-empty', 'night-empty'),
    };
    const inTray = (d) => !!d && d.sameFrame && d.n > 0 && d.outside === 0;
    check(
      'PR-3E inbox states: needs_owner > 0 -> alert, open work without it (running, or review only) -> docs, nothing open -> empty, each in day and night art, always drawn at (948, 389) 40x28',
      dashRewrites >= 5 && nightEmptyOk && nightDocsOk && nightReviewOnlyOk && nightBackToEmptyOk && dayDocsOk && dayAlertBackOk
        && inboxIs(e3EmptyNight.t, 'empty', 'night') && inboxIs(e3DocsNight.t, 'docs', 'night') && inboxIs(e3ReviewOnlyNight.t, 'docs', 'night')
        && inboxIs(e3EmptyDay.t, 'empty', 'day') && inboxIs(e3DocsDay.t, 'docs', 'day') && inboxIs(e3AlertDayAgain.t, 'alert', 'day')
        && [e3EmptyNight, e3DocsNight, e3ReviewOnlyNight, e3EmptyDay, e3DocsDay].every((p) => p.t.pending === 0 && p.px.red === 0)
        && e3AlertDayAgain.t.pending > 0 && e3AlertDayAgain.px.red >= 4
        && e3DocsDay.px.paper > e3EmptyDay.px.paper && e3DocsNight.px.paper > e3EmptyNight.px.paper,
      JSON.stringify({ dashRewrites, px: { emptyDay: e3EmptyDay.px, docsDay: e3DocsDay.px, alertDay: e3AlertDayAgain.px, emptyNight: e3EmptyNight.px, docsNight: e3DocsNight.px, alertNight: e3AlertNight.px } }),
    );
    check(
      'PR-3E inbox zero displacement: on the canvas, switching state changes pixels inside the tray rect only (nothing outside it moves, in day or night), the same state repaints identically, and day and night are different art',
      inTray(trayDiffs.dayEmptyDocs) && inTray(trayDiffs.dayEmptyAlert) && inTray(trayDiffs.dayDocsAlert)
        && inTray(trayDiffs.nightEmptyDocs) && inTray(trayDiffs.nightEmptyAlert)
        && trayDiffs.nightDocsReviewOnly?.sameFrame && trayDiffs.nightDocsReviewOnly.n === 0
        && trayDiffs.dayNightEmpty?.sameFrame && trayDiffs.dayNightEmpty.n > 0 && existsSync(shotE4),
      JSON.stringify(trayDiffs),
    );
    check(
      'PR-3E seated rhythm with the deck folded: nothing waiting -> the Default Boss rocks (or sips the coffee of his idle rhythm); decisions waiting -> he thinks; both on his own chair-actor sheets',
      e3QuietClosed.inChair && !e3QuietClosed.hudOpen && e3QuietClosed.pending === 0
        && ['rock', 'coffee'].includes(e3QuietClosed.emotion) && spriteIs(e3QuietClosed, 'chair', `boss_${e3QuietClosed.emotion}_down`)
        && e3PendingClosed.inChair && !e3PendingClosed.hudOpen && e3PendingClosed.pending > 0
        && e3PendingClosed.emotion === 'think' && spriteIs(e3PendingClosed, 'chair', 'boss_think_down'),
      JSON.stringify({ e3QuietClosed, e3PendingClosed }),
    );

    // -- 5. A special character in the Boss chair keeps its own sheets: review falls back to think, stamp to happy
    const tifaSet = await setBossCharacter('tifa');
    await ensureDeck(true);
    await moveMouse(20, 10);
    const e3TifaReview = await tele();
    await clickSel(`${DECK} [data-boss-tab="overview"]`);
    await waitFor(`!!document.querySelector('${DECK} input[name="title"]')`, 3000);
    await startSeatSampler();
    const tifaDispatched = await dispatchFromDeck('特殊角色簽核驗證');
    await waitFor("window.__pr3eSeat.some((r) => r[1] === 'stamp')", 5000);
    await sleep(1700);
    const e3TifaSeat = await stopSeatSampler();
    const e3TifaHappyRuns = await seatRuns(2, 'tifa_happy_down');
    const e3TifaStampRuns = await seatRuns(1, 'stamp');
    check(
      'PR-3E special character seated: with Tifa as the Boss the seat action is still review / stamp, drawn from her own sheets (tifa_think_down, then ~0.8s of tifa_happy_down) and never from the Default Boss kit',
      tifaSet && e3TifaReview.inChair && e3TifaReview.characterId === 'tifa' && e3TifaReview.emotion === 'review'
        && spriteIs(e3TifaReview, 'chair', 'tifa_think_down') && tifaDispatched
        && e3TifaStampRuns.runs.length === 1 && e3TifaHappyRuns.runs.length === 1
        && e3TifaHappyRuns.runs[0] >= 500 && e3TifaHappyRuns.runs[0] <= 1700 && !e3TifaHappyRuns.openEnded
        && e3TifaSeat.alwaysSeated && e3TifaSeat.stems.every((s) => s === 'tifa_think_down' || s === 'tifa_happy_down'),
      JSON.stringify({ e3TifaReview, e3TifaSeat, e3TifaHappyRuns, e3TifaStampRuns }),
    );

    // -- 6. Standing and walking. The Boss leaves the chair for the open corridor under the suite and is driven
    //       with the keyboard: 4 directions, sampled every 30ms from the frames actually painted.
    const WALK_SPOT = { x: 900, y: 730 };
    const walkToCorridor = async () => {
      await ensureDeck(false);
      await focusCameraWorldAt(WALK_SPOT.x, WALK_SPOT.y - 110, 1.0);
      const pt = await worldToClient(WALK_SPOT.x, WALK_SPOT.y);
      await clickCanvasPoint(pt.x, pt.y);
      await moveMouse(20, 10);
      return waitFor(`(() => {
        const b = ${SNAP}.boss;
        return !b.inChair && b.pathLen === 0 && b.pose === 'idle' && Math.hypot(b.x - ${WALK_SPOT.x}, b.y - ${WALK_SPOT.y}) < 28;
      })()`, 25000);
    };
    const zoomOnBoss = async () => {
      await sendKey('s', 'KeyS', 40); // any movement key hands the camera back to following the Boss
      for (let k = 0; k < 14; k += 1) {
        if ((await evaluate(`${SNAP}.camera.zoom`)) >= 1.95) break;
        await sendKey('+', 'Equal');
        await sleep(130);
      }
      await sleep(900);
    };
    const startWalkSampler = () => evaluate(`(() => {
      const root = document.querySelector('#officeView .of-root');
      clearInterval(window.__pr3eWalkTimer);
      window.__pr3eWalk = [];
      window.__pr3ePhase = '';
      window.__pr3eWalkTimer = setInterval(() => {
        const s = root.getOfficeViewSnapshot();
        const sp = s.frame.bossSprite || {};
        window.__pr3eWalk.push([window.__pr3ePhase, performance.now(), sp.stem || '', sp.layer || '', Boolean(sp.flipX), s.boss.facing, s.boss.pose]);
      }, 30);
    })()`);
    // Per phase: the stems, layers, flips, facings and poses of the frames painted. A walking leg starts counting at
    // the first frame painted after its key took effect; the standing frames seen before that are only tallied (lead).
    const stopWalkSampler = () => evaluate(`(() => {
      clearInterval(window.__pr3eWalkTimer);
      const out = {};
      for (const row of window.__pr3eWalk) {
        const phase = row[0];
        if (!phase) continue;
        const o = out[phase] = out[phase] || { n: 0, lead: 0, stems: {}, layers: {}, flips: {}, facings: {}, poses: {} };
        if (!phase.endsWith('-still') && o.n === 0 && !(row[5] === phase && row[6] === 'walk')) { o.lead += 1; continue; }
        o.n += 1;
        o.stems[row[2]] = (o.stems[row[2]] || 0) + 1;
        o.layers[row[3]] = (o.layers[row[3]] || 0) + 1;
        o.flips[String(row[4])] = (o.flips[String(row[4])] || 0) + 1;
        o.facings[row[5]] = (o.facings[row[5]] || 0) + 1;
        o.poses[row[6]] = (o.poses[row[6]] || 0) + 1;
      }
      return out;
    })()`);
    const BOSS_AT = `(() => {
      const root = document.querySelector('#officeView .of-root');
      const s = root.getOfficeViewSnapshot();
      const stage = root.querySelector('.of-stage').getBoundingClientRect();
      const sp = s.frame.bossSprite || {};
      return { stem: sp.stem || '', flipX: Boolean(sp.flipX), cx: stage.left + s.boss.screenX, cy: stage.top + s.boss.screenY, zoom: s.camera.zoom };
    })()`;
    const bossClip = (at) => ({ x: Math.round(at.cx - 150), y: Math.round(at.cy - 280), width: 300, height: 340 });
    // One direction: hold the key, capture the Boss while he walks (a capture counts as a stride frame when the
    // painted stem is the same walk frame before and after it), release, then capture him standing still
    const walkLeg = async (name, key, code, holdMs) => {
      await evaluate(`window.__pr3ePhase = ${JSON.stringify(name)}`);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, text: key });
      const t0 = Date.now();
      let stride = null;
      let last = null;
      let previous = '';
      while (Date.now() - t0 < holdMs) {
        const pre = await evaluate(BOSS_AT);
        // Start a clip at the onset of a stride. Continuous PNG captures can span every short
        // walk frame even when the independent sampler sees both strides in every direction.
        const fresh = pre.stem !== previous && /_walk_[ab]$/.test(pre.stem);
        previous = pre.stem;
        if (!fresh) {
          await sleep(10);
          continue;
        }
        const png = await captureClip(bossClip(pre));
        const post = await evaluate(BOSS_AT);
        last = { png, stem: post.stem, flipX: post.flipX };
        if (pre.stem === post.stem && /_walk_[ab]$/.test(pre.stem)) {
          stride = { png, stem: pre.stem, flipX: pre.flipX };
          await sleep(Math.max(0, holdMs - (Date.now() - t0)));
          break;
        }
      }
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code });
      await evaluate("window.__pr3ePhase = ''");
      await sleep(420);
      await evaluate(`window.__pr3ePhase = ${JSON.stringify(`${name}-still`)}`);
      await sleep(330);
      const at = await evaluate(BOSS_AT);
      const still = { png: await captureClip(bossClip(at)), stem: at.stem, flipX: at.flipX };
      await evaluate("window.__pr3ePhase = ''");
      return { stride: stride || last, strideCaught: Boolean(stride), still };
    };
    const LEGS = [['right', 'd', 'KeyD', 700], ['left', 'a', 'KeyA', 700], ['up', 'w', 'KeyW', 620], ['down', 's', 'KeyS', 620]];
    const walkAllLegs = async () => {
      const shots = {};
      await startWalkSampler();
      for (const [name, key, code, holdMs] of LEGS) shots[name] = await walkLeg(name, key, code, holdMs);
      return { shots, phases: await stopWalkSampler() };
    };
    const only = (counts, allowed) => Object.keys(counts).length > 0 && Object.keys(counts).every((k) => allowed.includes(k));

    // Tifa first (she is still the Boss from step 5): her own standing sheets in every direction
    const tifaAtCorridor = await walkToCorridor();
    await zoomOnBoss();
    const tifaWalk = await walkAllLegs();
    const tifaStems = [...new Set(Object.values(tifaWalk.phases).flatMap((p) => Object.keys(p.stems)))];
    check(
      'PR-3E special character on foot: Tifa as the Boss walks and stands in all four directions on tifa_* sheets only, never the Default Boss kit',
      tifaAtCorridor && Object.keys(tifaWalk.phases).length === 8
        && tifaStems.length >= 4 && tifaStems.every((s) => s.startsWith('tifa_'))
        && Object.values(tifaWalk.phases).every((p) => p.n >= 3 && p.lead <= 8 && only(p.layers, ['sprite'])),
      JSON.stringify({ tifaStems, phases: tifaWalk.phases }),
    );

    // The Default Boss again, same spot (the legs end where they started)
    const defaultBossBack = await setBossCharacter('');
    const backAtCorridor = await walkToCorridor();
    await zoomOnBoss();
    const bossWalk = await walkAllLegs();
    const P = bossWalk.phases;
    const walkSet = (dir) => [`boss_${dir}_walk_a`, `boss_${dir}_walk_b`, dir === 'down' ? 'boss_front' : `boss_${dir}_idle`];
    const legOk = (name, dir, flip) => {
      const p = P[name];
      const still = P[`${name}-still`];
      const stillStem = dir === 'down' ? 'boss_front' : `boss_${dir}_idle`;
      return !!p && !!still && p.n >= 8 && p.lead <= 8 && still.n >= 3
        && only(p.layers, ['sprite']) && only(still.layers, ['sprite'])
        && only(p.facings, [name]) && only(still.facings, [name])
        && only(p.stems, walkSet(dir)) && p.stems[`boss_${dir}_walk_a`] > 0 && p.stems[`boss_${dir}_walk_b`] > 0
        && only(p.flips, [String(flip)]) && only(still.flips, [String(flip)])
        && only(still.stems, [stillStem]) && only(still.poses, ['idle']);
    };
    const bossStems = [...new Set(Object.values(P).flatMap((p) => Object.keys(p.stems)))].sort();
    const sheetNote = (shot) => `${shot.stem}${shot.flipX ? ' (mirrored)' : ''}`;
    const shotE3 = await saveContactSheet('03-boss-walking-profile-consistent.png', [
      ...LEGS.map(([name]) => ({ label: `walking ${name}`, note: sheetNote(bossWalk.shots[name].stride), png: bossWalk.shots[name].stride.png })),
      ...LEGS.map(([name]) => ({ label: `standing ${name}`, note: sheetNote(bossWalk.shots[name].still), png: bossWalk.shots[name].still.png })),
    ], 4);
    check(
      'PR-3E Default Boss on foot: walking right / left / up / down he is painted from boss_<dir>_walk_a / _walk_b (both strides seen) and his own idle frame, standing still from boss_right_idle / boss_up_idle / boss_front; left is the right sheet mirrored; no generic staff sheet is ever drawn',
      defaultBossBack && backAtCorridor
        && legOk('right', 'right', false) && legOk('left', 'right', true) && legOk('up', 'up', false) && legOk('down', 'down', false)
        && bossStems.every((s) => s === 'boss_front' || /^boss_(up|right|down)_(idle|walk_a|walk_b)$/.test(s))
        && LEGS.every(([name]) => bossWalk.shots[name].strideCaught) && existsSync(shotE3),
      JSON.stringify({ bossStems, phases: P, caught: LEGS.map(([name]) => bossWalk.shots[name].strideCaught) }),
    );

    // -- 7. Custom colours still reach the new sheets through their zone maps. Standing still, the Boss is
    //       recoloured to the palette the art was painted in and back: the purple blazer of the default look leaves
    //       and returns while the sprite stays boss_front. Then seated again, same palette, for a second look.
    const bossPaint = () => evaluate(`(() => {
      const root = document.querySelector('#officeView .of-root');
      const s = root.getOfficeViewSnapshot();
      const cv = root.querySelector('canvas.of-canvas');
      const stage = root.querySelector('.of-stage').getBoundingClientRect();
      const cr = cv.getBoundingClientRect();
      const k = cv.width / cr.width;
      const z = s.camera.zoom;
      const x0 = Math.round((stage.left - cr.left + s.boss.screenX - 20 * z) * k);
      const y0 = Math.round((stage.top - cr.top + s.boss.screenY - 96 * z) * k);
      const w = Math.round(40 * z * k), h = Math.round(92 * z * k);
      const d = cv.getContext('2d').getImageData(x0, y0, w, h).data;
      let purple = 0;
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i], g = d[i + 1], b = d[i + 2];
        if (b >= 70 && b >= r * 1.4 && r >= g * 1.3) purple += 1;
      }
      return { purple, n: d.length / 4, stem: s.frame.bossSprite?.stem || '', layer: s.frame.bossSprite?.layer || '' };
    })()`);
    // The swatches closest to the palette the art was painted in: blond hair, pale top, blue trousers, brown shoes
    const ART_SWATCHES = { skin: '#f5cca9', hair_color: '#d6a656', top_color: '#d9d4c7', pants_color: '#375a8c', shoe_color: '#5e3b24' };
    await moveMouse(20, 10);
    await sleep(300);
    const paintDefault = await bossPaint();
    const paletteSaved = await saveBossLook(Object.entries(ART_SWATCHES).map(([field, hex]) => `[data-avatar-field="${field}"][data-avatar-val="${hex}"]`));
    await moveMouse(20, 10);
    let paintArt = await bossPaint();
    for (let i = 0; i < 30 && paintArt.purple > paintDefault.purple * 0.1; i += 1) {
      await sleep(150);
      paintArt = await bossPaint();
    }
    await clearToastAndCard();
    await sleep(200);
    const shotE5 = await captureShot('05-boss-art-palette-standing.png');
    // Back to the chair with the same palette (sitting down opens the deck)
    await focusCameraWorldAt(902, 420, 1.0);
    const seatPt2 = await worldToClient(902, 430);
    await clickCanvasPoint(seatPt2.x, seatPt2.y);
    await moveMouse(20, 10);
    const paletteSeated = await waitSeated(true, 30000);
    await waitHud(true);
    await ensureDeck(true);
    await clearToastAndCard();
    await sleep(300);
    const paletteSeatTele = await tele();
    const paintSeatArt = await bossPaint();
    const shotE6 = await captureShot('06-boss-art-palette-seated-review.png');
    // Leave the Boss the way the fixture had him (重設預設 + save): the default look comes back on the seated sheet
    const restoreSaved = await saveBossLook(['text:重設預設']);
    await ensureDeck(true);
    await moveMouse(20, 10);
    let paintSeatDefault = await bossPaint();
    for (let i = 0; i < 30 && paintSeatDefault.purple < 40; i += 1) {
      await sleep(150);
      paintSeatDefault = await bossPaint();
    }
    check(
      'PR-3E custom colours: recolouring the Default Boss through the zone maps repaints the same boss_front sprite (the default purple blazer is gone under the art palette), the seated review sheet follows the same palette, and the default look returns on it afterwards',
      paintDefault.layer === 'sprite' && paintDefault.stem === 'boss_front' && paintDefault.purple >= 40
        && paletteSaved && paintArt.stem === 'boss_front' && paintArt.purple <= paintDefault.purple * 0.1
        && paletteSeated && spriteIs(paletteSeatTele, 'chair', 'boss_review_down') && restoreSaved
        && paintSeatDefault.stem === 'boss_review_down' && paintSeatDefault.purple >= 40
        && paintSeatArt.purple <= paintSeatDefault.purple * 0.1
        && existsSync(shotE5) && existsSync(shotE6),
      JSON.stringify({ paintDefault, paintArt, paintSeatArt, paintSeatDefault, paletteSeatTele }),
    );

    // =========================================================================
    // PR-3F. Blocked asks answered in place: agent questions lead 等你決定 as answer cards; one click sends the
    //        picked option plus a note and wakes the Bot (toast + Boss stamp); a project drawer shows its own
    //        questions under the header; a tracked task is answered from its own row -> 3 screenshots
    // =========================================================================
    const RUNNER_STATE = join(srv.runnerDir, 'state.json');
    const RUNNER_CALLS = join(srv.runnerDir, 'calls.jsonl');
    const runnerCalls = (verb) => (existsSync(RUNNER_CALLS) ? readFileSync(RUNNER_CALLS, 'utf8').split('\n') : [])
      .filter(Boolean).map((line) => JSON.parse(line)).filter((c) => !verb || c.verb === verb);
    const askItem = (number, bot, title, gist, text, replies) => ({
      number, owner: { name: bot }, title, status: 'needs_you', version: 3,
      question: { eventId: `ev${number}`, gist, text, decisions: replies ? [{ question: title, replies }] : [] },
      snoozedUntil: null, updatedAt: Date.now() - 120000,
    });
    const ITEM_DEPLOY = askItem(413, 'clay-helper', '結帳頁改版要怎麼上線？', '改版已完成並通過測試，等你決定上線方式',
      '新版結帳頁已通過測試。\n要直接全量上線，還是先放一部分流量觀察？', [
        { label: '直接全量上線', detail: '今天就能完成，但沒有緩衝', recommended: false },
        { label: '先灰度 10%', detail: '多觀察一天，風險最低', recommended: true },
        { label: '延到下週', detail: '等行銷活動結束再上', recommended: false },
      ]);
    const ITEM_NAMING = askItem(77, 'orbit-scout', '新服務的對外名稱', '需要一個對外名稱才能繼續寫文件',
      '這個新服務對外要叫什麼名字？請直接回覆名稱。', null);
    const ITEM_ROLLBACK = askItem(500, 'clay-helper', '回滾門檻設多少？', '灰度期間需要一個自動回滾門檻',
      '錯誤率超過多少就自動回滾？', [
        { label: '1%', detail: '保守', recommended: true },
        { label: '3%', detail: '寬鬆', recommended: false },
      ]);
    const writeRunnerState = (items) => writeFileSync(RUNNER_STATE, JSON.stringify({
      bots: [{ id: 'b1', name: 'clay-helper', paused: false }, { id: 'b2', name: 'orbit-scout', paused: false }],
      items,
      gates: [],
    }));
    const ASK_CARD = (id, scope = DECK) => `${scope} .of-ask-card[data-ask-id="${id}"]`;
    const ASKS_PROBE = `(() => {
      const root = document.querySelector('#officeView .of-root');
      const deckEl = root.querySelector('[data-panel="boss-hud"]');
      const zone = deckEl.querySelector('[data-role="deck-asks"]');
      const px = (el) => {
        const cs = getComputedStyle(el);
        return {
          radius: [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomLeftRadius, cs.borderBottomRightRadius].join(' '),
          edge: [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth].join(' ') + ' ' + cs.borderTopStyle,
          color: cs.borderTopColor,
        };
      };
      const firstRow = deckEl.querySelector('.of-attn-item');
      const cards = zone ? [...zone.querySelectorAll('.of-ask-card')] : [];
      return {
        zoneHidden: !zone || zone.hidden, zoneH: zone ? Math.round(zone.getBoundingClientRect().height) : 0,
        zoneTop: zone ? zone.getBoundingClientRect().top : null, firstRowTop: firstRow ? firstRow.getBoundingClientRect().top : null,
        count: deckEl.querySelector('[data-role="asks-count"]')?.textContent || '',
        replyKeys: deckEl.querySelectorAll('[data-action="ask-reply"]').length,
        cards: cards.map((c) => ({
          id: c.dataset.askId, kind: c.dataset.askKind, variant: c.dataset.askVariant, style: px(c),
          pill: c.querySelector('.of-ask-head .of-pill')?.textContent || '',
          who: c.querySelector('.of-ask-who')?.textContent || '', meta: c.querySelector('.of-ask-meta')?.textContent || '',
          title: c.querySelector('.of-ask-title')?.textContent || '', context: c.querySelector('.of-ask-context')?.textContent || '',
          question: c.querySelector('.of-ask-question')?.textContent || '',
          options: [...c.querySelectorAll('.of-ask-opt')].map((o) => ({
            label: o.querySelector('.of-ask-opt-label')?.textContent || '', detail: o.querySelector('.of-ask-opt-detail')?.textContent || '',
            rec: o.classList.contains('is-recommended'), badge: o.querySelector('.of-ask-rec')?.textContent || '',
            pressed: o.getAttribute('aria-pressed'), style: px(o),
          })),
          input: c.querySelector('textarea.of-ask-input')?.value ?? null,
          send: c.querySelector('[data-action="ask-send"]')?.textContent || '',
          error: c.querySelector('.of-ask-error')?.hidden === false ? c.querySelector('.of-ask-error').textContent : '',
          busy: c.getAttribute('aria-busy'),
        })),
        selects: root.querySelectorAll('select').length,
        state: root.getOfficeViewSnapshot().blockedAsks,
      };
    })()`;
    const FLOOR_TOAST = `(() => {
      const t = document.querySelector('#officeView [data-role="floor-toast"]');
      return { shown: !!t && !t.hidden && t.getBoundingClientRect().height > 0, text: t?.querySelector('.of-floor-toast-text')?.textContent || '' };
    })()`;
    const deckToTop = () => evaluate(`document.querySelector('${DECK} .of-exec-grid').scrollTop = 0`);
    const typeIn = async (sel, text, clicker = clickInDeck) => {
      const clicked = await clicker(sel);
      const focused = await waitFor(`document.activeElement === document.querySelector(${JSON.stringify(sel)})`, 2000);
      if (focused) await cdp.send('Input.insertText', { text });
      return clicked && focused;
    };
    const lastPost = () => {
      const post = askPosts[askPosts.length - 1];
      let body = null;
      try { body = JSON.parse(post.body); } catch { body = null; }
      return { post, body };
    };
    const csrfToken = await evaluate("document.querySelector('meta[name=csrf]')?.content || ''");
    const headerOf = (post, name) => Object.entries(post?.headers || {}).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1] || '';
    const REQ_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

    // -- 0. Before the runner has any question: the deck is exactly the PR-3C deck (no card, no room taken), the
    //       runner is reachable, and tracked tasks that wait on the owner carry a 回覆 key on their own row.
    await setLighting('day');
    await ensureDeck(true);
    await clickSel(`${DECK} [data-boss-tab="overview"]`);
    await waitFor(`${SNAP}.blockedAsks.loaded === true`, 6000);
    await deckToTop();
    const f0 = await evaluate(ASKS_PROBE);
    const REPLY_KEY = `${DECK} .of-attn-item [data-action="ask-reply"]`;
    const rowReplyOpened = (await clickInDeck(REPLY_KEY)) && (await waitFor(`document.querySelector('${REPLY_KEY}')?.getAttribute('aria-expanded') === 'true'`, 2000));
    const rowReply = await evaluate(`(() => {
      const key = document.querySelector('${REPLY_KEY}');
      const row = key.closest('.of-attn-item');
      const panelRow = row.nextElementSibling;
      const panel = panelRow?.querySelector('.of-ask-card');
      return {
        askFor: key.dataset.askFor || '', taskId: row.dataset.attnTask || '', panelFor: panelRow?.dataset.attnAskFor || '',
        variant: panel?.dataset.askVariant || '', shown: !!panel && !panel.hidden && panel.getBoundingClientRect().height > 0,
        focused: !!panel && document.activeElement === panel.querySelector('textarea'),
        hasHead: !!panel?.querySelector('.of-ask-head'), send: panel?.querySelector('[data-action="ask-send"]')?.textContent || '',
        rows: document.querySelectorAll('${DECK} .of-attn-item').length,
      };
    })()`);
    await blurActive();
    const rowReplyClosed = (await clickInDeck(REPLY_KEY)) && (await waitFor(`(() => {
      const key = document.querySelector('${REPLY_KEY}');
      const panel = key.closest('.of-attn-item').nextElementSibling?.querySelector('.of-ask-card');
      return key.getAttribute('aria-expanded') === 'false' && !!panel && panel.hidden;
    })()`, 2000));
    check(
      'PR-3F quiet runner: with no agent question the deck has no ask card and its zone takes no room; the runner is reachable; a tracked task waiting on the owner unfolds an inline answer box from the 回覆 key on its own row, and folds it again',
      f0.state.loaded && f0.state.runnerAvailable && f0.state.cards.length === 0 && f0.cards.length === 0 && f0.zoneHidden && f0.zoneH === 0
        && f0.count === '' && f0.replyKeys >= 1 && f0.state.ids.length >= f0.replyKeys && f0.state.ids.every((id) => id.startsWith('tt_task:'))
        && rowReplyOpened && rowReply.askFor === `tt_task:${rowReply.taskId}` && rowReply.panelFor === rowReply.taskId
        && rowReply.variant === 'inline' && rowReply.shown && rowReply.focused && !rowReply.hasHead && rowReply.send === '送出回覆並喚醒'
        && rowReply.rows >= 1 && rowReply.rows <= 4 && rowReplyClosed && f0.selects === 0,
      JSON.stringify({ state: f0.state, replyKeys: f0.replyKeys, zoneH: f0.zoneH, rowReply, rowReplyClosed }),
    );

    // -- 1. Two agents ask. The deck's own reload key pulls them past the server cache; they lead 等你決定.
    writeRunnerState({ 'clay-helper': [ITEM_DEPLOY], 'orbit-scout': [ITEM_NAMING] });
    const getsBefore = askGets.length;
    await reloadOfficeFromDeck();
    const asksArrived = await waitFor(`${SNAP}.blockedAsks.cards.length === 2`, 8000);
    await blurActive();
    await moveMouse(20, 10);
    await clearToastAndCard();
    await deckToTop();
    await sleep(350);
    const f1 = await evaluate(ASKS_PROBE);
    await auditShell('deck-asks-day');
    await auditWords();
    const shotF1 = await captureShot('01-command-deck-blocked-asks-day.png');
    const f1Deploy = f1.cards.find((c) => c.id === 'runner_item:413') || { options: [], style: {} };
    const f1Naming = f1.cards.find((c) => c.id === 'runner_item:77') || { options: [], style: {} };
    const f1Theme = await evaluate("document.querySelector('#officeView .of-root').dataset.ofTheme");
    check(
      'PR-3F deck cards (day): the reload key refetches with ?refresh=1; each agent question is a card above the task rows naming its Bot, project and item, with the background line and the question; options are keys with the asker\'s 建議 mark, plus an answer box and 送出回覆並喚醒',
      asksArrived && askGets.slice(getsBefore).includes('/api/office/blocked-asks?refresh=1') && f1Theme === 'day'
        && !f1.zoneHidden && f1.cards.length === 2 && f1.count === '可直答 2 則' && f1.firstRowTop !== null && f1.zoneTop < f1.firstRowTop
        && f1.cards.every((c) => c.variant === 'deck' && c.kind === 'runner_item' && c.pill === '等你回覆' && c.send === '送出回覆並喚醒' && c.input === '' && c.busy === 'false' && c.error === '')
        && f1Deploy.who === 'clay-helper' && f1Deploy.meta.includes('clay') && f1Deploy.meta.includes('#413')
        && f1Deploy.title === ITEM_DEPLOY.title && f1Deploy.context === ITEM_DEPLOY.question.gist && f1Deploy.question === ITEM_DEPLOY.question.text
        && f1Deploy.options.map((o) => o.label).join('|') === '直接全量上線|先灰度 10%|延到下週'
        && f1Deploy.options.map((o) => o.detail).join('|') === '今天就能完成，但沒有緩衝|多觀察一天，風險最低|等行銷活動結束再上'
        && f1Deploy.options.map((o) => o.rec).join(',') === 'false,true,false' && f1Deploy.options[1].badge === '建議'
        && f1Deploy.options.every((o) => o.pressed === 'false' && (o.badge === '') === !o.rec)
        && f1Deploy.options[1].style.color !== f1Deploy.options[0].style.color
        && f1Naming.who === 'orbit-scout' && f1Naming.meta.includes('#77') && f1Naming.options.length === 0 && f1Naming.question === ITEM_NAMING.question.text
        && f1.selects === 0,
      JSON.stringify({ gets: askGets.slice(getsBefore), count: f1.count, zoneTop: f1.zoneTop, firstRowTop: f1.firstRowTop, cards: f1.cards.map((c) => ({ ...c, style: undefined, options: c.options.map((o) => ({ ...o, style: undefined })) })) }),
    );
    check(
      'PR-3F pixel shell: every ask card and every option key has zero radius on all four corners and a 2px solid edge on all four sides',
      f1.cards.length === 2 && f1.cards.every((c) => c.style.radius === '0px 0px 0px 0px' && c.style.edge === '2px 2px 2px 2px solid')
        && f1Deploy.options.length === 3 && f1Deploy.options.every((o) => o.style.radius === '0px 0px 0px 0px' && o.style.edge === '2px 2px 2px 2px solid'),
      JSON.stringify({ cards: f1.cards.map((c) => c.style), options: f1Deploy.options.map((o) => o.style) }),
    );
    check('PR-3F screenshot: saved 01-command-deck-blocked-asks-day.png', existsSync(shotF1), shotF1);

    // -- 2. Night. Pick the suggested option, add a note (it survives the host refreshes that pass while typing),
    //       send with one real click: POST with CSRF + request id -> the fake CLI gets it on stdin -> toast, stamp.
    await setLighting('night');
    await ensureDeck(true);
    await clickSel(`${DECK} [data-boss-tab="overview"]`);
    await waitFor(`!!document.querySelector('${ASK_CARD('runner_item:413')}')`, 4000);
    await deckToTop();
    const seatedForStamp = await tele();
    const OPT_SUGGESTED = `${ASK_CARD('runner_item:413')} .of-ask-opt.is-recommended`;
    const INPUT_DEPLOY = `${ASK_CARD('runner_item:413')} textarea`;
    const SEND_DEPLOY = `${ASK_CARD('runner_item:413')} [data-action="ask-send"]`;
    const NOTE = '週五前完成，有問題先停';
    const pickedSuggested = await clickInDeck(OPT_SUGGESTED);
    const typedNote = await typeIn(INPUT_DEPLOY, NOTE);
    await sleep(1400); // host refreshes arrive meanwhile: the card under the caret must not be rebuilt
    const askDraftKept = await evaluate(`(() => {
      const input = document.querySelector(${JSON.stringify(INPUT_DEPLOY)});
      return {
        value: input?.value ?? null, focused: document.activeElement === input,
        pressed: [...document.querySelectorAll(${JSON.stringify(`${ASK_CARD('runner_item:413')} .of-ask-opt`)})].map((o) => o.getAttribute('aria-pressed')).join(','),
      };
    })()`);
    await moveMouse(20, 10);
    await startSeatSampler();
    const postsBeforeDeploy = askPosts.length;
    const sendsBeforeDeploy = runnerCalls('orchestration send').length;
    const sentDeploy = await clickInDeck(SEND_DEPLOY);
    let stampStem = '';
    const stampDeadline = Date.now() + 5000;
    while (Date.now() < stampDeadline && stampStem !== 'boss_stamp_down') stampStem = await stemNow();
    const toastAtStamp = await evaluate(FLOOR_TOAST);
    let shotF2 = await captureShot('02-command-deck-answered-stamp-night.png');
    let stampInShotF = stampStem === 'boss_stamp_down' && (await stemNow()) === 'boss_stamp_down';
    const deployGone = await waitFor(`!document.querySelector('${ASK_CARD('runner_item:413')}') && !${SNAP}.blockedAsks.cards.includes('runner_item:413')`, 5000);
    await sleep(1700);
    const deploy = lastPost();
    const deploySends = runnerCalls('orchestration send').slice(sendsBeforeDeploy);
    const deployCall = deploySends[0] || { argv: [], stdin: '', sessionEnv: ['?'] };
    const f2 = await evaluate(ASKS_PROBE);
    const f2Theme = await evaluate("document.querySelector('#officeView .of-root').dataset.ofTheme");
    check(
      'PR-3F answer by click: the picked option and the typed note stay in place across host refreshes; one real click on 送出回覆並喚醒 sends a single POST /api/office/blocked-asks/answer with the page CSRF token, JSON body and a fresh request id',
      seatedForStamp.inChair && pickedSuggested && typedNote && askDraftKept.value === NOTE && askDraftKept.focused && askDraftKept.pressed === 'false,true,false'
        && sentDeploy && askPosts.length === postsBeforeDeploy + 1 && deploy.post.url.endsWith('/api/office/blocked-asks/answer')
        && csrfToken !== '' && headerOf(deploy.post, 'X-CSRF-Token') === csrfToken && /^application\/json/.test(headerOf(deploy.post, 'Content-Type'))
        && !!deploy.body && deploy.body.kind === 'runner_item' && deploy.body.ask_id === 'runner_item:413' && deploy.body.bot_name === 'clay-helper'
        && deploy.body.item_number === 413 && deploy.body.selected_option === '先灰度 10%' && deploy.body.answer_text === NOTE
        && REQ_ID_RE.test(deploy.body.request_id) && Object.keys(deploy.body).sort().join(',') === 'answer_text,ask_id,bot_name,item_number,kind,request_id,selected_option'
        && askResponses.includes('200 /api/office/blocked-asks/answer'),
      JSON.stringify({ askDraftKept, posts: askPosts.length - postsBeforeDeploy, body: deploy.body, csrfOk: headerOf(deploy.post, 'X-CSRF-Token') === csrfToken, responses: askResponses.slice(-4) }),
    );
    check(
      'PR-3F wake-up: the runner CLI is called once with an argv list (bot, item, handoff, fixed subject, --body-file -, the same request id as --retry-request); the answer travels on stdin only and the child sees no runner session variable',
      deploySends.length === 1
        && deployCall.argv.join(' ') === `orchestration send --to bot:clay-helper --item 413 --type handoff --subject Owner decision on item #413 --body-file - --retry-request ${deploy.body?.request_id} --json`
        && deployCall.argv.length === 15 && deployCall.argv[9] === 'Owner decision on item #413'
        && deployCall.stdin.includes('Selected option: 先灰度 10%') && deployCall.stdin.includes(NOTE) && deployCall.stdin.includes('Question ref: ev413')
        && !deployCall.argv.some((a) => a.includes(NOTE) || a.includes('先灰度')) && deployCall.sessionEnv.length === 0,
      JSON.stringify(deployCall),
    );
    check(
      'PR-3F after the answer (night): the toast names the Bot that was woken, the card leaves the deck and stays gone although the runner still lists the item, the other question is untouched',
      f2Theme === 'night' && toastAtStamp.shown && toastAtStamp.text === '已回覆 clay-helper 並喚醒繼續處理' && deployGone
        && f2.cards.map((c) => c.id).join(',') === 'runner_item:77' && f2.count === '可直答 1 則' && f2.state.answeredRecent >= 1
        && runnerCalls('bot item list').length > 0,
      JSON.stringify({ toastAtStamp, deployGone, cards: f2.cards.map((c) => c.id), state: f2.state }),
    );

    // -- 3. The free-text question: typed answer, then two submits in the same tick -> one POST, one wake-up.
    const INPUT_NAMING = `${ASK_CARD('runner_item:77')} textarea`;
    const NAME_ANSWER = '就叫「晨星」';
    await deckToTop();
    const typedName = await typeIn(INPUT_NAMING, NAME_ANSWER);
    const postsBeforeNaming = askPosts.length;
    const sendsBeforeNaming = runnerCalls('orchestration send').length;
    await moveMouse(20, 10);
    const doubleSubmit = await evaluate(`(() => {
      const form = document.querySelector(${JSON.stringify(`${ASK_CARD('runner_item:77')} form`)});
      if (!form) return null;
      form.requestSubmit();
      form.requestSubmit();
      const card = form.closest('.of-ask-card');
      return {
        busy: card.getAttribute('aria-busy'), send: card.querySelector('[data-action="ask-send"]').textContent,
        sendDisabled: card.querySelector('[data-action="ask-send"]').disabled, inputDisabled: card.querySelector('textarea').disabled,
      };
    })()`);
    let stampStem2 = '';
    const stampDeadline2 = Date.now() + 5000;
    while (Date.now() < stampDeadline2 && stampStem2 !== 'boss_stamp_down') stampStem2 = await stemNow();
    if (!stampInShotF) { // the first shot missed the 0.8s burst: this second answer is taken instead
      shotF2 = await captureShot('02-command-deck-answered-stamp-night.png');
      stampInShotF = stampStem2 === 'boss_stamp_down' && (await stemNow()) === 'boss_stamp_down';
    }
    const namingToast = await evaluate(FLOOR_TOAST);
    const namingGone = await waitFor(`${SNAP}.blockedAsks.cards.length === 0 && !document.querySelector('${DECK} .of-ask-card.is-deck')`, 5000);
    await sleep(1700);
    const naming = lastPost();
    const namingSends = runnerCalls('orchestration send').slice(sendsBeforeNaming);
    const fStamp = await stopSeatSampler();
    const fStampRuns = await seatRuns(2, 'boss_stamp_down');
    const fStampEmotionRuns = await seatRuns(1, 'stamp');
    const fAfterStamp = await tele();
    const f3 = await evaluate(ASKS_PROBE);
    check(
      'PR-3F double submit: two submits of the same answer in one tick lock the card (busy, keys disabled, 送出中…) and reach the server once: one POST, one runner call, the typed text as the whole answer',
      typedName && !!doubleSubmit && doubleSubmit.busy === 'true' && doubleSubmit.sendDisabled && doubleSubmit.inputDisabled && doubleSubmit.send === '送出中…'
        && askPosts.length === postsBeforeNaming + 1 && namingSends.length === 1
        && naming.body?.ask_id === 'runner_item:77' && naming.body?.bot_name === 'orbit-scout' && naming.body?.selected_option === ''
        && naming.body?.answer_text === NAME_ANSWER && REQ_ID_RE.test(naming.body?.request_id || '') && naming.body.request_id !== deploy.body?.request_id
        && namingSends[0].stdin.includes(NAME_ANSWER) && !namingSends[0].stdin.includes('Selected option')
        && namingToast.text === '已回覆 orbit-scout 並喚醒繼續處理' && namingGone && f3.zoneHidden && f3.count === '',
      JSON.stringify({ doubleSubmit, posts: askPosts.length - postsBeforeNaming, body: naming.body, sends: namingSends.length, namingToast, zoneHidden: f3.zoneHidden }),
    );
    check(
      'PR-3F stamp: each delivered answer plays the seated Boss stamp sheet for ~0.8s and returns to the clipboard, still seated; the night screenshot is taken inside a burst with the toast on screen',
      fStampRuns.runs.length === 2 && fStampRuns.runs.every((ms) => ms >= 500 && ms <= 1700) && !fStampRuns.openEnded
        && fStampEmotionRuns.runs.length === 2 && fStamp.alwaysSeated
        && fStamp.stems.every((st) => st === 'boss_review_down' || st === 'boss_stamp_down')
        && fAfterStamp.emotion === 'review' && spriteIs(fAfterStamp, 'chair', 'boss_review_down')
        && stampInShotF && existsSync(shotF2),
      JSON.stringify({ fStampRuns, fStampEmotionRuns, fStamp, stampInShotF, shotF2 }),
    );
    await auditShell('deck-asks-night');
    await auditWords();

    // -- 4. A project drawer shows the questions of its own project right under the header. clay-helper asks
    //       again (item 500, while the answered 413 is still listed by the runner); Enter sends from the drawer.
    writeRunnerState({ 'clay-helper': [ITEM_DEPLOY, ITEM_ROLLBACK], 'orbit-scout': [ITEM_NAMING] });
    await reloadOfficeFromDeck();
    const rollbackArrived = await waitFor(`${SNAP}.blockedAsks.cards.join(',') === 'runner_item:500'`, 8000);
    await setLighting('day');
    await ensureDeck(false);
    await sendKey('f', 'KeyF');
    await sleep(500);
    await moveMouse(20, 10);
    const clayPtF = await evaluate(`(() => {
      const s = ${SNAP};
      const pod = s.projectPods.find((p) => p.projectId === 'clay' && p.isPrimary) || s.projectPods.find((p) => p.projectId === 'clay');
      const stage = document.querySelector('#officeView .of-stage').getBoundingClientRect();
      const cam = s.camera;
      return {
        x: stage.left + (pod.podRect.x + pod.podRect.w / 2 - cam.x) * cam.zoom + cam.viewW / 2,
        y: stage.top + (pod.podRect.y + pod.podRect.h / 2 - cam.y) * cam.zoom + cam.viewH / 2,
      };
    })()`);
    await moveMouse(clayPtF.x, clayPtF.y);
    for (const clickCount of [1, 2]) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: clayPtF.x, y: clayPtF.y, button: 'left', clickCount });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: clayPtF.x, y: clayPtF.y, button: 'left', clickCount });
    }
    const clayDrawerOpenF = await waitFor(`${SNAP}.drawer.roomId === ${JSON.stringify(CLAY)}`, 4000);
    await moveMouse(20, 10);
    await clearToastAndCard();
    await sleep(500);
    const DRAWER = '#officeView .of-root .of-drawer';
    const DRAWER_PROBE = `(() => {
      const d = document.querySelector('${DRAWER}');
      const zone = d.querySelector('[data-role="drawer-asks"]');
      const top = (el) => (el ? el.getBoundingClientRect().top : null);
      const bottom = (el) => (el ? el.getBoundingClientRect().bottom : null);
      const cards = [...zone.querySelectorAll('.of-ask-card')];
      const cs = (el) => getComputedStyle(el);
      return {
        room: d.dataset.roomId, zoneHidden: zone.hidden, project: zone.dataset.projectId,
        head: zone.querySelector('.of-drawer-asks-head .of-pill')?.textContent || '',
        count: zone.querySelector('[data-role="drawer-asks-count"]')?.textContent || '',
        zoneTop: top(zone), zoneBottom: bottom(zone), quickBottom: bottom(d.querySelector('.of-drawer-quick')), rosterTop: top(d.querySelector('.of-drawer-roster')),
        drawerW: Math.round(d.getBoundingClientRect().width),
        cards: cards.map((c) => ({
          id: c.dataset.askId, variant: c.dataset.askVariant, who: c.querySelector('.of-ask-who')?.textContent || '',
          title: c.querySelector('.of-ask-title')?.textContent || '', question: c.querySelector('.of-ask-question')?.textContent || '',
          hasContext: !!c.querySelector('.of-ask-context'), options: [...c.querySelectorAll('.of-ask-opt-label')].map((o) => o.textContent),
          recommended: c.querySelector('.of-ask-opt.is-recommended .of-ask-opt-label')?.textContent || '',
          send: c.querySelector('[data-action="ask-send"]')?.textContent || '',
          radius: cs(c).borderTopLeftRadius + ' ' + cs(c).borderBottomRightRadius, edge: cs(c).borderLeftWidth + ' ' + cs(c).borderLeftStyle,
          inside: c.getBoundingClientRect().right <= d.getBoundingClientRect().right && c.getBoundingClientRect().left >= d.getBoundingClientRect().left,
        })),
        replyKeys: [...d.querySelectorAll('.of-mtask-row [data-action="ask-reply"]')].map((b) => b.dataset.askFor),
        taskRows: d.querySelectorAll('.of-mtask-row').length,
      };
    })()`;
    const f4 = await evaluate(DRAWER_PROBE);
    await auditShell('drawer-asks');
    await auditWords();
    const shotF3 = await captureShot('03-drawer-inline-ask-card.png');
    const INPUT_ROLLBACK = `${ASK_CARD('runner_item:500', DRAWER)} textarea`;
    const typedRollback = await typeIn(INPUT_ROLLBACK, '先用 1%，穩定後再放寬', mouseClickSel);
    const postsBeforeRollback = askPosts.length;
    await sendKey('Enter', 'Enter');
    const rollbackSent = await waitFor(`!document.querySelector('${ASK_CARD('runner_item:500', DRAWER)}')`, 5000);
    const rollbackToast = await evaluate(FLOOR_TOAST);
    const rollback = lastPost();
    await sleep(600);
    const f4After = await evaluate(DRAWER_PROBE);
    const f4Card = f4.cards[0] || {};
    check(
      'PR-3F project drawer: the clay drawer shows clay-helper\'s open question as a compact card between the quick bar and the roster (有待答問題, zero radius, 2px edge, inside the 380px shell); the question answered a moment ago is not offered again',
      rollbackArrived && clayDrawerOpenF && f4.room === CLAY && f4.project === 'clay' && !f4.zoneHidden && f4.head === '有待答問題' && f4.count === '1 則'
        && f4.cards.length === 1 && f4Card.id === 'runner_item:500' && f4Card.variant === 'drawer' && f4Card.who === 'clay-helper'
        && f4Card.title === ITEM_ROLLBACK.title && f4Card.question === ITEM_ROLLBACK.question.text && !f4Card.hasContext
        && f4Card.options.join('|') === '1%|3%' && f4Card.recommended === '1%' && f4Card.send === '送出回覆並喚醒'
        && f4Card.radius === '0px 0px' && f4Card.edge === '2px solid' && f4Card.inside && f4.drawerW === 380
        && f4.zoneTop >= f4.quickBottom - 0.5 && f4.zoneBottom <= f4.rosterTop + 0.5 && existsSync(shotF3),
      JSON.stringify({ ...f4, shotF3 }),
    );
    check(
      'PR-3F answer by Enter (drawer): typing in the card and pressing Enter sends the answer for that item, the toast names the Bot, the card leaves and the empty zone hides',
      typedRollback && askPosts.length === postsBeforeRollback + 1 && rollbackSent
        && rollback.body?.ask_id === 'runner_item:500' && rollback.body?.item_number === 500 && rollback.body?.bot_name === 'clay-helper'
        && rollback.body?.selected_option === '' && rollback.body?.answer_text === '先用 1%，穩定後再放寬' && REQ_ID_RE.test(rollback.body?.request_id || '')
        && headerOf(rollback.post, 'X-CSRF-Token') === csrfToken && rollbackToast.text === '已回覆 clay-helper 並喚醒繼續處理'
        && f4After.zoneHidden && f4After.cards.length === 0,
      JSON.stringify({ body: rollback.body, rollbackToast, zoneHidden: f4After.zoneHidden }),
    );

    // -- 5. A tracked task that waits on the owner is answered from its own row in the drawer. The sandbox has no
    //       wake route, so the reply is recorded and the toast says so instead of claiming a wake-up.
    const taskAskFor = f4After.replyKeys[0] || '';
    const taskIdF = taskAskFor.replace(/^tt_task:/, '');
    const ROW_REPLY = `${DRAWER} .of-mtask-row [data-action="ask-reply"][data-ask-for="${taskAskFor}"]`;
    const scrollClick = async (sel) => {
      await evaluate(`document.querySelector(${JSON.stringify(sel)})?.scrollIntoView({ block: 'center' })`);
      await sleep(150);
      return mouseClickSel(sel);
    };
    const taskReplyOpened = taskAskFor !== '' && (await scrollClick(ROW_REPLY));
    const TASK_PANEL = `${DRAWER} .of-mtask-row .of-ask-card[data-ask-id="${taskAskFor}"]`;
    const taskPanelFocused = await waitFor(`document.activeElement === document.querySelector(${JSON.stringify(`${TASK_PANEL} textarea`)})`, 2000);
    if (taskPanelFocused) await cdp.send('Input.insertText', { text: '同意，照原計畫進行' });
    const taskPanel = await evaluate(`(() => {
      const panel = document.querySelector(${JSON.stringify(TASK_PANEL)});
      const row = panel?.closest('.of-mtask-row');
      return {
        variant: panel?.dataset.askVariant || '', kind: panel?.dataset.askKind || '', rowTask: row?.dataset.taskId || '',
        title: row?.querySelector('.of-mtask-title')?.textContent || '', shown: !!panel && !panel.hidden && panel.getBoundingClientRect().height > 0,
      };
    })()`);
    const postsBeforeTask = askPosts.length;
    const runnerSendsBeforeTask = runnerCalls('orchestration send').length;
    const taskSendClicked = await scrollClick(`${TASK_PANEL} [data-action="ask-send"]`);
    const taskPosted = await waitFor(`!document.querySelector(${JSON.stringify(TASK_PANEL)})`, 5000);
    const taskToast = await evaluate(FLOOR_TOAST);
    const taskPost = lastPost();
    const taskKeyGone = await waitFor(`!document.querySelector(${JSON.stringify(ROW_REPLY)}) && !${SNAP}.blockedAsks.ids.includes(${JSON.stringify(taskAskFor)})`, 6000);
    check(
      'PR-3F tracked task: its row in the drawer carries a 回覆 key; the unfolded box sends kind tt_task for that task without touching the runner, the toast says the reply was recorded (no wake route in the sandbox), and the row loses its key',
      taskReplyOpened && taskPanelFocused && taskPanel.shown && taskPanel.variant === 'inline' && taskPanel.kind === 'tt_task' && taskPanel.rowTask === taskIdF
        && taskSendClicked && taskPosted && askPosts.length === postsBeforeTask + 1
        && taskPost.body?.kind === 'tt_task' && taskPost.body?.ask_id === taskAskFor && taskPost.body?.task_id === taskIdF
        && taskPost.body?.answer_text === '同意，照原計畫進行' && REQ_ID_RE.test(taskPost.body?.request_id || '')
        && Object.keys(taskPost.body || {}).sort().join(',') === 'answer_text,ask_id,kind,request_id,selected_option,task_id'
        && runnerCalls('orchestration send').length === runnerSendsBeforeTask
        && taskToast.text === `已記錄回覆：${taskPanel.title}（尚未設定喚醒通道）` && taskKeyGone,
      JSON.stringify({ taskAskFor, taskPanel, body: taskPost.body, taskToast, taskKeyGone }),
    );
    check(
      'PR-3F network: every blocked-asks request of the run answered 200 (list and answers), all of them same-origin',
      askResponses.length >= 6 && askResponses.every((r) => r.startsWith('200 /api/office/blocked-asks'))
        && askPosts.length === 4 && askPosts.every((p) => p.url.startsWith(bootOrigin)),
      JSON.stringify({ responses: askResponses.length, bad: askResponses.filter((r) => !r.startsWith('200 ')), posts: askPosts.length }),
    );
    await sendKey('Escape', 'Escape');
    await blurActive();
    await waitFor(`${SNAP}.drawer.roomId === ''`, 3000);

    // =========================================================================
    // Answer one item from the Boss tab and one from the NPC. The runner keeps
    // listing both while it catches up, so the post-answer refresh also tests replay.
    const extra = n => askItem(n, 'clay-helper', '確認交付範圍 ' + n, '等待驗收', '是否交付？',
      [{ label: '同意交付', recommended: true }]);
    writeRunnerState({ 'clay-helper': [extra(701), extra(702)] });
    await clickSel('#approvalOpen');
    const center = '[data-role="approval-list"]';
    const npc = '[data-role="npc-approvals"]';
    const clayAgent = `${SNAP}.agents.find(a=>a.homeRoomId==='${CLAY}')`;
    const inboxReady = await waitFor(`document.querySelector('${center} [data-ask-id="runner_item:701"]') && ${clayAgent}?.approvalCount>=2`, 22000);
    const beforeCount = await evaluate(`${clayAgent}?.approvalCount`);
    const answerItem = async (scope, id) => {
      const sel = ASK_CARD('runner_item:' + id, scope);
      await clickSel(sel + ' [data-ask-option="0"]');
      await clickSel(sel + ' [data-action="ask-send"]');
      return waitFor(`!document.querySelector('[data-approval-id="runner_item:${id}"]')`, 6000);
    };
    const centerSent = inboxReady && await answerItem(center, 701);
    await clickSel('[data-action="close-boss-hud"]');
    await blurActive();
    const clayName = await evaluate(`${clayAgent}?.label`);
    await sendPaletteChord(4);
    await waitFor(PALETTE_OPEN, 3000);
    await paletteFind('派工給');
    await paletteRun('派工給 ' + clayName);
    const npcReady = await waitFor(`!!document.querySelector('${npc} [data-ask-id="runner_item:702"]')
      && !document.querySelector('${npc} [data-ask-id="runner_item:701"]') && ${clayAgent}.approvalCount === ${beforeCount} - 1`, 4000);
    await sleep(350);
    await captureShot('approval-npc.png');
    const npcSent = npcReady && await answerItem(npc, 702);
    await blurActive();
    await clickSel('#approvalOpen');
    const synced = await waitFor(`!!document.querySelector('${center}') && ${clayAgent}.approvalCount === ${beforeCount} - 2 &&
      !document.querySelector('${center} [data-ask-id^="runner_item:"]') &&
      Number(document.querySelector('[data-role="approval-count"]').textContent) === document.querySelectorAll('[data-approval-id]').length`, 5000);
    check('Approvals: Boss reply clears NPC card and bubble, NPC reply clears Boss card and shell badge',
      inboxReady && centerSent && npcReady && npcSent && synced && askPosts.length === 6,
      JSON.stringify({ inboxReady, centerSent, npcReady, npcSent, synced, beforeCount }));
    await clickSel('button[data-boss-tab="overview"]');
    await clickSel('[data-action="close-boss-hud"]');
    await blurActive();
    await clearToastAndCard();

    // PR-D2. Dual-seat Command Room: clicking Chief Dispatcher selects the
    //        dispatcher seat, opens the Fixed Target Info Card, and opens the
    //        War Room Inspector Drawer showing both dispatcher & commander roles.
    // =========================================================================
    const warDual = await evaluate(`(() => {
      const s = ${SNAP};
      const disp = s.agents.find((a) => a.id === 'agent:dept:dispatch') || null;
      const cmd = s.agents.find((a) => a.id === 'agent:dept:spec') || null;
      return { disp, cmd };
    })()`);
    let dispSelected = false;
    let dispCardProbe = null;
    let warDrawerOpen = false;
    let warDrawerProbe = null;
    if (warDual.disp && warDual.cmd) {
      await focusCameraWorldAt(466, 400, 1.0);
      await sleep(300);
      const dispPt = await worldToClient(warDual.disp.x, warDual.disp.y - 40);
      await clickCanvasPoint(dispPt.x, dispPt.y);
      dispSelected = await waitFor(`${SNAP}.selectedAgentId === 'agent:dept:dispatch'`, 3000);
      await sleep(250);
      dispCardProbe = await evaluate(`(() => {
        const root = document.querySelector('#officeView .of-root');
        const s = root.getOfficeViewSnapshot();
        const card = root.querySelector('.of-status-card');
        return {
          visible: !card.hidden && s.statusPopover.visible,
          anchor: s.statusPopover.anchor,
          agentId: s.statusPopover.agentId,
          title: card.querySelector('.of-rc-title')?.textContent || '',
          text: card.textContent || '',
          buttons: [...card.querySelectorAll('.of-rc-actions > button')].map((b) => b.textContent).join('|'),
        };
      })()`);
      await mouseClickSel('#officeView .of-status-card [data-slot="detail"]');
      warDrawerOpen = await waitFor(`${SNAP}.drawer.roomId === 'dept:spec'`, 3000);
      await sleep(250);
      warDrawerProbe = await evaluate(`(() => {
        const d = document.querySelector(${JSON.stringify(DRAWER)});
        const s = ${SNAP};
        return {
          open: !!d && !d.hidden && d.getBoundingClientRect().width > 0,
          roomId: s.drawer.roomId,
          text: d?.textContent || '',
        };
      })()`);
      await auditShell('prd2-dispatcher-drawer');
      await auditWords();
      await sendKey('Escape', 'Escape');
      await waitFor(`${SNAP}.drawer.roomId === ''`, 3000);
      await sendKey('Escape', 'Escape');
    }
    check(
      'PR-D2 Command Room Chief Dispatcher: clicking Chief Dispatcher opens Fixed Target Info Card (總指揮 + 受理／分流／派工) and 詳情 (E) opens the War Room Inspector Drawer showing both roles',
      Boolean(warDual.disp && warDual.cmd)
        && warDual.disp.homeRoomId === 'dept:spec' && warDual.cmd.homeRoomId === 'dept:spec'
        && warDual.disp.inChair === true && Math.round(warDual.disp.x) === 428 && Math.round(warDual.disp.y) === 400
        && dispSelected && dispCardProbe?.visible && dispCardProbe?.anchor === 'select'
        && dispCardProbe?.agentId === 'agent:dept:dispatch'
        && dispCardProbe?.title.includes('總指揮') && dispCardProbe?.text.includes('受理／分流／派工')
        && dispCardProbe?.buttons === '交辦 (T)|詳情 (E)|對焦'
        && warDrawerOpen && warDrawerProbe?.open && warDrawerProbe?.roomId === 'dept:spec'
        && warDrawerProbe?.text.includes('總指揮') && warDrawerProbe?.text.includes('指揮官'),
      JSON.stringify({ warDual, dispSelected, dispCardProbe, warDrawerOpen, warDrawerTextLen: warDrawerProbe?.text?.length || 0 }),
    );

    // -- Dispatch once, on time: work handed over while the Office is closed is history by the time it reopens (no
    //    courier replays it), and a hand-over that happens while the Office is open sends one courier per real event
    //    row, right away.
    const FEED_ROWS = (title) => `fetch('/api/office/handoffs?limit=100').then((r) => r.json())
      .then((d) => d.handoffs.filter((h) => String(h.title || '').includes(${JSON.stringify(title)})).map((h) => h.to_stage))`;
    const quickDispatch = (title) => evaluate(`fetch('/api/studio/dispatch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': document.querySelector('meta[name=csrf]')?.content || '' },
      body: JSON.stringify({ request_id: crypto.randomUUID(), project: 'orbit', title: ${JSON.stringify(title)}, priority: 2, wake: false }),
    }).then((r) => r.status)`);
    const OFFICE_UP = "!!document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot";
    await waitFor(COURIERS_IDLE, 40000);
    await watchCouriers(); // keeps counting across the view switch: the reopened Office starts with every courier at home
    await clickSel('#list');
    const officeClosed = await waitFor("!document.querySelector('#officeView .of-root') && document.getElementById('officeView').hidden", 6000);
    const awayStatus = await quickDispatch('辦公室關閉期間的派工');
    const awayRows = await evaluate(FEED_ROWS('辦公室關閉期間的派工'));
    await sleep(900);
    const asksBeforeReturn = handoffFeedAsks.length;
    await clickSel('#navOffice');
    const officeBack = await waitFor(OFFICE_UP, 12000);
    await waitUntil(() => handoffFeedAsks.length > asksBeforeReturn, 6000);
    await sleep(4500); // several frames past the first refresh: a replay would be on the floor by now
    const replayRuns = await courierRuns();
    const returnAsks = handoffFeedAsks.slice(asksBeforeReturn).map((a) => a.query);
    check(
      'dispatch once: reopening the Office replays no courier for work handed over while it was closed (the feed restarts at the newest row)',
      officeClosed && awayStatus === 201 && awayRows.length >= 1 && officeBack && returnAsks[0] === 'limit=1' && replayRuns.length === 0,
      JSON.stringify({ officeClosed, awayStatus, awayRows, officeBack, returnAsks: returnAsks.slice(0, 3), replayRuns }),
    );

    await watchCouriers();
    const liveSentAt = Date.now();
    const liveStatus = await quickDispatch('辦公室開著時的即時派工');
    const liveAnsweredAt = Date.now();
    const liveStarted = await waitFor('(window.__courierWatch?.runs || []).length >= 1', 8000);
    const liveRows = await evaluate(FEED_ROWS('辦公室開著時的即時派工'));
    await sleep(3500); // a second, duplicate courier would have set off by now
    await waitFor(COURIERS_IDLE, 40000);
    const liveRuns = await courierRuns();
    const liveDelayMs = liveRuns.length ? liveRuns[0].at - liveAnsweredAt : -1;
    check(
      'dispatch on time: a hand-over made while the Office is open sends one courier per real event row, within 5s of the event',
      liveStatus === 201 && liveStarted && liveRows.length >= 1 && liveRuns.length === liveRows.length
        && liveRuns[0].at >= liveSentAt && liveDelayMs <= 5000,
      JSON.stringify({ liveStatus, liveRows, runs: liveRuns.map((r) => [r.courier, r.room, r.task]), liveDelayMs }),
    );

    // =========================================================================
    // SG slice. Steins;Gate characters (kurisu / kyouma), the side table with the divergence meter by the Boss doorway
    //           (click or walk-up E -> modal: 01 時間 / 02 世界線, the 1.048596 convergence, nothing fetched), and the
    //           Command Room with the tactical console (wall display, both seats, 交辦, drawer staff casting).
    // =========================================================================
    const SG_IDS = ['kurisu', 'kyouma'];
    const SG_STAND = ['down_idle', 'down_walk_a', 'down_walk_b', 'up_idle', 'up_walk_a', 'up_walk_b', 'right_idle', 'right_walk_a', 'right_walk_b',
      'work_right', 'work_up', 'work_down', 'coffee_left'];
    const SG_CHAIR = ['frustrated_down', 'frustrated_up', 'happy_down', 'happy_up', 'rock_down', 'rock_up', 'rush_down', 'rush_up',
      'think_down', 'think_up', 'work_left'];
    const SG_FILES = [
      ...SG_IDS.flatMap((id) => SG_STAND.map((p) => `sprites/special/${id}_${p}.png`)),
      ...SG_IDS.flatMap((id) => SG_CHAIR.map((p) => `sprites/chair_actions/${id}_${p}.png`)),
      'props/divergence_table_day.png', 'props/divergence_table_night.png',
    ];
    const sgArtProbe = await evaluate(`Promise.all(${JSON.stringify(SG_FILES)}.map(async (rel) => {
      try {
        const res = await fetch('/assets/office/' + rel);
        const blob = await res.blob();
        const bmp = await createImageBitmap(blob);
        const table = rel.startsWith('props/divergence_table_');
        const ok = res.status === 200 && blob.type === 'image/png' && bmp.width > 0 && bmp.height > 0
          && (!table || (bmp.width === 96 && bmp.height === 84))
          && (!/_(down|up|right)_(idle|walk_[ab])\\.png$/.test(rel) || (bmp.width === 128 && bmp.height === 136));
        return ok ? null : [rel, res.status, blob.type, bmp.width, bmp.height];
      } catch (err) {
        return [rel, String(err)];
      }
    }))`);
    const sgArtBad = sgArtProbe.filter(Boolean);
    check(
      'SG slice art: 48 kurisu / kyouma sheets (26 standing + walking, 22 chair actions) and the 2 side-table props are served 200 image/png at native size',
      SG_FILES.length === 50 && sgArtProbe.length === 50 && sgArtBad.length === 0,
      JSON.stringify({ files: sgArtProbe.length, bad: sgArtBad }),
    );

    // -- Picker: both cards are offered with their loaded portraits; saving one puts that character on the floor
    await blurActive();
    for (let i = 0; i < 3; i += 1) { await sendKey('Escape', 'Escape'); await sleep(120); }
    await ensureDeck(false);
    const sgPickerOpened = (await sceneClick('#officeView [data-control="avatar"]')) && (await waitFor(AVATAR_OPEN, 3000));
    await waitFor(`[...document.querySelectorAll('${AVATAR_POP} .of-char-grid [data-boss-char-card] img')].every((img) => img.complete && img.naturalWidth > 0)`, 5000);
    const sgCards = await evaluate(`[...document.querySelectorAll('${AVATAR_POP} .of-char-grid [data-boss-char-card]')].map((card) => {
      const img = card.querySelector('img');
      const r = card.getBoundingClientRect();
      return {
        id: card.dataset.bossCharCard, text: card.textContent, img: img ? new URL(img.src).pathname : '', loaded: !!img && img.complete && img.naturalWidth > 0,
        w: Math.round(r.width), h: Math.round(r.height), clipped: card.scrollWidth > card.clientWidth + 1,
      };
    })`);
    await auditShell('sg-picker');
    await captureShot('sg-01-character-picker-sg.png');
    await sendKey('Escape', 'Escape');
    await waitFor(`!(${AVATAR_OPEN})`, 3000);
    const sgCard = (id) => sgCards.find((c) => c.id === id) || null;
    check(
      'SG slice picker: 牧瀨紅莉棲 and 鳳凰院凶真 (Steins;Gate) are the 7th and 8th cards, each with its own loaded portrait and unclipped label',
      sgPickerOpened && sgCards.length === 18 && sgCards[6].id === 'kurisu' && sgCards[7].id === 'kyouma'
        && sgCard('kurisu').text === '牧瀨紅莉棲Steins;Gate' && sgCard('kyouma').text === '鳳凰院凶真Steins;Gate'
        && SG_IDS.every((id) => sgCard(id).loaded && sgCard(id).img === `/assets/office/sprites/special/${id}_down_idle.png` && !sgCard(id).clipped
          && sgCard(id).w === sgCards[1].w && sgCard(id).h === sgCards[1].h),
      JSON.stringify(sgCards.slice(5)),
    );

    // -- Walking: on the open concourse each character walks the four directions and the four diagonals on their own
    //    sheets (left = the right sheet mirrored), and stands on the idle sheet of the way they face
    const SG_SPOT = { x: 1180, y: 700 };
    const sgWalkOut = async () => {
      await focusCameraWorldAt(SG_SPOT.x, SG_SPOT.y - 60, 1.0);
      const pt = await worldToClient(SG_SPOT.x, SG_SPOT.y);
      await clickCanvasPoint(pt.x, pt.y);
      await moveMouse(20, 10);
      return waitFor(`(() => { const b = ${SNAP}.boss; return !b.inChair && b.pathLen === 0 && b.pose === 'idle' && Math.hypot(b.x - ${SG_SPOT.x}, b.y - ${SG_SPOT.y}) < 28; })()`, 25000);
    };
    const sgLeg = async (keys, holdMs = 400) => {
      const from = await evaluate(`(() => { const b = ${SNAP}.boss; return { x: b.x, y: b.y }; })()`);
      await evaluate(`(() => {
        const root = document.querySelector('#officeView .of-root');
        clearInterval(window.__sgTimer);
        window.__sgStems = [];
        window.__sgTimer = setInterval(() => {
          const s = root.getOfficeViewSnapshot();
          const sp = s.frame.bossSprite || {};
          if (s.boss.pose === 'walk') window.__sgStems.push((sp.layer || '') + ':' + (sp.stem || '') + ':' + (sp.flipX ? 1 : 0));
        }, 25);
      })()`);
      for (const [key, code] of keys) await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, text: key });
      await sleep(holdMs);
      for (const [key, code] of keys) await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code });
      await waitFor(`${SNAP}.boss.pose === 'idle'`, 3000);
      await sleep(260);
      const out = await evaluate(`(() => {
        clearInterval(window.__sgTimer);
        const s = ${SNAP};
        const sp = s.frame.bossSprite || {};
        return {
          x: s.boss.x, y: s.boss.y, facing: s.boss.facing, walked: [...new Set(window.__sgStems)].sort(),
          still: (sp.layer || '') + ':' + (sp.stem || '') + ':' + (sp.flipX ? 1 : 0),
        };
      })()`);
      return { dx: Math.round(out.x - from.x), dy: Math.round(out.y - from.y), facing: out.facing, walked: out.walked, still: out.still };
    };
    const SG_LEGS = [
      ['right', [['d', 'KeyD']], 1, 0], ['left', [['a', 'KeyA']], -1, 0], ['down', [['s', 'KeyS']], 0, 1], ['up', [['w', 'KeyW']], 0, -1],
      ['down-right', [['s', 'KeyS'], ['d', 'KeyD']], 1, 1], ['up-left', [['w', 'KeyW'], ['a', 'KeyA']], -1, -1],
      ['down-left', [['s', 'KeyS'], ['a', 'KeyA']], -1, 1], ['up-right', [['w', 'KeyW'], ['d', 'KeyD']], 1, -1],
    ];
    // A straight leg is painted from one direction's sheets. A diagonal has no sheet of its own: it is painted from
    // the sheets of the two directions held (the vertical one, or the horizontal one mirrored for left), never others.
    const sgLegOk = (cid, [name, , sx, sy], leg) => {
      const own = new RegExp(`^sprite:${cid}_(down|up|right)_(idle|walk_a|walk_b):[01]$`);
      const sheets = [];
      if (sx) sheets.push([`sprite:${cid}_right_`, `:${sx < 0 ? 1 : 0}`]);
      if (sy) sheets.push([`sprite:${cid}_${sy > 0 ? 'down' : 'up'}_`, ':0']);
      const allowed = (s) => sheets.some(([head, tail]) => s.startsWith(head) && s.endsWith(tail));
      const stem = leg.facing === 'left' ? 'right' : leg.facing;
      const still = `sprite:${cid}_${stem}_idle:${leg.facing === 'left' ? 1 : 0}`;
      return leg.walked.length > 0 && leg.walked.every((s) => own.test(s) && allowed(s)) && leg.walked.some((s) => /_walk_[ab]:/.test(s))
        && leg.still === still && allowed(still)
        && (sx ? leg.dx * sx >= 20 : Math.abs(leg.dx) <= 12) && (sy ? leg.dy * sy >= 20 : Math.abs(leg.dy) <= 12)
        && (name.includes('-') || leg.facing === name);
    };
    const sgWalks = {};
    for (const cid of SG_IDS) {
      const set = await setBossCharacter(cid);
      const out = await sgWalkOut();
      const legs = {};
      for (const leg of SG_LEGS) legs[leg[0]] = await sgLeg(leg[1]);
      sgWalks[cid] = { set, out, legs, ok: set && out && SG_LEGS.every((leg) => sgLegOk(cid, leg, legs[leg[0]])) };
      if (cid === 'kyouma') await captureShot('sg-02-kyouma-walking-concourse.png');
    }
    check(
      'SG slice walking: as the Boss, kurisu and kyouma each walk right / left / up / down and all four diagonals on their own walk sheets (left mirrored), then stand on the idle sheet of the way they face',
      SG_IDS.every((cid) => sgWalks[cid].ok),
      JSON.stringify(Object.fromEntries(SG_IDS.map((cid) => [cid, {
        set: sgWalks[cid].set, out: sgWalks[cid].out,
        bad: SG_LEGS.filter((leg) => !sgLegOk(cid, leg, sgWalks[cid].legs[leg[0]])).map((leg) => [leg[0], sgWalks[cid].legs[leg[0]]]),
      }]))),
    );

    // -- The side table: painted with the live clock on its tubes, never in the way of the Boss door
    const DM_POP = '#officeView [data-panel="divergence-pop"]';
    const DM_OPEN = `document.querySelector('${DM_POP}')?.hidden === false`;
    const dmFrame = () => evaluate(`${SNAP}.frame.divergenceMeter`);
    const dmState = () => evaluate(`(() => {
      const pop = document.querySelector('${DM_POP}');
      const card = pop.querySelector('.of-dm-card');
      if (pop.hidden || !card) return { open: false, snapOpen: ${SNAP}.divergenceOpen };
      const cell = (name) => { const n = card.querySelector('[data-dm-cell="' + name + '"]'); return n && !n.hidden && n.getClientRects().length ? n.querySelector('.of-dm-value').textContent : null; };
      const r = card.getBoundingClientRect();
      const canvas = card.querySelector('canvas.of-dm-canvas');
      const cr = canvas.getBoundingClientRect();
      const link = card.querySelector('a.of-dm-link');
      const px = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      let lit = 0;
      for (let i = 0; i < px.length; i += 16) if (px[i] > 200 && px[i + 1] > 90 && px[i + 3] > 200) lit += 1;
      return {
        open: true, snapOpen: ${SNAP}.divergenceOpen, ...card.dataset,
        brand: card.querySelector('.of-dm-brand').textContent, kicker: card.querySelector('.of-dm-kicker').textContent,
        tabs: [...card.querySelectorAll('.of-dm-tab')].map((t) => [t.dataset.dmMode, t.textContent, t.getAttribute('aria-selected')]),
        date: cell('date'), clock: cell('clock'), observed: cell('reading'), target: cell('target'), error: cell('error'), score: cell('score'),
        grade: card.querySelector('.of-dm-grade')?.getClientRects().length ? card.querySelector('.of-dm-grade').textContent : null,
        verdict: card.querySelector('.of-dm-verdict-title')?.getClientRects().length ? card.querySelector('.of-dm-verdict-title').textContent : null,
        buttons: [...card.querySelectorAll('.of-dm-actions button')].filter((b) => b.getClientRects().length).map((b) => b.textContent),
        link: link ? { text: link.textContent, href: link.getAttribute('href'), target: link.target, rel: link.rel, tag: link.tagName } : null,
        box: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        inView: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
        overflow: [...card.querySelectorAll('*')].filter((n) => n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).overflowX !== 'visible').map((n) => n.className).slice(0, 4),
        canvas: { w: canvas.width, h: canvas.height, cssW: Math.round(cr.width), cssH: Math.round(cr.height), lit },
        bg: getComputedStyle(card).backgroundColor, border: getComputedStyle(card).borderTopColor, radius: getComputedStyle(card).borderTopLeftRadius,
        focusInside: card.contains(document.activeElement),
      };
    })()`);
    const dmWaitSettled = () => waitFor(`document.querySelector('${DM_POP} .of-dm-card')?.dataset.rolling === 'false'`, 4000);
    const localClock = () => evaluate("(() => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds(); })()");
    const clockOf = (reading) => Number(reading.slice(2, 4)) * 3600 + Number(reading.slice(4, 6)) * 60 + Number(reading.slice(6, 8));
    const clockNear = (reading, now) => { const d = Math.abs(clockOf(reading) - now); return Math.min(d, 86400 - d) <= 3; };
    const sgExtBefore = requests.filter((u) => !u.startsWith(bootOrigin) && !u.startsWith('data:') && u !== 'about:blank').length;

    await setLighting('night');
    await focusCameraWorldAt(1040, 610, 1.75);
    await moveMouse(20, 10);
    await sleep(400);
    const dmNight = await dmFrame();
    const dmNightNow = await localClock();
    await setLighting('day');
    await sleep(400);
    const dmDay = await dmFrame();
    // Out of the suite through the door, round the table and back: the Boss arrives each time
    const sgWalkTo = async (wx, wy, tol = 14) => {
      const pt = await worldToClient(wx, wy);
      await clickCanvasPoint(pt.x, pt.y);
      const ok = await waitFor(`(() => { const b = ${SNAP}.boss; return b.pathLen === 0 && Math.hypot(b.x - ${wx}, b.y - ${wy}) < ${tol}; })()`, 20000);
      return ok;
    };
    const dmDoorIn = await sgWalkTo(908, 520);
    const dmDoorOut = await sgWalkTo(1010, 660);
    const dmBossAt = await evaluate(`(() => { const b = ${SNAP}.boss; return { x: Math.round(b.x), y: Math.round(b.y), roomId: b.roomId || '' }; })()`);
    check(
      'SG slice side table: painted by the Boss doorway in the theme of the scene with the local time 0.HHMMSS on its eight tubes; the Boss still walks in and out of the suite past it',
      !!dmNight && dmNight.key === 'divergence_table_night' && dmNight.drawn === true && /^0\.\d{6}$/.test(dmNight.reading) && clockNear(dmNight.reading, dmNightNow)
        && dmNight.mode === 'time' && dmNight.x === 982 && dmNight.y === 540 && dmNight.w === 96 && dmNight.h === 84
        && !!dmDay && dmDay.key === 'divergence_table_day' && dmDay.drawn === true
        && dmDoorIn && dmDoorOut && dmBossAt.roomId === '',
      JSON.stringify({ dmNight, dmDay, dmDoorIn, dmDoorOut, dmBossAt }),
    );

    // -- Hover and click: a pointer and a warm frame, then the modal on 01 時間
    await setLighting('night');
    await focusCameraWorldAt(1040, 610, 1.75);
    const dmPt = await worldToClient(1030, 566);
    await moveMouse(dmPt.x, dmPt.y);
    await sleep(260);
    const dmHover = {
      frame: await dmFrame(),
      cursor: await evaluate("document.querySelector('#officeView .of-stage canvas').style.cursor"),
      card: await evaluate("(() => { const c = document.querySelector('#officeView .of-status-card'); return !!c && !c.hidden; })()"),
    };
    await captureShot('sg-03-boss-doorway-divergence-night.png');
    const dmBossBeforeClick = await evaluate(`(() => { const b = ${SNAP}.boss; return [Math.round(b.x), Math.round(b.y)]; })()`);
    await clickCanvasPoint(dmPt.x, dmPt.y);
    const dmOpenedByClick = await waitFor(DM_OPEN, 3000);
    await sleep(300);
    const dmTime = await dmState();
    const dmTimeNow = await localClock();
    const dmTimeWorld = await dmFrame();
    await auditShell('divergence-time');
    await auditWords();
    await captureShot('sg-04-divergence-modal-time.png');
    // While it is open the stage keys belong to the modal: the Boss does not walk off
    await sendKey('d', 'KeyD', 260);
    await sleep(200);
    const dmBossAfterKey = await evaluate(`(() => { const b = ${SNAP}.boss; return [Math.round(b.x), Math.round(b.y)]; })()`);
    check(
      'SG slice hover + click: the table shows a pointer and a warm frame, a click opens the zero-radius obsidian modal on 01 時間 (clock on 8 tubes, local date and HH:MM:SS LOCAL) and the Boss stays put',
      dmHover.frame?.hovered === true && dmHover.cursor === 'pointer' && dmHover.card === false && dmOpenedByClick
        && dmTime.open && dmTime.snapOpen === true && dmTime.mode === 'time' && dmTime.gate === 'false'
        && dmTime.brand === 'FGL // 世界線探測儀' && dmTime.kicker === '時序觀測 // El Psy Kongroo'
        && JSON.stringify(dmTime.tabs) === JSON.stringify([['time', '01 時間', 'true'], ['worldline', '02 世界線', 'false']])
        && /^0\.\d{6}$/.test(dmTime.reading) && clockNear(dmTime.reading, dmTimeNow)
        && /^\d{2}:\d{2}:\d{2} LOCAL$/.test(dmTime.clock || '') && dmTime.clock.replace(/[: ]|LOCAL/g, '') === dmTime.reading.slice(2)
        && /\d{4}/.test(dmTime.date || '') && dmTime.observed === null && dmTime.score === null && dmTime.buttons.length === 0
        && dmTime.bg === 'rgb(7, 8, 7)' && dmTime.border === 'rgb(255, 116, 24)' && dmTime.radius === '0px'
        && dmTime.inView && dmTime.overflow.length === 0 && dmTime.canvas.lit > 200 && dmTime.canvas.cssW > 500 && dmTime.focusInside
        && dmTimeWorld.mode === 'time'
        && JSON.stringify(dmBossBeforeClick) === JSON.stringify(dmBossAfterKey),
      JSON.stringify({ dmHover, dmOpenedByClick, dmTime, dmTimeNow, dmBossBeforeClick, dmBossAfterKey }),
    );
    check(
      'SG slice site link: 開啟 FGL 世界線探測儀網站 is a plain link that opens the detector site in a new tab with noopener noreferrer (never followed here)',
      !!dmTime.link && dmTime.link.tag === 'A' && dmTime.link.text === '開啟 FGL 世界線探測儀網站'
        && dmTime.link.href === 'https://chemistry-wow.com/worldline-detector/' && dmTime.link.target === '_blank'
        && dmTime.link.rel === 'noopener noreferrer',
      JSON.stringify(dmTime.link),
    );

    // -- 02 世界線: one observation rolls onto the tubes, is rated against 1.048596, and can be taken again
    const FATE = (reading) => {
      const d = Math.abs(Number(reading) - 1.048596);
      const score = reading === '1.048596' ? 100 : Math.min(99, Math.max(0, Math.round((1 - Math.min(d, 1.048596) / 1.048596) * 100)));
      const grade = score === 100 ? '命運石之門' : score >= 85 ? '極吉' : score >= 65 ? '上吉' : score >= 45 ? '安定' : score >= 25 ? '偏移' : '大凶';
      return { error: d.toFixed(6), score: `${score} / 100`, grade };
    };
    const worldlineOk = (st) => {
      if (!st.open || st.mode !== 'worldline' || st.rolling !== 'false' || !/^[01]\.\d{6}$/.test(st.reading || '')) return false;
      const want = FATE(st.reading);
      return st.observed === st.reading && st.target === '1.048596' && st.error === want.error && st.score === want.score
        && st.grade === want.grade && (st.verdict || '').length > 4 && st.date === null && st.clock === null
        && JSON.stringify(st.buttons) === JSON.stringify(['重新觀測世界線', '收束至 1.048596'])
        && st.kicker === '分歧率觀測 // El Psy Kongroo' && st.inView && st.overflow.length === 0 && st.canvas.lit > 200;
    };
    const dmTabClicked = await mouseClickSel(`${DM_POP} [data-dm-mode="worldline"]`);
    await sleep(120);
    const dmRolling = await dmState();
    const dmSettled = await dmWaitSettled();
    await sleep(200);
    const dmWorld = await dmState();
    const dmWorldTable = await dmFrame();
    const dmRescanClicked = await mouseClickSel(`${DM_POP} [data-action="divergence-rescan"]`);
    await sleep(120);
    const dmRescanRolling = await dmState();
    await dmWaitSettled();
    await sleep(200);
    const dmRescan = await dmState();
    check(
      'SG slice world line: 02 世界線 rolls for under a second onto one observation, shows reading / target 1.048596 / error / fate index with its 繁中 verdict, the table in the scene shows the same reading, and 重新觀測世界線 takes a new one',
      dmTabClicked && dmRolling.mode === 'worldline' && dmRolling.rolling === 'true' && dmRolling.observed === '觀測中…' && dmRolling.grade === '觀測中'
        && dmSettled && worldlineOk(dmWorld) && dmWorld.gate === (dmWorld.reading === '1.048596' ? 'true' : 'false')
        && dmWorldTable.mode === 'worldline' && dmWorldTable.reading === dmWorld.reading
        && dmRescanClicked && dmRescanRolling.rolling === 'true' && worldlineOk(dmRescan),
      JSON.stringify({ dmTabClicked, rolling: [dmRolling.rolling, dmRolling.observed, dmRolling.grade], dmSettled, dmWorld, table: dmWorldTable, dmRescanClicked, dmRescan }),
    );

    // -- 收束至 1.048596: the Steins Gate
    const dmGateClicked = await mouseClickSel(`${DM_POP} [data-action="divergence-gate"]`);
    await dmWaitSettled();
    await waitFor(`document.querySelector('${DM_POP} .of-dm-card')?.dataset.reading === '1.048596'`, 3000);
    await sleep(250);
    const dmGate = await dmState();
    const dmGateTable = await dmFrame();
    await auditShell('divergence-gate');
    await auditWords();
    await captureShot('sg-05-divergence-modal-worldline.png');
    check(
      'SG slice convergence: 收束至 1.048596 lands the tubes on 1.048596 with error 0.000000, 100 / 100, 命運石之門 and 境界面上的命運石之門 on a platinum frame',
      dmGateClicked && worldlineOk(dmGate) && dmGate.reading === '1.048596' && dmGate.gate === 'true' && dmGate.error === '0.000000'
        && dmGate.score === '100 / 100' && dmGate.grade === '命運石之門' && dmGate.verdict === '境界面上的命運石之門'
        && dmGate.border === 'rgb(255, 224, 181)' && dmGateTable.reading === '1.048596',
      JSON.stringify({ dmGateClicked, dmGate, dmGateTable }),
    );

    // -- Back to the clock, then every way out: Esc, the close button, the backdrop; and the way in on foot (E)
    await mouseClickSel(`${DM_POP} [data-dm-mode="time"]`);
    await sleep(250);
    const dmBackToTime = await dmState();
    await sendKey('Escape', 'Escape');
    const dmClosedByEsc = await waitFor(`!(${DM_OPEN})`, 3000);
    const dmAfterEsc = await evaluate(`(() => { const s = ${SNAP}; return { open: s.divergenceOpen, inChair: s.boss.inChair, drawer: s.drawer.roomId, hud: s.bossHud.open, e: s.eAction }; })()`);
    await sleep(300);
    const dmTableAfterClose = await dmFrame();
    await moveMouse(20, 10);
    await sleep(200);
    await blurActive();
    await sendKey('e', 'KeyE');
    const dmOpenedByE = await waitFor(DM_OPEN, 3000);
    await sleep(200);
    const dmCloseBtn = (await mouseClickSel(`${DM_POP} [data-action="close-divergence"]`)) && (await waitFor(`!(${DM_OPEN})`, 3000));
    await sleep(200);
    await clickCanvasPoint(dmPt.x, dmPt.y);
    const dmReopened = await waitFor(DM_OPEN, 3000);
    await sleep(200);
    const dmBackdropPt = await evaluate(`(() => { const r = document.querySelector('${DM_POP} .of-dm-card').getBoundingClientRect(); return { x: Math.max(8, r.left - 120), y: r.top + r.height / 2 }; })()`);
    await clickCanvasPoint(dmBackdropPt.x, dmBackdropPt.y);
    const dmClosedByBackdrop = await waitFor(`!(${DM_OPEN})`, 3000);
    await sleep(250);
    const dmBossAfterBackdrop = await evaluate(`(() => { const b = ${SNAP}.boss; return [Math.round(b.x), Math.round(b.y), b.pathLen]; })()`);
    check(
      'SG slice open / close: 01 時間 comes back from the world line; Esc, the close button and a backdrop click each close it (nothing else opens, the Boss does not walk to the click); E on the floor in front of the table opens it',
      dmBackToTime.mode === 'time' && /^0\.\d{6}$/.test(dmBackToTime.reading) && dmBackToTime.gate === 'false' && dmBackToTime.observed === null
        && dmClosedByEsc && dmAfterEsc.open === false && dmAfterEsc.inChair === false && dmAfterEsc.drawer === '' && dmAfterEsc.hud === false
        && dmAfterEsc.e === 'meter' && dmTableAfterClose.mode === 'time' && /^0\.\d{6}$/.test(dmTableAfterClose.reading)
        && dmOpenedByE && dmCloseBtn && dmReopened && dmClosedByBackdrop
        && dmBossAfterBackdrop[0] === dmBossBeforeClick[0] && dmBossAfterBackdrop[1] === dmBossBeforeClick[1] && dmBossAfterBackdrop[2] === 0,
      JSON.stringify({ back: [dmBackToTime.mode, dmBackToTime.reading], dmClosedByEsc, dmAfterEsc, dmTableAfterClose, dmOpenedByE, dmCloseBtn, dmReopened, dmClosedByBackdrop, dmBossAfterBackdrop, dmBossBeforeClick }),
    );

    // -- One overlay at a time: the modal closes the Scene menu's popovers, and the Command Deck closes the modal
    const dmSignOpened = (await sceneClick('#officeView [data-control="company-sign"]')) && (await waitFor(PANEL_OPEN('sign-pop'), 3000));
    await blurActive();
    await sendKey('e', 'KeyE');
    const dmOverSign = (await waitFor(DM_OPEN, 3000)) && (await waitFor(`!(${PANEL_OPEN('sign-pop')})`, 3000));
    await sendKey('Escape', 'Escape');
    await waitFor(`!(${DM_OPEN})`, 3000);
    await clickCanvasPoint(dmPt.x, dmPt.y);
    await waitFor(DM_OPEN, 3000);
    await clickSel('#officeView [data-control="boss-hud"]');
    const dmClosedByDeck = (await waitHud(true)) && (await waitFor(`!(${DM_OPEN})`, 3000));
    await ensureDeck(false);
    check(
      'SG slice overlays: opening the meter closes an open Scene popover, and opening the Command Deck closes the meter',
      dmSignOpened && dmOverSign && dmClosedByDeck,
      JSON.stringify({ dmSignOpened, dmOverSign, dmClosedByDeck }),
    );

    // -- prefers-reduced-motion: no roll, the observation is simply there
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await blurActive();
    await sendKey('e', 'KeyE');
    await waitFor(DM_OPEN, 3000);
    await evaluate(`(() => {
      const card = document.querySelector('${DM_POP} .of-dm-card');
      window.__dmRollSeen = 0;
      window.__dmRollObs = new MutationObserver(() => { if (card.dataset.rolling === 'true') window.__dmRollSeen += 1; });
      window.__dmRollObs.observe(card, { attributes: true, attributeFilter: ['data-rolling'] });
    })()`);
    await mouseClickSel(`${DM_POP} [data-dm-mode="worldline"]`);
    await sleep(500);
    const dmStill = await dmState();
    const dmStillRolls = await evaluate('(() => { window.__dmRollObs.disconnect(); return window.__dmRollSeen; })()');
    const dmStillTable = await evaluate(`(() => {
      const root = document.querySelector('#officeView .of-root');
      const canvas = root.querySelector('.of-stage canvas');
      return new Promise((done) => {
        const grab = () => root.getOfficeViewSnapshot().frame.divergenceMeter.reading;
        const first = grab();
        setTimeout(() => done([first, grab()]), 400);
      });
    })()`);
    await cdp.send('Emulation.setEmulatedMedia', { features: [] });
    await sendKey('Escape', 'Escape');
    await waitFor(`!(${DM_OPEN})`, 3000);
    check(
      'SG slice reduced motion: under prefers-reduced-motion the world line is shown at once, with no tumbling tubes',
      worldlineOk(dmStill) && dmStillRolls === 0 && dmStillTable[0] === dmStill.reading && dmStillTable[1] === dmStill.reading,
      JSON.stringify({ reading: dmStill.reading, rolling: dmStill.rolling, dmStillRolls, dmStillTable }),
    );
    const sgExtAfter = requests.filter((u) => !u.startsWith(bootOrigin) && !u.startsWith('data:') && u !== 'about:blank');
    check(
      'SG slice offline: showing the table, opening the modal and switching its modes made 0 external requests (the detector site is only ever a link)',
      sgExtBefore === 0 && sgExtAfter.length === 0 && !requests.some((u) => u.includes('chemistry-wow.com')),
      sgExtAfter.join(', '),
    );

    // -- Command Room: the wall display, the console with both named seats, 交辦 to the dispatcher across the room, and
    //    the drawer casting both of them as the two lab members
    await setLighting('day');
    // A real spec task in progress calls the roaming commander back to the second seat of the console
    const cmdSpec = await evaluate(`(async () => {
      const post = (path, body) => fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': document.querySelector('meta[name=csrf]')?.content || '' },
        body: JSON.stringify({ request_id: crypto.randomUUID(), ...body }),
      }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
      const made = await post('/api/studio/dispatch', { project: 'orbit', title: '世界線收束作戰規格', priority: 2, stage: 'spec', wake: false });
      const run = made.body && made.body.id ? await post('/api/studio/task-state', { task_id: made.body.id, state: 'running' }) : { status: 0 };
      return { dispatch: made.status, running: run.status };
    })()`);
    const cmdSeated = await waitFor(`(() => {
      const a = ${SNAP}.agents.find((x) => x.id === 'agent:dept:spec');
      return !!a && a.inChair === true && Math.round(a.x) === 504 && Math.round(a.y) === 400;
    })()`, 120000);
    await waitFor(COURIERS_IDLE, 40000);
    await focusCameraWorldAt(452, 420, 1.75);
    await moveMouse(20, 10);
    await sleep(500);
    const cmdRoom = await evaluate(`(() => {
      const s = ${SNAP};
      const pick = (id) => { const a = s.agents.find((x) => x.id === id); return a ? { x: Math.round(a.x), y: Math.round(a.y), inChair: a.inChair, home: a.homeRoomId, role: a.role || '', cid: a.characterId } : null; };
      return { disp: pick('agent:dept:dispatch'), cmd: pick('agent:dept:spec'), board: s.frame.warBoard, tier: s.frame.tier };
    })()`);
    await captureShot('sg-06-commander-room-day.png');
    const cmdDispPt = await worldToClient(428, 360);
    await clickCanvasPoint(cmdDispPt.x, cmdDispPt.y);
    const cmdSelected = await waitFor(`${SNAP}.selectedAgentId === 'agent:dept:dispatch'`, 3000);
    await sleep(250);
    const cmdTalkClicked = await mouseClickSel('#officeView .of-status-card [data-slot="talk"]');
    const cmdDialogue = await waitFor(dialogueOpenFor('agent:dept:dispatch'), 30000);
    const cmdBossAt = await evaluate(`(() => { const s = ${SNAP}; const a = s.agents.find((x) => x.id === 'agent:dept:dispatch'); return { x: Math.round(s.boss.x), y: Math.round(s.boss.y), roomId: s.boss.roomId || '', d: Math.round(Math.hypot(a.x - s.boss.x, a.y - s.boss.y)) }; })()`);
    await sendKey('Escape', 'Escape');
    await waitFor(`!${SNAP}.botDialogueOpen`, 3000);
    // T, standing by the console: the dialogue of the selected character (or the Bot nearest the Boss) opens at once
    await blurActive();
    const cmdTalkWant = await evaluate(`(() => { const s = ${SNAP}; return s.selectedAgentId || (s.nearbyBot && s.nearbyBot.id) || ''; })()`);
    await sendKey('t', 'KeyT');
    const cmdTalkByKey = cmdTalkWant !== '' && (await waitFor(dialogueOpenFor(cmdTalkWant), 4000));
    await sleep(200);
    await sendKey('Escape', 'Escape');
    await waitFor(`!${SNAP}.botDialogueOpen`, 3000);
    // Drawer -> 角色 select on each of the two cards
    await focusCameraWorldAt(452, 420, 1.75);
    if ((await evaluate(`${SNAP}.selectedAgentId`)) !== 'agent:dept:dispatch') {
      const again = await worldToClient(428, 350);
      await clickCanvasPoint(again.x, again.y);
      await waitFor(`${SNAP}.selectedAgentId === 'agent:dept:dispatch'`, 3000);
    }
    await sleep(200);
    await mouseClickSel('#officeView .of-status-card [data-slot="detail"]');
    const cmdDrawerOpen = await waitFor(`${SNAP}.drawer.roomId === 'dept:spec'`, 3000);
    await sleep(300);
    const castAgent = async (agentId, cid) => {
      const sel = `${DRAWER} .of-cselect[data-agent-char-select="${agentId}"]`;
      const opened = await scrollClick(`${sel} .of-cselect-trigger`);
      await sleep(200);
      const options = await evaluate(`[...document.querySelectorAll(${JSON.stringify(`${sel} .of-cselect-option`)})].map((o) => o.dataset.value)`);
      const picked = await evaluate(`(() => { const o = document.querySelector(${JSON.stringify(`${sel} .of-cselect-option[data-value="${cid}"]`)}); if (!o) return false; o.click(); return true; })()`);
      const applied = await waitFor(`${SNAP}.agents.find((a) => a.id === ${JSON.stringify(agentId)})?.characterId === ${JSON.stringify(cid)}`, 4000);
      await sleep(250);
      return { opened, options, picked, applied };
    };
    const castDisp = await castAgent('agent:dept:dispatch', 'kyouma');
    const castCmd = await castAgent('agent:dept:spec', 'kurisu');
    await auditShell('sg-command-room-drawer');
    await auditWords();
    const cmdDrawerText = await textOf(DRAWER);
    await sleep(600);
    const cmdSaved = await evaluate("fetch('/api/office/prefs').then((r) => r.json()).then((p) => p.agent_characters || (p.prefs && p.prefs.agent_characters) || {})");
    await sendKey('Escape', 'Escape');
    await waitFor(`${SNAP}.drawer.roomId === ''`, 3000);
    await sendKey('Escape', 'Escape');
    await moveMouse(20, 10);
    await sleep(700);
    await captureShot('sg-07-commander-room-sg-cast.png');
    check(
      'SG slice Command Room: the wall display keeps its live counts; with a spec task running 總指揮 sits at (428,400) and the commander at (504,400); 交辦 walks the Boss round the console to within 115px and T reopens the dialogue from there; the drawer casts both seats as 鳳凰院凶真 / 牧瀨紅莉棲 (saved to prefs)',
      cmdSpec.dispatch === 201 && cmdSpec.running === 200 && cmdSeated
        && !!cmdRoom.disp && !!cmdRoom.cmd && cmdRoom.disp.inChair === true && cmdRoom.disp.x === 428 && cmdRoom.disp.y === 400
        && cmdRoom.cmd.inChair === true && cmdRoom.cmd.x === 504 && cmdRoom.cmd.y === 400
        && cmdRoom.disp.home === 'dept:spec' && cmdRoom.cmd.home === 'dept:spec' && !!cmdRoom.board && cmdRoom.tier === 'detail'
        && cmdSelected && cmdTalkClicked && cmdDialogue && cmdBossAt.d <= 115
        && ['agent:dept:dispatch', 'agent:dept:spec'].includes(cmdTalkWant) && cmdTalkByKey
        && cmdDrawerOpen && (cmdDrawerText || '').includes('總指揮') && (cmdDrawerText || '').includes('指揮官')
        && castDisp.opened && castDisp.picked && castDisp.applied && castCmd.opened && castCmd.picked && castCmd.applied
        && castDisp.options.join(',') === ',cloud,tifa,mj,heisenberg,saul,kurisu,kyouma,gon,killua,hisoka,chrollo,eren,mikasa,levi,gojo,yuji,bikini_fish'
        && cmdSaved['agent:dept:dispatch'] === 'kyouma' && cmdSaved['agent:dept:spec'] === 'kurisu',
      JSON.stringify({ cmdSpec, cmdSeated, cmdRoom, cmdSelected, cmdTalkClicked, cmdDialogue, cmdBossAt, cmdTalkWant, cmdTalkByKey, cmdDrawerOpen, castDisp, castCmd, cmdSaved }),
    );

    // =========================================================================
    // Cast slice. Nine more special characters: Hunter x Hunter (gon / killua / hisoka / chrollo), Attack on Titan
    //             (eren / mikasa / levi), Jujutsu Kaisen (gojo / yuji). 216 sheets served, the 18-card picker laid out
    //             without a cut card, all nine cast onto staff seats through the prefs API, and one of them as the Boss.
    // =========================================================================
    const CAST_IDS = ['gon', 'killua', 'hisoka', 'chrollo', 'eren', 'mikasa', 'levi', 'gojo', 'yuji'];
    const CAST_CARD_TEXT = {
      gon: '小傑Hunter×Hunter', killua: '奇犽Hunter×Hunter', hisoka: '西索Hunter×Hunter', chrollo: '庫洛洛Hunter×Hunter',
      eren: '艾連Attack on Titan', mikasa: '米卡莎Attack on Titan', levi: '里維Attack on Titan',
      gojo: '五條悟Jujutsu Kaisen', yuji: '虎杖悠仁Jujutsu Kaisen',
    };
    const CAST_FILES = [
      ...CAST_IDS.flatMap((id) => SG_STAND.map((p) => `sprites/special/${id}_${p}.png`)),
      ...CAST_IDS.flatMap((id) => SG_CHAIR.map((p) => `sprites/chair_actions/${id}_${p}.png`)),
    ];
    const castArtProbe = await evaluate(`Promise.all(${JSON.stringify(CAST_FILES)}.map(async (rel) => {
      try {
        const res = await fetch('/assets/office/' + rel);
        const blob = await res.blob();
        const bmp = await createImageBitmap(blob);
        const unified = /_(down|up|right)_(idle|walk_[ab])\\.png$/.test(rel) || rel.endsWith('_work_left.png');
        const ok = res.status === 200 && blob.type === 'image/png' && bmp.width > 0 && bmp.height > 0
          && (!unified || (bmp.width === 128 && bmp.height === 136));
        return ok ? null : [rel, res.status, blob.type, bmp.width, bmp.height];
      } catch (err) {
        return [rel, String(err)];
      }
    }))`);
    const castArtBad = castArtProbe.filter(Boolean);
    check(
      'Cast slice art: 216 sheets of the nine characters (117 standing / walking / work / coffee, 99 chair actions) are served 200 image/png, walk frames and the side-on work sheet at 128 x 136',
      CAST_FILES.length === 216 && castArtProbe.length === 216 && castArtBad.length === 0,
      JSON.stringify({ files: castArtProbe.length, bad: castArtBad.slice(0, 6) }),
    );

    // -- Picker: 17 cards (the custom one + 16 characters) in one view at 1440x900: equal cards, whole labels, nothing
    //    under the footer, and the bottom rows answer a real click
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await blurActive();
    for (let i = 0; i < 3; i += 1) { await sendKey('Escape', 'Escape'); await sleep(120); }
    await ensureDeck(false);
    await setLighting('day');
    const castBossBefore = await evaluate(`${SNAP}.boss.characterId`);
    const castPickerOpened = (await sceneClick('#officeView [data-control="avatar"]')) && (await waitFor(AVATAR_OPEN, 3000));
    await waitFor(`[...document.querySelectorAll('${AVATAR_POP} .of-char-grid [data-boss-char-card] img')].every((img) => img.complete && img.naturalWidth > 0)`, 8000);
    const castPickerProbe = () => evaluate(`(() => {
      const pop = document.querySelector('${AVATAR_POP}');
      const pr = pop.getBoundingClientRect();
      const fields = pop.querySelector('.of-avatar-fields');
      const fr = fields.getBoundingClientRect();
      const cards = [...pop.querySelectorAll('.of-char-grid [data-boss-char-card]')].map((card) => {
        const r = card.getBoundingClientRect();
        const img = card.querySelector('img');
        const name = card.querySelector('.of-char-name');
        const series = card.querySelector('.of-char-series');
        const hit = (x, y) => { const top = document.elementFromPoint(x, y); return !!top && card.contains(top); };
        return {
          id: card.dataset.bossCharCard, text: card.textContent, picked: card.getAttribute('aria-checked') === 'true',
          img: img ? new URL(img.src).pathname : '', loaded: !img || (img.complete && img.naturalWidth > 0),
          w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10,
          inView: r.top >= fr.top - 0.5 && r.bottom <= fr.bottom + 0.5 && r.left >= fr.left && r.right <= fr.right,
          hit: hit(r.left + r.width / 2, r.top + 3) && hit(r.left + r.width / 2, r.bottom - 3),
          oneLine: series.getBoundingClientRect().height < 16 && name.getBoundingClientRect().height < 18,
          clipped: name.scrollWidth > name.clientWidth + 1 || series.scrollWidth > series.clientWidth + 1 || card.scrollWidth > card.clientWidth + 1,
        };
      });
      const note = pop.querySelector('.of-char-note');
      const nr = note ? note.getBoundingClientRect() : null;
      return {
        cards, scrollTop: fields.scrollTop,
        popInView: pr.left >= 0 && pr.top >= 0 && pr.right <= innerWidth && pr.bottom <= innerHeight,
        note: note ? note.textContent : '', noteInView: !nr || (nr.top >= fr.top && nr.bottom <= fr.bottom + 0.5),
        boss: ${SNAP}.boss.characterId,
      };
    })()`);
    const castPicker = await castPickerProbe();
    const castCard = (id) => castPicker.cards.find((c) => c.id === id) || null;
    // Bottom row first: a card under the footer or behind a scroller would not take the click
    const castPicks = {};
    for (const cid of ['bikini_fish', 'yuji', 'eren', 'gon']) {
      const clicked = await mouseClickSel(`${AVATAR_POP} [data-boss-char-card="${cid}"]`);
      await waitFor(`document.querySelector('${AVATAR_POP} [data-boss-char-card="${cid}"]')?.getAttribute('aria-checked') === 'true'`, 3000);
      await waitFor(`[...document.querySelectorAll('${AVATAR_POP} .of-char-grid img')].every((img) => img.complete && img.naturalWidth > 0)`, 5000);
      const state = await castPickerProbe();
      castPicks[cid] = {
        clicked, boss: state.boss, note: state.note, noteInView: state.noteInView, scrollTop: state.scrollTop,
        picked: state.cards.filter((c) => c.picked).map((c) => c.id),
        allInView: state.cards.every((c) => c.inView && c.hit && c.oneLine && !c.clipped),
      };
    }
    await moveMouse(20, 10);
    await sleep(250);
    await auditShell('cast-picker');
    await captureShot('cast-01-character-picker-16.png');
    await sendKey('Escape', 'Escape');
    await waitFor(`!(${AVATAR_OPEN})`, 3000);
    await sleep(300);
    const castBossAfter = await evaluate(`${SNAP}.boss.characterId`);
    const castSizes = [...new Set(castPicker.cards.map((c) => `${c.w}x${c.h}`))];
    check(
      'Cast slice picker: 18 equal cards (custom + 17 characters incl. bikini_fish) fit the popover at 1440x900 without scrolling, each with a loaded portrait and whole one-line labels; the nine cast cards + bikini_fish follow Steins;Gate, the bottom row takes a real click, and leaving without saving keeps the saved Boss',
      castPickerOpened && castPicker.cards.length === 18 && castPicker.popInView && castPicker.scrollTop === 0 && castSizes.length === 1
        && castPicker.cards.every((c) => c.loaded && c.inView && c.hit && c.oneLine && !c.clipped)
        && castPicker.cards.map((c) => c.id).slice(8, 17).join(',') === CAST_IDS.join(',')
        && castPicker.cards[17]?.id === 'bikini_fish'
        && castCard('bikini_fish')?.text === '比奇堡居民SpongeBob'
        && castCard('bikini_fish')?.img === '/assets/office/sprites/special/bikini_fish_down_idle.png'
        && CAST_IDS.every((id) => castCard(id).text === CAST_CARD_TEXT[id] && castCard(id).img === `/assets/office/sprites/special/${id}_down_idle.png`)
        && ['bikini_fish', 'yuji', 'eren', 'gon'].every((cid) => castPicks[cid].clicked && castPicks[cid].boss === cid && castPicks[cid].picked.join(',') === cid
          && castPicks[cid].note.includes(cid === 'bikini_fish' ? '比奇堡居民' : CAST_CARD_TEXT[cid].slice(0, 2))
          && castPicks[cid].noteInView && castPicks[cid].scrollTop === 0 && castPicks[cid].allInView)
        && castBossAfter === castBossBefore,
      JSON.stringify({ sizes: castSizes, bad: castPicker.cards.filter((c) => !(c.loaded && c.inView && c.hit && c.oneLine && !c.clipped)), castPicks, castBossBefore, castBossAfter }),
    );

    // -- Staff: the nine are cast onto nine seats with one prefs save; the office shows them the next time it opens
    const castPostPrefs = (body) => evaluate(`fetch('/api/office/prefs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': document.querySelector('meta[name=csrf]')?.content || '' },
      body: ${JSON.stringify(JSON.stringify(body))},
    }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }))`);
    const castReopen = async () => (await uxLeave()) && (await uxEnter());
    const castStaff = () => evaluate(`${SNAP}.agents.map((a) => ({ id: a.id, cid: a.characterId, pose: a.pose, inChair: a.inChair, facing: a.facing, x: Math.round(a.x), y: Math.round(a.y) }))`);
    const castSeats = await castStaff();
    const castRow = (y) => castSeats.filter((a) => a.y === y && a.id.startsWith('agent:project:dev:')).sort((a, b) => a.x - b.x).map((a) => a.id);
    const castFront = castRow(824); // desks facing the room: the workers are seen from the front
    const castBack = castRow(976);  // the row behind them: seen from the back
    const CAST_A = {
      [castFront[0]]: 'gon', [castFront[1]]: 'killua', [castFront[2]]: 'hisoka', [castFront[3]]: 'chrollo',
      [castBack[0]]: 'eren', [castBack[1]]: 'mikasa', 'agent:dept:review': 'levi',
      'agent:dept:dispatch': 'gojo', 'agent:dept:spec': 'yuji',
    };
    // Everyone else an earlier section cast goes back to the regular look, the Boss included
    const castEarlier = await evaluate("fetch('/api/office/prefs').then((r) => r.json()).then((p) => Object.keys(p.agent_characters || {}))");
    const castClear = Object.fromEntries(castEarlier.filter((id) => !(id in CAST_A)).map((id) => [id, '']));
    const castSaveA = await castPostPrefs({ agent_characters: { ...castClear, ...CAST_A }, boss_avatar: { character_id: '' } });
    const castReopenedA = await castReopen();
    const castLiveA = await waitFor(`(() => {
      const want = ${JSON.stringify(CAST_A)};
      const s = ${SNAP};
      return s.boss.characterId === '' && Object.entries(want).every(([id, cid]) => s.agents.find((a) => a.id === id)?.characterId === cid)
        && s.agents.filter((a) => a.characterId).length === 9;
    })()`, 8000);
    // The running spec task (SG slice) keeps the commander at the console; the pods have work in progress
    const castWorking = await waitFor(`(() => {
      const s = ${SNAP};
      const typing = (id) => { const a = s.agents.find((x) => x.id === id); return !!a && a.inChair && a.pose === 'sit_type'; };
      return typing('agent:dept:spec') && ${JSON.stringify(castFront.slice(0, 4))}.every(typing);
    })()`, 120000);
    const castSavedA = await evaluate("fetch('/api/office/prefs').then((r) => r.json()).then((p) => ({ staff: p.agent_characters || {}, boss: p.boss_avatar?.character_id }))");
    // The Boss (regular look) waits on the open floor, clear of the desks the close-ups frame
    const castBossParked = await sgWalkOut();
    const castShot = async (name, wx, wy, zoom, { minimap = true } = {}) => {
      await focusCameraWorldAt(wx, wy, zoom);
      if (!minimap && (await evaluate(`${SNAP}.minimapOpen`))) await sendKey('m', 'KeyM');
      await moveMouse(20, 10);
      await sleep(700);
      const cam = await evaluate(`${SNAP}.camera`);
      await captureShot(name);
      if (!(await evaluate(`${SNAP}.minimapOpen`))) await sendKey('m', 'KeyM');
      await sleep(150);
      return cam;
    };
    // Who of the given staff is fully on screen (head to feet, clear of the top boards)
    const castOnScreen = (ids) => evaluate(`(() => {
      const s = ${SNAP};
      const stage = document.querySelector('#officeView .of-stage').getBoundingClientRect();
      const cam = s.camera;
      const out = {};
      for (const id of ${JSON.stringify(ids)}) {
        const a = id === 'boss' ? s.boss : s.agents.find((x) => x.id === id);
        if (!a) { out[id] = false; continue; }
        const x = stage.left + (a.x - cam.x) * cam.zoom + cam.viewW * 0.5;
        const feet = stage.top + (a.y - cam.y) * cam.zoom + cam.viewH * 0.5;
        const head = feet - 116 * cam.zoom;
        out[id] = x > 30 && x < innerWidth - 30 && head > ${PANEL_TOP} && feet < innerHeight - 4;
      }
      return out;
    })()`);
    // No pixel of the frame is a chroma-key colour left over from the art pipeline
    const castKeyPixels = () => evaluate(`(() => {
      const cv = document.querySelector('#officeView .of-root canvas.of-canvas');
      const data = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
      let magenta = 0;
      let green = 0;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i]; const g = data[i + 1]; const b = data[i + 2];
        if (r > 225 && b > 225 && g < 60) magenta += 1;
        if (g > 225 && r < 60 && b < 60) green += 1;
      }
      return { magenta, green, px: data.length / 4 };
    })()`);
    await castShot('cast-02-office-9-day.png', 900, 640, 0.8);
    const castDayOn = await castOnScreen(Object.keys(CAST_A));
    const castDayKey = await castKeyPixels();
    await setLighting('night');
    await sleep(600);
    await castShot('cast-03-office-9-night.png', 900, 640, 0.8);
    const castNightOn = await castOnScreen(Object.keys(CAST_A));
    const castNightKey = await castKeyPixels();
    const castNightTheme = await evaluate(`${SNAP}.renderTheme`);
    await setLighting('day');
    await sleep(600);
    check(
      'Cast slice staff: one prefs save casts the nine onto nine staff seats (front pods, back pods, review, dispatch, commander); reopening the office shows all nine at once by day and by night, the server keeps the cast, and no frame holds a chroma-key pixel',
      castFront.length >= 4 && castBack.length >= 2 && castSaveA.status === 200 && castReopenedA && castLiveA && castWorking && castBossParked
        && Object.entries(CAST_A).every(([id, cid]) => castSavedA.staff[id] === cid) && Object.keys(castSavedA.staff).length === 9 && castSavedA.boss === ''
        && Object.values(castDayOn).every(Boolean) && Object.values(castNightOn).every(Boolean) && castNightTheme === 'dark'
        && castDayKey.magenta === 0 && castDayKey.green === 0 && castNightKey.magenta === 0 && castNightKey.green === 0,
      JSON.stringify({ castFront, castBack, save: castSaveA.status, castReopenedA, castLiveA, castWorking, castBossParked, castSavedA, castDayOn, castNightOn, castNightTheme, castDayKey, castNightKey }),
    );

    // -- Close-ups. Hunter x Hunter: the four at the front pods. Jujutsu Kaisen: the dispatcher standing by and the
    //    commander typing at the Command Room console.
    await castShot('cast-04-closeup-hxh.png', 673, 620, 1.66, { minimap: false });
    const castHxhOn = await castOnScreen(castFront.slice(0, 4));
    await castShot('cast-06-closeup-jjk.png', 466, 390, 2.0);
    const castJjkOn = await castOnScreen(['agent:dept:dispatch', 'agent:dept:spec']);
    const castJjk = (await castStaff()).filter((a) => a.id === 'agent:dept:dispatch' || a.id === 'agent:dept:spec');

    // -- Attack on Titan: two of them take the first two front pods and the third is the Boss, who walks over from
    //    the Boss desk on his own sheets and stands behind them
    const CAST_B = {
      ...Object.fromEntries(Object.keys(CAST_A).map((id) => [id, ''])),
      [castFront[0]]: 'eren', [castFront[1]]: 'mikasa',
    };
    const castSaveB = await castPostPrefs({ agent_characters: CAST_B, boss_avatar: { character_id: 'levi' } });
    const castReopenedB = await castReopen();
    const castLiveB = await waitFor(`(() => {
      const s = ${SNAP};
      const cid = (id) => s.agents.find((a) => a.id === id)?.characterId;
      return s.boss.characterId === 'levi' && cid(${JSON.stringify(castFront[0])}) === 'eren' && cid(${JSON.stringify(castFront[1])}) === 'mikasa'
        && s.agents.filter((a) => a.characterId).length === 2;
    })()`, 8000);
    const CAST_SPOT = { x: 479, y: 735 };
    await focusCameraWorldAt(CAST_SPOT.x, CAST_SPOT.y - 40, 1.0);
    await evaluate(`(() => {
      const root = document.querySelector('#officeView .of-root');
      clearInterval(window.__castTimer);
      window.__castStems = [];
      window.__castTimer = setInterval(() => {
        const s = root.getOfficeViewSnapshot();
        const sp = s.frame.bossSprite || {};
        if (s.boss.pose === 'walk') window.__castStems.push((sp.layer || '') + ':' + (sp.stem || ''));
      }, 25);
    })()`);
    const castSpotPt = await worldToClient(CAST_SPOT.x, CAST_SPOT.y);
    await clickCanvasPoint(castSpotPt.x, castSpotPt.y);
    await moveMouse(20, 10);
    const castArrived = await waitFor(`(() => { const b = ${SNAP}.boss; return !b.inChair && b.pathLen === 0 && b.pose === 'idle' && Math.hypot(b.x - ${CAST_SPOT.x}, b.y - ${CAST_SPOT.y}) < 28; })()`, 40000);
    const castWalked = await evaluate('(() => { clearInterval(window.__castTimer); return [...new Set(window.__castStems)].sort(); })()');
    // One short step towards the room, so he faces it
    await blurActive();
    await sendKey('s', 'KeyS', 60);
    await waitFor(`${SNAP}.boss.pose === 'idle'`, 3000);
    await sleep(300);
    await castShot('cast-05-closeup-aot.png', CAST_SPOT.x, 690, 2.0);
    const castAotOn = await castOnScreen(['boss', castFront[0], castFront[1]]);
    const castBoss = await evaluate(`(() => { const s = ${SNAP}; return { cid: s.boss.characterId, facing: s.boss.facing, pose: s.boss.pose, sprite: s.frame.bossSprite }; })()`);
    const castAot = (await castStaff()).filter((a) => a.id === castFront[0] || a.id === castFront[1]);
    check(
      'Cast slice close-ups: the four Hunter x Hunter pods, the Jujutsu Kaisen pair at the console (one standing by, one typing) and the Attack on Titan trio (two typing, the Boss walked over on his own walk sheets and standing on his idle sheet) are each whole on screen',
      Object.values(castHxhOn).every(Boolean) && Object.values(castJjkOn).every(Boolean) && Object.values(castAotOn).every(Boolean)
        && castJjk.length === 2 && castJjk.every((a) => a.inChair && ((a.id === 'agent:dept:spec' && a.cid === 'yuji' && a.pose === 'sit_type') || (a.id === 'agent:dept:dispatch' && a.cid === 'gojo')))
        && castSaveB.status === 200 && castReopenedB && castLiveB && castArrived
        && castWalked.length > 0 && castWalked.every((s) => /^sprite:levi_(down|up|right)_(idle|walk_a|walk_b)$/.test(s)) && castWalked.some((s) => /_walk_[ab]$/.test(s))
        && castBoss.cid === 'levi' && castBoss.facing === 'down' && castBoss.pose === 'idle'
        && !!castBoss.sprite && castBoss.sprite.layer === 'sprite' && castBoss.sprite.stem === 'levi_down_idle' && castBoss.sprite.flipX === false
        && castAot.length === 2 && castAot.every((a) => a.inChair && a.pose === 'sit_type' && ['eren', 'mikasa'].includes(a.cid)),
      JSON.stringify({ castHxhOn, castJjkOn, castAotOn, castJjk, save: castSaveB.status, castReopenedB, castLiveB, castArrived, castWalked, castBoss, castAot }),
    );

    // -- Whole-run verdict of the computed-style scans taken at every stop above
    const shellReport = Object.fromEntries(Object.entries(shellBad).map(([k, v]) => [k, [...v].slice(0, 12)]));
    check(
      'PR-3C pixel shell: across every panel state no element has a non-zero border-radius (round status dots aside), a blurred shadow, a backdrop filter or a text size outside 11 / 12.5 / 14px',
      shellScans.length >= 7 && Object.values(shellBad).every((set) => set.size === 0),
      JSON.stringify({ scans: shellScans, ...shellReport }),
    );
    check(
      'PR-3C wording: stuck work is 卡住 everywhere (no 受阻 / 阻擋), and nothing mentions the old 總控 panel or the 全貌地圖 modal',
      staleWords.size === 0,
      [...staleWords].join(', '),
    );

    // Final Network & Runtime Hygiene Assertions
    const externalReqs = requests.filter((u) => !u.startsWith(bootOrigin) && !u.startsWith('data:') && u !== 'about:blank');
    check(
      'offline hygiene: 0 external network requests on default boot & entire Wave B run',
      bootExternalReqs.length === 0 && externalReqs.length === 0,
      externalReqs.join(', '),
    );
    check('runtime hygiene: 0 HTTP >= 400 and 0 failed requests', !httpFailures.length && !failedRequests.length,
      JSON.stringify({ httpFailures, failedRequests, navigationAborts: navigationAborts.length }));
    check(
      'runtime hygiene: 0 console errors & 0 page errors',
      errors.length === 0,
      [...errors, ...httpFailures].join(' | '),
    );
    check(
      'W2 P2-8 audio hygiene: 0 "AudioContext was not allowed to start" warnings across the entire run',
      audioWarnings.length === 0,
      `${audioWarnings.length} warning(s) ${audioWarnings.slice(0, 1).join('')}`,
    );

    ws.close();
  } finally {
    chrome.kill('SIGTERM');
    srv.proc.kill('SIGTERM');
    await sleep(300);
    rmSync(sandbox, { recursive: true, force: true });
  }
}

let exitCode = 1;
try {
  await main();
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' -- ' + r.detail : ''}`);
  }
  exitCode = results.every((r) => r.ok) ? 0 : 1;
} catch (err) {
  console.error('ERROR', err);
}
process.exit(exitCode);
