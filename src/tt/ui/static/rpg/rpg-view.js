// Full Interactive Style C Modern Urban Magitech HD-2D RPG View (?view=rpg) for tt.
// Pure native ES Module: strict DOM APIs + textContent only, zero custom-HTML injection,
// zero native select controls, zero external URLs, zero Unicode So emoji.

import {
  WORLD_W,
  WORLD_H,
  getStation,
  loadWalkmaskData,
} from './rpg-world.js';
import {
  MODERN_CLASSES,
  MONSTER_AFFIXES,
  getClassMeta,
  getRankForClass,
  levelFromTotalXp,
} from './rpg-progression.js';
import { normalizePaperdoll } from './rpg-paperdoll.js';
import { createRpgSim } from './rpg-sim.js';
import {
  DEFAULT_ASSET_BASE,
  createCameraState,
  createRpgRenderer,
  fitWorldCamera,
  minimapPointToWorld,
  panCameraBy,
  screenToWorld,
  stageSegmentsLeft,
  stepCamera,
  zoomCameraAt,
} from './rpg-render.js';
import { createRpgAudio } from './rpg-audio.js';
import {
  HABITAT_LABELS,
  createRpgDrawers,
  createRpgSelect,
  createSelectManager,
  el,
  makeIcon,
} from './rpg-drawers.js';
import { canStandAt } from './rpg-physics.js';
import { createRpgCommand, GUILD_STAGE_LABELS } from './rpg-command.js';

export { createRpgSelect };

const DRAG_THRESHOLD_PX = 6;
const MINIMAP_W = 224;
const MINIMAP_H = 140;

const SLOT_ORDER = Object.freeze(['primary', 'Q', 'W', 'E', 'R', 'Space']);

// ---------------------------------------------------------------- Keyboard table (one table for every view)
// The site-wide rules, shared with app.js and the office: E inspects / interacts, F shows the whole map, Space only
// reads (camera back on the hero, never a write), `/` searches and N opens a new draft (both handled by app.js).
// Guild skills therefore live on Q, R and the digits 1-4, the dash on Shift, and W is movement and nothing else.
// The slot ids (Q / W / E / R / Space) are the saved loadout keys and stay as they are: only the keys that fire
// them moved. Keyed by KeyboardEvent.code so the table holds under any layout or input method.
export const RPG_MOVE_CODES = Object.freeze(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
export const RPG_CAST_CODES = Object.freeze({
  Digit1: 'Q',
  Digit2: 'W',
  Digit3: 'E',
  Digit4: 'R',
  KeyQ: 'Q',
  KeyR: 'R',
  ShiftLeft: 'Space',
  ShiftRight: 'Space',
});
// What the skill bar and the skill book print for each slot
export const RPG_SLOT_KEYCAPS = Object.freeze({ primary: 'LMB', Q: 'Q/1', W: '2', E: '3', R: 'R/4', Space: 'Shift' });
export const RPG_HINT_TEXT = 'WASD / Click 移動 · 拖曳平移 · 滾輪縮放 · LMB 連斬 · Q R 1–4 技能 · Shift 閃步 · E 互動 · F 全景 · Space 跟隨';

// What one keydown means in the guild. Ctrl / Cmd / Alt combinations belong to the browser and the OS (Cmd+R,
// Cmd+Tab, Alt+arrow...) and never move the hero or fire a skill.
export function resolveRpgKeyAction(ev) {
  const none = { type: 'none' };
  if (!ev || ev.ctrlKey || ev.metaKey || ev.altKey) return none;
  const code = String(ev.code || '');
  if (code === 'Escape') return { type: 'escape' };
  if (RPG_MOVE_CODES.includes(code)) return { type: 'move', code };
  if (Object.prototype.hasOwnProperty.call(RPG_CAST_CODES, code)) return { type: 'cast', slot: RPG_CAST_CODES[code] };
  if (code === 'KeyE') return { type: 'interact' };
  if (code === 'KeyF') return { type: 'fit' };
  if (code === 'Space') return { type: 'follow' };
  if (code === 'KeyJ') return { type: 'attack' };
  return none;
}

// Movement input from the set of held key codes
export function movementFromKeys(keysDown) {
  const has = (code) => Boolean(keysDown && keysDown.has(code));
  let moveX = 0;
  let moveY = 0;
  if (has('KeyA') || has('ArrowLeft')) moveX -= 1;
  if (has('KeyD') || has('ArrowRight')) moveX += 1;
  if (has('KeyW') || has('ArrowUp')) moveY -= 1;
  if (has('KeyS') || has('ArrowDown')) moveY += 1;
  return { moveX, moveY };
}

// Held keys of one mounted view. `releaseAll` is what a window blur or a hidden tab calls: the keyup of a key held
// while the window lost focus (Cmd+Tab on macOS) never arrives, and the hero would keep walking without it.
export function createKeyState(onChange = () => {}) {
  const down = new Set();
  return {
    down,
    press(code) {
      if (down.has(code)) return false;
      down.add(code);
      onChange(movementFromKeys(down));
      return true;
    },
    release(code) {
      if (!down.delete(code)) return false;
      onChange(movementFromKeys(down));
      return true;
    },
    releaseAll() {
      if (down.size === 0) return false;
      down.clear();
      onChange(movementFromKeys(down));
      return true;
    },
  };
}

// ---------------------------------------------------------------- Shift dash (decision D1-B)
// Shift is also half of other people's chords: Shift+/ opens the command palette, Shift+Tab moves focus. So:
//   - a movement key is held  -> Shift dashes at once, on keydown (a fight never waits for a key release);
//   - standing still          -> Shift is only remembered, and dashes when it comes back up, provided no other key
//                                went down in between. Shift+/ and Shift+Tab therefore never move the hero.
export const RPG_DASH_CODES = Object.freeze(['ShiftLeft', 'ShiftRight']);

export function createDashGate() {
  let pending = false;
  return {
    isPending: () => pending,
    // Shift went down. Returns true when the dash fires right now.
    shiftDown(moving) {
      pending = !moving;
      return Boolean(moving);
    },
    // Another key went down while Shift is held: a chord, not a dash
    otherKeyDown() {
      pending = false;
    },
    // Shift came back up. Returns true when it was a clean tap.
    shiftUp() {
      const fire = pending;
      pending = false;
      return fire;
    },
    cancel() {
      pending = false;
    },
  };
}

// /api/rpg/wild-kill accepts combo 1..99 and answers 400 to anything else. A combo kept alive on a real boss
// (which never dies) climbs without limit, so the number sent is clamped; the kill itself is always recorded.
export function clampWildKillCombo(count) {
  const n = Math.floor(Number(count));
  return Math.max(1, Math.min(99, Number.isFinite(n) ? n : 1));
}

// One id per wild kill, sent as `request_id`: the server posts the kill under it, so sending the same kill again
// (after a 503) is answered `replayed` and never pays twice. A UUID, or the same shape where crypto is missing:
// the request scanner lets a UUID through, and may take any other long id for a secret.
export function newRequestId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const hex = (n) => {
    let out = '';
    for (let i = 0; i < n; i += 1) out += Math.floor(Math.random() * 16).toString(16);
    return out;
  };
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${'89ab'[Math.floor(Math.random() * 4)]}${hex(3)}-${hex(12)}`;
}

// A write the server turned away because the database was busy (503 + Retry-After): safe to send again
export function isBusyApiResult(res) {
  return Boolean(res) && res.ok === false && (res.status === 503 || res.code === 'busy');
}

export const WILD_KILL_MAX_RETRIES = 2;
const WILD_KILL_RETRY_BASE_MS = 600;
const WILD_KILL_RETRY_CAP_MS = 3000;

// How long to wait before re-sending a busy wild kill: the server's Retry-After where the caller could read it
// (the host's api() only hands over the JSON body), a short fixed step otherwise; a little longer each time.
export function wildKillRetryDelayMs(res, attempt) {
  const hinted = Number(res?.retryAfterSec);
  const base = Number.isFinite(hinted) && hinted > 0 ? hinted * 1000 : WILD_KILL_RETRY_BASE_MS;
  return Math.min(WILD_KILL_RETRY_CAP_MS, base * (Math.max(0, attempt) + 1));
}

// Everything in the task feed that the server's classification depends on. While this string is unchanged the
// classifications already fetched still describe the feed, and /api/rpg/state is not asked again.
export function taskClassificationSignature(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const parts = [];
  for (let i = 0; i < list.length; i += 1) {
    const t = list[i];
    if (!t || typeof t !== 'object') continue;
    parts.push([
      t.id, t.state, t.priority, t.complexity, t.stage, t.live_stage, t.live_state, t.pr_ci, t.wait_for, t.segment,
      Array.isArray(t.unmet_deps) ? t.unmet_deps.length : '', t.title, t.last_action,
    ].join('\u0001'));
  }
  return parts.join('\u0002');
}

const STATE_REFRESH_DEBOUNCE_MS = 350;

// /api/rpg/assist takes combo_peak 0..999; the same unbounded combo, the same 400 without this
export function clampAssistComboPeak(count) {
  const n = Math.floor(Number(count));
  return Math.max(1, Math.min(999, Number.isFinite(n) ? n : 1));
}

// "class · rank title" for the HUD. For some classes the first rank is named after the class itself
// (the tier-1 Rune Gentleman): say it once.
export function formatHudRankLine(classNameZh, rankTitleZh) {
  const cls = String(classNameZh || '').trim();
  const rank = String(rankTitleZh || '').trim();
  if (!rank || rank === cls) return cls;
  if (!cls) return rank;
  return `${cls} · ${rank}`;
}

// ---------------------------------------------------------------- Station interaction (E at a landmark)
// Counts of what the factory is doing right now, read from the live monsters / heroes / airship
export function summarizeGuildWorld({ monsters = [], heroes = [], airship = null } = {}) {
  const out = {
    open: 0,
    stages: { plan: 0, dev: 0, test: 0, review: 0, c3: 0, deploy: 0 },
    sealed: 0,
    cursed: 0,
    enraged: 0,
    awaitingDecision: 0,
    idleHeroes: 0,
    heroes: 0,
    stagingCount: Math.max(0, Math.floor(Number(airship?.stagingCount) || 0)),
    stagingBlocked: Boolean(airship?.stagingBlocked),
  };
  for (const m of monsters) {
    if (!m || m.track !== 'real' || m.alive === false) continue;
    out.open += 1;
    if (Object.prototype.hasOwnProperty.call(out.stages, m.stage)) out.stages[m.stage] += 1;
    const affixes = Array.isArray(m.affixes) ? m.affixes : [];
    if (affixes.includes('sealed')) out.sealed += 1;
    if (affixes.includes('cursed')) out.cursed += 1;
    if (affixes.includes('enraged')) out.enraged += 1;
    if (m.awaitingDecision) out.awaitingDecision += 1;
  }
  for (const h of heroes) {
    if (!h) continue;
    out.heroes += 1;
    if (h.state === 'lounge_idle') out.idleHeroes += 1;
  }
  return out;
}

// The open bounty that most needs a look: waiting on the owner, then failed CI, then stalled, then sealed;
// the higher tier first among equals.
export function pickUrgentBounty(monsters = []) {
  let best = null;
  let bestScore = -1;
  for (const m of monsters) {
    if (!m || m.track !== 'real' || m.alive === false) continue;
    const affixes = Array.isArray(m.affixes) ? m.affixes : [];
    const score = (m.awaitingDecision ? 8000 : 0)
      + (affixes.includes('cursed') ? 4000 : 0)
      + (affixes.includes('enraged') ? 2000 : 0)
      + (affixes.includes('sealed') ? 1000 : 0)
      + (Number(m.tier) || 0);
    if (score > bestScore) {
      best = m;
      bestScore = score;
    }
  }
  return best;
}

// What E does at a station. Every landmark answers with what it really holds: the board shows the bounties, the
// beacon opens the asks that wait on the owner (opening is all E does there; an answer is only ever sent by its
// own button), the counter opens the ledger, the trial / review / elder / dock stations report the tasks standing at that stage.
// Returns { drawer, toast, openBounty }: the drawer to open (or null), the line to show, and whether to unroll the
// most urgent bounty scroll.
export function resolveStationInteraction(station, summary = summarizeGuildWorld()) {
  const name = String(station?.nameZh || station?.name || '據點');
  const sm = summary || summarizeGuildWorld();
  const stage = sm.stages || {};
  const tail = [];
  switch (String(station?.role || '')) {
    case 'bounty': {
      if (sm.open <= 0) return { drawer: null, openBounty: false, toast: `${name}：目前沒有開啟的懸賞` };
      if (sm.awaitingDecision > 0) tail.push(`等你決定 ${sm.awaitingDecision}`);
      if (sm.cursed > 0) tail.push(`CI 失敗 ${sm.cursed}`);
      if (sm.enraged > 0) tail.push(`停滯 ${sm.enraged}`);
      if (sm.sealed > 0) tail.push(`依賴封印 ${sm.sealed}`);
      return {
        drawer: null,
        openBounty: true,
        toast: `${name}：開啟懸賞 ${sm.open} 張${tail.length > 0 ? `（${tail.join(' · ')}）` : ''}`,
      };
    }
    case 'emergency': {
      // `pendingAsks` comes from the asks feed, not from the world: the caller adds it to the summary
      const pending = Math.max(0, Math.floor(Number(sm.pendingAsks) || 0));
      return {
        drawer: 'bounty',
        openBounty: false,
        toast: pending > 0 ? `${name}：${pending} 件提問等你決定` : `${name}：目前沒有等你決定的提問`,
      };
    }
    case 'ship':
      return { drawer: 'guild', openBounty: false, toast: `${name}：戰功結算帳本` };
    case 'lounge':
      return {
        drawer: null,
        openBounty: false,
        toast: sm.heroes <= 0
          ? `${name}：尚無冒險者登記`
          : sm.idleHeroes > 0
            ? `${name}：${sm.idleHeroes} 名冒險者待命中（共 ${sm.heroes} 名）`
            : `${name}：${sm.heroes} 名冒險者全員出勤中`,
      };
    case 'test':
      return {
        drawer: null,
        openBounty: false,
        toast: `${name}：${stage.test || 0} 項任務試煉中${sm.cursed > 0 ? ` · CI 失敗 ${sm.cursed} 項` : ''}`,
      };
    case 'review':
      return { drawer: null, openBounty: false, toast: `${name}：${stage.review || 0} 項任務審核中` };
    case 'c3':
      return {
        drawer: null,
        openBounty: false,
        toast: `${name}：${stage.c3 || 0} 項任務終審中${sm.awaitingDecision > 0 ? ` · 等你決定 ${sm.awaitingDecision} 項` : ''}`,
      };
    case 'deploy':
      return {
        drawer: null,
        openBounty: false,
        toast: sm.stagingCount > 0
          ? `${name}：SRE 出航整備 ${sm.stagingCount} 項${sm.stagingBlocked ? '（受阻）' : ''}`
          : `${name}：目前沒有出航整備`,
      };
    case 'spawn':
      return { drawer: null, openBounty: false, toast: `${name}：已派發 ${sm.open} 張開啟懸賞` };
    default:
      return { drawer: null, openBounty: false, toast: `已檢視據點：${name}` };
  }
}

const STAGE_STEPS = Object.freeze([
  Object.freeze({ id: 'plan', label: 'Citadel 懸賞' }),
  Object.freeze({ id: 'dev', label: 'Wilderness 討伐' }),
  Object.freeze({ id: 'test', label: 'Trial Anvil 試煉' }),
  Object.freeze({ id: 'review', label: 'Appraisal 審核' }),
  Object.freeze({ id: 'c3', label: 'Elder Spire 長老' }),
  Object.freeze({ id: 'deploy', label: 'Airship 啟航' }),
]);

// Which of the six pipeline steps a real task stands on: the server's stage_index when it is known
export function stageStepIndex(monster) {
  const last = STAGE_STEPS.length - 1;
  if (Number.isFinite(monster?.stageIndex)) return Math.max(0, Math.min(last, Math.floor(monster.stageIndex)));
  return Math.max(0, STAGE_STEPS.findIndex((st) => st.id === monster?.stage));
}

// ---------------------------------------------------------------- Idle frame governor (P1-9)
// The stage draws on every animation frame while something the owner does or watches is going on, and at 30 fps
// once nothing has been for three seconds. "Something going on" is what the view reports with noteActivity():
// keyboard or pointer input, the Guild Master moving or in a combo, a camera move, flying bounty scrolls, an
// airship departure, the demo. A skipped frame steps nothing: the next drawn one covers the whole gap.
export const RPG_IDLE_AFTER_MS = 3000;
export const RPG_IDLE_FPS = 30;
export const RPG_ACTIVE_FPS = 60;

// A projectile, zone or summon the owner's own cast put on the field
const isOwnEffect = (effect) => effect?.isPlayer === true;
// Effects that mark something happening to a task, whoever is at the keyboard: a task shipped and its reward, a
// new bounty pinned, a failed check landing its curse. They play at the full frame rate.
const STAGE_EVENT_PHASES = new Set(['ship_defeat', 'reward_burst', 'bounty_pinned', 'cursed']);

export function createFrameGovernor({ idleAfterMs = RPG_IDLE_AFTER_MS, idleFps = RPG_IDLE_FPS } = {}) {
  // a display frame is ~16.7 ms: two of them make one idle frame, with slack for timer jitter
  const minIdleGapMs = 1000 / idleFps - 4;
  let lastActiveMs = null;
  let lastDrawMs = -Infinity;
  let drawn = 0;
  let skipped = 0;
  const isIdle = (nowMs) => lastActiveMs !== null && nowMs - lastActiveMs > idleAfterMs;
  return {
    noteActivity(nowMs) {
      if (Number.isFinite(nowMs)) lastActiveMs = lastActiveMs === null ? nowMs : Math.max(lastActiveMs, nowMs);
    },
    isIdle,
    // Asked once per animation frame: draw this one?
    shouldDraw(nowMs) {
      if (lastActiveMs === null) lastActiveMs = nowMs; // the first frame counts as activity
      if (isIdle(nowMs) && nowMs - lastDrawMs < minIdleGapMs) {
        skipped += 1;
        return false;
      }
      lastDrawMs = nowMs;
      drawn += 1;
      return true;
    },
    getStats(nowMs = lastDrawMs) {
      const idle = isIdle(nowMs);
      return { mode: idle ? 'idle' : 'active', targetFps: idle ? idleFps : RPG_ACTIVE_FPS, drawn, skipped };
    },
  };
}


const HERO_STATE_LABELS = Object.freeze({
  lounge_idle: '工會酒館休憩中',
  grab_bounty: '前往懸賞看版接單',
  marching: '行軍前往討伐區',
  fighting: '激戰討伐中',
  carry_test: '搬運寶箱前往試煉鐵砧',
  carry_review: '搬運寶箱前往鑑定台',
  carry_c3: '晉見長老高塔終審',
  claim_reward: '結算領賞慶祝',
  await_decision: '在緊急懸賞信標前等你決定',
  possessed: '會長附身直控中',
});

const DEMO_PHASE_LABELS = Object.freeze({
  citadel_split: 'Phase 1/6 — 魔王城裂隙派發 C1/C2/C3 任務捲軸',
  heroes_march: 'Phase 2/6 — 專案冒險者出發合圍，會長介入支援',
  combat_and_skills: 'Phase 3/6 — 解除封印破盾與 Q/W/R 華麗連招演出',
  trial_and_review: 'Phase 4/6 — 搬運寶箱通過試煉鐵砧與鑑定審核',
  elder_spire: 'Phase 5/6 — C3 巨龍任務晉見長老高塔終審',
  ship_and_evolution: 'Phase 6/6 — 全員結算 Ship、飛空艇啟航與轉職覺醒光柱',
});


// ============================================================================
// Main View Factory: createRpgView
// ============================================================================

// HUD writes: a value the node already shows is not written again, so an idle HUD costs no DOM mutation, style
// recalculation or layout. Text / hidden / title / class compare against the node itself (other code may write them
// too); inline style values are normalised by the browser, so those compare against the last value written here.
function setHudText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}
function setHudHidden(node, hidden) {
  if (node.hidden !== hidden) node.hidden = hidden;
}
function setHudTitle(node, title) {
  if (node.title !== title) node.title = title;
}
function setHudClass(node, cls, on) {
  if (node.classList.contains(cls) !== on) node.classList.toggle(cls, on);
}
const hudStyleWritten = new WeakMap();
function setHudStyle(node, prop, value) {
  let written = hudStyleWritten.get(node);
  if (!written) {
    written = Object.create(null);
    hudStyleWritten.set(node, written);
  }
  if (written[prop] === value) return;
  written[prop] = value;
  node.style[prop] = value;
}

const SCENE_KEY = 'tt.rpg.scene.v1';

// Keep a panned camera independent of the controlled actor. A missing hero never moves the master to its spot.
export function saveRpgScene(win, sim, camera) {
  const actor = sim.getControlledActor();
  try {
    win?.sessionStorage?.setItem(SCENE_KEY, JSON.stringify({
      x: actor.x, y: actor.y, zoom: camera.zoom, follow: camera.followActive,
      possessedProjectId: actor.kind === 'hero' ? actor.projectId : null,
      masterX: sim.player.x, masterY: sim.player.y, cameraX: camera.x, cameraY: camera.y,
    }));
  } catch { /* Storage may be disabled or full. */ }
}

export function restoreRpgScene(win, sim, camera, focusProject) {
  let scene;
  try {
    const raw = win?.sessionStorage?.getItem(SCENE_KEY);
    win?.sessionStorage?.removeItem(SCENE_KEY);
    if (raw) scene = JSON.parse(raw);
  } catch { /* Unavailable or malformed memory leaves the normal spawn. */ }
  const target = sim.heroes.get(focusProject);
  if (target) {
    camera.followActive = false;
    camera.targetX = target.x;
    camera.targetY = target.y;
    return;
  }
  if (!scene) return;
  const pid = scene.possessedProjectId;
  const actor = pid ? sim.heroes.get(pid) : sim.player;
  const valid = (a, x, y) => Number.isFinite(x) && Number.isFinite(y) && canStandAt(sim.world, x, y, a.footRadius);
  if (!actor || !valid(actor, scene.x, scene.y)) return;
  if (pid) {
    if (valid(sim.player, scene.masterX, scene.masterY)) Object.assign(sim.player, { x: scene.masterX, y: scene.masterY });
    sim.possessHero(pid);
  }
  Object.assign(actor, { x: scene.x, y: scene.y });
  const pan = scene.follow === false && Number.isFinite(scene.cameraX) && Number.isFinite(scene.cameraY);
  Object.assign(camera, createCameraState({
    x: pan ? scene.cameraX : actor.x, y: pan ? scene.cameraY : actor.y,
    zoom: Number.isFinite(scene.zoom) && scene.zoom > 0 ? scene.zoom : camera.zoom,
    followActive: scene.follow !== false,
  }));
}

export function createRpgView({
  container,
  api = null,
  getTasks = null,
  getSense = null,
  onOpenTask = null,
  focusProject = null,
  onBotTalk = null,
  onBriefSent = null,
  onOpenProject = null,
  onRegisterCommands = null,
  assetBase = DEFAULT_ASSET_BASE,
} = {}) {
  const doc = container?.ownerDocument || globalThis.document;
  let mounted = false;
  let rafId = 0;
  let lastTs = 0;
  let frameClockMs = 0; // the timestamp of the latest animation frame: the one clock the frame governor runs on
  const governor = createFrameGovernor();
  const noteInput = () => governor.noteActivity(frameClockMs);
  let drawerInsetPx = 0; // how much of the stage's right side the open drawer covers

  // Core simulation, renderer, camera & procedural Web Audio
  const sim = createRpgSim({ enableWildSpawner: true });
  const camera = createCameraState({ x: 760, y: 920, zoom: 1.05, followActive: true });
  const renderer = createRpgRenderer({ assetBase });
  const audio = createRpgAudio({ enabled: true, volume: 0.45 });

  // Cached backend data for drawers
  let backendState = null;
  const backendSkillIds = new Set();
  let lastTasks = [];
  let lastSense = null;
  let initialTasksHydrated = false;
  let activatedAtSec = null;
  const autoSyncedShipIds = new Set();
  const initialClosedIds = new Set();
  let liveShipSyncInflight = false;
  let lastLiveShipSyncAt = 0;
  // Signature of the task feed the server classifications in the sim were fetched for (null: none fetched yet)
  let classificationSig = null;
  let stateRefreshTimer = 0;
  let stateRefreshInflight = false;
  const pendingWaits = new Map(); // timer id -> () => void, so unmount can release every sleeper at once

  // Interactive UI state
  let activeDrawer = null; // null | 'project' | 'bounty' | 'wardrobe' | 'skills' | 'bestiary' | 'guild'
  let questPopoverMonster = null;
  let hoveredTarget = null;
  let pointerStageX = 0;
  let pointerStageY = 0;
  let pointerDownInfo = null;
  let isDragging = false;
  let isDraggingMinimap = false;
  let toastText = '';
  let toastTimer = 0;
  let hudTickAccum = 0;

  // Keyboard movement: held keys feed the sim, and every change (press, release, release-all) goes through here
  const keyState = createKeyState((move) => sim.setPlayerInput(move));
  const dashGate = createDashGate();

  // The painted walkmask arrives a moment after mount. Until that load has settled (the painted world adopted, or
  // the procedural one kept), a mounted view neither feeds tasks to the sim nor draws a frame: every actor and
  // every bounty scroll is born on the map that will actually be shown.
  let worldSettled = false;
  let sceneReady = false;


  // DOM refs populated on mount
  let rootEl = null;
  let stageEl = null;
  let canvasEl = null;
  let ctx2d = null;
  let minimapCanvas = null;
  let minimapCtx = null;
  let portraitCanvas = null;
  let portraitCtx = null;

  let hudNameEl = null;
  let hudRankEl = null;
  let hudLvEl = null;
  let hudXpFillEl = null;
  let hudGoldEl = null;
  let hudCrystalsEl = null;
  let possessionBtn = null;
  let scrollProject = null;
  let sfxBtn = null;
  let bountyBtn = null;
  let bountyCountEl = null;
  let demoBannerEl = null;
  let demoBannerTextEl = null;
  let comboBadgeEl = null;
  let hoverCardEl = null;
  let questPopEl = null;
  let drawerEl = null;
  let drawerTitleEl = null;
  let drawerBodyEl = null;
  let toastEl = null;
  let zoomReadoutEl = null;
  let followBtn = null;
  let slotNodes = new Map();
  let toolbarBtns = new Map();
  let selectManager = null;
  let resizeObserver = null;
  const stageSize = { dpr: 1, w: 0, h: 0 };

  // The four drawer bodies (wardrobe, skill book, bestiary, guild hall) live in rpg-drawers.js. They read the
  // view's own variables through these getters, so a value replaced after mount is always the current one.
  const drawers = createRpgDrawers({
    doc,
    sim,
    renderer,
    assetBase,
    slotKeycaps: RPG_SLOT_KEYCAPS,
    backendSkillIds,
    state: Object.defineProperties({}, {
      selectManager: { get: () => selectManager },
      lastTasks: { get: () => lastTasks },
      backendState: { get: () => backendState },
      activeDrawer: { get: () => activeDrawer },
    }),
    callApi,
    showToast,
    syncHud,
    applyBackendState,
    renderDrawerBody,
  });

  // Emergency Bounty: the asks that wait on the owner (beacon, toolbar badge, answer drawer) and the palette verbs
  const command = createRpgCommand({
    doc,
    sim,
    callApi,
    showToast,
    getTasks: () => lastTasks,
    getProject,
    onBotTalk,
    onBriefSent,
    onOpenTask,
    onOpenProject,
    onChange: () => syncBountyButton(),
    actions: {
      showBounty: () => {
        showDrawer('bounty');
        focusStation('emergency_beacon', { quiet: true });
      },
      focusHero(projectId) {
        if (focusHero(projectId)) openProject(projectId);
      },
      focusTask(taskId) {
        const m = sim.monsters.get(sim.realTaskToMonsterId.get(String(taskId)));
        if (m) focusCameraOn(m.x, m.y);
      },
      possess(projectId) {
        if (!sim.possessHero(projectId).ok) return;
        camera.followActive = true;
        syncHud();
        command.renderScroll();
      },
      openWardrobe(projectId) {
        drawers.setWardrobeTarget(projectId);
        showDrawer('wardrobe');
      },
      focusStation,
      showDrawer,
      fitMap: () => fitWholeMap(),
      backToMaster,
    },
  });

  // --------------------------------------------------------------------------
  // Unified Safe API Caller (works with app.js api(path, body), object, or fetch)
  // --------------------------------------------------------------------------

  async function callApi(path, body = undefined) {
    try {
      if (typeof api === 'function') {
        return await api(path, body);
      }
      if (api && typeof api === 'object') {
        if (body !== undefined && typeof api.post === 'function') {
          return await api.post(path, body);
        }
        if (body === undefined && typeof api.get === 'function') {
          return await api.get(path);
        }
      }
      if (typeof globalThis.fetch === 'function') {
        const opts = body !== undefined
          ? {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-CSRF-Token': doc?.querySelector?.('meta[name=csrf]')?.content || '',
            },
            body: JSON.stringify(body),
          }
          : {};
        const res = await globalThis.fetch(path, opts);
        if (!res) return null;
        let data = null;
        let invalidJson = false;
        try {
          if (typeof res.text === 'function') {
            const raw = await res.text();
            if (raw && raw.trim()) data = JSON.parse(raw);
            else invalidJson = true;
          } else if (typeof res.json === 'function') {
            data = await res.json();
          }
        } catch {
          invalidJson = true;
        }
        const obj = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
        if (!res.ok) {
          const retryAfter = Number(res.headers?.get?.('Retry-After'));
          const fallback = body !== undefined ? '操作未儲存' : '載入失敗';
          const baseMsg = typeof obj.message === 'string' && obj.message.trim()
            ? obj.message.trim()
            : (Number.isInteger(res.status) && res.status > 0 ? `${fallback}（HTTP ${res.status}）` : fallback);
          return {
            ...obj,
            ok: false,
            status: res.status,
            message: baseMsg,
            ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSec: retryAfter } : {}),
          };
        }
        if (invalidJson) {
          return {
            ok: false,
            status: res.status,
            code: 'invalid_json',
            message: Number.isInteger(res.status) && res.status > 0
              ? `伺服器回傳格式異常（HTTP ${res.status}）`
              : '伺服器回傳格式異常',
          };
        }
        return data;
      }
    } catch (err) {
      // The host's api() throws the server's JSON body as the error: its `code` and `detail` tell a busy
      // database or a runner failure apart from an offline host.
      const failure = { ok: false, offline: true, message: err?.message || 'offline' };
      if (typeof err?.code === 'string') failure.code = err.code;
      if (typeof err?.detail === 'string' && err.detail.trim()) failure.detail = err.detail.trim();
      if (Number.isInteger(err?.status)) failure.status = err.status;
      return failure;
    }
    return { ok: false, offline: true, message: 'no_api' };
  }

  // A sleep that unmount() cuts short
  function wait(ms) {
    return new Promise((resolve) => {
      if (typeof globalThis.setTimeout !== 'function') {
        resolve();
        return;
      }
      const id = globalThis.setTimeout(() => {
        pendingWaits.delete(id);
        resolve();
      }, ms);
      pendingWaits.set(id, resolve);
    });
  }

  function showToast(msg, durationSec = 3.2) {
    toastText = String(msg || '');
    toastTimer = durationSec;
    if (toastText) noteInput(); // something worth telling the owner happened: full frame rate
    if (toastEl) {
      toastEl.textContent = toastText;
      toastEl.hidden = !toastText;
    }
  }

  // --------------------------------------------------------------------------
  // World Bootstrap (painted walkmask -> sim) & Backend State Hydration
  // --------------------------------------------------------------------------

  // Hand the painted world to the simulation, which re-seats everything on it, and put the camera on the hero
  function adoptWorld(world) {
    if (!world || world.source !== 'walkmask_json') return false;
    if (!sim.setWorld(world)) return false;
    camera.x = sim.player.x;
    camera.y = sim.player.y;
    camera.targetX = sim.player.x;
    camera.targetY = sim.player.y;
    return true;
  }

  async function bootstrapWorldAndState() {
    // 1. Load HD-2D manifest & assets in parallel with walkmask.json
    const cleanBase = String(assetBase || DEFAULT_ASSET_BASE).replace(/\/+$/, '');
    renderer.loadAssets(cleanBase);

    if (typeof globalThis.fetch === 'function') {
      try {
        const res = await globalThis.fetch(`${cleanBase}/walkmask.json`);
        if (res && res.ok) {
          const wmJson = await res.json();
          adoptWorld(loadWalkmaskData(wmJson));
        }
      } catch {
        // Keep procedural world seamlessly
      }
    }
    if (!mounted) return;
    worldSettled = true;

    // 2. Hydrate persisted RPG state & skills catalog from backend
    const [stateRes, skillsRes] = await Promise.all([
      callApi('/api/rpg/state'),
      callApi('/api/rpg/skills'),
    ]);

    if (!mounted) return;
    if (skillsRes && skillsRes.ok && Array.isArray(skillsRes.skills)) {
      backendSkillIds.clear();
      for (const s of skillsRes.skills) backendSkillIds.add(s.id);
      sim.registerSkills(skillsRes.skills.map((s) => ({ ...s, isPlugin: s.source === 'custom' })));
    }

    if (stateRes && stateRes.ok) {
      applyBackendState(stateRes, { authoritativeReset: true });
    }

    // 3. Initial task sync from host callbacks
    const initTasks = typeof getTasks === 'function' ? getTasks() : lastTasks;
    const initSense = typeof getSense === 'function' ? getSense() : lastSense;
    if (stateRes && stateRes.ok) classificationSig = taskClassificationSignature(initTasks);
    updateData(initTasks, initSense);
    restoreRpgScene(doc.defaultView || globalThis, sim, camera, focusProject);
    sceneReady = true;
    syncHud();
  }

  function parseTaskShippedSec(task) {
    for (const key of ['shipped_at', 'closed_at', 'last_at', 'updated_at']) {
      const raw = task?.[key];
      if (raw == null || raw === '') continue;
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        return raw > 1e12 ? raw / 1000 : raw;
      }
      const num = Number(raw);
      if (Number.isFinite(num) && String(raw).trim() !== '') {
        return num > 1e12 ? num / 1000 : num;
      }
      const parsed = Date.parse(String(raw));
      if (Number.isFinite(parsed)) return parsed / 1000;
    }
    return null;
  }

  async function maybeAutoSyncLiveShippedTasks(taskList) {
    if (!mounted || sim.demo.active || liveShipSyncInflight || !Array.isArray(taskList) || taskList.length === 0) {
      return;
    }
    if (!backendState) return;

    const pendingLiveIds = [];
    for (let i = 0; i < taskList.length; i += 1) {
      const t = taskList[i];
      const tid = String(t?.id || '').trim();
      if (!tid || autoSyncedShipIds.has(tid)) continue;
      const st = String(t?.state || t?.status || '').trim().toLowerCase();
      if (t?.shipped !== true && st !== 'closed' && st !== 'shipped' && st !== 'done' && st !== 'merged') {
        continue;
      }
      const tsSec = parseTaskShippedSec(t);
      const transitionedLive = initialTasksHydrated && !initialClosedIds.has(tid);
      if (!transitionedLive && activatedAtSec != null && tsSec != null && tsSec < activatedAtSec) {
        // Pre-activation historical task: leave untouched until user clicks one-click 追認歷史戰功!
        autoSyncedShipIds.add(tid);
        continue;
      }
      pendingLiveIds.push(tid);
    }

    if (pendingLiveIds.length === 0) return;
    const nowMs = Date.now();
    if (nowMs - lastLiveShipSyncAt < 1500) return;

    for (let i = 0; i < pendingLiveIds.length; i += 1) {
      autoSyncedShipIds.add(pendingLiveIds[i]);
    }
    liveShipSyncInflight = true;
    lastLiveShipSyncAt = nowMs;
    try {
      const res = await callApi('/api/rpg/sync-history', { include_historical: false });
      if (!mounted) return;
      const awarded = Number(res?.awarded_count ?? res?.credited_count ?? 0) || 0;
      if (res && res.ok && awarded > 0) {
        const st = await callApi('/api/rpg/state');
        if (mounted && st && st.ok) {
          applyBackendState(st, { emitLevelUpVfx: true });
        }
      }
    } finally {
      liveShipSyncInflight = false;
    }
  }

  // The task feed changed in a way the server classifies on: fetch its classifications again, once, shortly.
  // Until they arrive a monster keeps the record it has, and a task with none shows the local guess.
  function scheduleClassificationRefresh() {
    if (!mounted || !backendState || sim.demo.active || stateRefreshTimer || stateRefreshInflight) return;
    if (taskClassificationSignature(lastTasks) === classificationSig) return;
    if (typeof globalThis.setTimeout !== 'function') return;
    stateRefreshTimer = globalThis.setTimeout(refreshClassifications, STATE_REFRESH_DEBOUNCE_MS);
  }

  async function refreshClassifications() {
    stateRefreshTimer = 0;
    if (!mounted) return;
    const sig = taskClassificationSignature(lastTasks);
    stateRefreshInflight = true;
    let fetched = false;
    try {
      const st = await callApi('/api/rpg/state');
      if (!mounted) return;
      if (st && st.ok && Array.isArray(st.world_summary?.active_monsters)) {
        fetched = true;
        classificationSig = sig;
        sim.setTaskClassifications(st.world_summary.active_monsters);
        if (!sim.demo.active) {
          sim.syncTasks(lastTasks, lastSense);
          if (activeDrawer === 'project') command.renderScroll();
          syncHud();
        }
      }
    } finally {
      stateRefreshInflight = false;
    }
    // The feed moved on while this was in flight. After a failed fetch the next feed update asks again.
    if (fetched) scheduleClassificationRefresh();
  }

  function applyBackendState(st, { authoritativeReset = false, emitLevelUpVfx = false } = {}) {
    if (!st || typeof st !== 'object') return;
    backendState = st;
    if (Array.isArray(st.world_summary?.active_monsters)) {
      classificationSig = taskClassificationSignature(lastTasks);
    }
    const rawActTs = st.prefs?.activated_at_ts ?? st.player?.prefs?.activated_at_ts;
    const rawActIso = st.prefs?.activated_at ?? st.player?.prefs?.activated_at;
    if (Number.isFinite(Number(rawActTs))) {
      activatedAtSec = Number(rawActTs);
    } else if (typeof rawActIso === 'string' && rawActIso) {
      const parsedAct = Date.parse(rawActIso);
      if (Number.isFinite(parsedAct)) activatedAtSec = parsedAct / 1000;
    }
    if (st.bestiary) drawers.setBestiary(st.bestiary);
    if (Array.isArray(st.leaderboard)) {
      drawers.setLeaderboard({
        adventurers: st.leaderboard,
        recent_ledger: st.recent_ledger || [],
      });
    }

    const syncActorXp = (actor, xpVal) => {
      const nextXp = Math.max(0, Math.round(Number(xpVal)));
      if (!Number.isFinite(nextXp)) return;
      if (nextXp > (actor.totalXp || 0)) {
        sim._grantXp(actor, nextXp - (actor.totalXp || 0), emitLevelUpVfx);
      } else if (authoritativeReset && nextXp < (actor.totalXp || 0)) {
        const prog = levelFromTotalXp(nextXp);
        actor.totalXp = nextXp;
        actor.level = prog.level;
        actor.paragon = prog.paragon;
        actor.jobTier = prog.jobTier;
        actor.rank = getRankForClass(actor.classId, prog.level);
      }
    };

    const p = st.player;
    if (p) {
      if (p.name) sim.player.name = p.name;
      if (p.class_id && MODERN_CLASSES[p.class_id]) sim.player.classId = p.class_id;
      if (Number.isFinite(Number(p.gold))) sim.player.gold = Number(p.gold);
      if (Number.isFinite(Number(p.crystals))) sim.player.crystals = Number(p.crystals);
      if (p.paperdoll) sim.player.paperdoll = normalizePaperdoll(p.paperdoll, sim.player.paperdoll);
      if (p.loadout && typeof p.loadout === 'object') {
        for (const [slot, sid] of Object.entries(p.loadout)) {
          if (sim.skillRegistry.has(sid)) sim.setPlayerLoadout(slot, sid);
        }
      }
      const pXp = Number(p.xp ?? p.total_xp);
      if (Number.isFinite(pXp)) syncActorXp(sim.player, pXp);
    }

    if (Array.isArray(st.adventurers)) {
      for (let i = 0; i < st.adventurers.length; i += 1) {
        const adv = st.adventurers[i];
        const hero = sim.heroes.get(adv.project_id);
        if (hero && Number.isFinite(Number(adv.xp))) syncActorXp(hero, adv.xp);
      }
    }
    if (authoritativeReset && Array.isArray(st.bestiary?.species)) {
      for (let i = 0; i < st.bestiary.species.length; i += 1) {
        const sp = st.bestiary.species[i];
        sim.bestiaryKills[sp.species_id] = Number(sp.kill_count) || 0;
      }
    }

    const mappedState = {
      player: p
        ? {
          crystals: p.crystals,
          gold: p.gold,
          totalXp: p.xp,
          paperdoll: p.paperdoll,
        }
        : null,
      adventurers: Array.isArray(st.adventurers)
        ? st.adventurers.map((a) => ({
          projectId: a.project_id,
          name: a.display_name || a.project_id,
          classId: a.class_id,
          totalXp: a.xp,
          paperdoll: a.paperdoll,
        }))
        : [],
      bestiary: st.bestiary?.species
        ? Object.fromEntries(st.bestiary.species.map((s) => [s.species_id, s.kill_count || 0]))
        : null,
      // The server's classification of every open task: the sim shows these, not its own guess
      classifications: Array.isArray(st.world_summary?.active_monsters) ? st.world_summary.active_monsters : null,
    };
    sim.syncTasks(lastTasks, lastSense, mappedState);
    syncHud();
    if (activeDrawer) renderDrawerBody();
  }

  // --------------------------------------------------------------------------
  // Wire Simulation Callbacks (Wild Kill, Assist Mark, Level Up, Interact)
  // --------------------------------------------------------------------------

  // Post one wild kill. A busy database (503) is not a lost reward: the very same body, request_id included,
  // is sent again after a short wait, at most WILD_KILL_MAX_RETRIES times. The id makes a repeat harmless.
  async function postWildKill(body) {
    let res = null;
    for (let attempt = 0; ; attempt += 1) {
      res = await callApi('/api/rpg/wild-kill', body);
      if (!isBusyApiResult(res) || attempt >= WILD_KILL_MAX_RETRIES) break;
      await wait(wildKillRetryDelayMs(res, attempt));
      if (!mounted) break;
    }
    if (res && res.ok && activeDrawer === 'bestiary') {
      drawers.refreshBestiaryDrawer();
    }
    return res;
  }

  sim.callbacks.onWildKill = (ev) => {
    showToast(`討伐荒野魔物 +${ev.xp} XP · +${ev.crystals} 水晶 · +${ev.gold} 金幣`, 2.8);
    postWildKill({
      species_id: ev.speciesId,
      tier: ev.tier,
      combo: clampWildKillCombo(sim.combo.count),
      request_id: newRequestId(),
    });
  };

  sim.callbacks.onBossMark = (ev) => {
    showToast(`護盾擊破！協戰印記已標記，任務 Ship 時額外獲得 +${ev.bonusPct || 15}% 戰功獎勵`, 3.2);
    // Only a task the tracker really has takes a mark: the demo's bosses are not tasks, and the server answers
    // 404 / 409 for a task it does not know or has closed.
    const markedId = String(ev.taskId ?? '');
    if (sim.demo.active || !lastTasks.some((t) => String(t?.id ?? '') === markedId)) return;
    callApi('/api/rpg/assist', {
      task_id: ev.taskId,
      combo_peak: clampAssistComboPeak(sim.combo.maxCombo),
      shield_broken: true, // D5-A: the mark is only ever stamped by the break itself
    });
  };

  sim.callbacks.onLevelUp = (ev) => {
    const rankLabel = ev.rank?.titleZh || ev.rank?.title || '';
    const msg = ev.evolved
      ? `轉職覺醒！${ev.projectId || '工會會長'} 晉升 Lv.${ev.newLevel}「${rankLabel}」`
      : `升級！${ev.projectId || '工會會長'} 達成 Lv.${ev.newLevel}`;
    showToast(msg, 3.8);
  };

  sim.callbacks.onInteract = (payload) => {
    if (!payload) return;
    if (payload.kind === 'monster') {
      const liveMon = sim.monsters.get(payload.id);
      if (liveMon) openQuestPopover(liveMon);
      return;
    }
    if (payload.kind === 'banner' || payload.kind === 'hero') {
      openProject(payload.projectId);
      return;
    }
    if (payload.kind === 'station') {
      const live = { monsters: [...sim.monsters.values()], heroes: [...sim.heroes.values()], airship: sim.airship };
      const answer = resolveStationInteraction(payload, { ...summarizeGuildWorld(live), pendingAsks: command.getCount() });
      // E at the beacon always leaves the bounty drawer open (a second E never closes it under the owner's hands)
      if (answer.drawer === 'bounty') showDrawer('bounty');
      else if (answer.drawer) openDrawer(answer.drawer);
      if (answer.openBounty) {
        const urgent = pickUrgentBounty(live.monsters);
        if (urgent) openQuestPopover(urgent);
      }
      showToast(answer.toast, 3.0);
    }
  };

  // --------------------------------------------------------------------------
  // HUD, Action Bar, Smart Floating Hover Card & Quest Scroll Popover
  // --------------------------------------------------------------------------

  function syncHud() {
    if (!mounted) return;
    const actor = sim.getControlledActor();
    const cls = getClassMeta(actor.classId);
    const rank = getRankForClass(actor.classId, actor.level);
    const prog = levelFromTotalXp(actor.totalXp || 0);

    if (hudNameEl) setHudText(hudNameEl, actor.name || actor.projectId || 'Guild Master');
    if (possessionBtn) {
      setHudHidden(possessionBtn, actor.kind !== 'hero');
      if (actor.kind === 'hero') setHudText(possessionBtn, `附身：${actor.projectId}｜切回會長`);
    }
    if (hudRankEl) setHudText(hudRankEl, formatHudRankLine(cls.nameZh, rank.titleZh));
    if (hudLvEl) {
      setHudText(hudLvEl, actor.paragon > 0
        ? `Lv.${actor.level} +P${actor.paragon}`
        : `Lv.${actor.level}`);
    }
    if (hudXpFillEl) {
      setHudStyle(hudXpFillEl, 'width', `${Math.round((prog.progress || 0) * 100)}%`);
    }
    if (hudGoldEl) setHudText(hudGoldEl, String(sim.player.gold || 0));
    if (hudCrystalsEl) setHudText(hudCrystalsEl, String(sim.player.crystals || 0));

    if (portraitCtx) {
      renderer.renderPaperdollPreview(portraitCtx, actor.paperdoll, actor.level, {
        width: 44,
        height: 44,
        pose: actor.pose || 'idle',
        time: sim.time,
      });
    }

    // Combo badge
    if (comboBadgeEl) {
      const cnt = sim.combo.count || 0;
      setHudHidden(comboBadgeEl, cnt <= 0);
      if (cnt > 0) setHudText(comboBadgeEl, `COMBO x${cnt}`);
    }

    // Demo phase banner
    if (demoBannerEl && demoBannerTextEl) {
      setHudHidden(demoBannerEl, !sim.demo.active);
      if (sim.demo.active) {
        setHudText(demoBannerTextEl, DEMO_PHASE_LABELS[sim.demo.phaseName] || `Demo Phase ${sim.demo.phase}/6`);
      }
    }

    // Skill action bar live cooldowns
    const controlled = sim.getControlledActor();
    for (let i = 0; i < SLOT_ORDER.length; i += 1) {
      const slotKey = SLOT_ORDER[i];
      const refs = slotNodes.get(slotKey);
      if (!refs) continue;
      const sid = controlled.loadout?.[slotKey];
      const skill = sid ? sim.skillRegistry.get(sid) : null;
      const cdRem = sid ? sim.skillEngine.getCooldownRemaining(controlled.id, sid) : 0;
      const cdMax = Math.max(0.1, skill?.cooldownSec || 1);
      const pct = cdRem > 0.02 ? Math.min(100, (cdRem / cdMax) * 100) : 0;

      setHudText(refs.nameEl, skill ? (skill.nameZh || skill.name).slice(0, 6) : '未裝備');
      setHudStyle(refs.accentEl, 'background', skill?.vfx?.color || '#38bdf8');
      setHudStyle(refs.cdFillEl, 'height', `${pct.toFixed(1)}%`);
      setHudText(refs.cdTextEl, cdRem > 0.05 ? `${cdRem.toFixed(1)}s` : '');
      setHudClass(refs.btn, 'is-cooling', cdRem > 0.05);
      setHudTitle(refs.btn, skill
        ? `${skill.nameZh || skill.name} (${skill.delivery}) · CD ${skill.cooldownSec}s`
        : slotKey);
    }

    if (zoomReadoutEl) {
      setHudText(zoomReadoutEl, `${Math.round((camera.zoom || 1) * 100)}%`);
    }
    if (followBtn) {
      setHudClass(followBtn, 'is-active', Boolean(camera.followActive));
    }
  }

  // The toolbar's Emergency Bounty button: amber with a count while asks wait on the owner
  function syncBountyButton() {
    if (!bountyBtn || !bountyCountEl) return;
    const count = command.getCount();
    setHudHidden(bountyCountEl, count <= 0);
    setHudText(bountyCountEl, String(Math.min(99, count)));
    setHudClass(bountyBtn, 'has-asks', count > 0);
    const label = count > 0 ? `緊急懸賞：${count} 件提問等你決定` : '緊急懸賞：目前沒有等你決定的提問';
    setHudTitle(bountyBtn, label);
    if (bountyBtn.getAttribute('aria-label') !== label) bountyBtn.setAttribute('aria-label', label);
  }

  // Camera moves used by the palette verbs: a look at a place, not a walk there
  function focusCameraOn(x, y) {
    camera.followActive = false;
    camera.targetX = x;
    camera.targetY = y;
    camera.targetZoom = Math.max(1, Number(camera.targetZoom) || Number(camera.zoom) || 1);
  }

  function focusStation(stationId, { quiet = false } = {}) {
    const st = getStation(sim.world, stationId);
    if (!st) return false;
    // The beacon is a tall tower: look a little above its base
    focusCameraOn(st.x, stationId === 'emergency_beacon' ? st.y - 36 : st.y);
    if (!quiet) showToast(`鏡頭前往：${st.nameZh || st.name || stationId}`, 2.0);
    return true;
  }

  function focusHero(projectId) {
    const hero = sim.heroes.get(projectId);
    if (!hero) {
      showToast(`${projectId} 的冒險者尚未登記`, 2.2);
      return false;
    }
    focusCameraOn(hero.x, hero.y);
    showToast(`鏡頭前往：${hero.name || projectId}（${HERO_STATE_LABELS[hero.state] || '待命巡邏'}）`, 2.2);
    return true;
  }

  function backToMaster() {
    sim.possessHero('player');
    camera.followActive = true;
    syncHud();
    command.renderScroll();
    showToast('已切回會長操控', 2.2);
  }

  function updateHoverCard() {
    if (!hoverCardEl || !stageEl) return;
    if (!hoveredTarget || isDragging || activeDrawer) {
      hoverCardEl.hidden = true;
      return;
    }

    hoverCardEl.replaceChildren();
    if (hoveredTarget.kind === 'monster') {
      const m = hoveredTarget.entity;
      const head = el(doc, 'div', 'rpg-hc-head');
      const tierBadge = el(doc, 'span', `rpg-tier-badge is-t${m.tier || 1}`, `T${m.tier || 1}`);
      const title = el(doc, 'span', 'rpg-hc-title', m.speciesNameZh || m.speciesName || m.speciesId);
      const trackTag = el(
        doc,
        'span',
        `rpg-hc-tag ${m.track === 'real' ? 'is-real' : 'is-wild'}`,
        m.track === 'real' ? 'REAL PR' : (m.isMimic ? 'MIMIC' : 'WILD'),
      );
      head.append(tierBadge, title, trackTag);
      hoverCardEl.append(head);

      if (m.track === 'real') {
        hoverCardEl.append(el(doc, 'div', 'rpg-hc-sub', `[${m.projectId}] ${m.title}`));
        hoverCardEl.append(el(
          doc,
          'div',
          'rpg-hc-meta',
          `階段：${m.stage || 'dev'} · 複雜度：${m.riskTier || 'C1'} · ${HABITAT_LABELS[m.habitat] || m.habitat}`,
        ));
      } else {
        hoverCardEl.append(el(
          doc,
          'div',
          'rpg-hc-meta',
          `棲息地：${HABITAT_LABELS[m.habitat] || m.habitat} · 擊殺獎勵 +${m.xpReward} XP / +${m.crystalReward} 水晶`,
        ));
      }

      const shieldLine = `護盾 ${Math.round(m.shieldHp || 0)} / ${Math.round(m.maxShieldHp || 0)}`;
      hoverCardEl.append(el(
        doc,
        'div',
        'rpg-hc-bars',
        m.track === 'real'
          ? `階段 ${stageStepIndex(m) + 1} / ${STAGE_STEPS.length}（剩 ${stageSegmentsLeft(m)} 段）   ·   ${shieldLine}`
          : `HP ${Math.round(m.hp)} / ${Math.round(m.maxHp)}   ·   ${shieldLine}`,
      ));

      const chips = el(doc, 'div', 'rpg-hc-chips');
      const affixes = Array.isArray(m.affixes) ? m.affixes : [];
      for (let i = 0; i < affixes.length; i += 1) {
        const meta = MONSTER_AFFIXES[affixes[i]];
        if (meta) chips.append(el(doc, 'span', `rpg-affix-chip is-${meta.id}`, meta.labelZh));
      }
      if (m.awaitingDecision) {
        chips.append(el(doc, 'span', 'rpg-affix-chip is-assist', '等你決定'));
      }
      if (m.bossMark) {
        chips.append(el(doc, 'span', 'rpg-affix-chip is-assist', '協戰印記 +15%'));
      }
      if (chips.childNodes.length > 0) hoverCardEl.append(chips);
    } else if (hoveredTarget.kind === 'banner') {
      const b = hoveredTarget.entity;
      const tasks = Array.isArray(b.tasks) ? b.tasks : [];
      const head = el(doc, 'div', 'rpg-hc-head');
      const swatch = el(doc, 'span', 'rpg-banner-swatch');
      swatch.style.background = b.color || '';
      head.append(
        swatch,
        el(doc, 'span', 'rpg-hc-title', `${b.projectId} 專案戰旗`),
        el(doc, 'span', 'rpg-hc-tag is-hero', `\u00d7${b.count}`),
      );
      hoverCardEl.append(
        head,
        el(doc, 'div', 'rpg-hc-sub', `${b.count} 件一般任務 · ${HABITAT_LABELS[b.habitat] || b.habitat}`),
      );
      const list = el(doc, 'div', 'rpg-hc-list');
      const shown = Math.min(4, tasks.length);
      for (let i = 0; i < shown; i += 1) {
        const tk = tasks[i];
        const row = el(doc, 'div', 'rpg-hc-row');
        row.append(
          el(doc, 'span', `rpg-tier-badge is-t${tk.tier || 1}`, `T${tk.tier || 1}`),
          el(doc, 'span', 'rpg-hc-row-stage', GUILD_STAGE_LABELS[tk.stage] || tk.stage || ''),
          el(doc, 'span', 'rpg-hc-row-title', tk.title || tk.taskId),
        );
        list.append(row);
      }
      hoverCardEl.append(list);
      if (tasks.length > shown) hoverCardEl.append(el(doc, 'div', 'rpg-hc-meta', `還有 ${tasks.length - shown} 件`));
      hoverCardEl.append(el(doc, 'div', 'rpg-hc-meta', '點擊戰旗，或走近後按 E，展開這個專案的任務'));
    } else if (hoveredTarget.kind === 'beacon') {
      const count = command.getCount();
      const head = el(doc, 'div', 'rpg-hc-head');
      head.append(
        el(doc, 'span', 'rpg-tier-badge is-hero', count > 0 ? String(Math.min(99, count)) : '0'),
        el(doc, 'span', 'rpg-hc-title', '緊急懸賞信標'),
        el(doc, 'span', `rpg-hc-tag ${count > 0 ? 'is-real' : 'is-hero'}`, count > 0 ? '等你決定' : '待命'),
      );
      hoverCardEl.append(
        head,
        el(doc, 'div', 'rpg-hc-sub', count > 0 ? `${count} 件提問等你決定` : '目前沒有等你決定的提問'),
        el(doc, 'div', 'rpg-hc-meta', '點擊信標，或走近後按 E，開啟緊急懸賞'),
      );
    } else {
      const a = hoveredTarget.entity;
      const cls = getClassMeta(a.classId);
      const rank = getRankForClass(a.classId, a.level);
      const head = el(doc, 'div', 'rpg-hc-head');
      head.append(
        el(doc, 'span', 'rpg-tier-badge is-hero', `Lv.${a.level || 1}`),
        el(doc, 'span', 'rpg-hc-title', a.name || a.projectId || 'Hero'),
        el(doc, 'span', 'rpg-hc-tag is-hero', cls.nameZh),
      );
      hoverCardEl.append(
        head,
        el(doc, 'div', 'rpg-hc-sub', `稱號：${rank.titleZh} (${rank.title})`),
        el(doc, 'div', 'rpg-hc-meta', `狀態：${HERO_STATE_LABELS[a.state] || '待命巡邏'} · XP ${a.totalXp || 0}`),
      );
      if (hoveredTarget.kind === 'hero') hoverCardEl.append(el(doc, 'div', 'rpg-hc-meta', '點擊或走近按 E 開啟專案捲軸'));
      if (a.awaitingAsk) {
        const waiting = command.asksOfProject(a.projectId).length;
        const chips = el(doc, 'div', 'rpg-hc-chips');
        chips.append(el(doc, 'span', 'rpg-affix-chip is-assist', waiting > 0 ? `等你決定 ${waiting} 件` : '等你決定'));
        hoverCardEl.append(chips);
      }
    }

    hoverCardEl.hidden = false;

    // Smart viewport-clamped positioning (never clips stage edges!)
    const sw = stageEl.clientWidth || 1000;
    const sh = stageEl.clientHeight || 600;
    const cardW = Math.min(300, hoverCardEl.offsetWidth || 260);
    const cardH = Math.min(300, hoverCardEl.offsetHeight || 116);
    const margin = 14;

    let left = pointerStageX + 18;
    let top = pointerStageY + 18;
    if (left + cardW + margin > sw) left = pointerStageX - cardW - 16;
    if (top + cardH + margin > sh) top = pointerStageY - cardH - 16;
    left = Math.max(margin, Math.min(sw - cardW - margin, left));
    top = Math.max(66, Math.min(sh - cardH - 86, top));

    hoverCardEl.style.left = `${Math.round(left)}px`;
    hoverCardEl.style.top = `${Math.round(top)}px`;
  }

  function openQuestPopover(monster) {
    if (!questPopEl || !monster) return;
    questPopoverMonster = monster;
    questPopEl.replaceChildren();

    const head = el(doc, 'div', 'rpg-qp-head');
    const titleWrap = el(doc, 'div', 'rpg-qp-title-wrap');
    titleWrap.append(
      el(doc, 'span', `rpg-tier-badge is-t${monster.tier || 1}`, `T${monster.tier || 1}`),
      el(doc, 'h3', 'rpg-qp-title', monster.title || monster.speciesNameZh || monster.speciesId),
    );
    const closeBtn = el(doc, 'button', 'rpg-icon-btn');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '關閉任務捲軸');
    closeBtn.append(makeIcon(doc, 'close', 14));
    closeBtn.addEventListener('click', closeQuestPopover);
    head.append(titleWrap, closeBtn);
    questPopEl.append(head);

    const body = el(doc, 'div', 'rpg-qp-body');
    const cleanBase = String(assetBase || DEFAULT_ASSET_BASE).replace(/\/+$/, '');
    const topRow = el(doc, 'div', 'rpg-qp-meta-row');
    const thumb = el(doc, 'img', 'rpg-qp-thumb');
    thumb.src = `${cleanBase}/monsters/${monster.speciesId}.png`;
    thumb.alt = monster.speciesNameZh || monster.speciesId;
    const infoCol = el(doc, 'div', 'rpg-qp-info');
    infoCol.append(
      el(doc, 'div', 'rpg-qp-line', `物種：${monster.speciesNameZh || monster.speciesName} (${monster.speciesId})`),
      el(doc, 'div', 'rpg-qp-line', monster.track === 'real'
        ? `專案：${monster.projectId} · 任務 ID：${monster.taskId} · 風險：${monster.riskTier || 'C1'}`
        : `荒野討伐目標 · 棲息地：${HABITAT_LABELS[monster.habitat] || monster.habitat}`),
      el(doc, 'div', 'rpg-qp-line', `懸賞：+${monster.xpReward} XP · +${monster.goldReward} 金幣 · +${monster.crystalReward} 水晶`),
    );
    topRow.append(thumb, infoCol);
    body.append(topRow);

    // 6-stage PR Pipeline Progress Stepper
    if (monster.track === 'real') {
      const stageIdx = stageStepIndex(monster);
      const stepper = el(doc, 'div', 'rpg-qp-stepper');
      for (let i = 0; i < STAGE_STEPS.length; i += 1) {
        const st = STAGE_STEPS[i];
        const cls = i < stageIdx ? 'is-done' : i === stageIdx ? 'is-current' : '';
        stepper.append(el(doc, 'div', `rpg-qp-step ${cls}`.trim(), st.label));
      }
      body.append(stepper);
    }

    // Affixes & Assist Bonus Badge
    const chipRow = el(doc, 'div', 'rpg-hc-chips');
    const affixes = Array.isArray(monster.affixes) ? monster.affixes : [];
    for (let i = 0; i < affixes.length; i += 1) {
      const am = MONSTER_AFFIXES[affixes[i]];
      if (am) chipRow.append(el(doc, 'span', `rpg-affix-chip is-${am.id}`, am.labelZh));
    }
    if (monster.awaitingDecision) {
      chipRow.append(el(doc, 'span', 'rpg-affix-chip is-assist', '等你決定'));
    }
    chipRow.append(el(
      doc,
      'span',
      `rpg-affix-chip ${monster.bossMark ? 'is-assist' : 'is-muted'}`,
      monster.bossMark ? '協戰印記已生效 (+15% Ship 獎勵)' : '擊破護盾可獲得 +15% 協戰印記',
    ));
    body.append(chipRow);

    if (monster.track === 'real') {
      body.append(el(
        doc,
        'div',
        'rpg-qp-note',
        '雙軌安全保護：血條是後端回報的真實階段進度，攻擊只會削減雜訊護盾並累積連擊；擊破護盾可獲協戰印記，真實 PR 僅在工廠完成 Ship 後才會正式擊殺結算。',
      ));
    }

    const actions = el(doc, 'div', 'rpg-qp-actions');
    // A task counted on its project's banner has no body on the field to strike
    if (!monster.aggregated) {
      const strikeBtn = el(doc, 'button', 'rpg-btn is-accent', '發動連斬協戰');
      strikeBtn.type = 'button';
      strikeBtn.addEventListener('click', () => {
        audio.unlock();
        sim.setPlayerInput({ aimX: monster.x, aimY: monster.y });
        sim.triggerPrimaryAttack();
        closeQuestPopover();
      });
      actions.append(strikeBtn);
    }

    if (monster.track === 'real' && monster.taskId && typeof onOpenTask === 'function') {
      const openBtn = el(doc, 'button', 'rpg-btn is-gold', '開啟任務詳情');
      openBtn.type = 'button';
      openBtn.addEventListener('click', () => {
        onOpenTask(monster.taskId);
      });
      actions.append(openBtn);
    }
    body.append(actions);
    questPopEl.append(body);
    questPopEl.hidden = false;
  }

  function closeQuestPopover() {
    questPopoverMonster = null;
    if (questPopEl) questPopEl.hidden = true;
  }

  function getProject(projectId) {
    const hero = sim.heroes.get(projectId);
    if (!hero) return null;
    const tasks = [];
    for (const m of sim.monsters.values()) {
      if (m.track !== 'real' || !m.alive || m.projectId !== projectId) continue;
      const flags = m.askPending || m.awaitingDecision ? ['decision', ...m.affixes] : [...m.affixes];
      tasks.push({ taskId: m.taskId, title: m.title || m.taskId, stage: m.stage, tier: m.tier, flags });
    }
    const banner = sim.banners.get(projectId);
    return {
      projectId, tasks, leadTaskId: sim.projectLeadTask(projectId), possessed: sim.controlledId === projectId,
      level: hero.level, classLabel: getClassMeta(hero.classId).nameZh, color: hero.bannerColor,
      stateLabel: HERO_STATE_LABELS[hero.state] || '待命巡邏',
      banner: banner && { projectId, habitat: banner.habitat, taskIds: banner.tasks.map((t) => t.taskId) },
    };
  }

  function openProject(projectId) {
    if (!sim.heroes.has(projectId)) return;
    scrollProject = projectId;
    closeQuestPopover();
    if (activeDrawer === 'project') renderDrawerBody();
    else showDrawer('project');
  }

  function openDrawer(kind) {
    if (activeDrawer === kind) {
      closeDrawer();
      return;
    }
    activeDrawer = kind;
    closeQuestPopover();
    if (hoverCardEl) hoverCardEl.hidden = true;
    for (const [k, btn] of toolbarBtns.entries()) {
      btn.classList.toggle('is-active', k === kind);
    }
    if (drawerEl) {
      drawerEl.hidden = false;
      drawerEl.classList.toggle('is-bounty', kind === 'bounty');
    }
    rootEl?.classList.add('has-drawer');
    measureDrawerInset();
    renderDrawerBody();

    if (kind === 'bestiary') drawers.refreshBestiaryDrawer();
    if (kind === 'guild') drawers.refreshGuildDrawer();
  }

  // Open a drawer and leave it open: unlike the toolbar buttons, asking twice never closes it
  function showDrawer(kind) {
    if (activeDrawer !== kind) openDrawer(kind);
  }

  function closeDrawer() {
    activeDrawer = null;
    if (selectManager) selectManager.closeActive({ restoreFocus: false });
    for (const btn of toolbarBtns.values()) btn.classList.remove('is-active');
    if (drawerEl) drawerEl.hidden = true;
    rootEl?.classList.remove('has-drawer');
    drawerInsetPx = 0;
    drawers.dropWardrobePreview();
  }

  // P1-8: the camera frames the stage the open drawer leaves free (a layout read, on open and on resize only)
  function measureDrawerInset() {
    drawerInsetPx = activeDrawer && drawerEl && !drawerEl.hidden ? Math.max(0, Number(drawerEl.offsetWidth) || 0) : 0;
  }

  function renderDrawerBody() {
    if (!drawerEl || !drawerTitleEl || !drawerBodyEl || !activeDrawer) return;
    if (selectManager) selectManager.closeActive({ restoreFocus: false });
    if (activeDrawer === 'project') {
      drawerTitleEl.textContent = '專案捲軸';
      drawers.dropWardrobePreview();
      command.mountScroll(drawerBodyEl, scrollProject);
      return;
    }
    if (activeDrawer === 'bounty') {
      // The bounty list is reconciled in place by ask id: a re-render while the owner types keeps the text box
      // and its focus, so this body is never emptied and rebuilt the way the other four are.
      drawerTitleEl.textContent = '緊急懸賞 · 等你決定的提問';
      drawers.dropWardrobePreview();
      command.mountDrawer(drawerBodyEl);
      return;
    }
    drawerBodyEl.replaceChildren();
    drawers.dropWardrobePreview();

    if (activeDrawer === 'wardrobe') {
      drawerTitleEl.textContent = '公會更衣室 · 7 層都會紙娃娃';
      drawers.buildWardrobeDrawer(drawerBodyEl);
    } else if (activeDrawer === 'skills') {
      drawerTitleEl.textContent = '技能書與外掛工坊 (Schema v1)';
      drawers.buildSkillBookDrawer(drawerBodyEl);
    } else if (activeDrawer === 'bestiary') {
      drawerTitleEl.textContent = '8 階魔物圖鑑 · 16 物種名錄';
      drawers.buildBestiaryDrawer(drawerBodyEl);
    } else if (activeDrawer === 'guild') {
      drawerTitleEl.textContent = '公會戰功榜與歷史追認';
      drawers.buildGuildDrawer(drawerBodyEl);
    }
  }

  // --------------------------------------------------------------------------
  // Input Handlers (Canvas Pointer, Wheel Zoom, Minimap Click/Drag, Keyboard)
  // --------------------------------------------------------------------------

  function isTextInputFocused() {
    const ae = doc?.activeElement;
    if (!ae) return false;
    const tag = String(ae.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || ae.isContentEditable;
  }

  function fitWholeMap() {
    const vw = stageEl?.clientWidth || 1280;
    const vh = stageEl?.clientHeight || 640;
    fitWorldCamera(camera, vw, vh, 0.96);
  }

  // The dash, fired by the Shift rule (keydown while moving, clean keyup while standing)
  function castDash() {
    sim.castSlot('Space');
    syncHud();
  }

  function onKeyDown(ev) {
    if (mounted) noteInput();
    // Any other key while Shift is held makes it a chord, never a dash. Asked first, before every way out of this
    // handler: `/` and Tab mean nothing to the guild, and the palette they open may already be on screen.
    const dashWaiting = dashGate.isPending();
    if (mounted && !ev.repeat && !RPG_DASH_CODES.includes(ev.code)) dashGate.otherKeyDown();
    if (!mounted || isTextInputFocused()) return;
    // A modal dialog (task panel, palette, new draft) owns the keyboard while it is open
    if (doc.querySelector?.('dialog[open]')) return;
    const action = resolveRpgKeyAction(ev);
    if (action.type === 'none') return;
    // A held key repeats. A repeat never fires a skill, an interaction or a second dash; it still keeps the page
    // from scrolling under the arrow keys and Space.
    if (ev.repeat) {
      if (action.type === 'follow' || (action.type === 'move' && action.code.startsWith('Arrow'))) ev.preventDefault();
      return;
    }
    audio.unlock();

    if (action.type === 'escape') {
      if (questPopoverMonster) closeQuestPopover();
      else if (activeDrawer) closeDrawer();
      return;
    }

    if (action.type === 'move') {
      keyState.press(action.code);
      camera.followActive = true;
      if (action.code.startsWith('Arrow')) ev.preventDefault();
      // Shift was already down and waiting: Shift then a direction is the same dash as a direction then Shift
      if (dashWaiting) castDash();
      return;
    }

    if (action.type === 'cast' && RPG_DASH_CODES.includes(ev.code)) {
      if (dashGate.shiftDown(keyState.down.size > 0)) castDash();
    } else if (action.type === 'cast') {
      sim.castSlot(action.slot);
      syncHud();
    } else if (action.type === 'interact') {
      sim.interactNearest(128);
    } else if (action.type === 'fit') {
      fitWholeMap();
    } else if (action.type === 'follow') {
      // Space scrolls the page by default; here it only brings the camera back to the hero
      ev.preventDefault();
      camera.followActive = true;
    } else if (action.type === 'attack') {
      sim.triggerPrimaryAttack();
      syncHud();
    }
  }

  function onKeyUp(ev) {
    if (!mounted) return;
    keyState.release(ev.code);
    noteInput();
    // Shift released with nothing pressed in between: the standing dash. Not into a text field or over a dialog.
    if (RPG_DASH_CODES.includes(ev.code) && dashGate.shiftUp()
      && !isTextInputFocused() && !doc.querySelector?.('dialog[open]')) {
      castDash();
    }
  }

  // The window lost focus or the tab went to the background: no keyup will come for what is held
  function releaseHeldKeys() {
    keyState.releaseAll();
    dashGate.cancel();
  }

  function onVisibilityChange() {
    if (doc.hidden) releaseHeldKeys();
  }

  function getStageCoords(ev) {
    const rect = canvasEl.getBoundingClientRect();
    return {
      sx: ev.clientX - rect.left,
      sy: ev.clientY - rect.top,
      vw: rect.width || canvasEl.clientWidth || 1280,
      vh: rect.height || canvasEl.clientHeight || 720,
    };
  }

  function onCanvasPointerDown(ev) {
    if (ev.button !== 0) return;
    audio.unlock();
    const { sx, sy } = getStageCoords(ev);
    pointerDownInfo = { sx, sy, lastX: sx, lastY: sy };
    isDragging = false;
  }

  function onCanvasPointerMove(ev) {
    const { sx, sy, vw, vh } = getStageCoords(ev);
    pointerStageX = sx;
    pointerStageY = sy;
    const worldPt = screenToWorld(camera, sx, sy, vw, vh);
    sim.setPlayerInput({ aimX: worldPt.x, aimY: worldPt.y });

    if (pointerDownInfo) {
      const totalDist = Math.hypot(sx - pointerDownInfo.sx, sy - pointerDownInfo.sy);
      if (totalDist >= DRAG_THRESHOLD_PX) {
        isDragging = true;
        canvasEl.classList.add('is-dragging');
        panCameraBy(camera, sx - pointerDownInfo.lastX, sy - pointerDownInfo.lastY, vw, vh);
      }
      pointerDownInfo.lastX = sx;
      pointerDownInfo.lastY = sy;
    }

    const snap = sim.getSnapshot();
    hoveredTarget = renderer.hitTestWorld(snap, worldPt.x, worldPt.y);
    updateHoverCard();
  }

  function onCanvasPointerUp(ev) {
    if (!pointerDownInfo) return;
    const { sx, sy, vw, vh } = getStageCoords(ev);
    const wasDrag = isDragging;
    pointerDownInfo = null;
    isDragging = false;
    canvasEl.classList.remove('is-dragging');
    if (wasDrag) return;

    const worldPt = screenToWorld(camera, sx, sy, vw, vh);
    const hit = renderer.hitTestWorld(sim.getSnapshot(), worldPt.x, worldPt.y);
    if (hit && hit.kind === 'monster') {
      sim.setPlayerInput({ aimX: hit.entity.x, aimY: hit.entity.y });
      if (hit.entity.track === 'real') {
        openQuestPopover(hit.entity);
      } else {
        sim.triggerPrimaryAttack();
        syncHud();
      }
      return;
    }
    if (hit && hit.kind === 'beacon') {
      closeQuestPopover();
      showDrawer('bounty');
      return;
    }
    if (hit && (hit.kind === 'hero' || hit.kind === 'banner')) {
      openProject(hit.entity.projectId);
      return;
    }

    // Click walkable ground -> smooth click-to-move
    closeQuestPopover();
    camera.followActive = true;
    sim.setPlayerInput({ clickTarget: { x: worldPt.x, y: worldPt.y } });
  }

  function onCanvasWheel(ev) {
    ev.preventDefault();
    const { sx, sy, vw, vh } = getStageCoords(ev);
    const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
    zoomCameraAt(camera, factor, sx, sy, vw, vh);
    if (zoomReadoutEl) zoomReadoutEl.textContent = `${Math.round(camera.zoom * 100)}%`;
  }

  function panCameraFromMinimapEvent(ev) {
    if (!minimapCanvas) return;
    const rect = minimapCanvas.getBoundingClientRect();
    const mx = Math.max(0, Math.min(MINIMAP_W, ev.clientX - rect.left));
    const my = Math.max(0, Math.min(MINIMAP_H, ev.clientY - rect.top));
    const pt = minimapPointToWorld(mx, my, rect.width || MINIMAP_W, rect.height || MINIMAP_H);
    camera.followActive = false;
    camera.targetX = pt.x;
    camera.targetY = pt.y;
  }

  // --------------------------------------------------------------------------
  // Render Loop (60fps with HiDPI scaling, hit-stop, VFX, SFX & Minimap)
  // --------------------------------------------------------------------------

  // Measures the stage (a layout read) and sizes the backing store. Runs when the stage or the window resizes and when
  // the display's pixel ratio changes, not once per frame; the frame loop draws with the size remembered here.
  function resizeCanvas() {
    if (!canvasEl || !stageEl) return;
    const dpr = Math.min(2, Number(globalThis.devicePixelRatio) || 1);
    const w = Math.max(320, Math.floor(stageEl.clientWidth || 1280));
    const h = Math.max(240, Math.floor(stageEl.clientHeight || 640));
    if (canvasEl.width !== Math.floor(w * dpr) || canvasEl.height !== Math.floor(h * dpr)) {
      canvasEl.width = Math.floor(w * dpr);
      canvasEl.height = Math.floor(h * dpr);
    }
    stageSize.dpr = dpr;
    stageSize.w = w;
    stageSize.h = h;
    measureDrawerInset();
  }

  // Is something going on that the owner does or watches? (see createFrameGovernor)
  function isStageBusy() {
    if (keyState.down.size > 0 || isDragging || isDraggingMinimap || sim.demo.active) return true;
    if ((sim.combo.count || 0) > 0 || sim.bountyScrolls.length > 0 || sim.airship?.state === 'departing') return true;
    const actor = sim.getControlledActor();
    if (actor && actor.path && actor.path.length > 0) return true;
    // The owner's own skills still in flight. (The attack / cast pose is no signal: it stays on the actor until
    // it next walks. The blow itself came from an input, which already counts.)
    const engine = sim.skillEngine;
    if (engine.activeProjectiles.some(isOwnEffect) || engine.activeZones.some(isOwnEffect)
      || engine.activeSummons.some(isOwnEffect)) return true;
    if (activeDrawer === 'wardrobe') return true; // the dressing-room preview is animated
    return Math.abs((camera.targetX || 0) - (camera.x || 0)) > 0.75
      || Math.abs((camera.targetY || 0) - (camera.y || 0)) > 0.75
      || Math.abs((camera.targetZoom || 1) - (camera.zoom || 1)) > 0.002;
  }

  function tickFrame(ts) {
    if (!mounted) return;
    // Nothing is simulated or drawn before the world is known: no actor ever shows up on the wrong map
    if (!worldSettled) {
      if (typeof globalThis.requestAnimationFrame === 'function') {
        rafId = globalThis.requestAnimationFrame(tickFrame);
      }
      return;
    }
    // Idle throttle: nothing going on for three seconds and the stage draws at 30 fps. A skipped frame leaves
    // lastTs alone, so the next drawn one steps the sim over the whole gap.
    frameClockMs = ts;
    if (isStageBusy()) governor.noteActivity(ts);
    if (!governor.shouldDraw(ts)) {
      if (typeof globalThis.requestAnimationFrame === 'function') {
        rafId = globalThis.requestAnimationFrame(tickFrame);
      }
      return;
    }
    const rawDt = lastTs ? Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000)) : 1 / 60;
    lastTs = ts;

    // Advance VFX + hit-stop
    renderer.stepVfx(rawDt);
    if (!renderer.isHitStopped()) {
      sim.step(rawDt);
    }

    // Drain & dispatch simulation VFX and Web Audio SFX
    const events = sim.drainEvents();
    if (events.vfx.length > 0) renderer.ingestEvents(events.vfx);
    for (let i = 0; i < events.vfx.length; i += 1) {
      if (STAGE_EVENT_PHASES.has(events.vfx[i].phase)) {
        governor.noteActivity(ts);
        break;
      }
    }
    for (let i = 0; i < events.sfx.length; i += 1) {
      audio.play(events.sfx[i].type);
    }

    const snap = sim.getSnapshot();
    // No ResizeObserver on this host, nothing measured yet, or the window moved to a display with another pixel ratio
    if (!resizeObserver || stageSize.w === 0 || stageSize.dpr !== Math.min(2, Number(globalThis.devicePixelRatio) || 1)) {
      resizeCanvas();
    }
    const dpr = stageSize.dpr;
    const viewW = stageSize.w;
    const viewH = stageSize.h;

    camera.insetRight = drawerInsetPx;
    stepCamera(camera, rawDt, snap.cameraTarget, viewW, viewH);

    if (ctx2d) {
      ctx2d.save();
      ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
      renderer.render(ctx2d, snap, camera, viewW, viewH, {
        hoveredId: hoveredTarget?.id || null,
        selectedId: questPopoverMonster?.id || null,
        world: sim.world,
      });
      ctx2d.restore();
    }

    if (minimapCtx) {
      renderer.renderMinimap(minimapCtx, snap, camera, viewW, viewH, MINIMAP_W, MINIMAP_H);
    }

    if (activeDrawer === 'wardrobe') drawers.renderWardrobePreview();

    if (toastTimer > 0) {
      toastTimer -= rawDt;
      if (toastTimer <= 0 && toastEl) toastEl.hidden = true;
    }

    hudTickAccum += rawDt;
    if (hudTickAccum >= 0.1) {
      hudTickAccum = 0;
      syncHud();
    }

    if (typeof globalThis.requestAnimationFrame === 'function') {
      rafId = globalThis.requestAnimationFrame(tickFrame);
    }
  }

  // --------------------------------------------------------------------------
  // DOM Construction (mount) & Cleanup (unmount)
  // --------------------------------------------------------------------------

  function buildDom() {
    rootEl = el(doc, 'section', 'rpg-root');
    rootEl.setAttribute('aria-label', 'Modern Urban Magitech RPG World');

    // 1. Top Compact Magitech HUD
    const topHud = el(doc, 'header', 'rpg-hud-top');

    const profileCluster = el(doc, 'div', 'rpg-hud-profile');
    portraitCanvas = el(doc, 'canvas', 'rpg-portrait-canvas');
    portraitCanvas.width = 44;
    portraitCanvas.height = 44;
    portraitCtx = portraitCanvas.getContext('2d');

    const idCol = el(doc, 'div', 'rpg-hud-id');
    const nameRow = el(doc, 'div', 'rpg-hud-name-row');
    hudNameEl = el(doc, 'span', 'rpg-hud-name', sim.player.name);
    hudLvEl = el(doc, 'span', 'rpg-tier-badge is-hero', 'Lv.1');
    nameRow.append(hudNameEl, hudLvEl);

    hudRankEl = el(doc, 'div', 'rpg-hud-rank', '霓虹刃客 · 街頭刀客');
    const xpBar = el(doc, 'div', 'rpg-hud-xpbar');
    hudXpFillEl = el(doc, 'div', 'rpg-hud-xpfill');
    xpBar.append(hudXpFillEl);
    idCol.append(nameRow, hudRankEl, xpBar);

    const wallet = el(doc, 'div', 'rpg-hud-wallet');
    const goldPill = el(doc, 'span', 'rpg-wallet-pill is-gold');
    hudGoldEl = el(doc, 'span', null, '0');
    goldPill.append(makeIcon(doc, 'gold', 13), hudGoldEl);
    const cryPill = el(doc, 'span', 'rpg-wallet-pill is-crystal');
    hudCrystalsEl = el(doc, 'span', null, '0');
    cryPill.append(makeIcon(doc, 'crystal', 13), hudCrystalsEl);
    wallet.append(goldPill, cryPill);

    profileCluster.append(portraitCanvas, idCol, wallet);

    possessionBtn = el(doc, 'button', 'rpg-btn rpg-hud-center rpg-possession');
    possessionBtn.type = 'button';
    possessionBtn.hidden = true;
    possessionBtn.addEventListener('click', backToMaster);

    // Right Toolbar
    const tools = el(doc, 'div', 'rpg-hud-tools');
    const makeToolBtn = (key, iconName, label, extraCls, onClick) => {
      const b = el(doc, 'button', `rpg-btn ${extraCls || ''}`.trim());
      b.type = 'button';
      if (key) b.dataset.rpgTool = key;
      b.append(makeIcon(doc, iconName, 14), el(doc, 'span', null, label));
      b.addEventListener('click', () => {
        audio.unlock();
        onClick(b);
      });
      if (key) toolbarBtns.set(key, b);
      return b;
    };

    bountyBtn = makeToolBtn('bounty', 'seal', '緊急懸賞', 'rpg-bounty-btn', () => openDrawer('bounty'));
    bountyCountEl = el(doc, 'span', 'rpg-bounty-count', '0');
    bountyCountEl.hidden = true;
    bountyBtn.append(bountyCountEl);
    const demoBtn = makeToolBtn('demo', 'play', '演示', 'is-accent', () => triggerDemo());
    const wardrobeBtn = makeToolBtn('wardrobe', 'wardrobe', '更衣室', '', () => openDrawer('wardrobe'));
    const skillsBtn = makeToolBtn('skills', 'book', '技能書', '', () => openDrawer('skills'));
    const bestiaryBtn = makeToolBtn('bestiary', 'bestiary', '圖鑑', '', () => openDrawer('bestiary'));
    const guildBtn = makeToolBtn('guild', 'trophy', '戰功榜', '', () => openDrawer('guild'));

    sfxBtn = el(doc, 'button', 'rpg-btn is-active');
    sfxBtn.type = 'button';
    const syncSfxBtn = () => {
      const on = audio.isEnabled();
      sfxBtn.replaceChildren(makeIcon(doc, on ? 'soundOn' : 'soundOff', 14), el(doc, 'span', null, on ? 'SFX' : '靜音'));
      sfxBtn.classList.toggle('is-active', on);
    };
    syncSfxBtn();
    sfxBtn.addEventListener('click', () => {
      audio.unlock();
      audio.toggle();
      syncSfxBtn();
    });

    const fitTopBtn = makeToolBtn('fit', 'fit', '全景', '', fitWholeMap);

    tools.append(bountyBtn, demoBtn, wardrobeBtn, skillsBtn, bestiaryBtn, guildBtn, sfxBtn, fitTopBtn);
    topHud.append(profileCluster, possessionBtn, tools);

    // 2. Full-Bleed Interactive HD-2D Stage
    stageEl = el(doc, 'div', 'rpg-stage');
    canvasEl = el(doc, 'canvas', 'rpg-canvas');
    ctx2d = canvasEl.getContext('2d');

    // Demo Phase Banner
    demoBannerEl = el(doc, 'div', 'rpg-demo-banner');
    demoBannerEl.hidden = true;
    demoBannerTextEl = el(doc, 'span', 'rpg-demo-text', '');
    const stopDemoBtn = el(doc, 'button', 'rpg-mini-btn', '結束演示');
    stopDemoBtn.type = 'button';
    stopDemoBtn.addEventListener('click', () => {
      sim.stopDemoScenario();
      updateData(lastTasks, lastSense);
      syncHud();
    });
    demoBannerEl.append(makeIcon(doc, 'spark', 13), demoBannerTextEl, stopDemoBtn);

    // Toast notification
    toastEl = el(doc, 'div', 'rpg-toast');
    toastEl.hidden = true;

    // Smart Floating Cursor Inspection Card
    hoverCardEl = el(doc, 'div', 'rpg-hover-card');
    hoverCardEl.hidden = true;

    // PR Quest Scroll Popover
    questPopEl = el(doc, 'section', 'rpg-quest-popover');
    questPopEl.setAttribute('aria-label', 'PR 任務捲軸詳情');
    questPopEl.hidden = true;

    // Bottom Center RPG Skill Action Bar + Combo Counter
    const bottomDock = el(doc, 'div', 'rpg-bottom-dock');
    comboBadgeEl = el(doc, 'div', 'rpg-combo-badge', 'COMBO x1');
    comboBadgeEl.hidden = true;

    const skillBar = el(doc, 'div', 'rpg-skill-bar');
    const slotDefs = [
      { key: 'primary', cap: RPG_SLOT_KEYCAPS.primary, label: '連斬', ult: false },
      { key: 'Q', cap: RPG_SLOT_KEYCAPS.Q, label: '技能1', ult: false },
      { key: 'W', cap: RPG_SLOT_KEYCAPS.W, label: '技能2', ult: false },
      { key: 'E', cap: RPG_SLOT_KEYCAPS.E, label: '技能3', ult: false },
      { key: 'R', cap: RPG_SLOT_KEYCAPS.R, label: '奧義', ult: true },
      { key: 'Space', cap: RPG_SLOT_KEYCAPS.Space, label: '閃步', ult: false },
    ];
    for (let i = 0; i < slotDefs.length; i += 1) {
      const sd = slotDefs[i];
      const btn = el(doc, 'button', `rpg-skill-slot ${sd.ult ? 'is-ult' : ''}`.trim());
      btn.type = 'button';
      btn.dataset.rpgSlot = sd.key;
      const accentEl = el(doc, 'span', 'rpg-slot-accent');
      const capEl = el(doc, 'span', 'rpg-slot-cap', sd.cap);
      const nameEl = el(doc, 'span', 'rpg-slot-name', sd.label);
      const cdFillEl = el(doc, 'span', 'rpg-slot-cd-fill');
      const cdTextEl = el(doc, 'span', 'rpg-slot-cd-text', '');
      btn.append(accentEl, capEl, nameEl, cdFillEl, cdTextEl);
      btn.addEventListener('click', () => {
        audio.unlock();
        if (sd.key === 'primary') sim.triggerPrimaryAttack();
        else sim.castSlot(sd.key);
        syncHud();
      });
      slotNodes.set(sd.key, { btn, accentEl, nameEl, cdFillEl, cdTextEl });
      skillBar.append(btn);
    }

    // E Interact Slot (the same key that inspects / interacts in the office)
    const fBtn = el(doc, 'button', 'rpg-skill-slot is-utility');
    fBtn.type = 'button';
    fBtn.dataset.rpgUtility = 'interact';
    fBtn.append(
      el(doc, 'span', 'rpg-slot-accent'),
      el(doc, 'span', 'rpg-slot-cap', 'E'),
      el(doc, 'span', 'rpg-slot-name', '互動'),
    );
    fBtn.addEventListener('click', () => {
      audio.unlock();
      sim.interactNearest(128);
    });
    skillBar.append(fBtn);

    const hintStrip = el(
      doc,
      'div',
      'rpg-hint-strip',
      RPG_HINT_TEXT,
    );
    bottomDock.append(comboBadgeEl, skillBar, hintStrip);

    // Bottom-Right Interactive Minimap
    const minimapBox = el(doc, 'div', 'rpg-minimap-box');
    const mmHead = el(doc, 'div', 'rpg-minimap-head');
    const zoomOutBtn = el(doc, 'button', 'rpg-mini-btn', '-');
    zoomOutBtn.type = 'button';
    zoomOutBtn.addEventListener('click', () => {
      const vw = stageEl.clientWidth || 1280;
      const vh = stageEl.clientHeight || 640;
      zoomCameraAt(camera, 1 / 1.18, vw * 0.5, vh * 0.5, vw, vh);
    });
    zoomReadoutEl = el(doc, 'span', 'rpg-zoom-readout', '105%');
    const zoomInBtn = el(doc, 'button', 'rpg-mini-btn', '+');
    zoomInBtn.type = 'button';
    zoomInBtn.addEventListener('click', () => {
      const vw = stageEl.clientWidth || 1280;
      const vh = stageEl.clientHeight || 640;
      zoomCameraAt(camera, 1.18, vw * 0.5, vh * 0.5, vw, vh);
    });
    followBtn = el(doc, 'button', 'rpg-mini-btn is-active');
    followBtn.type = 'button';
    followBtn.append(makeIcon(doc, 'follow', 11), el(doc, 'span', null, '跟隨'));
    followBtn.addEventListener('click', () => {
      camera.followActive = true;
      camera.targetZoom = Math.max(0.95, camera.targetZoom);
    });
    mmHead.append(zoomOutBtn, zoomReadoutEl, zoomInBtn, followBtn);

    minimapCanvas = el(doc, 'canvas', 'rpg-minimap-canvas');
    minimapCanvas.width = MINIMAP_W;
    minimapCanvas.height = MINIMAP_H;
    minimapCtx = minimapCanvas.getContext('2d');
    minimapBox.append(mmHead, minimapCanvas);

    // Slide-Over Right Drawer (Emergency Bounty / Wardrobe / Skill Book / Bestiary / Guild Hall)
    drawerEl = el(doc, 'aside', 'rpg-drawer');
    drawerEl.hidden = true;
    const dHead = el(doc, 'div', 'rpg-drawer-head');
    drawerTitleEl = el(doc, 'h3', 'rpg-drawer-title', '');
    const dClose = el(doc, 'button', 'rpg-icon-btn');
    dClose.type = 'button';
    dClose.setAttribute('aria-label', '關閉面板');
    dClose.append(makeIcon(doc, 'close', 14));
    dClose.addEventListener('click', closeDrawer);
    dHead.append(drawerTitleEl, dClose);
    drawerBodyEl = el(doc, 'div', 'rpg-drawer-body');
    drawerEl.append(dHead, drawerBodyEl);

    stageEl.append(
      canvasEl,
      demoBannerEl,
      toastEl,
      hoverCardEl,
      questPopEl,
      bottomDock,
      minimapBox,
      drawerEl,
    );
    rootEl.append(topHud, stageEl);
    rootEl.getRpgViewSnapshot = () => getDebugState();
    rootEl._rpgDebug = {
      sim,
      camera,
      renderer,
      command,
      openDrawer,
      showDrawer,
      closeDrawer,
      focusStation,
      openQuestPopover,
      openProject,
      closeQuestPopover,
      triggerDemo,
      getDebugState,
    };
  }

  // --------------------------------------------------------------------------
  // Public Lifecycle API: mount, unmount, updateData, triggerDemo, getDebugState
  // --------------------------------------------------------------------------

  function mount() {
    if (mounted || !container) return rootEl;
    mounted = true;
    selectManager = createSelectManager(doc);
    buildDom();
    container.replaceChildren(rootEl);
    adoptSiteTheme();
    // Any pointer or wheel input anywhere in the guild (stage, HUD, drawers) keeps the stage at full frame rate
    for (const type of ['pointerdown', 'pointermove', 'wheel']) {
      rootEl.addEventListener?.(type, noteInput, { capture: true, passive: true });
    }

    canvasEl.addEventListener('pointerdown', onCanvasPointerDown);
    canvasEl.addEventListener('pointermove', onCanvasPointerMove);
    canvasEl.addEventListener('pointerup', onCanvasPointerUp);
    canvasEl.addEventListener('pointerleave', () => {
      hoveredTarget = null;
      if (hoverCardEl) hoverCardEl.hidden = true;
    });
    canvasEl.addEventListener('wheel', onCanvasWheel, { passive: false });

    minimapCanvas.addEventListener('pointerdown', (ev) => {
      isDraggingMinimap = true;
      panCameraFromMinimapEvent(ev);
    });
    minimapCanvas.addEventListener('pointermove', (ev) => {
      if (isDraggingMinimap) panCameraFromMinimapEvent(ev);
    });
    const onGlobalPointerUp = () => {
      isDraggingMinimap = false;
      if (pointerDownInfo) {
        pointerDownInfo = null;
        isDragging = false;
        canvasEl?.classList.remove('is-dragging');
      }
    };
    const win = doc.defaultView || globalThis;
    win.addEventListener?.('pointerup', onGlobalPointerUp);
    win.addEventListener?.('keydown', onKeyDown);
    win.addEventListener?.('keyup', onKeyUp);
    win.addEventListener?.('blur', releaseHeldKeys);
    doc.addEventListener?.('visibilitychange', onVisibilityChange);
    win.addEventListener?.('resize', resizeCanvas);
    rootEl._cleanupGlobal = () => {
      win.removeEventListener?.('pointerup', onGlobalPointerUp);
      win.removeEventListener?.('keydown', onKeyDown);
      win.removeEventListener?.('keyup', onKeyUp);
      win.removeEventListener?.('blur', releaseHeldKeys);
      doc.removeEventListener?.('visibilitychange', onVisibilityChange);
      win.removeEventListener?.('resize', resizeCanvas);
    };

    stageSize.w = 0;
    stageSize.h = 0;
    if (typeof globalThis.ResizeObserver === 'function') {
      resizeObserver = new globalThis.ResizeObserver(() => resizeCanvas());
      resizeObserver.observe(stageEl);
    }
    resizeCanvas();

    syncHud();
    syncBountyButton();
    bootstrapWorldAndState();
    command.start();
    if (typeof onRegisterCommands === 'function') onRegisterCommands(() => command.paletteCommands());

    lastTs = 0;
    if (typeof globalThis.requestAnimationFrame === 'function') {
      rafId = globalThis.requestAnimationFrame(tickFrame);
    }
    return rootEl;
  }

  // The canvas wears the site's own status hues and font stacks: read off the page once, on mount
  function adoptSiteTheme() {
    const win = doc?.defaultView || globalThis;
    if (!rootEl || typeof win.getComputedStyle !== 'function') return;
    let style = null;
    try {
      style = win.getComputedStyle(rootEl);
    } catch {
      return;
    }
    const read = (name) => String(style?.getPropertyValue?.(name) || '').trim();
    renderer.setTheme({
      state: {
        blocked: read('--state-blocked'),
        active: read('--state-active'),
        queued: read('--state-queued'),
        done: read('--state-done'),
      },
      fonts: { mono: read('--font-mono'), sans: read('--font-sans') },
    });
  }

  function unmount() {
    if (!mounted) return;
    if (sceneReady) saveRpgScene(doc.defaultView || globalThis, sim, camera);
    mounted = false;
    if (typeof onRegisterCommands === 'function') onRegisterCommands(null);
    command.dispose();
    bountyBtn = null;
    bountyCountEl = null;
    if (stateRefreshTimer && typeof globalThis.clearTimeout === 'function') {
      globalThis.clearTimeout(stateRefreshTimer);
    }
    stateRefreshTimer = 0;
    for (const [id, release] of pendingWaits) {
      if (typeof globalThis.clearTimeout === 'function') globalThis.clearTimeout(id);
      release();
    }
    pendingWaits.clear();
    if (rafId && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (rootEl?._cleanupGlobal) {
      rootEl._cleanupGlobal();
    }
    if (selectManager) {
      selectManager.dispose();
      selectManager = null;
    }
    keyState.releaseAll();
    dashGate.cancel();
    slotNodes.clear();
    toolbarBtns.clear();
    renderer.dispose();
    audio.dispose();
    if (container && rootEl && rootEl.parentNode === container) {
      container.removeChild(rootEl);
    }
    rootEl = null;
  }

  function updateData(tasks = [], sense = null) {
    lastTasks = Array.isArray(tasks) ? tasks : [];
    lastSense = sense || null;
    if (!initialTasksHydrated && lastTasks.length > 0) {
      initialTasksHydrated = true;
      for (let i = 0; i < lastTasks.length; i += 1) {
        const t = lastTasks[i];
        const st = String(t?.state || t?.status || '').trim().toLowerCase();
        if (t?.id && (st === 'closed' || st === 'shipped' || st === 'done' || st === 'merged')) {
          const tid = String(t.id);
          initialClosedIds.add(tid);
          sim.completedTaskIds.add(tid);
        }
      }
    }
    // Mounted but the world is still loading: the tasks are kept, and bootstrapWorldAndState syncs them as its
    // last step, once the world they belong to is in place.
    if (mounted && !worldSettled) return;
    if (!sim.demo.active) {
      sim.syncTasks(lastTasks, lastSense);
      syncHud();
      if (activeDrawer === 'project') command.renderScroll();
      maybeAutoSyncLiveShippedTasks(lastTasks);
      scheduleClassificationRefresh();
    }
    // A new task feed is the moment to look again at what waits on the owner (no more often than the asks cache)
    if (mounted) command.ensureFresh();
  }

  function triggerDemo() {
    audio.unlock();
    const res = sim.startDemoScenario();
    camera.followActive = true;
    syncHud();
    showToast('互動實況演示已啟動：6 階段完整魔導世界流程！', 3.4);
    return res;
  }

  function getDebugState() {
    const snap = sim.getSnapshot();
    return {
      mounted,
      worldSource: sim.world.source,
      worldSize: { width: WORLD_W, height: WORLD_H },
      controlledId: snap.controlledId,
      player: {
        x: snap.player.x,
        y: snap.player.y,
        level: snap.player.level,
        paragon: snap.player.paragon,
        gold: snap.player.gold,
        crystals: snap.player.crystals,
      },
      heroesCount: snap.heroes.length,
      monstersCount: snap.monsters.length,
      bannersCount: snap.banners.length,
      lod: snap.lod,
      frame: governor.getStats(frameClockMs),
      drawerInsetPx,
      skillsCount: sim.skillRegistry.size,
      demo: snap.demo,
      activeDrawer,
      beacon: snap.beacon,
      bounty: command.getDebugState(),
      camera: { x: camera.x, y: camera.y, zoom: camera.zoom, followActive: camera.followActive },
      assets: renderer.getAssetStatus(),
      renderStats: renderer.getStats(),
      audioEnabled: audio.isEnabled(),
    };
  }

  return {
    mount,
    unmount,
    updateData,
    triggerDemo,
    getDebugState,
  };
}
