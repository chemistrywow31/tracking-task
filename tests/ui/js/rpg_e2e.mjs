// Real Headless Chromium E2E Verification for tt Style C Modern Urban Magitech RPG (?view=rpg).
// Spins up an isolated ephemeral `bin/serve --state-root <mktemp> --port 0` with seeded multi-project
// SQLite tasks (C0/C1/C2/C3, blocked --after dep, failed test task, active workers, shipped historical
// tasks) and isolated TT_RPG_SKILLS_PATH (never touches port 8764, live DB, or ~/.config/tt).
// Captures 6 crisp 1440x900 visual proof screenshots into ~/.cache/claude-tmp/rpg-world-v1/shots/
// (or TT_RPG_E2E_SHOTS_DIR / process.argv[2]), plus the four PR-R3 ones (Emergency Bounty Beacon on alert, the
// answer drawer, the seal stamp, the guild's palette verbs). PR-R3 answers one ask for real: the relay is set to
// "none" and no runner CLI is given, so the answer is recorded in the sandbox task store and nothing is sent out.
// PR-R4 adds the readability checks (project banners, six-segment stage bar, shield-break assist, the layout
// beside an open drawer at 1440x900 and 1280x800, the compact skill book and dressing room, the idle frame rate)
// and a second sandbox server seeded with 68 open tasks in 14 projects, plus five more screenshots.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOTS_DIR = process.argv[2]
  || process.env.TT_RPG_E2E_SHOTS_DIR
  || join(homedir(), '.cache', 'claude-tmp', 'rpg-world-v1', 'shots');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
};

function seedRpgDatabase(stateRoot, userHome, dense = false) {
  const dbPath = join(stateRoot, 'tasks.sqlite3');
  const script = `
import sqlite3, sys, time
from pathlib import Path
sys.path.insert(0, str(Path(sys.argv[1]) / 'src'))
from tt import migrate
from tt.ui import projects
db_path = Path(sys.argv[2])
dense = len(sys.argv) > 3 and sys.argv[3] == '1'
schema_sql = (Path(sys.argv[1]) / 'src' / 'tt' / 'schema.sql').read_text(encoding='utf-8')
c0 = sqlite3.connect(str(db_path))
c0.executescript(schema_sql)
c0.commit()
c0.close()
migrate.ensure_migrated(db_path)
projects.apply_004(db_path)
migrate.ensure_req_groups(db_path)
conn = sqlite3.connect(str(db_path))
now = int(time.time())
def add(tid, proj, title, state, prio, seg, last_at, **extra):
    row = {
        'id': tid, 'project': proj, 'title': title, 'state': state,
        'driver': 'dispatcher', 'next_action': 'continue', 'last_action': 'updated',
        'last_at': last_at, 'check_at': last_at + 86400, 'priority': prio,
        'segment': seg, 'runner': 'unknown', 'handoff_ref': '', 'wait_for': '',
    }
    row.update(extra)
    cols = ','.join(row)
    ph = ','.join('?' * len(row))
    conn.execute(f'INSERT INTO task({cols}) VALUES ({ph})', tuple(row.values()))

# Active multi-project tasks (C0 / C1 / C2 blocked / C2 CI fail / C3 Boss with active workers)
add('alpha-c0-copy', 'alpha', '[C0] 微調魔導介面文案與字距', 'running', 3, 'dev', now - 90,
    runner='active', term='term-alpha-1', handoff_ref='complexity=C0|stage=dev')
add('beta-c1-api', 'beta', '[C1] 補齊公會查詢快取端點', 'ready', 2, 'dev', now - 180,
    handoff_ref='complexity=C1|stage=dev')
add('beta-c2-blocked', 'beta', '[C2] 整合跨區符文路由鎖定', 'waiting', 1, 'dev', now - 240,
    wait_for='beta-c1-api', handoff_ref='complexity=C2|stage=dev|after=beta-c1-api')
conn.execute(
    "INSERT INTO dep(child, parent, needs, scope) VALUES ('beta-c2-blocked', 'beta-c1-api', 'merged', 'beta')"
)
add('delta-c2-fail', 'delta', '[C2] 修正回歸測試失敗案例', 'running', 1, 'dev', now - 300,
    runner='active', term='term-delta-1', last_action='pytest_failed',
    handoff_ref='complexity=C2|stage=test|pr_ci=fail')
add('gamma-c3-boss', 'gamma', '[C3] 魔導核心架構重構與終審', 'running', 0, 'ship', now - 60,
    runner='active', term='term-gamma-1', handoff_ref='complexity=C3|stage=review')

if not dense:
    # PR-R3: two tasks that wait on the owner, each under a project of its own (so the checks above keep their counts)
    add('omega-c2-decide', 'omega', '[C2] 金庫預算上限需要拍板', 'decision', 1, 'dev', now - 120,
        next_action='預算上限採保守方案還是擴張方案？', last_action='兩案試算完成',
        handoff_ref='complexity=C2|stage=review')
    add('sigma-c1-owner', 'sigma', '[C1] 新手任務文案上線前確認', 'waiting', 2, 'dev', now - 150,
        wait_for='owner', next_action='是否同意先上線再補說明文件？', last_action='文案初稿完成',
        handoff_ref='complexity=C1|stage=plan')
else:
    # PR-R4: the dense review seed, 68 open tasks in 14 projects (the five above, three more, ten projects of six)
    add('alpha-decision', 'alpha', '[C2] 要不要把公會榜改成週榜？', 'decision', 1, 'dev', now - 400,
        next_action='請選：週榜 / 月榜 / 維持', wait_for='owner', handoff_ref='complexity=C2|stage=dev')
    add('delta-blocked', 'delta', '[C1] 部署金鑰過期卡住', 'blocked', 1, 'ship', now - 3600 * 30,
        next_action='等 owner 更新金鑰', wait_for='owner', handoff_ref='complexity=C1|stage=ship')
    add('gamma-review', 'gamma', '[C2] 審查佇列：權限矩陣重寫', 'review', 1, 'dev', now - 500,
        handoff_ref='complexity=C2|stage=review')
    states = ['running', 'ready', 'review', 'waiting', 'running', 'saved', 'decision', 'blocked']
    cx = ['C0', 'C1', 'C2', 'C3']
    for p in range(10):
        proj = 'proj%02d' % p
        for i in range(6):
            st = states[(p + i) % len(states)]
            c = cx[(p + i) % 4]
            add('%s-t%d' % (proj, i), proj, '[%s] 密集任務 %d-%d 長標題測試用長標題測試用長標題' % (c, p, i), st, i % 4, 'dev',
                now - 60 * (p * 7 + i), runner='active' if st == 'running' else 'unknown',
                handoff_ref='complexity=%s|stage=dev' % c)

# Historical shipped tasks (2..5 days ago) for retroactive sync-history test
add('alpha-hist-1', 'alpha', '[C1] 歷史已上線：基礎看板重構', 'closed', 1, 'ship', now - 86400 * 5,
    handoff_ref='complexity=C1|stage=ship')
add('beta-hist-1', 'beta', '[C2] 歷史已上線：事件串流引擎', 'closed', 1, 'ship', now - 86400 * 4,
    handoff_ref='complexity=C2|stage=ship')
add('gamma-hist-1', 'gamma', '[C3] 歷史已上線：跨專案編排總線', 'closed', 0, 'ship', now - 86400 * 3,
    handoff_ref='complexity=C3|stage=ship')
add('gamma-hist-2', 'gamma', '[C2] 歷史已上線：高併發資料庫連線池', 'closed', 1, 'ship', now - 86400 * 2,
    handoff_ref='complexity=C2|stage=ship')
add('delta-hist-1', 'delta', '[C1] 歷史已上線：即時感測指標面板', 'closed', 2, 'ship', now - 86400 * 2,
    handoff_ref='complexity=C1|stage=ship')

conn.commit()
conn.close()
`;
  const res = spawnSync('python3', ['-IB', '-c', script, REPO, dbPath, dense ? '1' : '0'], {
    cwd: REPO,
    env: {
      HOME: userHome,
      PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
      LANG: 'en_US.UTF-8',
      TT_TEST_SANDBOX: '1',
    },
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(`seedRpgDatabase failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return dbPath;
}

async function startSeededServer(sandbox, { dense = false } = {}) {
  const stateRoot = join(sandbox, 'state');
  const userHome = join(sandbox, 'userhome');
  const cfgDir = join(userHome, '.config', 'tt');
  const skillsPath = join(sandbox, 'rpg-skills.json');
  const officePrefsPath = join(sandbox, 'office.json');
  const pipePath = join(sandbox, 'pipelines.json');
  const relayPath = join(sandbox, 'relay.json');
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  mkdirSync(userHome, { recursive: true, mode: 0o700 });
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(cfgDir, 'local.json'), '{"pause_project":"review_gate"}\n', { mode: 0o600 });

  // An answered ask is only recorded: no relay, and (TT_RUNNER_CLI unset in the sandbox) no runner to wake
  writeFileSync(relayPath, JSON.stringify({ default: { mode: 'none' } }), { mode: 0o600 });

  const dbPath = seedRpgDatabase(stateRoot, userHome, dense);

  const proc = spawn(
    join(REPO, 'bin', 'serve'),
    [
      '--state-root', stateRoot,
      '--port', '0',
      '--catalog', join(REPO, 'fixtures', 'catalog.sample.json'),
    ],
    {
      cwd: REPO,
      env: {
        HOME: userHome,
        PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
        LANG: 'en_US.UTF-8',
        TMPDIR: sandbox,
        TT_TEST_SANDBOX: '1',
        TT_RPG_SKILLS_PATH: skillsPath,
        TT_OFFICE_PREFS_PATH: officePrefsPath,
        TT_PIPELINES_PATH: pipePath,
        TT_OFFICE_RELAY_PATH: relayPath,
        GG_TRACKING_QUOTA_SEARCH_DIRS: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stdoutBuf = '';
  let stderrBuf = '';
  proc.stderr.on('data', (d) => { stderrBuf += d.toString(); });

  const url = await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      rejectReady(new Error(`seeded server timeout: ${stderrBuf}`));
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
      rejectReady(new Error(`seeded server exited (${code}): ${stderrBuf}`));
    });
  });

  return { proc, url, skillsPath, dbPath, userHome };
}

// How many owner answers the sandbox task store holds for one task (read-only look at the sandbox DB)
function countOwnerAnswers(dbPath, userHome, taskId) {
  const script = `
import sqlite3, sys
conn = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro', uri=True)
print(conn.execute("SELECT count(*) FROM event WHERE task_id=? AND source='ui' AND kind='owner_answer'", (sys.argv[2],)).fetchone()[0])
conn.close()
`;
  const res = spawnSync('python3', ['-IB', '-c', script, dbPath, taskId], {
    env: { HOME: userHome, PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', TT_TEST_SANDBOX: '1' },
    encoding: 'utf8',
  });
  return res.status === 0 ? Number(res.stdout.trim()) : -1;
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
  const sandbox = mkdtempSync(join(tmpdir(), 'tt-rpg-e2e-'));
  const profile = join(sandbox, 'chrome');
  mkdirSync(profile, { mode: 0o700 });
  mkdirSync(SHOTS_DIR, { recursive: true, mode: 0o755 });

  const srv = await startSeededServer(sandbox);
  let denseSrv = null; // PR-R4: the second sandbox server (68 open tasks), started near the end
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
    const requests = [];
    const failedResponses = [];
    const rpgAssetResponses = new Map();
    const rpgApiResponses = [];
    const askAnswerPosts = []; // every POST to the answer endpoint, whoever caused it
    const assistPosts = []; // every POST to /api/rpg/assist (PR-R4: only a broken shield sends one)
    const briefPosts = [];
    const briefStatuses = [];
    const officeModuleResponses = new Map(); // /office/*.js path -> status

    cdp.on((m) => {
      if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        errors.push(d.exception?.description || d.text || 'Runtime.exceptionThrown');
      }
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        errors.push((m.params.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
      }
      if (m.method === 'Log.entryAdded' && m.params.entry?.level === 'error') {
        errors.push(m.params.entry.text || 'Log error');
      }
      if (m.method === 'Network.requestWillBeSent') {
        requests.push(m.params.request.url);
        if (m.params.request.url.endsWith('/api/office/bot-talk') && m.params.request.method === 'POST') briefPosts.push(m.params.request.postData);
        if (m.params.request.method === 'POST' && m.params.request.url.includes('/api/office/blocked-asks/answer')) {
          askAnswerPosts.push(m.params.request.postData || '');
        }
        if (m.params.request.method === 'POST' && m.params.request.url.includes('/api/rpg/assist')) {
          assistPosts.push(m.params.request.postData || '');
        }
      }
      if (m.method === 'Network.responseReceived') {
        const res = m.params.response;
        if (res.url.endsWith('/api/office/bot-talk')) briefStatuses.push(res.status);
        if (res.status >= 400) {
          failedResponses.push({ url: res.url, status: res.status });
        }
        if (/\/office\/[^/?]+\.js$/.test(res.url) && !res.url.includes('/static/')) {
          officeModuleResponses.set(res.url.slice(res.url.indexOf('/office/')), res.status);
        }
        if (res.url.includes('/static/assets/rpg/')) {
          const idx = res.url.indexOf('/static/assets/rpg/');
          rpgAssetResponses.set(res.url.slice(idx), res.status);
        }
        if (res.url.includes('/api/rpg/')) {
          const idx = res.url.indexOf('/api/rpg/');
          rpgApiResponses.push({ path: res.url.slice(idx), status: res.status });
        }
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

    const captureShot = async (filename) => {
      const { result } = await cdp.send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: false,
      });
      const dest = join(SHOTS_DIR, filename);
      writeFileSync(dest, Buffer.from(result.data, 'base64'));
      return dest;
    };

    const sendKey = async (key, code, holdMs = 0) => {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, text: key.length === 1 ? key : '' });
      if (holdMs > 0) await sleep(holdMs);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code });
    };

    // PR-R4 dressing room: open a part tab and click one thumbnail (or one class tile) in its grid
    const pickWardrobe = async (tab, part, value) => evaluate(`(() => {
      const drawer = document.querySelector('#rpgView .rpg-drawer');
      const tabBtn = drawer?.querySelector('[data-rpg-wardrobe-tab="${tab}"]');
      if (!tabBtn) return { ok: false, reason: 'missing_tab' };
      tabBtn.click();
      const tiles = () => [...drawer.querySelectorAll('[data-rpg-part="${part}"]')];
      const tile = tiles().find((t) => t.dataset.value === ${JSON.stringify(value)});
      if (!tile) return { ok: false, reason: 'missing_tile', have: tiles().map((t) => t.dataset.value) };
      const thumb = tile.querySelector('canvas');
      tile.click();
      const now = tiles().find((t) => t.dataset.value === ${JSON.stringify(value)});
      const doll = document.querySelector('#rpgView .rpg-root')._rpgDebug.sim.player.paperdoll;
      return {
        ok: true,
        tiles: tiles().length,
        hasThumb: Boolean(thumb && thumb.width > 0),
        pressed: now?.getAttribute('aria-pressed') === 'true',
        worn: doll['${part}'] === ${JSON.stringify(value)},
      };
    })()`);

    // PR-R4 layout: where the drawer, the skill bar, the hint strip and the minimap are, the area any two of
    // them share, and whether each lies inside the stage
    const stageLayout = () => evaluate(`(() => {
      const root = document.querySelector('#rpgView .rpg-root');
      const rect = (sel) => {
        const e = root.querySelector(sel);
        if (!e || e.hidden) return null;
        const b = e.getBoundingClientRect();
        return { x: b.left, y: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height };
      };
      const stage = root.getBoundingClientRect();
      const parts = {
        drawer: rect('.rpg-drawer'),
        skillBar: rect('.rpg-skill-bar'),
        hint: rect('.rpg-hint-strip'),
        minimap: rect('.rpg-minimap-box'),
      };
      const shared = (a, b) => (a && b)
        ? Math.max(0, Math.min(a.r, b.r) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.b, b.b) - Math.max(a.y, b.y))
        : -1;
      const names = Object.keys(parts);
      const overlaps = {};
      for (let i = 0; i < names.length; i += 1) {
        for (let j = i + 1; j < names.length; j += 1) overlaps[names[i] + '/' + names[j]] = Math.round(shared(parts[names[i]], parts[names[j]]));
      }
      const inside = {};
      for (const n of names) {
        const p = parts[n];
        inside[n] = Boolean(p) && p.x >= stage.left - 0.5 && p.r <= stage.right + 0.5 && p.y >= stage.top - 0.5 && p.b <= stage.bottom + 0.5;
      }
      const free = parts.drawer ? parts.drawer.x - stage.left : stage.width;
      const interact = rect('[data-rpg-utility="interact"]');
      const hintEl = root.querySelector('.rpg-hint-strip');
      const slots = [...root.querySelectorAll('.rpg-skill-bar .rpg-skill-slot')].map((b) => b.getBoundingClientRect());
      const s = root.getRpgViewSnapshot();
      const { sim, camera } = root._rpgDebug;
      const actor = sim.getControlledActor();
      const canvas = root.querySelector('.rpg-canvas').getBoundingClientRect();
      return {
        viewport: [innerWidth, innerHeight],
        stage: { x: stage.left, r: stage.right, w: stage.width },
        parts: Object.fromEntries(names.map((n) => [n, parts[n] ? [Math.round(parts[n].x), Math.round(parts[n].y), Math.round(parts[n].r), Math.round(parts[n].b)] : null])),
        overlaps,
        inside,
        freeStage: Math.round(free),
        // the E slot and the words "E 互動" are whole and left of the drawer
        interact: interact ? { inFree: interact.x >= stage.left && interact.r <= stage.left + free, w: Math.round(interact.w) } : null,
        hint: hintEl ? {
          hasE: hintEl.textContent.includes('E 互動'),
          clipped: hintEl.scrollWidth > hintEl.clientWidth + 1 || hintEl.scrollHeight > hintEl.clientHeight + 1,
        } : null,
        slots: slots.length,
        slotsClipped: slots.filter((b) => b.width < 40 || b.left < stage.left || b.right > stage.left + free).length,
        drawerInsetPx: s.drawerInsetPx,
        hasDrawerClass: root.classList.contains('has-drawer'),
        activeDrawer: s.activeDrawer,
        // where the followed actor is drawn, against the middle of the stage the drawer leaves free
        actorScreenX: Math.round(canvas.left + canvas.width * 0.5 + (actor.x - camera.x) * camera.zoom),
        freeCentreX: Math.round(stage.left + free * 0.5),
        follow: camera.followActive,
        noHScroll: document.documentElement.scrollWidth <= innerWidth,
      };
    })()`);
    const layoutClean = (l) => Boolean(l)
      && Object.values(l.overlaps).every((v) => v === 0)
      && Object.values(l.inside).every(Boolean)
      && l.interact?.inFree === true && l.hint?.hasE === true && l.hint.clipped === false
      && l.slots === 7 && l.slotsClipped === 0 && l.noHScroll;

    const pickCustomSelect = async (ariaLabel, value) => evaluate(`(() => {
      const btn = [...document.querySelectorAll('#rpgView .rpg-cselect-trigger')]
        .find(b => b.getAttribute('aria-label') === ${JSON.stringify(ariaLabel)});
      if (!btn) return { ok: false, reason: 'missing_trigger' };
      btn.click();
      const wrap = btn.closest('.rpg-cselect');
      const opt = wrap && [...wrap.querySelectorAll('.rpg-cselect-opt')]
        .find(o => o.dataset.value === ${JSON.stringify(value)});
      if (!opt) return { ok: false, reason: 'missing_option' };
      opt.click();
      return { ok: true, label: btn.textContent };
    })()`);

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // ------------------------------------------------------------------------
    // 1. Direct mount /?view=rpg, verify assets, walkmask, HUD & Shot #1
    // ------------------------------------------------------------------------
    await cdp.send('Page.navigate', { url: `${srv.url}?view=rpg` });
    const mountedOk = await waitFor(`(() => {
      const root = document.querySelector('#rpgView .rpg-root');
      const c = document.querySelector('#rpgView .rpg-canvas');
      if (!root || document.getElementById('rpgView').hidden || !c || c.width < 900 || c.height < 500) return false;
      const snap = root.getRpgViewSnapshot?.();
      return !!snap && snap.mounted && snap.worldSource === 'walkmask_json'
        && snap.assets?.ready === true && snap.assets?.loadedCount >= 75
        && snap.assets?.loadedCount === snap.assets?.totalCount
        && snap.heroesCount >= 4 && snap.monstersCount >= 5;
    })()`, 14000);

    const initInspect = await evaluate(`(() => {
      const root = document.querySelector('#rpgView .rpg-root');
      const snap = root?.getRpgViewSnapshot?.() || null;
      const navBtns = [...document.querySelectorAll('header nav button')].map(b => b.id);
      const c = document.querySelector('#rpgView .rpg-canvas');
      const ctx = c ? c.getContext('2d') : null;
      let uniqueColors = 0;
      if (c && ctx) {
        const img = ctx.getImageData(0, 0, c.width, c.height).data;
        const set = new Set();
        const step = Math.max(4, Math.floor(img.length / 4 / 2000)) * 4;
        for (let i = 0; i < img.length; i += step) {
          if (img[i + 3] === 0) continue;
          set.add(((img[i] >> 3) << 10) | ((img[i + 1] >> 3) << 5) | (img[i + 2] >> 3));
        }
        uniqueColors = set.size;
      }
      return {
        snap,
        navBtns,
        nativeSelects: document.querySelectorAll('#rpgView select').length,
        noHScroll: document.documentElement.scrollWidth <= innerWidth,
        uniqueColors,
      };
    })()`);

    const assetPaths = [...rpgAssetResponses.keys()];
    const hasCoreAssets = rpgAssetResponses.get('/static/assets/rpg/world_map_night.png') === 200
      && rpgAssetResponses.get('/static/assets/rpg/walkmask.json') === 200
      && rpgAssetResponses.get('/static/assets/rpg/manifest.json') === 200;
    const maskAssets = assetPaths.filter((p) => p.includes('/masks/') && rpgAssetResponses.get(p) === 200);
    const dollAssets = assetPaths.filter((p) => p.includes('/paperdoll/') && rpgAssetResponses.get(p) === 200);
    const monAssets = assetPaths.filter((p) => p.includes('/monsters/') && rpgAssetResponses.get(p) === 200);

    // PR-R3 / PR-R4: the five prop files as they came down on this first load (later reloads answer 304 from cache)
    const propAssets = ['beacon_idle.png', 'beacon_alert.png', 'beacon_mask.png', 'seal_stamp_sheet.png', 'project_banner_gray.png']
      .map((f) => rpgAssetResponses.get(`/static/assets/rpg/props/${f}`));
    const propAssetCount = assetPaths.filter((p) => p.includes('/props/')).length;

    check(
      'direct mount & assets: 2048x1280 map, walkmask.json, manifest.json, 9 masks, 47 paper-dolls, 18 monsters loaded with 0 native selects',
      mountedOk && hasCoreAssets && maskAssets.length === 9 && dollAssets.length === 47 && monAssets.length === 18
        && initInspect.nativeSelects === 0 && initInspect.noHScroll && initInspect.uniqueColors >= 30
        && initInspect.navBtns.join(',') === 'navDashboard,navTrends,navStudio,navOffice,navRpg,list,board',
      JSON.stringify({
        mountedOk, hasCoreAssets,
        masks: maskAssets.length, paperdoll: dollAssets.length, monsters: monAssets.length,
        nativeSelects: initInspect.nativeSelects, noHScroll: initInspect.noHScroll,
        uniqueColors: initInspect.uniqueColors, navBtns: initInspect.navBtns,
        assets: initInspect.snap?.assets,
      }),
    );

    // PR-R4 D4-A on the small seed: every project keeps an individual, the one ordinary second task of a
    // project is counted on that project's banner, and no title is drawn for an ordinary lead
    const lodSmall = await evaluate(`(() => {
      const root = document.querySelector('#rpgView .rpg-root');
      const s = root.getRpgViewSnapshot();
      const { sim } = root._rpgDebug;
      const real = [...sim.monsters.values()].filter((m) => m.track === 'real' && m.alive);
      const projects = [...new Set(real.map((m) => m.projectId))];
      return {
        lod: s.lod,
        bannersCount: s.bannersCount,
        banners: [...sim.banners.values()].map((b) => [b.projectId, b.count, b.tasks.map((t) => t.taskId).join('+')]),
        monstersCount: s.monstersCount,
        wild: [...sim.monsters.values()].filter((m) => m.track === 'wild' && m.alive).length,
        projects: projects.length,
        projectsWithIndividual: projects.filter((p) => real.some((m) => m.projectId === p && !m.aggregated)).length,
        reasons: Object.fromEntries(real.map((m) => [m.taskId, m.lodReason])),
        allServerClassified: real.every((m) => m.classifiedBy === 'server'),
        persistentTitles: s.renderStats.persistentTitles,
      };
    })()`);
    check(
      'PR-R4 D4-A (small seed): 7 open tasks are 6 individuals (decision / CI fail / C3 / one lead per project) and 1 project banner; every project keeps an individual',
      lodSmall.lod?.realTasks === 7 && lodSmall.lod.individuals === 6 && lodSmall.lod.aggregated === 1
        && lodSmall.bannersCount === 1 && lodSmall.banners[0][0] === 'beta' && lodSmall.banners[0][1] === 1
        && lodSmall.monstersCount === lodSmall.lod.individuals + lodSmall.wild
        && lodSmall.projects === 6 && lodSmall.projectsWithIndividual === 6
        && lodSmall.reasons['gamma-c3-boss'] === 'c3' && lodSmall.reasons['delta-c2-fail'] === 'cursed'
        && lodSmall.reasons['omega-c2-decide'] === 'decision' && lodSmall.reasons['alpha-c0-copy'] === 'lead'
        && lodSmall.allServerClassified && lodSmall.persistentTitles <= 20,
      JSON.stringify(lodSmall),
    );

    // Frame full HD-2D world nicely for Shot #1
    await clickSel('#rpgView [data-rpg-tool="fit"]');
    await sleep(650);
    const shot1 = await captureShot('01-rpg-world-overview.png');
    check('screenshot 1: saved 01-rpg-world-overview.png', existsSync(shot1), shot1);

    // ------------------------------------------------------------------------
    // 2. Demo Scenario, WASD movement, Q/W/E/R/Space VFX, Dual-Track PR Safety & Shot #2
    // ------------------------------------------------------------------------
    await clickSel('#rpgView [data-rpg-tool="demo"]');
    const demoStarted = await waitFor(`(() => {
      const snap = document.querySelector('#rpgView .rpg-root')?.getRpgViewSnapshot?.();
      return !!snap?.demo?.active && snap.monstersCount >= 3;
    })()`);
    await sleep(300);

    // Real WASD keyboard movement test
    const beforePos = await evaluate(`(() => {
      const p = document.querySelector('#rpgView .rpg-root')._rpgDebug.sim.player;
      return { x: p.x, y: p.y };
    })()`);
    await sendKey('d', 'KeyD', 260);
    await sendKey('s', 'KeyS', 180);
    await sleep(120);
    const afterPos = await evaluate(`(() => {
      const p = document.querySelector('#rpgView .rpg-root')._rpgDebug.sim.player;
      return { x: p.x, y: p.y };
    })()`);
    const movedDist = Math.hypot(afterPos.x - beforePos.x, afterPos.y - beforePos.y);
    check(
      'WASD movement: player moves cleanly across walkmask',
      demoStarted && movedDist >= 8,
      JSON.stringify({ demoStarted, beforePos, afterPos, movedDist: Math.round(movedDist) }),
    );

    // Advance Demo smoothly into Phase 2 full boss battle & bring Guild Master into melee/skill range of Dragon Boss
    const combatSetup = await evaluate(`(() => {
      const dbg = document.querySelector('#rpgView .rpg-root')._rpgDebug;
      const { sim, camera } = dbg;
      // Advance Demo cleanly into Phase 2 (active Dragon Boss battle with modern urban heroes encircling!)
      for (let t = 0; t < 24 && sim.demo.phase < 2; t += 1) sim.step(0.5);
      for (let t = 0; t < 8; t += 1) sim.step(0.4);
      const boss = [...sim.monsters.values()].find(m => m.track === 'real' && m.alive && m.speciesId === 'void_dragon')
        || [...sim.monsters.values()].find(m => m.track === 'real' && m.alive);
      if (!boss) return { ok: false };
      // Position hero squad & Guild Master cleanly around Dragon Boss combat ring (well-spaced quadrants!)
      const heroList = [...sim.heroes.values()];
      const ringAngles = [-2.55, 2.35, -0.55, 0.72];
      const ringRadii = [108, 92, 114, 96];
      heroList.forEach((h, idx) => {
        const ang = ringAngles[idx % ringAngles.length];
        const rad = ringRadii[idx % ringRadii.length];
        h.x = boss.x + Math.cos(ang) * rad;
        h.y = boss.y + Math.sin(ang) * (rad * 0.72);
        h.state = 'fighting';
        h.pose = idx % 2 === 0 ? 'attack' : 'cast';
        h.facing = h.x < boss.x ? 1 : -1;
      });
      sim.player.x = boss.x + 88;
      sim.player.y = boss.y + 34;
      sim.setPlayerInput({ aimX: boss.x, aimY: boss.y });
      // Zoom camera to 160% centered on the Dragon Boss melee cluster (slightly north so HP bar clears top banner)
      camera.followActive = false;
      camera.x = boss.x;
      camera.y = boss.y - 24;
      camera.targetX = boss.x;
      camera.targetY = boss.y - 24;
      camera.zoom = 1.6;
      camera.targetZoom = 1.6;
      return {
        ok: true,
        bossId: boss.id,
        bossHpBefore: boss.hp,
        bossShieldBefore: boss.shieldHp,
        bossMaxShield: boss.maxShieldHp,
        // D5-A: a mark on the boss means its shield has been broken (the demo's own volley may already have)
        markBefore: Boolean(boss.bossMark),
        markedBefore: sim.bossMarkedTaskIds.has(boss.taskId),
        demoPhase: sim.demo.phase,
      };
    })()`);

    // Cast the five slots + primary attack via real keyboard keys (PR-5a key table: Q, 2, 3, R cast the four skill
    // slots, Shift dashes; E / F / Space no longer cast anything)
    await sendKey('j', 'KeyJ');
    await sleep(80);
    await sendKey('q', 'KeyQ');
    await sleep(90);
    await sendKey('2', 'Digit2');
    await sleep(90);
    await sendKey('3', 'Digit3');
    await sleep(90);
    await sendKey('r', 'KeyR');
    await sleep(90);
    await sendKey('Shift', 'ShiftLeft');
    await sleep(100);
    // Keep blasting a few ticks so shield breaks and VFX / damage numbers shine brightly for Shot #2
    const combatResult = await evaluate(`(() => {
      const dbg = document.querySelector('#rpgView .rpg-root')._rpgDebug;
      const { sim, camera } = dbg;
      const boss = sim.monsters.get(${JSON.stringify(combatSetup.bossId)});
      if (!boss) return { ok: false };
      // D2-A / D5-A: strike until the shield is broken (bounded). The hits take the shield and nothing else: the
      // boss's health is its stage, so it reads the same after the break as before the first blow.
      let strikes = 0;
      let markWhileShieldUp = false;
      while (boss.shieldHp > 0 && strikes < 240) {
        sim.skillEngine.cooldowns.clear();
        sim.setPlayerInput({ aimX: boss.x, aimY: boss.y });
        sim.triggerPrimaryAttack();
        sim.castSlot('Q');
        sim.step(0.08);
        strikes += 1;
        if (boss.shieldHp > 0 && sim.bossMarkedTaskIds.has(boss.taskId) && !${JSON.stringify(Boolean(combatSetup.markedBefore))}) markWhileShieldUp = true;
      }
      // Re-fire glowing VFX right before screenshot so active arcs/beams/rings & floating numbers are crisp
      sim.skillEngine.cooldowns.clear();
      sim.castSlot('E');
      sim.castSlot('R');
      sim.castSlot('Q');
      sim.step(0.05);
      // Lock 160% zoom directly onto the boss battle cluster (HP/Shield bar well below top banner)
      camera.followActive = false;
      camera.x = boss.x;
      camera.y = boss.y - 24;
      camera.targetX = boss.x;
      camera.targetY = boss.y - 24;
      camera.zoom = 1.6;
      camera.targetZoom = 1.6;
      const snapNow = dbg.getDebugState();
      return {
        ok: true,
        demoPhase: sim.demo.phase,
        bossAlive: boss.alive,
        bossHp: boss.hp,
        bossMaxHp: boss.maxHp,
        bossShield: boss.shieldHp,
        bossMaxShield: boss.maxShieldHp,
        bossMark: Boolean(boss.bossMark),
        bossMarkPct: boss.bossMark?.bonusPct || 0,
        marked: sim.bossMarkedTaskIds.has(boss.taskId),
        stageHp: Math.max(1, Math.round(boss.maxHp * boss.stageHpRatio)),
        strikes,
        markWhileShieldUp,
        shieldsBroken: sim.stats.shieldsBroken,
        comboPeak: Math.max(sim.combo.count, sim.combo.maxCombo),
        renderStats: snapNow.renderStats,
        zoom: Number(camera.zoom.toFixed(2)),
      };
    })()`);
    await sleep(100);
    const shot2 = await captureShot('02-rpg-closeup-combat-vfx.png');
    check('screenshot 2: saved 02-rpg-closeup-combat-vfx.png', existsSync(shot2), shot2);

    check(
      'combat VFX & dual-track safety: Q/W/E/R/Space fire live VFX & combo, the shield is broken and only then the boss carries the +15% assist mark, real PR HP stays at its stage share (never 1, never 0)',
      combatResult.ok && combatResult.bossAlive
        && combatResult.bossMaxShield > 0 && combatResult.bossShield === 0 && combatResult.strikes < 240
        && combatResult.bossMark && combatResult.bossMarkPct === 15 && combatResult.marked
        && combatResult.markWhileShieldUp === false && combatResult.shieldsBroken >= 1
        && combatSetup.markBefore === combatSetup.markedBefore
        && combatResult.bossHp === combatResult.stageHp && combatResult.bossHp === combatSetup.bossHpBefore && combatResult.bossHp > 1
        && combatResult.comboPeak >= 1 && (combatResult.renderStats?.activeVfx || 0) >= 1 && combatResult.zoom === 1.6
        && assistPosts.length === 0, // the demo's bosses are not tasks: nothing is sent for them
      JSON.stringify({ combatSetup, combatResult, assistPosts: assistPosts.length }),
    );

    // Stop Demo so real tasks & wild monsters are active
    await clickSel('#rpgView .rpg-demo-banner button');
    await sleep(250);

    // ------------------------------------------------------------------------
    // 3. Wild Monster Kill Persistence (POST /api/rpg/wild-kill)
    // ------------------------------------------------------------------------
    const wildKillCountBefore = rpgApiResponses.filter((r) => r.path === '/api/rpg/wild-kill').length;
    const wildRes = await evaluate(`(() => {
      const { sim } = document.querySelector('#rpgView .rpg-root')._rpgDebug;
      const wild = [...sim.monsters.values()].find(m => m.track === 'wild' && m.alive);
      if (!wild) return { ok: false, reason: 'no_wild' };
      sim.player.x = wild.x - 36;
      sim.player.y = wild.y;
      sim.setPlayerInput({ aimX: wild.x, aimY: wild.y });
      // Strike wild monster until slain (wild track IS killable!)
      for (let i = 0; i < 40 && wild.alive; i += 1) {
        sim.skillEngine.cooldowns.clear();
        sim.castSlot('Q');
        sim.triggerPrimaryAttack();
        sim.step(0.12);
      }
      return { ok: !wild.alive, speciesId: wild.speciesId, playerXp: sim.player.totalXp, crystals: sim.player.crystals };
    })()`);
    await waitFor(`(() => true)()`);
    await sleep(350);
    const wildApiCalls = rpgApiResponses.slice(wildKillCountBefore).filter((r) => r.path === '/api/rpg/wild-kill');
    const stateAfterWild = await evaluate(`(async () => (await fetch('/api/rpg/state')).json())()`);
    check(
      'wild monster kill: kills wild monster & persists XP/crystals via POST /api/rpg/wild-kill',
      wildRes.ok && wildApiCalls.some((r) => r.status === 200)
        && stateAfterWild?.player?.xp > 0 && stateAfterWild?.player?.crystals > 0,
      JSON.stringify({ wildRes, wildApiCalls, persistedPlayer: { xp: stateAfterWild?.player?.xp, crystals: stateAfterWild?.player?.crystals } }),
    );

    // ------------------------------------------------------------------------
    // 4. Wardrobe Drawer (dreadlocks + fedora + black_suit + ripped_jeans_boots) + Reload Persistence & Shot #3
    // ------------------------------------------------------------------------
    await clickSel('#rpgView [data-rpg-tool="wardrobe"]');
    await waitFor("document.querySelector('#rpgView .rpg-drawer') && !document.querySelector('#rpgView .rpg-drawer').hidden");
    await sleep(200);

    // PR-R4: part tabs and thumbnail grids (what is clicked is worn at once, before any save)
    const wHair = await pickWardrobe('hair', 'hairStyle', 'dreadlocks');
    const wHead = await pickWardrobe('head', 'headwear', 'fedora');
    const wTop = await pickWardrobe('top', 'topStyle', 'black_suit');
    const wBot = await pickWardrobe('bottom', 'bottomStyle', 'ripped_jeans_boots');
    await sleep(700); // the thumbnails are redrawn with the new outfit
    const wardrobeInspect = await evaluate(`(() => {
      const root = document.querySelector('#rpgView .rpg-root');
      const drawer = root.querySelector('.rpg-drawer');
      const body = drawer.querySelector('.rpg-drawer-body');
      const tiles = [...drawer.querySelectorAll('[data-rpg-part]')];
      // a thumbnail is a picture: some opaque pixels, and not the same picture in every tile
      const inked = (cv) => {
        const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
        let n = 0;
        let sum = 0;
        for (let i = 3; i < d.length; i += 4) {
          if (d[i] > 40) { n += 1; sum += d[i - 3] * 3 + d[i - 2] * 5 + d[i - 1] * 7; }
        }
        return [n, sum];
      };
      const thumbs = tiles.map((t) => t.querySelector('canvas')).filter(Boolean).map(inked);
      const preview = drawer.querySelector('.rpg-wardrobe-preview canvas');
      return {
        tabs: [...drawer.querySelectorAll('[data-rpg-wardrobe-tab]')].map((t) => t.dataset.rpgWardrobeTab),
        activeTab: drawer.querySelector('[data-rpg-wardrobe-tab][aria-selected="true"]')?.dataset.rpgWardrobeTab || '',
        tiles: tiles.length,
        thumbsInked: thumbs.filter((t) => t[0] > 60).length,
        thumbsDistinct: new Set(thumbs.map((t) => t.join(':'))).size,
        swatches: drawer.querySelectorAll('[data-rpg-swatch]').length,
        previewInked: preview ? inked(preview)[0] : 0,
        scrollH: body.scrollHeight,
        clientH: body.clientHeight,
        nativeSelects: drawer.querySelectorAll('select').length,
        radius: getComputedStyle(tiles[0]).borderTopLeftRadius,
        blur: getComputedStyle(drawer).backdropFilter || 'none',
      };
    })()`);
    // The scroll height the dressing room had on the base commit at this viewport (1371 px, measured with this
    // seed before PR-R4): it must now fit the drawer without scrolling, or at least be half of that
    const WARDROBE_BASE_SCROLL_PX = 1371;
    check(
      'PR-R4 dressing room: six part tabs, a thumbnail grid of real pictures and colour swatches (0 native selects), what is clicked is worn at once, and the drawer no longer scrolls',
      wHair.ok && wHair.tiles === 8 && wHair.hasThumb && wHair.pressed && wHair.worn
        && wHead.ok && wHead.tiles === 9 && wHead.worn && wTop.ok && wTop.tiles === 8 && wTop.worn
        && wBot.ok && wBot.tiles === 6 && wBot.pressed && wBot.worn
        && wardrobeInspect.tabs.join(',') === 'class,hair,head,top,bottom,weapon' && wardrobeInspect.activeTab === 'bottom'
        && wardrobeInspect.tiles === 6 && wardrobeInspect.thumbsInked === 6 && wardrobeInspect.thumbsDistinct >= 5
        && wardrobeInspect.swatches >= 4 && wardrobeInspect.previewInked > 400
        && wardrobeInspect.scrollH <= Math.max(wardrobeInspect.clientH + 1, WARDROBE_BASE_SCROLL_PX / 2)
        && wardrobeInspect.nativeSelects === 0 && wardrobeInspect.radius === '0px' && wardrobeInspect.blur === 'none',
      JSON.stringify({ wHair, wHead, wTop, wBot, wardrobeInspect }),
    );
    // Back to the hair tab for the picture: eight hair thumbnails beside the dressed preview
    await clickSel('#rpgView .rpg-drawer [data-rpg-wardrobe-tab="hair"]');
    await evaluate(`(() => {
      const body = document.querySelector('#rpgView .rpg-drawer-body');
      if (body) body.scrollTop = 0;
    })()`);
    await sleep(700);

    const wardrobeSelectCount = await evaluate("document.querySelectorAll('#rpgView select').length");
    const shot3 = await captureShot('03-rpg-wardrobe-drawer.png');
    check('screenshot 3: saved 03-rpg-wardrobe-drawer.png', existsSync(shot3), shot3);
    const shotW = await captureShot('05-rpg-wardrobe-grid-1440.png');
    check('PR-R4 screenshot 5: saved 05-rpg-wardrobe-grid-1440.png', existsSync(shotW), shotW);

    // Click Save button
    const saveClicked = await evaluate(`(() => {
      const btns = [...document.querySelectorAll('#rpgView .rpg-drawer button')];
      const saveBtn = btns.find(b => b.textContent.includes('儲存紙娃娃造型'));
      if (!saveBtn) return false;
      saveBtn.click();
      return true;
    })()`);
    await waitFor("document.querySelector('#rpgView .rpg-form-status')?.textContent?.includes('已同步儲存')");
    await sleep(200);

    // Full page reload to prove SQLite persistence (use reload marker so waitFor waits for the NEW document)!
    await evaluate('window.__rpgReloadMarker = 1');
    await cdp.send('Page.reload', { ignoreCache: false });
    const reloadedOk = await waitFor(`(() => {
      if (window.__rpgReloadMarker === 1) return false;
      const root = document.querySelector('#rpgView .rpg-root');
      const snap = root?.getRpgViewSnapshot?.();
      const doll = root?._rpgDebug?.sim?.player?.paperdoll;
      return !!snap?.mounted && snap?.assets?.ready === true && doll?.hairStyle === 'dreadlocks';
    })()`, 14000);
    const persistedDoll = await evaluate(`(() => {
      const doll = document.querySelector('#rpgView .rpg-root')?._rpgDebug?.sim?.player?.paperdoll;
      return doll || null;
    })()`);
    check(
      'wardrobe drawer: dreadlocks + fedora + black_suit + ripped_jeans_boots saved & persisted across full page reload (0 native selects)',
      wHair.ok && wHead.ok && wTop.ok && wBot.ok && saveClicked && wardrobeSelectCount === 0 && reloadedOk
        && persistedDoll?.hairStyle === 'dreadlocks'
        && persistedDoll?.headwear === 'fedora'
        && persistedDoll?.topStyle === 'black_suit'
        && persistedDoll?.bottomStyle === 'ripped_jeans_boots',
      JSON.stringify({ wHair, wHead, wTop, wBot, saveClicked, wardrobeSelectCount, reloadedOk, persistedDoll }),
    );

    // ------------------------------------------------------------------------
    // 5. Skill Book & Custom Skill Creator (POST /api/rpg/skills/custom -> equip Q -> cast Q) & Shot #4
    // ------------------------------------------------------------------------
    await clickSel('#rpgView [data-rpg-tool="skills"]');
    await waitFor("document.querySelector('#rpgView .rpg-drawer') && !document.querySelector('#rpgView .rpg-drawer').hidden");
    await sleep(200);

    // PR-R4: the loadout row on top, tabs, one equip button per card, and less than half the scrolling
    const skillBook = await evaluate(`(async () => {
      const root = document.querySelector('#rpgView .rpg-root');
      const { sim } = root._rpgDebug;
      const drawer = root.querySelector('.rpg-drawer');
      const body = drawer.querySelector('.rpg-drawer-body');
      const cards = () => [...drawer.querySelectorAll('.rpg-skill-card')];
      const slots = () => [...drawer.querySelectorAll('[data-rpg-loadout-slot]')];
      const tab = (id) => drawer.querySelector('[data-rpg-skill-tab="' + id + '"]');
      const out = {
        order: [...body.children].map((n) => n.className.split(' ')[0]),
        slots: slots().map((b) => [b.dataset.rpgLoadoutSlot, b.querySelector('.rpg-loadout-cap')?.textContent || '']),
        target: slots().find((b) => b.getAttribute('aria-checked') === 'true')?.dataset.rpgLoadoutSlot || '',
        tabs: [...drawer.querySelectorAll('[data-rpg-skill-tab]')].map((b) => b.dataset.rpgSkillTab),
        cards: cards().length,
        registry: sim.skillRegistry.size,
        buttonsPerCard: [...new Set(cards().map((c) => c.querySelectorAll('button').length))],
        cardHeights: [...new Set(cards().map((c) => Math.round(c.getBoundingClientRect().height)))].sort((a, b) => a - b),
        scrollH: body.scrollHeight,
        clientH: body.clientHeight,
        loadoutTop: Math.round(drawer.querySelector('.rpg-loadout').getBoundingClientRect().top - body.getBoundingClientRect().top),
        nativeSelects: drawer.querySelectorAll('select').length,
      };
      // pick the R slot in the row, then equip the first skill that is not already worn there
      const before = { ...sim.player.loadout };
      slots().find((b) => b.dataset.rpgLoadoutSlot === 'R').click();
      out.targetAfterPick = slots().find((b) => b.getAttribute('aria-checked') === 'true')?.dataset.rpgLoadoutSlot || '';
      const card = cards().find((c) => c.dataset.rpgSkillId !== before.R);
      const btn = card.querySelector('button');
      out.equip = { id: card.dataset.rpgSkillId, slot: btn.dataset.rpgEquipSlot, text: btn.textContent };
      btn.click();
      await new Promise((r) => setTimeout(r, 250));
      const after = { ...sim.player.loadout };
      out.equipped = after.R === card.dataset.rpgSkillId;
      out.othersUntouched = ['Q', 'W', 'E', 'Space'].every((k) => after[k] === before[k] || before[k] === card.dataset.rpgSkillId);
      const again = cards().find((c) => c.dataset.rpgSkillId === card.dataset.rpgSkillId);
      out.equipTextAfter = again.querySelector('button').textContent;
      out.rowShows = slots().find((b) => b.dataset.rpgLoadoutSlot === 'R').textContent.includes(sim.skillRegistry.get(card.dataset.rpgSkillId).nameZh);
      out.hudShows = root.querySelector('.rpg-skill-bar [data-rpg-slot="R"] .rpg-slot-name')?.textContent || '';
      // put R back as it was, through the same button
      const back = cards().find((c) => c.dataset.rpgSkillId === before.R);
      if (back) back.querySelector('button').click();
      await new Promise((r) => setTimeout(r, 200));
      out.restored = sim.player.loadout.R === before.R;
      // tabs narrow the list
      tab('mine').click();
      out.mine = cards().length;
      out.mineAllOwnClass = cards().every((c) => sim.skillRegistry.get(c.dataset.rpgSkillId).classId === sim.player.classId);
      tab('all').click();
      out.allAgain = cards().length;
      slots().find((b) => b.dataset.rpgLoadoutSlot === 'Q').click();
      body.scrollTop = 0;
      return out;
    })()`);
    await sleep(250);
    const shotSb = await captureShot('04-rpg-skillbook-compact-1440.png');
    // The scroll height the skill book had on the base commit at this viewport (5260 px, measured with this seed
    // and the same 39 built-in skills before PR-R4): the compact book must be at most half of it
    const SKILL_BOOK_BASE_SCROLL_PX = 5260;
    check(
      'PR-R4 skill book: loadout row (Q/1, 2, 3, R/4, Shift) on top, four tabs, one equip button per compact card that equips to the picked slot, scroll height at most half of the old book',
      skillBook.order.join(',') === 'rpg-loadout,rpg-tab-bar,rpg-skill-list' && skillBook.loadoutTop <= 16
        && skillBook.slots.map((x) => x.join(':')).join(',') === 'Q:Q/1,W:2,E:3,R:R/4,Space:Shift'
        && skillBook.target === 'Q' && skillBook.targetAfterPick === 'R'
        && skillBook.tabs.join(',') === 'all,mine,any,plugin'
        && skillBook.cards === skillBook.registry && skillBook.cards >= 30
        && skillBook.buttonsPerCard.join(',') === '1'
        && skillBook.equip.slot === 'R' && skillBook.equip.text === '裝備 R/4' && skillBook.equipped && skillBook.othersUntouched
        && skillBook.equipTextAfter === '已在 R/4' && skillBook.rowShows && skillBook.restored
        && skillBook.mine > 0 && skillBook.mine < skillBook.cards && skillBook.mineAllOwnClass && skillBook.allAgain === skillBook.cards
        && skillBook.scrollH <= SKILL_BOOK_BASE_SCROLL_PX / 2 && skillBook.nativeSelects === 0,
      JSON.stringify({ ...skillBook, reductionPct: Math.round((1 - skillBook.scrollH / SKILL_BOOK_BASE_SCROLL_PX) * 1000) / 10 }),
    );
    check('PR-R4 screenshot 4: saved 04-rpg-skillbook-compact-1440.png', existsSync(shotSb), shotSb);

    // Open Custom Skill Creator form
    await evaluate(`(() => {
      const btn = [...document.querySelectorAll('#rpgView .rpg-drawer button')].find(b => b.textContent.includes('新增自訂技能'));
      if (btn) btn.click();
    })()`);
    await waitFor("!!document.querySelector('#rpgView .rpg-builder-form')");

    // Fill form inputs with clean synthetic custom plugin skill
    await evaluate(`(() => {
      const inputs = [...document.querySelectorAll('#rpgView .rpg-builder-form input[type="text"]')];
      const setVal = (el, val) => {
        el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      if (inputs[0]) setVal(inputs[0], 'cyber_prism_nova');
      if (inputs[1]) setVal(inputs[1], 'Cyber Prism Nova');
      if (inputs[2]) setVal(inputs[2], '賽博稜鏡超新星');
    })()`);
    await pickCustomSelect('投射原語', 'line_pierce');
    await sleep(150);

    // Submit custom skill
    await evaluate(`(() => {
      const btn = [...document.querySelectorAll('#rpgView .rpg-builder-form button')].find(b => b.textContent.includes('建立並熱註冊自訂技能'));
      if (btn) btn.click();
    })()`);
    const customCreated = await waitFor(`(() => {
      const cards = [...document.querySelectorAll('#rpgView .rpg-skill-card')];
      return cards.some(c => c.textContent.includes('賽博稜鏡超新星') && c.textContent.includes('cyber_prism_nova'));
    })()`, 8000);
    await sleep(250);

    // Keep Skill Book drawer scrolled cleanly to top so custom plugin skill + built-in skills + filters all shine in Shot #4
    await evaluate(`(() => {
      const body = document.querySelector('#rpgView .rpg-drawer-body');
      if (body) body.scrollTop = 0;
    })()`);
    await sleep(200);
    const shot4 = await captureShot('04-rpg-skillbook-custom.png');
    check('screenshot 4: saved 04-rpg-skillbook-custom.png', existsSync(shot4), shot4);

    // Close drawer and cast Q live!
    await sendKey('Escape', 'Escape');
    await waitFor("document.querySelector('#rpgView .rpg-drawer')?.hidden === true");
    await sleep(120);
    await sendKey('q', 'KeyQ');
    await sleep(120);
    const liveQCast = await evaluate(`(() => {
      const { sim } = document.querySelector('#rpgView .rpg-root')._rpgDebug;
      const snap = sim.getSnapshot();
      return {
        qEquipped: snap.player.loadout.Q,
        qCd: snap.player.cooldowns.Q,
        hasSkill: sim.skillRegistry.has('cyber_prism_nova'),
        skillsCount: sim.skillRegistry.size,
      };
    })()`);
    const customApiOk = rpgApiResponses.some((r) => r.path === '/api/rpg/skills/custom' && (r.status === 200 || r.status === 201));
    check(
      'skill book & custom plugin: created cyber_prism_nova via API, equipped to Q, and cast Q live',
      customCreated && customApiOk && liveQCast.hasSkill && liveQCast.qEquipped === 'cyber_prism_nova' && liveQCast.qCd > 0,
      JSON.stringify({ customCreated, customApiOk, liveQCast }),
    );

    // ------------------------------------------------------------------------
    // 6. Bestiary Drawer (all 16 monster thumbnails naturalWidth > 0) & Shot #5
    // ------------------------------------------------------------------------
    await clickSel('#rpgView [data-rpg-tool="bestiary"]');
    await waitFor("document.querySelectorAll('#rpgView .rpg-bestiary-thumb').length === 16");
    const bestiaryLoaded = await waitFor(`(() => {
      const imgs = [...document.querySelectorAll('#rpgView .rpg-bestiary-thumb')];
      return imgs.length === 16 && imgs.every(im => im.complete && im.naturalWidth > 0);
    })()`, 8000);
    const bestiaryStats = await evaluate(`(() => {
      const imgs = [...document.querySelectorAll('#rpgView .rpg-bestiary-thumb')];
      return {
        count: imgs.length,
        loaded: imgs.filter(im => im.complete && im.naturalWidth > 0).length,
        minWidth: Math.min(...imgs.map(im => im.naturalWidth || 0)),
      };
    })()`);
    await sleep(200);
    const shot5 = await captureShot('05-rpg-bestiary-drawer.png');
    check('screenshot 5: saved 05-rpg-bestiary-drawer.png', existsSync(shot5), shot5);
    check(
      'bestiary drawer: all 16 monster sprite thumbnails loaded with naturalWidth > 0',
      bestiaryLoaded && bestiaryStats.count === 16 && bestiaryStats.loaded === 16 && bestiaryStats.minWidth > 0,
      JSON.stringify(bestiaryStats),
    );

    // ------------------------------------------------------------------------
    // 7. Guild Leaderboard + History Sync + Idempotency + PR Quest Scroll & Shot #6 + Clean Revert
    // ------------------------------------------------------------------------
    await clickSel('#rpgView [data-rpg-tool="guild"]');
    await waitFor("!!document.querySelector('#rpgView [data-rpg-action=\"sync-history\"]')");
    await sleep(200);

    const beforeSyncState = await evaluate(`(async () => (await fetch('/api/rpg/state')).json())()`);
    const beforeSyncTotalAdvXp = (beforeSyncState?.adventurers || []).reduce((s, a) => s + (a.xp || 0), 0);

    // Click 追認歷史已 Ship 戰功 (#1)
    await clickSel('#rpgView [data-rpg-action="sync-history"]');
    const syncedOk = await waitFor("document.querySelector('#rpgView .rpg-form-status')?.textContent?.includes('已追認')", 8000);
    await sleep(300);
    const afterSync1 = await evaluate(`(async () => (await fetch('/api/rpg/state')).json())()`);
    const afterSync1Xp = (afterSync1?.adventurers || []).reduce((s, a) => s + (a.xp || 0), 0);
    const maxLevelAfterSync = Math.max(1, ...(afterSync1?.adventurers || []).map((a) => a.level || 1));

    // Click 追認歷史已 Ship 戰功 (#2) to verify idempotency!
    await clickSel('#rpgView [data-rpg-action="sync-history"]');
    await sleep(350);
    const afterSync2 = await evaluate(`(async () => (await fetch('/api/rpg/state')).json())()`);
    const afterSync2Xp = (afterSync2?.adventurers || []).reduce((s, a) => s + (a.xp || 0), 0);

    // Also open PR Quest Scroll via E key near real PR boss task (gamma-c3-boss) so Shot #6 shows both cleanly!
    await evaluate(`(() => {
      const { sim, camera } = document.querySelector('#rpgView .rpg-root')._rpgDebug;
      const realMon = [...sim.monsters.values()].find(m => m.track === 'real' && m.taskId === 'gamma-c3-boss')
        || [...sim.monsters.values()].find(m => m.track === 'real');
      if (realMon) {
        sim.player.x = realMon.x - 42;
        sim.player.y = realMon.y + 12;
        camera.followActive = false;
        camera.x = realMon.x + 140;
        camera.y = realMon.y;
        camera.targetX = realMon.x + 140;
        camera.targetY = realMon.y;
        camera.zoom = 1.05;
        camera.targetZoom = 1.05;
      }
    })()`);
    await sleep(100);
    await sendKey('e', 'KeyE'); // E interacts (PR-5a: the same key as in the office)
    const questOpened = await waitFor("document.querySelector('#rpgView .rpg-quest-popover') && !document.querySelector('#rpgView .rpg-quest-popover').hidden");
    await sleep(250);

    const shot6 = await captureShot('06-rpg-leaderboard-scroll.png');
    check('screenshot 6: saved 06-rpg-leaderboard-scroll.png', existsSync(shot6), shot6);

    // Test clicking "開啟任務詳情" inside PR Quest Scroll opens existing #drawer cleanly!
    const openedDrawerFromQuest = await evaluate(`(() => {
      const btn = [...document.querySelectorAll('#rpgView .rpg-quest-popover button')].find(b => b.textContent.includes('開啟任務詳情'));
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    const taskDrawerOpen = await waitFor("document.getElementById('drawer')?.open === true && document.getElementById('key')?.textContent?.includes('gamma-c3-boss')");
    if (taskDrawerOpen) {
      await clickSel('#close');
      await waitFor("document.getElementById('drawer')?.open === false");
    }
    check(
      'PR Quest Scroll (E key): opens real PR task details & launches existing #drawer cleanly',
      questOpened && openedDrawerFromQuest && taskDrawerOpen,
      JSON.stringify({ questOpened, openedDrawerFromQuest, taskDrawerOpen }),
    );

    // Cleanly revert history sync via 還原開荒
    await clickSel('#rpgView [data-rpg-action="reset-history"]');
    const revertedUi = await waitFor("document.querySelector('#rpgView .rpg-form-status')?.textContent?.includes('已還原')", 8000);
    await sleep(300);
    const afterRevert = await evaluate(`(async () => (await fetch('/api/rpg/state')).json())()`);
    const afterRevertAdvXp = (afterRevert?.adventurers || []).reduce((s, a) => s + (a.xp || 0), 0);

    check(
      'guild leaderboard & history sync: increases adventurer XP/levels, idempotent on replay, and cleanly reverts without losing wild progress',
      syncedOk && beforeSyncTotalAdvXp === 0 && afterSync1Xp > 0 && maxLevelAfterSync >= 2
        && afterSync2Xp === afterSync1Xp && revertedUi && afterRevertAdvXp === 0
        && (afterRevert?.player?.xp || 0) > 0,
      JSON.stringify({
        syncedOk, beforeSyncTotalAdvXp, afterSync1Xp, maxLevelAfterSync,
        afterSync2Xp, revertedUi, afterRevertAdvXp, playerXpAfterRevert: afterRevert?.player?.xp,
      }),
    );

    // ------------------------------------------------------------------------
    // 7b. PR-R3: Emergency Bounty Beacon, answer drawer, seal stamp & guild palette verbs (4 screenshots)
    // ------------------------------------------------------------------------
    const ASK_DECIDE = 'tt_task:omega-c2-decide';
    const rpgDbg = "document.querySelector('#rpgView .rpg-root')._rpgDebug";
    const layoutProbe = `(() => {
      const rect = (sel) => {
        const e = document.querySelector(sel);
        if (!e) return null;
        const b = e.getBoundingClientRect();
        return { l: Math.round(b.left), t: Math.round(b.top), r: Math.round(b.right), b: Math.round(b.bottom) };
      };
      const overlap = (a, b) => Boolean(a && b && a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b);
      const tools = rect('#rpgView .rpg-hud-tools');
      const nav = rect('header nav');
      const cmd = rect('#command');
      const profile = rect('#rpgView .rpg-hud-profile');
      const center = rect('#rpgView .rpg-hud-center');
      const btns = [...document.querySelectorAll('#rpgView .rpg-hud-tools > button')].map((b) => b.getBoundingClientRect());
      return {
        width: innerWidth,
        tools,
        buttons: btns.length,
        rows: new Set(btns.map((b) => Math.round(b.top))).size,
        clipped: btns.filter((b) => b.left < 0 || b.right > innerWidth || b.width < 20).length,
        overlapsNav: overlap(tools, nav),
        overlapsPalette: overlap(tools, cmd),
        overlapsProfile: overlap(tools, profile),
        overlapsControl: overlap(tools, center),
        noHScroll: document.documentElement.scrollWidth <= innerWidth,
      };
    })()`;

    const asksBefore = await evaluate(`(async () => (await fetch('/api/office/blocked-asks?refresh=1')).json())()`);
    await evaluate(`(async () => {
      const dbg = ${rpgDbg};
      dbg.closeDrawer();
      dbg.closeQuestPopover();
      await dbg.command.refresh({ force: true });
      return true;
    })()`);
    const beaconReady = await waitFor(`(() => {
      const s = document.querySelector('#rpgView .rpg-root').getRpgViewSnapshot();
      return s.beacon?.alert === true && s.beacon.pendingCount === 2 && s.bounty?.source === 'server';
    })()`, 8000);
    const beaconScene = await evaluate(`(() => {
      const dbg = ${rpgDbg};
      const { sim, camera } = dbg;
      const beacon = sim.world.stations.emergency_beacon;
      // The Guild Master waits beside the forecourt while the two adventurers walk over from wherever they were
      sim.possessHero('player');
      sim.setPlayerInput({ moveX: 0, moveY: 0, clickTarget: null });
      // (east of the forecourt, in reach of E, so the seal later lands between it and the tower)
      const spot = { x: beacon.standX + 64, y: beacon.standY + 14 };
      sim.player.x = spot.x;
      sim.player.y = spot.y;
      sim.player.facing = -1;
      for (let i = 0; i < 1400; i += 1) {
        sim.step(0.05);
        sim.player.x = spot.x;
        sim.player.y = spot.y;
      }
      sim.drainEvents();
      // A toast left over from the section above would sit on the beacon's count
      const staleToast = document.querySelector('#rpgView .rpg-toast');
      if (staleToast) staleToast.hidden = true;
      camera.followActive = false;
      camera.x = beacon.x;
      camera.y = beacon.y - 46;
      camera.targetX = camera.x;
      camera.targetY = camera.y;
      camera.zoom = 1.6;
      camera.targetZoom = 1.6;
      const hero = (id) => {
        const h = sim.heroes.get(id);
        return h ? { state: h.state, awaitingAsk: h.awaitingAsk === true, dist: Math.round(Math.hypot(h.x - beacon.standX, h.y - beacon.standY)) } : null;
      };
      const mon = (taskId) => {
        const m = [...sim.monsters.values()].find((x) => x.track === 'real' && x.taskId === taskId);
        return m ? m.askPending === true : null;
      };
      return {
        beacon: { x: beacon.x, y: beacon.y, role: beacon.role },
        omega: hero('omega'),
        sigma: hero('sigma'),
        alpha: hero('alpha'),
        omegaMonster: mon('omega-c2-decide'),
        sigmaMonster: mon('sigma-c1-owner'),
        alphaMonster: mon('alpha-c0-copy'),
      };
    })()`);
    await sleep(450);
    const beaconHud = await evaluate(`(() => {
      const root = document.querySelector('#rpgView .rpg-root');
      const s = root.getRpgViewSnapshot();
      const btn = root.querySelector('[data-rpg-tool="bounty"]');
      const badge = btn?.querySelector('.rpg-bounty-count');
      return {
        renderStats: { beaconAlert: s.renderStats.beaconAlert, beaconForeground: s.renderStats.beaconForeground, sealStampFrame: s.renderStats.sealStampFrame },
        bounty: { count: s.bounty.count, source: s.bounty.source },
        btnLabel: btn?.querySelector('span')?.textContent || '',
        badge: badge ? { hidden: badge.hidden, text: badge.textContent, width: badge.getBoundingClientRect().width } : null,
        hasAsks: btn?.classList.contains('has-asks') === true,
        btnRadius: btn ? getComputedStyle(btn).borderTopLeftRadius : '',
        btnBorder: btn ? getComputedStyle(btn).borderTopWidth : '',
        activeDrawer: s.activeDrawer,
        assets: s.assets ? { loaded: s.assets.loadedCount, total: s.assets.totalCount } : null,
      };
    })()`);
    const layout1440 = await evaluate(layoutProbe);
    const shotR1 = await captureShot('01-rpg-beacon-alert-1440.png');
    check(
      'PR-R3 beacon: two seeded asks light the beacon at (956, 932) with its count, the toolbar badge shows 2, both adventurers wait on the forecourt and only their bounties carry the seal',
      beaconReady && asksBefore?.ok === true && asksBefore.asks.length === 2 && asksBefore.runner_available === false
        && beaconScene.beacon.x === 956 && beaconScene.beacon.y === 932 && beaconScene.beacon.role === 'emergency'
        && beaconScene.omega?.state === 'await_decision' && beaconScene.omega.awaitingAsk && beaconScene.omega.dist <= 70
        && beaconScene.sigma?.state === 'await_decision' && beaconScene.sigma.awaitingAsk && beaconScene.sigma.dist <= 120
        && beaconScene.alpha?.awaitingAsk === false
        && beaconScene.omegaMonster === true && beaconScene.sigmaMonster === true && beaconScene.alphaMonster === false
        && beaconHud.renderStats.beaconAlert === true && beaconHud.renderStats.beaconForeground === true
        && beaconHud.bounty.count === 2 && beaconHud.bounty.source === 'server' && beaconHud.btnLabel === '緊急懸賞'
        && beaconHud.badge?.hidden === false && beaconHud.badge.text === '2' && beaconHud.hasAsks
        && beaconHud.btnRadius === '0px' && beaconHud.btnBorder === '2px' && beaconHud.activeDrawer === null
        && beaconHud.assets?.loaded === beaconHud.assets?.total && beaconHud.assets.total >= 79
        && propAssets.every((st) => st === 200) && propAssetCount === 5
        && officeModuleResponses.size === 0,
      JSON.stringify({ beaconReady, asks: asksBefore?.asks?.map((a) => a.ask_id), runner: asksBefore?.runner_available, beaconScene, beaconHud, propAssets, officeModules: [...officeModuleResponses] }),
    );
    check('PR-R3 screenshot 1: saved 01-rpg-beacon-alert-1440.png', existsSync(shotR1), shotR1);

    // E on the forecourt opens the drawer. E again, Space and the skill keys never send an answer.
    const postsBeforeOpen = askAnswerPosts.length;
    await sendKey('e', 'KeyE');
    const bountyOpened = await waitFor(`(() => {
      const d = document.querySelector('#rpgView .rpg-drawer');
      return !!d && !d.hidden && d.classList.contains('is-bounty')
        && d.querySelectorAll('.rpg-ask-card[data-ask-id]').length === 2;
    })()`, 6000);
    await sendKey('e', 'KeyE');
    await sendKey(' ', 'Space');
    await sendKey('q', 'KeyQ');
    await sleep(250);
    const drawerInspect = await evaluate(`(() => {
      const root = document.querySelector('#rpgView .rpg-root');
      const { camera, sim } = root._rpgDebug;
      const beacon = sim.world.stations.emergency_beacon;
      // Slide the scene left so the beacon and the waiting adventurers stay clear of the drawer (Space above
      // asked the camera to follow again: hold it on the beacon)
      camera.followActive = false;
      camera.x = beacon.x + 118;
      camera.y = beacon.y - 46;
      camera.targetX = camera.x;
      camera.targetY = camera.y;
      camera.zoom = 1.6;
      camera.targetZoom = 1.6;
      const d = root.querySelector('.rpg-drawer');
      const cards = [...d.querySelectorAll('.rpg-ask-card[data-ask-id]')];
      const card = d.querySelector('.rpg-ask-card[data-ask-id="${ASK_DECIDE}"]');
      const ta = card?.querySelector('textarea');
      if (ta) {
        ta.value = '採保守方案，上限維持本季額度。';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      }
      const cs = getComputedStyle(d);
      const cardCs = card ? getComputedStyle(card) : null;
      return {
        open: !d.hidden,
        activeDrawer: root.getRpgViewSnapshot().activeDrawer,
        title: d.querySelector('.rpg-drawer-title')?.textContent || '',
        status: d.querySelector('.rpg-ask-status')?.textContent || '',
        refresh: d.querySelector('.rpg-ask-refresh')?.textContent || '',
        cards: cards.map((c) => ({
          id: c.dataset.askId,
          who: c.querySelector('.rpg-ask-who')?.textContent || '',
          title: c.querySelector('.rpg-ask-title')?.textContent || '',
          question: c.querySelector('.rpg-ask-question')?.textContent || '',
          textareas: c.querySelectorAll('textarea').length,
          send: c.querySelector('[data-ask-send]')?.textContent || '',
        })),
        nativeSelects: d.querySelectorAll('select').length,
        radius: [cs.borderTopLeftRadius, cardCs?.borderTopLeftRadius || ''],
        borders: [cs.borderLeftWidth, cardCs?.borderTopWidth || ''],
        drawerLeft: Math.round(d.getBoundingClientRect().left),
        typed: ta?.value || '',
      };
    })()`);
    await sleep(350);
    const shotR2 = await captureShot('02-rpg-emergency-bounty-drawer-1440.png');
    check(
      'PR-R3 drawer: E at the beacon opens the hard-edged Emergency Bounty drawer with one card per ask (who, title, question, text box, explicit send button); E again, Space and Q send nothing',
      bountyOpened && drawerInspect.open && drawerInspect.activeDrawer === 'bounty'
        && drawerInspect.title.startsWith('緊急懸賞') && drawerInspect.status.startsWith('2 件等你決定') && drawerInspect.refresh === '重新整理'
        && drawerInspect.cards.length === 2
        && drawerInspect.cards.every((c) => c.who && c.title && c.question && c.textareas === 1 && c.send === '送出回覆並喚醒')
        && drawerInspect.cards.some((c) => c.id === ASK_DECIDE && c.who === 'omega' && c.question === '預算上限採保守方案還是擴張方案？')
        && drawerInspect.cards.some((c) => c.id === 'tt_task:sigma-c1-owner' && c.question === '是否同意先上線再補說明文件？')
        && drawerInspect.nativeSelects === 0
        && drawerInspect.radius.every((r) => r === '0px') && drawerInspect.borders.every((b) => b === '2px')
        && askAnswerPosts.length === postsBeforeOpen,
      JSON.stringify({ bountyOpened, drawerInspect, posts: askAnswerPosts.length - postsBeforeOpen }),
    );
    check('PR-R3 screenshot 2: saved 02-rpg-emergency-bounty-drawer-1440.png', existsSync(shotR2), shotR2);

    // The send button answers for real. The frame loop is held on the seal's third frame (the crest bloom) from
    // out here, so the screenshot shows the stamp and the toast together; then it is let go and plays out.
    const answersInDbBefore = countOwnerAnswers(srv.dbPath, srv.userHome, 'omega-c2-decide');
    await evaluate(`(() => {
      const renderer = ${rpgDbg}.renderer;
      const orig = window.requestAnimationFrame.bind(window);
      const rec = { frames: [], frozen: false, released: false, queue: [], orig };
      window.__sealHold = rec;
      window.requestAnimationFrame = (cb) => orig((ts) => {
        const f = renderer.getStats().sealStampFrame;
        if (f >= 0 && rec.frames[rec.frames.length - 1] !== f) rec.frames.push(f);
        if (f === 2 && !rec.released) {
          rec.frozen = true;
          rec.queue.push(cb);
          return;
        }
        cb(ts);
      });
      return true;
    })()`);
    const sendClicked = await evaluate(`(() => {
      const btn = document.querySelector('#rpgView .rpg-ask-card[data-ask-id="${ASK_DECIDE}"] [data-ask-send]');
      if (!btn) return false;
      btn.click();
      btn.click(); // an impatient second click must not send again
      return true;
    })()`);
    const sealHeld = await waitFor('window.__sealHold?.frozen === true', 8000);
    const sealMoment = await evaluate(`(() => {
      const root = document.querySelector('#rpgView .rpg-root');
      const { sim, renderer } = root._rpgDebug;
      const toast = root.querySelector('.rpg-toast');
      return {
        frame: renderer.getStats().sealStampFrame,
        pose: sim.player.pose,
        toast: toast && !toast.hidden ? toast.textContent : '',
        framesSoFar: window.__sealHold.frames.slice(),
      };
    })()`);
    const shotR3 = await captureShot('03-rpg-seal-stamp-vfx-1440.png');
    await evaluate(`(() => {
      const rec = window.__sealHold;
      rec.released = true;
      rec.frozen = false;
      for (const cb of rec.queue.splice(0)) rec.orig(cb);
      return true;
    })()`);
    const sealDone = await waitFor(`(() => {
      const s = document.querySelector('#rpgView .rpg-root').getRpgViewSnapshot();
      return s.renderStats.sealStampFrame === -1 && window.__sealHold.frames.includes(3);
    })()`, 6000);
    const sealFrames = await evaluate(`(() => {
      const rec = window.__sealHold;
      window.requestAnimationFrame = rec.orig;
      return rec.frames.slice();
    })()`);
    await sleep(500);
    const asksAfter = await evaluate(`(async () => (await fetch('/api/office/blocked-asks?refresh=1')).json())()`);
    const answersInDbAfter = countOwnerAnswers(srv.dbPath, srv.userHome, 'omega-c2-decide');
    const afterAnswer = await evaluate(`(() => {
      const root = document.querySelector('#rpgView .rpg-root');
      const s = root.getRpgViewSnapshot();
      const { sim } = root._rpgDebug;
      const d = root.querySelector('.rpg-drawer');
      const badge = root.querySelector('[data-rpg-tool="bounty"] .rpg-bounty-count');
      const omega = sim.heroes.get('omega');
      const mon = [...sim.monsters.values()].find((x) => x.track === 'real' && x.taskId === 'omega-c2-decide');
      return {
        badge: badge?.textContent || '',
        pending: s.beacon.pendingCount,
        alert: s.beacon.alert,
        pendingCards: [...d.querySelectorAll('.rpg-ask-card[data-ask-id]')].map((c) => c.dataset.askId),
        answeredCards: [...d.querySelectorAll('.rpg-ask-card[data-ask-answered]')].map((c) => [c.dataset.askAnswered, c.querySelector('.rpg-ask-kind')?.textContent || '']),
        omega: omega ? { awaitingAsk: omega.awaitingAsk === true, state: omega.state } : null,
        omegaMonster: mon ? mon.askPending === true : null,
        stats: s.bounty.stats,
      };
    })()`);
    let answerBody = null;
    try { answerBody = JSON.parse(askAnswerPosts[askAnswerPosts.length - 1] || 'null'); } catch { answerBody = null; }
    check(
      'PR-R3 answer + A2: the send button posts one answer (tt_task, with a request id) that the task store records, the Guild Master casts and the seal plays frames 0-1-2-3, the toast tells the truth, the card moves to answered and the count drops to 1',
      sendClicked && sealHeld && sealMoment.frame === 2 && sealMoment.pose === 'cast'
        && sealMoment.toast.startsWith('已記錄回覆：') && sealMoment.toast.includes('金庫預算上限需要拍板')
        && sealDone && sealFrames.join(',') === '0,1,2,3'
        && askAnswerPosts.length === postsBeforeOpen + 1
        && answerBody?.kind === 'tt_task' && answerBody.task_id === 'omega-c2-decide' && answerBody.ask_id === ASK_DECIDE
        && answerBody.answer_text === '採保守方案，上限維持本季額度。' && /^[A-Za-z0-9_][A-Za-z0-9_-]{7,63}$/.test(answerBody.request_id || '')
        && answersInDbBefore === 0 && answersInDbAfter === 1
        && asksAfter?.asks?.length === 1 && asksAfter.asks[0].ask_id === 'tt_task:sigma-c1-owner'
        && asksAfter.answered_recent === (asksBefore.answered_recent || 0) + 1
        && afterAnswer.badge === '1' && afterAnswer.pending === 1 && afterAnswer.alert === true
        && afterAnswer.pendingCards.join(',') === 'tt_task:sigma-c1-owner'
        && afterAnswer.answeredCards.length === 1 && afterAnswer.answeredCards[0][0] === ASK_DECIDE && afterAnswer.answeredCards[0][1] === '已回覆'
        && afterAnswer.omega?.awaitingAsk === false && afterAnswer.omega.state !== 'await_decision' && afterAnswer.omegaMonster === false
        && afterAnswer.stats.answersSent === 1 && afterAnswer.stats.answersOk === 1 && afterAnswer.stats.sealStamps === 1,
      JSON.stringify({
        sendClicked, sealHeld, sealMoment, sealDone, sealFrames, posts: askAnswerPosts.length - postsBeforeOpen, answerBody,
        answersInDbBefore, answersInDbAfter, asksAfter: asksAfter?.asks?.map((a) => a.ask_id),
        answeredRecent: [asksBefore?.answered_recent, asksAfter?.answered_recent], afterAnswer,
      }),
    );
    check('PR-R3 screenshot 3: saved 03-rpg-seal-stamp-vfx-1440.png', existsSync(shotR3), shotR3);

    // Cmd+K: the guild's verbs are in the palette, computed when it opens, and each does what it says
    const openPalette = async () => {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'k', code: 'KeyK', modifiers: 4, windowsVirtualKeyCode: 75 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'k', code: 'KeyK', modifiers: 4, windowsVirtualKeyCode: 75 });
      return waitFor("document.getElementById('palette')?.open === true", 4000);
    };
    const paletteLabels = () => evaluate(`[...document.querySelectorAll('#commands button')].map((b) => [b.textContent, b.dataset.group || ''])`);
    const runVerb = async (label) => {
      const opened = await openPalette();
      const clicked = await evaluate(`(() => {
        const btn = [...document.querySelectorAll('#commands button')].find((b) => b.textContent === ${JSON.stringify(label)});
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      await sleep(120);
      const closed = await evaluate("document.getElementById('palette')?.open === false");
      return opened && clicked && closed;
    };
    await evaluate(`${rpgDbg}.closeDrawer()`);
    const paletteOpened = await openPalette();
    const verbs = await paletteLabels();
    const guildVerbs = verbs.filter((v) => v[1] === '公會').map((v) => v[0]);
    await sleep(300);
    const shotR4 = await captureShot('04-rpg-cmdk-guild-verbs-1440.png');
    await evaluate("document.getElementById('palette').close()");
    const wantVerbs = [
      '打開緊急懸賞（1）',
      '前往 alpha 冒險者', '前往 beta 冒險者', '前往 delta 冒險者', '前往 gamma 冒險者', '前往 omega 冒險者', '前往 sigma 冒險者',
      '前往 懸賞板', '前往 緊急懸賞信標', '前往 試煉鐵砧', '前往 鑑定台', '前往 長老塔', '前往 飛空艇港',
      '開啟更衣室', '開啟技能書', '開啟魔物圖鑑', '開啟戰功榜', '全景', '切回會長',
    ];
    const camState = () => evaluate(`(() => {
      const { camera, sim } = ${rpgDbg};
      const st = sim.world.stations;
      return {
        tx: camera.targetX, ty: camera.targetY, follow: camera.followActive, zoom: camera.targetZoom,
        dock: [st.airship_dock.x, st.airship_dock.y], beacon: [st.emergency_beacon.x, st.emergency_beacon.y - 36],
        drawer: document.querySelector('#rpgView .rpg-root').getRpgViewSnapshot().activeDrawer,
        controlled: sim.controlledId,
      };
    })()`);
    const ranDock = await runVerb('前往 飛空艇港');
    const afterDock = await camState();
    const ranBounty = await runVerb('打開緊急懸賞（1）');
    const afterBounty = await camState();
    const ranGuild = await runVerb('開啟戰功榜');
    const afterGuild = await camState();
    const ranFit = await runVerb('全景');
    const afterFit = await camState();
    await evaluate(`${rpgDbg}.sim.possessHero('alpha')`);
    const ranMaster = await runVerb('切回會長');
    const afterMaster = await camState();
    check(
      'PR-R3 Cmd+K: the palette lists the guild verbs (open bounty with its live count, one per project with open tasks, six stations, four drawers, whole map, back to the Guild Master) and they work',
      paletteOpened && wantVerbs.every((label) => guildVerbs.includes(label)) && guildVerbs.length === wantVerbs.length
        && guildVerbs[0] === '打開緊急懸賞（1）'
        && ranDock && afterDock.tx === afterDock.dock[0] && afterDock.ty > afterDock.beacon[1] + 60 && afterDock.ty <= afterDock.dock[1]
        && afterDock.follow === false
        && ranBounty && afterBounty.drawer === 'bounty' && afterBounty.tx === afterBounty.beacon[0] && afterBounty.ty === afterBounty.beacon[1]
        && ranGuild && afterGuild.drawer === 'guild'
        && ranFit && afterFit.zoom < 1
        && ranMaster && afterMaster.controlled === 'player' && afterMaster.follow === true
        && askAnswerPosts.length === postsBeforeOpen + 1,
      JSON.stringify({ paletteOpened, guildVerbs, ranDock, afterDock, ranBounty, afterBounty, ranGuild, afterGuild, ranFit, afterFit, ranMaster, afterMaster }),
    );
    check('PR-R3 screenshot 4: saved 04-rpg-cmdk-guild-verbs-1440.png', existsSync(shotR4), shotR4);

    // The eighth toolbar button fits: nothing overlaps and nothing scrolls sideways at 1440 and at 1280
    await evaluate(`${rpgDbg}.closeDrawer()`);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(350);
    const layout1280 = await evaluate(layoutProbe);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(300);
    const layoutOk = (l) => l.buttons === 8 && l.rows === 1 && l.clipped === 0 && l.noHScroll
      && !l.overlapsNav && !l.overlapsPalette && !l.overlapsProfile && !l.overlapsControl;
    check(
      'PR-R3 toolbar layout: eight tools on one row, inside the viewport, overlapping nothing, no sideways scroll at 1440 and 1280',
      layoutOk(layout1440) && layoutOk(layout1280),
      JSON.stringify({ layout1440, layout1280 }),
    );

    // ------------------------------------------------------------------------
    // 7c. PR-R4: stage health bar & shield-break assist on a real task, the stage beside an open drawer, idle rate
    // ------------------------------------------------------------------------
    const BOSS_TASK = 'gamma-c3-boss';
    await evaluate(`${rpgDbg}.closeDrawer()`);
    const serverStage = await evaluate(`(async () => {
      const st = await (await fetch('/api/rpg/state')).json();
      const rec = (st.world_summary?.active_monsters || []).find((m) => m.task_id === '${BOSS_TASK}');
      return rec ? { stage_index: rec.stage_index, stage_hp_ratio: rec.stage_hp_ratio } : null;
    })()`);
    const bossAt = (extra = '') => evaluate(`(() => {
      const { sim, camera } = ${rpgDbg};
      const boss = [...sim.monsters.values()].find((m) => m.track === 'real' && m.taskId === '${BOSS_TASK}');
      if (!boss) return null;
      // the Guild Master stands beside the boss, facing it; the camera is held on the pair
      sim.player.x = boss.x + 78;
      sim.player.y = boss.y + 26;
      sim.setPlayerInput({ moveX: 0, moveY: 0, clickTarget: null, aimX: boss.x, aimY: boss.y });
      camera.followActive = false;
      camera.x = boss.x + 24;
      camera.y = boss.y - 34;
      camera.targetX = camera.x;
      camera.targetY = camera.y;
      camera.zoom = 1.6;
      camera.targetZoom = 1.6;
      ${extra}
      return {
        hp: boss.hp,
        maxHp: boss.maxHp,
        stageIndex: boss.stageIndex,
        stageHpRatio: boss.stageHpRatio,
        classifiedBy: boss.classifiedBy,
        shield: boss.shieldHp,
        maxShield: boss.maxShieldHp,
        mark: Boolean(boss.bossMark),
        marked: sim.bossMarkedTaskIds.has(boss.taskId),
        alive: boss.alive,
        lodReason: boss.lodReason,
      };
    })()`);
    // Assist posts for this boss only (a shield broken earlier in this run, on another task, sent its own)
    const bossAssistPosts = () => assistPosts.map((raw) => {
      try { return JSON.parse(raw); } catch { return null; }
    }).filter((body) => body?.task_id === BOSS_TASK);
    await evaluate(`${rpgDbg}.sim.possessHero('player')`);
    const bossBefore = await bossAt();
    // Two blows that leave the shield standing (a light one, then a heavy one that stops 12 points short of
    // breaking it): no mark, no assist sent
    const bossSoft = await bossAt(`
      sim._handleSkillHit(boss, { isPlayer: true, hpDamage: 99999, shieldDamage: 1 });
      sim._handleSkillHit(boss, { isPlayer: true, hpDamage: 99999, shieldDamage: boss.shieldHp - 12 });
    `);
    await sleep(350);
    const assistAfterSoft = bossAssistPosts().length;
    const assistResponsesBefore = rpgApiResponses.filter((r) => r.path === '/api/rpg/assist').length;
    // Real key presses until the shield is gone (bounded)
    let breakPresses = 0;
    let bossNow = bossSoft;
    while (bossNow && bossNow.shield > 0 && breakPresses < 90) {
      await sendKey('j', 'KeyJ');
      await sleep(70);
      breakPresses += 1;
      bossNow = await bossAt();
    }
    const assistSent = await (async () => {
      for (let i = 0; i < 50 && bossAssistPosts().length <= assistAfterSoft; i += 1) await sleep(100);
      for (let i = 0; i < 30 && rpgApiResponses.filter((r) => r.path === '/api/rpg/assist').length <= assistResponsesBefore; i += 1) await sleep(100);
      return bossAssistPosts().length;
    })();
    await sleep(150);
    const bossToast = await evaluate(`(() => {
      const t = document.querySelector('#rpgView .rpg-toast');
      return t && !t.hidden ? t.textContent : '';
    })()`);
    const bossBars = await evaluate(`document.querySelector('#rpgView .rpg-root').getRpgViewSnapshot().renderStats.monsterBars`);
    const shotHp = await captureShot('02-rpg-scale-and-stage-hp-1440.png');
    // More blows on the broken boss: nothing more is sent, the health still reads its stage
    for (let i = 0; i < 5; i += 1) {
      await sendKey('j', 'KeyJ');
      await sleep(70);
    }
    await sleep(400);
    const bossAfter = await bossAt();
    const assistState = await evaluate(`(async () => {
      const st = await (await fetch('/api/rpg/state')).json();
      return st.assist_marks?.['${BOSS_TASK}'] || null;
    })()`);
    const assistBody = bossAssistPosts()[0] || null;
    const assistResponses = rpgApiResponses.filter((r) => r.path === '/api/rpg/assist').slice(assistResponsesBefore);
    check(
      'PR-R4 D2-A: the real PR boss reads the stage the server reports (stage_index 3 of 0..5: three of six segments), and no blow moves it: health is never 1, never 0',
      serverStage?.stage_index === 3 && serverStage.stage_hp_ratio === 0.5
        && bossBefore?.classifiedBy === 'server' && bossBefore.stageIndex === 3 && bossBefore.stageHpRatio === 0.5
        && bossBefore.hp === Math.round(bossBefore.maxHp * 0.5) && bossBefore.hp > 1 && bossBefore.lodReason === 'c3'
        && bossSoft.hp === bossBefore.hp && bossNow.hp === bossBefore.hp && bossAfter.hp === bossBefore.hp
        && bossAfter.alive === true && bossAfter.stageIndex === 3 && bossBars >= 1,
      JSON.stringify({ serverStage, bossBefore, bossSoft, bossNow, bossAfter, bossBars }),
    );
    check(
      'PR-R4 D5-A: blows that leave the shield standing send nothing; the blow that breaks it stamps +15% and posts one /api/rpg/assist (shield_broken) that the server records; further blows send nothing more',
      bossBefore.mark === false && bossBefore.marked === false && bossBefore.shield > 20
        && bossSoft.shield === 12 && bossSoft.mark === false && bossSoft.marked === false && assistAfterSoft === 0
        && bossNow.shield === 0 && breakPresses >= 1 && breakPresses < 90 && bossNow.mark === true && bossNow.marked === true
        && assistSent === 1 && bossAssistPosts().length === 1
        && assistBody?.task_id === BOSS_TASK && assistBody.shield_broken === true
        && Number.isInteger(assistBody.combo_peak) && assistBody.combo_peak >= 0 && assistBody.combo_peak <= 999
        && assistResponses.length === 1 && assistResponses[0].status === 200
        && assistState?.shield_broken === true && assistState.bonus_pct === 15
        && bossToast.includes('護盾擊破') && bossToast.includes('+15%')
        && bossAfter.shield === 0 && bossAfter.mark === true,
      JSON.stringify({ bossBefore, bossSoft, bossNow, breakPresses, assistAfterSoft, assistSent, assistBody, assistResponses, assistState, bossToast }),
    );
    check('PR-R4 screenshot 2: saved 02-rpg-scale-and-stage-hp-1440.png', existsSync(shotHp), shotHp);

    // The stage beside an open drawer, at 1440x900 and at 1280x800: the drawer, the skill bar, the hint strip and
    // the minimap share no pixel, all lie inside the stage, the E slot and "E 互動" are whole, and the camera
    // frames the stage that is left
    const layouts = {};
    let shotLayout = '';
    for (const [vw, vh] of [[1440, 900], [1280, 800]]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile: false });
      await evaluate(`(() => {
        const { sim, camera } = ${rpgDbg};
        const beacon = sim.world.stations.emergency_beacon;
        ${rpgDbg}.closeDrawer();
        ${rpgDbg}.closeQuestPopover();
        sim.possessHero('player');
        sim.player.x = beacon.standX + 64;
        sim.player.y = beacon.standY + 14;
        sim.setPlayerInput({ moveX: 0, moveY: 0, clickTarget: null });
        camera.followActive = true;
        camera.targetZoom = 1;
        return true;
      })()`);
      await sleep(1500);
      const closed = await stageLayout();
      const byDrawer = {};
      for (const tool of ['wardrobe', 'bestiary', 'guild', 'bounty', 'skills']) {
        await clickSel(`#rpgView [data-rpg-tool="${tool}"]`);
        await waitFor("document.querySelector('#rpgView .rpg-drawer') && !document.querySelector('#rpgView .rpg-drawer').hidden");
        await sleep(tool === 'skills' ? 1700 : 350);
        byDrawer[tool] = await stageLayout();
      }
      if (vw === 1280) {
        // the full book for the picture (the custom skill left it on its own tab)
        await clickSel('#rpgView .rpg-drawer [data-rpg-skill-tab="all"]');
        await sleep(250);
        shotLayout = await captureShot('03-rpg-1280-drawer-no-overlap.png');
      }
      await evaluate(`${rpgDbg}.closeDrawer()`);
      await sleep(250);
      layouts[`${vw}x${vh}`] = { closed, ...byDrawer };
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(300);
    const layoutVerdict = (l) => ['wardrobe', 'bestiary', 'guild', 'bounty', 'skills'].every((tool) => layoutClean(l[tool]) && l[tool].activeDrawer === tool
        && l[tool].hasDrawerClass && l[tool].drawerInsetPx === l[tool].parts.drawer[2] - l[tool].parts.drawer[0])
      && l.closed.overlaps['skillBar/minimap'] === 0 && l.closed.overlaps['hint/minimap'] === 0
      && l.closed.drawerInsetPx === 0 && l.closed.hasDrawerClass === false
      && l.closed.follow && Math.abs(l.closed.actorScreenX - l.closed.freeCentreX) <= 8
      // with the skill book open the Guild Master is drawn in the middle of the stage left of the drawer
      && l.skills.follow && Math.abs(l.skills.actorScreenX - l.skills.freeCentreX) <= 8
      && l.skills.freeCentreX < l.closed.freeCentreX - 150
      && l.skills.parts.minimap[2] <= l.skills.parts.drawer[0] && l.skills.parts.skillBar[2] <= l.skills.parts.minimap[0];
    check(
      'PR-R4 P1-8: with any drawer open at 1440x900 and 1280x800 the drawer, skill bar, hint strip and minimap share 0 px, all sit inside the stage (minimap left of the drawer, E slot and "E 互動" whole), and the camera centres the Guild Master in the stage that is left',
      layoutVerdict(layouts['1440x900']) && layoutVerdict(layouts['1280x800'])
        && layouts['1280x800'].skills.viewport.join('x') === '1280x800' && layouts['1440x900'].skills.viewport.join('x') === '1440x900',
      JSON.stringify(layouts),
    );
    check('PR-R4 screenshot 3: saved 03-rpg-1280-drawer-no-overlap.png', existsSync(shotLayout), shotLayout);

    // Idle: nothing touched and nothing going on for three seconds, and the stage is drawn at 30 fps; one move
    // of the mouse and it is back at 60
    const drawnPerSecond = async () => {
      const a = await evaluate(`document.querySelector('#rpgView .rpg-root').getRpgViewSnapshot().frame.drawn`);
      await sleep(1000);
      const b = await evaluate(`document.querySelector('#rpgView .rpg-root').getRpgViewSnapshot().frame.drawn`);
      return b - a;
    };
    const frameMode = () => evaluate(`(() => {
      const f = document.querySelector('#rpgView .rpg-root').getRpgViewSnapshot().frame;
      return f.mode + '@' + f.targetFps;
    })()`);
    const wiggle = async (x) => {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: 300, button: 'none' });
    };
    await evaluate(`(() => {
      const { sim, camera } = ${rpgDbg};
      sim.possessHero('player');
      sim.setPlayerInput({ moveX: 0, moveY: 0, clickTarget: null });
      camera.followActive = true;
      return true;
    })()`);
    await wiggle(420);
    const modeActive = await frameMode();
    const fpsActive = await drawnPerSecond();
    const wentIdle = await waitFor(`document.querySelector('#rpgView .rpg-root').getRpgViewSnapshot().frame.mode === 'idle'`, 20000);
    const modeIdle = await frameMode();
    const fpsIdle = await drawnPerSecond();
    await wiggle(460);
    await sleep(60);
    const modeBack = await frameMode();
    const fpsBack = await drawnPerSecond();
    check(
      'PR-R4 idle: after three quiet seconds the stage is drawn at about 30 fps (half of the active rate); one mouse move brings 60 back at once',
      modeActive === 'active@60' && wentIdle && modeIdle === 'idle@30' && modeBack === 'active@60'
        && fpsActive >= 45 && fpsBack >= 45 && fpsIdle >= 22 && fpsIdle <= 36
        && fpsIdle <= fpsActive * 0.65 && fpsIdle <= fpsBack * 0.65,
      JSON.stringify({ modeActive, fpsActive, wentIdle, modeIdle, fpsIdle, modeBack, fpsBack }),
    );

    // ------------------------------------------------------------------------
    // PR-R5. The remaining owner question belongs to sigma. Click its actual sprite on the forecourt.
    const heroPoint = await evaluate(`(() => {
      const { sim, camera } = ${rpgDbg};
      const h = sim.heroes.get('sigma');
      const r = document.querySelector('#rpgView .rpg-canvas').getBoundingClientRect();
      camera.followActive = false;
      camera.zoom = camera.targetZoom = 1.22;
      camera.x = camera.targetX = 1050;
      camera.y = camera.targetY = 900;
      return { x: r.left + r.width / 2 + (h.x - camera.x) * camera.zoom,
        y: r.top + r.height / 2 + (h.y - 33 - camera.y) * camera.zoom };
    })()`);
    await sleep(150);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', { type, ...heroPoint, button: 'left', clickCount: 1 });
    }
    const scrollSel = '#rpgView .rpg-drawer:not([hidden]) [data-rpg-project="sigma"]';
    const scrollReady = await waitFor(`!!document.querySelector('${scrollSel} [data-ask-id="tt_task:sigma-c1-owner"]')`, 3500);
    const scrollInfo = await evaluate(`(() => {
      const d = document.querySelector('#rpgView .rpg-drawer');
      return { title: d.querySelector('.rpg-drawer-title').textContent, noWalk: ${rpgDbg}.sim.playerInput.clickTarget === null,
        clean: !document.querySelector('.rpg-control-select') && document.querySelector('.rpg-possession').hidden,
        radius: getComputedStyle(d).borderRadius, border: getComputedStyle(d).borderLeftWidth };
    })()`);
    check('PR-R5 clicking an adventurer opens its project scroll and pending question without moving',
      scrollReady && scrollInfo.title === '專案捲軸' && scrollInfo.noWalk && scrollInfo.clean
        && scrollInfo.radius === '0px' && scrollInfo.border === '2px', JSON.stringify({ heroPoint, scrollInfo }));
    await captureShot('02-rpg-project-scroll-drawer-1440.png');
    await clickSel(scrollSel + ' [data-rpg-task="sigma-c1-owner"]');
    const detailOpen = await waitFor(`document.querySelector('#drawer').open && new URLSearchParams(location.search).get('task') === 'sigma-c1-owner'
      && document.getElementById('key').textContent.includes('sigma-c1-owner')`, 4000);
    check('PR-R5 project task opens the global task dialog with the matching route', detailOpen);
    await clickSel('#close');
    await waitFor("!document.querySelector('#drawer').open");
    await evaluate(`(() => {
      const d = document.querySelector('${scrollSel}');
      const input = d.querySelector('.rpg-brief-text');
      input.value = '補上新手任務說明文件\\n確認公會導覽連結';
      input.dispatchEvent(new Event('input'));
      d.querySelectorAll('.rpg-chip-btn')[1].click();
    })()`);
    const noImplicitSend = briefPosts.length === 0;
    await clickSel(scrollSel + ' .rpg-brief-send');
    const sent = await waitFor(`document.querySelector('.rpg-toast').textContent.includes('已建立任務排隊')
      && document.querySelectorAll('${scrollSel} [data-rpg-task]').length === 2
      && document.querySelector('${scrollSel} .rpg-brief-text').value === ''`, 6000);
    const classified = sent && await waitFor(`(() => {
      const { sim } = ${rpgDbg};
      const rows = [...document.querySelectorAll('${scrollSel} [data-rpg-task]')];
      return rows.length === 2 && rows.every(row => {
        const monster = sim.monsters.get(sim.realTaskToMonsterId.get(row.dataset.rpgTask));
        return monster?.classifiedBy === 'server' && row.querySelector('.rpg-tier-badge').textContent === 'T' + monster.tier;
      });
    })()`, 3500);
    await captureShot('03-rpg-project-bottalk-sent-1440.png');
    const firstBrief = JSON.parse(briefPosts[0] || '{}');
    const replay = sent && await evaluate(`(async () => {
      const res = await fetch('/api/office/bot-talk', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': document.querySelector('meta[name=csrf]').content },
        body: ${JSON.stringify(briefPosts[0])},
      });
      const body = await res.json();
      const rows = (await (await fetch('/api/tasks')).json()).tasks.filter(t => t.project === 'sigma' && t.title === ${JSON.stringify(firstBrief.message)});
      const row = [...document.querySelectorAll('${scrollSel} [data-rpg-task]')].find(n => n.dataset.rpgTask === body.task_id);
      return { status: res.status, replayed: body.replayed, mode: body.relay.mode, count: rows.length,
        match: rows[0]?.id === body.task_id && row?.textContent.includes(rows[0].title) && document.querySelector('.rpg-toast').textContent.includes(body.task_id) };
    })()`);
    check('PR-R5 explicit multiline briefing creates one task, HTTP 201 then HTTP 200 replayed with the same UUID',
      noImplicitSend && sent && classified && firstBrief.project === 'sigma' && firstBrief.priority === 2 && firstBrief.message === '補上新手任務說明文件 ／ 確認公會導覽連結'
        && /^[a-f0-9-]{36}$/.test(firstBrief.request_id) && briefStatuses.join(',') === '201,200'
        && replay.status === 200 && replay.replayed && replay.mode === 'none' && replay.count === 1 && replay.match,
      JSON.stringify({ firstBrief, briefStatuses, replay, classified }));
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await clickSel(scrollSel + ' .rpg-possess');
    await waitFor("document.querySelector('.rpg-toast').hidden", 6000);
    await sleep(500);
    const possession = await evaluate(`(() => {
      const b = document.querySelector('.rpg-possession');
      const r = b.getBoundingClientRect();
      return { id: ${rpgDbg}.sim.controlledId, text: b.textContent, clear: r.width > 0 && r.left >= document.querySelector('.rpg-hud-profile').getBoundingClientRect().right
        && r.right <= document.querySelector('.rpg-drawer').getBoundingClientRect().left && r.top >= document.querySelector('.rpg-hud-tools').getBoundingClientRect().bottom };
    })()`);
    const projectLayout = await stageLayout();
    await captureShot('04-rpg-possessed-badge-1280.png');
    await clickSel('#rpgView .rpg-possession');
    const back = await evaluate(`${rpgDbg}.sim.controlledId === 'player' && document.querySelector('.rpg-possession').hidden`);
    check('PR-R5 possession badge and project drawer fit at 1280, one click returns control to the master',
      possession.id === 'sigma' && possession.text === '附身：sigma｜切回會長' && possession.clear && back && layoutClean(projectLayout),
      JSON.stringify({ possession, back, projectLayout }));
    await clickSel(scrollSel + ' .rpg-possess');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const beforeLeave = await evaluate(`(() => {
      const { sim, camera } = ${rpgDbg};
      camera.zoom = camera.targetZoom = 1.35;
      camera.followActive = false;
      const a = sim.getControlledActor();
      return [sim.controlledId, a.x, a.y, camera.zoom, camera.followActive];
    })()`);
    check('PR-R5 the RPG page loads its shared leaf and zero Office modules before visiting Office',
      requests.some(u => u.endsWith('/static/rpg/shared-command-defs.js')) && !requests.some(u => u.includes('/office/office-sim.js'))
        && officeModuleResponses.size === 0, JSON.stringify([...officeModuleResponses]));

    // 8. Clean View Switching: ?view=rpg -> ?view=office -> ?view=rpg
    // ------------------------------------------------------------------------
    await clickSel('#navOffice');
    const switchedToOffice = await waitFor(`(() => {
      return location.search === '?view=office'
        && !document.getElementById('officeView').hidden
        && document.getElementById('rpgView').hidden
        && !document.querySelector('#rpgView .rpg-root')
        && !!document.querySelector('#officeView .of-root');
    })()`, 8000);
    await sleep(250);
    // Leaving the guild hands the palette back: none of its verbs are offered in the office
    const guildVerbCount = async () => {
      await clickSel('#command');
      await waitFor("document.getElementById('palette')?.open === true", 4000);
      const n = await evaluate(`[...document.querySelectorAll('#commands button')].filter((b) => b.dataset.group === '公會').length`);
      await evaluate("document.getElementById('palette').close()");
      return n;
    };
    const guildVerbsInOffice = await guildVerbCount();

    await clickSel('#navRpg');
    const switchedBackToRpg = await waitFor(`(() => {
      const root = document.querySelector('#rpgView .rpg-root');
      return location.search === '?view=rpg'
        && !document.getElementById('rpgView').hidden
        && document.getElementById('officeView').hidden
        && !document.querySelector('#officeView .of-root')
        && !!root && root.getRpgViewSnapshot?.()?.mounted === true;
    })()`, 8000);
    await waitFor(`${rpgDbg}.sim.controlledId === 'sigma'`, 5000);
    const afterReturn = await evaluate(`(() => {
      const { sim, camera } = ${rpgDbg};
      const a = sim.getControlledActor();
      return [sim.controlledId, a.x, a.y, camera.zoom, camera.followActive];
    })()`);
    check('PR-R5 returning consumes scene memory once and restores the possessed actor, position, zoom and follow',
      beforeLeave[0] === 'sigma' && JSON.stringify(afterReturn) === JSON.stringify(beforeLeave)
        && await evaluate("sessionStorage.getItem('tt.rpg.scene.v1') === null"), JSON.stringify({ beforeLeave, afterReturn }));
    const guildVerbsBackInRpg = switchedBackToRpg ? await guildVerbCount() : -1;
    check(
      'view switching hygiene: ?view=rpg -> ?view=office -> ?view=rpg mounts/unmounts cleanly with 0 leaks (guild palette verbs cleared in the office, back in the guild)',
      switchedToOffice && switchedBackToRpg && guildVerbsInOffice === 0 && guildVerbsBackInRpg >= 17,
      JSON.stringify({ switchedToOffice, switchedBackToRpg, guildVerbsInOffice, guildVerbsBackInRpg }),
    );

    // ------------------------------------------------------------------------
    // Carry the project from the task list. A valid project takes priority over a different saved actor.
    await cdp.send('Page.navigate', { url: `${srv.url}?view=list&project=alpha` });
    const listReady = await waitFor("location.search.includes('project=alpha') && !!document.querySelector('#navRpg')?.onclick && !document.querySelector('.rpg-root')", 6000);
    await evaluate(`sessionStorage.setItem('tt.rpg.scene.v1', JSON.stringify({
      x: ${beforeLeave[1]}, y: ${beforeLeave[2]}, zoom: 1.8, follow: true, possessedProjectId: 'sigma'
    }))`);
    await clickSel('#navRpg');
    const focused = await waitFor(`(() => {
      const dbg = document.querySelector('#rpgView .rpg-root')?._rpgDebug;
      return dbg?.sim.heroes.has('alpha') && new URLSearchParams(location.search).get('project') === 'alpha'
        && !dbg.camera.followActive && dbg.sim.controlledId === 'player' && dbg.camera.zoom !== 1.8
        && !sessionStorage.getItem('tt.rpg.scene.v1');
    })()`, 7000);
    check('PR-R5 a project carried from the task list focuses the adventurer ahead of saved possession', listReady && focused);

    // ------------------------------------------------------------------------
    // 8b. PR-R4: a second sandbox server with the dense seed (68 open tasks in 14 projects)
    // ------------------------------------------------------------------------
    denseSrv = await startSeededServer(join(sandbox, 'dense'), { dense: true });
    await cdp.send('Page.navigate', { url: `${denseSrv.url}?view=rpg` });
    const denseMounted = await waitFor(`(() => {
      const root = document.querySelector('#rpgView .rpg-root');
      const s = root?.getRpgViewSnapshot?.();
      if (!s || !s.mounted || s.assets?.ready !== true || s.lod?.realTasks !== 68) return false;
      const sim = root._rpgDebug.sim;
      return [...sim.monsters.values()].filter((m) => m.track === 'real').every((m) => m.classifiedBy === 'server')
        && sim.bountyScrolls.length === 0;
    })()`, 30000);
    await clickSel('#rpgView [data-rpg-tool="fit"]');
    await sleep(1800);
    const denseProbe = `(() => {
      const root = document.querySelector('#rpgView .rpg-root');
      const s = root.getRpgViewSnapshot();
      const { sim } = root._rpgDebug;
      const real = [...sim.monsters.values()].filter((m) => m.track === 'real' && m.alive);
      const banners = [...sim.banners.values()];
      let minGap = Infinity;
      for (let i = 0; i < banners.length; i += 1) {
        for (let j = i + 1; j < banners.length; j += 1) minGap = Math.min(minGap, Math.hypot(banners[i].x - banners[j].x, banners[i].y - banners[j].y));
      }
      const projects = [...new Set(real.map((m) => m.projectId))];
      const special = (m) => m.askPending || m.awaitingDecision || m.affixes.includes('cursed') || m.affixes.includes('enraged') || m.riskTier === 'C3';
      return {
        lod: s.lod,
        heroes: s.heroesCount,
        bannersCount: s.bannersCount,
        bannersDrawn: s.renderStats.bannersDrawn,
        bannerTintBuilds: s.renderStats.bannerTintBuilds,
        persistentTitles: s.renderStats.persistentTitles,
        transientTitles: s.renderStats.transientTitles,
        monsterBars: s.renderStats.monsterBars,
        monstersCount: s.monstersCount,
        wild: [...sim.monsters.values()].filter((m) => m.track === 'wild' && m.alive).length,
        projects: projects.length,
        projectsWithIndividual: projects.filter((p) => real.some((m) => m.projectId === p && !m.aggregated)).length,
        // the whitelist, checked on the live records: every special task is an individual, every banner task is ordinary
        specialAggregated: real.filter((m) => m.aggregated && special(m)).map((m) => m.taskId),
        ordinaryIndividuals: real.filter((m) => !m.aggregated && !special(m) && m.lodReason !== 'lead').map((m) => m.taskId),
        leadsPerProject: Math.max(0, ...projects.map((p) => real.filter((m) => m.projectId === p && m.lodReason === 'lead').length)),
        bannerTaskSum: banners.reduce((n, b) => n + b.count, 0),
        bannerColors: new Set(banners.map((b) => b.projectId + b.color)).size,
        bannerProjects: new Set(banners.map((b) => b.projectId)).size,
        minBannerGap: Math.round(minGap),
        zoom: Number(root._rpgDebug.camera.zoom.toFixed(3)),
        nativeSelects: document.querySelectorAll('#rpgView select').length,
      };
    })()`;
    const dense = await evaluate(denseProbe);
    await sleep(1000);
    const denseLater = await evaluate(denseProbe);
    await captureShot('01-rpg-clean-hud-no-dropdown-1440.png');
    const shotDense = await captureShot('01-rpg-dense-lod-banners-1440.png');
    check(
      'PR-R4 D4-A (dense seed): 68 open tasks in 14 projects show at most 20 persistent titles; only decision / CI-fail / stalled / C3 / one lead per project stand as individuals, the rest are counted on tinted project banners that are drawn, apart, and tinted once',
      denseMounted && dense.lod.realTasks === 68 && dense.lod.individuals + dense.lod.aggregated === 68
        && dense.persistentTitles > 0 && dense.persistentTitles <= 20 && dense.transientTitles === 0
        && dense.projects === 14 && dense.projectsWithIndividual === 14 && dense.heroes === 14
        && dense.specialAggregated.length === 0 && dense.ordinaryIndividuals.length === 0 && dense.leadsPerProject <= 1
        && dense.lod.aggregated >= 20 && dense.bannerTaskSum === dense.lod.aggregated
        && dense.bannersCount >= 10 && dense.bannersCount <= 14 && dense.bannerProjects === dense.bannersCount && dense.bannersCount === dense.lod.banners && dense.bannersDrawn === dense.bannersCount
        && dense.bannerColors === dense.bannerProjects && dense.minBannerGap >= 40
        && dense.monstersCount === dense.lod.individuals + dense.wild && dense.monsterBars >= dense.lod.individuals
        && dense.bannerTintBuilds >= 1 && dense.bannerTintBuilds <= 16 && denseLater.bannerTintBuilds === dense.bannerTintBuilds
        && denseLater.persistentTitles <= 20 && dense.nativeSelects === 0,
      JSON.stringify({ denseMounted, dense, laterTitles: denseLater.persistentTitles, laterTintBuilds: denseLater.bannerTintBuilds }),
    );
    check('PR-R4 screenshot 1: saved 01-rpg-dense-lod-banners-1440.png', existsSync(shotDense), shotDense);

    // A banner under the cursor opens its card; a click unrolls the project's tasks; a task row opens the task
    const bannerList = await evaluate(`(() => {
      const { sim } = ${rpgDbg};
      return [...sim.banners.values()].sort((a, b) => b.count - a.count)
        .map((b) => ({ id: b.id, projectId: b.projectId, count: b.count, x: b.x, y: b.y, tasks: b.tasks.map((t) => String(t.taskId)) }));
    })()`);
    let bannerHover = null;
    for (const b of bannerList.slice(0, 8)) {
      const pt = await evaluate(`(() => {
        const { camera } = ${rpgDbg};
        camera.followActive = false;
        camera.x = ${b.x};
        camera.y = ${b.y} - 40;
        camera.targetX = camera.x;
        camera.targetY = camera.y;
        camera.zoom = 1.4;
        camera.targetZoom = 1.4;
        const r = document.querySelector('#rpgView .rpg-canvas').getBoundingClientRect();
        // the middle of the cloth, a little above the count
        return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5 + (${b.y} - 74 - camera.y) * 1.4 };
      })()`);
      await sleep(200);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x + 3, y: pt.y + 3, button: 'none' });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none' });
      const shown = await waitFor(`(() => {
        const c = document.querySelector('#rpgView .rpg-hover-card');
        return !!c && !c.hidden && c.textContent.includes('專案戰旗');
      })()`, 1500);
      if (!shown) continue;
      const card = await evaluate(`(() => {
        const c = document.querySelector('#rpgView .rpg-hover-card');
        return { text: c.textContent, rows: c.querySelectorAll('.rpg-hc-row').length };
      })()`);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
      const popped = await waitFor(`(() => {
        const p = document.querySelector('#rpgView .rpg-drawer');
        return !!p && !p.hidden && p.querySelectorAll('[data-rpg-task]').length > 0;
      })()`, 2500);
      const pop = popped ? await evaluate(`(() => {
        const p = document.querySelector('#rpgView .rpg-drawer');
        return {
          project: p.querySelector('[data-rpg-project]')?.dataset.rpgProject,
          title: p.querySelector('.rpg-drawer-title')?.textContent || '',
          rows: [...p.querySelectorAll('[data-rpg-task]')].map((r) => r.dataset.rpgTask),
        };
      })()`) : null;
      bannerHover = { banner: b, card, popped, pop };
      break;
    }
    let bannerTaskOpened = false;
    if (bannerHover?.pop?.rows?.length) {
      await clickSel('#rpgView .rpg-drawer [data-rpg-task]');
      bannerTaskOpened = await waitFor(`document.getElementById('drawer')?.open === true && document.getElementById('key')?.textContent?.includes(${JSON.stringify(bannerHover.pop.rows[0])})`, 5000);
      if (bannerTaskOpened) {
        await clickSel('#close');
        await waitFor("document.getElementById('drawer')?.open === false");
      }
    }
    check(
      'PR-R4 banner: the cursor over a banner shows its card (project, xN, its first tasks), a click unrolls every task counted on it, and a task row opens that task',
      Boolean(bannerHover) && bannerHover.card.text.includes(`${bannerHover.banner.projectId} 專案戰旗`)
        && bannerHover.card.text.includes(`\u00d7${bannerHover.banner.count}`)
        && bannerHover.card.rows === Math.min(4, bannerHover.banner.count)
        && bannerHover.popped && bannerHover.pop.title === '專案捲軸' && bannerHover.pop.project === bannerHover.banner.projectId
        && bannerHover.banner.tasks.every(id => bannerHover.pop.rows.includes(id)) && bannerHover.pop.rows.length > bannerHover.banner.count
        && bannerTaskOpened,
      JSON.stringify({ bannerHover, bannerTaskOpened, banners: bannerList.length }),
    );

    // ------------------------------------------------------------------------
    // 9. Zero console/page errors, zero failed requests, zero external URLs
    // ------------------------------------------------------------------------
    const externalRequests = requests.filter((u) => {
      if (u.startsWith('about:') || u.startsWith('data:') || u.startsWith('blob:')) return false;
      try {
        const parsed = new URL(u);
        return parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost';
      } catch {
        return true;
      }
    });
    check(
      'runtime hygiene: zero console/page errors, zero >=400 responses, zero external network requests',
      errors.length === 0 && failedResponses.length === 0 && externalRequests.length === 0,
      JSON.stringify({ errors, failedResponses, externalRequests }),
    );

    ws.close();
  } finally {
    try { chrome.kill('SIGTERM'); } catch {}
    try { srv.proc.kill('SIGTERM'); } catch {}
    try { denseSrv?.proc.kill('SIGTERM'); } catch {}
    await sleep(200);
    try { rmSync(sandbox, { recursive: true, force: true }); } catch {}
  }

  let passed = 0;
  let failed = 0;
  for (const r of results) {
    const icon = r.ok ? 'PASS' : 'FAIL';
    console.log(`[${icon}] ${r.name}${r.ok ? '' : ' :: ' + r.detail}`);
    if (r.ok) passed += 1;
    else failed += 1;
  }
  console.log(`\nSummary: ${passed}/${results.length} passed, ${failed} failed (shots: ${SHOTS_DIR})`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
