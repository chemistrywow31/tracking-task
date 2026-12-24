// Real headless Chromium walk over EVERY view of the Web UI, reconciling what is on screen with what the API says.
//
//   node tests/ui/js/all_views_e2e.mjs [report.json]
//
// Views: 總覽 (/), 列表 (?view=list, groups and flat), 看板 (?view=board), 實況 / factory line (?view=studio, also
// reached as ?view=pipeline), 辦公室 (?view=office, with the Boss Command Deck decision panel and the avatar
// picker), 魔導公會 (?view=rpg), then every tab again inside one page (mount / unmount / remount).
//
// For each view it records, and fails on, every browser console error, uncaught page error, HTTP response >= 400
// and failed request. A request the browser itself cancels because the page navigated away (net::ERR_ABORTED with
// the canceled flag: the EventSource and in-flight fetches of the page being left) is counted apart as "aborted by
// navigation" and reported, never hidden.
//
// Data. By default the script seeds its own sandbox: an isolated `bin/serve --state-root <mktemp> --port 0` with a
// synthetic task ledger covering all seven stations (dispatch -> spec -> dev -> test -> review -> deploy -> done),
// C0..C3, a blocked --after dependency, a decision, a blocked task, drafts, closed history, plus a synthetic hub
// (fresh sensor reading, two projects that each run a worktree named "dev-1", an untracked worker, decisions with
// hit counts, pending mail). Every figure asserted for that seed is written out by hand below (EXPECT), so a view
// that miscounts fails even when it agrees with itself.
//
// Snapshot mode (parity against a real ledger, nothing of which is stored in this repository):
//   TT_ALL_VIEWS_TASKS_DB=<tasks.sqlite3> TT_ALL_VIEWS_HUB_DB=<hub.sqlite3> node tests/ui/js/all_views_e2e.mjs
// copies both files into the sandbox through SQLite's read-only backup API (the sources are opened mode=ro and
// never written) and serves the copy. The hand-written figures are skipped; the API-derived reconciliation, the
// cross-view agreement and the zero-error budget all still apply. Names from the snapshot are never printed: the
// report carries counts only.
//
// TT_ALL_VIEWS_HOLD=1 seeds the sandbox, prints its URL and keeps the server up until interrupted (no browser, no
// checks), to look at the seeded views by hand.
//
// Never touches port 8764, a live database, or ~/.config/tt: HOME, state root, hub, office prefs, packs, relay,
// pipelines and RPG skills all live under one mktemp directory that is removed at the end.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const CHROME = process.env.TT_E2E_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const REPORT_PATH = process.argv[2] || process.env.TT_ALL_VIEWS_REPORT || '';
const SNAPSHOT_TASKS = process.env.TT_ALL_VIEWS_TASKS_DB || '';
const SNAPSHOT_HUB = process.env.TT_ALL_VIEWS_HUB_DB || '';
const SNAPSHOT = Boolean(SNAPSHOT_TASKS);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (view, name, ok, detail = '') => {
  results.push({ view, name, ok: Boolean(ok), detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
};
// Same value: object keys in any order, arrays in the order given
const canon = (v) => (Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

// ---------------------------------------------------------------------------------------------------------------
// The synthetic seed and the figures every view must show for it
// ---------------------------------------------------------------------------------------------------------------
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
conn = sqlite3.connect(str(db_path))
now = int(time.time())

def add(tid, proj, title, state, prio, seg, age, ref, **extra):
    row = {
        'id': tid, 'project': proj, 'title': title, 'state': state, 'driver': 'dispatcher',
        'next_action': '繼續推進', 'last_action': '已更新', 'last_at': now - age, 'check_at': now + 86400,
        'priority': prio, 'segment': seg, 'runner': 'unknown', 'handoff_ref': ref, 'wait_for': '',
    }
    row.update(extra)
    conn.execute('INSERT INTO task(%s) VALUES (%s)' % (','.join(row), ','.join('?' * len(row))), tuple(row.values()))

# One open task on each of the six work stations, each with somebody really on it (beta-test left the test station:
# its CI failed, so it is an alert at the review gate)
add('alpha-dispatch', 'alpha', '[C1] 新需求分流與指派', 'running', 1, 'spec', 60, 'complexity=C1|stage=dispatch', runner='active', term='term-a0')
add('alpha-spec', 'alpha', '[C2] 規格拆解與切 PR', 'running', 1, 'spec', 70, 'complexity=C2|stage=spec', runner='active', term='term-a1')
add('alpha-dev', 'alpha', '[C3] 核心資料層重構', 'running', 0, 'dev', 80, 'complexity=C3|stage=dev', runner='active', term='term-a2')
add('beta-test', 'beta', '[C2] 回歸測試失敗待修', 'running', 1, 'dev', 90, 'complexity=C2|stage=test|pr_ci=fail', runner='active', term='term-b1')
add('beta-qa', 'beta', '[C1] 匯入流程驗證', 'running', 2, 'dev', 95, 'complexity=C1|stage=test|pr_ci=pending', runner='active', term='term-b2')
add('gamma-review', 'gamma', '[C3] 權限矩陣終審', 'review', 1, 'ship', 100, 'complexity=C3|stage=review', runner='active')
add('delta-deploy', 'delta', '[C2] 正式環境部署', 'running', 1, 'ship', 110, 'complexity=C2|stage=deploy', runner='active', term='term-d1')
# Two projects, one worktree name, no task_id: the sensor wrote both tasks idle, a worker "dev-1" is on each (R3-M1)
add('beta-dev', 'beta', '[C1] 查詢快取端點', 'running', 2, 'dev', 120, 'complexity=C1|stage=dev|live_state=idle|live_worker=dev-1')
add('gamma-dev', 'gamma', '[C0] 文案與字距微調', 'running', 3, 'dev', 130, 'complexity=C0|stage=dev|live_state=idle|live_worker=dev-1')
# Waiting on a dependency (--after), a decision for the owner, a blocked task, a ready one, a draft
# ...the sensor has passed over it and filed it "waiting", as it files every waiting task
add('delta-after', 'delta', '[C1] 部署後的資料回填', 'waiting', 2, 'dev', 140,
    'complexity=C1|stage=dev|after=delta-deploy|live_state=waiting|stall_reason=none', wait_for='delta-deploy')
conn.execute("INSERT INTO dep(child, parent, needs, scope) VALUES ('delta-after', 'delta-deploy', 'DONE', 'tt-sync')")
add('alpha-decision', 'alpha', '[C2] 排行榜改週榜還是月榜', 'decision', 1, 'dev', 150, 'complexity=C2|stage=dev',
    wait_for='owner', next_action='請選：週榜 / 月榜')
add('beta-blocked', 'beta', '[C1] 部署金鑰過期', 'blocked', 1, 'ship', 160, 'complexity=C1|stage=deploy', wait_for='owner')
add('gamma-ready', 'gamma', '[C1] 匯出格式補欄位', 'ready', 2, 'dev', 170, 'complexity=C1|stage=dev')
add('alpha-draft', 'alpha', '[C0] 待整理的想法', 'draft', 3, 'dev', 180, 'complexity=C0')
# Closed history: four inside the last seven days, two older
for i, (tid, proj, cx, days) in enumerate([
    ('alpha-done-1', 'alpha', 'C1', 1), ('beta-done-1', 'beta', 'C2', 2), ('gamma-done-1', 'gamma', 'C3', 3),
    ('delta-done-1', 'delta', 'C0', 5), ('alpha-done-old', 'alpha', 'C2', 20), ('beta-done-old', 'beta', 'C1', 40),
]):
    add(tid, proj, '[%s] 已上線項目 %d' % (cx, i + 1), 'closed', 2, 'ship', 86400 * days, 'complexity=%s|stage=deploy' % cx)
conn.commit()
conn.close()

hub = sqlite3.connect(str(hub_path))
hub.executescript("""
CREATE TABLE sense_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE mailbox (id TEXT PRIMARY KEY, from_agent TEXT, to_agent TEXT, subject TEXT, body TEXT,
                      status TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, policy_code TEXT, category TEXT, scope TEXT, topic TEXT, decision TEXT,
    when_trigger TEXT, principle TEXT, default_action TEXT, authority TEXT, exceptions TEXT, status TEXT,
    hit_count INTEGER, last_hit_at TEXT, created_at TEXT, updated_at TEXT, tags_json TEXT);
""")
workers = [
    {'worktree': 'dev-1', 'project': 'beta', 'agent': 'claude', 'stage': 'dev', 'age_text': '0m ago'},
    {'worktree': 'dev-1', 'project': 'gamma', 'agent': 'codex', 'stage': 'dev', 'age_text': '0m ago'},
    # delta's deploy task has its own worker (the sensor names the task); the reviewer of PR 9 has no task at all
    {'worktree': 'delta-ship', 'project': 'delta', 'agent': 'codex', 'stage': 'deploy', 'task_id': 'delta-deploy', 'age_text': '0m ago'},
    {'worktree': 'delta-rev-pr9', 'project': 'delta', 'agent': 'claude', 'stage': 'review', 'pr_num': 9, 'age_text': '1m ago'},
]
for key, value in [
    ('last_run_at', str(now)), ('active_workers_json', json.dumps(workers)), ('stalled_count', '1'),
    ('starved_count', '0'), ('mac_mini_online', '1'),
    ('summary_json', json.dumps({'stalled_count': 1, 'starved_count': 0})),
]:
    hub.execute('INSERT INTO sense_state(key, value, updated_at) VALUES (?,?,?)', (key, value, now))
for i in range(3):
    hub.execute("INSERT INTO mailbox VALUES (?,?,?,?,?,'pending',?)", ('m-%d' % i, 'ui:tt', 'bot:lead', '主旨', '內容', now - 30))
hub.execute("INSERT INTO mailbox VALUES ('m-acked','ui:tt','bot:lead','完成','內容','acked',?)", (now - 90,))
rows = [
    ('D01', 'architecture', 'global', '可插拔零鎖定介面', '外部整合一律經標準轉接層', 'active', 12),
    ('D02', 'security', 'global', '公開倉庫零外洩', '禁止提交本機路徑與金鑰', 'active', 9),
    ('D03', 'ui', 'office', '宣告式元件渲染', '卡片一律以純 DOM 建構', 'active', 7),
    ('D04', 'ops', 'global', '沙盒雙環境驗證', '功能須在隔離沙盒驗證', 'active', 0),
    ('D05', 'workflow', 'office', '舊流程（已被取代）', '改採新流程', 'superseded', 3),
]
for code, cat, scope, topic, decision, status, hits in rows:
    hub.execute(
        """INSERT INTO decisions (policy_code, category, scope, topic, decision, when_trigger, principle,
               default_action, authority, exceptions, status, hit_count, last_hit_at, created_at, updated_at, tags_json)
           VALUES (?,?,?,?,?,'觸發時','原則','預設動作','owner','無',?,?,?,?,?,'[]')""",
        (code, cat, scope, topic, decision, status, hits, '2026-12-10T08:00:00Z' if hits else None,
         '2026-11-01T00:00:00Z', '2026-12-10T08:00:00Z'))
hub.commit()
hub.close()
`;

// What the seed above must look like, figure by figure. Nothing here is read back from the server.
const EXPECT = Object.freeze({
  total: 20,
  open: 14,
  closed: 6,
  closedInWindow: 4, // closed within the default 7-day window
  byState: { running: 8, review: 1, waiting: 1, decision: 1, blocked: 1, ready: 1, draft: 1, closed: 6 },
  openByProject: { alpha: 5, beta: 4, gamma: 3, delta: 2 },
  needsOwner: 2, // alpha-decision, and beta-blocked which waits for the owner
  blocked: 1, // beta-blocked
  waitingDep: 1, // delta-after (--after delta-deploy)
  // Factory line, by stage: the card each in-progress item wears (and the stage chip that counts it)
  stage: {
    dispatch: ['alpha-dispatch'],
    spec: ['alpha-spec'],
    dev: ['alpha-dev', 'beta-dev', 'gamma-dev'],
    test: ['beta-qa'],
    review: ['gamma-review', '__live__:delta-rev-pr9'], // the reviewer of PR 9 is a worker with no task: shown as itself
    deploy: ['delta-deploy'],
  },
  // Not on a stage: CI failed / waits for a decision / blocked. One chip counts the three of them
  alerts: { 'beta-test': 'alert', 'alpha-decision': 'decision', 'beta-blocked': 'blocked' },
  // Station heads count what stands in the bay: its own stage, plus the alerts routed there (the CI failure and
  // the decision go to the review gate, the blocked deploy to the SRE bay)
  bay: { dispatch: 1, spec: 1, dev: 3, test: 1, review: 4, deploy: 2 },
  queue: ['delta-after', 'gamma-ready', 'alpha-draft'],
  done: 6,
  complexity: {
    'alpha-dispatch': 'C1', 'alpha-spec': 'C2', 'alpha-dev': 'C3', 'beta-test': 'C2', 'beta-qa': 'C1', 'gamma-review': 'C3',
    'delta-deploy': 'C2', 'beta-dev': 'C1', 'gamma-dev': 'C0', 'delta-after': 'C1', 'alpha-decision': 'C2',
    'beta-blocked': 'C1', 'gamma-ready': 'C1', 'alpha-draft': 'C0',
  },
  afterBlocked: ['delta-after'],
  sense: { active: 4, stuck: 1, mail: 3, decisions: 4 },
  decisions: { active: 4, all: 5, hits: { D01: 12, D02: 9, D03: 7, D04: 0 } },
  avatarCards: 18,
  castIds: ['gon', 'killua', 'hisoka', 'chrollo', 'eren', 'mikasa', 'levi', 'gojo', 'yuji'],
});

// ---------------------------------------------------------------------------------------------------------------
// Sandbox: server, browser
// ---------------------------------------------------------------------------------------------------------------
const FAKE_RUNNER_SRC = `
const out = (result) => { process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n'); process.exit(0); };
const verb = process.argv.slice(2).filter((a) => !a.startsWith('-')).slice(0, 3).join(' ');
const fs = require('fs'), file = __dirname + '/inbox.json';
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
if (verb.startsWith('bot list')) out({ bots: state.items ? [{ name: 'beta-helper' }] : [] });
if (verb.startsWith('bot item list')) out({ items: state.items || [] });
if (verb.startsWith('orchestration gate-list')) out({ gates: state.gates || [] });
if (verb.startsWith('worktree ps')) out({ worktrees: state.worktrees || [] });
if (verb.startsWith('terminal switch') && process.argv.includes('term_demo')) out({ shown: true });
if (verb.startsWith('orchestration send')) out({ message: { id: 'demo' } });
if (verb.startsWith('orchestration gate-resolve')) out({ gate: { status: 'resolved' } });
process.stdout.write(JSON.stringify({ ok: false, error: { code: 'invalid_argument', message: 'unknown command' } }) + '\\n');
process.exit(1);
`;

function runPython(code, args, env) {
  const res = spawnSync('python3', ['-IB', '-c', code, ...args], { cwd: REPO, env, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`python helper failed (${res.status}): ${res.stderr || res.stdout}`);
  return res.stdout;
}

const BACKUP_PY = String.raw`
import sqlite3, sys
src = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro', uri=True, timeout=10)
dst = sqlite3.connect(sys.argv[2])
src.backup(dst)
dst.close()
src.close()
`;

// Keeps the sandbox sensor reading fresh while the walk runs: the walk is longer than the staleness limit.
const TOUCH_HUB_PY = String.raw`
import sqlite3, sys, time
hub = sqlite3.connect(sys.argv[1], timeout=5)
now = int(time.time()) - int(sys.argv[2])
hub.execute("UPDATE sense_state SET value=?, updated_at=? WHERE key='last_run_at'", (str(now), now))
hub.execute("UPDATE sense_state SET updated_at=? WHERE key<>'last_run_at'", (now,))
hub.commit()
hub.close()
`;

// A worker that finished: the sensor's next reading no longer lists it
const DROP_WORKER_PY = String.raw`
import json, sqlite3, sys, time
hub = sqlite3.connect(sys.argv[1], timeout=5)
now = int(time.time())
row = hub.execute("SELECT value FROM sense_state WHERE key='active_workers_json'").fetchone()
workers = [w for w in json.loads(row[0]) if w.get('worktree') != sys.argv[2]]
hub.execute("UPDATE sense_state SET value=?, updated_at=? WHERE key='active_workers_json'", (json.dumps(workers), now))
hub.execute("UPDATE sense_state SET value=?, updated_at=? WHERE key='last_run_at'", (str(now), now))
hub.commit()
hub.close()
`;

// A change made behind the server's back, as the CLI makes it: the page must follow through SSE / polling.
const MUTATE_PY = String.raw`
import sqlite3, sys, time
db = sqlite3.connect(sys.argv[1], timeout=5)
now = int(time.time())
op = sys.argv[2]
if op == 'close':
    db.execute("UPDATE task SET state='closed', runner='unknown', term=NULL, last_action='已結案', last_at=?, rev=rev+1 WHERE id=?", (now, sys.argv[3]))
elif op == 'stage':
    db.execute("UPDATE task SET handoff_ref=?, last_at=?, rev=rev+1 WHERE id=?", (sys.argv[4], now, sys.argv[3]))
db.commit()
db.close()
`;

async function startServer(sandbox) {
  const stateRoot = join(sandbox, 'state');
  const userHome = join(sandbox, 'userhome');
  const cfgDir = join(userHome, '.config', 'tt');
  const runnerDir = join(sandbox, 'runner');
  for (const dir of [stateRoot, cfgDir, runnerDir, join(sandbox, 'office-packs')]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(cfgDir, 'local.json'), '{"pause_project":"review_gate"}\n', { mode: 0o600 });
  // Nothing leaves the sandbox: no relay, and the runner CLI is a stand-in that knows no bot and no question
  writeFileSync(join(sandbox, 'relay.json'), JSON.stringify({ default: { mode: 'none' } }), { mode: 0o600 });
  const fakeRunner = join(runnerDir, 'fake-runner');
  writeFileSync(fakeRunner, `#!${process.execPath}\n${FAKE_RUNNER_SRC}`, { mode: 0o700 });

  const dbPath = join(stateRoot, 'tasks.sqlite3');
  const hubPath = join(sandbox, 'hub.sqlite3');
  const env = {
    HOME: userHome,
    PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
    LANG: 'en_US.UTF-8',
    TMPDIR: sandbox,
    TT_TEST_SANDBOX: '1',
    TT_OFFICE_PREFS_PATH: join(sandbox, 'office.json'),
    TT_OFFICE_PACKS_DIR: join(sandbox, 'office-packs'),
    TT_OFFICE_RELAY_PATH: join(sandbox, 'relay.json'),
    TT_HUB_DB: hubPath,
    TT_PIPELINES_PATH: join(sandbox, 'pipelines.json'),
    TT_RPG_SKILLS_PATH: join(sandbox, 'rpg-skills.json'),
    TT_RUNNER_CLI: fakeRunner,
    GG_TRACKING_QUOTA_SEARCH_DIRS: '',
  };
  if (SNAPSHOT) {
    runPython(BACKUP_PY, [SNAPSHOT_TASKS, dbPath], env);
    if (SNAPSHOT_HUB) runPython(BACKUP_PY, [SNAPSHOT_HUB, hubPath], env);
  } else {
    runPython(SEED_PY, [REPO, dbPath, hubPath], env);
  }

  const proc = spawn(join(REPO, 'bin', 'serve'),
    ['--state-root', stateRoot, '--port', '0', '--catalog', join(REPO, 'fixtures', 'catalog.sample.json')],
    { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdoutBuf = '';
  let stderrBuf = '';
  proc.stderr.on('data', (d) => { stderrBuf += d.toString(); });
  const url = await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error(`server timeout: ${stderrBuf}`)), 30000);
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
      rejectReady(new Error(`server exited (${code}): ${stderrBuf}`));
    });
  });
  return {
    proc, url, dbPath, hubPath, env,
    touchHub: (ageSec = 0) => { if (existsSync(hubPath)) runPython(TOUCH_HUB_PY, [hubPath, String(ageSec)], env); },
    mutate: (...args) => runPython(MUTATE_PY, [dbPath, ...args], env),
    dropWorker: (name) => runPython(DROP_WORKER_PY, [hubPath, name], env),
    stderr: () => stderrBuf,
  };
}

async function openBrowser(sandbox) {
  const profile = join(sandbox, 'chrome');
  mkdirSync(profile, { mode: 0o700 });
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required',
    `--user-data-dir=${profile}`, '--remote-debugging-port=0', 'about:blank'], { stdio: 'ignore' });
  const portFile = join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 150 && !existsSync(portFile); i += 1) await sleep(100);
  if (!existsSync(portFile)) throw new Error('Chrome DevToolsActivePort did not appear');
  const port = readFileSync(portFile, 'utf8').split('\n')[0].trim();
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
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
  const send = (method, params = {}) => new Promise((resolveCmd) => {
    seq += 1;
    waiting.set(seq, resolveCmd);
    ws.send(JSON.stringify({ id: seq, method, params }));
  });
  for (const domain of ['Runtime', 'Log', 'Network', 'Page']) await send(`${domain}.enable`);
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  return { chrome, send, on: (fn) => listeners.push(fn) };
}

// ---------------------------------------------------------------------------------------------------------------
// The walk
// ---------------------------------------------------------------------------------------------------------------
async function main() {
  const sandbox = mkdtempSync(join(tmpdir(), 'tt-all-views-e2e-'));
  const srv = await startServer(sandbox);
  if (process.env.TT_ALL_VIEWS_HOLD) {
    // Look at the seeded sandbox by hand: the server stays up until this process is stopped
    console.log(`sandbox server: ${srv.url} (Ctrl+C to stop)`);
    const timer = setInterval(() => srv.touchHub(), 60000);
    await new Promise((stop) => { process.on('SIGINT', stop); process.on('SIGTERM', stop); });
    clearInterval(timer);
    srv.proc.kill('SIGTERM');
    await sleep(400);
    rmSync(sandbox, { recursive: true, force: true });
    return;
  }
  const browser = await openBrowser(sandbox);
  const { send } = browser;
  const origin = srv.url.replace(/\/$/, '');
  // Names from a real snapshot stay out of the output: paths and queries are reduced to their route
  const routeOf = (rawUrl) => {
    try {
      const u = new URL(rawUrl);
      const path = u.pathname.replace(/\/api\/tasks\/[^/]+/, '/api/tasks/<id>').replace(/\/api\/groups\/[^/]+/, '/api/groups/<id>');
      return SNAPSHOT ? path : path + u.search;
    } catch {
      return String(rawUrl).slice(0, 80);
    }
  };

  // One bucket per view: everything the browser reports while that view is on screen
  const buckets = [];
  let bucket = null;
  const requests = new Map();
  browser.on((msg) => {
    if (!bucket) return;
    const p = msg.params || {};
    if (msg.method === 'Network.requestWillBeSent') {
      requests.set(p.requestId, { url: p.request.url, method: p.request.method });
      bucket.requests += 1;
    } else if (msg.method === 'Network.responseReceived') {
      const status = p.response.status;
      bucket.statuses[status] = (bucket.statuses[status] || 0) + 1;
      if (status >= 400) bucket.httpErrors.push(`${status} ${(requests.get(p.requestId) || {}).method || 'GET'} ${routeOf(p.response.url)}`);
    } else if (msg.method === 'Network.loadingFailed') {
      const req = requests.get(p.requestId) || {};
      const line = `${p.errorText} ${req.method || ''} ${routeOf(req.url || '')}`.trim();
      if (p.canceled && p.errorText === 'net::ERR_ABORTED') bucket.aborted.push(line);
      else bucket.failedRequests.push(line);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      bucket.pageErrors.push(String(p.exceptionDetails.exception?.description || p.exceptionDetails.text).slice(0, 300));
    } else if (msg.method === 'Runtime.consoleAPICalled' && (p.type === 'error' || p.type === 'assert')) {
      bucket.consoleErrors.push(p.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 300));
    } else if (msg.method === 'Log.entryAdded' && p.entry.level === 'error') {
      bucket.consoleErrors.push(`${p.entry.text} ${routeOf(p.entry.url || '')}`.slice(0, 300));
    }
  });
  const begin = (view, label) => {
    bucket = { view, label, requests: 0, statuses: {}, httpErrors: [], failedRequests: [], aborted: [], pageErrors: [], consoleErrors: [] };
    buckets.push(bucket);
    return bucket;
  };

  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) {
      throw new Error(`evaluate failed: ${r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text}`);
    }
    return r.result?.result?.value;
  };
  const waitFor = async (expr, ms = 8000) => {
    for (let t = 0; t < ms; t += 100) {
      if (await evaluate(expr)) return true;
      await sleep(100);
    }
    return false;
  };
  const navigate = async (query) => {
    await send('Page.navigate', { url: `${origin}/${query}` });
    await waitFor("document.readyState === 'complete'", 10000);
  };
  // The page's own fetch: same origin, same cookies, the answers the views themselves get
  const API_JS = `(async () => {
    const j = async (p) => { const r = await fetch(p, { cache: 'no-store' }); return { status: r.status, body: r.status === 200 ? await r.json() : null }; };
    const [tasks, sense, dash, groups, decisions, decisionsAll, rpg] = await Promise.all([
      j('/api/tasks'), j('/api/sense'), j('/api/dashboard'), j('/api/groups'), j('/api/office/decisions'),
      j('/api/office/decisions?status=all'), j('/api/rpg/state'),
    ]);
    return { tasks, sense, dash, groups, decisions, decisionsAll, rpg };
  })()`;
  const fetchApi = async () => {
    const raw = await evaluate(API_JS);
    const statuses = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v.status]));
    return { statuses, ...Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v.body])) };
  };
  const countBy = (list, key) => list.reduce((m, x) => { const k = key(x); m[k] = (m[k] || 0) + 1; return m; }, {});

  try {
    // -----------------------------------------------------------------------------------------------------------
    // 0. The API itself: every endpoint the views read answers 200, and the endpoints agree with one another
    // -----------------------------------------------------------------------------------------------------------
    srv.touchHub();
    begin('api', 'endpoints');
    await navigate('');
    await waitFor("!!document.querySelector('.tt-kpis .tt-kpi-value')");
    const endpointStatuses = await evaluate(`(async () => {
      const paths = ['/api/tasks', '/api/sense', '/api/dashboard', '/api/dashboard?days=14', '/api/dashboard?days=30',
        '/api/trends', '/api/trends?days=7', '/api/trends?days=30', '/api/trends?days=all', '/api/projects',
        '/api/pipelines', '/api/config/models', '/api/groups', '/api/quota', '/api/catalog', '/api/studio/events', '/api/office/prefs',
        '/api/office/packs', '/api/office/decisions', '/api/office/decisions?status=all', '/api/office/handoffs?since=0',
        '/api/office/blocked-asks', '/api/rpg/state', '/api/rpg/skills', '/api/rpg/leaderboard', '/api/rpg/bestiary'];
      const out = {};
      for (const p of paths) out[p] = (await fetch(p, { cache: 'no-store' })).status;
      return out;
    })()`);
    const badEndpoints = Object.entries(endpointStatuses).filter(([, s]) => s !== 200);
    check('api', `all ${Object.keys(endpointStatuses).length} read endpoints answer HTTP 200`, badEndpoints.length === 0, badEndpoints);

    let api = await fetchApi();
    const tasksOf = (a) => a.tasks.tasks;
    const openOf = (a) => tasksOf(a).filter((t) => t.state !== 'closed');
    const summary = api.dash.summary;
    check('api', '/api/dashboard and /api/tasks agree on totals (total / open / closed)',
      summary.total_tasks === tasksOf(api).length && summary.open_tasks === openOf(api).length
        && summary.closed_tasks === tasksOf(api).length - openOf(api).length,
      { dash: [summary.total_tasks, summary.open_tasks, summary.closed_tasks], tasks: [tasksOf(api).length, openOf(api).length] });
    const stateCounts = countBy(tasksOf(api), (t) => t.state);
    const dashStates = ['running', 'claiming', 'saved', 'review', 'decision', 'waiting', 'draft'];
    check('api', '/api/dashboard per-state figures equal the task list per state',
      dashStates.every((s) => (summary[s] || 0) === (stateCounts[s] || 0)),
      { dash: Object.fromEntries(dashStates.map((s) => [s, summary[s]])), tasks: stateCounts });
    check('api', '/api/dashboard waiting_dep equals the waiting tasks with an unmet dependency in /api/tasks',
      summary.waiting_dep === tasksOf(api).filter((t) => t.state === 'waiting' && !t.paused && (t.unmet || []).length > 0).length,
      { dash: summary.waiting_dep });
    const groupCounts = api.groups.counts;
    check('api', '/api/groups counts add up to the open tasks of /api/tasks',
      groupCounts.grouped_open_tasks + groupCounts.ungrouped_open_tasks === openOf(api).length
        && groupCounts.ungrouped_open_tasks === summary.ungrouped_open,
      { groups: groupCounts, open: openOf(api).length, dashUngrouped: summary.ungrouped_open });
    check('api', '/api/sense counts its own lists (active_workers_count, active_bots_count)',
      api.sense.active_workers_count === api.sense.active_workers.length && api.sense.active_bots_count === api.sense.active_bots.length,
      { workers: [api.sense.active_workers_count, api.sense.active_workers.length] });
    const rpgMonsters = api.rpg.world_summary.active_monsters || [];
    check('api', '/api/rpg/state lists exactly the open tasks as monsters',
      same(rpgMonsters.map((m) => String(m.task_id ?? m.taskId ?? m.id)).sort(), openOf(api).filter((t) => t.state !== 'draft').map((t) => String(t.id)).sort())
        || same(rpgMonsters.map((m) => String(m.task_id ?? m.taskId ?? m.id)).sort(), openOf(api).map((t) => String(t.id)).sort()),
      { monsters: rpgMonsters.length, open: openOf(api).length });

    const lostMark = openOf(api).filter((t) => !t.paused && ['waiting', 'ready', 'draft'].includes(t.state)
      && (t.unmet_deps || []).length > 0 && t.live_state === 'waiting');
    check('api', 'a waiting task a dependency still holds back reports live_state queued (also after the sensor filed it waiting)',
      lostMark.length === 0, SNAPSHOT ? lostMark.length : lostMark.map((t) => t.id));

    if (!SNAPSHOT) {
      check('api', 'seed: totals, per-state and per-project figures are the hand-written ones',
        tasksOf(api).length === EXPECT.total && openOf(api).length === EXPECT.open && same(stateCounts, EXPECT.byState)
          && same(countBy(openOf(api), (t) => t.project), EXPECT.openByProject),
        { stateCounts, byProject: countBy(openOf(api), (t) => t.project) });
      check('api', 'seed: every open task carries its C0-C3 complexity',
        same(Object.fromEntries(openOf(api).map((t) => [t.id, t.complexity])), EXPECT.complexity));
      check('api', 'seed: the --after dependency is reported unmet on the child only',
        same(openOf(api).filter((t) => (t.unmet_deps || []).length > 0).map((t) => t.id), EXPECT.afterBlocked));
      check('api', 'seed: decisions carry their hit counts (active 4 of 5)',
        api.decisions.decisions.length === EXPECT.decisions.active && api.decisionsAll.decisions.length === EXPECT.decisions.all
          && same(Object.fromEntries(api.decisions.decisions.map((d) => [d.policy_code, d.hit_count])), EXPECT.decisions.hits),
        api.decisions.decisions.map((d) => [d.policy_code, d.hit_count]));
      check('api', 'seed: sensor reading is fresh with four workers, two of them named dev-1 in two projects',
        api.sense.stale_sensor === false && api.sense.active_workers.length === EXPECT.sense.active
          && api.sense.active_workers.filter((w) => w.worktree === 'dev-1').map((w) => w.project).sort().join() === 'beta,gamma');
    }

    // -----------------------------------------------------------------------------------------------------------
    // 1. 總覽 (dashboard): KPI tiles, project matrix, attention list
    // -----------------------------------------------------------------------------------------------------------
    begin('dashboard', '/');
    await navigate('');
    const dashReady = await waitFor("document.querySelectorAll('.tt-kpis .tt-kpi-value').length >= 5 && !!document.querySelector('.tt-rows, .tt-empty')");
    check('dashboard', 'overview renders its KPI tiles and project matrix', dashReady);
    api = await fetchApi();
    const dashDom = await evaluate(`(() => {
      const kpi = {};
      for (const b of document.querySelectorAll('.tt-kpis .tt-kpi')) {
        kpi[b.dataset.kind] = { value: b.querySelector('.tt-kpi-value').textContent.trim(), hint: b.querySelector('.tt-kpi-hint').textContent.trim() };
      }
      const rows = [...document.querySelectorAll('.tt-rows .tt-row')].map((li) => ({
        id: li.querySelector('.tt-cell-name').dataset.project || li.querySelector('.tt-cell-name small')?.textContent.trim() || li.querySelector('.tt-cell-name').textContent.trim(),
        cells: Object.fromEntries([...li.querySelectorAll('.tt-cell[data-kind]')].map((c) => [c.dataset.kind, Number(c.querySelector('.tt-cell-num').textContent)])),
      }));
      return {
        kpi, rows,
        projectsLabel: document.querySelector('.tt-matrix .tt-panel-bar .tt-muted')?.textContent.trim() || '',
        attention: document.querySelectorAll('.tt-attn-list > li').length,
        attentionLabel: document.querySelector('.tt-attention .tt-panel-bar .tt-muted')?.textContent.trim() || '',
        focus: document.querySelector('.tt-focus')?.textContent.trim() || '',
        bars: [...document.querySelectorAll('.tt-bars .tt-bar')].map((li) => Number(li.dataset.count)),
        activeWindow: document.querySelector('.tt-seg-btn[aria-pressed="true"], .tt-seg-btn.is-active')?.textContent.trim() || '',
      };
    })()`);
    const ds = api.dash.summary;
    const kpiWant = {
      needs_owner: ds.needs_owner, blocked_total: ds.blocked_total, idle_sessions: ds.idle_sessions,
      open_tasks: ds.open_tasks, closed_window: api.dash.throughput.closed_count,
    };
    const kpiGot = Object.fromEntries(Object.entries(dashDom.kpi).map(([k, v]) => [k, Number(v.value)]));
    check('dashboard', 'five KPI tiles show the /api/dashboard summary figures', same(kpiGot, kpiWant), { got: kpiGot, want: kpiWant });
    check('dashboard', 'KPI hints are the server hints (per-status breakdown)',
      ['needs_owner', 'blocked_total', 'idle_sessions', 'open_tasks'].every((k) => dashDom.kpi[k]?.hint.replace(/\s+/g, '') === String(api.dash.hints[k]).replace(/\s+/g, '')),
      Object.fromEntries(Object.entries(dashDom.kpi).map(([k, v]) => [k, v.hint])));
    check('dashboard', 'project matrix lists every project with its /api/dashboard counts',
      dashDom.rows.length === api.dash.projects.length && dashDom.projectsLabel === `${api.dash.projects_total} 個專案`
        && api.dash.projects.every((p, i) => {
          const cells = dashDom.rows[i].cells;
          return cells.needs_owner === p.counts.needs_owner && cells.blocked === p.counts.blocked && cells.overdue === p.counts.overdue
            && cells.idle === p.counts.idle && cells.running === p.counts.running && cells.review === p.counts.review
            && cells.closed_window === p.counts.closed_window;
        }),
      { rows: dashDom.rows.length, projects: api.dash.projects.length, label: dashDom.projectsLabel });
    check('dashboard', 'attention list shows every item the API lists and its total',
      dashDom.attention === api.dash.attention.length && dashDom.attentionLabel === `${api.dash.attention_total} 項`,
      { dom: dashDom.attention, api: api.dash.attention.length, label: dashDom.attentionLabel });
    check('dashboard', 'throughput bars carry the daily closed counts and sum to the window total',
      same(dashDom.bars, api.dash.throughput.daily.map((d) => d.closed))
        && dashDom.bars.reduce((a, b) => a + b, 0) === api.dash.throughput.closed_count, dashDom.bars);
    check('dashboard', 'project matrix running / review columns add up to the task list',
      dashDom.rows.reduce((s, r) => s + r.cells.running, 0) === (countBy(tasksOf(api).filter((t) => !t.paused), (t) => t.state).running || 0)
        || dashDom.rows.reduce((s, r) => s + r.cells.running, 0) === ds.running,
      { matrixRunning: dashDom.rows.reduce((s, r) => s + r.cells.running, 0), summaryRunning: ds.running });
    if (!SNAPSHOT) {
      check('dashboard', 'seed: 等你決定 2 / 受阻 2 (受阻 1 + 等前置 1) / 未結 14 / 近 7 天完成 4',
        kpiGot.needs_owner === EXPECT.needsOwner && kpiGot.blocked_total === EXPECT.blocked + EXPECT.waitingDep
          && kpiGot.open_tasks === EXPECT.open && kpiGot.closed_window === EXPECT.closedInWindow, kpiGot);
      check('dashboard', 'seed: four projects in the matrix', dashDom.rows.length === 4, dashDom.rows.map((r) => r.id));
    }
    // Window switch: 14 and 30 days reload the overview with the matching completed count
    for (const days of [30, 7]) {
      await evaluate(`[...document.querySelectorAll('.tt-seg-btn')].find((b) => b.textContent.trim() === '近 ${days} 天').click()`);
      const want = (await evaluate(`fetch('/api/dashboard?days=${days}', { cache: 'no-store' }).then((r) => r.json())`)).throughput.closed_count;
      const ok = await waitFor(`Number(document.querySelector('.tt-kpi[data-kind="closed_window"] .tt-kpi-value')?.textContent) === ${want}
        && document.querySelector('.tt-kpi[data-kind="closed_window"] .tt-kpi-label').textContent.includes('${days}')`, 6000);
      check('dashboard', `window switch to ${days} days shows that window's completed count (${want})`, ok);
    }
    // KPI drill-down lands on the list with exactly the tasks the API drills to
    const drillWant = api.dash.drill.blocked.length;
    await evaluate("document.querySelector('.tt-kpi[data-kind=\"blocked_total\"]').click()");
    const drilled = await waitFor(`location.search.includes('view=list') && document.querySelectorAll('#work .task[data-id]').length === ${drillWant}`, 6000);
    check('dashboard', `clicking the 受阻 tile opens the list on exactly the ${drillWant} blocked tasks`, drilled || drillWant === 0,
      await evaluate("({ q: location.search, rows: document.querySelectorAll('#work .task[data-id]').length })"));

    // -----------------------------------------------------------------------------------------------------------
    // 2. 列表 (flat + groups) and 看板
    // -----------------------------------------------------------------------------------------------------------
    begin('list', '?view=list&layout=flat');
    await navigate('?view=list&layout=flat');
    check('list', 'flat list renders', await waitFor("!!document.getElementById('count')?.textContent.includes('筆')"));
    api = await fetchApi();
    const LIST_DOM = `(() => ({
      count: document.getElementById('count').textContent.trim(),
      toggleClosed: document.getElementById('toggleClosed').textContent.trim(),
      rows: [...document.querySelectorAll('#work .task[data-id]')].map((n) => ({
        id: n.dataset.id,
        state: [...(n.querySelector('.state')?.classList || [])].filter((c) => c !== 'state').join(' '),
        stage: [...(n.querySelector('.stage-badge')?.classList || [])].filter((c) => c.startsWith('is-')).map((c) => c.slice(3)).join(' '),
        complexity: n.querySelector('.cx-badge')?.textContent.trim() || '',
        live: Boolean(n.querySelector('.sense-badge.is-live')),
        dep: n.querySelector('.sense-badge.is-queued')?.textContent.trim() || '',
        lane: [...(n.closest('.lane')?.classList || [])].find((c) => /^p[0-3]$/.test(c)) || '',
      })),
      lanes: Object.fromEntries([...document.querySelectorAll('#work .lane')].map((l) => [
        [...l.classList].find((c) => /^p[0-3]$/.test(c)), Number((l.querySelector('h3')?.textContent.match(/·\\s*(\\d+)/) || [])[1]),
      ])),
      senseBar: [...document.querySelectorAll('#senseBar .sense-pill')].map((n) => n.textContent.trim()),
      senseAge: document.getElementById('senseAgeText')?.textContent.trim() || '',
    }))()`;
    let listDom = await evaluate(LIST_DOM);
    const openIds = () => openOf(api).map((t) => String(t.id)).sort();
    const closedCount = () => tasksOf(api).length - openOf(api).length;
    check('list', 'flat list: one row per open task, no duplicate, no closed task',
      same(listDom.rows.map((r) => r.id).sort(), openIds()), { rows: listDom.rows.length, open: openIds().length });
    check('list', 'flat list: the counter reads "open / total 筆" and the closed toggle carries the closed count',
      listDom.count === `${openOf(api).length} / ${tasksOf(api).length} 筆` && listDom.toggleClosed.includes(`（${closedCount()}）`),
      { count: listDom.count, toggle: listDom.toggleClosed });
    const byId = () => new Map(tasksOf(api).map((t) => [String(t.id), t]));
    // The stage a row wears: where somebody is on it right now, else the ledger's stage (a custom pipeline's own
    // stage key included); a task with neither is placed by its state and segment (a draft with no stage reads 開發)
    const STAGE_KEYS = ['dispatch', 'spec', 'dev', 'test', 'review', 'deploy', 'done'];
    const STAGE_ALIASES = { triage: 'dispatch', assign: 'dispatch', sre: 'deploy', ship: 'deploy' };
    const stageShownFor = (t) => {
      if (t.state === 'closed') return 'done';
      const named = String(t.live_stage || t.stage || '').trim().toLowerCase();
      if (named) return STAGE_ALIASES[named] || named;
      if (t.state === 'review' || t.segment === 'ship') return 'review';
      return t.segment === 'spec' ? 'spec' : 'dev';
    };
    // Held back by a dependency (--after): what every view marks as 等前置
    const heldBack = (t) => Boolean(t) && t.state !== 'closed' && t.live_state === 'queued' && (t.unmet_deps || []).length > 0;
    const rowMismatch = (rows) => rows.filter((r) => {
      const t = byId().get(r.id);
      if (!t) return true;
      if (r.state !== t.state) return true;
      if (stageShownFor(t) !== r.stage) return true;
      if (r.lane && r.lane !== `p${t.priority}`) return true;
      if (r.live !== (t.live_state === 'live')) return true;
      return false;
    }).map((r) => r.id);
    check('list', 'flat list: each row shows its task\'s state, stage badge, priority lane and LIVE mark',
      rowMismatch(listDom.rows).length === 0, SNAPSHOT ? rowMismatch(listDom.rows).length : rowMismatch(listDom.rows));
    const depRowsOk = (rows) => rows.every((r) => {
      const t = byId().get(r.id);
      return heldBack(t) ? r.dep.includes(String(t.unmet_deps[0])) : r.dep === '';
    });
    check('list', 'flat list: a row is marked 等前置 <parent> exactly when a dependency still holds its task back',
      depRowsOk(listDom.rows), { marked: listDom.rows.filter((r) => r.dep).length, held: openOf(api).filter(heldBack).length });
    const laneWant = Object.fromEntries([0, 1, 2, 3].map((p) => [`p${p}`, openOf(api).filter((t) => t.priority === p).length]));
    check('list', 'flat list: the four priority lane counters equal the open tasks of each priority', same(listDom.lanes, laneWant),
      { got: listDom.lanes, want: laneWant });
    const sn = api.sense;
    const stuckWant = (Number(sn.stalled_count) || 0) + (Number(sn.starved_count) || 0);
    const senseWant = [`即時感知 · ${sn.stale_sensor ? 0 : sn.active_workers_count} 活躍`, `${stuckWant} 卡住`, `${sn.mail_pending_count} 待收信`, `${sn.mem_count} 決策`];
    check('list', 'sense bar shows the /api/sense figures (active / stuck / mail / decisions)',
      senseWant.every((text) => listDom.senseBar.includes(text)), { got: listDom.senseBar, want: senseWant });
    if (!SNAPSHOT) {
      check('list', 'seed: 14 open rows, sense bar 4 活躍 / 1 卡住 / 3 待收信 / 4 決策',
        listDom.rows.length === EXPECT.open && same(senseWant, ['即時感知 · 4 活躍', '1 卡住', '3 待收信', '4 決策']), senseWant);
      check('list', 'seed: every row carries its C0-C3 complexity badge',
        same(Object.fromEntries(listDom.rows.map((r) => [r.id, r.complexity])), EXPECT.complexity),
        Object.fromEntries(listDom.rows.map((r) => [r.id, r.complexity])));
    } else {
      check('list', 'every row shows the complexity badge of its task (C0-C3, none when the task has none)',
        listDom.rows.every((r) => r.complexity === (byId().get(r.id)?.complexity || '')));
    }

    // Filters, search, closed toggle
    const firstProject = Object.entries(countBy(openOf(api), (t) => t.project)).sort((a, b) => b[1] - a[1])[0];
    if (firstProject) {
      const [proj, n] = firstProject;
      const clicked = await evaluate(`(() => {
        const chip = [...document.querySelectorAll('#filters .chips button')].find((b) => b.textContent.trim() === ${JSON.stringify(proj)});
        if (!chip) return false;
        chip.click();
        return true;
      })()`);
      const ok = clicked && await waitFor(`document.querySelectorAll('#work .task[data-id]').length === ${n}`, 5000);
      listDom = await evaluate(LIST_DOM);
      check('list', 'project filter chip shows exactly that project\'s open tasks and the counter follows',
        ok && listDom.count === `${n} / ${tasksOf(api).length} 筆` && listDom.rows.every((r) => byId().get(r.id)?.project === proj),
        { count: listDom.count, rows: listDom.rows.length, want: n });
      await evaluate("document.getElementById('clear').click()");
      await waitFor(`document.querySelectorAll('#work .task[data-id]').length === ${openOf(api).length}`, 5000);
    }
    const probe = openOf(api)[0];
    if (probe) {
      const hits = openOf(api).filter((t) => [t.id, t.project, t.title, t.next_action, t.wait_for].some((v) => String(v ?? '').toLowerCase().includes(String(probe.id).toLowerCase()))).length;
      await evaluate(`(() => { const s = document.getElementById('search'); s.value = ${JSON.stringify(String(probe.id))}; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      const ok = await waitFor(`document.querySelectorAll('#work .task[data-id]').length === ${hits}`, 5000);
      check('list', 'search by a task id narrows the list to the matching rows', ok,
        await evaluate("document.querySelectorAll('#work .task[data-id]').length"));
      await evaluate("document.getElementById('clear').click()");
      await waitFor(`document.querySelectorAll('#work .task[data-id]').length === ${openOf(api).length}`, 5000);
    }
    await evaluate("document.getElementById('toggleClosed').click()");
    const closedShown = await waitFor(`document.getElementById('count').textContent.trim() === '${tasksOf(api).length} / ${tasksOf(api).length} 筆'`, 8000);
    check('list', 'closed toggle adds every closed task (counter becomes total / total)', closedShown,
      await evaluate("document.getElementById('count').textContent.trim()"));
    await evaluate("document.getElementById('toggleClosed').click()");
    await waitFor(`document.getElementById('count').textContent.trim() === '${openOf(api).length} / ${tasksOf(api).length} 筆'`, 8000);

    // Task panel: a row click opens the drawer on that task, Esc closes it
    if (probe) {
      await evaluate(`document.querySelector('#work .task[data-id="' + CSS.escape(${JSON.stringify(String(probe.id))}) + '"] strong').click()`);
      const opened = await waitFor("document.getElementById('drawer')?.open === true && new URLSearchParams(location.search).has('task')", 6000);
      const drawerOk = opened && await evaluate(`new URLSearchParams(location.search).get('task') === ${JSON.stringify(String(probe.id))}
        && document.getElementById('drawer').textContent.includes(${JSON.stringify(String(probe.id))})`);
      check('list', 'clicking a row opens the task panel on that task (?task= in the URL)', drawerOk);
      const tierShown = await evaluate(`(() => {
        const dts = [...document.querySelectorAll('#drawer dl dt')];
        const dt = dts.find((n) => n.textContent.trim() === '複雜度');
        return dt ? dt.nextElementSibling.textContent.trim() : '';
      })()`);
      check('list', 'the task panel names the task\'s complexity tier (nothing when the task has none)',
        probe.complexity ? tierShown.startsWith(`${probe.complexity} `) : tierShown === '', SNAPSHOT ? tierShown.slice(0, 2) : tierShown);
      await evaluate("document.getElementById('drawer').close()");
      await waitFor("document.getElementById('drawer')?.open !== true", 4000);
    }

    begin('list', '?view=list (groups)');
    await navigate('?view=list');
    check('list', 'groups layout renders', await waitFor("!!document.querySelector('#work .grp-root')"));
    api = await fetchApi();
    const grpDom = await evaluate(`(() => ({
      count: document.getElementById('count').textContent.trim(),
      heading: document.querySelector('.grp-ungrouped-title')?.textContent.trim() || '',
      groups: document.querySelectorAll('.grp-card[data-group-id]').length,
      inferred: document.querySelectorAll('.grp-card.grp-inferred').length,
      rows: [...document.querySelectorAll('#work .grp-task[data-id]')].map((n) => ({ id: n.dataset.id, complexity: n.querySelector('.cx-badge')?.textContent.trim() || '' })),
    }))()`);
    check('list', 'groups layout: every row shown carries the complexity badge of its task',
      grpDom.rows.every((r) => r.complexity === (byId().get(r.id)?.complexity || '')), { rows: grpDom.rows.length });
    const visibleGroups = api.groups.groups.filter((g) => g.status !== 'done' && g.status !== 'archived').length;
    check('list', 'groups layout: the ungrouped heading counts the open ungrouped tasks of /api/groups (same as the overview)',
      api.groups.counts.ungrouped_open_tasks === 0
        ? grpDom.heading === '' || grpDom.heading.startsWith('未歸組的未結任務（0 筆）')
        : grpDom.heading.startsWith(`未歸組的未結任務（${api.groups.counts.ungrouped_open_tasks} 筆）`),
      { heading: grpDom.heading, api: api.groups.counts.ungrouped_open_tasks });
    check('list', 'groups layout: formal group cards equal the groups the API returns',
      grpDom.groups === api.groups.groups.length || grpDom.groups === visibleGroups, { dom: grpDom.groups, api: api.groups.groups.length });

    begin('board', '?view=board');
    await navigate('?view=board');
    check('board', 'board renders', await waitFor("!!document.querySelector('#work.board .lane')"));
    api = await fetchApi();
    const boardDom = await evaluate(LIST_DOM);
    check('board', 'board: one card per open task, no duplicate, no closed task',
      same(boardDom.rows.map((r) => r.id).sort(), openIds()), { cards: boardDom.rows.length, open: openIds().length });
    check('board', 'board: each card shows its task\'s state, stage badge, priority lane and LIVE mark',
      rowMismatch(boardDom.rows).length === 0, SNAPSHOT ? rowMismatch(boardDom.rows).length : rowMismatch(boardDom.rows));
    check('board', 'board: a card is marked 等前置 <parent> exactly when a dependency still holds its task back',
      depRowsOk(boardDom.rows), { marked: boardDom.rows.filter((r) => r.dep).length });
    check('board', 'board: every card carries the complexity badge of its task',
      boardDom.rows.every((r) => r.complexity === (byId().get(r.id)?.complexity || '')));
    check('board', 'board: lane counters equal the open tasks of each priority',
      same(boardDom.lanes, Object.fromEntries([0, 1, 2, 3].map((p) => [`p${p}`, openOf(api).filter((t) => t.priority === p).length]))), boardDom.lanes);
    check('board', 'board and list agree on the counter', boardDom.count === `${openOf(api).length} / ${tasksOf(api).length} 筆`, boardDom.count);

    // -----------------------------------------------------------------------------------------------------------
    // 3. 實況 (factory line / pipeline)
    // -----------------------------------------------------------------------------------------------------------
    srv.touchHub();
    begin('pipeline', '?view=pipeline');
    await navigate('?view=pipeline');
    const studioUp = await waitFor("document.querySelectorAll('#studioView [data-bay-key]').length >= 7 || document.querySelectorAll('[data-bay-key]').length >= 7", 12000);
    check('pipeline', '?view=pipeline opens the factory line and rewrites the URL to ?view=studio',
      studioUp && await evaluate("new URLSearchParams(location.search).get('view') === 'studio'"), await evaluate('location.search'));
    api = await fetchApi();
    const STUDIO_DOM = `(() => {
      const num = (n) => Number(String(n || '').replace(/[^0-9]/g, '')) || 0;
      const bays = [...document.querySelectorAll('[data-bay-key]')].map((n) => ({
        key: n.dataset.bayKey, label: n.textContent.trim(), count: num(n.querySelector('.st-bay-num')?.textContent), alert: n.classList.contains('has-alert'),
      }));
      const cards = [...document.querySelectorAll('.st-floor [data-id], .st-cards [data-id], [data-card-id]')];
      const text = (sel) => [...document.querySelectorAll(sel)].map((n) => n.textContent.trim().replace(/\\s+/g, ' '));
      return {
        bays,
        pills: text('.st-pill'),
        stageFilter: Object.fromEntries([...document.querySelectorAll('[data-stage-filter]')].map((n) => [n.dataset.stageFilter, num(n.textContent)])),
        projFilter: Object.fromEntries([...document.querySelectorAll('[data-project-filter]')].map((n) => [n.dataset.projectFilter, num(n.textContent)])),
        allChip: text('.st-proj-chips button, .st-filter-row button').find((t) => t.startsWith('全部')) || '',
        untracked: [...document.querySelectorAll('article[data-untracked-live="1"]')].map((n) => ({ id: n.dataset.id, stage: n.dataset.stage })),
        // Station cards (one per in-progress item, with the stage it wears) and the waiting-shelf rows
        cards: [...document.querySelectorAll('article.st-station[data-id], article.st-live-station[data-id]')].map((n) => ({
          id: n.dataset.id, stage: n.dataset.stage || '',
          cx: n.querySelector('[data-complexity]')?.dataset.complexity || '',
        })),
        queue: [...document.querySelectorAll('.st-q-row[data-id]')].map((n) => ({
          id: n.dataset.id, dep: n.querySelector('.st-q-dep')?.textContent.trim() || '',
          cx: n.querySelector('[data-complexity]')?.dataset.complexity || '',
        })),
        shelves: text('.st-shelf-pin'),
        senseBar: [...document.querySelectorAll('#senseBar .sense-pill')].map((n) => n.textContent.trim()),
        ticker: text('.st-ticker-item').length,
        workspace: text('.st-ws-tab.is-active, [data-pipeline-id].is-active')[0] || '',
      };
    })()`;
    let studio = await evaluate(STUDIO_DOM);
    check('pipeline', 'seven stations in order: dispatch -> spec -> dev -> test -> review -> deploy -> done',
      same(studio.bays.map((b) => b.key), ['dispatch', 'spec', 'dev', 'test', 'review', 'deploy', 'done']), studio.bays.map((b) => b.label));
    const doneBay = studio.bays.find((b) => b.key === 'done');
    check('pipeline', 'the done station counts every closed task of /api/tasks', doneBay && doneBay.count === closedCount(),
      { dom: doneBay?.count, api: closedCount() });
    const deliveredPill = studio.pills.find((t) => t.startsWith('累計交付')) || '';
    check('pipeline', 'the 累計交付 pill equals the done station', deliveredPill === `累計交付 ${closedCount()}`, deliveredPill);
    check('pipeline', 'sense bar on the factory line shows the same /api/sense figures as the list',
      senseWant.every((text) => studio.senseBar.includes(text)), studio.senseBar);
    const workBays = studio.bays.filter((b) => b.key !== 'done');
    // A station head counts what stands in its bay (its stage plus the alerts routed there); the chips count by
    // stage and keep the alerts in a chip of their own. Both describe the same set of in-progress items.
    const chipSum = Object.values(studio.stageFilter).reduce((a, b) => a + b, 0);
    check('pipeline', 'station heads and stage chips count the same in-progress items (heads sum = chips sum, no head below its chip)',
      workBays.reduce((s2, b) => s2 + b.count, 0) === chipSum && workBays.every((b) => b.count >= (studio.stageFilter[b.key] || 0)),
      { bays: workBays.map((b) => [b.key, b.count]), chips: studio.stageFilter });
    const cardsByStage = countBy(studio.cards.filter((c) => STAGE_KEYS.includes(c.stage)), (c) => c.stage);
    check('pipeline', 'each stage chip equals the station cards wearing that stage',
      ['dispatch', 'spec', 'dev', 'test', 'review', 'deploy'].every((k) => (studio.stageFilter[k] || 0) === (cardsByStage[k] || 0)),
      { chips: studio.stageFilter, cards: cardsByStage });
    const cardTask = (c) => byId().get(c.id);
    check('pipeline', 'every station card and shelf row is an open task of /api/tasks or a fresh untracked worker, shown once',
      [...studio.cards, ...studio.queue].every((c) => String(c.id).startsWith('__live__:') || (cardTask(c) && cardTask(c).state !== 'closed'))
        && new Set([...studio.cards, ...studio.queue].map((c) => c.id)).size === studio.cards.length + studio.queue.length,
      { cards: studio.cards.length, queue: studio.queue.length });
    check('pipeline', 'every station card and shelf row carries the complexity badge of its task',
      [...studio.cards, ...studio.queue].filter((c) => cardTask(c)).every((c) => c.cx === (cardTask(c).complexity || '')),
      SNAPSHOT ? null : [...studio.cards, ...studio.queue].filter((c) => cardTask(c) && c.cx !== (cardTask(c).complexity || '')));
    const depRows = studio.queue.filter((q) => q.dep);
    check('pipeline', 'a shelf row shows 等前置 <parent> exactly when a dependency still holds its task back',
      studio.queue.every((q) => (heldBack(cardTask(q)) ? q.dep.includes(String(cardTask(q).unmet_deps[0])) : q.dep === '')),
      { depRows: depRows.length, held: studio.queue.filter((q) => heldBack(cardTask(q))).length });
    const runningPill = studio.pills.find((t) => t.startsWith('運作中')) || '';
    check('pipeline', 'the 運作中 pill equals the station cards shown (stage chips plus the alert chip)',
      runningPill === `運作中 ${chipSum}` && chipSum === studio.cards.length, { runningPill, chipSum, cards: studio.cards.length });
    const projSum = Object.values(studio.projFilter).reduce((a, b) => a + b, 0);
    const freshWorkers = api.sense.stale_sensor ? [] : api.sense.active_workers;
    check('pipeline', 'project chips add up to the open tasks plus the untracked live workers shown',
      projSum === openOf(api).filter((t) => t.state !== 'draft').length + studio.untracked.length
        || projSum === openOf(api).length + studio.untracked.length,
      { projSum, open: openOf(api).length, untracked: studio.untracked.length });
    check('pipeline', 'no more untracked live cards than fresh active workers (none when the sensor is stale)',
      studio.untracked.length <= freshWorkers.length, { untracked: studio.untracked.length, workers: freshWorkers.length });
    if (!SNAPSHOT) {
      const wantStage = {};
      for (const [stage, ids] of Object.entries(EXPECT.stage)) for (const id of ids) wantStage[id] = stage;
      Object.assign(wantStage, EXPECT.alerts);
      check('pipeline', 'seed: every in-progress item wears its stage (six stages, the untracked reviewer, three alerts)',
        same(Object.fromEntries(studio.cards.map((c) => [c.id, c.stage])), wantStage), Object.fromEntries(studio.cards.map((c) => [c.id, c.stage])));
      check('pipeline', 'seed: stage chips are dispatch 1 / spec 1 / dev 3 / test 1 / review 2 / deploy 1 / alerts 3',
        same(studio.stageFilter, { ...Object.fromEntries(Object.entries(EXPECT.stage).map(([k, v]) => [k, v.length])), alert: Object.keys(EXPECT.alerts).length }),
        studio.stageFilter);
      check('pipeline', 'seed: station heads are dispatch 1 / spec 1 / dev 3 / test 1 / review 4 / deploy 2 / done 6',
        same(Object.fromEntries(workBays.map((b) => [b.key, b.count])), EXPECT.bay) && doneBay.count === EXPECT.done,
        studio.bays.map((b) => [b.key, b.count]));
      check('pipeline', 'seed: exactly one untracked live card, the delta reviewer at review; the two dev-1 workers and the deploy worker belong to their tasks',
        same(studio.untracked, [{ id: '__live__:delta-rev-pr9', stage: 'review' }]), studio.untracked);
      check('pipeline', 'seed: project chips alpha 5 / beta 4 / gamma 3 / delta 3 (2 tasks + 1 untracked worker)',
        same(studio.projFilter, { alpha: 5, beta: 4, gamma: 3, delta: 3 }), studio.projFilter);
      check('pipeline', 'seed: the review gate raises the alert (CI failed) and the shelf holds the three queued tasks, the --after one marked 等前置 delta-deploy',
        studio.bays.find((b) => b.key === 'review').alert && same(studio.queue.map((q) => q.id).sort(), [...EXPECT.queue].sort())
          && studio.queue.find((q) => q.id === 'delta-after').dep.includes('delta-deploy') && depRows.length === 1,
        { queue: studio.queue, reviewAlert: studio.bays.find((b) => b.key === 'review').alert });
    }

    // -----------------------------------------------------------------------------------------------------------
    // 4. 辦公室 (Office World): NPCs against the live snapshot, Command Deck decisions, avatar picker, sprites
    // -----------------------------------------------------------------------------------------------------------
    srv.touchHub();
    begin('office', '?view=office');
    await navigate('?view=office');
    const SNAP = "document.querySelector('#officeView .of-root').getOfficeViewSnapshot()";
    const officeUp = await waitFor(`!!document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot && ${SNAP}.agents.length > 0`, 20000);
    check('office', 'office mounts and its simulation has NPCs', officeUp);
    // Let seats settle: NPCs walk to their desks before they type
    await sleep(SNAPSHOT ? 9000 : 12000);
    srv.touchHub();
    api = await fetchApi();
    const office = await evaluate(`(() => {
      const s = ${SNAP};
      return {
        sense: s.sense, agents: s.agents.map((a) => ({ id: a.id, room: a.homeRoomId, mode: a.mode, pose: a.pose, taskId: a.taskId, label: a.activityLabel, x: a.x, y: a.y, char: a.characterId, role: a.role })),
        couriers: s.couriers.map((c) => ({ id: c.id, phase: c.phase, taskId: c.taskId })),
        roomMetrics: s.roomMetrics, worldW: s.worldW, worldH: s.worldH,
        bossHud: s.bossHud, boss: { inChair: s.boss.inChair, x: s.boss.x, y: s.boss.y, char: s.boss.characterId },
        dispatcherActive: s.dispatcherActive, stations: s.stations.map((x) => x.id || x.stationId || ''), occupied: s.occupiedSeatCount,
        divergence: s.frame && s.frame.divergenceMeter ? Object.keys(s.frame.divergenceMeter) : [],
        rooms: s.rooms.map((r) => r.id),
      };
    })()`);
    check('office', 'the office follows the same sensor state as /api/sense (fresh / stale)',
      office.sense.fresh === (api.sense.last_sense_at != null && !api.sense.stale_sensor), { office: office.sense, stale: api.sense.stale_sensor });
    const taskMap = byId();
    const typing = office.agents.filter((a) => a.mode === 'work' && a.pose === 'sit_type');
    const ghost = office.agents.filter((a) => a.taskId && !String(a.taskId).startsWith('__live__:')
      && (!taskMap.has(String(a.taskId)) || taskMap.get(String(a.taskId)).state === 'closed'));
    check('office', 'no NPC holds a task that is closed or unknown to /api/tasks (no ghost)', ghost.length === 0,
      SNAPSHOT ? ghost.length : ghost.map((a) => [a.id, a.taskId]));
    const workerNames = new Set(freshWorkers.map((w) => (typeof w === 'string' ? w : w.worktree || w.worker || w.name || '')));
    const workerTaskIds = new Set(freshWorkers.map((w) => (w && w.task_id ? String(w.task_id) : '')).filter(Boolean));
    const fresh = office.sense.fresh;
    const unvouched = typing.filter((a) => {
      if (!a.taskId || String(a.taskId).startsWith('__live__:')) return false;
      const t = taskMap.get(String(a.taskId));
      if (!t) return true;
      if (!fresh) return false; // ledger-driven or quiet: judged by the unit suite, not by this snapshot
      return !(t.live_state === 'live' || workerTaskIds.has(String(t.id)) || (t.live_worker && workerNames.has(t.live_worker)));
    });
    check('office', 'fresh sensor: every NPC typing on a ledger task has somebody on that task (live_state live or a fresh worker)',
      unvouched.length === 0, SNAPSHOT ? unvouched.length : unvouched.map((a) => [a.id, a.taskId]));
    const untrackedAgents = typing.filter((a) => String(a.taskId).startsWith('__live__:'));
    check('office', 'every untracked NPC stands for a fresh active worker; a stale sensor seats none',
      untrackedAgents.length <= freshWorkers.length && untrackedAgents.every((a) => [...workerNames].some((n) => String(a.taskId).endsWith(n))),
      { untracked: untrackedAgents.length, workers: freshWorkers.length });
    const dupTasks = Object.entries(countBy(office.agents.filter((a) => a.taskId), (a) => String(a.taskId))).filter(([, n]) => n > 1);
    check('office', 'no task is seated twice (one NPC per task)', dupTasks.length === 0, SNAPSHOT ? dupTasks.length : dupTasks);
    const outOfWorld = office.agents.filter((a) => !(a.x >= 0 && a.x <= office.worldW && a.y >= 0 && a.y <= office.worldH));
    check('office', 'every NPC stands inside the world bounds', outOfWorld.length === 0, outOfWorld.map((a) => a.id));
    check('office', 'couriers at rest carry no task (no stale hand-over)',
      office.couriers.every((c) => c.phase !== 'idle' || !c.taskId), office.couriers);
    check('office', 'Boss desk: pending decisions equal the overview\'s 等你決定',
      office.bossHud.pendingDecisions === api.dash.summary.needs_owner, { office: office.bossHud.pendingDecisions, dash: api.dash.summary.needs_owner });
    check('office', 'Command Room is staffed: a chief dispatcher seat and a commander seat exist',
      office.agents.some((a) => a.id === 'agent:dept:dispatch' || a.role === 'dispatcher') && office.agents.some((a) => a.id === 'agent:dept:spec' || a.role === 'commander'),
      office.agents.filter((a) => a.id.startsWith('agent:dept')).map((a) => a.id));
    check('office', 'the divergence meter clock is on the floor', office.divergence.length > 0, office.divergence);
    if (!SNAPSHOT) {
      const seat = (id) => office.agents.find((a) => a.id === id) || {};
      const pod = (p) => office.agents.filter((a) => a.room === `project:dev:${p}`);
      check('office', 'seed R3-M1: beta and gamma each run a worktree "dev-1"; both tasks have their own typing NPC',
        pod('beta').some((a) => a.taskId === 'beta-dev' && a.mode === 'work' && a.pose === 'sit_type')
          && pod('gamma').some((a) => a.taskId === 'gamma-dev' && a.mode === 'work' && a.pose === 'sit_type'),
        { beta: pod('beta').map((a) => [a.taskId, a.mode, a.pose]), gamma: pod('gamma').map((a) => [a.taskId, a.mode, a.pose]) });
      // The review room has one desk (the architect). It works on the ledger's review task; the reviewer with no
      // task is counted in that room (2 live) instead of getting a second NPC, and nobody stands for a phantom worker.
      check('office', 'seed: the untracked delta reviewer is counted once, in the review room (2 live there), with the architect on the review task',
        untrackedAgents.length === 0 && office.roomMetrics['dept:review']?.liveCount === 2 && office.roomMetrics['dept:review']?.activeCount === 2
          && seat('agent:dept:review').taskId === 'gamma-review',
        { untracked: untrackedAgents.map((a) => a.taskId), review: office.roomMetrics['dept:review'], architect: seat('agent:dept:review').taskId });
      check('office', 'seed: nine tasks have somebody on them, and nine NPCs work, each on its own task',
        typing.length === 9 && same(typing.map((a) => String(a.taskId)).sort(),
          ['alpha-dev', 'alpha-dispatch', 'alpha-spec', 'beta-dev', 'beta-qa', 'beta-test', 'delta-deploy', 'gamma-dev', 'gamma-review']),
        typing.map((a) => [a.id, a.taskId]));
      check('office', 'seed: pods count who is on a task: alpha 1 (dev), beta 3 (dev + two at test), gamma 1 (dev)',
        office.roomMetrics['project:dev:alpha']?.liveCount === 1 && office.roomMetrics['project:dev:beta']?.liveCount === 3
          && office.roomMetrics['project:dev:gamma']?.liveCount === 1,
        { alpha: office.roomMetrics['project:dev:alpha'], beta: office.roomMetrics['project:dev:beta'], gamma: office.roomMetrics['project:dev:gamma'], delta: office.roomMetrics['project:dev:delta'] });
      check('office', 'seed: the SRE console works on the deploy task and the reviewer on the review task',
        office.agents.some((a) => a.taskId === 'delta-deploy' && a.pose === 'sit_type') && office.agents.some((a) => a.taskId === 'gamma-review' && a.pose === 'sit_type'),
        office.agents.filter((a) => a.id.startsWith('agent:dept')).map((a) => [a.id, a.taskId, a.pose]));
    }

    // Boss Command Deck: the decision panel
    await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', bubbles: true }))");
    let hudOpen = await waitFor(`${SNAP}.bossHud.open === true`, 5000);
    if (!hudOpen) {
      await evaluate("document.querySelector('#officeView [data-control=\"boss-hud\"], #officeView [data-control=\"deck\"]')?.click()");
      hudOpen = await waitFor(`${SNAP}.bossHud.open === true`, 5000);
    }
    check('office', 'the Boss Command Deck opens', hudOpen);
    await waitFor(`${SNAP}.bossHud.decisionsAvailable === true || ${SNAP}.bossHud.decisionsCount >= 0`, 6000);
    await sleep(800);
    const deck = await evaluate(`(() => {
      const s = ${SNAP};
      const root = document.querySelector('#officeView');
      const kpis = [...root.querySelectorAll('.of-deck-kpi, .of-hud-kpi, [data-deck-kpi]')].map((n) => n.textContent.trim().replace(/\\s+/g, ' '));
      return { hud: s.bossHud, kpis, text: (root.querySelector('[data-panel="boss-hud"], .of-boss-hud, .of-command-deck')?.textContent || '').replace(/\\s+/g, ' ').slice(0, 4000) };
    })()`);
    const activeDecisions = api.decisions.total ?? api.decisions.decisions.length;
    check('office', 'Command Deck decision digest counts the active decisions of /api/office/decisions',
      deck.hud.decisionsCount === activeDecisions, { deck: deck.hud.decisionsCount, api: activeDecisions, summary: SNAPSHOT ? '' : deck.hud.decisionsSummary });
    check('office', 'the sense bar\'s 決策 figure and the Command Deck agree on the number of active decisions',
      api.sense.mem_count === activeDecisions, { sense: api.sense.mem_count, decisions: activeDecisions });
    // The decision memory tab lists them with their hit counts
    const tabClicked = await evaluate(`(() => {
      const tab = document.querySelector('#officeView [data-boss-tab="decisions"]');
      if (!tab) return false;
      tab.click();
      return true;
    })()`);
    await waitFor(`document.querySelectorAll('#officeView .of-dec-card').length === ${api.decisions.decisions.length}`, 6000);
    await sleep(300);
    const memory = await evaluate(`(() => {
      const s = ${SNAP};
      return {
        shown: s.bossHud.decisionsShown, tab: s.bossHud.tab,
        badge: document.querySelector('#officeView [data-role="decisions-badge"]')?.textContent.trim() || '',
        summary: document.querySelector('#officeView [data-role="decisions-summary"]')?.textContent.trim() || '',
        cards: [...document.querySelectorAll('#officeView .of-dec-card')].map((c) => ({
          id: c.dataset.decisionId, code: c.dataset.policyCode || '', hits: c.querySelector('.of-dec-hits')?.textContent.trim() || '',
          topic: c.querySelector('.of-dec-topic')?.textContent.trim() || '',
        })),
      };
    })()`);
    check('office', 'decision memory tab opens and lists every active decision the API returns, once each',
      tabClicked && memory.tab === 'decisions' && memory.shown === api.decisions.decisions.length
        && same(memory.cards.map((c) => c.id).sort(), api.decisions.decisions.map((d) => String(d.id)).sort()),
      { shown: memory.shown, cards: memory.cards.length, api: api.decisions.decisions.length, tab: memory.tab });
    check('office', 'the decision tab badge and its summary line carry the active total',
      memory.badge === String(activeDecisions) && memory.summary.includes(String(api.decisions.decisions.length)),
      { badge: memory.badge, summary: SNAPSHOT ? '' : memory.summary });
    const hitMismatch = api.decisions.decisions.filter((d) => {
      const card = memory.cards.find((c) => c.id === String(d.id));
      return !card || card.hits !== `命中 ${Number(d.hit_count) || 0}` || card.code !== (d.policy_code || '');
    });
    check('office', 'each decision card shows that decision\'s own hit count (命中 N, 0 included) and policy code',
      hitMismatch.length === 0, SNAPSHOT ? { mismatched: hitMismatch.length, cards: memory.cards.length }
        : { mismatched: hitMismatch.map((d) => d.policy_code), cards: memory.cards.map((c) => [c.code, c.hits]) });
    if (!SNAPSHOT) {
      check('office', 'seed: hit counts on the cards are D01 12 / D02 9 / D03 7 / D04 0, and the superseded D05 is not listed',
        same(Object.fromEntries(memory.cards.map((c) => [c.code, c.hits])), { D01: '命中 12', D02: '命中 9', D03: '命中 7', D04: '命中 0' }),
        memory.cards.map((c) => [c.code, c.hits]));
    }
    // Boss Command Deck: Trends Report tab mounts the same TrendsReport component inside Office
    const trendsTabClicked = await evaluate(`(() => {
      const tab = document.querySelector('#officeView [data-boss-tab="trends"]');
      if (!tab) return false;
      tab.click();
      return true;
    })()`);
    const officeTrendsReady = await waitFor("document.querySelectorAll('#officeView [data-role=\"boss-trends-wrap\"] .tr-kpi').length === 5 && !!document.querySelector('#officeView [data-role=\"boss-trends-wrap\"] .tr-svg')", 8000);
    check('office', 'Boss Command Deck trends tab mounts the shared TrendsReport KPIs and inline SVG chart',
      trendsTabClicked && officeTrendsReady);

    if (!SNAPSHOT) {
      // Global Model Settings entry inside Boss Command Deck opens cleanly and closes cleanly
      const modelBtnClicked = await evaluate(`(() => {
        const btn = document.querySelector('#officeView [data-action="open-model-settings"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      const modelDialogOpen = await waitFor("!!document.querySelector('[data-section=\"global-default\"]')", 6000);
      await evaluate("document.querySelector('[data-action=\"ms-close\"]')?.click()");
      await waitFor("!document.querySelector('[data-section=\"global-default\"]')", 4000);
      check('office', 'Boss Command Deck opens and closes the Global Model Settings dialog cleanly',
        modelBtnClicked && modelDialogOpen, { modelBtnClicked, modelDialogOpen });

      // Reversible empty-desk preference round-trip: persist hidden_empty_projects -> reload Office -> Boss Deck shows restore list -> restore clears it
      const seededHidden = await evaluate(`(async () => {
        const csrf = document.querySelector('meta[name="csrf"]')?.content || '';
        const r = await fetch('/api/office/prefs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
          body: JSON.stringify({ display: { hidden_empty_projects: ['omega'] } }),
        });
        return r.status === 200 ? (await r.json()) : null;
      })()`);
      await navigate('?view=office');
      await waitFor(`!!document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot && ${SNAP}.agents.length > 0`, 15000);
      await evaluate("document.querySelector('#officeView [data-control=\"boss-hud\"]')?.click()");
      await waitFor(`${SNAP}.bossHud.open === true`, 5000);
      await waitFor("document.querySelector('#officeView [data-role=\"deck-hidden-desks\"] [data-hidden-desk-project=\"omega\"]') != null", 6000);
      const deckHiddenVisible = await evaluate("document.querySelector('#officeView [data-role=\"deck-hidden-desks\"]')?.textContent.includes('已隱藏空桌 (1)')");
      await evaluate("document.querySelector('#officeView [data-role=\"deck-hidden-desks\"] [data-action=\"restore-hidden-desk\"]')?.click()");
      const restoredClean = await waitFor("document.querySelector('#officeView [data-role=\"deck-hidden-desks\"]') == null", 6000);
      const prefsPersistedClear = await waitFor(`(async () => {
        const p = await fetch('/api/office/prefs', { cache: 'no-store' }).then((r) => r.json());
        return Array.isArray(p?.display?.hidden_empty_projects) && p.display.hidden_empty_projects.length === 0;
      })()`, 6000);
      check('office', 'empty-desk hide/restore preference persists across reload, shows in Boss Deck, and restores cleanly',
        Boolean(seededHidden?.ok) && Boolean(deckHiddenVisible) && restoredClean && prefsPersistedClear,
        { seeded: seededHidden?.display?.hidden_empty_projects, deckHiddenVisible, restoredClean, prefsPersistedClear });
    }

    await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', bubbles: true }))");
    await waitFor(`${SNAP}.bossHud.open === false`, 4000);

    // Avatar picker: 18 cards, every portrait loaded
    await evaluate("document.querySelector('#officeView [data-control=\"scene\"]').click()");
    await waitFor("document.querySelector('#officeView [data-panel=\"scene-pop\"]')?.hidden === false", 4000);
    await evaluate("document.querySelector('#officeView [data-control=\"avatar\"]').click()");
    const pickerOpen = await waitFor("document.querySelector('#officeView [data-panel=\"avatar-pop\"]')?.hidden === false", 5000);
    await waitFor("[...document.querySelectorAll('#officeView [data-panel=\"avatar-pop\"] .of-char-grid [data-boss-char-card] img')].every((img) => img.complete && img.naturalWidth > 0)", 10000);
    const picker = await evaluate(`(() => {
      const pop = document.querySelector('#officeView [data-panel="avatar-pop"]');
      const box = pop.getBoundingClientRect();
      const cards = [...pop.querySelectorAll('.of-char-grid [data-boss-char-card]')].map((card) => {
        const img = card.querySelector('img');
        const r = card.getBoundingClientRect();
        return {
          id: card.dataset.bossCharCard, src: img ? new URL(img.src).pathname : '', loaded: !img || (img.complete && img.naturalWidth > 0),
          w: Math.round(r.width), h: Math.round(r.height), inside: r.left >= box.left - 1 && r.right <= box.right + 1 && r.top >= box.top - 1 && r.bottom <= box.bottom + 1,
        };
      });
      return { cards, scrolls: pop.scrollHeight > pop.clientHeight + 1 };
    })()`);
    check('office', `avatar picker shows ${EXPECT.avatarCards} cards, every portrait loaded (0 broken sprite URLs)`,
      pickerOpen && picker.cards.length === EXPECT.avatarCards && picker.cards.every((c) => c.loaded),
      { cards: picker.cards.length, broken: picker.cards.filter((c) => !c.loaded).map((c) => c.id) });
    check('office', 'avatar picker holds the nine Hunter x Hunter / Attack on Titan / Jujutsu Kaisen characters',
      EXPECT.castIds.every((id) => picker.cards.some((c) => c.id === id && c.src.endsWith(`/sprites/special/${id}_down_idle.png`))),
      picker.cards.map((c) => c.id));
    check('office', 'avatar picker layout: equal cards, all inside the popover, no scrolling',
      picker.cards.every((c) => c.inside && c.w === picker.cards[0].w && c.h === picker.cards[0].h) && !picker.scrolls,
      { sizes: [...new Set(picker.cards.map((c) => `${c.w}x${c.h}`))], scrolls: picker.scrolls, outside: picker.cards.filter((c) => !c.inside).map((c) => c.id) });
    await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }))");

    // Every sprite sheet of every special character is served (13 standing / walking + 11 chair actions each)
    const spriteDir = join(REPO, 'src', 'tt', 'ui', 'static', 'assets', 'office', 'sprites');
    const sheets = [
      ...readdirSync(join(spriteDir, 'special')).filter((f) => f.endsWith('.png')).map((f) => `/assets/office/sprites/special/${f}`),
      ...readdirSync(join(spriteDir, 'chair_actions')).filter((f) => f.endsWith('.png')).map((f) => `/assets/office/sprites/chair_actions/${f}`),
    ];
    const castSheets = sheets.filter((p) => EXPECT.castIds.some((id) => p.split('/').pop().startsWith(`${id}_`)));
    const sheetResults = await evaluate(`(async () => {
      const paths = ${JSON.stringify(sheets)};
      const bad = [];
      for (let i = 0; i < paths.length; i += 12) {
        await Promise.all(paths.slice(i, i + 12).map(async (p) => {
          const r = await fetch(p, { cache: 'no-store' });
          const type = r.headers.get('content-type') || '';
          const size = (await r.arrayBuffer()).byteLength;
          if (r.status !== 200 || !type.startsWith('image/png') || size < 100) bad.push([p, r.status, type, size]);
        }));
      }
      return bad;
    })()`);
    check('office', `all ${sheets.length} special / chair-action sprite sheets are served as PNG (${castSheets.length} for the nine new characters, 24 each)`,
      sheetResults.length === 0 && castSheets.length === EXPECT.castIds.length * 24, { bad: sheetResults.slice(0, 5), cast: castSheets.length });

    // -----------------------------------------------------------------------------------------------------------
    // 5. 魔導公會 (RPG guild)
    // -----------------------------------------------------------------------------------------------------------
    begin('rpg', '?view=rpg');
    await navigate('?view=rpg');
    const rpgUp = await waitFor("!!document.querySelector('#rpgView .rpg-root')?.getRpgViewSnapshot && document.querySelector('#rpgView .rpg-root').getRpgViewSnapshot().mounted === true", 20000);
    check('rpg', 'guild mounts', rpgUp);
    await waitFor("document.querySelector('#rpgView .rpg-root')._rpgDebug.sim.getSnapshot().lod.realTasks > 0 || true", 1000);
    await sleep(5000);
    api = await fetchApi();
    const rpg = await evaluate(`(() => {
      const root = document.querySelector('#rpgView .rpg-root');
      const dbg = root.getRpgViewSnapshot();
      const snap = root._rpgDebug.sim.getSnapshot();
      const field = snap.monsters.filter((m) => m.taskId).map((m) => ({ id: String(m.taskId), tier: m.tier, stage: m.stage, project: m.projectId, alive: m.alive, x: m.x, y: m.y }));
      const banner = snap.banners.flatMap((b) => b.tasks.map((t) => ({ id: String(t.taskId), tier: t.tier, stage: t.stage, project: b.projectId })));
      return {
        field, banner, heroes: snap.heroes.map((h) => ({ id: h.id, project: h.projectId, isPlayer: Boolean(h.isPlayer), x: h.x, y: h.y })),
        lod: dbg.lod, world: dbg.worldSize, assets: dbg.assets, monstersCount: dbg.monstersCount, bannersCount: dbg.bannersCount,
        player: dbg.player, frame: dbg.frame, drawer: dbg.activeDrawer,
      };
    })()`);
    const serverMonsters = new Map((api.rpg.world_summary.active_monsters || []).map((m) => [String(m.task_id ?? m.taskId ?? m.id), m]));
    const shownIds = [...rpg.field, ...rpg.banner].map((m) => m.id);
    check('rpg', 'every monster the server lists is on the field or on a project banner, once (no ghost, none missing)',
      same([...shownIds].sort(), [...serverMonsters.keys()].sort()), { shown: shownIds.length, server: serverMonsters.size, dup: shownIds.length - new Set(shownIds).size });
    const tierMismatch = [...rpg.field, ...rpg.banner].filter((m) => {
      const s = serverMonsters.get(m.id);
      return !s || String(s.tier ?? '') !== String(m.tier ?? '');
    });
    check('rpg', 'each monster wears the tier the server classified (from the task\'s C0-C3 complexity)', tierMismatch.length === 0,
      SNAPSHOT ? tierMismatch.length : tierMismatch.map((m) => [m.id, m.tier, serverMonsters.get(m.id)?.tier]));
    check('rpg', 'the guild counts the same real tasks as the server', rpg.lod.realTasks === serverMonsters.size, { lod: rpg.lod.realTasks, server: serverMonsters.size });
    const offWorld = [...rpg.field, ...rpg.heroes].filter((e) => !(e.x >= 0 && e.x <= rpg.world.width && e.y >= 0 && e.y <= rpg.world.height));
    check('rpg', 'every hero and monster stands inside the world', offWorld.length === 0, offWorld.length);
    const art = rpg.assets || {};
    check('rpg', 'world art loaded: the manifest and every asset it lists (no failed asset)',
      art.manifestLoaded === true && art.ready === true && art.totalCount > 0 && art.loadedCount === art.totalCount,
      { manifestLoaded: art.manifestLoaded, ready: art.ready, loaded: art.loadedCount, total: art.totalCount });
    if (!SNAPSHOT) {
      check('rpg', 'seed: fourteen task monsters, exactly the fourteen open tasks, each shown once',
        same([...shownIds].sort(), Object.keys(EXPECT.complexity).sort()) && serverMonsters.size === EXPECT.open, { shown: shownIds.length });
    }
    // Leaderboard / skill book / bestiary drawers open without an error
    for (const key of ['l', 'k', 'Escape']) {
      await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: '${key}', code: '${key === 'Escape' ? 'Escape' : 'Key' + key.toUpperCase()}', bubbles: true }))`);
      await sleep(700);
    }

    // -----------------------------------------------------------------------------------------------------------
    // 5b. 趨勢報表 (?view=trends): KPI cards, SVG stacked chart, project expand, window switching
    // -----------------------------------------------------------------------------------------------------------
    begin('trends', '?view=trends');
    await navigate('?view=trends');
    const trendsReady = await waitFor("document.querySelectorAll('#trendsView .tr-kpi').length === 5 && !!document.querySelector('#trendsView .tr-svg')", 10000);
    check('trends', 'standalone trends view renders 5 KPI cards and inline SVG chart', trendsReady);
    const trendsDom = await evaluate(`(() => {
      const firstProj = document.querySelector('#trendsView .tr-proj-card .tr-proj-row');
      if (firstProj) firstProj.click();
      return {
        kpis: document.querySelectorAll('#trendsView .tr-kpi').length,
        bars: document.querySelectorAll('#trendsView .tr-bar-col').length,
        projects: document.querySelectorAll('#trendsView .tr-proj-card').length,
        detailOpen: !!document.querySelector('#trendsView .tr-proj-detail'),
        noOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
      };
    })()`);
    check('trends', 'trends view expands project details cleanly with zero horizontal overflow',
      trendsDom.kpis === 5 && trendsDom.bars === 14 && (trendsDom.projects === 0 || trendsDom.detailOpen) && trendsDom.noOverflow,
      trendsDom);

    // -----------------------------------------------------------------------------------------------------------
    // 6. Live refresh: a change made outside the page reaches every view (SSE / polling), nothing stays stale
    // -----------------------------------------------------------------------------------------------------------
    if (!SNAPSHOT) {
      srv.touchHub();
      begin('refresh', 'live update across views');
      await navigate('?view=studio');
      await waitFor("document.querySelectorAll('[data-bay-key]').length >= 7", 12000);
      await waitFor(`(${STUDIO_DOM}).bays.find((b) => b.key === 'done').count === ${EXPECT.done}`, 8000);
      // beta-dev moves on to the test station; delta-deploy ships and its worker leaves the sensor's list
      srv.mutate('stage', 'beta-dev', 'complexity=C1|stage=test|live_state=idle|live_worker=dev-1');
      srv.mutate('close', 'delta-deploy');
      srv.dropWorker('delta-ship');
      const studioFollowed = await waitFor(`(() => { const s = ${STUDIO_DOM}; const n = s.stageFilter;
        return s.bays.find((b) => b.key === 'done').count === ${EXPECT.done + 1} && n.deploy === 0 && n.test === 2 && n.dev === 2
          && !s.cards.some((c) => c.id === 'delta-deploy'); })()`, 15000);
      studio = await evaluate(STUDIO_DOM);
      check('refresh', 'factory line follows without a reload: deploy 1 -> 0, done 6 -> 7, dev 3 -> 2, test 1 -> 2, and the shipped card is gone',
        studioFollowed, { chips: studio.stageFilter, bays: studio.bays.map((b) => [b.key, b.count]) });
      check('refresh', 'factory line: the moved task wears its new stage and the station heads moved with it (test 2, deploy keeps the blocked one)',
        studio.cards.find((c) => c.id === 'beta-dev')?.stage === 'test'
          && same(Object.fromEntries(studio.bays.filter((b) => b.key !== 'done').map((b) => [b.key, b.count])), { ...EXPECT.bay, dev: 2, test: 2, deploy: 1 }),
        studio.bays.map((b) => [b.key, b.count]));
      check('refresh', 'factory line: the delivered pill moved with the done station',
        (studio.pills.find((t) => t.startsWith('累計交付')) || '') === `累計交付 ${EXPECT.done + 1}`, studio.pills);

      await evaluate("document.getElementById('list').click()");
      await waitFor("location.search.includes('view=list')", 4000);
      await evaluate("document.getElementById('layoutFlat')?.click()");
      const listFollowed = await waitFor(`document.getElementById('count')?.textContent.trim() === '${EXPECT.open - 1} / ${EXPECT.total} 筆'
        && !document.querySelector('#work .task[data-id="delta-deploy"]')`, 10000);
      check('refresh', 'list shows the shipped task gone and the counter at 13 / 20 (no stale row)', listFollowed,
        await evaluate("document.getElementById('count')?.textContent.trim()"));
      const betaRow = await evaluate(`(${LIST_DOM}).rows.find((r) => r.id === 'beta-dev')`);
      check('refresh', 'list: the moved task wears its new stage badge (test)', betaRow && betaRow.stage === 'test', betaRow);

      await evaluate("document.getElementById('navDashboard').click()");
      const dashFollowed = await waitFor(`Number(document.querySelector('.tt-kpi[data-kind="open_tasks"] .tt-kpi-value')?.textContent) === ${EXPECT.open - 1}
        && Number(document.querySelector('.tt-kpi[data-kind="closed_window"] .tt-kpi-value')?.textContent) === ${EXPECT.closedInWindow + 1}`, 10000);
      check('refresh', 'overview follows: 未結 14 -> 13 and 近 7 天完成 4 -> 5', dashFollowed,
        await evaluate("[...document.querySelectorAll('.tt-kpi')].map((b) => b.dataset.kind + '=' + b.querySelector('.tt-kpi-value').textContent)"));

      srv.touchHub();
      await evaluate("document.getElementById('navOffice').click()");
      await waitFor(`!!document.querySelector('#officeView .of-root')?.getOfficeViewSnapshot && ${SNAP}.agents.length > 0`, 20000);
      const officeFollowed = await waitFor(`(() => { const s = ${SNAP};
        return !s.agents.some((a) => a.taskId === 'delta-deploy') && !s.couriers.some((c) => c.phase === 'idle' && c.taskId); })()`, 15000);
      check('refresh', 'office: nobody is left on the shipped task (no ghost at the SRE console)', officeFollowed,
        await evaluate(`${SNAP}.agents.filter((a) => a.taskId).map((a) => [a.id, a.taskId])`));

      // The sensor goes quiet: the factory line and the office both drop its worker list
      srv.touchHub(900);
      await evaluate("document.getElementById('navStudio').click()");
      await waitFor("document.querySelectorAll('[data-bay-key]').length >= 7", 12000);
      const staleFollowed = await waitFor(`(() => { const s = ${STUDIO_DOM};
        return s.untracked.length === 0 && s.senseBar.includes('即時感知 · 0 活躍'); })()`, 20000);
      studio = await evaluate(STUDIO_DOM);
      check('refresh', 'stale sensor: the factory line shows no untracked live worker and the sense bar reads 0 活躍',
        staleFollowed, { untracked: studio.untracked, senseBar: studio.senseBar });
      check('refresh', 'stale sensor: the review stage no longer counts the worker nobody can vouch for (chip 2 -> 1, head 4 -> 3)',
        studio.stageFilter.review === 1 && studio.bays.find((b) => b.key === 'review').count === 3,
        { chips: studio.stageFilter, bays: studio.bays.map((b) => [b.key, b.count]) });
      srv.touchHub();
    }

    // -----------------------------------------------------------------------------------------------------------
    // 7. One page, every tab, twice: mount / unmount / remount leaves no error behind
    // -----------------------------------------------------------------------------------------------------------
    srv.touchHub();
    begin('spa', 'tab switching');
    await navigate('');
    await waitFor("!!document.querySelector('.tt-kpis .tt-kpi-value')");
    const tabs = [['navTrends', 'trends', '#trendsView .tr-kpis'], ['navStudio', 'studio', '[data-bay-key]'], ['navOffice', 'office', '#officeView .of-root'], ['navRpg', 'rpg', '#rpgView .rpg-root'],
      ['list', 'list', '#work'], ['board', 'board', '#work.board'], ['navDashboard', null, '.tt-kpis']];
    let spaOk = true;
    for (let round = 0; round < 2; round += 1) {
      for (const [btn, view, sel] of tabs) {
        await evaluate(`document.getElementById('${btn}').click()`);
        const ok = await waitFor(`new URLSearchParams(location.search).get('view') === ${JSON.stringify(view)} && !!document.querySelector(${JSON.stringify(sel)})`, 20000);
        if (!ok) spaOk = false;
        await sleep(view === 'office' || view === 'rpg' ? 2500 : 900);
      }
    }
    check('spa', 'all seven tabs mount twice in one page session', spaOk);
    await evaluate("history.back()");
    await sleep(800);
    await evaluate("history.forward()");
    await sleep(800);
    check('spa', 'browser back / forward keeps the page alive', await evaluate("!!document.querySelector('header nav')"));
    if (!SNAPSHOT) {
      begin('approvals', 'owner waits on a single page');
      const shot = async name => {
        if (!process.env.TT_APPROVAL_SHOTS) return;
        const dir = process.env.TT_APPROVAL_SHOTS;
        mkdirSync(dir, { recursive: true });
        const img = await send('Page.captureScreenshot', { format: 'png' });
        writeFileSync(join(dir, 'approval-' + name + '.png'), Buffer.from(img.result.data, 'base64'));
      };
      const click = sel => evaluate(`document.querySelector(${JSON.stringify(sel)})?.click()`);
      const match = (sel, count) => `document.querySelectorAll(${JSON.stringify(sel)}).length === ${count}`;
      const list = '#approvalItems [data-approval-id]';
      const center = '[data-role="approval-list"]';
      const worktree = join(sandbox, 'workspaces', 'alpha', 'alpha-dev-8');
      mkdirSync(worktree, { recursive: true });
      function ping(event) {
        const hook = spawnSync(join(REPO, 'hooks', 'tt-hook-ping.sh'), ['--runtime', 'claude', '--event', event],
          { cwd: worktree, env: { ...srv.env, TT_AGENT_PID: String(process.pid), TT_DB_PATH: srv.dbPath },
            input: JSON.stringify({ session_id: 'approval-test', cwd: worktree, tool_name: 'Bash' }) });
        if (hook.status !== 0 || hook.stdout.length) throw new Error('hook failed or printed a decision');
      }
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      const stamp = Date.now() - 182000;
      const runnerFile = join(sandbox, 'runner', 'inbox.json');
      const runner = {
        items: [{ number: 81, title: '確認新版上線時間', question: { text: '選擇發佈時段', eventId: 'e81',
          decisions: [{ replies: [{ label: '週一上午', recommended: true }] }] }, updatedAt: stamp }],
        gates: [{ id: 'example_gate', owner: 'alpha-helper', prompt: '接受規格？', createdAt: stamp }],
        worktrees: [{ repo: 'alpha', displayName: 'alpha-dev-1', agents: [{ paneKey: 'demo', address: 'term_demo',
          agentType: 'codex', hasLivePty: true, state: 'blocked', toolName: 'Shell',
          agentWait: { source: 'hook', reason: 'agent-approval-prompt', since: stamp } }] }],
      };
      writeFileSync(runnerFile, JSON.stringify(runner));
      runPython(`import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("UPDATE task SET wait_for='owner',next_action='請核准合併',rev=rev+1 WHERE id='gamma-review'")
    db.execute("UPDATE task SET handoff_ref=handoff_ref||'|item=81',rev=rev+1 WHERE id='beta-blocked'")`, [srv.dbPath], srv.env);
      ping('permission_request');
      const visible = await waitFor(`${match(list, 6)} && document.querySelector('[data-approval-id="runner_item:81"]')`, 24000);
      const verify = `(() => {
        const buttons = [...document.querySelectorAll('${list}')];
        return buttons.length === 6 && new Set(buttons.map(b => b.dataset.approvalId)).size === 6 &&
          buttons.every(b => b.getBoundingClientRect().height > 0 && b.querySelector('[data-approval-since]').textContent.includes('已等')) &&
          ['Orca Needs you','Orca 決策關卡','Orca Worker','CLI Session','tt 決策','tt 審核','beta-helper','alpha-dev-1',
           'alpha-dev-8','請核准合併','排行榜','Bash'].every(t => document.getElementById('approvalItems').textContent.includes(t));
      })()`;
      check('approvals', 'SSE + runner poll show six waits once, including a linked task, without a reload', visible && await evaluate(verify),
        await evaluate("document.getElementById('approvalItems').textContent"));
      const switchTab = async ([btn, view, sel]) => {
        await click('#' + btn);
        return waitFor(`new URLSearchParams(location.search).get('view') === ${JSON.stringify(view)} &&
          !!document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect().height`, 12000);
      };
      const screens = tabs.filter(t => t[1] !== 'rpg');
      for (const tab of screens) {
        const name = tab[1] || 'dashboard';
        check('approvals', name + ' displays source, target, reason and elapsed wait', await switchTab(tab) && await evaluate(verify));
        await sleep(450);
        await shot(name);
      }
      await click('#approvalOpen');
      const ready = await waitFor(`${match(center + ' article', 6)} && document.querySelector('[data-role="approval-count"]')?.textContent === '6'`);
      check('approvals', 'Boss center opens from dashboard with six cards and no terminal answer form', ready &&
        await evaluate(`${match(center + ' textarea', 4)} && ${match(center + ' [data-action="locate"]', 1)} &&
          ${match(center + ' [data-action="dismiss"]', 1)} && document.querySelector('${center}').textContent.includes('不會送出批准')`));
      const firstAge = await evaluate("document.querySelector('#approvalItems [data-approval-since]').textContent");
      await sleep(1250);
      check('approvals', 'duration ticks and toolbar count matches the six actual approvals',
        await evaluate(`document.querySelector('#approvalItems [data-approval-since]').textContent !== ${JSON.stringify(firstAge)} &&
          document.querySelector('.of-hud-badge')?.textContent === '6'`));
      await shot('center');
      await click(center + ' [data-action="locate"]');
      check('approvals', 'locate shows the named terminal without resolving it',
        await waitFor(`document.body.textContent.includes('已請 Orca') && ${match(list, 6)}`));
      const cli = center + ' [data-ask-kind="cli_session"]';
      for (const end of ['tool_use', 'stop', 'dismiss']) {
        await waitFor(match(cli, 1));
        if (end === 'dismiss') await click(cli + ' button');
        else ping(end);
        check('approvals', end + ' removes the CLI prompt from both surfaces', await waitFor(`${match(cli, 0)} && ${match(list, 5)}`));
        if (end !== 'dismiss') ping('permission_request');
      }
      runner.worktrees = [];
      writeFileSync(runnerFile, JSON.stringify(runner));
      check('approvals', 'worker resumes, terminal prompt vanishes on its own', await waitFor(match(list, 4), 24000));
      for (const id of ['runner_item:81', 'runner_gate:example_gate', 'tt_task:alpha-decision', 'tt_task:gamma-review']) {
        const card = center + ' [data-ask-id="' + id + '"]';
        await evaluate(`(() => {
          const c = document.querySelector('${card}');
          if (!c) return;
          if (c.querySelector('[data-ask-option]')) c.querySelector('[data-ask-option]').click();
          else {
            const input = c.querySelector('textarea');
            input.value = '核准';
            input.dispatchEvent(new Event('input', { bubbles: true }));
          }
          c.querySelector('[data-action="ask-send"]').click();
        })()`);
        check('approvals', id + ' answer clears shell and center', await waitFor(`${match(card, 0)} && ${match('[data-approval-id="' + id + '"]', 0)}`));
      }
      await sleep(800);
      check('approvals', 'no residual rows or count after re-fetch', await evaluate(`${match(center + ' article', 0)} &&
        document.querySelector('[data-role="approval-count"]')?.hidden && !document.querySelector('.of-hud-badge') &&
        document.getElementById('approvalBar').hidden`));
      await shot('empty');
      for (const tab of screens) {
        check('approvals', (tab[1] || 'dashboard') + ' releases the strip completely', await switchTab(tab) &&
          await evaluate("document.getElementById('approvalBar').getBoundingClientRect().height === 0"));
      }
    }
    bucket = null;

    // -----------------------------------------------------------------------------------------------------------
    // Error budget, per view
    // -----------------------------------------------------------------------------------------------------------
    const views = [...new Set(buckets.map((b) => b.view))];
    const perView = views.map((view) => {
      const mine = buckets.filter((b) => b.view === view);
      const sum = (key) => mine.flatMap((b) => b[key]);
      const statuses = {};
      for (const b of mine) for (const [code, n] of Object.entries(b.statuses)) statuses[code] = (statuses[code] || 0) + n;
      return {
        view,
        requests: mine.reduce((s, b) => s + b.requests, 0),
        statuses,
        consoleErrors: sum('consoleErrors'),
        pageErrors: sum('pageErrors'),
        httpErrors: sum('httpErrors'),
        failedRequests: sum('failedRequests'),
        abortedByNavigation: sum('aborted').length,
      };
    });
    for (const v of perView) {
      check(v.view, `0 console errors (${v.requests} requests on this view)`, v.consoleErrors.length === 0, v.consoleErrors.slice(0, 5));
      check(v.view, '0 uncaught page errors', v.pageErrors.length === 0, v.pageErrors.slice(0, 5));
      check(v.view, '0 HTTP responses >= 400', v.httpErrors.length === 0, v.httpErrors.slice(0, 8));
      check(v.view, '0 failed network requests', v.failedRequests.length === 0, v.failedRequests.slice(0, 8));
      const okOnly = Object.keys(v.statuses).every((code) => ['200', '201', '204', '304'].includes(code));
      check(v.view, 'every response is 200 / 201 / 204 / 304', okOnly, v.statuses);
    }
    check('server', 'the server wrote nothing to stderr', srv.stderr().trim() === '', srv.stderr().slice(0, 400));

    // -----------------------------------------------------------------------------------------------------------
    // Report
    // -----------------------------------------------------------------------------------------------------------
    const failed = results.filter((r) => !r.ok);
    const pad = (s, n) => String(s).padEnd(n);
    console.log(`\nall_views_e2e (${SNAPSHOT ? 'snapshot of a real ledger' : 'synthetic seed'}) against ${SNAPSHOT ? 'a sandbox server' : srv.url}`);
    console.log(`${pad('view', 11)}${pad('requests', 10)}${pad('console', 9)}${pad('page', 6)}${pad('http>=400', 11)}${pad('failed', 8)}${pad('aborted-by-nav', 16)}statuses`);
    for (const v of perView) {
      console.log(`${pad(v.view, 11)}${pad(v.requests, 10)}${pad(v.consoleErrors.length, 9)}${pad(v.pageErrors.length, 6)}${pad(v.httpErrors.length, 11)}${pad(v.failedRequests.length, 8)}${pad(v.abortedByNavigation, 16)}${JSON.stringify(v.statuses)}`);
    }
    console.log('');
    for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} [${r.view}] ${r.name}${r.ok || !r.detail ? '' : ` :: ${r.detail}`}`);
    console.log(`\n${results.length - failed.length} / ${results.length} checks passed`);
    if (REPORT_PATH) {
      writeFileSync(REPORT_PATH, JSON.stringify({
        mode: SNAPSHOT ? 'snapshot' : 'synthetic', perView, checks: results, passed: results.length - failed.length, total: results.length,
      }, null, 2));
    }
    process.exitCode = failed.length === 0 ? 0 : 1;
  } finally {
    browser.chrome.kill('SIGKILL');
    srv.proc.kill('SIGTERM');
    await sleep(600);
    rmSync(sandbox, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
