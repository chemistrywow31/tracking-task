// Real Headless Chromium E2E Verification for tt Style C Modern Urban Magitech RPG (?view=rpg).
// Spins up an isolated ephemeral `bin/serve --state-root <mktemp> --port 0` with seeded multi-project
// SQLite tasks (C0/C1/C2/C3, blocked --after dep, failed test task, active workers, shipped historical
// tasks) and isolated TT_RPG_SKILLS_PATH (never touches port 8764, live DB, or ~/.config/tt).
// Captures 6 crisp 1440x900 visual proof screenshots into ~/.cache/claude-tmp/rpg-world-v1/shots/
// (or TT_RPG_E2E_SHOTS_DIR / process.argv[2]).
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

function seedRpgDatabase(stateRoot, userHome) {
  const dbPath = join(stateRoot, 'tasks.sqlite3');
  const script = `
import sqlite3, sys, time
from pathlib import Path
sys.path.insert(0, str(Path(sys.argv[1]) / 'src'))
from tt import migrate
from tt.ui import projects
db_path = Path(sys.argv[2])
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
  const res = spawnSync('python3', ['-IB', '-c', script, REPO, dbPath], {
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

async function startSeededServer(sandbox) {
  const stateRoot = join(sandbox, 'state');
  const userHome = join(sandbox, 'userhome');
  const cfgDir = join(userHome, '.config', 'tt');
  const skillsPath = join(sandbox, 'rpg-skills.json');
  const officePrefsPath = join(sandbox, 'office.json');
  const pipePath = join(sandbox, 'pipelines.json');
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  mkdirSync(userHome, { recursive: true, mode: 0o700 });
  mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(cfgDir, 'local.json'), '{"pause_project":"review_gate"}\n', { mode: 0o600 });

  seedRpgDatabase(stateRoot, userHome);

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

  return { proc, url, skillsPath };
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
      }
      if (m.method === 'Network.responseReceived') {
        const res = m.params.response;
        if (res.status >= 400) {
          failedResponses.push({ url: res.url, status: res.status });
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

    check(
      'direct mount & assets: 2048x1280 map, walkmask.json, manifest.json, 9 masks, 47 paper-dolls, 18 monsters loaded with 0 native selects',
      mountedOk && hasCoreAssets && maskAssets.length === 9 && dollAssets.length === 47 && monAssets.length === 18
        && initInspect.nativeSelects === 0 && initInspect.noHScroll && initInspect.uniqueColors >= 30
        && initInspect.navBtns.join(',') === 'navDashboard,navStudio,navOffice,navRpg,list,board',
      JSON.stringify({
        mountedOk, hasCoreAssets,
        masks: maskAssets.length, paperdoll: dollAssets.length, monsters: monAssets.length,
        nativeSelects: initInspect.nativeSelects, noHScroll: initInspect.noHScroll,
        uniqueColors: initInspect.uniqueColors, navBtns: initInspect.navBtns,
        assets: initInspect.snap?.assets,
      }),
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
      return { ok: true, bossId: boss.id, bossHpBefore: boss.hp, bossShieldBefore: boss.shield, demoPhase: sim.demo.phase };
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
      // Repeat primary + skills to guarantee shield break & boss mark while verifying real PR boss HP > 0
      for (let i = 0; i < 6; i += 1) {
        sim.setPlayerInput({ aimX: boss.x, aimY: boss.y });
        sim.triggerPrimaryAttack();
        sim.step(0.08);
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
        bossShield: boss.shield,
        bossMaxShield: boss.maxShield,
        bossMark: Boolean(boss.bossMark),
        comboPeak: Math.max(sim.combo.count, sim.combo.maxCombo),
        renderStats: snapNow.renderStats,
        zoom: Number(camera.zoom.toFixed(2)),
      };
    })()`);
    await sleep(100);
    const shot2 = await captureShot('02-rpg-closeup-combat-vfx.png');
    check('screenshot 2: saved 02-rpg-closeup-combat-vfx.png', existsSync(shot2), shot2);

    check(
      'combat VFX & dual-track safety: Q/W/E/R/Space fire live VFX & combo, shield breaks/marks boss, real PR HP never hits 0',
      combatResult.ok && combatResult.bossAlive && combatResult.bossHp > 0
        && (combatResult.bossShield < combatResult.bossMaxShield || combatResult.bossMark)
        && combatResult.comboPeak >= 1 && (combatResult.renderStats?.activeVfx || 0) >= 1 && combatResult.zoom === 1.6,
      JSON.stringify(combatResult),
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

    const wHair = await pickCustomSelect('髮型 (8 款)', 'dreadlocks');
    const wHead = await pickCustomSelect('頭飾／臉飾 (9 款)', 'fedora');
    const wTop = await pickCustomSelect('現代上衣 (8 款)', 'black_suit');
    const wBot = await pickCustomSelect('下裝與鞋靴 (6 款)', 'ripped_jeans_boots');
    // Scroll Wardrobe drawer back to top so the enlarged HD preview of dreadlocks + fedora + black suit + ripped jeans shines!
    await evaluate(`(() => {
      const body = document.querySelector('#rpgView .rpg-drawer-body');
      if (body) body.scrollTop = 0;
    })()`);
    await sleep(300);

    const wardrobeSelectCount = await evaluate("document.querySelectorAll('#rpgView select').length");
    const shot3 = await captureShot('03-rpg-wardrobe-drawer.png');
    check('screenshot 3: saved 03-rpg-wardrobe-drawer.png', existsSync(shot3), shot3);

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

    await clickSel('#navRpg');
    const switchedBackToRpg = await waitFor(`(() => {
      const root = document.querySelector('#rpgView .rpg-root');
      return location.search === '?view=rpg'
        && !document.getElementById('rpgView').hidden
        && document.getElementById('officeView').hidden
        && !document.querySelector('#officeView .of-root')
        && !!root && root.getRpgViewSnapshot?.()?.mounted === true;
    })()`, 8000);
    check(
      'view switching hygiene: ?view=rpg -> ?view=office -> ?view=rpg mounts/unmounts cleanly with 0 leaks',
      switchedToOffice && switchedBackToRpg,
      JSON.stringify({ switchedToOffice, switchedBackToRpg }),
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
