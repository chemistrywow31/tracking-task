// Deterministic Simulation Engine for tt Office World (Wave 2B).
// Pure native ES Module (zero external deps, headless Node/Browser compatible).
// Drives Boss WASD/click controls, real-data room aggregation, Mailroom A* Couriers,
// Central Atrium Lounge autonomous FSM, and repeatable 8-step Demo Choreography.

import { getLang, localizeBuiltinPipeline, t as tr } from '../i18n.js';
import {
  TILE_SIZE,
  MAX_SEATS_PER_FLOOR,
  MAX_PROJECTS_PER_FLOOR,
  computeOfficeFloorplan,
  getRoomAtWorldPos,
  getRoomForTask,
  isProjectPodStage,
  getStationById,
  findInteractiveStationAt,
  tileCenterToWorld,
} from './office-layout.js';
import {
  isWalkableTile,
  findNearestWalkableTile,
  findWorldPath,
  canStandAtWorldPos,
  hasLineOfSight,
  findNearestStandableWorldPos,
  moveWithWallSlide,
} from './office-pathfind.js';
import {
  composeAvatar,
  validateAvatarPatch,
  isValidCharacterId,
} from './office-avatar.js';

export const DEMO_STEP_COUNT = 8;
export const DEMO_STEP_DURATION_MS = 4500;

// Seated Boss action per desk state: a short stamp after an approval / dispatch, reviewing the clipboard while the
// Command Deck is open, thinking while decisions wait with the deck closed, otherwise rocking with a coffee break
// now and then. Changing which chair-actor action a state shows is an edit to this table only; a character without
// review / stamp / coffee art shows think / happy / rock instead (SEAT_ACTION_FALLBACKS in office-rig.js).
export const BOSS_SEAT_EMOTIONS = Object.freeze({
  idle: 'rock',
  coffee: 'coffee',
  pending: 'think',
  review: 'review',
  success: 'stamp',
});
export const BOSS_SEAT_SUCCESS_MS = 800;
// Idle rhythm, counted from the moment the desk went quiet: rock for 18s, sip coffee for 6s, repeat
export const BOSS_COFFEE_CYCLE_MS = 24000;
export const BOSS_COFFEE_BREAK_MS = 6000;

export function resolveBossSeatEmotion(desk = {}) {
  if (desk.succeeding) return BOSS_SEAT_EMOTIONS.success;
  if (desk.hudOpen) return BOSS_SEAT_EMOTIONS.review;
  if (Number(desk.pendingDecisions) > 0) return BOSS_SEAT_EMOTIONS.pending;
  const idleMs = Math.max(0, Number(desk.idleMs) || 0) % BOSS_COFFEE_CYCLE_MS;
  return idleMs >= BOSS_COFFEE_CYCLE_MS - BOSS_COFFEE_BREAK_MS ? BOSS_SEAT_EMOTIONS.coffee : BOSS_SEAT_EMOTIONS.idle;
}

const DEFAULT_DT_MS = 1000 / 60;
const MAX_DT_MS = 200;
const BOSS_RADIUS = 7;
const BOSS_REBUILD_RESCUE_PX = 160;
const INTERACT_ENTER_SEC = 0.32;
const INTERACT_EXIT_SEC = 0.25;
const INTERACT_EXIT_KEYS_SEC = 0.12;
// Seat glides longer than the classic <=96px hop (inner war / review seats are entered from the table's west
// side, ~130px away) get proportionally more time so the agent walks in instead of zipping across the table.
const INTERACT_ENTER_MAX_SPEED_PX_S = 300; // 96px / 0.32s
const INTERACT_EXIT_MAX_SPEED_PX_S = 384; // 96px / 0.25s
const BOSS_NEAR_TILES = 1.4;
const BOSS_SPEED_PX_S = 220;
// WASD eases in / out instead of snapping: 220 px/s is reached (and shed) in ~92 ms.
const BOSS_ACCEL_PX_S2 = 2400;
const COURIER_SPEED_PX_S = 340;
const COURIER_ROAM_SPEED_PX_S = 115;
const AGENT_WALK_SPEED_PX_S = 185;
const AGENT_JOG_SPEED_PX_S = 260;

const COURIER_ROAM_WAYPOINTS = Object.freeze([
  Object.freeze({ wx: 1228, wy: 860 }),  // Near espresso bar
  Object.freeze({ wx: 1180, wy: 636 }),  // Terrazzo concourse center
  Object.freeze({ wx: 1520, wy: 864 }),  // Open lounge area
  Object.freeze({ wx: 680, wy: 636 }),   // Terrazzo concourse west
  Object.freeze({ wx: 1916, wy: 644 }),  // Near outdoor skyline balcony entrance (east landing)
  Object.freeze({ wx: 1228, wy: 1080 }), // Central spine south
  Object.freeze({ wx: 1580, wy: 1110 }), // North of SRE glass room
  Object.freeze({ wx: 820, wy: 712 }),   // Open-plan upper apron
]);

const COURIER_IDLE_BUBBLES = Object.freeze([
  '待命中，逛一下',
  '看下風景',
  '等新單派發',
]);

const DOOR_TRIGGER_RADIUS_PX = 105;
const DOOR_GLIDE_DURATION_SEC = 0.28;
export const GLASS_DOORWAYS = Object.freeze([
  Object.freeze({ id: 'war', orientation: 'horizontal', xMin: 340, xMax: 464, y: 574, cx: 402, cy: 574 }),
  Object.freeze({ id: 'boss', orientation: 'horizontal', xMin: 808, xMax: 942, y: 574, cx: 875, cy: 574 }),
  Object.freeze({ id: 'review', orientation: 'horizontal', xMin: 1312, xMax: 1448, y: 574, cx: 1380, cy: 574 }),
  Object.freeze({ id: 'balcony', orientation: 'horizontal', xMin: 1764, xMax: 1908, y: 574, cx: 1836, cy: 574 }),
  Object.freeze({ id: 'sre', orientation: 'vertical', x: 1392, yMin: 1168, yMax: 1344, cx: 1392, cy: 1256 }),
]);

const COURIER_POOL_SIZE = 3;
const MAX_PARTICLES = 80;
const MAX_LOGS = 25;
const MAX_SEEN_HANDOFFS = 300;
const MAX_COURIER_QUEUE = 32;
const NEARBY_BOT_RADIUS_PX = 115;
const REPLY_BUBBLE_TICKS = 240;
const DEPLOY_FLASH_TICKS = 96;
const SRE_DEPLOY_FLASH_SEC = 1.6;
const COURIER_DROPOFF_SEC = 0.45;
const CELEBRATE_TICKS = 60;
const ALERT_PAUSE_TICKS = 8;
const WORK_GRACE_TICKS = 240;
const LOUNGE_SWITCH_MIN_TICKS = 160;
const LOUNGE_SWITCH_MAX_TICKS = 320;
// A courier only runs for an event that is still news. The live feed reaches the floor within a second or two;
// the dispatcher's mail signal is published by the sensor, which runs every couple of minutes, so it is allowed
// as long as the sensor itself counts as live. Anything older is kept as seen and never animated: no replay after
// a reload, a reconnect, a hidden tab or a queue that backed up behind the three couriers.
const COURIER_EVENT_FRESH_SEC = 60;
const SENSE_DISPATCH_FRESH_SEC = 180;
const MAX_TASK_ARRIVALS = 400;

const REWORK_DOC_COLOR = '#c83226';
const SHIP_DOC_COLOR = '#267352';

const PROJECT_ACCENTS = Object.freeze([
  '#2b5ca8',
  '#c44133',
  '#267352',
  '#c7881a',
  '#5750a8',
  '#1e7c85',
  '#b55532',
  '#7c437f',
]);

const ROOM_TYPE_ACCENTS = Object.freeze({
  boss_suite: '#d9a426',
  atrium_lounge: '#b55532',
  exec_suite: '#5750a8',
  multi_desk: '#2b5ca8',
  studio_lab: '#1e7c85',
  review_gallery: '#c7881a',
  publish_gate: '#267352',
});

const CONFETTI_COLORS = Object.freeze([
  '#267352',
  '#3ec27d',
  '#d9a426',
  '#f2c45a',
  '#fffdf7',
]);

const LOUNGE_ACTIVITY_META = Object.freeze({
  coffee: Object.freeze({
    pose: 'coffee',
    label: '咖啡吧喝手沖',
    bubbles: Object.freeze(['續杯咖啡', '手沖剛好']),
  }),
  tv: Object.freeze({
    pose: 'tv',
    label: '沙發看劇院電視',
    bubbles: Object.freeze(['看一下進度', '這段不錯']),
  }),
  nap: Object.freeze({
    pose: 'nap',
    label: '午睡躺床小憩',
    bubbles: Object.freeze([]),
  }),
  smoke: Object.freeze({
    pose: 'smoke',
    label: '景觀陽台放風',
    bubbles: Object.freeze(['吹個夜風', '看夜景透氣']),
  }),
  watercooler: Object.freeze({
    pose: 'watercooler',
    label: '陽台吧台聊近況',
    bubbles: Object.freeze(['喝口水', '聊一下架構']),
  }),
});

export const DEFAULT_OFFICE_BLUEPRINT = Object.freeze({
  id: 'software-factory',
  name: '軟體工程產線',
  theme: 'factory',
  builtin: true,
  sensing: Object.freeze({ worktree_roles: true, pr_ci: true }),
  stages: Object.freeze([
    Object.freeze({ key: 'dispatch', label: '總指揮派工', short_label: '派工', room: 'exec_suite', staffing: 'singleton', state_hint: 'running' }),
    Object.freeze({ key: 'spec', label: '指揮官室', short_label: '規劃', room: 'exec_suite', staffing: 'singleton', state_hint: 'running' }),
    Object.freeze({ key: 'dev', label: '專案開發線', short_label: '開發', room: 'multi_desk', staffing: 'per_project', state_hint: 'running' }),
    Object.freeze({ key: 'test', label: '測試台', short_label: '測試', room: 'studio_lab', staffing: 'singleton', state_hint: 'running' }),
    Object.freeze({ key: 'review', label: '審查關', short_label: '審查', room: 'review_gallery', staffing: 'singleton', state_hint: 'review' }),
    Object.freeze({ key: 'deploy', label: 'SRE 部署', short_label: '部署', room: 'studio_lab', staffing: 'singleton', state_hint: 'running' }),
    Object.freeze({ key: 'done', label: '出貨口', short_label: '交付', room: 'publish_gate', staffing: 'terminal', state_hint: 'closed' }),
  ]),
});

const NON_DEV_LINE_PROJECTS = new Set(['ops', 'sre']);
const REVIEW_RE = /審查|審核|架構審|獨立審|code\s*review|\breview\b|終審/i;
const DEPLOY_RE = /部署|上線|發布|維運|巡檢|重啟|憑證|\bsre\b|\bdeploy\b|\brollout\b/i;
const TEST_RE = /測試|實測|驗證(?!策略|計畫|條件|標準|邊界)|驗收(?!條件|標準|邊界)|煙霧|截圖|回歸|\bci\b|pytest|vitest|unittest|smoke|\be2e\b/i;
const SPEC_RE = /規劃|規格|調研|設計|拆刀|盤點|藍圖|\bspec\b|\bplan\b/i;
const DEV_RE = /開發|實作|修復|重構|編碼|切版|實裝|\bimplement\b|\bbuild\b|\bcode\b|\bfix\b/i;
const WORKER_EXPLICIT_ROLE_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*?[-_](dispatch|triage|assign|rev|review|test|qa|e2e|spec|plan|grill|dev|sre|deploy)(?:[-_]|$)/i;
const WORKER_EXPLICIT_ROLE_STAGE = Object.freeze({
  dispatch: 'dispatch',
  triage: 'dispatch',
  assign: 'dispatch',
  rev: 'review',
  review: 'review',
  test: 'test',
  qa: 'test',
  e2e: 'test',
  spec: 'spec',
  plan: 'spec',
  grill: 'spec',
  dev: 'dev',
  sre: 'deploy',
  deploy: 'deploy',
});
const WORKER_REVIEW_RE = /(?:^|[-_/])(?:rev|review)(?:$|[-_/])|reviewer|verify[-_]pr/i;
const WORKER_TEST_RE = /(?:^|[-_/])(?:test|qa|e2e|smoke|verify)(?:$|[-_/])/i;
const WORKER_SPEC_RE = /(?:^|[-_/])(?:spec|plan|grill|design)(?:$|[-_/])/i;
const WORKER_DEPLOY_RE = /(?:\b|[-_])(?:sre|deploy|rollout)(?:\b|[-_])/i;
const GENERIC_NEXT_RE = /^(?:待派工|推進中|可隨時派工|可立即派工|可派工|待領取|待處理|進行中)$/;

const DEMO_PROJECTS = Object.freeze([
  Object.freeze({ id: 'alpha', label: 'Alpha 核心' }),
  Object.freeze({ id: 'beta', label: 'Beta 介面' }),
  Object.freeze({ id: 'gamma', label: 'Gamma 資料' }),
  Object.freeze({ id: 'delta', label: 'Delta 排程' }),
  Object.freeze({ id: 'epsilon', label: 'Epsilon 引擎' }),
  Object.freeze({ id: 'zeta', label: 'Zeta 雲端' }),
]);

const DEMO_CAPTIONS = Object.freeze([
  '1/8 全公司就位：開放式工作站開工中，閒置同事於咖啡吧、劇院電視區、午睡床與景觀陽台放風',
  '2/8 老闆於玻璃套房派發新規格 -> 收發小弟穿過水磨石長廊送往戰略會議室',
  '3/8 戰略室拆出 2 個並行任務 -> 雙收發小弟送往 Beta 與 Gamma 工作站，休息區工程師彈出 ! 返回開工',
  '4/8 Alpha 完成開發 -> 收發小弟沿主通道護送成品資料夾前往審查設計室驗證',
  '5/8 Beta 進度達標 -> 收發小弟送往審查設計室進行最終審查',
  '6/8 審查設計室要求修正 -> 收發小弟手持紅章退件夾退回 Alpha 開放工作站',
  '7/8 Alpha 複審過關 -> 收發小弟護送核准文件進入 SRE 玻璃機房，正式機綠燈慶祝上線',
  '8/8 Delta 專案完工 -> 閒置工程師散步前往咖啡吧與戶外景觀陽台放鬆',
]);

// ---------------------------------------------------------------- Pure Helpers

export function createSeededRng(seed = 0x517cc1b7) {
  let s = (Number(seed) >>> 0) || 0x517cc1b7;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashString(input) {
  const str = String(input ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function projectAccentColor(projectId) {
  const key = String(projectId || '').trim().toLowerCase();
  if (!key) return PROJECT_ACCENTS[0];
  return PROJECT_ACCENTS[hashString(key) % PROJECT_ACCENTS.length];
}

function roomAccentColor(room) {
  if (!room) return PROJECT_ACCENTS[0];
  if (room.kind === 'project' && room.projectId) {
    return projectAccentColor(room.projectId);
  }
  return ROOM_TYPE_ACCENTS[room.roomType] || PROJECT_ACCENTS[hashString(room.id) % PROJECT_ACCENTS.length];
}

function normalizeBlueprint(blueprint) {
  if (blueprint && typeof blueprint === 'object' && Array.isArray(blueprint.stages) && blueprint.stages.length > 0) {
    return blueprint;
  }
  return DEFAULT_OFFICE_BLUEPRINT;
}

function isSoftwareFactoryBlueprint(blueprint) {
  if (!blueprint || typeof blueprint !== 'object') return true;
  return blueprint.id === 'software-factory' || Boolean(blueprint.sensing?.pr_ci);
}

function normalizeBossOverrides(overrides) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    return {};
  }
  const adapted = { ...overrides };
  if (adapted.skin && !adapted.skinTone && !adapted.skin_tone) {
    adapted.skinTone = adapted.skin;
  }
  return validateAvatarPatch(adapted);
}

function normalizeProjectList(projects) {
  if (!Array.isArray(projects)) return [];
  const byLower = new Map();
  const out = [];
  for (const item of projects) {
    if (!item) continue;
    let id = '';
    let label = '';
    let archived = false;
    if (typeof item === 'string') {
      id = item.trim();
      label = id;
    } else if (typeof item === 'object') {
      archived = Boolean(item.archived);
      id = String(item.id || item.project || '').trim();
      label = String(item.label || item.name || id).trim();
    }
    if (!id || archived) continue;
    const lower = id.toLowerCase();
    const existing = byLower.get(lower);
    if (existing) {
      // Keep one canonical project entry per case-insensitive id; upgrade label if newly supplied.
      if ((!existing.label || existing.label === existing.id) && label && label !== id) {
        existing.label = label;
      }
      continue;
    }
    const entry = { id, label: label || id };
    byLower.set(lower, entry);
    out.push(entry);
  }
  return out;
}

function extractProjectsFromFloorplan(fplan) {
  if (!fplan || !Array.isArray(fplan.rooms)) return [];
  const seen = new Set();
  const out = [];
  for (const r of fplan.rooms) {
    if (r.kind === 'project' && r.projectId && !seen.has(r.projectId)) {
      seen.add(r.projectId);
      out.push({ id: r.projectId, label: r.label || r.projectId });
    }
  }
  return out;
}

function extractSeatCountsFromFloorplan(fplan) {
  const counts = Object.create(null);
  if (!fplan || !Array.isArray(fplan.rooms)) return counts;
  for (const r of fplan.rooms) {
    if (r.kind === 'project' && r.projectId) {
      counts[r.projectId] = Math.max(counts[r.projectId] || 0, Array.isArray(r.seats) ? r.seats.length : 1);
    }
  }
  return counts;
}

function buildStageSignature(bp) {
  return bp.stages
    .map((s) => `${s.key}:${s.room || ''}:${s.staffing || ''}:${s.label || ''}`)
    .join(',');
}

function buildLayoutSignature(blueprint, projectList, workerCountsByProject, floorIndex = 0) {
  const bp = normalizeBlueprint(blueprint);
  const isSw = isSoftwareFactoryBlueprint(bp) ? '1' : '0';
  const stageSig = buildStageSignature(bp);
  const projSig = projectList
    .map((p) => `${p.id}=${p.label}:${Math.max(1, Math.min(4, Number(workerCountsByProject[p.id]) || 1))}`)
    .join(',');
  return `${bp.id || 'software-factory'}|sw=${isSw}|f=${Math.max(0, Math.floor(Number(floorIndex) || 0))}|${stageSig}|${projSig}`;
}

function parsePriority(raw, fallback = 2) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function truncateText(text, maxLen = 18) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

function extractCurrentStep(text) {
  const raw = String(text || '');
  const head = raw.split(/→|->|；|;|\n/)[0] || '';
  return head.trim();
}

function inferWorkerStageFromName(worktreeName, fallback = 'dev') {
  const raw = String(worktreeName || '').trim();
  if (!raw) return fallback;
  const explicit = WORKER_EXPLICIT_ROLE_RE.exec(raw);
  if (explicit) {
    return WORKER_EXPLICIT_ROLE_STAGE[explicit[1].toLowerCase()] || fallback;
  }
  if (WORKER_REVIEW_RE.test(raw)) return 'review';
  if (WORKER_TEST_RE.test(raw)) return 'test';
  if (WORKER_SPEC_RE.test(raw)) return 'spec';
  if (WORKER_DEPLOY_RE.test(raw)) return 'deploy';
  if (/(?:^|[-_/])(?:dev|develop)(?:$|[-_/])/i.test(raw)) return 'dev';
  return fallback;
}

function workerNameOf(w) {
  if (!w) return '';
  if (typeof w === 'string') return w.trim();
  return String(w.worktree || w.worker || w.name || w.handle || w.label || '').trim();
}

// One worker is one (project, worktree) pair: two projects may each run a worktree of the same name, and
// each of those is a worker of its own. A bare name is never the identity.
function workerKeyOf(project, name) {
  return `${String(project || '').trim()}::${name}`;
}

// The fresh active workers, indexed by how each can be tied to a ledger task: the task it names (task_id) comes
// first; its name stands for a task only when it names none, and for one task at most (taken: the keys of the
// workers already standing for a task). Of several workers by one name the one in the task's own project is
// the task's; a worker of another project is taken only when no in-progress task of its own project carries
// its name (workingTasks). sensorLive: the sensor itself put the name on the task, so a worker by that name
// that names another task counts too. Returns the worker ({ key, name }) for a task, or null.
function buildWorkerBinding(activeWorkers, workingTasks = []) {
  const byTaskId = new Map();
  const byName = new Map();
  for (const w of Array.isArray(activeWorkers) ? activeWorkers : []) {
    const name = workerNameOf(w);
    if (!name) continue;
    const isObj = w && typeof w === 'object';
    const tid = isObj && w.task_id ? String(w.task_id).trim() : '';
    const worker = { key: workerKeyOf(isObj ? w.project : '', name), name, unbound: !tid };
    if (tid && !byTaskId.has(tid)) byTaskId.set(tid, worker);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(worker);
  }
  const claimOf = (task) => {
    const claimed = task && task.live_worker ? String(task.live_worker).trim() : '';
    return claimed ? workerKeyOf(task.project, claimed) : '';
  };
  const ownClaims = new Set(workingTasks.map(claimOf).filter(Boolean));
  return (task, taken = null, sensorLive = false) => {
    const tid = task && task.id ? String(task.id) : '';
    if (tid && byTaskId.has(tid)) return byTaskId.get(tid);
    const ownKey = claimOf(task);
    if (!ownKey) return null;
    const free = (byName.get(String(task.live_worker).trim()) || [])
      .filter((w) => (sensorLive || w.unbound) && !(taken && taken.has(w.key)));
    return free.find((w) => w.key === ownKey) || free.find((w) => !ownClaims.has(w.key)) || null;
  };
}

function hasUnmetDeps(task) {
  if (!task || typeof task !== 'object') return false;
  if (Array.isArray(task.unmet_deps) && task.unmet_deps.length > 0) return true;
  if (Array.isArray(task.unmet) && task.unmet.length > 0) return true;
  return false;
}

export function isTaskTrueStuck(task) {
  if (!task || typeof task !== 'object') return false;
  const st = String(task.state || '').trim().toLowerCase();
  if (st === 'closed') return false;
  if (st === 'blocked') return true;
  const liveState = String(task.live_state || '').trim().toLowerCase();
  if (liveState !== 'stalled') return false;
  const stall = String(task.stall_reason || '').trim().toLowerCase();
  const noWorkerStall = !stall || stall === 'none' || stall === 'no_active_worker';
  if (task._workerLive && noWorkerStall) return false;
  return true;
}

export function classifyTaskStatus(task) {
  if (!task || typeof task !== 'object') return null;
  const st = String(task.state || '').trim().toLowerCase();
  if (st === 'closed') return null;
  if (isTaskTrueStuck(task)) {
    return {
      tier: 'stuck',
      bucket: 'blocked',
      label: '卡住',
      tone: 'is-block',
    };
  }
  if (st === 'decision') {
    return {
      tier: 'decision',
      bucket: 'decision',
      label: '待拍板',
      tone: 'is-decision',
    };
  }
  if (st === 'running' || st === 'claiming' || st === 'saved' || st === 'review') {
    const workLabels = { running: '進行', claiming: '接手', saved: '交接', review: '審查' };
    return {
      tier: 'working',
      bucket: 'working',
      label: workLabels[st] || '進行',
      tone: 'is-work',
    };
  }
  const liveState = String(task.live_state || '').trim().toLowerCase();
  const stall = String(task.stall_reason || '').trim().toLowerCase();
  const noStall = !stall || stall === 'none';
  if (Boolean(task.paused)) {
    return {
      tier: 'waiting',
      bucket: 'queued',
      label: '已暫停',
      tone: 'is-wait',
    };
  }
  if ((st === 'waiting' || liveState === 'queued' || hasUnmetDeps(task)) && noStall) {
    return {
      tier: 'waiting',
      bucket: 'queued',
      label: hasUnmetDeps(task) ? '排隊中' : '等待中',
      tone: 'is-wait',
    };
  }
  return {
    tier: 'queued',
    bucket: 'queued',
    label: st === 'draft' ? '草稿' : '排隊',
    tone: 'is-queue',
  };
}

function isAlertTask(task) {
  if (!task || typeof task !== 'object') return false;
  const st = String(task.state || '').trim().toLowerCase();
  const liveState = String(task.live_state || '').trim().toLowerCase();
  const prCi = String(task.pr_ci || '').trim().toLowerCase();
  const stall = String(task.stall_reason || '').trim().toLowerCase();
  if (st === 'blocked') return true;
  if (prCi === 'fail' || prCi === 'conflict') return true;
  // A worker seen on the task right now takes back exactly one alert: "stalled, nobody on it"
  const noWorkerStall = !stall || stall === 'none' || stall === 'no_active_worker';
  if (task._workerLive && noWorkerStall) return false;
  if (liveState === 'stalled') return true;
  if (stall && stall !== 'none' && stall !== 'starved_project_idle' && stall !== 'backlog_aging') return true;
  return false;
}

// One rule for "is anyone really on this?" (zero fabricated live state). The sensor is in one of three states:
//   - fresh (a sense snapshot is present and not flagged stale): its claims are used. An in-progress task is live
//     when its live_state says so; any other live_state means nobody is on it, so its NPC does not animate while
//     the ledger counters keep counting the task;
//   - quiet (it reported before, and its last reading is now too old): nobody can vouch for its claims any more.
//     Its worker and bot lists are dropped, and a task stays live only on a claim sighted after the sensor's last
//     word (a direct agent heartbeat). Nothing else animates: in-progress is not the same as somebody on it;
//   - none (it never reported): this install has no sensing, and the ledger state decides as it always did.
// A task the server says nothing about (no live_state field) follows the ledger in every state.
export function isSenseFresh(senseData) {
  return Boolean(senseData && typeof senseData === 'object' && senseData.stale_sensor !== true);
}

// When the sensor's last reading was taken, if it has reported before and gone quiet since; null otherwise.
export function senseQuietSince(senseData) {
  if (!senseData || typeof senseData !== 'object' || senseData.stale_sensor !== true) return null;
  if (senseData.last_sense_at == null) return null;
  const at = Number(senseData.last_sense_at);
  return Number.isFinite(at) ? at : null;
}

export function isTaskLiveNow(task, senseFresh, quietSince = null) {
  if (!task || typeof task !== 'object') return false;
  // An untracked worker, or a task a fresh active worker is tied to (see applyWorldData): the worker is the proof
  if (task._untrackedLive || task._workerLive) return true;
  const liveState = String(task.live_state || '').trim().toLowerCase();
  if (!liveState) return true;
  if (quietSince != null) {
    if (liveState !== 'live') return false;
    if (task.live_seen_at == null) return true;
    const seen = Number(task.live_seen_at);
    return !Number.isFinite(seen) || seen > quietSince;
  }
  if (liveState === 'live') return true;
  return !senseFresh;
}

// Bots the fresh sensor reports as working in their own home folder, split by the seat that stands for them:
// the chief dispatcher has its own seat and signal, a bot of the sre project is the SRE operator, every other
// project / coordinator bot is a commander at work.
function splitWorkingBots(senseData, senseFresh) {
  const out = { commander: [], sre: [] };
  if (!senseFresh || !Array.isArray(senseData?.active_bots)) return out;
  const seen = new Set();
  for (const raw of senseData.active_bots) {
    if (!raw || typeof raw !== 'object') continue;
    const name = String(raw.name || '').trim();
    const role = String(raw.role || '').trim().toLowerCase();
    if (!name || role === 'dispatcher' || role === 'collab_bot') continue;
    const project = String(raw.project || '').trim();
    const key = `${name.toLowerCase()}|${project.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    (project.toLowerCase() === 'sre' ? out.sre : out.commander).push({ name, project, role });
  }
  return out;
}

function getCourierIdleBubbles() {
  return [tr('office.sim.idle.0'), tr('office.sim.idle.1'), tr('office.sim.idle.2')];
}

function getLoungeActivityMeta(activity) {
  const key = activity === 'tv' ? 'sofa' : activity === 'smoke' ? 'balcony' : activity === 'watercooler' ? 'bar' : (activity || 'coffee');
  const base = LOUNGE_ACTIVITY_META[activity] || LOUNGE_ACTIVITY_META.coffee;
  const bubbles = base.bubbles.length > 0
    ? [tr(`office.sim.spot.${key}.b0`), tr(`office.sim.spot.${key}.b1`)]
    : [];
  return {
    pose: base.pose,
    label: tr(`office.sim.spot.${key}.label`, null, base.label),
    bubbles,
  };
}

function getDemoCaption(step) {
  return tr(`office.sim.demo.${step}`, null, DEMO_CAPTIONS[step] || DEMO_CAPTIONS[0]);
}

function describeWorkingBots(bots, verb) {
  const list = Array.isArray(bots) ? bots : [];
  if (list.length === 0) return null;
  if (list.length === 1) {
    return { activityLabel: truncateText(`${list[0].name} ${verb}`, 24), speechBubble: verb };
  }
  const sep = getLang() === 'en' ? ', ' : '、';
  return {
    activityLabel: truncateText(tr('office.sim.bots_act', { count: list.length, verb, names: list.map((b) => b.name).join(sep) }), 28),
    speechBubble: tr('office.sim.bots_bub', { count: list.length, verb }),
  };
}

export function classifyTaskBucket(task) {
  if (!task || typeof task !== 'object') return null;
  const st = String(task.state || '').trim().toLowerCase();
  if (st === 'closed') return null;
  if (st === 'blocked' || isTaskTrueStuck(task)) {
    return 'blocked';
  }
  if (st === 'running' || st === 'claiming' || st === 'saved' || st === 'review') {
    return 'working';
  }
  if (st === 'decision') {
    return 'decision';
  }
  if (st === 'ready' || st === 'draft' || st === 'waiting' || Boolean(task.paused)) {
    return 'queued';
  }
  return 'queued';
}

function getBlueprintStagesInfo(blueprint) {
  const bp = normalizeBlueprint(blueprint);
  const stages = Array.isArray(bp.stages) ? bp.stages : DEFAULT_OFFICE_BLUEPRINT.stages;
  const workStages = stages.filter((s) => s && s.staffing !== 'terminal');
  const terminalStage = stages.find((s) => s && s.staffing === 'terminal') || stages[stages.length - 1];
  const workKeySet = new Set(workStages.map((s) => s.key));
  const stageIndexByKey = new Map();
  stages.forEach((s, idx) => {
    if (s && s.key) stageIndexByKey.set(s.key, idx);
  });
  const perProjectStage = workStages.find((s) => s.staffing === 'per_project') || workStages[Math.min(1, workStages.length - 1)] || workStages[0];
  const reviewStage = workStages.find((s) => s.state_hint === 'review' || s.room === 'review_gallery') || workStages[workStages.length - 1];
  const dispatchStage = workStages.find((s) => s.key === 'dispatch' || s.key === 'triage') || null;
  const specStage = workStages.find((s) => s.key === 'spec')
    || workStages.find((s) => s.room === 'exec_suite' && s !== dispatchStage)
    || workStages.find((s) => s.room === 'exec_suite')
    || workStages[0];
  const deployStage = workStages.find((s) => s.key === 'deploy' || s.key === 'sre') || null;
  const testStage = workStages.find(
    (s) => s.room === 'studio_lab' && s.staffing !== 'per_project' && s !== deployStage,
  ) || null;
  return {
    bp,
    stages,
    workStages,
    terminalStage,
    workKeySet,
    stageIndexByKey,
    perProjectStage,
    reviewStage,
    dispatchStage,
    specStage,
    testStage,
    deployStage,
  };
}

function resolveWorkStageAlias(rawStage, bpInfo) {
  const s = String(rawStage || '').trim().toLowerCase();
  if (!s) return '';
  if (bpInfo.workKeySet.has(s)) return s;
  if ((s === 'dispatch' || s === 'triage' || s === 'assign') && bpInfo.dispatchStage) {
    return bpInfo.dispatchStage.key;
  }
  if ((s === 'deploy' || s === 'sre' || s === 'ship') && bpInfo.deployStage) {
    return bpInfo.deployStage.key;
  }
  return '';
}

function resolveTaskStageKey(task, bpInfo, isSoftware, activeWorkers = []) {
  const { workStages, workKeySet, perProjectStage, reviewStage, dispatchStage, specStage, testStage, deployStage } = bpInfo;
  if (!task || typeof task !== 'object' || workStages.length === 0) {
    return perProjectStage?.key || workStages[0]?.key || 'dev';
  }

  const st = String(task.state || '').trim().toLowerCase();
  const prCi = String(task.pr_ci || '').trim().toLowerCase();
  const liveStage = String(task.live_stage || '').trim().toLowerCase();
  const explicitStage = String(task.stage || '').trim().toLowerCase();
  const seg = String(task.segment || '').trim().toLowerCase();
  const proj = String(task.project || '').trim().toLowerCase();

  const resolvedLiveStage = resolveWorkStageAlias(liveStage, bpInfo);
  if (resolvedLiveStage) {
    return resolvedLiveStage;
  }

  // Match bound live worker stage if available in software-factory mode.
  if (isSoftware && Array.isArray(activeWorkers) && activeWorkers.length > 0) {
    const tid = String(task.id || '').trim();
    const lw = String(task.live_worker || '').trim();
    // The worker that names the task comes first, then one by the task's worker name in the task's own
    // project, then one by that name elsewhere: a same-named worker of another project is somebody else.
    const candidates = [];
    for (const w of activeWorkers) {
      if (!w || typeof w !== 'object') continue;
      const wName = workerNameOf(w);
      const namesTask = Boolean(tid && w.task_id && String(w.task_id).trim() === tid);
      if (!namesTask && !(lw && wName && wName === lw)) continue;
      const rank = namesTask ? 0 : (String(w.project || '').trim().toLowerCase() === proj ? 1 : 2);
      candidates.push({ rank, w, wName });
    }
    candidates.sort((a, b) => a.rank - b.rank);
    for (const { w, wName } of candidates) {
      const wStage = String(w.stage || '').trim().toLowerCase() || inferWorkerStageFromName(wName);
      const resolvedWStage = resolveWorkStageAlias(wStage, bpInfo);
      if (resolvedWStage) {
        return resolvedWStage;
      }
    }
  }

  const resolvedExplicitStage = resolveWorkStageAlias(explicitStage, bpInfo);

  if (isSoftware) {
    if (st === 'review') {
      if (prCi === 'pending' && testStage && workKeySet.has(testStage.key)) {
        return testStage.key;
      }
      if (reviewStage) return reviewStage.key;
    }
    if (resolvedExplicitStage && dispatchStage && resolvedExplicitStage === dispatchStage.key) {
      return dispatchStage.key;
    }
    if (st === 'draft' && specStage) {
      return specStage.key;
    }
    if (resolvedExplicitStage && deployStage && resolvedExplicitStage === deployStage.key) {
      return deployStage.key;
    }
    if ((st === 'running' || st === 'claiming' || st === 'saved') && prCi === 'pending' && testStage) {
      return testStage.key;
    }
    if (resolvedExplicitStage) {
      return resolvedExplicitStage;
    }
    const nextStep = extractCurrentStep(task.next_action);
    const hasSpecificNext = Boolean(nextStep) && !GENERIC_NEXT_RE.test(nextStep);
    const lastStep = extractCurrentStep(task.last_action);
    if (hasSpecificNext) {
      if (REVIEW_RE.test(nextStep) && reviewStage) return reviewStage.key;
      if (deployStage && DEPLOY_RE.test(nextStep)) return deployStage.key;
      if (TEST_RE.test(nextStep) && testStage) return testStage.key;
      if (SPEC_RE.test(nextStep) && specStage) return specStage.key;
      if (DEV_RE.test(nextStep) && perProjectStage) return perProjectStage.key;
    }
    if (deployStage && lastStep && DEPLOY_RE.test(lastStep)) {
      return deployStage.key;
    }
    if (
      proj === 'sre' &&
      deployStage &&
      (st === 'ready' || st === 'running' || st === 'claiming' || st === 'saved' || st === 'blocked' || st === 'waiting' || st === 'decision')
    ) {
      return deployStage.key;
    }
    if (seg === 'ship' && reviewStage) return reviewStage.key;
    if (seg === 'spec' && specStage) return specStage.key;
    if (lastStep) {
      if (REVIEW_RE.test(lastStep) && reviewStage) return reviewStage.key;
      if (TEST_RE.test(lastStep) && testStage) return testStage.key;
      if (SPEC_RE.test(lastStep) && specStage) return specStage.key;
      if (DEV_RE.test(lastStep) && perProjectStage) return perProjectStage.key;
    }
    return perProjectStage?.key || workStages[0].key;
  }

  // Generic custom 3..6 stage blueprint resolution
  if (resolvedExplicitStage) {
    return resolvedExplicitStage;
  }
  if (st === 'review' && reviewStage) {
    return reviewStage.key;
  }
  if (st === 'draft') {
    return workStages[0].key;
  }
  const matchKeywords = (text) => {
    const step = extractCurrentStep(text);
    if (!step || GENERIC_NEXT_RE.test(step)) return '';
    const lower = step.toLowerCase();
    for (let i = workStages.length - 1; i >= 0; i -= 1) {
      const kws = Array.isArray(workStages[i].keywords) ? workStages[i].keywords : [];
      if (kws.some((kw) => kw && lower.includes(String(kw).toLowerCase()))) {
        return workStages[i].key;
      }
    }
    return '';
  };
  const kwNext = matchKeywords(task.next_action);
  if (kwNext) return kwNext;
  const kwLast = matchKeywords(task.last_action);
  if (kwLast) return kwLast;
  if (task.project && perProjectStage) return perProjectStage.key;
  return workStages[0].key;
}

function buildAuthenticTaskStatus(task) {
  if (!task || typeof task !== 'object') {
    return { activityLabel: tr('office.sim.standby'), speechBubble: null };
  }
  const st = String(task.state || '').trim().toLowerCase();
  const prCi = String(task.pr_ci || '').trim().toLowerCase();
  const stall = String(task.stall_reason || '').trim().toLowerCase();

  if (prCi === 'fail') {
    return { activityLabel: tr('office.sim.ci_fail_act'), speechBubble: tr('office.sim.ci_fail_bub') };
  }
  if (prCi === 'conflict') {
    return { activityLabel: tr('office.sim.conflict_act'), speechBubble: tr('office.sim.conflict_bub') };
  }
  if (prCi === 'pending') {
    return { activityLabel: tr('office.sim.ci_wait_act'), speechBubble: tr('office.sim.ci_wait_bub') };
  }
  if (stall === 'no_active_worker' && !task._workerLive) {
    return { activityLabel: tr('office.sim.no_worker_act'), speechBubble: tr('office.sim.no_worker_bub') };
  }
  if (task._untrackedLive) {
    const wLabel = truncateText(task.live_worker || task.title || 'Worker', 16);
    const bubble = task.agent ? truncateText(tr('office.sim.live_run_bub', { agent: task.agent }), 14) : tr('office.sim.running_bub');
    return { activityLabel: tr('office.sim.live_run_act', { worker: wLabel }), speechBubble: bubble };
  }
  const nextStep = extractCurrentStep(task.next_action);
  const title = truncateText(task.title || task.id || '', 18);
  if (st === 'review') {
    return {
      activityLabel: nextStep && !GENERIC_NEXT_RE.test(nextStep) ? truncateText(nextStep, 22) : tr('office.sim.review_act', { title }),
      speechBubble: tr('office.sim.review_bub'),
    };
  }
  if (nextStep && !GENERIC_NEXT_RE.test(nextStep)) {
    return {
      activityLabel: truncateText(nextStep, 22),
      speechBubble: truncateText(nextStep, 12),
    };
  }
  return {
    activityLabel: title ? tr('office.sim.started_act', { title }) : tr('office.sim.running_act'),
    speechBubble: truncateText(title || tr('office.sim.running_bub'), 12),
  };
}

function resolveDeptAgentSpec(room, isSoftware) {
  if (room.kind === 'terminal' || room.roomType === 'publish_gate') {
    if (isSoftware) {
      return {
        role: 'sre',
        avatarRole: 'shipper',
        label: tr('office.sim.role.sre'),
        seedKey: `dept:sre:${room.stageKey || room.id}`,
        idleLabel: tr('office.sim.remote_monitor'),
        terminalOnDuty: true,
      };
    }
    return {
      role: 'shipper',
      avatarRole: 'shipper',
      label: room.shortLabel || tr('office.sim.role.shipper'),
      seedKey: `dept:shipper:${room.stageKey || room.id}`,
      idleLabel: tr('office.sim.pub_standby'),
      terminalOnDuty: true,
    };
  }
  if (room.roomType === 'exec_suite') {
    return {
      role: 'commander',
      avatarRole: 'commander',
      label: isSoftware ? (room.hasDualSeats ? tr('office.commander_default') : tr('office.dispatcher_default')) : (room.shortLabel || tr('office.commander_default')),
      roleSubtitle: isSoftware ? tr('office.commander_sub') : (room.shortLabel || tr('office.sim.role.plan_short')),
      seedKey: `dept:commander:${room.stageKey || room.id}`,
      idleLabel: tr('office.sim.idle.plan'),
      terminalOnDuty: false,
    };
  }
  if (room.roomType === 'studio_lab') {
    return {
      role: 'qa',
      avatarRole: 'qa',
      label: isSoftware ? tr('office.sim.role.qa') : (room.shortLabel || tr('office.sim.role.lab')),
      seedKey: `dept:qa:${room.stageKey || room.id}`,
      idleLabel: tr('office.sim.idle.test'),
      terminalOnDuty: false,
    };
  }
  if (room.roomType === 'review_gallery') {
    return {
      role: 'architect',
      avatarRole: 'architect',
      label: isSoftware ? tr('office.sim.role.architect') : (room.shortLabel || tr('office.sim.role.reviewer')),
      seedKey: `dept:architect:${room.stageKey || room.id}`,
      idleLabel: tr('office.sim.idle.review'),
      terminalOnDuty: false,
    };
  }
  return {
    role: 'qa',
    avatarRole: 'qa',
    label: room.shortLabel || room.label || tr('office.sim.role.specialist'),
    seedKey: `dept:${room.stageKey || room.id}`,
    idleLabel: tr('office.sim.standby'),
    terminalOnDuty: false,
  };
}

function resolveDispatcherLabel(senseData = null, explicitLabel = '', explicitName = '') {
  const def = tr('office.dispatcher_default');
  const lbl = String(explicitLabel || senseData?.dispatcher_label || '').trim();
  if (lbl && lbl !== '總指揮' && lbl !== 'Chief Dispatcher') return lbl;
  const name = String(explicitName || senseData?.dispatcher_name || '').trim();
  if (name) return (name.endsWith('總指揮') || name.endsWith('Dispatcher')) ? name : `${name} ${def}`;
  return def;
}

function isDispatchStageKey(stageKey) {
  const k = String(stageKey || '').trim().toLowerCase();
  return k === 'dispatch' || k === 'triage' || k === 'assign';
}

function computeDispatcherRealSignal(senseData = null, dispatchWorkingTasks = []) {
  // Only a dispatch task somebody is really on counts (see isTaskLiveNow); with no sensing the ledger decides.
  const senseFresh = isSenseFresh(senseData);
  const quietSince = senseQuietSince(senseData);
  const activeTasks = (Array.isArray(dispatchWorkingTasks) ? dispatchWorkingTasks : [])
    .filter((t) => isTaskLiveNow(t, senseFresh, quietSince));
  const hasTask = activeTasks.length > 0;
  const hasSenseObj = Boolean(senseData && typeof senseData === 'object');
  const staleSensor = Boolean(hasSenseObj && senseData.stale_sensor === true);
  if (!hasSenseObj || staleSensor) {
    return {
      active: hasTask,
      botWorking: false,
      hasActiveBot: false,
      staleSensor,
      taskCount: activeTasks.length,
    };
  }
  const ds = senseData.dispatcher_status && typeof senseData.dispatcher_status === 'object'
    ? senseData.dispatcher_status
    : null;
  const botWorking = Boolean(
    ds && (ds.bot_working === true || (ds.bot_working === undefined && ds.active === true)),
  );
  const hasActiveBot = Array.isArray(senseData.active_bots)
    && senseData.active_bots.some((b) => b && String(b.role || '').trim().toLowerCase() === 'dispatcher');
  return {
    active: hasTask || botWorking || hasActiveBot,
    botWorking,
    hasActiveBot,
    staleSensor: false,
    taskCount: activeTasks.length,
  };
}

function normalizeAgentCharactersMap(raw) {
  const clean = Object.create(null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return clean;
  }
  const keys = Object.keys(raw);
  for (let i = 0; i < keys.length; i += 1) {
    const id = String(keys[i] || '').trim();
    const val = typeof raw[keys[i]] === 'string' ? raw[keys[i]].trim() : '';
    if (id && val && isValidCharacterId(val)) {
      clean[id] = val;
    }
  }
  return clean;
}

function updateFacingFromDelta(entity, dx, dy) {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax < 1e-5 && ay < 1e-5) return;
  const isHoriz = entity.facing === 'left' || entity.facing === 'right';
  const isVert = entity.facing === 'up' || entity.facing === 'down';
  if (isHoriz) {
    if (ay > ax * 1.25) {
      entity.facing = dy > 0 ? 'down' : 'up';
    } else if (ax > 1e-5) {
      entity.facing = dx > 0 ? 'right' : 'left';
    }
  } else if (isVert) {
    if (ax > ay * 1.25) {
      entity.facing = dx > 0 ? 'right' : 'left';
    } else if (ay > 1e-5) {
      entity.facing = dy > 0 ? 'down' : 'up';
    }
  } else if (ax >= ay) {
    entity.facing = dx > 0 ? 'right' : 'left';
  } else {
    entity.facing = dy > 0 ? 'down' : 'up';
  }
}

function easeInOutQuad(t) {
  const c = Math.max(0, Math.min(1, Number(t) || 0));
  return c < 0.5 ? 2 * c * c : 1 - Math.pow(-2 * c + 2, 2) / 2;
}

function getStationEntry(st) {
  if (!st) return null;
  if (st.entryPoint && Number.isFinite(st.entryPoint.wx) && Number.isFinite(st.entryPoint.wy)) {
    return st.entryPoint;
  }
  return { wx: st.wx, wy: st.wy };
}

function getStationSeat(st) {
  if (!st) return null;
  if (st.seatPoint && Number.isFinite(st.seatPoint.wx) && Number.isFinite(st.seatPoint.wy)) {
    return st.seatPoint;
  }
  return { wx: st.wx, wy: st.wy };
}

function getStationExit(st) {
  if (!st) return null;
  if (st.exitPoint && Number.isFinite(st.exitPoint.wx) && Number.isFinite(st.exitPoint.wy)) {
    return st.exitPoint;
  }
  return getStationEntry(st);
}

// agentRadius > 0 (Boss) makes the path END on a point that radius can stand on; 0 keeps the legacy NPC anchoring.
// All walkers take free-angle routes. Four-way sprite facing is resolved separately for each leg.
function buildStrictWorldPath(floorplan, startX, startY, targetX, targetY, snapRadius = 3, agentRadius = 0) {
  if (!floorplan || !Number.isFinite(startX) || !Number.isFinite(startY)) return [];
  if (!Number.isFinite(targetX) || !Number.isFinite(targetY)) return [];

  const ts = floorplan.tileSize || TILE_SIZE;
  const pathOpts = agentRadius > 0 ? { snapRadius, agentRadius } : { snapRadius };
  const rawPath = findWorldPath(floorplan, { x: startX, y: startY }, { x: targetX, y: targetY }, pathOpts);
  if (rawPath.length > 0) {
    return rawPath;
  }

  // A failed search may still have a standable goal across a wall. Check the whole fallback link.
  const goalTx = Math.floor(targetX / ts);
  const goalTy = Math.floor(targetY / ts);
  if (
    Math.hypot(targetX - startX, targetY - startY) > 1.5 &&
    canStandAtWorldPos(floorplan, targetX, targetY, Math.max(5, agentRadius)) &&
    hasLineOfSight(floorplan, startX, startY, targetX, targetY, Math.max(4, agentRadius))
  ) {
    return [{ x: targetX, y: targetY, tx: goalTx, ty: goalTy }];
  }
  return [];
}

// Boss paths always resolve their end point for BOSS_RADIUS so WASD works the instant a click-walk ends.
function buildBossWorldPath(floorplan, startX, startY, targetX, targetY) {
  return buildStrictWorldPath(floorplan, startX, startY, targetX, targetY, 3, BOSS_RADIUS);
}

// A walker turns to face a leg of its route, not every waypoint it passes: a leg shorter than this, lying across
// the way it already faces, is a sidestep and is walked without turning. Corners therefore cost one turn each and a
// small jog between two long legs costs none, at any speed and any frame rate.
const FACING_MIN_LEG_PX = 14;

// Distance the route keeps going in the direction (dx, dy) of its first segment, counted only up to `enough`.
function straightRunAhead(entity, dx, dy, segDist, enough) {
  const ux = dx / segDist;
  const uy = dy / segDist;
  let run = segDist;
  let px = entity.path[0].x;
  let py = entity.path[0].y;
  for (let i = 1; i < entity.path.length && run < enough; i += 1) {
    const q = entity.path[i];
    const qx = q.x - px;
    const qy = q.y - py;
    const d = Math.hypot(qx, qy);
    if (d <= 1e-6) continue;
    if ((qx * ux + qy * uy) / d < 0.985) break; // the route turns here
    run += d;
    px = q.x;
    py = q.y;
  }
  return run;
}

function updateFacingAlongPath(entity, dx, dy, segDist) {
  const facesHoriz = entity.facing === 'left' || entity.facing === 'right';
  const facesVert = entity.facing === 'up' || entity.facing === 'down';
  const across = (facesHoriz && Math.abs(dy) > Math.abs(dx)) || (facesVert && Math.abs(dx) > Math.abs(dy));
  if (across && straightRunAhead(entity, dx, dy, segDist, FACING_MIN_LEG_PX) < FACING_MIN_LEG_PX) return;
  updateFacingFromDelta(entity, dx, dy);
}

function advanceAlongPath(entity, maxDistPx) {
  let rem = Math.max(0, Number(maxDistPx) || 0);
  let moved = false;
  while (rem > 1e-6 && Array.isArray(entity.path) && entity.path.length > 0) {
    const next = entity.path[0];
    const dx = next.x - entity.x;
    const dy = next.y - entity.y;
    const segDist = Math.hypot(dx, dy);
    if (segDist <= 1e-6) {
      entity.path.shift();
      continue;
    }
    updateFacingAlongPath(entity, dx, dy, segDist);
    if (segDist <= rem) {
      entity.x = next.x;
      entity.y = next.y;
      entity.path.shift();
      rem -= segDist;
      moved = true;
    } else {
      const ratio = rem / segDist;
      entity.x += dx * ratio;
      entity.y += dy * ratio;
      rem = 0;
      moved = true;
    }
  }
  return { moved, arrived: !entity.path || entity.path.length === 0 };
}

function findCourierHomeTiles(floorplan, count) {
  const base = floorplan.mailroomTile;
  const clerk = floorplan.mailroomClerkAnchor || floorplan.roomsById?.lounge?.mailroom?.clerk || null;
  const ts = floorplan.tileSize || TILE_SIZE;
  const out = [];
  const used = new Set();

  if (clerk && isWalkableTile(floorplan, clerk.tx, clerk.ty)) {
    out.push({
      tx: clerk.tx,
      ty: clerk.ty,
      wx: clerk.wx,
      wy: clerk.wy,
      entryWx: clerk.entryPoint?.wx ?? base.wx,
      entryWy: clerk.entryPoint?.wy ?? base.wy,
      idlePose: clerk.pose || 'mailroom',
      facing: clerk.facing || 'left',
      isClerk: true,
    });
    used.add(`${clerk.tx},${clerk.ty}`);
  }

  const baseWx = Number.isFinite(base?.wx) ? base.wx : 1948;
  const baseWy = Number.isFinite(base?.wy) ? base.wy : 1004;
  const candidates = [
    { wx: baseWx, wy: baseWy },
    { wx: baseWx - 34, wy: baseWy + 30 },
    { wx: baseWx - 28, wy: baseWy - 32 },
    { wx: baseWx - 64, wy: baseWy + 40 },
  ];
  for (const c of candidates) {
    if (out.length >= count) break;
    const tx = Math.floor(c.wx / ts);
    const ty = Math.floor(c.wy / ts);
    const key = `${tx},${ty}`;
    if (used.has(key)) continue;
    if (canStandAtWorldPos(floorplan, c.wx, c.wy, 5)) {
      out.push({
        tx,
        ty,
        wx: c.wx,
        wy: c.wy,
        idlePose: 'idle',
        facing: 'left',
        isClerk: false,
      });
      used.add(key);
    }
  }
  while (out.length < count) {
    out.push({
      tx: base.tx,
      ty: base.ty,
      wx: base.wx,
      wy: base.wy,
      idlePose: 'idle',
      facing: 'down',
      isClerk: false,
    });
  }
  return out;
}

function makeRoomTargetPoint(floorplan, room) {
  if (!room) return null;
  if (room.trayTile && (canStandAtWorldPos(floorplan, room.trayTile.wx, room.trayTile.wy, 5) || isWalkableTile(floorplan, room.trayTile.tx, room.trayTile.ty))) {
    return room.trayTile;
  }
  if (room.id === 'boss' && floorplan.bossSpawnTile) {
    const ep = getStationEntry(floorplan.bossSpawnTile);
    return { tx: floorplan.bossSpawnTile.tx, ty: floorplan.bossSpawnTile.ty, wx: ep.wx, wy: ep.wy };
  }
  if (Array.isArray(room.seats) && room.seats.length > 0) {
    const s = room.seats[0];
    const ep = getStationEntry(s);
    if (canStandAtWorldPos(floorplan, ep.wx, ep.wy, 5) || isWalkableTile(floorplan, s.tx, s.ty)) {
      return { tx: s.tx, ty: s.ty, wx: ep.wx, wy: ep.wy };
    }
  }
  const ts = floorplan.tileSize || TILE_SIZE;
  const snapped = findNearestWalkableTile(floorplan, Math.floor(room.cx / ts), Math.floor(room.cy / ts), 4);
  if (!snapped) return null;
  const pt = tileCenterToWorld(snapped.tx, snapped.ty, ts);
  return { tx: snapped.tx, ty: snapped.ty, wx: pt.wx, wy: pt.wy };
}

function cloneShallowTask(t) {
  if (!t || typeof t !== 'object') return t;
  const out = { ...t };
  if (Array.isArray(t.unmet_deps)) out.unmet_deps = t.unmet_deps.slice();
  if (Array.isArray(t.unmet)) out.unmet = t.unmet.slice();
  return out;
}

// ---------------------------------------------------------------- Simulation Factory

export function createOfficeSim(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rng = typeof opts.rng === 'function' ? opts.rng : createSeededRng(0x517cc1b7);

  let currentBlueprint = normalizeBlueprint(opts.blueprint);
  const rawInitialProjects = normalizeProjectList(opts.projects);
  let initialProjects = rawInitialProjects;
  let currentFloorIndex = Math.max(0, Math.floor(Number(opts.floorIndex) || 0));
  let floorplan;
  let workerCountsByProject = Object.create(null);

  if (opts.floorplan && typeof opts.floorplan === 'object' && Array.isArray(opts.floorplan.rooms)) {
    floorplan = opts.floorplan;
    currentFloorIndex = Math.max(0, Math.floor(Number(floorplan.floorIndex) || 0));
    if (initialProjects.length === 0) {
      initialProjects = extractProjectsFromFloorplan(floorplan);
    }
    workerCountsByProject = extractSeatCountsFromFloorplan(floorplan);
  } else {
    if (isSoftwareFactoryBlueprint(currentBlueprint)) {
      initialProjects = rawInitialProjects.filter((p) => !NON_DEV_LINE_PROJECTS.has(p.id.toLowerCase()));
    }
    floorplan = computeOfficeFloorplan(currentBlueprint, initialProjects, { floorIndex: currentFloorIndex });
    currentFloorIndex = floorplan.floorIndex || 0;
  }

  let currentProjects = initialProjects;
  let layoutSignature = buildLayoutSignature(currentBlueprint, currentProjects, workerCountsByProject, currentFloorIndex);
  let bossOverrides = normalizeBossOverrides(opts.bossAvatarOverrides);
  let agentCharacters = normalizeAgentCharactersMap(opts.agentCharacters);
  let explicitDispatcherLabel = String(opts.dispatcherLabel || '').trim();
  let explicitDispatcherName = String(opts.dispatcherName || '').trim();
  let currentDispatcherLabel = resolveDispatcherLabel(null, explicitDispatcherLabel, explicitDispatcherName);

  const bossKeys = { up: false, down: false, left: false, right: false };
  const bossVel = { x: 0, y: 0 }; // free-walk (WASD) velocity in px/s; scripted glides and click paths keep it at 0

  // Internal metadata not exposed directly on sim.state entities (keeps sim.state clean & lean)
  const agentMeta = new Map(); // agentId -> { loungeSpotId, loungeSwitchTimer, loungeParticleTimer, bubbleTimer, alertPauseTicks, idleTicks, idleThreshold, workGraceTicks, celebrateTimer, terminalOnDuty, dispatcherOnDuty, pendingDocColor, pendingTaskId, pendingTaskTitle }
  const courierMeta = new Map(); // courierId -> { homeTile, jobTitle, deliverPoint }
  const loungeSpotOccupancy = new Map(); // spotId -> agentId

  const seenHandoffIds = new Set();
  const demoSeenHandoffIds = new Set();
  const seenDispatchEventIds = new Set();
  let hasSeededDispatches = false;
  const courierQueue = [];
  // Host wall clock in epoch ms, aligned to the server's. The sim never reads the time itself; with no clock
  // supplied nothing is ever judged stale.
  const wallClock = typeof opts.wallClock === 'function' ? opts.wallClock : null;
  const taskArrivals = new Map(); // taskId -> roomId -> { atMs, channels }: each arrival and who has reported it
  let prevTaskRoomById = new Map();
  let hasSyncedTasksOnce = false;
  // Which stages seat project-tagged work at the project's pod depends on the blueprint alone; one project-less
  // floorplan per blueprint answers it before the real floorplan (whose pod sizes depend on the answer) is built.
  let podRouteRef = { sig: null, floorplan: null };
  function podRouteFloorplan(bp) {
    const sig = `${bp.id || ''}|${buildStageSignature(bp)}`;
    if (podRouteRef.sig !== sig) {
      podRouteRef = { sig, floorplan: computeOfficeFloorplan(bp, [], { floorIndex: 0 }) };
    }
    return podRouteRef.floorplan;
  }

  // Saved real world state for spotless Demo Mode enter/exit restoration
  let realWorldSnapshot = {
    tasks: [],
    senseData: null,
    blueprint: currentBlueprint,
    projects: (rawInitialProjects.length > 0 ? rawInitialProjects : currentProjects).map((p) => ({ ...p })),
    activeProjectsOnly: false,
    hiddenEmptyProjects: [],
    focusProject: '',
    hasTasksSignal: true,
    dispatcherLabel: explicitDispatcherLabel,
    dispatcherName: explicitDispatcherName,
  };
  let savedRealLogs = [];
  let savedRealPrevTaskMap = new Map();
  let savedRealHasSynced = false;
  let demoStepElapsedMs = 0;
  let demoCycleCount = 0;
  let bossCelebrateUntil = 0;
  let bossIdleSinceMs = null;
  const bossDesk = { hudOpen: false, pendingDecisions: 0 };

  const bossSpawn = floorplan.bossSpawnTile || { wx: 876, wy: 518, tx: 27, ty: 16 };
  const bossAvatar = composeAvatar('boss:primary', { role: 'boss', overrides: bossOverrides });
  const bossInteract = {
    station: null,
    startX: bossSpawn.wx,
    startY: bossSpawn.wy,
    endX: bossSpawn.wx,
    endY: bossSpawn.wy,
    elapsed: 0,
    duration: INTERACT_ENTER_SEC,
    pendingAction: null,
  };

  const state = {
    tick: 0,
    nowMs: Number.isFinite(opts.initialNowMs) ? Number(opts.initialNowMs) : 0,
    floorplan,
    floorIndex: floorplan.floorIndex || 0,
    totalFloors: floorplan.totalFloors || 1,
    isSoftwareFactory: opts.blueprint
      ? isSoftwareFactoryBlueprint(currentBlueprint)
      : (opts.floorplan && opts.floorplan.blueprintId
        ? opts.floorplan.blueprintId === 'software-factory'
        : isSoftwareFactoryBlueprint(currentBlueprint)),
    demoMode: false,
    demoCaption: '',
    demoStep: 0,
    boothDoorOpen: 0,
    smokingDoorOpen: 0,
    doorOpen: {
      war: 0,
      boss: 0,
      review: 0,
      balcony: 0,
      sre: 0,
    },
    sreDeployFlash: 0,
    dispatcherLabel: currentDispatcherLabel,
    dispatcherActive: false,
    dispatcherStale: false,
    dispatcherStatus: null,
    senseFresh: false, // the last snapshot came with a fresh sensor: its live claims are in use
    senseStale: false, // the snapshot is flagged stale (a sensor that went quiet, or no sensing at all)
    senseQuiet: false, // a sensor that reported before has gone quiet: only later-sighted claims still animate
    commanderBots: [], // project / coordinator bots working right now (fresh sensor only)
    sreBots: [], // bots of the sre project working right now (fresh sensor only)
    remoteOnline: null, // the remote production host as the fresh sensor sees it; null when unknown
    occupiedSeatKeys: new Set(),
    boss: {
      x: bossSpawn.wx,
      y: bossSpawn.wy,
      facing: 'down',
      pose: 'idle',
      seatEmotion: 'rock',
      chairStyle: 'exec',
      seatKey: null,
      inChair: false,
      activity: 'idle',
      interactPhase: 'NONE',
      interactStationId: null,
      avatar: bossAvatar,
      path: [],
      walkDistPx: 0,
      roomId: 'boss',
      nearRoomId: 'boss',
      inBossSuite: true,
    },
    agents: [],
    nearbyBot: null,
    couriers: [],
    roomMetrics: Object.create(null),
    particles: [],
    recentLogs: [],
  };

  // ---------------- Internal Helpers

  function spawnParticle(particle) {
    if (state.particles.length >= MAX_PARTICLES) {
      state.particles.shift();
    }
    state.particles.push(particle);
  }

  function pushLog(text, direction = 'info', roomId = null) {
    const clean = String(text || '').trim();
    if (!clean) return;
    if (state.recentLogs.length >= MAX_LOGS) {
      state.recentLogs.shift();
    }
    state.recentLogs.push({
      ts: state.nowMs,
      text: clean,
      direction: String(direction || 'info'),
      roomId: roomId || null,
    });
  }

  function recordSeenHandoff(idStr, isDemo = false) {
    const set = isDemo ? demoSeenHandoffIds : seenHandoffIds;
    if (set.has(idStr)) return false;
    set.add(idStr);
    while (set.size > MAX_SEEN_HANDOFFS) {
      const oldest = set.values().next().value;
      set.delete(oldest);
    }
    return true;
  }

  function wallNowMs() {
    const ms = wallClock ? Number(wallClock()) : NaN;
    return Number.isFinite(ms) ? ms : null;
  }

  // One real hand-over can reach the floor through more than one channel: the live feed row, the task-diff
  // fallback, the local echo of a dispatch this page just sent, the dispatcher's mail signal. The first channel to
  // report a task's arrival in a room sends the courier; another channel reporting that same arrival (same task,
  // same room, event times within the freshness limit of each other) is the same event and is dropped, whichever
  // came first and however late it is heard of. A channel reporting it a second time is a new event (a second
  // rework round), and so is an arrival in another room: a task that hops through two rooms between refreshes is
  // remembered in both. `atMs` is the event's own time on the server clock, null when the host supplies no clock.
  function claimTaskArrival(taskId, roomId, channel, atMs) {
    let rooms = taskArrivals.get(taskId);
    if (rooms) taskArrivals.delete(taskId);
    else rooms = new Map();
    taskArrivals.set(taskId, rooms);
    if (taskArrivals.size > MAX_TASK_ARRIVALS) {
      taskArrivals.delete(taskArrivals.keys().next().value);
    }
    const seen = rooms.get(roomId);
    if (seen && !seen.channels.has(channel)) {
      const sameMoment = seen.atMs === null || atMs === null
        || Math.abs(atMs - seen.atMs) <= COURIER_EVENT_FRESH_SEC * 1000;
      if (sameMoment) {
        seen.channels.add(channel);
        return false;
      }
    }
    rooms.set(roomId, { atMs, channels: new Set([channel]) });
    return true;
  }

  function ensureRoomMetricsInitialized(fplan, prevMetrics = null) {
    const nextMetrics = Object.create(null);
    for (const room of fplan.rooms) {
      const prev = prevMetrics && prevMetrics[room.id] ? prevMetrics[room.id] : null;
      const deployFlash = prev ? prev.deployFlash : 0;
      const stackPulse = prev ? (prev.stackPulse || 0) : 0;
      const counterPulse = prev ? (prev.counterPulse || 0) : 0;
      const isAlwaysLit = room.kind === 'boss' || room.kind === 'lounge';
      nextMetrics[room.id] = {
        activeCount: 0,
        queuedCount: 0,
        blockedCount: 0,
        decisionCount: 0,
        waitingCount: 0,
        stalledCount: 0,
        alertCount: 0,
        isLit: isAlwaysLit || deployFlash > 0,
        deployFlash,
        stackPulse,
        counterPulse,
        liveCount: 0,
        workingTasks: [],
        liveTasks: [], // in-progress tasks somebody is really on: these, and only these, animate an NPC
        parkedTasks: [], // in-progress in the ledger, nobody on them right now
        queuedTasks: [],
        decisionTasks: [],
        blockedTasks: [],
        dispatchWorkingTasks: [],
        dispatchLiveTasks: [],
        specLiveTasks: [],
        dispatchQueuedTasks: [],
        dispatchDecisionTasks: [],
        dispatchBlockedTasks: [],
        specWorkingTasks: [],
        specQueuedTasks: [],
        specDecisionTasks: [],
        specBlockedTasks: [],
        accentColor: roomAccentColor(room),
      };
    }
    state.roomMetrics = nextMetrics;
  }

  function updateBossLocation() {
    const fplan = state.floorplan;
    const ts = fplan.tileSize || TILE_SIZE;
    const bx = state.boss.x;
    const by = state.boss.y;
    const inside = getRoomAtWorldPos(fplan, bx, by);
    state.boss.roomId = inside ? inside.id : null;
    state.boss.inBossSuite = state.boss.roomId === 'boss';

    if (inside) {
      state.boss.nearRoomId = inside.id;
      return;
    }

    const thresholdPx = BOSS_NEAR_TILES * ts;
    let bestRoomId = null;
    let bestDist = Infinity;

    for (const room of fplan.rooms) {
      if (!Array.isArray(room.doors) || room.doors.length === 0) continue;
      for (const door of room.doors) {
        const tiles = Array.isArray(door.tiles) && door.tiles.length > 0
          ? door.tiles
          : [{ tx: door.tx, ty: door.ty }];
        for (const t of tiles) {
          const pt = tileCenterToWorld(t.tx, t.ty, ts);
          const dist = Math.hypot(bx - pt.wx, by - pt.wy);
          if (dist <= thresholdPx && dist < bestDist) {
            bestDist = dist;
            bestRoomId = room.id;
          }
        }
      }
    }

    state.boss.nearRoomId = bestRoomId;
  }

  function initCouriers(fplan, preserveExisting = false) {
    const homeTiles = findCourierHomeTiles(fplan, COURIER_POOL_SIZE);
    if (!preserveExisting || state.couriers.length === 0) {
      state.couriers = [];
      courierMeta.clear();
      for (let i = 0; i < COURIER_POOL_SIZE; i += 1) {
        const id = `courier:${i + 1}`;
        const home = homeTiles[i];
        const spawnWp = COURIER_ROAM_WAYPOINTS[i % COURIER_ROAM_WAYPOINTS.length];
        const spawnX = spawnWp ? spawnWp.wx : home.wx;
        const spawnY = spawnWp ? spawnWp.wy : home.wy;
        state.couriers.push({
          id,
          x: spawnX,
          y: spawnY,
          facing: i === 0 ? 'right' : (i === 1 ? 'down' : 'left'),
          pose: 'idle',
          phase: 'idle',
          carrying: false,
          speechBubble: null,
          direction: null,
          sourceRoomId: null,
          targetRoomId: null,
          targetStage: '',
          targetAgentId: null,
          taskId: null,
          project: '',
          docColor: '#d98826',
          bundleKind: 'normal',
          bundleCount: 2,
          dropoffTimer: 0,
          urgent: false,
          rework: false,
          avatar: composeAvatar(id, { role: 'courier' }),
          path: [],
          walkDistPx: 0,
        });
        courierMeta.set(id, {
          homeTile: home,
          jobTitle: '',
          droppedOff: false,
          roamTargetIdx: i % COURIER_ROAM_WAYPOINTS.length,
          roamPauseSec: 1.4 + i * 1.3,
          bubbleTimer: 0,
        });
      }
      return;
    }

    // Preserve active couriers across floorplan rebuilds safely.
    for (let i = 0; i < state.couriers.length; i += 1) {
      const c = state.couriers[i];
      const home = homeTiles[i % homeTiles.length];
      const meta = courierMeta.get(c.id) || {
        homeTile: home,
        jobTitle: '',
        droppedOff: false,
        roamTargetIdx: i % COURIER_ROAM_WAYPOINTS.length,
        roamPauseSec: 2.5,
        bubbleTimer: 0,
      };
      meta.homeTile = home;
      courierMeta.set(c.id, meta);
      if (c.phase === 'idle') c.carrying = false;

      const ts = fplan.tileSize || TILE_SIZE;
      const curTx = Math.floor(c.x / ts);
      const curTy = Math.floor(c.y / ts);
      if (!isWalkableTile(fplan, curTx, curTy)) {
        const snapped = findNearestWalkableTile(fplan, curTx, curTy, 4);
        if (snapped) {
          const pt = tileCenterToWorld(snapped.tx, snapped.ty, ts);
          c.x = pt.wx;
          c.y = pt.wy;
        } else {
          c.x = home.wx;
          c.y = home.wy;
        }
      }

      if (c.phase === 'idle') {
        c.x = home.wx;
        c.y = home.wy;
        c.facing = home.facing || 'down';
        c.pose = home.idlePose || 'idle';
        c.dropoffTimer = 0;
        c.path = [];
      } else if (c.phase === 'pickup') {
        const srcRoom = fplan.roomsById[c.sourceRoomId];
        const target = makeRoomTargetPoint(fplan, srcRoom);
        if (target) {
          c.path = buildStrictWorldPath(fplan, c.x, c.y, target.wx, target.wy);
        } else {
          c.phase = 'return';
          c.path = buildStrictWorldPath(fplan, c.x, c.y, home.wx, home.wy);
        }
      } else if (c.phase === 'deliver') {
        const dstRoom = fplan.roomsById[c.targetRoomId];
        const target = makeRoomTargetPoint(fplan, dstRoom);
        if (target) {
          c.path = buildStrictWorldPath(fplan, c.x, c.y, target.wx, target.wy);
        } else {
          c.phase = 'return';
          c.path = buildStrictWorldPath(fplan, c.x, c.y, home.wx, home.wy);
        }
      } else if (c.phase === 'return') {
        const retX = home.isClerk && Number.isFinite(home.entryWx) ? home.entryWx : home.wx;
        const retY = home.isClerk && Number.isFinite(home.entryWy) ? home.entryWy : home.wy;
        c.path = buildStrictWorldPath(fplan, c.x, c.y, retX, retY);
      }
    }
  }

  function releaseLoungeSpot(agentId) {
    const meta = agentMeta.get(agentId);
    if (!meta || !meta.loungeSpotId) return;
    if (loungeSpotOccupancy.get(meta.loungeSpotId) === agentId) {
      loungeSpotOccupancy.delete(meta.loungeSpotId);
    }
    meta.loungeSpotId = null;
  }

  function pickFreeLoungeSpot(agentId, avoidActivity = null) {
    const spots = Array.isArray(state.floorplan.loungeSpots) ? state.floorplan.loungeSpots : [];
    const free = spots.filter((s) => !loungeSpotOccupancy.has(s.id));
    if (free.length === 0) return null;

    // Identify activities currently occupied in lounge so idle staff naturally spread across all 5 activities.
    const occupiedActivities = new Set();
    for (const spot of spots) {
      if (loungeSpotOccupancy.has(spot.id)) {
        occupiedActivities.add(spot.activity);
      }
    }

    let pool = free;
    if (avoidActivity) {
      const different = free.filter((s) => s.activity !== avoidActivity);
      if (different.length > 0) pool = different;
    }

    const underrepresented = pool.filter((s) => !occupiedActivities.has(s.activity));
    const candidates = underrepresented.length > 0 ? underrepresented : pool;
    const chosen = candidates[Math.floor(rng() * candidates.length) % candidates.length];
    if (!chosen) return null;

    releaseLoungeSpot(agentId);
    loungeSpotOccupancy.set(chosen.id, agentId);
    const meta = agentMeta.get(agentId);
    if (meta) {
      meta.loungeSpotId = chosen.id;
    }
    return chosen;
  }

  function nextLoungeSwitchTicks() {
    const span = LOUNGE_SWITCH_MAX_TICKS - LOUNGE_SWITCH_MIN_TICKS + 1;
    return LOUNGE_SWITCH_MIN_TICKS + (Math.floor(rng() * span) % span);
  }

  function resolveAgentStation(agent) {
    const fplan = state.floorplan;
    if (agent.interactStationId) {
      const st = getStationById(fplan, agent.interactStationId);
      if (st) return st;
    }
    const meta = agentMeta.get(agent.id);
    if (meta?.loungeSpotId) {
      const sp = fplan.loungeSpots?.find((s) => s.id === meta.loungeSpotId);
      if (sp) return sp;
    }
    const home = fplan.roomsById?.[agent.homeRoomId];
    return home?.seats?.[agent.seatIndex] || home?.seats?.[0] || null;
  }

  function startAgentEnterStation(agent, station) {
    const meta = agentMeta.get(agent.id);
    if (!meta || !station) return;
    const seat = getStationSeat(station);
    agent.interactPhase = 'ENTERING';
    agent.interactStationId = station.id;
    agent.path = [];
    meta.interact = {
      station,
      startX: agent.x,
      startY: agent.y,
      endX: seat.wx,
      endY: seat.wy,
      elapsed: 0,
      duration: Math.max(INTERACT_ENTER_SEC, Math.hypot(seat.wx - agent.x, seat.wy - agent.y) / INTERACT_ENTER_MAX_SPEED_PX_S),
      afterExit: null,
    };
    updateFacingFromDelta(agent, seat.wx - agent.x, seat.wy - agent.y);
  }

  function startAgentExitStation(agent, station, afterExit) {
    const meta = agentMeta.get(agent.id);
    if (!meta || !station) {
      agent.interactPhase = 'NONE';
      agent.interactStationId = null;
      if (typeof afterExit === 'function') afterExit();
      return;
    }
    const ex = getStationExit(station);
    if (Math.hypot(ex.wx - agent.x, ex.wy - agent.y) <= 2) {
      agent.x = ex.wx;
      agent.y = ex.wy;
      agent.interactPhase = 'NONE';
      agent.interactStationId = null;
      meta.interact = null;
      if (typeof afterExit === 'function') afterExit();
      return;
    }
    agent.interactPhase = 'EXITING';
    agent.interactStationId = station.id;
    agent.path = [];
    meta.interact = {
      station,
      startX: agent.x,
      startY: agent.y,
      endX: ex.wx,
      endY: ex.wy,
      elapsed: 0,
      duration: Math.max(INTERACT_EXIT_SEC, Math.hypot(ex.wx - agent.x, ex.wy - agent.y) / INTERACT_EXIT_MAX_SPEED_PX_S),
      afterExit: typeof afterExit === 'function' ? afterExit : null,
    };
    updateFacingFromDelta(agent, ex.wx - agent.x, ex.wy - agent.y);
  }

  function triggerAgentWakeup(agent, optsWake = {}) {
    const meta = agentMeta.get(agent.id);
    const homeRoom = state.floorplan.roomsById[agent.homeRoomId];
    if (!meta || !homeRoom || meta.dispatcherOnDuty) return false;

    // Still inside a station's footprint in all three phases, a half-finished step-out included: leave through its
    // exit point. Walking from where the agent stands would cut straight across the furniture.
    const prevStation = (
      agent.interactPhase === 'PERFORMING' || agent.interactPhase === 'ENTERING' || agent.interactPhase === 'EXITING'
    )
      ? resolveAgentStation(agent)
      : null;

    releaseLoungeSpot(agent.id);
    meta.idleTicks = 0;

    // Called back because a bot is working, with no task and no delivery behind it: there is no document, so the
    // agent walks straight to the seat with empty hands. No tray stop, no folder, no "just delivered" grace.
    const calledBackForBotWork = !optsWake.taskId && !optsWake.rework
      && !getAssignedTaskForAgent(agent, homeRoom, state.roomMetrics[homeRoom.id])
      && Boolean(getBotWorkForAgent(agent, homeRoom));
    meta.emptyHanded = calledBackForBotWork;
    if (calledBackForBotWork) {
      const seat = homeRoom.seats[agent.seatIndex] || homeRoom.seats[0];
      meta.alertPauseTicks = 0;
      agent.mode = 'to_desk';
      agent.pose = 'walk';
      agent.activity = 'return';
      agent.activityLabel = tr('office.sim.return_seat');
      agent.speechBubble = null;
      agent.taskId = null;
      agent.taskTitle = '';
      const headForSeat = () => {
        if (agent.mode !== 'to_desk') return;
        if (!seat) {
          agent.path = [];
          return;
        }
        const ep = getStationEntry(seat);
        agent.interactStationId = seat.id;
        agent.path = buildStrictWorldPath(state.floorplan, agent.x, agent.y, ep.wx, ep.wy);
        if (agent.path.length === 0) {
          startAgentEnterStation(agent, seat);
        } else {
          agent.interactPhase = 'APPROACHING';
        }
      };
      if (prevStation) {
        startAgentExitStation(agent, prevStation, headForSeat);
      } else {
        agent.interactPhase = 'NONE';
        agent.interactStationId = null;
        meta.interact = null;
        headForSeat();
      }
      return true;
    }

    meta.alertPauseTicks = ALERT_PAUSE_TICKS;
    meta.workGraceTicks = Math.max(meta.workGraceTicks, optsWake.workGraceTicks ?? WORK_GRACE_TICKS);
    meta.pendingDocColor = optsWake.docColor || agent.docColor || roomAccentColor(homeRoom);
    if (optsWake.taskId) meta.pendingTaskId = optsWake.taskId;
    if (optsWake.taskTitle) meta.pendingTaskTitle = optsWake.taskTitle;

    agent.mode = 'to_tray';
    agent.pose = 'alert';
    agent.activity = 'pickup';
    agent.activityLabel = optsWake.rework ? tr('office.sim.wake_rework') : tr('office.sim.wake_new');
    agent.speechBubble = '!';
    agent.docColor = meta.pendingDocColor;
    if (optsWake.taskId) agent.taskId = optsWake.taskId;
    if (optsWake.taskTitle) agent.taskTitle = optsWake.taskTitle;

    const tray = homeRoom.trayTile || makeRoomTargetPoint(state.floorplan, homeRoom);
    if (prevStation) {
      // Cleanly step out via EXITING (0.25s) to station.exitPoint BEFORE pathfinding to tray!
      startAgentExitStation(agent, prevStation, () => {
        if (agent.mode !== 'to_tray') return;
        agent.path = tray ? buildStrictWorldPath(state.floorplan, agent.x, agent.y, tray.wx, tray.wy) : [];
      });
    } else {
      agent.interactPhase = 'NONE';
      agent.interactStationId = null;
      meta.interact = null;
      agent.path = tray ? buildStrictWorldPath(state.floorplan, agent.x, agent.y, tray.wx, tray.wy) : [];
    }

    spawnParticle({
      kind: 'alert',
      x: agent.x,
      y: agent.y - 64,
      vx: 0,
      vy: -0.35,
      life: 24,
      maxLife: 24,
      color: '#e0463c',
      size: 4,
    });
    return true;
  }

  function routeAgentToLoungeSpot(agent, spot, prevStation = null) {
    const meta = agentMeta.get(agent.id);
    const entry = getStationEntry(spot);
    agent.mode = 'to_lounge';
    agent.activity = spot.activity;
    agent.activityLabel = tr('office.sim.go_spot', { spot: spot.label });
    agent.speechBubble = null;
    agent.taskId = null;
    agent.taskTitle = '';

    const beginApproach = () => {
      if (agent.mode !== 'to_lounge' || meta?.loungeSpotId !== spot.id) return;
      const path = buildStrictWorldPath(state.floorplan, agent.x, agent.y, entry.wx, entry.wy);
      agent.interactStationId = spot.id;
      agent.path = path;
      if (path.length === 0) {
        startAgentEnterStation(agent, spot);
      } else {
        agent.interactPhase = 'APPROACHING';
        agent.pose = 'walk';
      }
    };

    if (prevStation && (agent.interactPhase === 'PERFORMING' || agent.interactPhase === 'ENTERING')) {
      agent.pose = 'walk';
      startAgentExitStation(agent, prevStation, beginApproach);
    } else {
      beginApproach();
    }
  }

  function resolveAgentCharacterId(agentId, role = '', stageKey = '') {
    if (agentCharacters[agentId]) return agentCharacters[agentId];
    if (role === 'dispatcher' || stageKey === 'dispatch') {
      return agentCharacters['agent:dept:dispatch']
        || agentCharacters['dept:dispatch']
        || agentCharacters.dispatcher
        || '';
    }
    if (stageKey && agentCharacters[`dept:${stageKey}`]) {
      return agentCharacters[`dept:${stageKey}`];
    }
    return '';
  }

  function isDualSeatCommander(agent, room) {
    return Boolean(room?.hasDualSeats && room.wing === 'top_left' && agent?.role === 'commander');
  }

  // The task this seat is really working on: live tasks only (see isTaskLiveNow).
  function getAssignedTaskForAgent(agent, room, metrics) {
    if (!agent || !metrics) return null;
    if (room?.hasDualSeats && room.wing === 'top_left') {
      if (agent.role === 'dispatcher') return metrics.dispatchLiveTasks?.[0] || null;
      if (agent.role === 'commander') return metrics.specLiveTasks?.[0] || null;
    }
    return metrics.liveTasks?.[agent.seatIndex] || null;
  }

  // Real work with no task of its own: a commander whose project / coordinator bots are working at home.
  function getBotWorkForAgent(agent, room) {
    if (!agent || !room) return null;
    if (room.wing === 'top_left' && agent.role === 'commander') {
      return describeWorkingBots(state.commanderBots, tr('office.sim.bots_coordinating'));
    }
    return null;
  }

  // What the seat shows while it works: its live task first, then bot work; null when there is nothing real.
  function resolveSeatWork(agent, room, metrics) {
    const task = getAssignedTaskForAgent(agent, room, metrics);
    if (task) return { task, status: buildAuthenticTaskStatus(task) };
    const botStatus = getBotWorkForAgent(agent, room);
    if (botStatus) return { task: null, status: botStatus };
    return null;
  }

  function hasRealWorkForAgent(agent, room, metrics) {
    if (!agent || !metrics) return false;
    if (isDualSeatCommander(agent, room)) {
      return (metrics.specLiveTasks?.length || 0) > 0 || state.commanderBots.length > 0;
    }
    if (room?.wing === 'top_left' && agent.role === 'commander' && state.commanderBots.length > 0) return true;
    return (metrics.liveCount || 0) > agent.seatIndex;
  }

  function hasActiveWorkForAgent(agent, meta, room, metrics) {
    if (!agent || !meta || !metrics) return false;
    if (meta.dispatcherOnDuty) {
      return Boolean(state.dispatcherActive);
    }
    return hasRealWorkForAgent(agent, room, metrics) || meta.workGraceTicks > 0;
  }

  // In-progress tasks of this seat's lane that nobody is on (the ledger says running, the fresh sensor says no).
  function countParkedForAgent(agent, room, metrics) {
    if (!metrics) return 0;
    if (room?.hasDualSeats && room.wing === 'top_left') {
      const lane = agent.role === 'dispatcher' ? metrics.dispatchWorkingTasks : metrics.specWorkingTasks;
      const live = agent.role === 'dispatcher' ? metrics.dispatchLiveTasks : metrics.specLiveTasks;
      return Math.max(0, (lane?.length || 0) - (live?.length || 0));
    }
    return metrics.parkedTasks?.length || 0;
  }

  // In-progress work nobody is seen on. With a quiet sensor "no worker" is not known either, so it says that.
  function parkedLabel(count) {
    return state.senseQuiet
      ? tr('office.sim.sense_stale_cnt', { count })
      : tr('office.sim.parked_cnt', { count });
  }

  // The seat has nothing real to work on: drop the old task, bubble and delivery memory so nothing lingers.
  function releaseAgentWork(agent, meta, room, metrics) {
    agent.taskId = null;
    agent.taskTitle = '';
    if (meta) {
      meta.pendingTaskId = null;
      meta.pendingTaskTitle = '';
      meta.deskWork = false;
    }
    if (agent.mode !== 'work') return;
    const parked = countParkedForAgent(agent, room, metrics);
    agent.pose = 'idle';
    agent.activity = 'idle';
    if (parked > 0) {
      agent.activityLabel = parkedLabel(parked);
    } else {
      agent.activityLabel = (metrics?.queuedCount || 0) > 0 ? tr('office.sim.wait_claim') : tr('office.sim.standby');
    }
    if (!meta || (meta.replyBubbleTimer || 0) <= 0) {
      agent.speechBubble = null;
    }
  }

  function sendAgentToLounge(agent, avoidActivity = null) {
    const meta = agentMeta.get(agent.id);
    if (!meta || meta.terminalOnDuty || meta.dispatcherOnDuty) return false;
    const prevStation = (agent.interactPhase === 'PERFORMING' || agent.interactPhase === 'ENTERING')
      ? resolveAgentStation(agent)
      : null;
    const spot = pickFreeLoungeSpot(agent.id, avoidActivity);
    if (!spot) return false;

    routeAgentToLoungeSpot(agent, spot, prevStation);
    return true;
  }

  function swapLoungeActivitiesWithPeer(agent) {
    const meta = agentMeta.get(agent.id);
    if (!meta || !meta.loungeSpotId) return false;
    const spots = Array.isArray(state.floorplan.loungeSpots) ? state.floorplan.loungeSpots : [];
    const mySpot = spots.find((s) => s.id === meta.loungeSpotId);
    if (!mySpot) return false;

    const peers = state.agents.filter((other) => {
      if (other.id === agent.id || other.mode !== 'lounge') return false;
      const oMeta = agentMeta.get(other.id);
      return Boolean(oMeta && oMeta.loungeSpotId && other.activity !== agent.activity && other.interactPhase === 'PERFORMING');
    });
    if (peers.length === 0) return false;

    const peer = peers[Math.floor(rng() * peers.length) % peers.length];
    const peerMeta = agentMeta.get(peer.id);
    const peerSpot = spots.find((s) => s.id === peerMeta?.loungeSpotId);
    if (!peerSpot) return false;

    // Atomically swap non-overlapping loungeSpot reservations and run full EXITING -> APPROACHING -> ENTERING!
    loungeSpotOccupancy.set(peerSpot.id, agent.id);
    loungeSpotOccupancy.set(mySpot.id, peer.id);
    meta.loungeSpotId = peerSpot.id;
    peerMeta.loungeSpotId = mySpot.id;

    routeAgentToLoungeSpot(agent, peerSpot, mySpot);
    routeAgentToLoungeSpot(peer, mySpot, peerSpot);
    return true;
  }

  function settleAgentAtLoungeSpot(agent, spot) {
    const meta = agentMeta.get(agent.id);
    const info = getLoungeActivityMeta(spot.activity);
    const seat = getStationSeat(spot);
    agent.x = seat.wx;
    agent.y = seat.wy;
    agent.facing = spot.facing || 'down';
    agent.mode = 'lounge';
    agent.pose = spot.pose || info.pose;
    agent.activity = spot.activity;
    agent.activityLabel = info.label;
    agent.interactPhase = 'PERFORMING';
    agent.interactStationId = spot.id;
    agent.speechBubble = null;
    agent.path = [];
    if (meta) {
      meta.interact = null;
      meta.loungeSwitchTimer = nextLoungeSwitchTicks();
      meta.loungeParticleTimer = 10 + Math.floor(rng() * 14);
      meta.bubbleTimer = 30 + Math.floor(rng() * 50);
    }
  }

  function syncAgentsToFloorplan(fplan, preservePositions = true) {
    const existingById = new Map(state.agents.map((a) => [a.id, a]));
    const nextAgents = [];
    const nextIds = new Set();
    let agentOrder = 0;

    for (const room of fplan.rooms) {
      if (room.kind === 'boss' || room.kind === 'lounge') continue;
      const seats = Array.isArray(room.seats) ? room.seats : [];
      if (seats.length === 0) continue;

      const accent = roomAccentColor(room);

      if (room.kind === 'project') {
        for (let seatIdx = 0; seatIdx < seats.length; seatIdx += 1) {
          const seat = seats[seatIdx];
          const id = seatIdx === 0 ? `agent:${room.id}` : `agent:${room.id}#${seatIdx + 1}`;
          const seedKey = seatIdx === 0 ? `project:${room.projectId}` : `project:${room.projectId}#${seatIdx + 1}`;
          const label = seatIdx === 0 ? room.shortLabel : `${room.shortLabel} #${seatIdx + 1}`;
          const avatar = composeAvatar(seedKey, {
            role: 'dev',
            accentColor: accent,
            characterId: agentCharacters[id] || '',
          });
          nextIds.add(id);

          const prev = preservePositions ? existingById.get(id) : null;
          if (prev) {
            prev.label = label;
            prev.role = 'dev';
            prev.homeRoomId = room.id;
            prev.seatIndex = seatIdx;
            prev.avatar = avatar;
            prev.docColor = prev.docColor || accent;
            validatePreservedAgentLocation(fplan, prev, seat);
            nextAgents.push(prev);
          } else {
            nextAgents.push({
              id,
              label,
              role: 'dev',
              homeRoomId: room.id,
              seatIndex: seatIdx,
              x: seat.wx,
              y: seat.wy,
              facing: seat.facing || 'up',
              pose: 'idle',
              mode: 'work',
              activity: 'work',
              activityLabel: tr('office.sim.standby'),
              seatEmotion: 'rock',
              chairStyle: seat.chairStyle || 'swivel',
              seatKey: seat.seatKey || null,
              inChair: seat.pose !== 'idle',
              interactPhase: 'PERFORMING',
              interactStationId: seat.id,
              speechBubble: null,
              avatar,
              path: [],
              walkDistPx: 0,
              taskId: null,
              taskTitle: '',
              docColor: accent,
            });
            agentMeta.set(id, {
              loungeSpotId: null,
              loungeSwitchTimer: 0,
              loungeParticleTimer: 0,
              bubbleTimer: 0,
              replyBubbleTimer: 0,
              alertPauseTicks: 0,
              idleTicks: 0,
              idleThreshold: 12 + (agentOrder % 6) * 4,
              workGraceTicks: 0,
              celebrateTimer: 0,
              celebrateUntil: 0,
              terminalOnDuty: false,
              pendingDocColor: accent,
              pendingTaskId: null,
              pendingTaskTitle: '',
              interact: null,
            });
          }
          agentOrder += 1;
        }
      } else if (room.wing === 'top_left' && room.hasDualSeats && seats.length >= 2) {
        // Dual-seat Command Room:
        //   - seats[0] (left-inner):  Chief Dispatcher (agent:dept:dispatch) — warm amber #f59e0b
        //   - seats[1] (right-inner): Commander        (agent:dept:spec)     — cool cyan  #38bdf8
        // Ordering places Chief Dispatcher first and Commander second so Map(homeRoomId -> role) preserves 'commander'.
        const dispSeat = seats[0];
        const cmdSeat = seats[1];
        const dispStageKey = dispSeat.stageKey || 'dispatch';
        const dispId = `agent:dept:${dispStageKey}`;
        const cmdId = `agent:${room.id}`;
        const cmdSpec = resolveDeptAgentSpec(room, state.isSoftwareFactory);

        const dualDefs = [
          {
            id: dispId,
            label: currentDispatcherLabel,
            role: 'dispatcher',
            roleSubtitle: tr('office.dispatcher_sub'),
            stageKey: dispStageKey,
            seatIndex: 0,
            seat: dispSeat,
            accentColor: '#f59e0b',
            avatar: composeAvatar(`dept:dispatcher:${dispStageKey}`, {
              role: 'dispatcher',
              accentColor: '#f59e0b',
              characterId: resolveAgentCharacterId(dispId, 'dispatcher', dispStageKey),
            }),
            idleLabel: tr('office.sim.disp_idle'),
            terminalOnDuty: false,
            dispatcherOnDuty: true,
          },
          {
            id: cmdId,
            label: cmdSpec.label,
            role: cmdSpec.role,
            roleSubtitle: cmdSpec.roleSubtitle || tr('office.commander_sub'),
            stageKey: cmdSeat.stageKey || room.stageKey || 'spec',
            seatIndex: 1,
            seat: cmdSeat,
            accentColor: '#38bdf8',
            avatar: composeAvatar(cmdSpec.seedKey, {
              role: cmdSpec.avatarRole,
              accentColor: '#38bdf8',
              characterId: resolveAgentCharacterId(cmdId, cmdSpec.role, cmdSeat.stageKey || room.stageKey),
            }),
            idleLabel: cmdSpec.idleLabel,
            terminalOnDuty: false,
            dispatcherOnDuty: false,
          },
        ];

        for (let di = 0; di < dualDefs.length; di += 1) {
          const def = dualDefs[di];
          nextIds.add(def.id);
          const prev = preservePositions ? existingById.get(def.id) : null;
          if (prev) {
            prev.label = def.label;
            prev.role = def.role;
            prev.roleSubtitle = def.roleSubtitle;
            prev.stageKey = def.stageKey;
            prev.homeRoomId = room.id;
            prev.seatIndex = def.seatIndex;
            prev.avatar = def.avatar;
            prev.docColor = def.accentColor;
            const meta = agentMeta.get(def.id);
            if (meta) {
              meta.terminalOnDuty = def.terminalOnDuty;
              meta.dispatcherOnDuty = def.dispatcherOnDuty;
            }
            validatePreservedAgentLocation(fplan, prev, def.seat);
            nextAgents.push(prev);
          } else {
            nextAgents.push({
              id: def.id,
              label: def.label,
              role: def.role,
              roleSubtitle: def.roleSubtitle,
              stageKey: def.stageKey,
              homeRoomId: room.id,
              seatIndex: def.seatIndex,
              x: def.seat.wx,
              y: def.seat.wy,
              facing: def.seat.facing || 'down',
              pose: 'idle',
              mode: 'work',
              activity: 'idle',
              activityLabel: def.idleLabel,
              seatEmotion: 'rock',
              chairStyle: def.seat.chairStyle || 'swivel',
              seatKey: def.seat.seatKey || null,
              inChair: def.seat.pose !== 'idle',
              interactPhase: 'PERFORMING',
              interactStationId: def.seat.id,
              speechBubble: null,
              avatar: def.avatar,
              path: [],
              walkDistPx: 0,
              taskId: null,
              taskTitle: '',
              docColor: def.accentColor,
            });
            agentMeta.set(def.id, {
              loungeSpotId: null,
              loungeSwitchTimer: 0,
              loungeParticleTimer: 0,
              bubbleTimer: 0,
              replyBubbleTimer: 0,
              alertPauseTicks: 0,
              idleTicks: 0,
              idleThreshold: 140 + (agentOrder % 6) * 18,
              workGraceTicks: 0,
              celebrateTimer: 0,
              celebrateUntil: 0,
              terminalOnDuty: def.terminalOnDuty,
              dispatcherOnDuty: def.dispatcherOnDuty,
              pendingDocColor: def.accentColor,
              pendingTaskId: null,
              pendingTaskTitle: '',
              interact: null,
            });
          }
          if (!def.dispatcherOnDuty) agentOrder += 1;
        }
      } else {
        const spec = resolveDeptAgentSpec(room, state.isSoftwareFactory);
        const seat = seats[0];
        const id = `agent:${room.id}`;
        const avatar = composeAvatar(spec.seedKey, {
          role: spec.avatarRole,
          accentColor: accent,
          characterId: resolveAgentCharacterId(id, spec.role, room.stageKey),
        });
        nextIds.add(id);

        const prev = preservePositions ? existingById.get(id) : null;
        if (prev) {
          prev.label = spec.label;
          prev.role = spec.role;
          prev.roleSubtitle = spec.roleSubtitle || '';
          prev.stageKey = room.stageKey || '';
          prev.homeRoomId = room.id;
          prev.seatIndex = 0;
          prev.avatar = avatar;
          const meta = agentMeta.get(id);
          if (meta) {
            meta.terminalOnDuty = spec.terminalOnDuty;
            meta.dispatcherOnDuty = false;
          }
          validatePreservedAgentLocation(fplan, prev, seat);
          nextAgents.push(prev);
        } else {
          nextAgents.push({
            id,
            label: spec.label,
            role: spec.role,
            roleSubtitle: spec.roleSubtitle || '',
            stageKey: room.stageKey || '',
            homeRoomId: room.id,
            seatIndex: 0,
            x: seat.wx,
            y: seat.wy,
            facing: seat.facing || 'down',
            pose: 'idle',
            mode: 'work',
            activity: 'work',
            activityLabel: spec.idleLabel,
            seatEmotion: 'rock',
            chairStyle: seat.chairStyle || 'swivel',
            seatKey: seat.seatKey || null,
            inChair: seat.pose !== 'idle',
            interactPhase: 'PERFORMING',
            interactStationId: seat.id,
            speechBubble: null,
            avatar,
            path: [],
            walkDistPx: 0,
            taskId: null,
            taskTitle: '',
            docColor: accent,
          });
          agentMeta.set(id, {
            loungeSpotId: null,
            loungeSwitchTimer: 0,
            loungeParticleTimer: 0,
            bubbleTimer: 0,
            replyBubbleTimer: 0,
            alertPauseTicks: 0,
            idleTicks: 0,
            idleThreshold: 140 + (agentOrder % 6) * 18,
            workGraceTicks: 0,
            celebrateTimer: 0,
            celebrateUntil: 0,
            terminalOnDuty: spec.terminalOnDuty,
            dispatcherOnDuty: false,
            pendingDocColor: accent,
            pendingTaskId: null,
            pendingTaskTitle: '',
            interact: null,
          });
        }
        agentOrder += 1;
      }
    }

    // Release lounge reservations for removed agents
    for (const [oldId] of existingById) {
      if (!nextIds.has(oldId)) {
        releaseLoungeSpot(oldId);
        agentMeta.delete(oldId);
      }
    }
    state.agents = nextAgents;
  }

  function validatePreservedAgentLocation(fplan, agent, seat) {
    const meta = agentMeta.get(agent.id);
    const ts = fplan.tileSize || TILE_SIZE;
    const isTransitioning = agent.interactPhase === 'ENTERING' || agent.interactPhase === 'EXITING';
    const curTx = Math.floor(agent.x / ts);
    const curTy = Math.floor(agent.y / ts);
    if (!isTransitioning && agent.interactPhase !== 'PERFORMING' && !isWalkableTile(fplan, curTx, curTy)) {
      agent.x = seat.wx;
      agent.y = seat.wy;
      agent.facing = seat.facing || 'down';
      agent.path = [];
      agent.interactPhase = 'PERFORMING';
      agent.interactStationId = seat.id;
      if (meta) meta.interact = null;
      releaseLoungeSpot(agent.id);
      if (agent.mode === 'lounge' || agent.mode === 'to_lounge') {
        agent.mode = 'work';
        agent.pose = 'idle';
      }
      return;
    }

    if (agent.mode === 'work') {
      const staleInteract = Boolean(
        meta?.interact &&
        (!meta.interact.station || meta.interact.station.id !== seat.id ||
          meta.interact.endX !== seat.wx || meta.interact.endY !== seat.wy),
      );
      if (staleInteract || !agent.path || agent.path.length === 0) {
        agent.x = seat.wx;
        agent.y = seat.wy;
        agent.facing = seat.facing || agent.facing;
        agent.interactPhase = 'PERFORMING';
        agent.interactStationId = seat.id;
        agent.path = [];
        if (meta) meta.interact = null;
      }
    } else if (agent.mode === 'lounge' || agent.mode === 'to_lounge') {
      const spot = meta?.loungeSpotId
        ? fplan.loungeSpots.find((s) => s.id === meta.loungeSpotId)
        : null;
      if (!spot) {
        releaseLoungeSpot(agent.id);
        agent.mode = 'work';
        agent.x = seat.wx;
        agent.y = seat.wy;
        agent.facing = seat.facing || agent.facing;
        agent.interactPhase = 'PERFORMING';
        agent.interactStationId = seat.id;
        agent.path = [];
        if (meta) meta.interact = null;
      } else if (agent.mode === 'lounge') {
        const sp = getStationSeat(spot);
        agent.x = sp.wx;
        agent.y = sp.wy;
        agent.interactPhase = 'PERFORMING';
        agent.interactStationId = spot.id;
      } else if (!isTransitioning) {
        const ep = getStationEntry(spot);
        agent.path = buildStrictWorldPath(fplan, agent.x, agent.y, ep.wx, ep.wy);
      }
    } else if (agent.mode === 'to_tray') {
      if (isTransitioning && meta?.interact && meta.interact.station && !fplan.stationsById?.[meta.interact.station.id]) {
        meta.interact = null;
        agent.interactPhase = 'NONE';
        agent.interactStationId = null;
      }
      if (agent.interactPhase !== 'ENTERING' && agent.interactPhase !== 'EXITING') {
        const homeRoom = fplan.roomsById[agent.homeRoomId];
        const tray = homeRoom?.trayTile || seat;
        agent.path = buildStrictWorldPath(fplan, agent.x, agent.y, tray.wx, tray.wy);
      }
    } else if (agent.mode === 'to_desk') {
      if (isTransitioning && meta?.interact) {
        const st = meta.interact.station;
        const sameSeat = Boolean(st && st.id === seat.id && meta.interact.endX === seat.wx && meta.interact.endY === seat.wy);
        if (!sameSeat) {
          meta.interact = null;
          agent.interactPhase = 'NONE';
          agent.interactStationId = null;
        }
      }
      if (agent.interactPhase !== 'ENTERING' && agent.interactPhase !== 'EXITING') {
        const ep = getStationEntry(seat);
        agent.path = buildStrictWorldPath(fplan, agent.x, agent.y, ep.wx, ep.wy);
      }
    }
  }

  function resolveHandoffRooms(handoff) {
    const fplan = state.floorplan;
    const bpInfo = getBlueprintStagesInfo(currentBlueprint);
    const dir = String(handoff.direction || 'advance').trim().toLowerCase();
    const fromStage = String(handoff.from_stage || '').trim().toLowerCase();
    const toStage = String(handoff.to_stage || '').trim().toLowerCase();
    const project = String(handoff.project || '').trim();

    let sourceRoom = null;
    let targetRoom = null;
    let targetStage = toStage;

    if (dir === 'dispatch') {
      sourceRoom = (!fromStage || fromStage === 'boss')
        ? fplan.roomsById.boss
        : (getRoomForTask(fplan, fromStage, project) || fplan.roomsById.boss);
      const fallbackTargetStage = toStage || bpInfo.specStage?.key || bpInfo.workStages[0]?.key || 'spec';
      targetStage = fallbackTargetStage;
      targetRoom = getRoomForTask(fplan, fallbackTargetStage, project);
    } else if (dir === 'split') {
      const specKey = fromStage || bpInfo.specStage?.key || 'spec';
      const devKey = toStage || bpInfo.perProjectStage?.key || 'dev';
      targetStage = devKey;
      sourceRoom = getRoomForTask(fplan, specKey, project) || fplan.roomsById[`dept:${specKey}`] || fplan.roomsById.boss;
      targetRoom = getRoomForTask(fplan, devKey, project);
    } else if (dir === 'ship') {
      const srcKey = fromStage || bpInfo.reviewStage?.key || bpInfo.perProjectStage?.key || 'review';
      const termKey = toStage || bpInfo.terminalStage?.key || 'done';
      targetStage = termKey;
      sourceRoom = getRoomForTask(fplan, srcKey, project)
        || (bpInfo.reviewStage ? fplan.roomsById[`dept:${bpInfo.reviewStage.key}`] : null)
        || fplan.roomsById.boss;
      targetRoom = getRoomForTask(fplan, termKey, project)
        || (bpInfo.terminalStage ? fplan.roomsById[`dept:${bpInfo.terminalStage.key}`] : null);
    } else {
      sourceRoom = fromStage ? getRoomForTask(fplan, fromStage, project) : null;
      targetRoom = toStage ? getRoomForTask(fplan, toStage, project) : null;
      if (!sourceRoom && fromStage === 'boss') sourceRoom = fplan.roomsById.boss;
      if (!targetRoom && (toStage === 'done' || toStage === bpInfo.terminalStage?.key)) {
        targetRoom = bpInfo.terminalStage ? fplan.roomsById[`dept:${bpInfo.terminalStage.key}`] : null;
      }
      if (!sourceRoom) {
        sourceRoom = fplan.roomsById.boss || fplan.roomsById.lounge;
      }
      targetStage = toStage || targetRoom?.stageKey || '';
    }

    if (!sourceRoom || !targetRoom) return null;
    if (sourceRoom.id === targetRoom.id) {
      const aliasedTargetId = toStage && fplan.stageRoomAliases ? fplan.stageRoomAliases[toStage] : null;
      if (aliasedTargetId && fplan.roomsById[aliasedTargetId] && aliasedTargetId !== sourceRoom.id) {
        targetRoom = fplan.roomsById[aliasedTargetId];
      } else if (dir === 'dispatch' && fplan.roomsById.boss && targetRoom.id !== 'boss') {
        sourceRoom = fplan.roomsById.boss;
      } else {
        return null;
      }
    }
    return { sourceRoom, targetRoom, direction: dir, targetStage };
  }

  // The single entry for every courier run. A job from a real channel (`channel` set; the demo choreography sets
  // none) must still be news and must not be an arrival another channel already delivered.
  function enqueueCourierJob(job) {
    if (!job || !job.sourceRoomId || !job.targetRoomId) return false;
    if (job.channel) {
      const nowMs = wallNowMs();
      let eventMs = null;
      if (nowMs !== null) {
        const eventSec = Number(job.eventAtSec);
        const freshMs = (Number(job.freshSec) > 0 ? Number(job.freshSec) : COURIER_EVENT_FRESH_SEC) * 1000;
        eventMs = eventSec > 0 ? eventSec * 1000 : nowMs;
        job.expiresAtMs = eventMs + freshMs;
        if (nowMs > job.expiresAtMs) return false;
      }
      if (job.arrivalTaskId && !claimTaskArrival(job.arrivalTaskId, job.targetRoomId, job.channel, eventMs)) return false;
    }
    if (courierQueue.length >= MAX_COURIER_QUEUE) {
      courierQueue.shift();
    }
    courierQueue.push(job);
    dispatchQueuedCouriers();
    return true;
  }

  function getMailroomPickupPoint(fplan) {
    const mr = fplan?.roomsById?.lounge?.mailroom;
    if (mr && Number.isFinite(mr.wx) && Number.isFinite(mr.wy)) {
      return { wx: mr.wx, wy: mr.wy };
    }
    if (fplan?.mailroomTile && Number.isFinite(fplan.mailroomTile.wx) && Number.isFinite(fplan.mailroomTile.wy)) {
      return { wx: fplan.mailroomTile.wx, wy: fplan.mailroomTile.wy };
    }
    return { wx: 1976, wy: 1004 };
  }

  function dispatchQueuedCouriers() {
    const fplan = state.floorplan;
    while (courierQueue.length > 0) {
      const idleCouriers = state.couriers.filter((c) => c.phase === 'idle');
      if (idleCouriers.length === 0) break;
      const job = courierQueue.shift();
      // Waited too long for a free courier (or for a hidden tab to come back): it is old news now
      if (job.expiresAtMs && (wallNowMs() ?? 0) > job.expiresAtMs) continue;
      const srcRoom = fplan.roomsById[job.sourceRoomId];
      const dstRoom = fplan.roomsById[job.targetRoomId];
      if (!srcRoom || !dstRoom) continue;

      const pickupPt = job.pickupPoint && Number.isFinite(job.pickupPoint.wx) && Number.isFinite(job.pickupPoint.wy)
        ? { wx: job.pickupPoint.wx, wy: job.pickupPoint.wy }
        : (job.direction === 'dispatch'
          ? getMailroomPickupPoint(fplan)
          : makeRoomTargetPoint(fplan, srcRoom));
      const dstPt = job.deliverPoint && Number.isFinite(job.deliverPoint.wx) && Number.isFinite(job.deliverPoint.wy)
        ? { wx: job.deliverPoint.wx, wy: job.deliverPoint.wy }
        : makeRoomTargetPoint(fplan, dstRoom);
      if (!pickupPt || !dstPt) continue;

      // Pick the nearest idle courier to the pickup point (mailroom_1 on dispatch!)
      let idleCourier = idleCouriers[0];
      let bestDist = Infinity;
      for (let i = 0; i < idleCouriers.length; i += 1) {
        const cand = idleCouriers[i];
        const d = Math.hypot((cand.x || 0) - pickupPt.wx, (cand.y || 0) - pickupPt.wy);
        if (d < bestDist) {
          bestDist = d;
          idleCourier = cand;
        }
      }

      const dstMetrics = state.roomMetrics[dstRoom.id];
      const bundleKind = job.rework
        ? 'rework'
        : (job.direction === 'ship' ? 'release' : 'normal');
      const baseBundle = (job.urgent ? 3 : 2) + (job.direction === 'split' || job.direction === 'ship' ? 1 : 0);
      const queueBonus = dstMetrics && dstMetrics.queuedCount >= 3 ? 1 : 0;
      const bundleCount = Math.max(1, Math.min(4, baseBundle + queueBonus));

      idleCourier.direction = job.direction;
      idleCourier.sourceRoomId = srcRoom.id;
      idleCourier.targetRoomId = dstRoom.id;
      idleCourier.targetStage = String(job.targetStage || '').trim().toLowerCase();
      idleCourier.targetAgentId = job.targetAgentId ? String(job.targetAgentId) : null;
      idleCourier.taskId = job.taskId || null;
      idleCourier.project = job.project || '';
      idleCourier.urgent = Boolean(job.urgent);
      idleCourier.rework = Boolean(job.rework);
      idleCourier.bundleKind = bundleKind;
      idleCourier.bundleCount = bundleCount;
      idleCourier.dropoffTimer = 0;
      idleCourier.speechBubble = null;
      idleCourier.docColor = job.rework
        ? REWORK_DOC_COLOR
        : (job.direction === 'ship' ? SHIP_DOC_COLOR : (job.docColor || projectAccentColor(job.project)));

      const meta = courierMeta.get(idleCourier.id);
      if (meta) {
        meta.jobTitle = job.taskTitle || '';
        meta.droppedOff = false;
        meta.bubbleTimer = 0;
        meta.deliverPoint = job.deliverPoint && Number.isFinite(job.deliverPoint.wx) && Number.isFinite(job.deliverPoint.wy)
          ? { wx: job.deliverPoint.wx, wy: job.deliverPoint.wy }
          : null;
      }

      const pickupPath = buildStrictWorldPath(fplan, idleCourier.x, idleCourier.y, pickupPt.wx, pickupPt.wy);
      if (pickupPath.length > 0) {
        idleCourier.phase = 'pickup';
        idleCourier.carrying = false;
        idleCourier.pose = 'walk';
        idleCourier.path = pickupPath;
      } else {
        // Already at pickup point: immediately pick up stack & dash to target desk!
        idleCourier.phase = 'deliver';
        idleCourier.carrying = true;
        idleCourier.pose = 'carry_doc';
        idleCourier.speechBubble = tr('office.sim.courier_depart');
        if (meta) meta.bubbleTimer = 90;
        idleCourier.path = buildStrictWorldPath(fplan, idleCourier.x, idleCourier.y, dstPt.wx, dstPt.wy);
      }

      const dirLabel = job.direction === 'dispatch'
        ? tr('office.sim.courier.dispatch')
        : job.direction === 'split'
          ? tr('office.sim.courier.split')
          : job.direction === 'rework'
            ? tr('office.sim.courier.rework')
            : job.direction === 'ship'
              ? (state.isSoftwareFactory ? tr('office.sim.courier.deploy') : tr('office.sim.courier.publish'))
              : tr('office.sim.courier.deliver');
      const itemTag = job.project ? `${job.project} ` : '';
      const dstLabel = dstRoom.kind === 'terminal' && state.isSoftwareFactory ? tr('office.room.sre_deploy') : dstRoom.shortLabel;
      pushLog(`[${dirLabel}] ${itemTag}${srcRoom.shortLabel} -> ${dstLabel}`, job.direction, dstRoom.id);
    }
  }

  function triggerTerminalDeployCelebration(dstRoom, project = '') {
    if (!dstRoom) return;
    const metrics = state.roomMetrics[dstRoom.id] || null;
    state.sreDeployFlash = SRE_DEPLOY_FLASH_SEC;
    if (metrics) {
      metrics.deployFlash = DEPLOY_FLASH_TICKS;
      metrics.isLit = true;
    }
    // Celebration emerald + gold particles in SRE Ops Bay / Ship Gate
    for (let i = 0; i < 14; i += 1) {
      const angle = (Math.PI * 2 * i) / 14 + (rng() - 0.5) * 0.25;
      const speed = 0.7 + rng() * 1.3;
      spawnParticle({
        kind: i % 3 === 0 ? 'spark' : 'confetti',
        x: dstRoom.cx + (rng() - 0.5) * 36,
        y: dstRoom.cy + (rng() - 0.5) * 20,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 0.6,
        life: 40 + Math.floor(rng() * 24),
        maxLife: 64,
        color: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
        size: i % 3 === 0 ? 2 : 3,
      });
    }

    // Trigger SRE Operator / Shipper brief celebrate pose!
    const opsAgents = state.agents.filter((a) => a.homeRoomId === dstRoom.id);
    for (const op of opsAgents) {
      const aMeta = agentMeta.get(op.id);
      op.pose = 'celebrate';
      op.activity = 'celebrate';
      op.activityLabel = state.isSoftwareFactory ? tr('office.sim.sre_done_act') : tr('office.sim.pub_done_act');
      op.speechBubble = state.isSoftwareFactory ? tr('office.sim.sre_done_bub') : tr('office.sim.pub_done_bub');
      if (aMeta) {
        aMeta.celebrateTimer = CELEBRATE_TICKS;
        aMeta.celebrateUntil = Math.max(aMeta.celebrateUntil || 0, state.nowMs + 6000);
      }
    }

    const shipMsg = state.isSoftwareFactory
      ? tr('office.sim.sre_done_log', { proj: project || 'release' })
      : tr('office.sim.pub_done_log', { proj: project || 'item' });
    pushLog(shipMsg, 'ship', dstRoom.id);
  }

  // The SRE / shipper stays on duty at the console, but types only for real work: a live deploy task or a bot of
  // the sre project working right now. Blocked, unattended and queued work, and a quiet room, leave it seated
  // with its hands off the keyboard.
  function reconcileTerminalOnDutyAgent(agent, meta, room, metrics) {
    if (!agent || !meta || !room || !metrics) return;
    if (meta.celebrateTimer > 0) return;

    const seat = room.seats[agent.seatIndex] || room.seats[0];
    const hasReplyBubble = (meta.replyBubbleTimer || 0) > 0;
    const workingTask = metrics.liveTasks[0] || null;
    const blockedTask = metrics.blockedTasks[0] || null;
    const botStatus = state.isSoftwareFactory ? describeWorkingBots(state.sreBots, tr('office.sim.bots_sre')) : null;

    agent.mode = 'work';
    agent.facing = seat?.facing || 'down';

    if (workingTask) {
      const status = buildAuthenticTaskStatus(workingTask);
      const fallbackLabel = state.isSoftwareFactory ? tr('office.sim.sre_fallback') : tr('office.sim.pub_fallback');
      agent.taskId = workingTask.id || null;
      agent.taskTitle = String(workingTask.title || '');
      agent.docColor = workingTask.project ? projectAccentColor(workingTask.project) : roomAccentColor(room);
      agent.pose = 'sit_type';
      agent.activity = 'work';
      agent.activityLabel = (status.activityLabel && status.activityLabel !== tr('office.sim.running_act') && status.activityLabel !== tr('office.sim.standby'))
        ? status.activityLabel
        : fallbackLabel;
      if (!hasReplyBubble) {
        agent.speechBubble = status.speechBubble;
      }
      return;
    }

    if (botStatus) {
      agent.taskId = null;
      agent.taskTitle = '';
      agent.docColor = roomAccentColor(room);
      agent.pose = 'sit_type';
      agent.activity = 'work';
      agent.activityLabel = botStatus.activityLabel;
      if (!hasReplyBubble) {
        agent.speechBubble = botStatus.speechBubble;
      }
      return;
    }

    if (blockedTask) {
      const nextStep = extractCurrentStep(blockedTask.next_action);
      const rawHint = (nextStep && !GENERIC_NEXT_RE.test(nextStep))
        ? nextStep
        : (blockedTask.title || blockedTask.id || tr('office.sim.sre_blocked_short'));
      agent.taskId = blockedTask.id || null;
      agent.taskTitle = String(blockedTask.title || '');
      agent.docColor = blockedTask.project ? projectAccentColor(blockedTask.project) : roomAccentColor(room);
      agent.pose = 'idle';
      agent.activity = 'alert';
      agent.activityLabel = tr('office.sim.sre_blocked');
      if (!hasReplyBubble) {
        agent.speechBubble = truncateText(rawHint, 12) || tr('office.sim.sre_blocked_short');
      }
      return;
    }

    agent.taskId = null;
    agent.taskTitle = '';
    agent.docColor = roomAccentColor(room);
    agent.pose = 'idle';
    if (!hasReplyBubble) {
      agent.speechBubble = null;
    }

    if (metrics.parkedTasks.length > 0) {
      agent.activity = 'idle';
      agent.activityLabel = parkedLabel(metrics.parkedTasks.length);
      return;
    }

    agent.activity = 'work';
    if (metrics.queuedTasks.length > 0) {
      agent.activityLabel = tr('office.sim.sre_queue', { count: metrics.queuedTasks.length });
      return;
    }
    if (!state.isSoftwareFactory) {
      agent.activityLabel = tr('office.sim.pub_standby');
    } else {
      agent.activityLabel = state.remoteOnline === false ? tr('office.sim.remote_offline') : tr('office.sim.remote_monitor');
    }
  }

  function selectDropoffCandidates(dstRoom, courier) {
    const roomAgents = state.agents.filter((a) => a.homeRoomId === dstRoom.id);
    if (roomAgents.length <= 1) return roomAgents;

    if (courier.targetAgentId) {
      const byId = roomAgents.find((a) => a.id === courier.targetAgentId);
      if (byId) return [byId];
    }

    if (dstRoom.hasDualSeats && dstRoom.wing === 'top_left') {
      const targetStage = String(courier.targetStage || '').trim().toLowerCase();
      const isExplicitDispatch = targetStage === 'dispatch' || targetStage === 'triage' || targetStage === 'assign';
      if (isExplicitDispatch) {
        const disp = roomAgents.find((a) => a.role === 'dispatcher');
        return disp ? [disp] : [];
      }
      const cmd = roomAgents.find((a) => a.role === 'commander')
        || roomAgents.find((a) => a.role !== 'dispatcher');
      return cmd ? [cmd] : [];
    }

    return roomAgents;
  }

  function triggerCourierDropoffEffects(courier) {
    const fplan = state.floorplan;
    const dstRoom = fplan.roomsById[courier.targetRoomId];
    const metrics = dstRoom ? state.roomMetrics[dstRoom.id] : null;
    const meta = courierMeta.get(courier.id);
    const jobTitle = meta?.jobTitle || '';

    // Visual stack bounce pulse & floating delivery micro-popup right above target room doorway stack!
    if (dstRoom) {
      if (metrics) {
        metrics.stackPulse = 1.0;
        metrics.counterPulse = 1.0;
      }
      const stackAnchor = dstRoom.counterRect
        ? { wx: dstRoom.counterRect.x + dstRoom.counterRect.w * 0.5, wy: dstRoom.counterRect.y }
        : (dstRoom.docStacks?.queued || dstRoom.trayTile || { wx: dstRoom.cx, wy: dstRoom.cy });
      const toastText = courier.rework
        ? tr('office.sim.badge_rework')
        : (courier.direction === 'ship' ? tr('office.sim.badge_ship') : tr('office.sim.badge_delivered'));
      const toastColor = courier.rework
        ? '#f87171'
        : (courier.direction === 'ship' ? '#34d399' : '#38bdf8');
      spawnParticle({
        kind: 'toast',
        text: toastText,
        x: stackAnchor.wx,
        y: stackAnchor.wy - 18,
        vx: 0,
        vy: -0.34,
        life: 48,
        maxLife: 48,
        color: toastColor,
        size: 10,
      });
    }

    if (dstRoom && courier.direction === 'ship') {
      triggerTerminalDeployCelebration(dstRoom, courier.project);
    } else if (dstRoom) {
      const candidates = selectDropoffCandidates(dstRoom, courier);
      const restingAgent = candidates.find((a) => a.mode === 'lounge' || a.mode === 'to_lounge');
      if (restingAgent) {
        if (metrics) {
          metrics.isLit = true;
        }
        triggerAgentWakeup(restingAgent, {
          docColor: courier.docColor,
          taskId: courier.taskId,
          taskTitle: jobTitle,
          rework: courier.rework,
          workGraceTicks: WORK_GRACE_TICKS,
        });
      } else if (candidates.length > 0) {
        const targetAgent = candidates[0];
        const aMeta = agentMeta.get(targetAgent.id);
        if (aMeta && aMeta.dispatcherOnDuty) {
          // Strict real-signal guard (#D12): never animate or light up Chief Dispatcher without a real dispatch signal.
          if (state.dispatcherActive && targetAgent.mode === 'work') {
            if (metrics) {
              metrics.isLit = true;
            }
            if (courier.taskId) targetAgent.taskId = courier.taskId;
            if (jobTitle) targetAgent.taskTitle = jobTitle;
            targetAgent.pose = 'sit_type';
            if ((aMeta.replyBubbleTimer || 0) <= 0) {
              targetAgent.speechBubble = courier.rework ? tr('office.sim.recv_rework') : tr('office.sim.recv_new');
              aMeta.bubbleTimer = 50;
            }
          }
        } else {
          if (metrics) {
            metrics.isLit = true;
          }
          targetAgent.docColor = courier.docColor;
          if (courier.taskId) targetAgent.taskId = courier.taskId;
          if (jobTitle) targetAgent.taskTitle = jobTitle;
          if (targetAgent.mode === 'work') {
            targetAgent.pose = 'sit_type';
            if (!aMeta || (aMeta.replyBubbleTimer || 0) <= 0) {
              targetAgent.speechBubble = courier.rework ? tr('office.sim.recv_rework') : tr('office.sim.recv_new');
              if (aMeta) aMeta.bubbleTimer = 50;
            }
            if (aMeta) {
              aMeta.workGraceTicks = Math.max(aMeta.workGraceTicks, WORK_GRACE_TICKS);
              aMeta.deskWork = true;
            }
          }
        }
      } else if (metrics) {
        metrics.isLit = true;
      }
    }
  }

  function pickNextCourierRoamIdx(courierId, prevIdx) {
    const taken = new Set();
    for (const [cid, m] of courierMeta.entries()) {
      if (cid !== courierId && Number.isInteger(m?.roamTargetIdx)) {
        taken.add(m.roamTargetIdx);
      }
    }
    const candidates = [];
    for (let i = 0; i < COURIER_ROAM_WAYPOINTS.length; i += 1) {
      if (i !== prevIdx && !taken.has(i)) candidates.push(i);
    }
    if (candidates.length === 0) {
      for (let i = 0; i < COURIER_ROAM_WAYPOINTS.length; i += 1) {
        if (i !== prevIdx) candidates.push(i);
      }
    }
    return candidates[Math.floor(rng() * candidates.length) % candidates.length] ?? 0;
  }

  function startCourierReturnLeg(courier) {
    const fplan = state.floorplan;
    const meta = courierMeta.get(courier.id);
    const nextIdx = pickNextCourierRoamIdx(courier.id, meta?.roamTargetIdx ?? -1);
    const wp = COURIER_ROAM_WAYPOINTS[nextIdx] || { wx: 1520, wy: 864 };
    if (meta) {
      meta.roamTargetIdx = nextIdx;
      meta.roamPauseSec = 3.0 + rng() * 3.0;
    }
    courier.dropoffTimer = 0;
    courier.carrying = false;
    courier.speechBubble = null;
    courier.phase = 'return';
    courier.pose = 'walk';
    courier.path = buildStrictWorldPath(fplan, courier.x, courier.y, wp.wx, wp.wy);
  }

  function handleCourierDeliveryArrival(courier) {
    const meta = courierMeta.get(courier.id);
    if (!meta || !meta.droppedOff) {
      if (meta) meta.droppedOff = true;
      triggerCourierDropoffEffects(courier);
      courier.carrying = false;
      courier.speechBubble = null;
      courier.dropoffTimer = COURIER_DROPOFF_SEC;
      courier.pose = 'dropoff';
    }
  }

  function applyWorldData(payload, { isDemo = false, detectFallbackDiff = true } = {}) {
    const data = payload && typeof payload === 'object' ? payload : {};
    const nextBlueprint = data.blueprint ? normalizeBlueprint(data.blueprint) : currentBlueprint;
    const isSoftware = isSoftwareFactoryBlueprint(nextBlueprint);
    const bpInfo = getBlueprintStagesInfo(nextBlueprint);
    const activeProjectsOnly = Boolean(data.activeProjectsOnly);

    const rawTasks = Array.isArray(data.tasks) ? data.tasks : [];
    const senseData = data.senseData && typeof data.senseData === 'object' ? data.senseData : null;
    // Only a fresh sensor's lists are used. A stale one's worker list is something nobody can vouch for any
    // more, so it is dropped here; which tasks still count as live is decided per task (see isTaskLiveNow).
    const senseFresh = isSenseFresh(senseData);
    const quietSince = senseQuietSince(senseData);
    const activeWorkers = senseFresh && Array.isArray(senseData.active_workers) ? senseData.active_workers : [];

    // 1. Build merged project catalog from explicit projects + open tasks + active workers.
    // Merge project ids case-insensitively so casing variants (e.g. mixed vs lower case) share one desk and total.
    const explicitProjects = Array.isArray(data.projects)
      ? normalizeProjectList(data.projects)
      : currentProjects.map((p) => ({ ...p }));
    const projectMap = new Map();
    const canonicalByLower = new Map();
    const registerProjectEntry = (rawId, rawLabel = '') => {
      const id = String(rawId || '').trim();
      if (!id) return '';
      const lower = id.toLowerCase();
      const existingId = canonicalByLower.get(lower);
      if (existingId) {
        const cur = projectMap.get(existingId);
        if (cur && (!cur.label || cur.label === cur.id) && rawLabel && rawLabel !== id) {
          cur.label = rawLabel;
        }
        return existingId;
      }
      canonicalByLower.set(lower, id);
      projectMap.set(id, { id, label: rawLabel || id });
      return id;
    };
    for (const p of explicitProjects) {
      registerProjectEntry(p.id, p.label);
    }
    const activeProjectSet = new Set();

    // First pass: inspect open tasks & live workers to discover project ids and active counts.
    const perProjectStageKeys = new Set(
      bpInfo.workStages.filter((s) => s.staffing === 'per_project').map((s) => s.key),
    );
    const projectsWithDevTask = new Set();
    const classifiedTasks = [];
    const matchedWorkerKeys = new Set();
    const matchedTaskIds = new Set();
    const isWorkingState = (raw) => {
      const st = String(raw?.state || '').trim().toLowerCase();
      return st === 'running' || st === 'claiming' || st === 'saved' || st === 'review';
    };
    const workingTasks = rawTasks.filter((raw) => raw && typeof raw === 'object' && isWorkingState(raw));
    const workerBoundTo = buildWorkerBinding(activeWorkers, workingTasks);
    // One worker, one task: the workers (project::worktree) the sensor itself already put on a live task. Such
    // a worker cannot vouch for another task that merely still carries its name (a left-over or guessed
    // live_worker), while a worker of the same name in another project is somebody else and stays free.
    const takenWorkers = new Set();
    const sensorHeld = new Map();
    for (const raw of workingTasks) {
      if (!isTaskLiveNow(raw, senseFresh, quietSince)) continue;
      const held = workerBoundTo(raw, takenWorkers, true);
      if (!held) continue;
      takenWorkers.add(held.key);
      sensorHeld.set(raw, held);
    }

    for (const raw of rawTasks) {
      if (!raw || typeof raw !== 'object') continue;
      let bucket = classifyTaskBucket(raw);
      const rawProj = String(raw.project || '').trim();
      if (!bucket) {
        // Closed task: keep record for transition diffing only.
        continue;
      }
      const proj = rawProj ? registerProjectEntry(rawProj) : '';
      const stageKey = resolveTaskStageKey(raw, bpInfo, isSoftware, activeWorkers);
      if (proj) {
        activeProjectSet.add(proj);
        if (perProjectStageKeys.has(stageKey)) {
          projectsWithDevTask.add(proj.toLowerCase());
        }
      }
      // Who is on an in-progress task right now: the sensor's word (isTaskLiveNow), or a fresh active worker tied
      // to it. The sensor does not see the agents' own heartbeats, so it can write idle or stalled on a task a
      // heartbeat worker is on; that worker is the proof, and the task's own NPC shows it. Only a task somebody is
      // on takes its worker out of the list below: a task nobody is on must never swallow an active worker.
      let task = raw;
      let live = false;
      if (isWorkingState(raw)) {
        live = isTaskLiveNow(raw, senseFresh, quietSince);
        const boundWorker = live ? sensorHeld.get(raw) : workerBoundTo(raw, takenWorkers);
        if (!live && boundWorker) {
          live = true;
          task = { ...raw, _workerLive: boundWorker.name }; // a marked copy: the caller's task object is shared
          takenWorkers.add(boundWorker.key); // and that worker is used up for the tasks after this one
        }
        if (live) {
          bucket = 'working';
          if (raw.id) matchedTaskIds.add(String(raw.id));
          if (boundWorker) matchedWorkerKeys.add(boundWorker.key);
        } else if (isTaskTrueStuck(task)) {
          // A stalled task with no live worker belongs solely to blocked/stuck (never double-counted into working).
          bucket = 'blocked';
        }
      }
      classifiedTasks.push({ task, bucket, stageKey, project: proj, live });
    }

    // Project untracked live workers from senseData.active_workers when sensing enabled.
    const untrackedLiveTasks = [];
    if (nextBlueprint.sensing?.worktree_roles !== false && activeWorkers.length > 0) {
      const seenWorkers = new Set();
      const projectsByName = new Map();
      for (const w of activeWorkers) {
        const wt = workerNameOf(w);
        if (!wt) continue;
        if (!projectsByName.has(wt)) projectsByName.set(wt, new Set());
        projectsByName.get(wt).add(workerKeyOf(w && typeof w === 'object' ? w.project : '', wt));
      }
      for (const w of activeWorkers) {
        if (!w) continue;
        if (typeof w === 'object' && String(w.role || '').trim().toLowerCase() === 'collab_bot') continue;
        const wt = workerNameOf(w);
        const rawWProj = typeof w === 'object' && w.project ? String(w.project).trim() : '';
        const wKey = workerKeyOf(rawWProj, wt);
        if (!wt || seenWorkers.has(wKey) || matchedWorkerKeys.has(wKey)) continue;
        const wTid = typeof w === 'object' && w.task_id ? String(w.task_id).trim() : '';
        if (wTid && matchedTaskIds.has(wTid)) continue;
        seenWorkers.add(wKey);
        // A name only one worker carries keeps its plain id; a shared one is told apart by its project
        const liveId = projectsByName.get(wt).size > 1 ? `__live__:${wKey}` : `__live__:${wt}`;

        const rawStage = typeof w === 'object' && typeof w.stage === 'string' ? w.stage.trim().toLowerCase() : '';
        const explicitCandidate = rawStage && rawStage !== 'none' && rawStage !== 'null'
          ? rawStage
          : inferWorkerStageFromName(wt, '');
        const candidate = explicitCandidate || 'dev';
        const aliasedCandidate = resolveWorkStageAlias(candidate, bpInfo);
        const stageKey = aliasedCandidate
          || (candidate === 'review' && bpInfo.reviewStage
            ? bpInfo.reviewStage.key
            : candidate === 'spec' && bpInfo.specStage
              ? bpInfo.specStage.key
              : (bpInfo.perProjectStage?.key || bpInfo.workStages[0]?.key || 'dev'));

        const wProj = rawWProj ? registerProjectEntry(rawWProj) : '';
        if (wProj) {
          activeProjectSet.add(wProj);
          if (perProjectStageKeys.has(stageKey)) {
            projectsWithDevTask.add(wProj.toLowerCase());
          }
        }

        const synthTask = {
          id: liveId,
          project: wProj,
          title: wt,
          state: 'running',
          stage: stageKey,
          live_state: 'live',
          live_worker: wt,
          agent: typeof w === 'object' && w.agent ? String(w.agent).trim() : '',
          session_key: typeof w === 'object' && w.session_key ? String(w.session_key).trim() : '',
          _untrackedLive: true,
          _hasExplicitStage: Boolean(explicitCandidate),
          _explicitStage: explicitCandidate || '',
        };
        untrackedLiveTasks.push({ task: synthTask, bucket: 'working', stageKey, project: wProj, live: true });
      }
    }

    const allOpenClassified = [...classifiedTasks, ...untrackedLiveTasks];
    const hasTasksSignal = data.hasTasksSignal !== undefined
      ? Boolean(data.hasTasksSignal)
      : (Array.isArray(data.tasks) && data.tasksLoaded !== false);
    const focusProjectLower = String(data.focusProject || '').trim().toLowerCase();
    const hiddenEmptySet = new Set(
      (Array.isArray(data.hiddenEmptyProjects) ? data.hiddenEmptyProjects : [])
        .map((id) => String(id || '').trim().toLowerCase())
        .filter(Boolean),
    );
    const activeProjectLower = new Set();
    for (const pid of activeProjectSet) {
      activeProjectLower.add(String(pid || '').trim().toLowerCase());
    }
    if (senseFresh) {
      for (const w of activeWorkers) {
        const pid = typeof w === 'object' && w?.project ? String(w.project).trim().toLowerCase() : '';
        if (pid) activeProjectLower.add(pid);
      }
      if (Array.isArray(senseData?.active_bots)) {
        for (const b of senseData.active_bots) {
          const pid = typeof b === 'object' && b?.project ? String(b.project).trim().toLowerCase() : '';
          if (pid) activeProjectLower.add(pid);
        }
      }
    }

    // Assemble final project list (preserving explicit order first, then newly discovered).
    // Exclude standalone infra/ops-only projects ("ops", "sre") from Open-Plan dev pods unless they have a dev-stage task.
    let nextProjects = [];
    for (const p of projectMap.values()) {
      const lowerId = p.id.toLowerCase();
      const hasActivity = activeProjectSet.has(p.id) || activeProjectLower.has(lowerId);
      if (activeProjectsOnly && !hasActivity) continue;
      if (hasTasksSignal && hiddenEmptySet.has(lowerId) && !hasActivity && lowerId !== focusProjectLower) continue;
      if (isSoftware && NON_DEV_LINE_PROJECTS.has(lowerId) && !projectsWithDevTask.has(lowerId)) {
        continue;
      }
      nextProjects.push(p);
    }

    // 2. Compute per-project parallel worker seat counts (1..4).
    const nextWorkerCounts = Object.create(null);
    for (const p of nextProjects) {
      nextWorkerCounts[p.id] = 1;
    }
    // Every in-progress item that will sit in the pod needs a desk there: the per-project stage, and a shared
    // stage (test) that routes project-tagged work to the pod. Counting only the former left a test worker
    // running next to a dev worker without an NPC.
    const podRouteFp = podRouteFloorplan(nextBlueprint);
    const perProjWorkingCounts = Object.create(null);
    for (const item of allOpenClassified) {
      if (item.bucket !== 'working' || !item.project) continue;
      if (!isProjectPodStage(podRouteFp, item.stageKey, perProjectStageKeys)) continue;
      perProjWorkingCounts[item.project] = (perProjWorkingCounts[item.project] || 0) + 1;
    }
    for (const pid of Object.keys(perProjWorkingCounts)) {
      nextWorkerCounts[pid] = Math.max(1, Math.min(4, perProjWorkingCounts[pid]));
    }

    // 3. Rebuild floorplan ONLY when blueprint / projects / worker seat counts / floorIndex actually changed!
    let totalSeatsNeeded = 0;
    for (const p of nextProjects) {
      totalSeatsNeeded += Math.max(1, Math.min(4, Number(nextWorkerCounts[p.id]) || 1));
    }
    const nextTotalFloors = Math.max(1, Math.ceil(totalSeatsNeeded / MAX_SEATS_PER_FLOOR));
    if (currentFloorIndex >= nextTotalFloors) {
      currentFloorIndex = Math.max(0, nextTotalFloors - 1);
    }
    const nextSig = buildLayoutSignature(nextBlueprint, nextProjects, nextWorkerCounts, currentFloorIndex);
    const needsRebuild = nextSig !== layoutSignature;

    currentBlueprint = nextBlueprint;
    currentProjects = nextProjects;
    workerCountsByProject = nextWorkerCounts;
    state.isSoftwareFactory = isSoftware;

    const prevMetrics = state.roomMetrics;

    if (needsRebuild) {
      layoutSignature = nextSig;
      const newFp = computeOfficeFloorplan(currentBlueprint, currentProjects, {
        workerCountsByProject,
        floorIndex: currentFloorIndex,
      });
      state.floorplan = newFp;
      state.floorIndex = newFp.floorIndex || 0;
      state.totalFloors = newFp.totalFloors || 1;
      currentFloorIndex = state.floorIndex;

      // Preserve Boss position or active station across floorplan rebuilds safely.
      const bossInStation =
        state.boss.interactPhase === 'PERFORMING' ||
        state.boss.interactPhase === 'ENTERING' ||
        state.boss.interactPhase === 'EXITING';
      const preservedStation = bossInStation && state.boss.interactStationId
        ? getStationById(newFp, state.boss.interactStationId)
        : null;

      if (preservedStation) {
        bossInteract.station = preservedStation;
        if (state.boss.interactPhase === 'PERFORMING') {
          const sp = getStationSeat(preservedStation);
          state.boss.x = sp.wx;
          state.boss.y = sp.wy;
        }
      } else if (!canStandAtWorldPos(newFp, state.boss.x, state.boss.y, BOSS_RADIUS)) {
        // Nearest point the Boss can really stand on at BOSS_RADIUS (a coarse tile centre can itself be invalid);
        // the search reach covers a Boss left in the middle of a freshly stamped desk-island core.
        const safe = findNearestStandableWorldPos(newFp, state.boss.x, state.boss.y, BOSS_RADIUS, BOSS_REBUILD_RESCUE_PX);
        if (safe) {
          state.boss.x = safe.x;
          state.boss.y = safe.y;
          state.boss.interactPhase = 'NONE';
          state.boss.interactStationId = null;
          bossInteract.station = null;
        } else {
          const bd = getStationById(newFp, 'boss_desk') || newFp.bossSpawnTile;
          state.boss.x = bd.wx;
          state.boss.y = bd.wy;
          state.boss.interactPhase = 'PERFORMING';
          state.boss.interactStationId = bd.id || 'boss_desk';
          bossInteract.station = bd;
        }
        state.boss.path = [];
      } else if (state.boss.path.length > 0) {
        const goal = state.boss.path[state.boss.path.length - 1];
        state.boss.path = buildBossWorldPath(newFp, state.boss.x, state.boss.y, goal.x, goal.y);
      }

      ensureRoomMetricsInitialized(newFp, prevMetrics);
      syncAgentsToFloorplan(newFp, true);
      initCouriers(newFp, true);
      updateBossLocation();
    } else {
      ensureRoomMetricsInitialized(state.floorplan, prevMetrics);
    }

    // 4. Populate roomMetrics buckets cleanly from real open tasks + untracked live workers.
    const fplan = state.floorplan;
    const nextTaskRoomMap = new Map();

    for (const item of allOpenClassified) {
      let room = getRoomForTask(fplan, item.stageKey, item.project);
      if (!room) {
        const offFloorProject = Boolean(
          item.project &&
          fplan.projectFloorMap &&
          Number.isInteger(fplan.projectFloorMap[item.project]) &&
          fplan.projectFloorMap[item.project] !== fplan.floorIndex &&
          perProjectStageKeys.has(item.stageKey),
        );
        if (offFloorProject) {
          continue;
        }
        room = fplan.rooms.find((r) => r.stageKey === item.stageKey)
          || fplan.rooms.find((r) => r.kind === 'dept')
          || fplan.roomsById.boss;
      }
      if (!room) continue;
      const m = state.roomMetrics[room.id];
      if (!m) continue;

      if (item.bucket === 'working') {
        // Counters follow the ledger; project desk lighting and NPC animation follow real liveness.
        m.workingTasks.push(item.task);
        m.activeCount = m.workingTasks.length;
        if (item.live) {
          m.liveTasks.push(item.task);
          m.liveCount = m.liveTasks.length;
          m.isLit = true;
        } else {
          m.parkedTasks.push(item.task);
          if (room.kind !== 'project') m.isLit = true;
        }
        if (room.wing === 'top_left') {
          if (isDispatchStageKey(item.stageKey)) {
            m.dispatchWorkingTasks.push(item.task);
            if (item.live) m.dispatchLiveTasks.push(item.task);
          } else {
            m.specWorkingTasks.push(item.task);
            if (item.live) m.specLiveTasks.push(item.task);
          }
        }
      } else if (item.bucket === 'blocked') {
        m.blockedTasks.push(item.task);
        m.blockedCount += 1;
        const lvLower = String(item.task.live_state || '').trim().toLowerCase();
        const stLower = String(item.task.state || '').trim().toLowerCase();
        if (lvLower === 'stalled' && stLower !== 'blocked') {
          m.stalledCount += 1;
        }
        if (room.kind !== 'project') m.isLit = true;
        if (room.wing === 'top_left') {
          if (isDispatchStageKey(item.stageKey)) m.dispatchBlockedTasks.push(item.task);
          else m.specBlockedTasks.push(item.task);
        }
      } else if (item.bucket === 'decision') {
        m.decisionTasks.push(item.task);
        m.decisionCount = m.decisionTasks.length;
        if (room.wing === 'top_left') {
          if (isDispatchStageKey(item.stageKey)) m.dispatchDecisionTasks.push(item.task);
          else m.specDecisionTasks.push(item.task);
        }
      } else {
        m.queuedTasks.push(item.task);
        m.queuedCount = m.queuedTasks.length;
        const stLower = String(item.task.state || '').trim().toLowerCase();
        const lvLower = String(item.task.live_state || '').trim().toLowerCase();
        if (stLower === 'waiting' || lvLower === 'queued') {
          m.waitingCount += 1;
        }
        if (room.wing === 'top_left') {
          if (isDispatchStageKey(item.stageKey)) m.dispatchQueuedTasks.push(item.task);
          else m.specQueuedTasks.push(item.task);
        }
      }
      if (isAlertTask(item.task)) {
        m.alertCount += 1;
      }

      if (item.task.id && !item.task._untrackedLive) {
        nextTaskRoomMap.set(String(item.task.id), {
          roomId: room.id,
          stageKey: item.stageKey,
          state: String(item.task.state || ''),
          project: item.project,
          title: String(item.task.title || ''),
          priority: parsePriority(item.task.priority, 2),
          bucket: item.bucket,
        });
      }
    }

    // 5. Fallback transition diffing between consecutive syncWorldData calls (zero double-couriers!).
    if (detectFallbackDiff && !isDemo && hasSyncedTasksOnce) {
      // Detect newly closed tasks from rawTasks
      const closedById = new Map();
      for (const raw of rawTasks) {
        if (raw && raw.id && String(raw.state || '').trim().toLowerCase() === 'closed') {
          closedById.set(String(raw.id), raw);
        }
      }

      const terminalRoom = bpInfo.terminalStage ? fplan.roomsById[`dept:${bpInfo.terminalStage.key}`] : null;
      for (const [tid, prevInfo] of prevTaskRoomById) {
        const closedTask = closedById.get(tid);
        if (closedTask && terminalRoom) {
          bossCelebrateUntil = state.nowMs + BOSS_SEAT_SUCCESS_MS;
          if (prevInfo.roomId === terminalRoom.id || prevInfo.stageKey === bpInfo.deployStage?.key) {
            // Task closed while already inside SRE Server Room: trigger deploy flash & celebration directly without a zero-distance self-courier!
            const tMetrics = state.roomMetrics[terminalRoom.id];
            if (tMetrics) {
              tMetrics.stackPulse = 1.0;
              tMetrics.counterPulse = 1.0;
            }
            const stackAnchor = terminalRoom.docStacks?.queued || terminalRoom.trayTile || { wx: terminalRoom.cx, wy: terminalRoom.cy };
            spawnParticle({
              kind: 'toast',
              text: '上線交付',
              x: stackAnchor.wx,
              y: stackAnchor.wy - 18,
              vx: 0,
              vy: -0.34,
              life: 48,
              maxLife: 48,
              color: '#34d399',
              size: 10,
            });
            triggerTerminalDeployCelebration(terminalRoom, prevInfo.project);
            continue;
          }
          // Trigger 6s happy celebration for source project agents & SRE, plus the Boss success burst, when a task ships!
          for (const ag of state.agents) {
            if (ag.homeRoomId === prevInfo.roomId || ag.homeRoomId === terminalRoom.id) {
              const am = agentMeta.get(ag.id);
              if (am) am.celebrateUntil = Math.max(am.celebrateUntil || 0, state.nowMs + 6000);
            }
          }
          enqueueCourierJob({
            channel: 'diff',
            arrivalTaskId: tid,
            direction: 'ship',
            sourceRoomId: prevInfo.roomId,
            targetRoomId: terminalRoom.id,
            targetStage: bpInfo.terminalStage?.key || 'done',
            taskId: tid,
            project: prevInfo.project,
            taskTitle: String(closedTask.title || prevInfo.title || ''),
            docColor: SHIP_DOC_COLOR,
            urgent: prevInfo.priority <= 1,
            rework: false,
          });
          continue;
        }

        const nextInfo = nextTaskRoomMap.get(tid);
        if (!nextInfo || nextInfo.roomId === prevInfo.roomId || nextInfo.bucket !== 'working') continue;
        const prevIdx = bpInfo.stageIndexByKey.get(prevInfo.stageKey) ?? 1;
        const nextIdx = bpInfo.stageIndexByKey.get(nextInfo.stageKey) ?? 1;
        let direction = 'advance';
        if (nextIdx < prevIdx) {
          direction = 'rework';
        } else if (prevInfo.stageKey === bpInfo.specStage?.key && fplan.roomsById[nextInfo.roomId]?.kind === 'project') {
          direction = 'split';
        }
        enqueueCourierJob({
          channel: 'diff',
          arrivalTaskId: tid,
          direction,
          sourceRoomId: prevInfo.roomId,
          targetRoomId: nextInfo.roomId,
          targetStage: nextInfo.stageKey || '',
          taskId: tid,
          project: nextInfo.project,
          taskTitle: nextInfo.title,
          docColor: projectAccentColor(nextInfo.project),
          urgent: nextInfo.priority <= 1,
          rework: direction === 'rework',
        });
      }
    }

    if (!isDemo) {
      prevTaskRoomById = nextTaskRoomMap;
      hasSyncedTasksOnce = true;
    }

    // 5b. Resolve dynamic Chief Dispatcher label, real signal status & live dispatch handoff couriers!
    if (!isDemo) {
      if (typeof data.dispatcherLabel === 'string' && data.dispatcherLabel.trim()) {
        explicitDispatcherLabel = data.dispatcherLabel.trim();
      }
      if (typeof data.dispatcherName === 'string' && data.dispatcherName.trim()) {
        explicitDispatcherName = data.dispatcherName.trim();
      }
      currentDispatcherLabel = resolveDispatcherLabel(senseData, explicitDispatcherLabel, explicitDispatcherName);
      state.dispatcherLabel = currentDispatcherLabel;
    }

    const warRoom = fplan.rooms.find((r) => r.wing === 'top_left') || null;
    const warMetrics = warRoom ? state.roomMetrics[warRoom.id] : null;
    const dispSignal = isDemo
      ? {
          active: Boolean(warMetrics && warMetrics.dispatchWorkingTasks.length > 0),
          botWorking: false,
          hasActiveBot: false,
          staleSensor: false,
          taskCount: warMetrics ? warMetrics.dispatchWorkingTasks.length : 0,
        }
      : computeDispatcherRealSignal(senseData, warMetrics ? warMetrics.dispatchWorkingTasks : []);
    state.dispatcherActive = Boolean(dispSignal.active);
    state.dispatcherStale = Boolean(dispSignal.staleSensor);
    state.dispatcherStatus = isDemo ? null : (senseData?.dispatcher_status || null);
    state.senseFresh = Boolean(!isDemo && senseFresh);
    state.senseStale = Boolean(!isDemo && senseData && senseData.stale_sensor === true);
    state.senseQuiet = Boolean(!isDemo && quietSince != null);
    const workingBots = splitWorkingBots(isDemo ? null : senseData, !isDemo && senseFresh);
    state.commanderBots = workingBots.commander;
    state.sreBots = workingBots.sre;
    // Offline is only said when the sensor really reported the remote host; a missing reading is "unknown"
    state.remoteOnline = null;
    if (!isDemo && senseFresh) {
      if (senseData.mac_mini_online === true) state.remoteOnline = true;
      else if (senseData.mac_mini_online === false && senseData.mac_mini_reported === true) state.remoteOnline = false;
    }

    // Real dispatch handoff courier: seed seen IDs on first snapshot with dispatcher_status (never replay history),
    // and spawn a real courier from Chief Dispatcher -> target project pod (or Commander) when a NEW dispatch arrives!
    // Every listed dispatch is marked seen the moment it is first read, whether or not a courier can run for it
    // (stale sensor, a layout without a Command Room): one that is skipped now is never replayed later.
    if (!isDemo && senseData && senseData.dispatcher_status && typeof senseData.dispatcher_status === 'object') {
      const recentList = Array.isArray(senseData.dispatcher_status.recent_dispatches)
        ? senseData.dispatcher_status.recent_dispatches
        : [];
      const eventKeyOf = (ev) => {
        if (!ev || typeof ev !== 'object') return '';
        const rawId = String(ev.id || '').trim();
        if (rawId) return rawId;
        const composite = [ev.from_agent || '', ev.to_agent || '', ev.project || '', ev.created_at || 0].join('|').trim();
        return composite === '|||0' ? '' : composite;
      };
      if (!hasSeededDispatches) {
        for (let ri = 0; ri < recentList.length; ri += 1) {
          const k = eventKeyOf(recentList[ri]);
          if (k) seenDispatchEventIds.add(k);
        }
        hasSeededDispatches = true;
      } else {
        const canDeliver = senseData.stale_sensor !== true && Boolean(warRoom);
        const dispSeat = warRoom?.seats?.[0] || null;
        const cmdSeat = warRoom?.hasDualSeats ? (warRoom.seats?.[1] || null) : dispSeat;
        const pickupPoint = canDeliver
          ? (dispSeat?.interactPt || dispSeat?.entryPoint || makeRoomTargetPoint(fplan, warRoom))
          : null;
        for (let ri = 0; ri < recentList.length; ri += 1) {
          const ev = recentList[ri];
          const k = eventKeyOf(ev);
          if (!k || seenDispatchEventIds.has(k)) continue;
          seenDispatchEventIds.add(k);
          while (seenDispatchEventIds.size > MAX_SEEN_HANDOFFS) {
            const oldest = seenDispatchEventIds.values().next().value;
            seenDispatchEventIds.delete(oldest);
          }
          if (!canDeliver) continue;

          const proj = String(ev.project || '').trim();
          const toAgent = String(ev.to_agent || '').trim();
          const toLower = toAgent.toLowerCase();
          let targetRoom = null;
          let deliverPoint = null;
          if (proj) {
            targetRoom = fplan.rooms.find(
              (r) => r.kind === 'project' && String(r.projectId || '').toLowerCase() === proj.toLowerCase(),
            ) || null;
          }
          if (!targetRoom && toLower) {
            targetRoom = fplan.rooms.find(
              (r) => r.kind === 'project' && toLower.includes(String(r.projectId || '').toLowerCase()),
            ) || null;
          }
          if (!targetRoom) {
            targetRoom = warRoom;
            deliverPoint = cmdSeat?.interactPt || cmdSeat?.entryPoint || warRoom.trayTile || null;
          }
          // The mail signal names its task only when the sensor supplies one; with it, the same hand-over
          // reported by the task feed is recognised as one event.
          const mailTaskId = String(ev.task_id || '').trim();
          enqueueCourierJob({
            channel: 'sense',
            arrivalTaskId: mailTaskId || null,
            eventAtSec: Number(ev.created_at) || 0,
            freshSec: SENSE_DISPATCH_FRESH_SEC,
            direction: 'dispatch',
            sourceRoomId: warRoom.id,
            targetRoomId: targetRoom.id,
            targetStage: targetRoom === warRoom
              ? (bpInfo.specStage?.key || 'spec')
              : (bpInfo.perProjectStage?.key || 'dev'),
            pickupPoint,
            deliverPoint,
            taskId: mailTaskId || String(ev.id || k),
            project: proj || (targetRoom.kind === 'project' ? targetRoom.projectId : ''),
            taskTitle: toAgent ? tr('office.sim.disp_route_to', { to: toAgent }) : tr('office.room.dispatch'),
            docColor: '#f59e0b',
            urgent: false,
            rework: false,
          });
        }
      }
    }

    // 6. Reconcile Agents with real room workingTasks (authentic status + instant wakeup on real task start).
    for (const agent of state.agents) {
      const meta = agentMeta.get(agent.id);
      const room = fplan.roomsById[agent.homeRoomId];
      const metrics = state.roomMetrics[agent.homeRoomId];
      if (!meta || !room || !metrics) continue;

      if (meta.terminalOnDuty) {
        reconcileTerminalOnDutyAgent(agent, meta, room, metrics);
        continue;
      }

      if (meta.dispatcherOnDuty) {
        const seat = room.seats[agent.seatIndex] || room.seats[0];
        agent.label = currentDispatcherLabel;
        agent.mode = 'work';
        agent.facing = seat?.facing || 'down';
        const dTask = metrics.dispatchLiveTasks?.[0] || null;
        const isWorkingNow = Boolean(state.dispatcherActive);
        if (isWorkingNow) {
          metrics.isLit = true;
          meta.idleTicks = 0;
          agent.pose = seat?.pose === 'idle' ? 'idle' : 'sit_type';
          agent.activity = 'working';
          if (dTask) {
            const status = buildAuthenticTaskStatus(dTask);
            agent.taskId = dTask.id || null;
            agent.taskTitle = String(dTask.title || '');
            agent.activityLabel = status.activityLabel && status.activityLabel !== tr('office.sim.standby')
              ? status.activityLabel
              : tr('office.sim.disp_working');
            if ((meta.replyBubbleTimer || 0) <= 0) {
              agent.speechBubble = status.speechBubble || tr('office.sim.disp_bub');
            }
          } else {
            agent.taskId = null;
            agent.taskTitle = '';
            agent.activityLabel = tr('office.sim.disp_live_act');
            if ((meta.replyBubbleTimer || 0) <= 0) {
              agent.speechBubble = tr('office.sim.disp_live_bub');
            }
          }
        } else {
          agent.taskId = null;
          agent.taskTitle = '';
          agent.pose = 'idle';
          agent.activity = 'idle';
          const parkedDispatch = countParkedForAgent(agent, room, metrics);
          agent.activityLabel = state.dispatcherStale
            ? tr('office.sim.disp_stale')
            : parkedDispatch > 0
              ? tr('office.sim.disp_parked', { count: parkedDispatch })
              : (metrics.dispatchQueuedTasks?.length > 0 ? tr('office.sim.disp_queued') : tr('office.sim.disp_idle'));
          if ((meta.replyBubbleTimer || 0) <= 0) {
            agent.speechBubble = null;
          }
        }
        continue;
      }

      const work = resolveSeatWork(agent, room, metrics);
      if (work) {
        const seat = room.seats[agent.seatIndex] || room.seats[0];
        const { task: assignedTask, status } = work;
        agent.taskId = assignedTask?.id || null;
        agent.taskTitle = String(assignedTask?.title || '');
        if (assignedTask) {
          agent.docColor = assignedTask.project ? projectAccentColor(assignedTask.project) : roomAccentColor(room);
        }
        meta.idleTicks = 0;

        if (agent.mode === 'lounge' || agent.mode === 'to_lounge') {
          // Real work just started at their seat -> immediately abort leisure & wakeup pickup loop!
          triggerAgentWakeup(agent, {
            docColor: agent.docColor,
            taskId: agent.taskId,
            taskTitle: agent.taskTitle,
            workGraceTicks: WORK_GRACE_TICKS,
          });
        } else if (agent.mode === 'work') {
          if (seat && (!agent.path || agent.path.length === 0) && !meta.interact) {
            agent.x = seat.wx;
            agent.y = seat.wy;
            agent.facing = seat.facing || agent.facing;
            agent.interactPhase = 'PERFORMING';
            agent.interactStationId = seat.id;
          }
          agent.pose = seat?.pose === 'idle' ? 'idle' : 'sit_type';
          agent.activity = 'work';
          agent.activityLabel = status.activityLabel;
          meta.deskWork = true;
          if ((meta.replyBubbleTimer || 0) <= 0) {
            agent.speechBubble = status.speechBubble;
          }
        }
      } else if (meta.workGraceTicks > 0) {
        // Recently delivered folder by courier -> keep room lit while working off grace window
        metrics.isLit = true;
      } else if (agent.mode === 'work' || agent.mode === 'lounge' || agent.mode === 'to_lounge') {
        // Nothing real at this seat: the old task, bubble and delivery memory go, at the desk or away from it
        releaseAgentWork(agent, meta, room, metrics);
      }
    }
    updateSeatEmotionsAndOccupancy();
  }

  // ---------------- Demo Choreography Engine

  function buildDemoStepPayload(stepIdx) {
    const step = ((Math.floor(stepIdx) % DEMO_STEP_COUNT) + DEMO_STEP_COUNT) % DEMO_STEP_COUNT;
    const tasks = [];

    // Alpha: dev (0..2) -> test (3) -> review (4) -> dev rework (5) -> closed/shipped (6..7)
    if (step <= 2) {
      tasks.push({
        id: 'demo-alpha-1',
        project: 'alpha',
        title: '核心即時同步模組實作',
        state: 'running',
        stage: 'dev',
        priority: 1,
        next_action: '實作核心狀態機與重試機制',
      });
    } else if (step === 3) {
      tasks.push({
        id: 'demo-alpha-1',
        project: 'alpha',
        title: '核心即時同步模組實作',
        state: 'running',
        stage: 'test',
        priority: 1,
        next_action: '執行整合回歸測試與邊界驗證',
      });
    } else if (step === 4) {
      tasks.push({
        id: 'demo-alpha-1',
        project: 'alpha',
        title: '核心即時同步模組實作',
        state: 'review',
        stage: 'review',
        priority: 1,
        next_action: '終審核心模組與錯誤邊界',
      });
    } else if (step === 5) {
      tasks.push({
        id: 'demo-alpha-1',
        project: 'alpha',
        title: '核心即時同步模組實作',
        state: 'running',
        stage: 'dev',
        priority: 0,
        next_action: '依架構師退件意見修正並重測',
      });
    } else {
      tasks.push({
        id: 'demo-alpha-1',
        project: 'alpha',
        title: '核心即時同步模組實作',
        state: 'closed',
        stage: 'done',
        priority: 0,
      });
    }

    // Delta: active coding in steps 0..6, finishes on step 7 so engineer walks back to Lounge!
    if (step < 7) {
      tasks.push({
        id: 'demo-delta-1',
        project: 'delta',
        title: '排程視窗與背景佇列優化',
        state: 'running',
        stage: 'dev',
        priority: 2,
        next_action: '優化背景任務排程效能',
      });
    } else {
      tasks.push({
        id: 'demo-delta-1',
        project: 'delta',
        title: '排程視窗與背景佇列優化',
        state: 'closed',
        stage: 'done',
        priority: 2,
      });
    }

    // Delta also carries 1 queued + 1 blocked task in steps 0..6 so dual document stacks are visible!
    if (step < 7) {
      tasks.push(
        {
          id: 'demo-delta-q',
          project: 'delta',
          title: '補齊排程壓力測試腳本',
          state: 'ready',
          stage: 'dev',
          priority: 2,
        },
        {
          id: 'demo-delta-b',
          project: 'delta',
          title: '待核心同步合入後啟動整合',
          state: 'waiting',
          stage: 'dev',
          unmet_deps: ['demo-alpha-1'],
          priority: 2,
        },
      );
    }

    // Commander spec task active in step 1 (after boss dispatch) and step 2 (splitting)
    if (step === 1) {
      tasks.push({
        id: 'demo-spec-1',
        project: 'beta',
        title: '拆解 Beta 與 Gamma 雙線規格',
        state: 'ready',
        stage: 'spec',
        priority: 1,
        next_action: '切分多專案並行子任務',
      });
    } else if (step === 2) {
      tasks.push(
        {
          id: 'demo-beta-1',
          project: 'beta',
          title: '實作即時看板互動面板',
          state: 'ready',
          stage: 'dev',
          priority: 1,
          next_action: '建立看板元件與鍵盤控制',
        },
        {
          id: 'demo-gamma-1',
          project: 'gamma',
          title: '建置資料聚合快取層',
          state: 'ready',
          stage: 'dev',
          priority: 1,
          next_action: '實作增量快取與查詢索引',
        },
      );
    } else if (step >= 3 && step <= 6) {
      tasks.push(
        {
          id: 'demo-beta-1',
          project: 'beta',
          title: '實作即時看板互動面板',
          state: 'running',
          stage: 'dev',
          priority: 1,
          next_action: '建立看板元件與鍵盤控制',
        },
        {
          id: 'demo-gamma-1',
          project: 'gamma',
          title: '建置資料聚合快取層',
          state: 'running',
          stage: 'dev',
          priority: 1,
          next_action: '實作增量快取與查詢索引',
        },
      );
    }

    // Epsilon + Review active so Demo Mode immediately showcases all 5 live skeletal emotions (rush/think/frustrated/happy/rock)
    // while keeping 4 idle colleagues (beta/gamma/spec/test) relaxing in all 4 Atrium Lounge spots!
    tasks.push(
      {
        id: 'demo-epsilon-1',
        project: 'epsilon',
        title: '骨骼動畫引擎微調',
        state: 'running',
        stage: 'dev',
        priority: 1,
        next_action: '微調 60fps 骨骼情緒表現',
      },
      {
        id: 'demo-review-live',
        project: 'epsilon',
        title: '引擎骨架程式碼審查',
        state: 'review',
        stage: 'review',
        priority: 2,
        next_action: '審查骨架分層與碰撞邊界',
      },
    );

    return {
      blueprint: DEFAULT_OFFICE_BLUEPRINT,
      projects: DEMO_PROJECTS.map((p) => ({ ...p })),
      tasks,
      senseData: null,
      activeProjectsOnly: false,
    };
  }

  function seatIdleAgentsDirectlyInLounge() {
    // Ensure ALL 4 core Atrium interactions (coffee, tv, nap, smoke) + extra coffee stay actively occupied!
    const preferredOrder = ['coffee', 'tv', 'nap', 'smoke', 'coffee'];
    const fplan = state.floorplan;
    const spots = Array.isArray(fplan.loungeSpots) ? fplan.loungeSpots : [];

    let actIdx = 0;
    for (const agent of state.agents) {
      const meta = agentMeta.get(agent.id);
      const metrics = state.roomMetrics[agent.homeRoomId];
      if (!meta || meta.terminalOnDuty || meta.dispatcherOnDuty || !metrics || metrics.activeCount > 0) continue;

      const wantActivity = preferredOrder[actIdx % preferredOrder.length];
      actIdx += 1;
      let chosen = spots.find((s) => s.activity === wantActivity && !loungeSpotOccupancy.has(s.id));
      if (!chosen) {
        chosen = spots.find((s) => !loungeSpotOccupancy.has(s.id));
      }
      if (!chosen) continue;

      releaseLoungeSpot(agent.id);
      loungeSpotOccupancy.set(chosen.id, agent.id);
      meta.loungeSpotId = chosen.id;
      meta.workGraceTicks = 0;
      meta.idleTicks = 0;
      settleAgentAtLoungeSpot(agent, chosen);
      // Keep Demo showcase lounge actors peacefully enjoying their stations for ~12s before rotating
      meta.loungeSwitchTimer = 640 + Math.floor(rng() * 220);
    }
  }

  function applyDemoStep(stepIdx) {
    const step = ((Math.floor(stepIdx) % DEMO_STEP_COUNT) + DEMO_STEP_COUNT) % DEMO_STEP_COUNT;
    state.demoStep = step;
    state.demoCaption = getDemoCaption(step);
    demoStepElapsedMs = 0;

    const payload = buildDemoStepPayload(step);
    applyWorldData(payload, { isDemo: true, detectFallbackDiff: false });

    const seq = `${demoCycleCount}:${step}`;
    if (step === 0) {
      // Clear stale couriers at cycle start and showcase full bustling Atrium Lounge!
      courierQueue.length = 0;
      initCouriers(state.floorplan, false);
      seatIdleAgentsDirectlyInLounge();
      pushLog(tr('office.sim.demo_log_start'), 'info', 'lounge');
    } else if (step === 1) {
      ingestHandoffsInternal([
        {
          id: `demo:${seq}:boss-spec`,
          task_id: 'demo-spec-1',
          project: 'beta',
          title: '拆解 Beta 與 Gamma 雙線規格',
          priority: 1,
          from_stage: 'boss',
          to_stage: 'spec',
          direction: 'dispatch',
        },
      ], true);
    } else if (step === 2) {
      ingestHandoffsInternal([
        {
          id: `demo:${seq}:split-beta`,
          task_id: 'demo-beta-1',
          project: 'beta',
          title: '實作即時看板互動面板',
          priority: 1,
          from_stage: 'spec',
          to_stage: 'dev',
          direction: 'split',
        },
        {
          id: `demo:${seq}:split-gamma`,
          task_id: 'demo-gamma-1',
          project: 'gamma',
          title: '建置資料聚合快取層',
          priority: 1,
          from_stage: 'spec',
          to_stage: 'dev',
          direction: 'split',
        },
      ], true);
    } else if (step === 3) {
      ingestHandoffsInternal([
        {
          id: `demo:${seq}:alpha-test`,
          task_id: 'demo-alpha-1',
          project: 'alpha',
          title: '核心即時同步模組實作',
          priority: 1,
          from_stage: 'dev',
          to_stage: 'test',
          direction: 'advance',
        },
      ], true);
    } else if (step === 4) {
      ingestHandoffsInternal([
        {
          id: `demo:${seq}:beta-review`,
          task_id: 'demo-beta-1',
          project: 'beta',
          title: '即時看板互動面板審查',
          priority: 1,
          from_stage: 'dev',
          to_stage: 'review',
          direction: 'advance',
        },
      ], true);
    } else if (step === 5) {
      ingestHandoffsInternal([
        {
          id: `demo:${seq}:alpha-rework`,
          task_id: 'demo-alpha-1',
          project: 'alpha',
          title: '依架構師退件意見修正',
          priority: 0,
          from_stage: 'review',
          to_stage: 'dev',
          direction: 'rework',
        },
      ], true);
    } else if (step === 6) {
      ingestHandoffsInternal([
        {
          id: `demo:${seq}:alpha-ship`,
          task_id: 'demo-alpha-1',
          project: 'alpha',
          title: '核心即時同步模組正式上線',
          priority: 0,
          from_stage: 'review',
          to_stage: 'done',
          direction: 'ship',
        },
      ], true);
    } else if (step === 7) {
      // Delta engineer finishes task & immediately strolls down the ring corridor to the Lounge!
      const deltaRoom = getRoomForTask(state.floorplan, 'dev', 'delta');
      if (deltaRoom) {
        const deltaAgent = state.agents.find((a) => a.homeRoomId === deltaRoom.id);
        if (deltaAgent) {
          const meta = agentMeta.get(deltaAgent.id);
          if (meta) {
            meta.workGraceTicks = 0;
            meta.idleTicks = meta.idleThreshold;
          }
          sendAgentToLounge(deltaAgent);
        }
      }
      pushLog(tr('office.sim.demo_log_end'), 'info', 'lounge');
    }
    updateSeatEmotionsAndOccupancy();
  }

  // `channel` names where the rows come from: 'feed' for the server's event feed, 'local' for the echo of a
  // dispatch this page just sent (its feed row follows a moment later and is the same event).
  function ingestHandoffsInternal(input, isDemo = false, channel = 'feed') {
    const list = Array.isArray(input)
      ? input
      : (input && Array.isArray(input.handoffs) ? input.handoffs : []);
    let accepted = 0;

    for (const h of list) {
      if (!h || typeof h !== 'object') continue;
      const rawId = h.id !== undefined && h.id !== null ? String(h.id) : '';
      if (rawId && !recordSeenHandoff(rawId, isDemo)) {
        continue;
      }

      const resolved = resolveHandoffRooms(h);
      if (!resolved) continue;

      const { sourceRoom, targetRoom, direction, targetStage } = resolved;
      const taskId = h.task_id ? String(h.task_id).trim() : null;
      const project = h.project ? String(h.project).trim() : '';
      const priority = parsePriority(h.priority, 2);
      const rework = direction === 'rework';
      const urgent = priority <= 1;

      const ok = enqueueCourierJob({
        channel: isDemo ? null : channel,
        arrivalTaskId: taskId,
        eventAtSec: Number(h.happened_at) || 0,
        id: rawId || `job:${state.tick}:${accepted}`,
        direction,
        sourceRoomId: sourceRoom.id,
        targetRoomId: targetRoom.id,
        targetStage: targetStage || '',
        targetAgentId: h.target_agent_id ? String(h.target_agent_id) : null,
        taskId,
        project,
        taskTitle: String(h.title || h.summary || ''),
        docColor: project ? projectAccentColor(project) : roomAccentColor(targetRoom),
        urgent,
        rework,
      });
      if (ok) {
        accepted += 1;
        if (direction === 'dispatch' || direction === 'ship') {
          bossCelebrateUntil = state.nowMs + BOSS_SEAT_SUCCESS_MS;
        }
        if (direction === 'ship') {
          for (const ag of state.agents) {
            if (ag.homeRoomId === sourceRoom.id || ag.homeRoomId === targetRoom.id) {
              const am = agentMeta.get(ag.id);
              if (am) am.celebrateUntil = Math.max(am.celebrateUntil || 0, state.nowMs + 6000);
            }
          }
        }
      }
    }

    return accepted;
  }

  // ---------------- Step Subsystems

  function isBossAtExecutiveSeat() {
    const seat = state.floorplan.bossSpawnTile || state.floorplan.roomsById?.boss?.seats?.[0];
    if (!seat) return false;
    return Math.hypot(state.boss.x - seat.wx, state.boss.y - seat.wy) <= 14;
  }

  function settleBossAtStation(station) {
    if (!station) return;
    const seat = getStationSeat(station);
    state.boss.x = seat.wx;
    state.boss.y = seat.wy;
    state.boss.facing = station.facing || 'down';
    state.boss.interactPhase = 'PERFORMING';
    state.boss.interactStationId = station.id;
    state.boss.activity = station.interactType || station.activity || 'boss_desk';
    state.boss.pose = station.id === 'boss_desk' ? 'sit_type' : (station.pose || 'idle');
    state.boss.path = [];
    bossInteract.station = station;
    bossInteract.pendingAction = null;
  }

  function startBossEnterStation(station) {
    if (!station) return;
    const seat = getStationSeat(station);
    state.boss.interactPhase = 'ENTERING';
    state.boss.interactStationId = station.id;
    state.boss.activity = station.interactType || station.activity || 'boss_desk';
    state.boss.path = [];
    bossInteract.station = station;
    bossInteract.startX = state.boss.x;
    bossInteract.startY = state.boss.y;
    bossInteract.endX = seat.wx;
    bossInteract.endY = seat.wy;
    bossInteract.elapsed = 0;
    bossInteract.duration = INTERACT_ENTER_SEC;
    bossInteract.pendingAction = null;
    updateFacingFromDelta(state.boss, seat.wx - state.boss.x, seat.wy - state.boss.y);
  }

  function startBossExitStation(pendingAction = null) {
    const station = bossInteract.station || getStationById(state.floorplan, state.boss.interactStationId);
    if (!station) {
      state.boss.interactPhase = 'NONE';
      state.boss.interactStationId = null;
      state.boss.activity = 'walk';
      bossInteract.station = null;
      bossInteract.pendingAction = null;
      return false;
    }
    const isKeyboardExit = pendingAction && pendingAction.type === 'keys';
    let ex = getStationExit(station);
    // Smart Boss Desk Exit: glide cleanly to nearest open floor side inside Boss Executive Suite!
    if (isKeyboardExit && station.id === 'boss_desk') {
      const rightEx = { wx: 1038, wy: 450 };
      const leftEx = { wx: 766, wy: 512 };
      const northEx = { wx: 902, wy: 352 };
      if (bossKeys.right && !bossKeys.left && canStandAtWorldPos(state.floorplan, rightEx.wx, rightEx.wy, BOSS_RADIUS)) {
        ex = rightEx;
      } else if ((bossKeys.left || bossKeys.down) && !bossKeys.right && canStandAtWorldPos(state.floorplan, leftEx.wx, leftEx.wy, BOSS_RADIUS)) {
        ex = leftEx;
      } else if (canStandAtWorldPos(state.floorplan, northEx.wx, northEx.wy, BOSS_RADIUS)) {
        ex = northEx;
      }
    }
    bossInteract.station = station;
    bossInteract.startX = state.boss.x;
    bossInteract.startY = state.boss.y;
    bossInteract.endX = ex.wx;
    bossInteract.endY = ex.wy;
    bossInteract.elapsed = 0;
    // Standing up from the Boss chair always takes the full stand-up time; other stations keep the snappy keyboard exit
    bossInteract.duration = isKeyboardExit && station.id !== 'boss_desk' ? INTERACT_EXIT_KEYS_SEC : INTERACT_EXIT_SEC;
    bossInteract.pendingAction = pendingAction;
    state.boss.interactPhase = 'EXITING';
    updateFacingFromDelta(state.boss, ex.wx - state.boss.x, ex.wy - state.boss.y);
    return true;
  }

  function stepBoss(dtSec) {
    const dirX = (bossKeys.right ? 1 : 0) - (bossKeys.left ? 1 : 0);
    const dirY = (bossKeys.down ? 1 : 0) - (bossKeys.up ? 1 : 0);
    const hasKeys = dirX !== 0 || dirY !== 0;
    if (state.boss.interactPhase !== 'NONE' || state.boss.path.length > 0) {
      bossVel.x = 0;
      bossVel.y = 0;
    }

    // 1. Handle scripted 0.25s EXITING transition cleanly back to station.exitPoint
    if (state.boss.interactPhase === 'EXITING') {
      if (hasKeys) {
        state.boss.path = [];
        bossInteract.pendingAction = { type: 'keys' };
      }
      bossInteract.elapsed += dtSec;
      const t = easeInOutQuad(bossInteract.elapsed / Math.max(0.05, bossInteract.duration));
      state.boss.x = bossInteract.startX + (bossInteract.endX - bossInteract.startX) * t;
      state.boss.y = bossInteract.startY + (bossInteract.endY - bossInteract.startY) * t;
      state.boss.pose = 'walk';

      if (bossInteract.elapsed >= bossInteract.duration) {
        state.boss.x = bossInteract.endX;
        state.boss.y = bossInteract.endY;
        const nextAct = bossInteract.pendingAction;
        bossInteract.station = null;
        bossInteract.pendingAction = null;
        state.boss.interactPhase = 'NONE';
        state.boss.interactStationId = null;
        state.boss.activity = 'idle';

        if (nextAct && nextAct.type === 'station' && nextAct.station) {
          const entry = getStationEntry(nextAct.station);
          const p = buildBossWorldPath(state.floorplan, state.boss.x, state.boss.y, entry.wx, entry.wy);
          bossInteract.station = nextAct.station;
          state.boss.interactStationId = nextAct.station.id;
          state.boss.path = p;
          if (p.length === 0) {
            startBossEnterStation(nextAct.station);
          } else {
            state.boss.interactPhase = 'APPROACHING';
          }
        } else if (nextAct && nextAct.type === 'walk') {
          if (!state.boss.path || state.boss.path.length === 0) {
            state.boss.path = buildBossWorldPath(state.floorplan, state.boss.x, state.boss.y, nextAct.wx, nextAct.wy);
          }
        }
      }
      updateBossLocation();
      return;
    }

    // 2. Handle scripted 0.32s ENTERING transition cleanly into station.seatPoint
    if (state.boss.interactPhase === 'ENTERING') {
      if (hasKeys) {
        state.boss.path = [];
        startBossExitStation({ type: 'keys' });
        updateBossLocation();
        return;
      }
      bossInteract.elapsed += dtSec;
      const t = easeInOutQuad(bossInteract.elapsed / Math.max(0.05, bossInteract.duration));
      state.boss.x = bossInteract.startX + (bossInteract.endX - bossInteract.startX) * t;
      state.boss.y = bossInteract.startY + (bossInteract.endY - bossInteract.startY) * t;
      state.boss.pose = 'walk';

      if (bossInteract.elapsed >= bossInteract.duration) {
        settleBossAtStation(bossInteract.station);
      }
      updateBossLocation();
      return;
    }

    // 3. Boss currently PERFORMING at a station -> pressing WASD smoothly triggers EXITING first!
    if (state.boss.interactPhase === 'PERFORMING') {
      if (hasKeys) {
        state.boss.path = [];
        startBossExitStation({ type: 'keys' });
        updateBossLocation();
        return;
      }
      const st = bossInteract.station || getStationById(state.floorplan, state.boss.interactStationId);
      if (st) {
        state.boss.facing = st.facing || 'down';
        state.boss.pose = st.id === 'boss_desk' ? 'sit_type' : (st.pose || 'idle');
      }
      updateBossLocation();
      return;
    }

    // 4. Free WASD movement (eased in while held, coasting to a stop after release) or APPROACHING / click-to-walk path
    if (hasKeys || bossVel.x !== 0 || bossVel.y !== 0) {
      let targetVx = 0;
      let targetVy = 0;
      if (hasKeys) {
        state.boss.path = [];
        state.boss.interactPhase = 'NONE';
        state.boss.interactStationId = null;
        state.boss.activity = 'walk';
        bossInteract.station = null;

        const len = Math.hypot(dirX, dirY); // diagonal input stays normalized to BOSS_SPEED_PX_S
        targetVx = (dirX / len) * BOSS_SPEED_PX_S;
        targetVy = (dirY / len) * BOSS_SPEED_PX_S;
        updateFacingFromDelta(state.boss, dirX, dirY);
      }

      const gapX = targetVx - bossVel.x;
      const gapY = targetVy - bossVel.y;
      const gap = Math.hypot(gapX, gapY);
      const maxDv = BOSS_ACCEL_PX_S2 * dtSec;
      const k = gap <= maxDv ? 1 : maxDv / gap;
      bossVel.x += gapX * k;
      bossVel.y += gapY * k;

      const fromX = state.boss.x;
      const fromY = state.boss.y;
      const res = moveWithWallSlide(state.floorplan, fromX, fromY, bossVel.x * dtSec, bossVel.y * dtSec, BOSS_RADIUS);
      state.boss.x = res.x;
      state.boss.y = res.y;
      // Carry only the velocity that really happened: a wall kills the blocked component (clean slide / dead stop)
      // and an unstuck glide never turns into momentum.
      if (res.moved && !res.unstuck && dtSec > 0) {
        bossVel.x = (res.x - fromX) / dtSec;
        bossVel.y = (res.y - fromY) / dtSec;
      } else {
        bossVel.x = 0;
        bossVel.y = 0;
      }
      state.boss.pose = res.moved ? 'walk' : 'idle';
    } else if (state.boss.path.length > 0) {
      const { moved, arrived } = advanceAlongPath(state.boss, BOSS_SPEED_PX_S * dtSec);
      if (moved && !arrived) {
        state.boss.pose = 'walk';
      } else if (state.boss.interactPhase === 'APPROACHING' && bossInteract.station) {
        startBossEnterStation(bossInteract.station);
      } else {
        state.boss.interactPhase = 'NONE';
        state.boss.interactStationId = null;
        state.boss.pose = 'idle';
      }
    } else if (state.boss.interactPhase === 'APPROACHING' && bossInteract.station) {
      startBossEnterStation(bossInteract.station);
    } else {
      state.boss.pose = 'idle';
    }

    updateBossLocation();
  }

  function pointToDoorDistance(ent, door) {
    if (!ent || !Number.isFinite(ent.x) || !Number.isFinite(ent.y)) return Infinity;
    if (door.orientation === 'vertical') {
      const clampedY = Math.max(door.yMin, Math.min(door.yMax, ent.y));
      return Math.hypot(ent.x - door.x, ent.y - clampedY);
    }
    const clampedX = Math.max(door.xMin, Math.min(door.xMax, ent.x));
    return Math.hypot(ent.x - clampedX, ent.y - door.y);
  }

  function stepBoothDoor(dtSec) {
    if (!state.doorOpen || typeof state.doorOpen !== 'object') {
      state.doorOpen = { war: 0, boss: 0, review: 0, balcony: 0, sre: 0 };
    }
    const isSmokeStationId = (id) => typeof id === 'string' && id.includes('smoke');
    const stepDelta = Math.max(0.02, Math.min(0.45, (Number(dtSec) || 0.016) / DOOR_GLIDE_DURATION_SEC));

    const actors = [state.boss, ...state.agents, ...state.couriers];
    for (let di = 0; di < GLASS_DOORWAYS.length; di += 1) {
      const door = GLASS_DOORWAYS[di];
      let wantOpen = false;
      for (let ai = 0; ai < actors.length; ai += 1) {
        const ent = actors[ai];
        if (!ent) continue;
        if (door.id === 'balcony') {
          if ((ent.interactPhase === 'ENTERING' || ent.interactPhase === 'EXITING') && isSmokeStationId(ent.interactStationId)) {
            wantOpen = true;
            break;
          }
          if (ent.interactPhase === 'PERFORMING' && isSmokeStationId(ent.interactStationId)) {
            continue;
          }
        }
        if (pointToDoorDistance(ent, door) <= DOOR_TRIGGER_RADIUS_PX) {
          wantOpen = true;
          break;
        }
      }
      const cur = Number.isFinite(state.doorOpen[door.id]) ? state.doorOpen[door.id] : 0;
      const target = wantOpen ? 1 : 0;
      const next = cur < target
        ? Math.min(1, cur + stepDelta)
        : cur > target
          ? Math.max(0, cur - stepDelta)
          : cur;
      state.doorOpen[door.id] = Number(next.toFixed(4));
    }

    state.boothDoorOpen = state.doorOpen.balcony;
    state.smokingDoorOpen = state.doorOpen.balcony;
  }

  function stepCouriers(dtSec) {
    dispatchQueuedCouriers();
    const fplan = state.floorplan;

    for (const c of state.couriers) {
      const meta = courierMeta.get(c.id);
      if (meta && meta.bubbleTimer > 0) {
        meta.bubbleTimer -= 1;
        if (meta.bubbleTimer === 0) {
          c.speechBubble = null;
        }
      }

      // Autonomous Roaming Idle Courier FSM (empty-handed stroll between pleasant waypoints!)
      if (c.phase === 'idle') {
        c.carrying = false;
        if (Array.isArray(c.path) && c.path.length > 0) {
          const { arrived } = advanceAlongPath(c, COURIER_ROAM_SPEED_PX_S * dtSec);
          c.pose = arrived ? 'idle' : 'walk';
          if (arrived && meta) {
            meta.roamPauseSec = 3.0 + rng() * 3.0;
            if (rng() < 0.55) {
              const idleBubs = getCourierIdleBubbles();
              c.speechBubble = idleBubs[Math.floor(rng() * idleBubs.length) % idleBubs.length];
              meta.bubbleTimer = 150;
            }
          }
        } else {
          c.pose = 'idle';
          if (meta) {
            meta.roamPauseSec = (Number.isFinite(meta.roamPauseSec) ? meta.roamPauseSec : 3.0) - dtSec;
            if (meta.roamPauseSec <= 0) {
              const nextIdx = pickNextCourierRoamIdx(c.id, meta.roamTargetIdx ?? -1);
              const wp = COURIER_ROAM_WAYPOINTS[nextIdx];
              meta.roamTargetIdx = nextIdx;
              const roamPath = wp ? buildStrictWorldPath(fplan, c.x, c.y, wp.wx, wp.wy) : [];
              if (roamPath.length > 0) {
                c.path = roamPath;
                c.pose = 'walk';
              } else {
                meta.roamPauseSec = 3.5;
              }
            }
          }
        }
        continue;
      }

      // Brief 0.45s doorway drop-off pause using dedicated lean-forward dropoff pose!
      if (c.phase === 'deliver' && c.dropoffTimer > 0) {
        c.dropoffTimer = Math.max(0, c.dropoffTimer - dtSec);
        c.carrying = false;
        c.pose = c.dropoffTimer > COURIER_DROPOFF_SEC * 0.25 ? 'dropoff' : 'idle';
        if (c.dropoffTimer <= 0) {
          startCourierReturnLeg(c);
        }
        continue;
      }

      const stepSpeed = c.phase === 'return' ? COURIER_ROAM_SPEED_PX_S * 1.45 : COURIER_SPEED_PX_S;
      const { arrived } = advanceAlongPath(c, stepSpeed * dtSec);
      if (c.phase === 'deliver') {
        c.carrying = true;
        c.pose = 'carry_doc';
        if ((c.rework || c.urgent) && state.tick % 14 === 0) {
          spawnParticle({
            kind: c.rework ? 'alert' : 'spark',
            x: c.x,
            y: c.y - 52,
            vx: (rng() - 0.5) * 0.3,
            vy: -0.35,
            life: 16,
            maxLife: 16,
            color: c.rework ? '#e0463c' : '#f2c45a',
            size: 2,
          });
        }
      } else {
        c.carrying = false;
        c.pose = 'walk';
      }

      if (!arrived) continue;

      if (c.phase === 'pickup') {
        const dstRoom = fplan.roomsById[c.targetRoomId];
        const dstPt = meta?.deliverPoint && Number.isFinite(meta.deliverPoint.wx) && Number.isFinite(meta.deliverPoint.wy)
          ? meta.deliverPoint
          : makeRoomTargetPoint(fplan, dstRoom);
        if (dstPt) {
          c.phase = 'deliver';
          c.carrying = true;
          c.pose = 'carry_doc';
          c.speechBubble = tr('office.sim.courier_depart');
          if (meta) meta.bubbleTimer = 90;
          c.path = buildStrictWorldPath(fplan, c.x, c.y, dstPt.wx, dstPt.wy);
          if (c.path.length === 0) {
            handleCourierDeliveryArrival(c);
          }
        } else {
          startCourierReturnLeg(c);
        }
      } else if (c.phase === 'deliver') {
        handleCourierDeliveryArrival(c);
      } else if (c.phase === 'return') {
        c.phase = 'idle';
        c.carrying = false;
        c.pose = 'idle';
        c.direction = null;
        c.sourceRoomId = null;
        c.targetRoomId = null;
        c.taskId = null;
        c.project = '';
        c.urgent = false;
        c.rework = false;
        c.dropoffTimer = 0;
        c.path = [];
        if (meta) {
          meta.droppedOff = false;
          meta.deliverPoint = null;
          meta.roamPauseSec = 3.0 + rng() * 3.0;
        }
      }
    }

    dispatchQueuedCouriers();
  }

  function stepAgents(dtSec) {
    const fplan = state.floorplan;

    for (const agent of state.agents) {
      const meta = agentMeta.get(agent.id);
      const room = fplan.roomsById[agent.homeRoomId];
      const metrics = state.roomMetrics[agent.homeRoomId];
      if (!meta || !room || !metrics) continue;

      // Terminal SRE / Shipper operator live status & celebration countdown
      if (meta.terminalOnDuty) {
        if (meta.replyBubbleTimer > 0) {
          meta.replyBubbleTimer -= 1;
          if (meta.replyBubbleTimer === 0 && meta.celebrateTimer <= 0) {
            reconcileTerminalOnDutyAgent(agent, meta, room, metrics);
          }
        } else if (meta.bubbleTimer > 0 && meta.celebrateTimer <= 0) {
          meta.bubbleTimer -= 1;
          if (meta.bubbleTimer === 0) {
            reconcileTerminalOnDutyAgent(agent, meta, room, metrics);
          }
        }
        if (meta.celebrateTimer > 0) {
          meta.celebrateTimer -= 1;
          agent.pose = 'celebrate';
          if (meta.celebrateTimer === 0) {
            reconcileTerminalOnDutyAgent(agent, meta, room, metrics);
          }
        }
        continue;
      }

      if (meta.workGraceTicks > 0) {
        meta.workGraceTicks -= 1;
      }

      if (meta.dispatcherOnDuty) {
        const dSeat = room.seats[agent.seatIndex] || room.seats[0];
        if (meta.replyBubbleTimer > 0) {
          meta.replyBubbleTimer -= 1;
          if (meta.replyBubbleTimer === 0) {
            const dTask = metrics.dispatchLiveTasks?.[0] || null;
            agent.speechBubble = state.dispatcherActive
              ? (dTask ? (buildAuthenticTaskStatus(dTask).speechBubble || tr('office.sim.disp_bub')) : tr('office.sim.disp_live_bub'))
              : null;
          }
        }
        if (meta.celebrateTimer > 0) {
          meta.celebrateTimer -= 1;
          agent.pose = 'celebrate';
          continue;
        }
        const isDispWorking = Boolean(state.dispatcherActive);
        agent.mode = 'work';
        agent.pose = isDispWorking ? (dSeat?.pose === 'idle' ? 'idle' : 'sit_type') : 'idle';
        agent.activity = isDispWorking ? 'working' : 'idle';
        continue;
      }

      const hasActiveWork = hasActiveWorkForAgent(agent, meta, room, metrics);
      const seat = room.seats[agent.seatIndex] || room.seats[0];

      // 4-Phase Scripted EXITING Transition (0.25s smooth step-out back to station.exitPoint!)
      if (agent.interactPhase === 'EXITING' && meta.interact) {
        if (agent.mode === 'to_tray' && meta.alertPauseTicks > 0) {
          meta.alertPauseTicks -= 1;
          agent.pose = 'alert';
          agent.speechBubble = '!';
          continue;
        }
        meta.interact.elapsed += dtSec;
        const t = easeInOutQuad(meta.interact.elapsed / Math.max(0.05, meta.interact.duration));
        agent.x = meta.interact.startX + (meta.interact.endX - meta.interact.startX) * t;
        agent.y = meta.interact.startY + (meta.interact.endY - meta.interact.startY) * t;
        agent.pose = 'walk';
        if (meta.interact.elapsed >= meta.interact.duration) {
          agent.x = meta.interact.endX;
          agent.y = meta.interact.endY;
          const cb = meta.interact.afterExit;
          meta.interact = null;
          agent.interactPhase = 'NONE';
          agent.interactStationId = null;
          if (typeof cb === 'function') cb();
        }
        continue;
      }

      // 4-Phase Scripted ENTERING Transition (0.32s smooth glide from entryPoint into seatPoint!)
      if (agent.interactPhase === 'ENTERING' && meta.interact) {
        if (agent.mode === 'to_lounge' && hasActiveWork) {
          triggerAgentWakeup(agent, {
            docColor: agent.docColor || roomAccentColor(room),
            workGraceTicks: WORK_GRACE_TICKS,
          });
          continue;
        }
        meta.interact.elapsed += dtSec;
        const t = easeInOutQuad(meta.interact.elapsed / Math.max(0.05, meta.interact.duration));
        agent.x = meta.interact.startX + (meta.interact.endX - meta.interact.startX) * t;
        agent.y = meta.interact.startY + (meta.interact.endY - meta.interact.startY) * t;
        agent.pose = agent.mode === 'to_desk' && !meta.emptyHanded ? 'carry_doc' : 'walk';
        if (meta.interact.elapsed >= meta.interact.duration) {
          const st = meta.interact.station;
          meta.interact = null;
          if (agent.mode === 'to_lounge' && st) {
            settleAgentAtLoungeSpot(agent, st);
          } else {
            seatAgentAtDesk(agent, seat || st, room, metrics);
          }
        }
        continue;
      }

      if (agent.mode === 'to_tray') {
        if (meta.alertPauseTicks > 0) {
          meta.alertPauseTicks -= 1;
          agent.pose = 'alert';
          agent.speechBubble = '!';
          continue;
        }
        agent.pose = 'walk';
        const { arrived } = advanceAlongPath(agent, AGENT_JOG_SPEED_PX_S * dtSec);
        if (arrived) {
          agent.mode = 'to_desk';
          agent.pose = 'carry_doc';
          agent.activity = 'pickup';
          agent.activityLabel = tr('office.sim.pickup_act');
          agent.speechBubble = tr('office.sim.pickup_bub');
          agent.docColor = meta.pendingDocColor || agent.docColor || roomAccentColor(room);
          if (seat) {
            const ep = getStationEntry(seat);
            agent.interactStationId = seat.id;
            agent.path = buildStrictWorldPath(fplan, agent.x, agent.y, ep.wx, ep.wy);
            if (agent.path.length === 0) {
              startAgentEnterStation(agent, seat);
            } else {
              agent.interactPhase = 'APPROACHING';
            }
          } else {
            agent.path = [];
            seatAgentAtDesk(agent, seat, room, metrics);
          }
        }
        continue;
      }

      if (agent.mode === 'to_desk') {
        agent.pose = meta.emptyHanded ? 'walk' : 'carry_doc';
        const { arrived } = advanceAlongPath(agent, AGENT_JOG_SPEED_PX_S * dtSec);
        if (arrived) {
          if (seat) {
            startAgentEnterStation(agent, seat);
          } else {
            seatAgentAtDesk(agent, seat, room, metrics);
          }
        }
        continue;
      }

      if (agent.mode === 'to_lounge') {
        if (hasActiveWork) {
          triggerAgentWakeup(agent, {
            docColor: agent.docColor || roomAccentColor(room),
            workGraceTicks: WORK_GRACE_TICKS,
          });
          continue;
        }
        agent.pose = 'walk';
        const { arrived } = advanceAlongPath(agent, AGENT_WALK_SPEED_PX_S * dtSec);
        if (arrived) {
          const spot = fplan.loungeSpots.find((s) => s.id === meta.loungeSpotId);
          if (spot) {
            startAgentEnterStation(agent, spot);
          } else {
            agent.mode = 'lounge';
            agent.pose = 'idle';
            agent.interactPhase = 'NONE';
          }
        }
        continue;
      }

      if (agent.mode === 'lounge') {
        if (hasActiveWork) {
          triggerAgentWakeup(agent, {
            docColor: agent.docColor || roomAccentColor(room),
            workGraceTicks: WORK_GRACE_TICKS,
          });
          continue;
        }

        // Emit gentle ambient lounge particles calibrated to 64px character anatomy
        meta.loungeParticleTimer -= 1;
        if (meta.loungeParticleTimer <= 0) {
          if (agent.activity === 'coffee') {
            spawnParticle({
              kind: 'steam',
              x: agent.x + (agent.facing === 'left' ? -12 : 12),
              y: agent.y - 40,
              vx: (rng() - 0.5) * 0.14,
              vy: -0.34 - rng() * 0.16,
              life: 36,
              maxLife: 36,
              color: '#f5f2eb',
              size: 2,
            });
            meta.loungeParticleTimer = 26 + Math.floor(rng() * 18);
          } else if (agent.activity === 'nap') {
            spawnParticle({
              kind: 'zzz',
              x: agent.x + 22,
              y: agent.y - 28,
              vx: 0.1,
              vy: -0.26,
              life: 44,
              maxLife: 44,
              color: '#93c5fd',
              size: 3,
            });
            meta.loungeParticleTimer = 34 + Math.floor(rng() * 20);
          } else if (agent.activity === 'smoke') {
            spawnParticle({
              kind: 'smoke',
              x: agent.x + (agent.facing === 'left' ? -12 : 12),
              y: agent.y - 46,
              vx: 0.14 + (rng() - 0.5) * 0.1,
              vy: -0.44 - rng() * 0.16,
              life: 46,
              maxLife: 46,
              color: '#cbd5e1',
              size: 3.5,
            });
            meta.loungeParticleTimer = 18 + Math.floor(rng() * 14);
          } else {
            meta.loungeParticleTimer = 40;
          }
        }

        const actInfo = getLoungeActivityMeta(agent.activity);
        if (meta.replyBubbleTimer > 0) {
          meta.replyBubbleTimer -= 1;
          if (meta.replyBubbleTimer === 0) {
            agent.speechBubble = null;
          }
        } else if (actInfo && actInfo.bubbles.length > 0) {
          meta.bubbleTimer -= 1;
          if (meta.bubbleTimer <= 0) {
            if (agent.speechBubble) {
              agent.speechBubble = null;
              meta.bubbleTimer = 60 + Math.floor(rng() * 60);
            } else {
              agent.speechBubble = actInfo.bubbles[Math.floor(rng() * actInfo.bubbles.length) % actInfo.bubbles.length];
              meta.bubbleTimer = 45;
            }
          }
        }

        meta.loungeSwitchTimer -= 1;
        if (meta.loungeSwitchTimer <= 0) {
          const switched = sendAgentToLounge(agent, agent.activity) || swapLoungeActivitiesWithPeer(agent);
          if (!switched) {
            meta.loungeSwitchTimer = nextLoungeSwitchTicks();
          }
        }
        continue;
      }

      // agent.mode === 'work'
      if (meta.replyBubbleTimer > 0) {
        meta.replyBubbleTimer -= 1;
        if (meta.replyBubbleTimer === 0) {
          const work = hasActiveWork ? resolveSeatWork(agent, room, metrics) : null;
          agent.speechBubble = work ? work.status.speechBubble : null;
        }
      }
      if (hasActiveWork) {
        meta.idleTicks = 0;
        agent.pose = seat?.pose === 'idle' ? 'idle' : 'sit_type';
        if ((meta.replyBubbleTimer || 0) <= 0 && meta.bubbleTimer > 0) {
          meta.bubbleTimer -= 1;
          if (meta.bubbleTimer === 0) {
            const work = resolveSeatWork(agent, room, metrics);
            agent.speechBubble = work ? work.status.speechBubble : null;
          }
        }
      } else {
        // The grace period after a delivery is over and nothing real is on the desk: release it now instead of
        // leaving the last task, label and bubble up until the next data refresh.
        if (meta.deskWork) {
          releaseAgentWork(agent, meta, room, metrics);
        }
        agent.pose = 'idle';
        if ((meta.replyBubbleTimer || 0) <= 0) {
          meta.idleTicks += 1;
          if (meta.idleTicks >= meta.idleThreshold) {
            meta.idleTicks = 0;
            sendAgentToLounge(agent);
          }
        }
      }
    }
  }

  function seatAgentAtDesk(agent, seat, room, metrics) {
    const meta = agentMeta.get(agent.id);
    if (seat) {
      const sp = getStationSeat(seat);
      agent.x = sp.wx;
      agent.y = sp.wy;
      agent.facing = seat.facing || 'up';
      agent.interactStationId = seat.id;
    }
    agent.mode = 'work';
    agent.pose = seat?.pose === 'idle' ? 'idle' : 'sit_type';
    agent.activity = 'work';
    agent.interactPhase = 'PERFORMING';
    agent.path = [];
    if (meta) meta.interact = null;
    // Came back with empty hands (called for bot work, see triggerAgentWakeup): no delivery stands behind this
    // seat-down, so nothing is lit or shown as "picked up" unless real work is still there
    const emptyHanded = Boolean(meta?.emptyHanded);
    if (meta) meta.emptyHanded = false;

    const work = resolveSeatWork(agent, room, metrics);
    if (metrics && (work || !emptyHanded)) {
      metrics.isLit = true;
    }
    if (meta) meta.deskWork = true;
    if (work) {
      agent.taskId = work.task?.id || null;
      agent.taskTitle = String(work.task?.title || '');
      agent.activityLabel = work.status.activityLabel;
      agent.speechBubble = work.status.speechBubble;
    } else if (meta && meta.workGraceTicks > 0 && !emptyHanded) {
      // A delivery the data has not confirmed yet: show it for the rest of the grace period. The delivery is
      // used once; the stepper releases the desk when that period ends without a real task.
      agent.taskId = meta.pendingTaskId || null;
      agent.taskTitle = meta.pendingTaskTitle || '';
      agent.activityLabel = agent.taskTitle ? tr('office.sim.started_act', { title: truncateText(agent.taskTitle, 18) }) : tr('office.sim.started_plain');
      agent.speechBubble = tr('office.sim.started_bub');
      meta.bubbleTimer = 45;
    } else {
      releaseAgentWork(agent, meta, room, metrics);
    }
    if (meta) {
      meta.pendingTaskId = null;
      meta.pendingTaskTitle = '';
    }
  }

  function stepParticlesAndFlashes(dtMs) {
    const scale = dtMs / DEFAULT_DT_MS;
    const dtSec = dtMs / 1000;
    if (state.sreDeployFlash > 0) {
      state.sreDeployFlash = Math.max(0, state.sreDeployFlash - dtSec);
    }
    for (let i = state.particles.length - 1; i >= 0; i -= 1) {
      const p = state.particles[i];
      p.x += p.vx * scale;
      p.y += p.vy * scale;
      if (p.kind === 'confetti') {
        p.vy += 0.04 * scale;
      }
      p.life -= 1;
      if (p.life <= 0) {
        state.particles.splice(i, 1);
      }
    }

    for (const room of state.floorplan.rooms) {
      const m = state.roomMetrics[room.id];
      if (!m) continue;
      if (m.stackPulse > 0) {
        m.stackPulse = Math.max(0, m.stackPulse - dtSec * 1.8);
      }
      if (m.counterPulse > 0) {
        m.counterPulse = Math.max(0, m.counterPulse - dtSec * 1.4);
      }
      if (m.deployFlash > 0) {
        m.deployFlash -= 1;
        if (m.deployFlash === 0 && room.kind !== 'boss' && room.kind !== 'lounge') {
          const hasGrace = state.agents.some(
            (a) => a.homeRoomId === room.id && (agentMeta.get(a.id)?.workGraceTicks || 0) > 0,
          );
          m.isLit = room.kind === 'project'
            ? (m.liveCount > 0 || hasGrace)
            : (m.activeCount > 0 || m.blockedCount > 0 || hasGrace);
        }
      }
    }
  }

  // ---------------- Public Controller Methods

  function syncWorldData(payload = {}) {
    const cleanSnapshot = {
      tasks: Array.isArray(payload?.tasks) ? payload.tasks.map(cloneShallowTask) : [],
      senseData: payload?.senseData && typeof payload.senseData === 'object'
        ? {
            ...payload.senseData,
            active_workers: Array.isArray(payload.senseData.active_workers)
              ? payload.senseData.active_workers.map((w) => (w && typeof w === 'object' ? { ...w } : w))
              : [],
          }
        : null,
      blueprint: payload?.blueprint ? normalizeBlueprint(payload.blueprint) : realWorldSnapshot.blueprint,
      projects: Array.isArray(payload?.projects) ? normalizeProjectList(payload.projects) : realWorldSnapshot.projects,
      activeProjectsOnly: Boolean(payload?.activeProjectsOnly),
      hiddenEmptyProjects: Array.isArray(payload?.hiddenEmptyProjects)
        ? payload.hiddenEmptyProjects.map((id) => String(id || '').trim().toLowerCase()).filter(Boolean)
        : (Array.isArray(realWorldSnapshot.hiddenEmptyProjects) ? [...realWorldSnapshot.hiddenEmptyProjects] : []),
      focusProject: typeof payload?.focusProject === 'string' ? payload.focusProject.trim() : realWorldSnapshot.focusProject,
      hasTasksSignal: Array.isArray(payload?.tasks) && payload?.tasksLoaded !== false,
      dispatcherLabel: typeof payload?.dispatcherLabel === 'string' ? payload.dispatcherLabel : realWorldSnapshot.dispatcherLabel,
      dispatcherName: typeof payload?.dispatcherName === 'string' ? payload.dispatcherName : realWorldSnapshot.dispatcherName,
    };
    realWorldSnapshot = cleanSnapshot;

    if (state.demoMode) {
      // Never leak real updates onto active Demo stage; keep realWorldSnapshot fresh for restore.
      return state;
    }

    applyWorldData(realWorldSnapshot, { isDemo: false, detectFallbackDiff: true });
    return state;
  }

  function ingestHandoffs(handoffs) {
    if (state.demoMode) {
      // Ignore real live handoffs while showcasing Demo choreography.
      return 0;
    }
    return ingestHandoffsInternal(handoffs, false);
  }

  function setBossKeys(keys = {}) {
    const k = keys && typeof keys === 'object' ? keys : {};
    bossKeys.up = Boolean(k.up);
    bossKeys.down = Boolean(k.down);
    bossKeys.left = Boolean(k.left);
    bossKeys.right = Boolean(k.right);
    if (bossKeys.up || bossKeys.down || bossKeys.left || bossKeys.right) {
      state.boss.path = [];
      if (state.boss.interactPhase === 'PERFORMING' || state.boss.interactPhase === 'ENTERING') {
        startBossExitStation({ type: 'keys' });
      } else if (state.boss.interactPhase === 'EXITING') {
        bossInteract.pendingAction = { type: 'keys' };
      } else {
        state.boss.interactPhase = 'NONE';
        state.boss.interactStationId = null;
        bossInteract.station = null;
      }
    }
  }

  function commandBossToStation(stationId) {
    const fplan = state.floorplan;
    let station = typeof stationId === 'object' && stationId !== null
      ? stationId
      : getStationById(fplan, stationId);
    if (!station) return [];

    // Prefer an unoccupied sibling slot of the same lounge activity so Boss doesn't sit on an employee!
    if (station.kind && Array.isArray(fplan.loungeStations) && loungeSpotOccupancy.has(station.id)) {
      const freeSibling = fplan.loungeStations.find((s) => s.kind === station.kind && !loungeSpotOccupancy.has(s.id));
      if (freeSibling) {
        station = freeSibling;
      }
    }

    if (state.boss.interactPhase === 'PERFORMING' && state.boss.interactStationId === station.id) {
      return [];
    }

    const entry = getStationEntry(station);
    const inStation =
      state.boss.interactPhase === 'PERFORMING' ||
      state.boss.interactPhase === 'ENTERING' ||
      state.boss.interactPhase === 'EXITING';

    if (inStation) {
      const curSt = bossInteract.station || getStationById(fplan, state.boss.interactStationId);
      const ex = getStationExit(curSt) || { wx: state.boss.x, wy: state.boss.y };
      const preview = buildBossWorldPath(fplan, ex.wx, ex.wy, entry.wx, entry.wy);
      if (state.boss.interactPhase === 'EXITING') {
        bossInteract.pendingAction = { type: 'station', station };
      } else {
        startBossExitStation({ type: 'station', station });
      }
      state.boss.path = preview;
      return preview.slice();
    }

    const path = buildBossWorldPath(fplan, state.boss.x, state.boss.y, entry.wx, entry.wy);
    bossInteract.station = station;
    state.boss.interactStationId = station.id;
    state.boss.path = path;
    if (path.length === 0) {
      startBossEnterStation(station);
      return [{ x: entry.wx, y: entry.wy, tx: Math.floor(entry.wx / (fplan.tileSize || TILE_SIZE)), ty: Math.floor(entry.wy / (fplan.tileSize || TILE_SIZE)) }];
    }
    state.boss.interactPhase = 'APPROACHING';
    return path.slice();
  }

  function commandBossToWorld(wx, wy, options = {}) {
    if (!Number.isFinite(Number(wx)) || !Number.isFinite(Number(wy))) return [];
    const targetX = Number(wx);
    const targetY = Number(wy);
    const fplan = state.floorplan;

    // Optional click-to-interact detection when caller opts in or clicks directly onto a furniture station
    if (options && options.allowStationInteract) {
      const st = findInteractiveStationAt(fplan, targetX, targetY);
      if (st) {
        return commandBossToStation(st);
      }
    }

    const inStation =
      state.boss.interactPhase === 'PERFORMING' ||
      state.boss.interactPhase === 'ENTERING' ||
      state.boss.interactPhase === 'EXITING';

    if (inStation) {
      const curSt = bossInteract.station || getStationById(fplan, state.boss.interactStationId);
      const ex = getStationExit(curSt) || { wx: state.boss.x, wy: state.boss.y };
      const preview = buildBossWorldPath(fplan, ex.wx, ex.wy, targetX, targetY);
      if (state.boss.interactPhase === 'EXITING') {
        bossInteract.pendingAction = { type: 'walk', wx: targetX, wy: targetY };
      } else {
        startBossExitStation({ type: 'walk', wx: targetX, wy: targetY });
      }
      state.boss.path = preview;
      return preview.slice();
    }

    state.boss.interactPhase = 'NONE';
    state.boss.interactStationId = null;
    bossInteract.station = null;

    let path = buildBossWorldPath(fplan, state.boss.x, state.boss.y, targetX, targetY);
    if (
      path.length === 0 &&
      Math.hypot(targetX - state.boss.x, targetY - state.boss.y) > 2 &&
      canStandAtWorldPos(fplan, targetX, targetY, BOSS_RADIUS)
    ) {
      const ts = fplan.tileSize || TILE_SIZE;
      path = [{ x: targetX, y: targetY, tx: Math.floor(targetX / ts), ty: Math.floor(targetY / ts) }];
    }
    state.boss.path = path;
    return path.slice();
  }

  function commandBossToRoom(roomId) {
    if (!roomId) return [];
    const key = String(roomId).trim();
    if (key === 'boss') {
      return commandBossToStation('boss_desk');
    }
    const room = state.floorplan.roomsById[key] || getRoomForTask(state.floorplan, key);
    if (!room) return [];
    const target = makeRoomTargetPoint(state.floorplan, room);
    if (!target) return [];
    return commandBossToWorld(target.wx, target.wy);
  }

  function setBossAvatar(overrides) {
    bossOverrides = normalizeBossOverrides(overrides);
    state.boss.avatar = composeAvatar('boss:primary', { role: 'boss', overrides: bossOverrides });
    return state.boss.avatar;
  }

  function applyAgentCharactersToLiveAgents() {
    for (let i = 0; i < state.agents.length; i += 1) {
      const a = state.agents[i];
      const cid = resolveAgentCharacterId(a.id, a.role, a.stageKey);
      if (a.avatar && typeof a.avatar === 'object') {
        a.avatar = { ...a.avatar, characterId: cid };
      }
    }
  }

  function setAgentCharacters(map) {
    agentCharacters = normalizeAgentCharactersMap(map);
    applyAgentCharactersToLiveAgents();
    return { ...agentCharacters };
  }

  function setAgentCharacter(agentId, charId) {
    const id = String(agentId || '').trim();
    if (!id) return '';
    const val = typeof charId === 'string' ? charId.trim() : '';
    if (!val) {
      delete agentCharacters[id];
    } else if (isValidCharacterId(val)) {
      agentCharacters[id] = val;
    } else {
      return agentCharacters[id] || '';
    }
    applyAgentCharactersToLiveAgents();
    return agentCharacters[id] || '';
  }

  function setDemoMode(enabled) {
    const want = Boolean(enabled);
    if (want === state.demoMode) return state.demoMode;

    if (want) {
      savedRealLogs = state.recentLogs.slice();
      savedRealPrevTaskMap = new Map(prevTaskRoomById);
      savedRealHasSynced = hasSyncedTasksOnce;

      state.demoMode = true;
      state.demoStep = 0;
      demoStepElapsedMs = 0;
      demoCycleCount += 1;
      demoSeenHandoffIds.clear();
      courierQueue.length = 0;
      state.particles = [];
      state.recentLogs = [];
      loungeSpotOccupancy.clear();
      agentMeta.clear();
      state.agents = [];
      layoutSignature = '';
      applyDemoStep(0);
    } else {
      state.demoMode = false;
      state.demoCaption = '';
      state.demoStep = 0;
      demoStepElapsedMs = 0;
      demoSeenHandoffIds.clear();
      courierQueue.length = 0;
      state.particles = [];
      state.recentLogs = savedRealLogs.slice();
      prevTaskRoomById = new Map(savedRealPrevTaskMap);
      hasSyncedTasksOnce = savedRealHasSynced;

      // Cleanly reset all agents, lounge reservations, and demo state before restoring real world
      loungeSpotOccupancy.clear();
      agentMeta.clear();
      state.agents = [];
      initCouriers(state.floorplan, false);

      // Force clean restore of real world data (preserving Boss position!)
      layoutSignature = '';
      applyWorldData(realWorldSnapshot, { isDemo: false, detectFallbackDiff: false });
      for (const room of state.floorplan.rooms) {
        if (state.roomMetrics[room.id]) {
          state.roomMetrics[room.id].deployFlash = 0;
          state.roomMetrics[room.id].stackPulse = 0;
          state.roomMetrics[room.id].counterPulse = 0;
        }
      }
      state.sreDeployFlash = 0;
      initCouriers(state.floorplan, false);
    }

    return state.demoMode;
  }

  function applyBossSeatEmotion() {
    const succeeding = bossCelebrateUntil > state.nowMs;
    // The coffee rhythm restarts whenever the Boss sits down or the desk goes quiet again
    const quiet = state.boss.inChair && !succeeding && !bossDesk.hudOpen && bossDesk.pendingDecisions === 0;
    if (!quiet) bossIdleSinceMs = null;
    else if (bossIdleSinceMs === null) bossIdleSinceMs = state.nowMs;
    state.boss.seatEmotion = resolveBossSeatEmotion({
      ...bossDesk,
      succeeding,
      idleMs: quiet ? state.nowMs - bossIdleSinceMs : 0,
    });
  }

  // The view reports what the Boss is looking at so the seated emotion follows it (see BOSS_SEAT_EMOTIONS)
  function setBossDeskState(desk = {}) {
    bossDesk.hudOpen = Boolean(desk.hudOpen);
    bossDesk.pendingDecisions = Math.max(0, Number(desk.pendingDecisions) || 0);
    applyBossSeatEmotion();
  }

  function celebrateBossSuccess() {
    bossCelebrateUntil = state.nowMs + BOSS_SEAT_SUCCESS_MS;
    applyBossSeatEmotion();
  }

  function updateSeatEmotionsAndOccupancy() {
    const fplan = state.floorplan;
    const occupied = new Set();

    // 1. Boss seat occupancy & emotion
    const bossSt = state.boss.interactStationId ? getStationById(fplan, state.boss.interactStationId) : null;
    const bossSeatedDesk = Boolean(
      state.boss.interactPhase === 'PERFORMING' &&
      (state.boss.interactStationId === 'boss_desk' || state.boss.pose === 'boss_desk' || (state.boss.inBossSuite && state.boss.pose === 'sit_type')),
    );
    state.boss.inChair = bossSeatedDesk;
    state.boss.chairStyle = bossSt?.chairStyle || 'exec';
    state.boss.seatKey = bossSt?.seatKey || 'hub:boss_desk';
    if (bossSeatedDesk && state.boss.seatKey) {
      occupied.add(state.boss.seatKey);
    }
    applyBossSeatEmotion();

    // 2. Agents: live seat occupancy + organic 5-emotion state machine
    const demoEmotions = ['rush', 'think', 'frustrated', 'happy', 'rock'];
    let demoSeatedIdx = 0;

    for (let i = 0; i < state.agents.length; i += 1) {
      const agent = state.agents[i];
      const meta = agentMeta.get(agent.id);
      const room = fplan.roomsById?.[agent.homeRoomId] || null;
      const seat = room?.seats?.[agent.seatIndex] || room?.seats?.[0] || null;
      const metrics = state.roomMetrics[agent.homeRoomId] || null;

      agent.seatKey = seat?.seatKey || null;
      agent.chairStyle = seat?.chairStyle || 'swivel';

      const seatedAtWork = Boolean(
        agent.mode === 'work' &&
        agent.interactPhase === 'PERFORMING' &&
        seat &&
        seat.pose !== 'idle',
      );
      agent.inChair = seatedAtWork;
      if (seatedAtWork && seat.seatKey) {
        occupied.add(seat.seatKey);
      }

      // Compute organic seat emotion
      const h = hashString(agent.id);
      const phaseBucket = ((Math.floor((state.nowMs + (h % 9700)) / 4200) * 37 + h) % 100 + 100) % 100;
      const assignedTask = room?.hasDualSeats && room.wing === 'top_left'
        ? getAssignedTaskForAgent(agent, room, metrics)
        : (metrics?.liveTasks?.[agent.seatIndex] || metrics?.liveTasks?.[0] || null);
      const taskState = String(assignedTask?.state || '').trim().toLowerCase();

      if (state.demoMode && seatedAtWork) {
        agent.seatEmotion = demoEmotions[(demoSeatedIdx + state.demoStep) % demoEmotions.length];
        demoSeatedIdx += 1;
        continue;
      }

      if (meta && meta.dispatcherOnDuty) {
        if (meta.celebrateUntil > state.nowMs || meta.celebrateTimer > 0) {
          agent.seatEmotion = 'happy';
        } else if (state.dispatcherActive) {
          agent.seatEmotion = phaseBucket < 78 ? 'rush' : 'think';
        } else {
          agent.seatEmotion = 'rock';
        }
        continue;
      }

      if (
        (meta && (meta.celebrateUntil > state.nowMs || meta.celebrateTimer > 0)) ||
        (room?.kind === 'terminal' && state.sreDeployFlash > 0)
      ) {
        agent.seatEmotion = 'happy';
      } else if (
        !(room?.hasDualSeats && room.wing === 'top_left' && agent.role === 'commander') &&
        (
          (metrics && metrics.alertCount > 0) ||
          (assignedTask && (isAlertTask(assignedTask) || hasUnmetDeps(assignedTask) || taskState === 'blocked' || taskState === 'failed')) ||
          (metrics && metrics.activeCount === 0 && metrics.blockedCount > 0)
        )
      ) {
        agent.seatEmotion = phaseBucket < 70 ? 'frustrated' : 'think';
      } else if (
        room?.hasDualSeats && room.wing === 'top_left' && agent.role === 'commander' &&
        (
          (assignedTask && (isAlertTask(assignedTask) || hasUnmetDeps(assignedTask) || taskState === 'blocked' || taskState === 'failed')) ||
          (metrics && metrics.specWorkingTasks.length === 0 && metrics.specBlockedTasks.length > 0)
        )
      ) {
        agent.seatEmotion = phaseBucket < 70 ? 'frustrated' : 'think';
      } else if (
        room?.stageKey === 'review' ||
        taskState === 'review' ||
        taskState === 'waiting' ||
        (metrics && (metrics.decisionCount || 0) > 0 && metrics.activeCount === 0 && metrics.blockedCount === 0)
      ) {
        agent.seatEmotion = 'think';
      } else if (
        (room?.hasDualSeats && room.wing === 'top_left' && agent.role === 'commander'
          ? Boolean(assignedTask || state.commanderBots.length > 0 || (meta && meta.workGraceTicks > 0))
          : Boolean((metrics && metrics.liveCount > 0) || (meta && meta.workGraceTicks > 0) || assignedTask))
      ) {
        if (phaseBucket < 72) agent.seatEmotion = 'rush';
        else if (phaseBucket < 92) agent.seatEmotion = 'think';
        else agent.seatEmotion = 'rock';
      } else {
        agent.seatEmotion = phaseBucket < 65 ? 'rock' : 'think';
      }
    }

    state.occupiedSeatKeys = occupied;
  }

  const WALK_IDLE_RESET_SEC = 0.15;

  function trackEntityWalkDist(entity, prevX, prevY, dtSec) {
    if (!entity) return;
    const dx = (Number(entity.x) || 0) - prevX;
    const dy = (Number(entity.y) || 0) - prevY;
    const dist = Math.hypot(dx, dy);
    const isMovingPose =
      entity.pose === 'walk' ||
      entity.pose === 'carry_doc' ||
      entity.interactPhase === 'ENTERING' ||
      entity.interactPhase === 'EXITING';
    if (dist > 0.05 && isMovingPose) {
      entity.walkDistPx = (Number(entity.walkDistPx) || 0) + dist;
      entity._idleWalkResetSec = 0;
    } else {
      entity._idleWalkResetSec = (Number(entity._idleWalkResetSec) || 0) + dtSec;
      if (entity._idleWalkResetSec > WALK_IDLE_RESET_SEC) {
        entity.walkDistPx = 0;
      }
    }
  }

  function step(dtMs = DEFAULT_DT_MS) {
    const rawDt = dtMs === undefined || dtMs === null ? DEFAULT_DT_MS : Number(dtMs);
    const safeDtMs = Number.isFinite(rawDt) ? Math.max(0, Math.min(MAX_DT_MS, rawDt)) : DEFAULT_DT_MS;
    const dtSec = safeDtMs / 1000;

    state.tick += 1;
    state.nowMs += safeDtMs;

    if (state.demoMode) {
      demoStepElapsedMs += safeDtMs;
      if (demoStepElapsedMs >= DEMO_STEP_DURATION_MS) {
        const nextStep = (state.demoStep + 1) % DEMO_STEP_COUNT;
        if (nextStep === 0) demoCycleCount += 1;
        applyDemoStep(nextStep);
      }
    }

    const prevBossX = Number(state.boss.x) || 0;
    const prevBossY = Number(state.boss.y) || 0;
    const prevCouriers = state.couriers.map((c) => [c, Number(c.x) || 0, Number(c.y) || 0]);
    const prevAgents = state.agents.map((a) => [a, Number(a.x) || 0, Number(a.y) || 0]);

    stepBoss(dtSec);
    stepCouriers(dtSec);
    stepAgents(dtSec);

    trackEntityWalkDist(state.boss, prevBossX, prevBossY, dtSec);
    for (let i = 0; i < prevCouriers.length; i += 1) {
      trackEntityWalkDist(prevCouriers[i][0], prevCouriers[i][1], prevCouriers[i][2], dtSec);
    }
    for (let i = 0; i < prevAgents.length; i += 1) {
      trackEntityWalkDist(prevAgents[i][0], prevAgents[i][1], prevAgents[i][2], dtSec);
    }

    stepBoothDoor(dtSec);
    stepParticlesAndFlashes(safeDtMs);
    updateSeatEmotionsAndOccupancy();
    updateNearbyBot();

    return state;
  }

  function deriveBotRole(agent, room) {
    if (agent && agent.role === 'dispatcher') return 'dispatcher';
    if (room && room.kind === 'project') return 'dev';
    if (room && (room.wing === 'top_left' || room.roomType === 'exec_suite' || room.stageKey === 'spec')) return 'spec';
    if (room && (room.wing === 'top_right' || room.roomType === 'review_gallery' || room.stageKey === 'review')) return 'review';
    if (room && (room.kind === 'terminal' || room.wing === 'bottom_right' || room.roomType === 'publish_gate')) return 'sre';
    if (agent && (agent.role === 'spec' || agent.role === 'review' || agent.role === 'sre')) return agent.role;
    return 'dev';
  }

  function updateNearbyBot() {
    const bx = Number(state.boss.x) || 0;
    const by = Number(state.boss.y) || 0;
    const fplan = state.floorplan;
    let best = null;
    let bestDist = NEARBY_BOT_RADIUS_PX;
    for (let i = 0; i < state.agents.length; i += 1) {
      const a = state.agents[i];
      if (!a || !Number.isFinite(a.x) || !Number.isFinite(a.y)) continue;
      const d = Math.hypot(a.x - bx, a.y - by);
      if (d <= bestDist) {
        bestDist = d;
        best = a;
      }
    }
    if (!best) {
      state.nearbyBot = null;
      return null;
    }
    const homeRoom = fplan?.roomsById?.[best.homeRoomId] || null;
    const curRoomId = (best.mode === 'lounge' || best.mode === 'to_lounge') ? 'lounge' : (best.homeRoomId || '');
    state.nearbyBot = {
      id: best.id,
      name: best.label || best.id,
      project: homeRoom?.projectId || '',
      role: deriveBotRole(best, homeRoom),
      x: best.x,
      y: best.y,
      roomId: curRoomId,
      homeRoomId: best.homeRoomId || curRoomId,
      distance: Math.round(bestDist),
    };
    return state.nearbyBot;
  }

  function triggerBotReply(agentId, replyText = '', opts = {}) {
    const fplan = state.floorplan;
    const agent = state.agents.find((a) => a.id === agentId)
      || (opts.project
        ? state.agents.find((a) => fplan?.roomsById?.[a.homeRoomId]?.projectId === opts.project)
        : null)
      || (String(opts.stage || '').trim().toLowerCase() === 'dispatch'
        ? state.agents.find((a) => a.role === 'dispatcher')
        : state.agents.find((a) => a.role !== 'dispatcher'))
      || state.agents[0]
      || null;
    if (!agent) return false;

    const fallbackReply = tr('office.sim.bot_reply_default');
    const text = String(replyText || fallbackReply).trim().slice(0, 48) || fallbackReply;
    agent.speechBubble = { text, tone: 'success' };
    agent.seatEmotion = 'happy';

    const meta = agentMeta.get(agent.id);
    if (meta) {
      meta.replyBubbleTimer = REPLY_BUBBLE_TICKS;
      meta.bubbleTimer = REPLY_BUBBLE_TICKS;
      meta.celebrateTimer = CELEBRATE_TICKS;
      meta.celebrateUntil = state.nowMs + 2600;
      if (!meta.dispatcherOnDuty) {
        meta.workGraceTicks = Math.max(meta.workGraceTicks || 0, WORK_GRACE_TICKS);
      }
      meta.idleTicks = 0;
    }

    // Subtle celebratory sparkles above the Bot
    for (let i = 0; i < 6; i += 1) {
      const ang = (i / 6) * Math.PI * 2;
      spawnParticle({
        kind: 'spark',
        x: agent.x + Math.cos(ang) * 10,
        y: agent.y - 46 + Math.sin(ang) * 6,
        vx: Math.cos(ang) * 26,
        vy: -24 - (i % 3) * 10,
        life: 36,
        maxLife: 36,
        color: i % 2 === 0 ? '#34d399' : '#fbbf24',
        size: 4,
      });
    }

    const homeRoom = fplan?.roomsById?.[agent.homeRoomId] || null;
    const targetRoomId = homeRoom ? homeRoom.id : agent.homeRoomId;
    if (targetRoomId && state.roomMetrics[targetRoomId]) {
      state.roomMetrics[targetRoomId].counterPulse = 1.0;
      state.roomMetrics[targetRoomId].stackPulse = 1.0;
    }

    if (opts.dispatchCourier !== false && !state.demoMode) {
      const targetStage = opts.stage
        || (agent.role === 'dispatcher' ? 'dispatch' : null)
        || homeRoom?.stageKey
        || (homeRoom?.kind === 'project' ? 'dev' : 'spec');
      const project = opts.project || homeRoom?.projectId || '';
      ingestHandoffsInternal([
        {
          id: `bot-talk:${state.tick}:${agent.id}:${Math.round(state.nowMs)}`,
          task_id: opts.taskId || `talk-${state.tick}`,
          project,
          title: opts.title || text,
          priority: Number.isFinite(Number(opts.priority)) ? Number(opts.priority) : 1,
          from_stage: 'boss',
          to_stage: targetStage,
          target_agent_id: agent.id,
          direction: 'dispatch',
        },
      ], false, 'local');
    }

    pushLog(`${agent.label || agent.id}：「${text}」`, 'dispatch', targetRoomId || null);
    return true;
  }

  function getRoomInspectData(roomId) {
    const fplan = state.floorplan;
    const room = fplan.roomsById[roomId];
    if (!room) return null;

    const m = state.roomMetrics[room.id] || {
      activeCount: 0,
      queuedCount: 0,
      blockedCount: 0,
      decisionCount: 0,
      waitingCount: 0,
      stalledCount: 0,
      alertCount: 0,
      isLit: false,
      deployFlash: 0,
      workingTasks: [],
      queuedTasks: [],
      decisionTasks: [],
      blockedTasks: [],
      accentColor: roomAccentColor(room),
    };

    const serializeAgent = (a) => ({
      id: a.id,
      label: a.label,
      role: a.role,
      roleSubtitle: a.roleSubtitle || '',
      stageKey: a.stageKey || '',
      seatIndex: a.seatIndex ?? 0,
      homeRoomId: a.homeRoomId,
      mode: a.mode,
      pose: a.pose,
      activity: a.activity,
      activityLabel: a.activityLabel,
      speechBubble: a.speechBubble,
      taskId: a.taskId,
      taskTitle: a.taskTitle,
      characterId: a.avatar?.characterId || '',
      seatEmotion: a.seatEmotion || 'rock',
      inChair: Boolean(a.inChair),
      inLounge: a.mode === 'lounge' || a.mode === 'to_lounge',
    });

    const roomAgents = state.agents.filter((a) => a.homeRoomId === room.id).map(serializeAgent);
    const presentAgents = room.id === 'lounge'
      ? state.agents.filter((a) => a.mode === 'lounge' || a.mode === 'to_lounge').map(serializeAgent)
      : roomAgents.filter((a) => !a.inLounge);

    const incomingCouriers = state.couriers
      .filter((c) => c.phase !== 'idle' && c.targetRoomId === room.id)
      .map((c) => ({
        id: c.id,
        phase: c.phase,
        direction: c.direction,
        sourceRoomId: c.sourceRoomId,
        taskId: c.taskId,
        project: c.project,
        rework: c.rework,
        urgent: c.urgent,
      }));

    const outgoingCouriers = state.couriers
      .filter((c) => c.phase !== 'idle' && c.sourceRoomId === room.id)
      .map((c) => ({
        id: c.id,
        phase: c.phase,
        direction: c.direction,
        targetRoomId: c.targetRoomId,
        taskId: c.taskId,
        project: c.project,
        rework: c.rework,
        urgent: c.urgent,
      }));

    const out = {
      roomId: room.id,
      kind: room.kind,
      roomType: room.roomType,
      label: room.kind === 'terminal' && state.isSoftwareFactory ? tr('office.room.sre_deploy') : room.label,
      shortLabel: room.kind === 'terminal' && state.isSoftwareFactory ? tr('office.room.sre_deploy_short') : room.shortLabel,
      stageKey: room.stageKey,
      projectId: room.projectId,
      floor: room.floor,
      wing: room.wing,
      isSoftwareFactory: state.isSoftwareFactory,
      hasDualSeats: Boolean(room.hasDualSeats),
      dispatcherLabel: state.dispatcherLabel || tr('office.dispatcher_default'),
      dispatcherActive: Boolean(state.dispatcherActive),
      dispatchTaskCount: Array.isArray(m.dispatchWorkingTasks) ? m.dispatchWorkingTasks.length : 0,
      specTaskCount: Array.isArray(m.specWorkingTasks) ? m.specWorkingTasks.length : 0,
      isLit: Boolean(m.isLit),
      deployFlash: m.deployFlash,
      accentColor: m.accentColor,
      activeCount: m.activeCount,
      // Liveness beside the ledger counters: how many of the in-progress tasks have a worker on them right now,
      // whether the sensor reading is fresh enough to say so, and which working bots sit in this room
      liveCount: m.liveCount || 0,
      senseFresh: Boolean(state.senseFresh),
      senseQuiet: Boolean(state.senseQuiet),
      workingBots: (room.kind === 'terminal'
        ? state.sreBots
        : (room.wing === 'top_left' && room.kind === 'dept' ? state.commanderBots : [])
      ).map((b) => b.name),
      queuedCount: m.queuedCount,
      blockedCount: m.blockedCount,
      decisionCount: m.decisionCount || 0,
      waitingCount: m.waitingCount || 0,
      stalledCount: m.stalledCount || 0,
      alertCount: m.alertCount,
      workingTasks: m.workingTasks.slice(),
      queuedTasks: m.queuedTasks.slice(),
      decisionTasks: Array.isArray(m.decisionTasks) ? m.decisionTasks.slice() : [],
      blockedTasks: m.blockedTasks.slice(),
      agents: roomAgents,
      presentAgents,
      incomingCouriers,
      outgoingCouriers,
    };

    if (room.id === 'boss') {
      let totalWorking = 0;
      let totalQueued = 0;
      let totalBlocked = 0;
      let totalDecisions = 0;
      let totalAlerts = 0;
      let litRooms = 0;
      for (const r of fplan.rooms) {
        const rm = state.roomMetrics[r.id];
        if (!rm) continue;
        totalWorking += rm.activeCount;
        totalQueued += rm.queuedCount;
        totalBlocked += rm.blockedCount;
        totalDecisions += rm.decisionCount || 0;
        totalAlerts += rm.alertCount;
        if (rm.isLit && r.kind !== 'boss' && r.kind !== 'lounge') litRooms += 1;
      }
      out.summary = {
        totalWorking,
        totalQueued,
        totalBlocked,
        totalDecisions,
        totalAlerts,
        litRooms,
        loungeCount: state.agents.filter((a) => a.mode === 'lounge' || a.mode === 'to_lounge').length,
        activeCouriers: state.couriers.filter((c) => c.phase !== 'idle').length,
        isSoftwareFactory: state.isSoftwareFactory,
        demoMode: state.demoMode,
      };
    }

    return out;
  }

  // ---------------- Bootstrapping Initial State

  ensureRoomMetricsInitialized(floorplan, null);
  syncAgentsToFloorplan(floorplan, false);
  initCouriers(floorplan, false);
  // The Boss opens the day already seated behind the Boss desk, through the same settle step every sit path ends in
  settleBossAtStation(getStationById(floorplan, 'boss_desk'));
  updateBossLocation();
  updateSeatEmotionsAndOccupancy();
  updateNearbyBot();

  // Put the Boss on his feet at a world point (a scene remembered from an earlier visit). Refused, with the Boss
  // left exactly as he is, unless he can really stand there at BOSS_RADIUS on the current floor: a stale point can
  // never leave him inside a wall, a desk or outside the world.
  function placeBossStanding(wx, wy, facing = null) {
    const x = Number(wx);
    const y = Number(wy);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    if (!canStandAtWorldPos(state.floorplan, x, y, BOSS_RADIUS)) return false;
    state.boss.x = x;
    state.boss.y = y;
    state.boss.path = [];
    bossVel.x = 0;
    bossVel.y = 0;
    state.boss.interactPhase = 'NONE';
    state.boss.interactStationId = null;
    state.boss.activity = 'idle';
    state.boss.pose = 'idle';
    if (facing === 'up' || facing === 'down' || facing === 'left' || facing === 'right') state.boss.facing = facing;
    bossInteract.station = null;
    bossInteract.pendingAction = null;
    updateBossLocation();
    updateSeatEmotionsAndOccupancy();
    updateNearbyBot();
    return true;
  }

  function setFloor(index) {
    const maxTotal = Math.max(
      1,
      Number(state.floorplan?.totalFloors) || Math.ceil(currentProjects.length / MAX_SEATS_PER_FLOOR),
    );
    const raw = Math.floor(Number(index) || 0);
    const clamped = Math.max(0, Math.min(maxTotal - 1, raw));
    if (clamped === currentFloorIndex && state.floorplan?.floorIndex === clamped) {
      return state.floorIndex;
    }
    currentFloorIndex = clamped;
    layoutSignature = '';
    if (state.demoMode) {
      applyWorldData(buildDemoStepPayload(state.demoStep), { isDemo: true, detectFallbackDiff: false });
    } else {
      applyWorldData(realWorldSnapshot, { isDemo: false, detectFallbackDiff: false });
    }
    updateSeatEmotionsAndOccupancy();
    return state.floorIndex;
  }

  function refreshLocale() {
    const fplan = state.floorplan;
    const localizedBp = localizeBuiltinPipeline(currentBlueprint);
    const stageByKey = new Map((localizedBp?.stages || []).map((s) => [s.key, s]));
    currentDispatcherLabel = resolveDispatcherLabel(realWorldSnapshot?.sense || null);
    state.dispatcherLabel = currentDispatcherLabel;
    if (state.demoMode) {
      state.demoCaption = getDemoCaption(state.demoStep);
    }
    if (fplan && Array.isArray(fplan.rooms)) {
      for (const r of fplan.rooms) {
        if (r.kind === 'boss') {
          r.label = tr('office.room.boss');
          r.shortLabel = tr('office.room.boss');
          for (const st of (r.seats || [])) {
            if (st.id === 'boss_desk') st.label = tr('office.room.boss_desk');
          }
        } else if (r.kind === 'lounge') {
          r.label = tr('office.room.lounge');
          r.shortLabel = tr('office.room.lounge');
        } else if (r.kind !== 'project') {
          const stDef = stageByKey.get(r.stageKey);
          if (stDef) {
            r.label = stDef.label || r.label;
            r.shortLabel = stDef.short_label || stDef.label || r.shortLabel;
          }
        }
      }
      for (const sp of (fplan.loungeSpots || [])) {
        if (sp.activity === 'coffee') sp.label = tr('office.room.coffee');
        else if (sp.activity === 'tv') sp.label = tr('office.room.sofa');
        else if (sp.activity === 'nap') sp.label = tr('office.room.nap');
        else if (sp.activity === 'smoke') sp.label = tr('office.room.balcony_night');
        else if (sp.activity === 'watercooler') sp.label = tr('office.room.balcony_bar');
      }
      if (fplan.elevatorStation) {
        const tf = Number(fplan.totalFloors) || 1;
        fplan.elevatorStation.label = tf > 1 ? tr('office.room.elevator_multi', { total: tf }) : tr('office.room.elevator');
      }
    }
    for (const agent of state.agents) {
      const meta = agentMeta.get(agent.id);
      const room = fplan?.roomsById?.[agent.homeRoomId];
      const metrics = state.roomMetrics[agent.homeRoomId];
      if (!room) continue;
      if (meta?.dispatcherOnDuty) {
        agent.label = currentDispatcherLabel;
        agent.roleSubtitle = tr('office.dispatcher_sub');
      } else if (room.kind !== 'project') {
        const spec = resolveDeptAgentSpec(room, state.isSoftwareFactory);
        agent.label = spec.label;
        if (spec.roleSubtitle) agent.roleSubtitle = spec.roleSubtitle;
      }
      if (agent.mode === 'lounge') {
        const info = getLoungeActivityMeta(agent.activity);
        agent.activityLabel = info.label;
        if ((meta?.replyBubbleTimer || 0) <= 0) agent.speechBubble = null;
      } else if (meta?.terminalOnDuty && metrics) {
        reconcileTerminalOnDutyAgent(agent, meta, room, metrics);
      } else if (meta?.dispatcherOnDuty && metrics) {
        const dTask = metrics.dispatchLiveTasks?.[0] || null;
        if (state.dispatcherActive) {
          if (dTask) {
            const st = buildAuthenticTaskStatus(dTask);
            agent.activityLabel = st.activityLabel && st.activityLabel !== tr('office.sim.standby') ? st.activityLabel : tr('office.sim.disp_working');
            if ((meta.replyBubbleTimer || 0) <= 0) agent.speechBubble = st.speechBubble || tr('office.sim.disp_bub');
          } else {
            agent.activityLabel = tr('office.sim.disp_live_act');
            if ((meta.replyBubbleTimer || 0) <= 0) agent.speechBubble = tr('office.sim.disp_live_bub');
          }
        } else {
          const parkedDispatch = countParkedForAgent(agent, room, metrics);
          agent.activityLabel = state.dispatcherStale
            ? tr('office.sim.disp_stale')
            : parkedDispatch > 0
              ? tr('office.sim.disp_parked', { count: parkedDispatch })
              : (metrics.dispatchQueuedTasks?.length > 0 ? tr('office.sim.disp_queued') : tr('office.sim.disp_idle'));
        }
      } else if (metrics) {
        const work = resolveSeatWork(agent, room, metrics);
        if (work) {
          agent.activityLabel = work.status.activityLabel;
          if ((meta?.replyBubbleTimer || 0) <= 0) agent.speechBubble = work.status.speechBubble;
        } else if (agent.mode === 'work') {
          releaseAgentWork(agent, meta, room, metrics);
        }
      }
    }
    return state;
  }

  return {
    state,
    syncWorldData,
    ingestHandoffs,
    setFloor,
    refreshLocale,
    placeBossStanding,
    setBossKeys,
    setBossDeskState,
    celebrateBossSuccess,
    commandBossToStation,
    commandBossToWorld,
    commandBossToRoom,
    setBossAvatar,
    setAgentCharacters,
    setAgentCharacter,
    setDemoMode,
    step,
    triggerBotReply,
    getRoomInspectData,
  };
}
