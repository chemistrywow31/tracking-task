// Dual-Track Modern Urban Magitech RPG World & Playable Combat Simulator.
// Synchronizes real tt factory tasks (Demon Citadel -> Bounty Board -> Wilderness Combat ->
// Trial Anvil -> Appraisal Desk -> Elder's Spire -> Reward Counter & Airship Dock) while running
// an always-playable Wild Arena & Mimic playground with strict Real-PR safety guarantees.
// Pure native ES Module (zero external deps, runs identically in Browser and Node).

import {
  DEFAULT_FOOT_CLEARANCE,
  HABITAT_IDS,
  WILDERNESS_HABITATS,
  createProceduralWorld,
  findNearestWalkablePoint,
  findPath,
  getStation,
  getZoneAt,
  hasLineOfSight,
} from './rpg-world.js';
import {
  CombatRingAllocator,
  canStandAt,
  moveWithWallSlide,
  resolveEntitySeparation,
} from './rpg-physics.js';
import {
  MONSTER_CATALOG,
  applyServerClassification,
  assignClassForProject,
  classifyTaskToMonster,
  computeHeroStats,
  cumulativeXpForLevel,
  getClassMeta,
  getJobTier,
  getMonsterSpecies,
  getRankForClass,
  hashString,
  levelFromTotalXp,
  resolveTaskSense,
  stageProgress,
} from './rpg-progression.js';
import {
  createGuildMasterPaperdoll,
  generateProjectPaperdoll,
  getAwakeningOverlays,
  normalizePaperdoll,
} from './rpg-paperdoll.js';
import {
  SkillEngine,
  SkillRegistry,
} from './rpg-skills.js';

const WILD_MIN_COUNT = 4;
const WILD_TARGET_COUNT = 6;
const WILD_MAX_COUNT = 7;
const WILD_RESPAWN_DELAY_SEC = 4.0;
const MIMIC_SPAWN_INTERVAL_SEC = 26.0;
const HERO_RADIUS = 16;
const PLAYER_RADIUS = 16;
const COMBO_WINDOW_SEC = 2.6;
const PRIMARY_COMBO_RESET_SEC = 1.25;

// One coordinate system: every landmark the simulation touches is looked up in `this.world` (the hand-painted
// walkmask once it is loaded, the procedural layout otherwise). Nothing below holds a station position of its own.
const NPC_STATION_BY_ROLE = Object.freeze({
  overlord: 'citadel_gate',
  clerk: 'reward_counter',
  smith: 'trial_anvil',
  appraiser: 'appraisal_desk',
  elder: 'elder_spire',
});
// Where the heroes sent to one station stand: the first comer on its stand point, the rest on the nearest free
// ground around it, each a body apart from every other (D3-A / V4: sized for the scale the actors are drawn at, so
// no sprite stands on another however little walkable ground the painted station leaves).
const STATION_QUEUE_SIZE = 12;
const STATION_QUEUE_GAP_X = 50; // shoulder to shoulder
const STATION_QUEUE_GAP_Y = 38; // one row behind another (rows overlap a little: the scene is Y-sorted)
const STATION_QUEUE_REACH_PX = 168;
const STATION_QUEUE_GRID_PX = 6;
// The Guild Master's own place by the bounty board: beside the queue the adventurers form there, not inside it
const PLAYER_SPAWN_OFFSET = Object.freeze({ dx: -84, dy: 62 });
const STATION_HOLD_SLACK_PX = 44; // an arrived hero stays "arrived" until pushed this far past the arrive radius
const SCROLL_ARC_LIFT_PX = 72;
const SCROLL_BOW_RATIO = 0.16; // sideways bow of a bounty scroll's flight, as a share of the distance flown
const SCROLL_BOW_MAX_PX = 96;
const AIRSHIP_DEPART_SEC = 4.5;
const AIRSHIP_DEPART_VX = 120;
const AIRSHIP_DEPART_VY = -34;
// A monster that ends up further than this many habitat radii from both its home and the habitat centre (knockback,
// a chase, a crowd) walks back. It is never moved by hand.
const MONSTER_LEASH_RATIO = 1.35;
const MONSTER_LEASH_FALLBACK_PX = 150;
const HERO_REPATH_SEC = 0.65;
const HERO_GOAL_DRIFT_PX = 12; // a path is only re-planned once its goal has drifted this far
const HERO_ENGAGE_ENTER_PX = 6; // within ring distance + this: stop and strike
const HERO_ENGAGE_LEAVE_PX = 28; // further than ring distance + this: walk up again
// D2-A / D5-A: a real PR boss's health bar is its stage progress and no hit moves it; hits only wear its shield.
// Adventurers leave the last quarter of a shield standing (the break, and the assist mark it earns, is the Guild
// Master's), and a shield nobody has hit for a while grows back.
const HERO_SHIELD_FLOOR_RATIO = 0.25;
const SHIELD_REGEN_DELAY_SEC = 12;
const SHIELD_REGEN_FULL_SEC = 4;
const ASSIST_MARK_BONUS_PCT = 15;
// D4-A: banners of one habitat are planted on a ring of slots around it, this far apart at least
const BANNER_SLOT_GAP_PX = 60;
const BANNER_RING_STEP_PX = 58;
const BANNER_RING_COUNT = 10;
const BANNER_STATION_CLEARANCE_PX = 72;
// One flag colour per project: sixteen hues that stay apart on the night map
export const PROJECT_BANNER_COLORS = Object.freeze([
  '#22d3ee', '#f59e0b', '#ef4444', '#a855f7', '#22c55e', '#ec4899', '#3b82f6', '#f97316',
  '#14b8a6', '#eab308', '#8b5cf6', '#84cc16', '#f43f5e', '#0ea5e9', '#d946ef', '#10b981',
]);
// Why a real task is drawn as a monster of its own instead of being counted on its project's banner
export const LOD_REASONS = Object.freeze(['decision', 'cursed', 'enraged', 'c3', 'lead']);
const STAGE_RANK = Object.freeze({ deploy: 6, c3: 5, review: 4, test: 3, dev: 2, plan: 1 });
export const SEAL_STAMP_DURATION_SEC = 0.65; // the four frames of the Guild Master's seal, start to finish
const SEAL_STAMP_NEAR_PX = 220; // closer to the beacon than this, the seal lands in front of the Guild Master
const SEAL_STAMP_REACH_PX = 58; // how far in front
const WILD_SPECIES_POOL = Object.freeze([
  'crystal_slime',
  'glitch_wisp',
  'rift_goblin',
  'brass_sapper',
  'rune_skeleton',
  'crystal_wolf',
  'obsidian_golem',
  'abyssal_knight',
]);

// ============================================================================
// Deterministic Seeded PRNG (Mulberry32)
// ============================================================================

function createRng(seed = 1337) {
  let state = (Number(seed) >>> 0) || 1337;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ============================================================================
// Task Stage Mapping
// ============================================================================

const TEST_HINT_RE = /test|qa|ci|pytest|vitest|smoke|e2e|測試|驗證/i;
const REVIEW_HINT_RE = /review|audit|審查|審核/i;
const PLAN_HINT_RE = /spec|plan|draft|規劃|規格/i;

export function deriveTaskStage(task, senseData = null) {
  if (!task || typeof task !== 'object') return 'plan';
  const sense = resolveTaskSense(senseData, task.id);

  const st = String(task.state || '').trim().toLowerCase();
  if (st === 'closed' || st === 'done' || st === 'shipped') return 'ship';

  const liveStage = String(task.live_stage ?? sense?.live_stage ?? '').trim().toLowerCase();
  if (liveStage === 'deploy' || liveStage === 'sre' || liveStage === 'ship') return 'deploy';

  const explicit = String(task.stage ?? sense?.stage ?? '').trim().toLowerCase();
  if (explicit === 'done' || explicit === 'shipped') return 'ship';
  if (explicit === 'deploy' || explicit === 'sre' || explicit === 'ship') return 'deploy';
  if (explicit === 'c3' || explicit === 'architect' || explicit === 'elder') return 'c3';
  if (explicit === 'review') return 'review';
  if (explicit === 'test' || explicit === 'ci') return 'test';
  if (explicit === 'dev' || explicit === 'build') return 'dev';
  if (explicit === 'plan' || explicit === 'spec') return 'plan';

  if (st === 'draft' || st === 'waiting' || st === 'ready') return 'plan';
  if (st === 'decision') return 'c3';

  const risk = String(task.risk_tier ?? task.riskTier ?? '').toUpperCase();
  if (st === 'review') {
    if (risk === 'C3' || task.needs_architect || sense?.needs_architect || task.c3_gate) {
      return 'c3';
    }
    return 'review';
  }

  const seg = String(task.segment || '');
  const action = String(task.last_action || '');
  if (task.testing || sense?.testing || TEST_HINT_RE.test(seg) || TEST_HINT_RE.test(action)) {
    return 'test';
  }
  if (REVIEW_HINT_RE.test(seg)) return 'review';
  if (PLAN_HINT_RE.test(seg) && st === 'running') return 'plan';
  return 'dev';
}

// ============================================================================
// Main RPG Simulator Class
// ============================================================================

export class RpgSim {
  constructor(options = {}) {
    this.world = options.world || createProceduralWorld();
    this.rng = createRng(options.seed ?? 20261217);
    this.callbacks = {
      onWildKill: options.callbacks?.onWildKill || null,
      onBossMark: options.callbacks?.onBossMark || null,
      onShipReward: options.callbacks?.onShipReward || null,
      onLevelUp: options.callbacks?.onLevelUp || null,
      onInteract: options.callbacks?.onInteract || null,
    };

    this.ringAllocator = new CombatRingAllocator();
    this.skillRegistry = options.skillRegistry instanceof SkillRegistry
      ? options.skillRegistry
      : new SkillRegistry();

    this.skillEngine = new SkillEngine({
      registry: this.skillRegistry,
      onHit: (target, payload, caster, skill) => this._handleSkillHit(target, payload, caster, skill),
      onBossMark: (target, mark) => this._stampBossMark(target, mark),
    });

    this.time = 0;
    this._nextSeq = 1;
    this.controlledId = 'player'; // 'player' or projectId of a possessed hero
    this._standPointCache = new Map(); // station stand points snapped to walkable ground, per world
    this._habitatSpawnCursor = new Map(); // habitatId -> next authored spawn point to use
    this._bannerSlotCache = new Map(); // habitatId -> candidate banner slots of the current world
    this._projectColors = new Map(); // projectId -> its flag colour
    this._projectLeadTaskIds = new Map(); // projectId -> the task its adventurer works on (always an individual)
    this.banners = new Map(); // projectId -> banner for all ordinary tasks

    // Core world actors
    this.player = this._createPlayer();
    this.heroes = new Map(); // projectId -> hero entity
    this.monsters = new Map(); // monsterId -> monster entity (real + wild)
    this.realTaskToMonsterId = new Map(); // taskId -> monsterId
    this.completedTaskIds = new Set(); // idempotent ship tracking
    this.bossMarkedTaskIds = new Set();
    // taskId -> the server's classification of that task (/api/rpg/state world_summary.active_monsters). Kept
    // between syncs: most syncs come from the task feed alone and bring no state with them.
    this.taskClassifications = new Map();
    // What waits on the owner right now (blocked asks): how many, for which projects, on which tasks. `loaded`
    // stays false until the view has an answer from the asks feed; until then a task's own state decides.
    this.pendingAsks = { loaded: false, count: 0, projectIds: new Set(), taskIds: new Set() };
    this._sealCastTimer = 0;

    // Dynamic world storytelling props
    this.bountyScrolls = [];
    this.lootChests = [];
    this.npcs = this._createStaticNpcs();
    const dock = this._station('airship_dock');
    this.airship = {
      x: dock.x,
      y: dock.y,
      state: 'docked', // 'docked' | 'staging' | 'departing' | 'returning'
      timer: 0,
      taskTitle: '',
      stagingCount: 0,
      stagingBlocked: false,
      stagingTitle: '',
    };

    // Player combat & input state
    this.playerInput = {
      moveX: 0,
      moveY: 0,
      clickTarget: null,
      aimX: null,
      aimY: null,
    };
    this.combo = {
      count: 0,
      maxCombo: 0,
      timer: 0,
      primaryStep: 0,
      primaryResetTimer: 0,
    };

    // Wild spawner timers
    this._wildRespawnTimer = 0;
    this._mimicTimer = MIMIC_SPAWN_INTERVAL_SEC * 0.5;
    this._wildEnabled = options.enableWildSpawner !== false;

    // Telemetry & progression counters
    this.bestiaryKills = Object.create(null);
    this.stats = {
      wildKills: 0,
      mimicKills: 0,
      tasksShipped: 0,
      shieldsBroken: 0,
      bossMarksStamped: 0,
    };

    // Demo choreographer state
    this.demo = {
      active: false,
      phase: 0,
      phaseName: 'idle',
      elapsedSec: 0,
      completed: false,
      savedTasks: null,
    };

    if (this._wildEnabled) {
      this._ensureWildPopulation(WILD_TARGET_COUNT);
    }
  }

  _nextId(prefix) {
    const id = `${prefix}_${this._nextSeq}`;
    this._nextSeq += 1;
    return id;
  }

  // --------------------------------------------------------------------------
  // World lookups: stations, stand points, habitats and clearance all come from this.world
  // --------------------------------------------------------------------------

  // A station of the current world; a world that lacks it falls back to the default layout
  _station(stationId) {
    return getStation(this.world, stationId) || getStation(null, stationId);
  }

  // Foot clearance actors use in this world. The painted walkmask only guarantees its stations and spawn points
  // at the clearance it recommends, which is tighter than the procedural default.
  _footClearance() {
    const rec = Number(this.world?.recommendedFootClearance);
    return Number.isFinite(rec) && rec > 0 ? rec : DEFAULT_FOOT_CLEARANCE;
  }

  // Walkable ground at (or nearest to) a station's stand point plus an offset
  _stationStandPoint(stationId, dx = 0, dy = 0) {
    const key = `${stationId}|${dx}|${dy}`;
    const cached = this._standPointCache.get(key);
    if (cached) return cached;
    const st = this._station(stationId);
    const wantX = st.standX + dx;
    const wantY = st.standY + dy;
    const pt = findNearestWalkablePoint(this.world, wantX, wantY, this._footClearance()) || { x: wantX, y: wantY };
    this._standPointCache.set(key, pt);
    return pt;
  }

  // The stand point of the n-th hero queued at a station
  _stationQueuePoint(stationId, slotIdx) {
    const spots = this._stationQueueSpots(stationId);
    return spots[Math.min(Math.max(0, slotIdx), spots.length - 1)];
  }

  // The queue of a station, worked out once per world: its stand point, then the nearest walkable ground in plain
  // sight of it, taken greedily so that every place is a body apart from all the others (and, at the bounty
  // board, from where the Guild Master stands).
  _stationQueueSpots(stationId) {
    const key = `${stationId}#queue`;
    const cached = this._standPointCache.get(key);
    if (cached) return cached;
    const base = this._stationStandPoint(stationId);
    const station = this._station(stationId);
    // nobody queues closer to the station than its stand point is (on open ground that would be on top of it)
    const keepOut = Math.hypot(base.x - station.x, base.y - station.y) - 4;
    const clear = this._footClearance();
    const spots = [base];
    const taken = stationId === 'bounty_board' ? [base, this._playerSpawnPoint()] : [base];
    const apart = (x, y) => taken.every((t) => {
      const ex = (t.x - x) / STATION_QUEUE_GAP_X;
      const ey = (t.y - y) / STATION_QUEUE_GAP_Y;
      return ex * ex + ey * ey >= 1;
    });
    const candidates = [];
    const n = Math.floor(STATION_QUEUE_REACH_PX / STATION_QUEUE_GRID_PX);
    for (let gy = -n; gy <= n; gy += 1) {
      for (let gx = -n; gx <= n; gx += 1) {
        const dx = gx * STATION_QUEUE_GRID_PX;
        const dy = gy * STATION_QUEUE_GRID_PX;
        const d = Math.hypot(dx, dy);
        if (d > 0 && d <= STATION_QUEUE_REACH_PX) candidates.push({ dx, dy, d });
      }
    }
    // nearest first; of two equally near, the one further down the screen (in front of the station), then left
    candidates.sort((p, q) => p.d - q.d || q.dy - p.dy || p.dx - q.dx);
    for (const c of candidates) {
      if (spots.length >= STATION_QUEUE_SIZE) break;
      const x = base.x + c.dx;
      const y = base.y + c.dy;
      if (!apart(x, y) || Math.hypot(x - station.x, y - station.y) < keepOut) continue;
      if (!canStandAt(this.world, x, y, clear) || !hasLineOfSight(this.world, base.x, base.y, x, y, clear)) continue;
      const spot = { x, y };
      spots.push(spot);
      taken.push(spot);
    }
    this._standPointCache.set(key, spots);
    return spots;
  }

  _habitat(habitatId) {
    const habitats = this.world?.habitats || WILDERNESS_HABITATS;
    return habitats[habitatId] || WILDERNESS_HABITATS[habitatId] || Object.values(habitats)[0];
  }

  _playerSpawnPoint() {
    const board = this._station('bounty_board');
    const wantX = board.standX + PLAYER_SPAWN_OFFSET.dx;
    const wantY = board.standY + PLAYER_SPAWN_OFFSET.dy;
    return findNearestWalkablePoint(this.world, wantX, wantY, this._footClearance()) || { x: wantX, y: wantY };
  }

  // Where a stationary NPC stands. A painted station is a floor point (no separate stand point), so the NPC
  // stands on it; a procedural station is the prop, and the NPC stands just behind it.
  _npcAnchor(role) {
    const st = this._station(NPC_STATION_BY_ROLE[role]);
    const onFloor = st.standX === st.x && st.standY === st.y;
    if (role === 'overlord') {
      return onFloor ? { x: st.x, y: st.y - 26 } : { x: st.x - 66, y: st.y - 118 };
    }
    if (role === 'clerk') return { x: st.x, y: st.y };
    return { x: st.x, y: onFloor ? st.y : st.y - 12 };
  }

  _loungeSpots() {
    const spots = this._station('tavern_lounge')?.loungeSpots;
    return Array.isArray(spots) && spots.length > 0 ? spots : getStation(null, 'tavern_lounge').loungeSpots;
  }

  // Swap the world under a running simulation (the painted walkmask arrives after the first frame is built) and
  // put everything where the new world says it belongs: the player, the NPCs, the airship, every hero, every
  // monster and any bounty scroll still in the air. Afterwards nothing remembers the old coordinates.
  setWorld(world) {
    if (!world || !world.grid) return false;
    this.world = world;
    this._standPointCache = new Map();
    this._habitatSpawnCursor = new Map();
    this._bannerSlotCache = new Map();
    const clear = this._footClearance();

    const spawn = this._playerSpawnPoint();
    this.player.x = spawn.x;
    this.player.y = spawn.y;
    this.player.footRadius = clear;
    this.player.path = [];
    this.playerInput.clickTarget = null;

    for (let i = 0; i < this.npcs.length; i += 1) {
      const npc = this.npcs[i];
      const anchor = this._npcAnchor(npc.role);
      npc.x = anchor.x;
      npc.y = anchor.y;
    }

    const dock = this._station('airship_dock');
    const flown = this.airship.state === 'departing' ? Math.max(0, AIRSHIP_DEPART_SEC - this.airship.timer) : 0;
    this.airship.x = dock.x + AIRSHIP_DEPART_VX * flown;
    this.airship.y = dock.y + AIRSHIP_DEPART_VY * flown;

    const spots = this._loungeSpots();
    const taken = new Set();
    for (const hero of this.heroes.values()) {
      let idx = Number.isInteger(hero.loungeSpotIdx) ? hero.loungeSpotIdx % spots.length : 0;
      for (let probe = 0; probe < spots.length; probe += 1) {
        const cand = (idx + probe) % spots.length;
        if (!taken.has(cand)) {
          idx = cand;
          break;
        }
      }
      taken.add(idx);
      const spot = spots[idx];
      const pt = findNearestWalkablePoint(world, spot.x, spot.y, clear) || spot;
      hero.x = pt.x;
      hero.y = pt.y;
      hero.footRadius = clear;
      hero.loungeSpotIdx = idx;
      hero.loungeActivity = spot.activity || hero.loungeActivity;
      hero.path = [];
      hero.repathTimer = 0;
      hero.navGoal = null;
      hero.errand = null;
      hero.engaged = false;
    }

    for (const m of this.monsters.values()) {
      const home = this._pickHabitatPoint(m.habitat, m.taskId || m.id);
      m.x = home.x;
      m.y = home.y;
      m.homeX = home.x;
      m.homeY = home.y;
      m.footRadius = this._monsterFootRadius(m.radius);
      m.wanderTarget = null;
      m.returningHome = false;
      m.path = [];
    }

    const gate = this._station('citadel_gate');
    const board = this._station('bounty_board');
    for (let i = 0; i < this.bountyScrolls.length; i += 1) {
      const sc = this.bountyScrolls[i];
      sc.startX = gate.x;
      sc.startY = gate.y;
      sc.endX = board.x;
      sc.endY = board.y;
      sc.bowX = this._scrollBow(gate, board);
      this._placeBountyScroll(sc);
    }
    // Banners are planted again on the new ground
    this.banners.clear();
    this._refreshLod();
    return true;
  }

  _createPlayer() {
    const spawn = this._playerSpawnPoint();

    const prog = levelFromTotalXp(0);
    const classId = 'street_blade';
    const stats = computeHeroStats(classId, prog.level, prog.paragon);

    return {
      id: 'player',
      kind: 'player',
      isPlayer: true,
      name: 'Guild Master',
      nameZh: '工會會長',
      classId,
      x: spawn.x,
      y: spawn.y,
      vx: 0,
      vy: 0,
      radius: PLAYER_RADIUS,
      footRadius: this._footClearance(),
      facing: 1,
      aimAngle: 0,
      alive: true,
      hp: stats.maxHp,
      maxHp: stats.maxHp,
      atk: stats.atk,
      speed: 210,
      totalXp: 0,
      level: prog.level,
      paragon: prog.paragon,
      jobTier: prog.jobTier,
      rank: getRankForClass(classId, prog.level),
      awakening: getAwakeningOverlays(prog.level),
      crystals: 0,
      gold: 0,
      invulnTimer: 0,
      stunTimer: 0,
      pose: 'idle',
      path: [],
      paperdoll: createGuildMasterPaperdoll(),
      loadout: {
        primary: 'neon_slash_combo',
        Q: 'iaijutsu_flash',
        W: 'tarot_barrage',
        E: 'prism_drone_turret',
        R: 'astral_sever',
        Space: 'backstep_vault',
      },
    };
  }

  _createStaticNpcs() {
    const npcs = [
      {
        id: 'npc_demon_overlord',
        role: 'overlord',
        name: 'Obsidian Overlord',
        nameZh: '黑曜魔王',
        zone: 'demon_citadel',
        radius: 26,
        facing: 1,
        castingTimer: 0,
      },
      {
        id: 'npc_guild_clerk',
        role: 'clerk',
        name: 'Guild Quartermaster',
        nameZh: '工會結算官',
        zone: 'hunters_guild',
        radius: 15,
        facing: -1,
      },
      {
        id: 'npc_anvil_smith',
        role: 'smith',
        name: 'Trial Forgemaster',
        nameZh: '試煉鍛造師',
        zone: 'trial_sanctuary',
        radius: 15,
        facing: 1,
      },
      {
        id: 'npc_appraiser',
        role: 'appraiser',
        name: 'Arcane Appraiser',
        nameZh: '符文鑑定師',
        zone: 'trial_sanctuary',
        radius: 15,
        facing: 1,
      },
      {
        id: 'npc_elder_architect',
        role: 'elder',
        name: 'Elder High Architect',
        nameZh: '長老架構師',
        zone: 'trial_sanctuary',
        radius: 16,
        facing: -1,
      },
    ];
    for (let i = 0; i < npcs.length; i += 1) {
      const anchor = this._npcAnchor(npcs[i].role);
      npcs[i].x = anchor.x;
      npcs[i].y = anchor.y;
    }
    return npcs;
  }

  // ==========================================================================
  // Runtime Skill Registration & Player Loadout Customization
  // ==========================================================================

  registerSkill(spec) {
    return this.skillRegistry.registerSkill(spec);
  }

  registerSkills(list) {
    return this.skillRegistry.registerSkills(list);
  }

  setPlayerLoadout(slot, skillId) {
    const validSlots = new Set(['primary', 'Q', 'W', 'E', 'R', 'Space']);
    if (!validSlots.has(slot) || !this.skillRegistry.has(skillId)) {
      return false;
    }
    this.player.loadout[slot] = skillId;
    return true;
  }

  // ==========================================================================
  // Hero Management & Level-Up / Job Evolution Pillar
  // ==========================================================================

  _ensureHero(projectId, persistedAdventurer = null) {
    const key = String(projectId || 'default').trim() || 'default';
    let hero = this.heroes.get(key);
    if (!hero) {
      const classId = persistedAdventurer?.classId || persistedAdventurer?.class_id || assignClassForProject(key);
      const totalXp = Math.max(0, Number(persistedAdventurer?.totalXp ?? persistedAdventurer?.total_xp ?? 0) || 0);
      const prog = levelFromTotalXp(totalXp);
      const stats = computeHeroStats(classId, prog.level, prog.paragon);
      const loungeSpots = this._loungeSpots();
      const footClear = this._footClearance();
      const takenSpots = new Set([...this.heroes.values()].map((h) => h.loungeSpotIdx));
      let spotIdx = hashString(key) % loungeSpots.length;
      for (let probe = 0; probe < loungeSpots.length; probe += 1) {
        const cand = (spotIdx + probe) % loungeSpots.length;
        if (!takenSpots.has(cand)) {
          spotIdx = cand;
          break;
        }
      }
      const spot = loungeSpots[spotIdx];
      const spawn = findNearestWalkablePoint(this.world, spot.x, spot.y, footClear) || { x: spot.x, y: spot.y };

      hero = {
        id: `hero_${key}`,
        projectId: key,
        kind: 'hero',
        isPlayer: false,
        name: persistedAdventurer?.name || key,
        classId,
        x: spawn.x,
        y: spawn.y,
        vx: 0,
        vy: 0,
        radius: HERO_RADIUS,
        footRadius: footClear,
        facing: 1,
        aimAngle: 0,
        alive: true,
        hp: stats.maxHp,
        maxHp: stats.maxHp,
        atk: stats.atk,
        speed: stats.speed,
        combatStyle: stats.combatStyle,
        attackRange: stats.attackRange,
        totalXp,
        level: prog.level,
        paragon: prog.paragon,
        jobTier: prog.jobTier,
        rank: getRankForClass(classId, prog.level),
        awakening: getAwakeningOverlays(prog.level),
        paperdoll: normalizePaperdoll(persistedAdventurer?.paperdoll, generateProjectPaperdoll(key, classId)),
        bannerColor: this._projectColor(key),
        loadout: this.skillRegistry.getDefaultLoadout(classId),
        state: 'lounge_idle', // 'lounge_idle' | 'grab_bounty' | 'marching' | 'fighting' | 'carry_test' | 'carry_review' | 'carry_c3' | 'claim_reward' | 'possessed'
        loungeActivity: spot.activity,
        loungeSpotIdx: spotIdx,
        loungeTimer: 5 + (hashString(key) % 5),
        assignedTaskId: null,
        assignedMonsterId: null,
        carryingChest: false,
        path: [],
        repathTimer: 0,
        navGoal: null, // where the current path leads
        errand: null, // { key, stationId, slotIdx, arrived } while standing in a station queue
        engaged: false, // in striking distance of the assigned monster: hold position and attack
        attackCooldown: 0,
        skillCycleIdx: 0,
        celebrateTimer: 0,
        invulnTimer: 0,
        stunTimer: 0,
        pose: 'idle',
      };
      this.heroes.set(key, hero);
    } else if (persistedAdventurer) {
      if (persistedAdventurer.paperdoll) {
        hero.paperdoll = normalizePaperdoll(persistedAdventurer.paperdoll, hero.paperdoll);
      }
      const syncedXp = Number(persistedAdventurer.totalXp ?? persistedAdventurer.total_xp);
      if (Number.isFinite(syncedXp) && syncedXp > hero.totalXp) {
        this._grantXp(hero, syncedXp - hero.totalXp, false);
      }
    }
    return hero;
  }

  _grantXp(actor, deltaXp, emitVfx = true) {
    const gain = Math.max(0, Math.round(Number(deltaXp) || 0));
    if (gain <= 0) return { leveledUp: false, evolved: false };

    const oldLevel = actor.level;
    const oldTier = actor.jobTier;
    const oldParagon = actor.paragon || 0;

    actor.totalXp = (actor.totalXp || 0) + gain;
    const prog = levelFromTotalXp(actor.totalXp);
    actor.level = prog.level;
    actor.paragon = prog.paragon;
    actor.jobTier = prog.jobTier;
    actor.rank = getRankForClass(actor.classId, prog.level);
    actor.awakening = getAwakeningOverlays(prog.level);

    const stats = computeHeroStats(actor.classId, prog.level, prog.paragon);
    actor.atk = stats.atk;
    actor.maxHp = stats.maxHp;
    actor.hp = stats.maxHp;
    if (actor.kind === 'hero') actor.speed = stats.speed;

    const leveledUp = actor.level > oldLevel || actor.paragon > oldParagon;
    const evolved = actor.jobTier > oldTier;

    if (leveledUp && emitVfx) {
      this.skillEngine.emitVfx({
        type: 'level_up_pillar',
        entityId: actor.id,
        x: actor.x,
        y: actor.y,
        newLevel: actor.level,
        paragon: actor.paragon,
        evolved,
        newRank: actor.rank.title,
        newRankZh: actor.rank.titleZh,
        color: evolved ? '#eab308' : '#00e5ff',
        durationSec: evolved ? 1.8 : 1.2,
      });
      this.skillEngine.emitSfx({
        type: evolved ? 'job_evolution' : 'level_up',
        x: actor.x,
        y: actor.y,
        entityId: actor.id,
      });
      if (this.callbacks.onLevelUp) {
        this.callbacks.onLevelUp({
          entityId: actor.id,
          projectId: actor.projectId || null,
          oldLevel,
          newLevel: actor.level,
          paragon: actor.paragon,
          evolved,
          rank: actor.rank,
        });
      }
    }

    return { leveledUp, evolved };
  }

  // ==========================================================================
  // Monster Spawning (Real PR Monsters & Killable Wild Arena + Golden Mimic)
  // ==========================================================================

  _monsterFootRadius(radius) {
    return Math.min(this._footClearance(), Math.max(5, radius * 0.4));
  }

  // A legal standing point inside a habitat of the current world. A painted habitat lists authored spawn points:
  // monsters take them in turn and scatter a little around each, staying on ground that is walkable and in plain
  // sight of the spawn point. A procedural habitat is a rectangle to sample.
  _pickHabitatPoint(habitatId, seedKey = null) {
    const hab = this._habitat(habitatId);
    const clear = this._footClearance();

    if (Array.isArray(hab.spawnPoints) && hab.spawnPoints.length > 0) {
      const cursor = this._habitatSpawnCursor.get(hab.id) || 0;
      this._habitatSpawnCursor.set(hab.id, cursor + 1);
      const sp = hab.spawnPoints[cursor % hab.spawnPoints.length];
      const anchor = findNearestWalkablePoint(this.world, sp.x, sp.y, clear) || { x: sp.x, y: sp.y };
      const scatter = Math.min(44, Math.max(16, (Number(hab.radius) || 96) * 0.4));
      for (let attempt = 0; attempt < 8; attempt += 1) {
        let ra;
        let rd;
        if (seedKey !== null && attempt === 0) {
          ra = (hashString(`${seedKey}#a`) % 1000) / 1000;
          rd = (hashString(`${seedKey}#d`) % 1000) / 1000;
        } else {
          ra = this.rng();
          rd = this.rng();
        }
        const ang = ra * Math.PI * 2;
        const dist = 10 + rd * (scatter - 10);
        const x = anchor.x + Math.cos(ang) * dist;
        const y = anchor.y + Math.sin(ang) * dist;
        if (canStandAt(this.world, x, y, clear) && hasLineOfSight(this.world, anchor.x, anchor.y, x, y, clear)) {
          return { x, y };
        }
      }
      return anchor;
    }

    const pad = 42;
    const innerW = Math.max(40, hab.w - pad * 2);
    const innerH = Math.max(40, hab.h - pad * 2);

    for (let attempt = 0; attempt < 16; attempt += 1) {
      let rx;
      let ry;
      if (seedKey !== null && attempt === 0) {
        const h1 = hashString(`${seedKey}#x`);
        const h2 = hashString(`${seedKey}#y`);
        rx = (h1 % 1000) / 1000;
        ry = (h2 % 1000) / 1000;
      } else {
        rx = this.rng();
        ry = this.rng();
      }
      const x = hab.x + pad + rx * innerW;
      const y = hab.y + pad + ry * innerH;
      if (canStandAt(this.world, x, y, clear)) {
        return { x, y };
      }
    }
    return findNearestWalkablePoint(this.world, hab.cx, hab.cy, clear) || { x: hab.cx, y: hab.cy };
  }

  spawnWildMonster(speciesId = null, habitatId = null, pos = null) {
    const chosenId = speciesId && MONSTER_CATALOG[speciesId]
      ? speciesId
      : WILD_SPECIES_POOL[Math.floor(this.rng() * WILD_SPECIES_POOL.length)];
    const species = getMonsterSpecies(chosenId);
    const habitats = this.world?.habitats || WILDERNESS_HABITATS;
    const habId = habitatId && habitats[habitatId] ? habitatId : species.habitat;
    const spawn = pos && canStandAt(this.world, pos.x, pos.y, this._footClearance())
      ? { x: pos.x, y: pos.y }
      : this._pickHabitatPoint(habId);

    const id = this._nextId(species.isWildSpecial ? 'mimic' : 'wild');
    const monster = {
      id,
      track: 'wild',
      taskId: null,
      projectId: null,
      title: species.name,
      speciesId: species.id,
      speciesName: species.name,
      speciesNameZh: species.nameZh,
      tier: species.tier,
      habitat: habId,
      isBoss: species.isBoss,
      isMimic: species.id === 'wild_mimic',
      x: spawn.x,
      y: spawn.y,
      homeX: spawn.x,
      homeY: spawn.y,
      radius: species.radius,
      footRadius: this._monsterFootRadius(species.radius),
      speed: species.speed,
      facing: -1,
      alive: true,
      hp: species.maxHp,
      maxHp: species.maxHp,
      shieldHp: species.shieldHp,
      maxShieldHp: species.shieldHp,
      xpReward: species.xpReward,
      goldReward: species.goldReward,
      crystalReward: species.crystalReward,
      affixes: ['wild_arena'],
      stage: 'wild',
      bossMark: null,
      stunTimer: 0,
      wanderTimer: 1.5 + this.rng() * 3.0,
      wanderTarget: null,
      returningHome: false,
      path: [],
      repathTimer: 0,
      palette: species.palette,
    };

    this.monsters.set(id, monster);
    return monster;
  }

  _countAliveWild(includeMimic = true) {
    let n = 0;
    for (const m of this.monsters.values()) {
      if (m.alive && m.track === 'wild' && (includeMimic || !m.isMimic)) n += 1;
    }
    return n;
  }

  _hasAliveMimic() {
    for (const m of this.monsters.values()) {
      if (m.alive && m.track === 'wild' && m.isMimic) return true;
    }
    return false;
  }

  _ensureWildPopulation(targetCount = WILD_TARGET_COUNT) {
    const cap = Math.max(WILD_MIN_COUNT, Math.min(WILD_MAX_COUNT, targetCount));
    const worldHabitatIds = Object.keys(this.world?.habitats || {});
    const wildHabitats = worldHabitatIds.length > 0 ? worldHabitatIds : HABITAT_IDS;
    let current = this._countAliveWild(false);
    let idx = 0;
    while (current < cap) {
      const habId = wildHabitats[idx % wildHabitats.length];
      const pool = Object.values(MONSTER_CATALOG).filter(
        (sp) => !sp.isWildSpecial && !sp.isBoss && sp.habitat === habId,
      );
      const chosen = pool.length > 0
        ? pool[Math.floor(this.rng() * pool.length)].id
        : WILD_SPECIES_POOL[idx % WILD_SPECIES_POOL.length];
      this.spawnWildMonster(chosen, habId);
      current += 1;
      idx += 1;
    }
  }

  // ==========================================================================
  // Real-Factory Synchronization: syncTasks(tasks, senseData, rpgState)
  // ==========================================================================

  // Replace the server classifications wholesale: a task missing from the new list has none any more.
  setTaskClassifications(records) {
    this.taskClassifications.clear();
    const list = Array.isArray(records) ? records : [];
    for (let i = 0; i < list.length; i += 1) {
      const rec = list[i];
      const tid = rec && typeof rec === 'object' ? String(rec.task_id ?? '').trim() : '';
      if (tid) this.taskClassifications.set(tid, rec);
    }
  }

  // What a task is, as a monster. The server's record wins wherever there is one; the local classifier fills in
  // only until the next /api/rpg/state arrives (a task that has just come in over the live feed, the demo).
  _classifyTask(task, taskId, stage, senseData) {
    const local = classifyTaskToMonster(task, senseData);
    const classified = applyServerClassification(local, this.taskClassifications.get(taskId));
    if (!Number.isFinite(classified.stageIndex)) {
      Object.assign(classified, stageProgress(stage));
    }
    return classified;
  }

  // The server's record arrived after this monster was spawned from the local guess: become that monster. The
  // shield keeps its proportion (health is the stage progress, set by the caller), and a monster whose habitat
  // changed walks there (the leash in _stepMonsters takes it home): it is never moved by hand.
  _reclassifyMonster(monster, classified, taskId) {
    const species = classified.species;
    const shieldShare = monster.maxShieldHp > 0 ? monster.shieldHp / monster.maxShieldHp : 1;
    monster.speciesId = classified.speciesId;
    monster.speciesName = species.name;
    monster.speciesNameZh = species.nameZh;
    monster.tier = classified.tier;
    monster.riskTier = classified.riskTier;
    monster.isBoss = species.isBoss;
    monster.radius = species.radius;
    monster.footRadius = this._monsterFootRadius(species.radius);
    monster.speed = species.speed * 0.65;
    monster.palette = species.palette;
    monster.maxHp = classified.maxHp;
    monster.maxShieldHp = classified.shieldHp;
    monster.shieldHp = Math.max(0, Math.round(classified.shieldHp * shieldShare));
    if (monster.habitat !== classified.habitat) {
      const home = this._pickHabitatPoint(classified.habitat, taskId);
      monster.habitat = classified.habitat;
      monster.homeX = home.x;
      monster.homeY = home.y;
      monster.wanderTarget = null;
      monster.path = [];
      monster.repathTimer = 0;
    }
  }

  // --------------------------------------------------------------------------
  // D4-A level of detail: individuals for what needs the owner's eye, one banner per project for the rest
  // --------------------------------------------------------------------------

  // Every monster that stands on the field: the wild ones and the real tasks drawn as individuals
  _fieldMonsters() {
    const out = [];
    for (const m of this.monsters.values()) {
      if (!m.aggregated) out.push(m);
    }
    return out;
  }

  // A project's flag colour: its own slot of the palette by name, the next free one when two names collide.
  // Assigned once and kept, so a banner never changes colour while the view is open.
  _projectColor(projectId) {
    const key = String(projectId || 'guild');
    const known = this._projectColors.get(key);
    if (known) return known;
    const n = PROJECT_BANNER_COLORS.length;
    const taken = new Set(this._projectColors.values());
    let idx = hashString(`${key}#banner`) % n;
    for (let probe = 0; probe < n && taken.has(PROJECT_BANNER_COLORS[idx]); probe += 1) idx = (idx + 1) % n;
    const color = PROJECT_BANNER_COLORS[idx];
    this._projectColors.set(key, color);
    return color;
  }

  // Why this real task is drawn as a monster of its own (D4-A), or null when its project's banner counts it:
  //   decision - it waits on the owner (its own state, or an ask on it)
  //   cursed   - CI / review failed          enraged - stalled or blocked
  //   c3       - high-risk task               lead    - the task its project's adventurer works on
  _lodReason(m) {
    if (m.askPending || m.awaitingDecision) return 'decision';
    if (m.affixes.includes('cursed')) return 'cursed';
    if (m.affixes.includes('enraged')) return 'enraged';
    if (m.riskTier === 'C3') return 'c3';
    if (this.demo.active || this._projectLeadTaskIds.get(m.projectId) === m.taskId) return 'lead';
    return null;
  }

  // Where banners may stand around a habitat: rings of slots on walkable ground, clear of every station, nearest
  // ring first and each ring from its top, left and right in turn. Worked out once per habitat and world.
  _bannerSlots(habitatId) {
    const cached = this._bannerSlotCache.get(habitatId);
    if (cached) return cached;
    const hab = this._habitat(habitatId);
    const cx = Number.isFinite(hab?.cx) ? hab.cx : (Number(hab?.x) || 0) + (Number(hab?.w) || 0) * 0.5;
    const cy = Number.isFinite(hab?.cy) ? hab.cy : (Number(hab?.y) || 0) + (Number(hab?.h) || 0) * 0.5;
    const baseR = Number(hab?.radius) > 0 ? hab.radius : Math.max(60, Math.min(Number(hab?.w) || 200, Number(hab?.h) || 200) * 0.5);
    const clear = this._footClearance();
    const stations = Object.values(this.world?.stations || {});
    const slots = [];
    for (let ring = 0; ring < BANNER_RING_COUNT; ring += 1) {
      const r = baseR * 0.9 + ring * BANNER_RING_STEP_PX;
      const n = Math.max(6, Math.floor((Math.PI * 2 * r) / BANNER_SLOT_GAP_PX));
      for (let i = 0; i < n; i += 1) {
        // top of the ring first, then alternately right and left of it
        const side = i % 2 === 0 ? 1 : -1;
        const ang = -Math.PI / 2 + side * Math.ceil(i / 2) * ((Math.PI * 2) / n);
        const x = Math.round(cx + Math.cos(ang) * r);
        const y = Math.round(cy + Math.sin(ang) * r * 0.82);
        if (!canStandAt(this.world, x, y, clear)) continue;
        // The painted bridges are walkable, but their narrow decks must stay clear of flags.
        if (this.world.source === 'walkmask_json' && (
          (x >= 1260 && x <= 1410 && y >= 434 && y <= 566)
          || (x >= 1420 && x <= 1670 && y >= 574 && y <= 705)
          || (x >= 580 && x <= 1100 && y >= 426 && y <= 686)
        )) continue;
        if (stations.some((st) => Math.hypot(st.x - x, st.y - y) < BANNER_STATION_CLEARANCE_PX)) continue;
        slots.push({ x, y });
      }
    }
    if (slots.length === 0) {
      slots.push(findNearestWalkablePoint(this.world, cx, cy, clear) || { x: cx, y: cy });
    }
    this._bannerSlotCache.set(habitatId, slots);
    return slots;
  }

  // The first slot of the habitat no other banner stands on or near. With every slot crowded the banner takes the
  // slot farthest from all the others, so two banners never stand on one spot while a free slot is left.
  _pickBannerSlot(habitatId) {
    const slots = this._bannerSlots(habitatId);
    const planted = [...this.banners.values()];
    let best = slots[0];
    let bestGap = -1;
    for (let i = 0; i < slots.length; i += 1) {
      const sl = slots[i];
      let gap = Infinity;
      for (const b of planted) gap = Math.min(gap, Math.hypot(b.x - sl.x, b.y - sl.y));
      if (gap >= BANNER_SLOT_GAP_PX) return sl;
      if (gap > bestGap) {
        bestGap = gap;
        best = sl;
      }
    }
    return best;
  }

  // Decide, for every real task, whether it stands on the field or is counted on its project's banner, and bring
  // the banners in line. Runs after every task sync and whenever the pending asks change. A task that leaves a
  // banner simply stands where it has stood all along (no scroll, no teleport): it was only not drawn.
  _refreshLod() {
    const groups = new Map();
    for (const m of this.monsters.values()) {
      if (m.track !== 'real' || !m.alive) continue;
      m.lodReason = this._lodReason(m);
      m.aggregated = m.lodReason === null;
      if (!m.aggregated) continue;
      const key = m.projectId;
      let members = groups.get(key);
      if (!members) {
        members = [];
        groups.set(key, members);
      }
      members.push(m);
    }

    for (const key of [...this.banners.keys()]) {
      if (!groups.has(key)) this.banners.delete(key);
    }
    for (const key of [...groups.keys()].sort()) {
      const members = groups.get(key);
      // Stable tie-break even if the feed changes order. Replant only when the winning habitat changes.
      const counts = new Map();
      for (const m of members) counts.set(m.habitat, (counts.get(m.habitat) || 0) + 1);
      const [habitat] = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a) || a.localeCompare(b));
      let banner = this.banners.get(key);
      if (banner?.habitat !== habitat) {
        this.banners.delete(key);
        const slot = this._pickBannerSlot(habitat);
        banner = {
          id: `banner_${key}`,
          kind: 'banner',
          projectId: key,
          habitat,
          x: slot.x,
          y: slot.y,
          color: this._projectColor(key),
          count: 0,
          sealedCount: 0,
          tasks: [],
        };
        this.banners.set(key, banner);
      }
      members.sort((a, b) => (STAGE_RANK[b.stage] || 1) - (STAGE_RANK[a.stage] || 1) || String(a.taskId).localeCompare(String(b.taskId)));
      banner.count = members.length;
      banner.sealedCount = members.filter((m) => m.affixes.includes('sealed')).length;
      banner.tasks = members.map((m) => ({
        taskId: m.taskId,
        title: m.title,
        tier: m.tier,
        riskTier: m.riskTier,
        stage: m.stage,
        stageIndex: m.stageIndex,
        sealed: m.affixes.includes('sealed'),
      }));
    }
  }

  // How the open real tasks are shown right now
  getLodSummary() {
    const reasons = { decision: 0, cursed: 0, enraged: 0, c3: 0, lead: 0 };
    let realTasks = 0;
    let aggregated = 0;
    for (const m of this.monsters.values()) {
      if (m.track !== 'real' || !m.alive) continue;
      realTasks += 1;
      if (m.aggregated) aggregated += 1;
      else if (m.lodReason && Object.prototype.hasOwnProperty.call(reasons, m.lodReason)) reasons[m.lodReason] += 1;
    }
    return { realTasks, individuals: realTasks - aggregated, aggregated, banners: this.banners.size, reasons };
  }

  // --------------------------------------------------------------------------
  // Blocked asks: what waits on the owner, shown at the Emergency Bounty Beacon
  // --------------------------------------------------------------------------

  // Replace the pending asks wholesale. Takes effect at once: an answered ask clears its seal icons and lets its
  // adventurer go in the same frame, without waiting for the next task feed.
  setPendingAsks({ loaded = true, count = 0, projectIds = [], taskIds = [] } = {}) {
    const clean = (list) => new Set([...(list || [])].map((v) => String(v ?? '').trim()).filter(Boolean));
    this.pendingAsks = {
      loaded: Boolean(loaded),
      count: Math.max(0, Math.floor(Number(count) || 0)),
      projectIds: clean(projectIds),
      taskIds: clean(taskIds),
    };
    this._applyPendingAsks(false);
    // A task an ask has just landed on steps out of its banner at once; an answered one may go back
    this._refreshLod();
  }

  // An adventurer whose project waits on the owner stands by the beacon unless it is in a fight (or collecting a
  // reward); when the ask is answered it goes back to the mission the task feed gave it. syncTasks rewrites
  // hero.state on every feed tick, so the override is re-derived here each time, never set from outside.
  _applyPendingAsks(fromSync) {
    const asks = this.pendingAsks;
    // The demo stages its own cast under the real project names: nobody leaves it for the beacon
    const staged = Boolean(this.demo.active);
    for (const [projectId, hero] of this.heroes.entries()) {
      if (fromSync) hero.missionState = hero.state;
      const waits = !staged && asks.projectIds.has(projectId);
      hero.awaitingAsk = waits;
      if (this.controlledId === projectId) continue;
      const mission = hero.missionState || 'lounge_idle';
      if (waits && mission !== 'fighting' && mission !== 'claim_reward' && mission !== 'possessed') {
        hero.state = 'await_decision';
      } else if (hero.state === 'await_decision') {
        hero.state = mission === 'possessed' ? 'lounge_idle' : mission;
      }
    }
    for (const m of this.monsters.values()) {
      if (m.track !== 'real') continue;
      m.askPending = asks.loaded ? asks.taskIds.has(String(m.taskId)) : Boolean(m.awaitingDecision);
    }
  }

  // The Guild Master stamps the seal on an answered ask: a cast pose and the four-frame seal, in front of the
  // Guild Master when it stands by the beacon, on the beacon's forecourt otherwise (so the stamp is on screen
  // whether the camera follows the Guild Master or was sent to the beacon).
  playSealStamp() {
    const beacon = this._station('emergency_beacon');
    const p = this.player;
    const near = Math.hypot(p.x - beacon.x, p.y - beacon.y) <= SEAL_STAMP_NEAR_PX;
    if (near && Math.abs(beacon.x - p.x) > 4) p.facing = beacon.x >= p.x ? 1 : -1;
    // Far enough ahead that the seal (96 px wide) lands beside the Guild Master, not over the cast pose
    const at = near
      ? { x: p.x + (p.facing === -1 ? -1 : 1) * SEAL_STAMP_REACH_PX, y: p.y - 24 }
      : { x: beacon.standX, y: beacon.standY - 24 };
    if (this.controlledId === 'player' || near) {
      p.pose = 'cast';
      this._sealCastTimer = SEAL_STAMP_DURATION_SEC;
    }
    this.skillEngine.emitVfx({ type: 'seal_stamp', x: at.x, y: at.y, durationSec: SEAL_STAMP_DURATION_SEC });
    this.skillEngine.emitSfx({ type: 'seal_stamp', x: at.x, y: at.y });
    return { x: at.x, y: at.y, near, durationSec: SEAL_STAMP_DURATION_SEC };
  }

  syncTasks(tasks = [], senseData = null, rpgState = null) {
    // 1. Hydrate persisted RPG state (player profile, adventurer levels/paperdolls, bestiary)
    if (rpgState && typeof rpgState === 'object') {
      if (Array.isArray(rpgState.classifications)) {
        this.setTaskClassifications(rpgState.classifications);
      }
      if (rpgState.player) {
        const p = rpgState.player;
        if (Number.isFinite(Number(p.crystals))) this.player.crystals = Math.max(this.player.crystals, Number(p.crystals));
        if (Number.isFinite(Number(p.gold))) this.player.gold = Math.max(this.player.gold, Number(p.gold));
        if (Number.isFinite(Number(p.totalXp ?? p.total_xp)) && Number(p.totalXp ?? p.total_xp) > this.player.totalXp) {
          this._grantXp(this.player, Number(p.totalXp ?? p.total_xp) - this.player.totalXp, false);
        }
        if (p.paperdoll) {
          this.player.paperdoll = normalizePaperdoll(p.paperdoll, this.player.paperdoll);
        }
        if (p.loadout && typeof p.loadout === 'object') {
          for (const [slot, sid] of Object.entries(p.loadout)) {
            this.setPlayerLoadout(slot, sid);
          }
        }
      }
      if (Array.isArray(rpgState.adventurers)) {
        for (let i = 0; i < rpgState.adventurers.length; i += 1) {
          const adv = rpgState.adventurers[i];
          const pid = adv.projectId || adv.project || adv.id;
          if (pid) this._ensureHero(pid, adv);
        }
      }
      if (rpgState.bestiary && typeof rpgState.bestiary === 'object') {
        for (const [sp, count] of Object.entries(rpgState.bestiary)) {
          this.bestiaryKills[sp] = Math.max(this.bestiaryKills[sp] || 0, Number(count) || 0);
        }
      }
    }

    const list = Array.isArray(tasks) ? tasks : [];
    const seenTaskIds = new Set();
    const activeProjectTask = new Map(); // projectId -> highest-priority task
    let stagingCount = 0;
    let stagingBlocked = false;
    let stagingTitle = '';

    // 2. Process every real task
    for (let i = 0; i < list.length; i += 1) {
      const task = list[i];
      if (!task || typeof task !== 'object') continue;
      const taskId = String(task.id ?? `task_${i}`);
      const projectId = String(task.project || 'guild').trim() || 'guild';
      seenTaskIds.add(taskId);

      const hero = this._ensureHero(projectId);
      const stage = deriveTaskStage(task, senseData);
      const classified = this._classifyTask(task, taskId, stage, senseData);

      // Handle Ship / Closed task lifecycle completion
      if (stage === 'ship') {
        this._handleRealTaskShip(task, taskId, hero, classified);
        continue;
      }

      // Track live SRE deploy staging for the docked Airship
      if (classified.deployStaging) {
        stagingCount += 1;
        if (!stagingTitle) {
          stagingTitle = String(task.title || taskId);
        }
        const taskStateLower = String(task.state || '').trim().toLowerCase();
        if (
          taskStateLower === 'blocked' ||
          taskStateLower === 'decision' ||
          classified.affixes.includes('cursed')
        ) {
          stagingBlocked = true;
        }
      }

      // Ensure PR monster exists for this open task
      let monsterId = this.realTaskToMonsterId.get(taskId);
      let monster = monsterId ? this.monsters.get(monsterId) : null;

      if (!monster || !monster.alive) {
        const spawn = this._pickHabitatPoint(classified.habitat, taskId);
        monsterId = `pr_${taskId}`;
        monster = {
          id: monsterId,
          track: 'real',
          taskId,
          projectId,
          title: String(task.title || taskId),
          speciesId: classified.speciesId,
          speciesName: classified.species.name,
          speciesNameZh: classified.species.nameZh,
          tier: classified.tier,
          riskTier: classified.riskTier,
          habitat: classified.habitat,
          isBoss: classified.species.isBoss,
          isMimic: false,
          x: spawn.x,
          y: spawn.y,
          homeX: spawn.x,
          homeY: spawn.y,
          radius: classified.species.radius,
          footRadius: this._monsterFootRadius(classified.species.radius),
          speed: classified.species.speed * 0.65,
          facing: -1,
          alive: true,
          hp: this._stageHp(classified.maxHp, classified.stageHpRatio),
          maxHp: classified.maxHp,
          shieldHp: classified.shieldHp,
          maxShieldHp: classified.shieldHp,
          shieldRegenTimer: 0,
          xpReward: classified.xpReward,
          goldReward: classified.goldReward,
          crystalReward: classified.crystalReward,
          affixes: [...classified.affixes],
          awaitingDecision: classified.awaitingDecision,
          stage,
          stageIndex: classified.stageIndex,
          stageHpRatio: classified.stageHpRatio,
          classifiedBy: classified.fromServer ? 'server' : 'local',
          deployStaging: classified.deployStaging,
          deployed: classified.deployed,
          bossMark: this.bossMarkedTaskIds.has(taskId) ? { bonusPct: ASSIST_MARK_BONUS_PCT, active: true } : null,
          aggregated: false,
          lodReason: null,
          stunTimer: 0,
          wanderTimer: 2.0,
          wanderTarget: null,
          returningHome: false,
          path: [],
          repathTimer: 0,
          palette: classified.species.palette,
        };
        this.monsters.set(monsterId, monster);
        this.realTaskToMonsterId.set(taskId, monsterId);

        // Demon Overlord splits task -> fly glowing Bounty Scroll to Guild Board!
        const overlord = this.npcs.find((n) => n.role === 'overlord');
        if (overlord) overlord.castingTimer = 0.9;
        this._spawnBountyScroll(taskId, projectId, monster.title, classified.tier);
      } else {
        // Update existing real monster stage & detect affix transitions!
        const wasSealed = monster.affixes.includes('sealed');
        const nowSealed = classified.affixes.includes('sealed');
        const wasCursed = monster.affixes.includes('cursed');
        const nowCursed = classified.affixes.includes('cursed');

        // Identity and rewards only ever move towards the server's record: a monster that already carries it
        // keeps it through a sync that has none (it never flips back to the local guess).
        if (classified.fromServer || monster.classifiedBy !== 'server') {
          if (classified.speciesId !== monster.speciesId || classified.tier !== monster.tier || classified.habitat !== monster.habitat) {
            this._reclassifyMonster(monster, classified, taskId);
          }
          monster.xpReward = classified.xpReward;
          monster.goldReward = classified.goldReward;
          monster.crystalReward = classified.crystalReward;
          monster.classifiedBy = classified.fromServer ? 'server' : 'local';
        }
        monster.stage = stage;
        monster.stageIndex = classified.stageIndex;
        monster.stageHpRatio = classified.stageHpRatio;
        // D2-A: the health bar is the stage progress the server reports, whatever was thrown at the boss
        monster.hp = this._stageHp(monster.maxHp, classified.stageHpRatio);
        monster.title = String(task.title || monster.title);
        monster.affixes = [...classified.affixes];
        monster.awaitingDecision = classified.awaitingDecision;
        monster.deployStaging = classified.deployStaging;
        monster.deployed = classified.deployed;

        // Barrier shatter VFX when --after dependency clears!
        if (wasSealed && !nowSealed) {
          this.skillEngine.emitVfx({
            type: 'shield_shatter',
            kind: 'seal_break',
            x: monster.x,
            y: monster.y,
            radius: monster.radius + 16,
            color: '#a855f7',
            durationSec: 0.6,
          });
          this.skillEngine.emitSfx({ type: 'seal_shatter', x: monster.x, y: monster.y });
        }

        // Cursed alert when CI/test fails -> monster regains cursed barrier & hero must return!
        if (!wasCursed && nowCursed) {
          monster.shieldHp = Math.max(monster.shieldHp, Math.round(monster.maxShieldHp * 0.5));
          this.skillEngine.emitVfx({
            type: 'ground_ring',
            phase: 'cursed',
            x: monster.x,
            y: monster.y,
            radius: monster.radius + 22,
            color: '#ef4444',
            durationSec: 0.65,
          });
          this.skillEngine.emitSfx({ type: 'cursed_alert', x: monster.x, y: monster.y });
        }
      }

      // Track the project's lead task: furthest stage first, then the more urgent priority (lower number), then
      // feed order. Its adventurer works on it, and it is always drawn as a monster of its own (D4-A rule 4).
      const prev = activeProjectTask.get(projectId);
      const curRank = STAGE_RANK[stage] || 1;
      const rawPrio = Number(task.priority);
      const prio = Number.isFinite(rawPrio) ? rawPrio : Infinity;
      if (!prev || curRank > prev.rank || (curRank === prev.rank && prio < prev.prio)) {
        activeProjectTask.set(projectId, { task, taskId, stage, monster, classified, rank: curRank, prio });
      }
    }
    this._projectLeadTaskIds = new Map([...activeProjectTask].map(([pid, a]) => [pid, a.taskId]));

    // Update Airship pre-launch deploy staging state (preserving active departure animation!)
    if (this.airship.state !== 'departing') {
      if (stagingCount > 0) {
        this.airship.state = 'staging';
        this.airship.stagingCount = stagingCount;
        this.airship.stagingBlocked = stagingBlocked;
        this.airship.stagingTitle = stagingTitle;
      } else {
        this.airship.state = 'docked';
        this.airship.stagingCount = 0;
        this.airship.stagingBlocked = false;
        this.airship.stagingTitle = '';
      }
    } else {
      this.airship.stagingCount = stagingCount;
      this.airship.stagingBlocked = stagingBlocked;
      this.airship.stagingTitle = stagingTitle;
    }

    // 3. Remove orphaned real PR monsters that disappeared from task feed
    for (const [taskId, monsterId] of this.realTaskToMonsterId.entries()) {
      if (!seenTaskIds.has(taskId)) {
        this.monsters.delete(monsterId);
        this.realTaskToMonsterId.delete(taskId);
      }
    }

    // 4. Assign each Project Hero's mission FSM state
    for (const [projectId, hero] of this.heroes.entries()) {
      if (this.controlledId === projectId) {
        hero.state = 'possessed';
        continue;
      }

      const assignment = activeProjectTask.get(projectId);
      if (!assignment) {
        if (hero.state !== 'claim_reward' || hero.celebrateTimer <= 0) {
          hero.assignedTaskId = null;
          hero.assignedMonsterId = null;
          hero.carryingChest = false;
          hero.state = 'lounge_idle';
        }
        continue;
      }

      const { taskId, stage, monster } = assignment;
      hero.assignedTaskId = taskId;
      hero.assignedMonsterId = monster.id;

      // Test failure / cursed affix forces hero to drop chest and march back out to finish monster!
      if (stage === 'test' && monster.affixes.includes('cursed')) {
        hero.carryingChest = false;
        hero.state = 'fighting';
      } else if (stage === 'plan') {
        hero.carryingChest = false;
        hero.state = 'grab_bounty';
      } else if (stage === 'dev') {
        hero.carryingChest = false;
        hero.state = 'fighting';
      } else if (stage === 'test') {
        hero.carryingChest = true;
        hero.state = 'carry_test';
      } else if (stage === 'review') {
        hero.carryingChest = true;
        hero.state = 'carry_review';
      } else if (stage === 'c3') {
        hero.carryingChest = true;
        hero.state = 'carry_c3';
      } else if (stage === 'deploy') {
        hero.carryingChest = true;
        hero.state = 'carry_deploy';
      }
    }

    // 5. Whoever waits on the owner stands by the beacon; every real monster learns whether an ask is pending
    this._applyPendingAsks(true);

    // 6. D4-A: who is drawn as a monster of its own, and which banners count the rest
    this._refreshLod();

    // Prune combat ring slots for dead/removed monsters
    const aliveIds = new Set();
    for (const m of this.monsters.values()) {
      if (m.alive) aliveIds.add(m.id);
    }
    this.ringAllocator.pruneMonsters(aliveIds);
  }

  // Sideways bow of a scroll's flight, towards the side the board is on. On the painted map this carries the
  // scroll out over the chasm east of the guild hall instead of across its roof and chimneys.
  _scrollBow(start, end) {
    const dx = end.x - start.x;
    const dist = Math.hypot(dx, end.y - start.y);
    return (dx < 0 ? -1 : 1) * Math.min(SCROLL_BOW_MAX_PX, dist * SCROLL_BOW_RATIO);
  }

  _placeBountyScroll(sc) {
    const t = Math.max(0, Math.min(1, sc.progress));
    const lift = Math.sin(t * Math.PI);
    sc.x = sc.startX + (sc.endX - sc.startX) * t + lift * (sc.bowX || 0);
    sc.y = sc.startY + (sc.endY - sc.startY) * t - lift * SCROLL_ARC_LIFT_PX;
  }

  // The overlord's gate to the guild's bounty board, both read from the current world
  _spawnBountyScroll(taskId, projectId, title, tier) {
    const start = this._station('citadel_gate');
    const end = this._station('bounty_board');
    this.bountyScrolls.push({
      id: this._nextId('scroll'),
      taskId,
      projectId,
      title,
      tier,
      startX: start.x,
      startY: start.y,
      endX: end.x,
      endY: end.y,
      bowX: this._scrollBow(start, end),
      x: start.x,
      y: start.y,
      progress: 0,
      durationSec: 1.35,
    });
    this.skillEngine.emitSfx({ type: 'bounty_scroll', x: start.x, y: start.y });
  }

  _handleRealTaskShip(task, taskId, hero, classified) {
    if (this.completedTaskIds.has(taskId)) return;
    this.completedTaskIds.add(taskId);
    this.stats.tasksShipped += 1;

    // Defeat the real PR monster (ONLY legal way a real PR monster dies!)
    const monsterId = this.realTaskToMonsterId.get(taskId);
    const monster = monsterId ? this.monsters.get(monsterId) : null;
    // D5-A: only a shield the Guild Master broke earns the assist bonus
    const hasAssistMark = this.bossMarkedTaskIds.has(taskId);

    if (monster) {
      monster.hp = 0;
      monster.shieldHp = 0;
      monster.alive = false;
      this.skillEngine.emitVfx({
        type: 'ground_ring',
        phase: 'ship_defeat',
        x: monster.x,
        y: monster.y,
        radius: monster.radius + 26,
        color: '#eab308',
        durationSec: 0.7,
      });
      this.monsters.delete(monsterId);
      this.realTaskToMonsterId.delete(taskId);
    }

    // Calculate XP & Gold (+15% bonus if player stamped boss_mark!)
    const bonusMult = hasAssistMark ? 1 + ASSIST_MARK_BONUS_PCT / 100 : 1.0;
    const xpAward = Math.round(classified.xpReward * bonusMult);
    const goldAward = Math.round(classified.goldReward * bonusMult);

    this.player.gold += goldAward;
    this._grantXp(hero, xpAward, true);
    this._grantXp(this.player, Math.round(xpAward * 0.35), true);

    hero.carryingChest = false;
    hero.assignedTaskId = null;
    hero.assignedMonsterId = null;
    hero.state = 'claim_reward';
    hero.celebrateTimer = 2.6;

    // Emit reward burst at Guild Reward Counter
    const counter = this._station('reward_counter');
    this.skillEngine.emitVfx({
      type: 'ground_ring',
      phase: 'reward_burst',
      x: counter.x,
      y: counter.y,
      radius: 48,
      color: '#eab308',
      accent: '#22d3ee',
      durationSec: 0.85,
    });
    this.skillEngine.emitSfx({ type: 'ship_reward', x: counter.x, y: counter.y });

    // Launch Airship departure for deployed tasks!
    if (classified.deployed) {
      this.airship.state = 'departing';
      this.airship.timer = AIRSHIP_DEPART_SEC;
      this.airship.taskTitle = String(task.title || taskId);
      this.skillEngine.emitSfx({ type: 'airship_depart', x: this.airship.x, y: this.airship.y });
    }

    if (this.callbacks.onShipReward) {
      this.callbacks.onShipReward({
        taskId,
        projectId: hero.projectId,
        xpAward,
        goldAward,
        assistBonusApplied: hasAssistMark,
        deployed: classified.deployed,
        heroLevel: hero.level,
      });
    }
  }

  // ==========================================================================
  // Dual-Track Combat Hit Resolution (Strict Real-PR Safety Guarantee!)
  // ==========================================================================

  // A skill's boss_mark effect landed. On a wild monster the mark is only a mark. On a real PR boss it changes
  // nothing (D5-A): that mark is earned by breaking the shield and by nothing else, so the boss shows the mark it
  // has earned or none, whatever the skill engine wrote on it.
  _stampBossMark(target, mark) {
    if (!target) return;
    if (target.track === 'real') {
      target.bossMark = this.bossMarkedTaskIds.has(target.taskId)
        ? { bonusPct: ASSIST_MARK_BONUS_PCT, active: true }
        : null;
      return;
    }
    target.bossMark = {
      bonusPct: Number(mark?.bonusPct) || ASSIST_MARK_BONUS_PCT,
      remainingSec: Number(mark?.durationSec) || 15,
      active: true,
    };
  }

  // The Guild Master broke this real PR boss's shield: the +15% Ship assist mark, once per task
  _grantAssistMark(target) {
    target.bossMark = { bonusPct: ASSIST_MARK_BONUS_PCT, active: true };
    if (!target.taskId || this.bossMarkedTaskIds.has(target.taskId)) return;
    this.bossMarkedTaskIds.add(target.taskId);
    this.stats.bossMarksStamped += 1;
    if (this.callbacks.onBossMark) {
      this.callbacks.onBossMark({
        taskId: target.taskId,
        monsterId: target.id,
        bonusPct: ASSIST_MARK_BONUS_PCT,
      });
    }
  }

  // Health of a real PR boss: the share of the six stage segments still standing. Never 0 while the task is open.
  _stageHp(maxHp, stageHpRatio) {
    const ratio = Number.isFinite(stageHpRatio) ? Math.max(0, Math.min(1, stageHpRatio)) : 1;
    return Math.max(1, Math.round((Number(maxHp) || 1) * ratio));
  }

  _handleSkillHit(target, payload) {
    if (!target || !target.alive) {
      return { appliedHpDamage: 0, appliedShieldDamage: 0, shieldBroken: false, blocked: false };
    }

    const isPlayerHit = Boolean(payload.isPlayer);

    // 1. Real PR Monsters: strict safety guarantee!
    if (target.track === 'real') {
      // Blocked dependency ('sealed') makes monster invulnerable to autonomous heroes
      if (!isPlayerHit && target.affixes.includes('sealed')) {
        return { appliedHpDamage: 0, appliedShieldDamage: 0, shieldBroken: false, blocked: true };
      }

      // D2-A: only the shield takes the hit. Health is the task's real stage progress: nothing a hero or the
      // Guild Master throws at the boss moves it, so it can neither be faked down to 1 nor ever reach 0.
      const hadShield = target.shieldHp > 0;
      let appliedShield = 0;
      if (hadShield && payload.shieldDamage > 0) {
        const floor = isPlayerHit ? 0 : Math.min(target.shieldHp, Math.round(target.maxShieldHp * HERO_SHIELD_FLOOR_RATIO));
        appliedShield = Math.max(0, Math.min(target.shieldHp - floor, payload.shieldDamage));
        target.shieldHp -= appliedShield;
      }
      const shieldBroken = hadShield && target.shieldHp <= 0;
      if (shieldBroken) {
        this.stats.shieldsBroken += 1;
      }
      target.shieldRegenTimer = SHIELD_REGEN_DELAY_SEC; // a shield under attack does not grow back
      target.alive = true;

      if (isPlayerHit) {
        this._registerPlayerComboHit();
        // D5-A: the hit that breaks the shield earns the +15% Ship assist mark; no other hit does
        if (shieldBroken) this._grantAssistMark(target);
      }

      return {
        appliedHpDamage: 0,
        appliedShieldDamage: appliedShield,
        shieldBroken,
        blocked: false,
      };
    }

    // 2. Wild Monsters & Golden Treasure Mimics: fully killable for crystals/gold/XP!
    const hadShield = target.shieldHp > 0;
    let appliedShield = 0;
    if (hadShield && payload.shieldDamage > 0) {
      appliedShield = Math.min(target.shieldHp, payload.shieldDamage);
      target.shieldHp = Math.max(0, target.shieldHp - appliedShield);
    }
    const shieldBroken = hadShield && target.shieldHp <= 0;
    if (shieldBroken) {
      this.stats.shieldsBroken += 1;
    }

    const hpMult = target.shieldHp > 0 ? 0.55 : 1.0;
    const appliedHp = Math.max(1, Math.round(payload.hpDamage * hpMult));
    target.hp = Math.max(0, target.hp - appliedHp);

    if (isPlayerHit) {
      this._registerPlayerComboHit();
    }

    if (target.hp <= 0) {
      this._handleWildMonsterDeath(target);
    }

    return {
      appliedHpDamage: appliedHp,
      appliedShieldDamage: appliedShield,
      shieldBroken,
      blocked: false,
    };
  }

  _registerPlayerComboHit() {
    this.combo.count += 1;
    if (this.combo.count > this.combo.maxCombo) {
      this.combo.maxCombo = this.combo.count;
    }
    this.combo.timer = COMBO_WINDOW_SEC;
  }

  _handleWildMonsterDeath(monster) {
    if (!monster.alive) return;
    monster.alive = false;
    monster.hp = 0;

    this.stats.wildKills += 1;
    if (monster.isMimic) this.stats.mimicKills += 1;
    this.bestiaryKills[monster.speciesId] = (this.bestiaryKills[monster.speciesId] || 0) + 1;

    this.player.crystals += monster.crystalReward;
    this.player.gold += monster.goldReward;
    // Wild XP is the guild master's, whoever is being steered: the backend ledger credits `player` for every
    // wild kill, and XP parked on a possessed hero would vanish on the next reload.
    this._grantXp(this.player, monster.xpReward, true);

    this.skillEngine.emitVfx({
      type: 'ground_ring',
      phase: monster.isMimic ? 'mimic_jackpot' : 'wild_defeat',
      x: monster.x,
      y: monster.y,
      radius: monster.radius + 20,
      color: monster.isMimic ? '#eab308' : '#22d3ee',
      durationSec: 0.55,
    });
    this.skillEngine.emitSfx({
      type: monster.isMimic ? 'mimic_kill' : 'wild_kill',
      x: monster.x,
      y: monster.y,
    });

    if (this.callbacks.onWildKill) {
      this.callbacks.onWildKill({
        monsterId: monster.id,
        speciesId: monster.speciesId,
        tier: monster.tier,
        isMimic: monster.isMimic,
        crystals: monster.crystalReward,
        gold: monster.goldReward,
        xp: monster.xpReward,
      });
    }

    this.monsters.delete(monster.id);
    this._wildRespawnTimer = Math.min(this._wildRespawnTimer || WILD_RESPAWN_DELAY_SEC, WILD_RESPAWN_DELAY_SEC);
  }

  // ==========================================================================
  // Playable Controls: WASD/Click, 3-Hit Primary Combo, Q/W/E/R/Space, Possess, F
  // ==========================================================================

  projectLeadTask(projectId) {
    return this._projectLeadTaskIds.get(projectId);
  }

  getControlledActor() {
    if (this.controlledId !== 'player') {
      const hero = this.heroes.get(this.controlledId);
      if (hero) return hero;
    }
    return this.player;
  }

  possessHero(targetId = 'player') {
    const prev = this.getControlledActor();
    if (prev.kind === 'hero') {
      prev.isPlayer = false;
      prev.state = 'lounge_idle';
    }

    if (!targetId || targetId === 'player') {
      this.controlledId = 'player';
      this.player.isPlayer = true;
      return { ok: true, controlledId: 'player', actor: this.player };
    }

    const key = String(targetId);
    const hero = this.heroes.get(key);
    if (!hero) {
      return { ok: false, reason: 'hero_not_found', controlledId: this.controlledId };
    }

    this.controlledId = key;
    hero.isPlayer = true;
    hero.state = 'possessed';
    hero.path = [];
    hero.navGoal = null;
    hero.errand = null;
    hero.engaged = false;
    this.playerInput.clickTarget = null;
    return { ok: true, controlledId: key, actor: hero };
  }

  setPlayerInput(input = {}) {
    if (!input || typeof input !== 'object') return;
    if (Number.isFinite(input.moveX)) this.playerInput.moveX = Math.max(-1, Math.min(1, Number(input.moveX)));
    if (Number.isFinite(input.moveY)) this.playerInput.moveY = Math.max(-1, Math.min(1, Number(input.moveY)));
    if (Number.isFinite(input.aimX)) this.playerInput.aimX = Number(input.aimX);
    if (Number.isFinite(input.aimY)) this.playerInput.aimY = Number(input.aimY);

    if (input.clickTarget === null) {
      this.playerInput.clickTarget = null;
      this.getControlledActor().path = [];
    } else if (input.clickTarget && Number.isFinite(input.clickTarget.x) && Number.isFinite(input.clickTarget.y)) {
      const actor = this.getControlledActor();
      this.playerInput.clickTarget = { x: Number(input.clickTarget.x), y: Number(input.clickTarget.y) };
      actor.path = findPath(this.world, { x: actor.x, y: actor.y }, this.playerInput.clickTarget, {
        clearance: actor.footRadius,
      });
    }

    if (Math.abs(this.playerInput.moveX) > 0.05 || Math.abs(this.playerInput.moveY) > 0.05) {
      this.playerInput.clickTarget = null;
      this.getControlledActor().path = [];
    }
  }

  triggerPrimaryAttack() {
    const actor = this.getControlledActor();
    const step = (this.combo.primaryStep % 3) + 1;
    this.combo.primaryStep = step;
    this.combo.primaryResetTimer = PRIMARY_COMBO_RESET_SEC;
    const comboMult = step === 3 ? 1.45 : step === 2 ? 1.15 : 1.0;

    const skillId = actor.loadout?.primary || 'neon_slash_combo';
    const res = this.skillEngine.castSkill(actor, skillId, {
      world: this.world,
      enemies: this._fieldMonsters(),
      allies: [this.player, ...this.heroes.values()],
      aimX: this.playerInput.aimX,
      aimY: this.playerInput.aimY,
      comboMult,
      isPlayer: true,
    });
    if (res.ok) actor.pose = 'attack';
    return { ...res, comboStep: step, comboMult };
  }

  castSlot(slot) {
    const actor = this.getControlledActor();
    const skillId = actor.loadout?.[slot];
    if (!skillId) {
      return { ok: false, reason: 'empty_slot', slot, hits: 0 };
    }
    const res = this.skillEngine.castSkill(actor, skillId, {
      world: this.world,
      enemies: this._fieldMonsters(),
      allies: [this.player, ...this.heroes.values()],
      aimX: this.playerInput.aimX,
      aimY: this.playerInput.aimY,
      comboMult: 1 + Math.min(0.5, this.combo.count * 0.03),
      isPlayer: true,
    });
    if (res.ok) actor.pose = 'cast';
    return { ...res, slot };
  }

  interactNearest(maxRadius = 118) {
    const actor = this.getControlledActor();
    let best = null;
    let bestDist = maxRadius;

    // 1. Check nearby PR monsters (highest priority for inspecting tasks!)
    for (const m of this.monsters.values()) {
      if (!m.alive || m.aggregated) continue;
      const dist = Math.hypot(m.x - actor.x, m.y - actor.y) - m.radius;
      if (dist <= bestDist) {
        bestDist = dist;
        best = {
          kind: 'monster',
          track: m.track,
          id: m.id,
          taskId: m.taskId,
          projectId: m.projectId,
          title: m.title,
          speciesId: m.speciesId,
          tier: m.tier,
          stage: m.stage,
          affixes: [...m.affixes],
          awaitingDecision: Boolean(m.awaitingDecision),
          hp: m.hp,
          maxHp: m.maxHp,
          shieldHp: m.shieldHp,
          bossMarked: Boolean(m.bossMark),
          distance: Math.max(0, dist),
        };
      }
    }

    // Only talk at arm's length so the queue at the beacon leaves the station within reach of E.
    for (const hero of this.heroes.values()) {
      if (hero === actor || hero.alive === false) continue;
      const dist = Math.hypot(hero.x - actor.x, hero.y - actor.y);
      if (dist <= Math.min(bestDist, 48)) {
        bestDist = dist;
        best = { kind: 'hero', projectId: hero.projectId, distance: Math.max(0, dist) };
      }
    }

    // A project banner
    for (const b of this.banners.values()) {
      const dist = Math.hypot(b.x - actor.x, b.y - actor.y) - 20;
      if (dist <= bestDist) {
        bestDist = dist;
        best = {
          kind: 'banner',
          id: b.id,
          projectId: b.projectId,
          habitat: b.habitat,
          count: b.count,
          distance: Math.max(0, dist),
        };
      }
    }

    // 2. Check the stations of the current world (canonical ids only: a painted world also carries two aliases)
    const worldStations = this.world?.stations || {};
    const stationIds = Array.isArray(this.world?.stationIds) && this.world.stationIds.length > 0
      ? this.world.stationIds
      : Object.keys(worldStations);
    for (let i = 0; i < stationIds.length; i += 1) {
      const station = worldStations[stationIds[i]];
      if (!station) continue;
      const dist = Math.hypot(station.x - actor.x, station.y - actor.y);
      if (dist <= Math.min(maxRadius, station.interactRadius) && dist < bestDist) {
        bestDist = dist;
        best = {
          kind: 'station',
          id: station.id,
          stationId: station.id,
          name: station.name,
          nameZh: station.nameZh,
          role: station.role,
          zone: station.zone,
          distance: dist,
        };
      }
    }

    const payload = best || {
      kind: 'none',
      zone: getZoneAt(this.world, actor.x, actor.y)?.id || null,
      distance: Infinity,
    };

    if (this.callbacks.onInteract) {
      this.callbacks.onInteract(payload);
    }
    return payload;
  }

  // ==========================================================================
  // Built-In Interactive Demo Scenario (6 Choreographed Phases)
  // ==========================================================================

  startDemoScenario() {
    this.demo.active = true;
    this.demo.phase = 0;
    this.demo.phaseName = 'citadel_split';
    this.demo.elapsedSec = 0;
    this.demo.completed = false;

    // Reset demo task IDs so repeated demo runs trigger fresh level-up & ship bursts
    for (const id of ['demo_c1', 'demo_c2', 'demo_c3']) {
      this.completedTaskIds.delete(id);
      this.bossMarkedTaskIds.delete(id);
    }

    // Phase 1 immediately: Demon Overlord splits C1 Slime, C2 Sealed Sentinel, C3 Magitech Dragon
    this._applyDemoPhase(1);
    return { active: true, phase: this.demo.phase, phaseName: this.demo.phaseName };
  }

  stopDemoScenario() {
    this.demo.active = false;
    this.demo.phaseName = 'stopped';
  }

  _applyDemoPhase(phaseNum) {
    this.demo.phase = phaseNum;

    if (phaseNum === 1) {
      this.demo.phaseName = 'citadel_split';
      this.syncTasks([
        { id: 'demo_c1', project: 'alpha', title: 'C1 UI Polish', state: 'ready', risk_tier: 'C1', stage: 'plan', speciesId: 'crystal_slime' },
        { id: 'demo_c2', project: 'beta', title: 'C2 Core Engine', state: 'waiting', risk_tier: 'C2', stage: 'plan', sealed: true, speciesId: 'rune_skeleton' },
        { id: 'demo_c3', project: 'gamma', title: 'C3 Dragon Architecture', state: 'ready', risk_tier: 'C3', priority: 0, stage: 'plan', speciesId: 'void_dragon' },
      ]);
      // Position hero gamma right below Lv.15 threshold so shipping C3 triggers Tier 2 Job Evolution!
      const gamma = this.heroes.get('gamma');
      const targetPreEvolveXp = Math.max(0, cumulativeXpForLevel(15) - 400);
      if (gamma && gamma.totalXp < targetPreEvolveXp) {
        this._grantXp(gamma, targetPreEvolveXp - gamma.totalXp, false);
      }
      return;
    }

    if (phaseNum === 2) {
      this.demo.phaseName = 'heroes_march';
      this.syncTasks([
        { id: 'demo_c1', project: 'alpha', title: 'C1 UI Polish', state: 'running', risk_tier: 'C1', stage: 'dev', speciesId: 'crystal_slime' },
        { id: 'demo_c2', project: 'beta', title: 'C2 Core Engine', state: 'running', risk_tier: 'C2', stage: 'dev', sealed: true, speciesId: 'rune_skeleton' },
        { id: 'demo_c3', project: 'gamma', title: 'C3 Dragon Architecture', state: 'running', risk_tier: 'C3', priority: 0, stage: 'dev', speciesId: 'void_dragon' },
      ]);
      // Teleport player near C3 Dragon to participate in encirclement showcase
      const dragon = this.monsters.get(this.realTaskToMonsterId.get('demo_c3'));
      if (dragon) {
        const pt = findNearestWalkablePoint(this.world, dragon.x - 86, dragon.y + 18, this._footClearance());
        if (pt) {
          this.player.x = pt.x;
          this.player.y = pt.y;
          this.playerInput.aimX = dragon.x;
          this.playerInput.aimY = dragon.y;
        }
      }
      return;
    }

    if (phaseNum === 3) {
      this.demo.phaseName = 'combat_and_skills';
      // Unseal C2 dependency -> triggers barrier shatter VFX!
      this.syncTasks([
        { id: 'demo_c1', project: 'alpha', title: 'C1 UI Polish', state: 'running', risk_tier: 'C1', stage: 'dev', speciesId: 'crystal_slime' },
        { id: 'demo_c2', project: 'beta', title: 'C2 Core Engine', state: 'running', risk_tier: 'C2', stage: 'dev', sealed: false, speciesId: 'rune_skeleton' },
        { id: 'demo_c3', project: 'gamma', title: 'C3 Dragon Architecture', state: 'running', risk_tier: 'C3', priority: 0, stage: 'dev', speciesId: 'void_dragon' },
      ]);
      const dragon = this.monsters.get(this.realTaskToMonsterId.get('demo_c3'));
      if (dragon) {
        this.playerInput.aimX = dragon.x;
        this.playerInput.aimY = dragon.y;
        this.castSlot('Q');
        this.castSlot('W');
        this.castSlot('R');
      }
      return;
    }

    if (phaseNum === 4) {
      this.demo.phaseName = 'trial_and_review';
      this.syncTasks([
        { id: 'demo_c1', project: 'alpha', title: 'C1 UI Polish', state: 'running', risk_tier: 'C1', stage: 'test', speciesId: 'crystal_slime' },
        { id: 'demo_c2', project: 'beta', title: 'C2 Core Engine', state: 'review', risk_tier: 'C2', stage: 'review', speciesId: 'rune_skeleton' },
        { id: 'demo_c3', project: 'gamma', title: 'C3 Dragon Architecture', state: 'running', risk_tier: 'C3', priority: 0, stage: 'dev', speciesId: 'void_dragon' },
      ]);
      return;
    }

    if (phaseNum === 5) {
      this.demo.phaseName = 'elder_spire';
      this.syncTasks([
        { id: 'demo_c1', project: 'alpha', title: 'C1 UI Polish', state: 'closed', risk_tier: 'C1', stage: 'ship', speciesId: 'crystal_slime' },
        { id: 'demo_c2', project: 'beta', title: 'C2 Core Engine', state: 'review', risk_tier: 'C2', stage: 'review', speciesId: 'rune_skeleton' },
        { id: 'demo_c3', project: 'gamma', title: 'C3 Dragon Architecture', state: 'review', risk_tier: 'C3', priority: 0, stage: 'c3', speciesId: 'void_dragon' },
      ]);
      return;
    }

    if (phaseNum === 6) {
      this.demo.phaseName = 'ship_and_evolution';
      this.syncTasks([
        { id: 'demo_c1', project: 'alpha', title: 'C1 UI Polish', state: 'closed', risk_tier: 'C1', stage: 'ship', speciesId: 'crystal_slime' },
        { id: 'demo_c2', project: 'beta', title: 'C2 Core Engine', state: 'closed', risk_tier: 'C2', stage: 'ship', speciesId: 'rune_skeleton' },
        { id: 'demo_c3', project: 'gamma', title: 'C3 Dragon Architecture', state: 'closed', risk_tier: 'C3', priority: 0, stage: 'ship', deployed: true, speciesId: 'void_dragon' },
      ]);
      this.demo.completed = true;
    }
  }

  // ==========================================================================
  // Main Simulation Tick: step(dt)
  // ==========================================================================

  _moveActorAlongPath(actor, speed, dt) {
    if (!actor.path || actor.path.length === 0) return false;
    let remaining = speed * dt;
    let movedAny = false;

    while (remaining > 0.01 && actor.path.length > 0) {
      const wp = actor.path[0];
      const dx = wp.x - actor.x;
      const dy = wp.y - actor.y;
      const dist = Math.hypot(dx, dy);
      if (dist <= 4) {
        actor.path.shift();
        continue;
      }
      const stepDist = Math.min(remaining, dist);
      const sx = (dx / dist) * stepDist;
      const sy = (dy / dist) * stepDist;
      const res = moveWithWallSlide(this.world, actor.x, actor.y, sx, sy, actor.footRadius);
      actor.x = res.x;
      actor.y = res.y;
      actor.facing = sx >= 0 ? 1 : -1;
      actor.aimAngle = Math.atan2(sy, sx);
      movedAny = movedAny || res.moved;
      remaining -= stepDist;
      if (!res.moved) {
        actor.path = [];
        break;
      }
    }
    return movedAny;
  }

  _navigateHeroToPoint(hero, targetPt, dt, arriveRadius = 18) {
    const dist = Math.hypot(targetPt.x - hero.x, targetPt.y - hero.y);
    if (dist <= arriveRadius) {
      hero.path = [];
      hero.navGoal = null;
      return true;
    }
    hero.repathTimer -= dt;
    // Plan a route when there is none, when the goal has really moved, or when the route ran out short of the
    // goal. Re-planning an unchanged route on a timer only made the hero twitch in place.
    const goal = hero.navGoal;
    const drift = goal ? Math.hypot(goal.x - targetPt.x, goal.y - targetPt.y) : Infinity;
    const goalMoved = drift > HERO_GOAL_DRIFT_PX && (hero.repathTimer <= 0 || drift > 64);
    const pathSpent = hero.path.length === 0 && hero.repathTimer <= HERO_REPATH_SEC - 0.2;
    if (!goal || goalMoved || pathSpent) {
      hero.path = findPath(this.world, { x: hero.x, y: hero.y }, targetPt, { clearance: hero.footRadius });
      hero.navGoal = { x: targetPt.x, y: targetPt.y };
      hero.repathTimer = HERO_REPATH_SEC;
    }
    // A corner the hero can already see past is behind it. Without this, several heroes funnelled through one
    // corner shove each other off it and none of them ever comes within reach of it (V4).
    while (hero.path.length > 1
      && hasLineOfSight(this.world, hero.x, hero.y, hero.path[1].x, hero.path[1].y, hero.footRadius)) {
      hero.path.shift();
    }
    const speedMult = this.skillEngine.getSpeedMultiplier(hero.id);
    const moved = this._moveActorAlongPath(hero, hero.speed * speedMult, dt);
    hero.pose = moved ? 'walk' : 'idle';
    return Math.hypot(targetPt.x - hero.x, targetPt.y - hero.y) <= arriveRadius;
  }

  // Send a hero to its place in a station's queue and keep it there. Arrival latches: a hero that has arrived
  // stays arrived while the errand lasts, so a nudge from a neighbour does not send it walking again.
  _runStationErrand(hero, stationId, dt, arriveRadius) {
    const key = `${hero.state}@${stationId}`;
    if (!hero.errand || hero.errand.key !== key) {
      const used = new Set();
      for (const other of this.heroes.values()) {
        if (other !== hero && other.errand && other.errand.stationId === stationId) used.add(other.errand.slotIdx);
      }
      let slotIdx = 0;
      while (used.has(slotIdx) && slotIdx < STATION_QUEUE_SIZE - 1) slotIdx += 1;
      hero.errand = { key, stationId, slotIdx, arrived: false };
    }
    const errand = hero.errand;
    const spot = this._stationQueuePoint(stationId, errand.slotIdx);
    const reach = errand.slotIdx === 0 ? arriveRadius : Math.min(arriveRadius, 16);
    const dist = Math.hypot(spot.x - hero.x, spot.y - hero.y);
    if (errand.arrived && dist <= reach + STATION_HOLD_SLACK_PX) {
      hero.path = [];
      hero.navGoal = null;
      return true;
    }
    errand.arrived = this._navigateHeroToPoint(hero, spot, dt, reach);
    return errand.arrived;
  }

  _stepControlledActor(dt) {
    const actor = this.getControlledActor();
    if (actor.invulnTimer > 0) actor.invulnTimer = Math.max(0, actor.invulnTimer - dt);
    if (actor.stunTimer > 0) actor.stunTimer = Math.max(0, actor.stunTimer - dt);

    const speedMult = this.skillEngine.getSpeedMultiplier(actor.id);
    const speed = actor.speed * speedMult;

    const ix = this.playerInput.moveX;
    const iy = this.playerInput.moveY;
    const iMag = Math.hypot(ix, iy);

    if (iMag > 0.05) {
      const nx = ix / iMag;
      const ny = iy / iMag;
      const res = moveWithWallSlide(this.world, actor.x, actor.y, nx * speed * dt, ny * speed * dt, actor.footRadius);
      actor.x = res.x;
      actor.y = res.y;
      actor.vx = nx * speed;
      actor.vy = ny * speed;
      actor.facing = nx >= 0 ? 1 : -1;
      if (this.playerInput.aimX === null) {
        actor.aimAngle = Math.atan2(ny, nx);
      }
      actor.pose = res.moved ? 'walk' : 'idle';
    } else if (actor.path && actor.path.length > 0) {
      const moved = this._moveActorAlongPath(actor, speed, dt);
      actor.pose = moved ? 'walk' : 'idle';
      if (actor.path.length === 0) this.playerInput.clickTarget = null;
    } else {
      actor.vx = 0;
      actor.vy = 0;
      if (actor.pose === 'walk') actor.pose = 'idle';
    }
  }

  _stepHeroes(dt) {
    const allies = [this.player, ...this.heroes.values()];

    for (const hero of this.heroes.values()) {
      if (hero.invulnTimer > 0) hero.invulnTimer = Math.max(0, hero.invulnTimer - dt);
      if (hero.stunTimer > 0) hero.stunTimer = Math.max(0, hero.stunTimer - dt);
      if (hero.attackCooldown > 0) hero.attackCooldown = Math.max(0, hero.attackCooldown - dt);
      if (hero.celebrateTimer > 0) hero.celebrateTimer = Math.max(0, hero.celebrateTimer - dt);

      if (this.controlledId === hero.projectId) {
        hero.errand = null;
        hero.engaged = false;
        continue;
      }
      if (hero.state !== 'fighting') hero.engaged = false;

      if (hero.state === 'claim_reward') {
        const arrived = this._runStationErrand(hero, 'reward_counter', dt, 22);
        if (arrived) {
          hero.pose = 'celebrate';
          if (hero.celebrateTimer <= 0) {
            hero.state = 'lounge_idle';
          }
        }
        continue;
      }

      if (hero.state === 'grab_bounty') {
        const arrived = this._runStationErrand(hero, 'bounty_board', dt, 26);
        if (arrived) hero.pose = 'reading';
        continue;
      }

      if (hero.state === 'await_decision') {
        const arrived = this._runStationErrand(hero, 'emergency_beacon', dt, 24);
        if (arrived) {
          const beacon = this._station('emergency_beacon');
          hero.pose = 'idle';
          if (Math.abs(beacon.x - hero.x) > 4) hero.facing = beacon.x >= hero.x ? 1 : -1;
        }
        continue;
      }

      if (hero.state === 'carry_test' || hero.state === 'carry_review' || hero.state === 'carry_c3' || hero.state === 'carry_deploy') {
        const stationKey = hero.state === 'carry_test'
          ? 'trial_anvil'
          : hero.state === 'carry_review'
            ? 'appraisal_desk'
            : hero.state === 'carry_deploy'
              ? 'airship_dock'
              : 'elder_spire';
        const arrived = this._runStationErrand(hero, stationKey, dt, 24);
        if (arrived) {
          hero.pose = hero.state === 'carry_c3' ? 'channel' : 'work';
        }
        continue;
      }

      if (hero.state === 'fighting') {
        hero.errand = null;
        const monster = hero.assignedMonsterId ? this.monsters.get(hero.assignedMonsterId) : null;
        if (!monster || !monster.alive) {
          hero.state = 'lounge_idle';
          hero.engaged = false;
          continue;
        }

        const slot = this.ringAllocator.acquireSlot(this.world, monster, hero.id, { x: hero.x, y: hero.y }, {
          attackerRadius: hero.radius,
          footRadius: hero.footRadius,
          mode: hero.combatStyle,
        });
        const targetPt = slot ? { x: slot.x, y: slot.y } : { x: monster.x, y: monster.y };
        const monsterDist = Math.hypot(monster.x - hero.x, monster.y - hero.y);
        const ringDist = slot
          ? Math.hypot(slot.x - monster.x, slot.y - monster.y)
          : monster.radius + hero.radius + 8;

        // Stop-and-strike with hysteresis. Once in striking distance the hero plants its feet and attacks; it
        // only walks again when the target has moved clearly out of reach. Chasing the exact ring slot of a
        // wandering monster kept heroes shuffling and never let them land a hit.
        if (hero.engaged && monsterDist > ringDist + HERO_ENGAGE_LEAVE_PX) hero.engaged = false;
        if (!hero.engaged) {
          const atSlot = this._navigateHeroToPoint(hero, targetPt, dt, 18);
          const inReach = monsterDist <= ringDist + HERO_ENGAGE_ENTER_PX
            && hasLineOfSight(this.world, hero.x, hero.y, monster.x, monster.y, 2);
          if (atSlot || inReach) hero.engaged = true;
        }

        if (hero.engaged) {
          hero.path = [];
          hero.navGoal = null;
          if (hero.pose === 'walk') hero.pose = 'idle';
          monster.heldTimer = 1.5; // a monster under attack stands its ground instead of wandering off
          hero.facing = monster.x >= hero.x ? 1 : -1;
          hero.aimAngle = Math.atan2(monster.y - hero.y, monster.x - hero.x);
          if (hero.attackCooldown <= 0) {
            const cls = getClassMeta(hero.classId);
            const rotation = [cls.defaultSkills.primary, cls.defaultSkills.Q, cls.defaultSkills.W];
            const skillId = rotation[hero.skillCycleIdx % rotation.length];
            hero.skillCycleIdx += 1;

            const castRes = this.skillEngine.castSkill(hero, skillId, {
              world: this.world,
              enemies: [monster],
              allies,
              aimX: monster.x,
              aimY: monster.y,
              isPlayer: false,
            });
            if (!castRes.ok) {
              this.skillEngine.castSkill(hero, cls.defaultSkills.primary, {
                world: this.world,
                enemies: [monster],
                allies,
                aimX: monster.x,
                aimY: monster.y,
                isPlayer: false,
              });
            }
            hero.pose = 'attack';
            hero.attackCooldown = 1.05;
          }
        }
        continue;
      }

      // Default: Guild Tavern Lounge idle micro-behaviors (the lounge spots of the current world, one hero each)
      hero.errand = null;
      const spots = this._loungeSpots();
      hero.loungeTimer -= dt;
      if (hero.loungeTimer <= 0) {
        const taken = new Set();
        for (const other of this.heroes.values()) {
          if (other.id !== hero.id && other.state === 'lounge_idle') taken.add(other.loungeSpotIdx);
        }
        let nextIdx = (hero.loungeSpotIdx + 1) % spots.length;
        for (let probe = 0; probe < spots.length; probe += 1) {
          const cand = (nextIdx + probe) % spots.length;
          if (!taken.has(cand)) {
            nextIdx = cand;
            break;
          }
        }
        hero.loungeSpotIdx = nextIdx;
        hero.loungeActivity = spots[hero.loungeSpotIdx].activity;
        hero.loungeTimer = 5.5 + this.rng() * 5.0;
      }
      const spot = spots[hero.loungeSpotIdx % spots.length];
      const arrived = this._navigateHeroToPoint(hero, spot, dt, 18);
      if (arrived) hero.pose = hero.loungeActivity;
    }
  }

  _stepMonsters(dt) {
    for (const m of this.monsters.values()) {
      // A task counted on a banner has no body on the field: it neither moves nor is moved
      if (!m.alive || m.aggregated) continue;
      // A shield nobody has hit for a while grows back (real PR bosses only: a wild monster just dies)
      if (m.track === 'real' && m.shieldHp < m.maxShieldHp) {
        m.shieldRegenTimer = Math.max(0, (m.shieldRegenTimer || 0) - dt);
        if (m.shieldRegenTimer <= 0) {
          m.shieldHp = Math.min(m.maxShieldHp, m.shieldHp + (m.maxShieldHp * dt) / SHIELD_REGEN_FULL_SEC);
        }
      }
      if (m.stunTimer > 0) {
        m.stunTimer = Math.max(0, m.stunTimer - dt);
        continue;
      }
      if (m.bossMark && m.bossMark.remainingSec > 0) {
        m.bossMark.remainingSec = Math.max(0, m.bossMark.remainingSec - dt);
      }
      if (m.heldTimer > 0) m.heldTimer = Math.max(0, m.heldTimer - dt);

      // Knocked or crowded out of its habitat: walk home along the walkmask. A monster is placed on legal
      // habitat ground once, when it spawns; after that it only ever moves on its own feet.
      const hab = this._habitat(m.habitat);
      const leash = Number(hab?.radius) > 0 ? hab.radius * MONSTER_LEASH_RATIO : MONSTER_LEASH_FALLBACK_PX;
      const homeDist = Math.hypot(m.homeX - m.x, m.homeY - m.y);
      if (!m.returningHome) {
        const centreDist = hab && Number.isFinite(hab.cx) && Number.isFinite(hab.cy)
          ? Math.hypot(hab.cx - m.x, hab.cy - m.y)
          : homeDist;
        if (Math.min(homeDist, centreDist) > leash) {
          m.returningHome = true;
          m.wanderTarget = null;
          m.path = [];
          m.repathTimer = 0;
        }
      }
      if (m.returningHome) {
        if (homeDist <= Math.max(20, m.radius)) {
          m.returningHome = false;
          m.path = [];
          m.wanderTimer = 1.2 + this.rng() * 2.0;
        } else if (!canStandAt(this.world, m.x, m.y, m.footRadius)) {
          // Standing where nothing may stand (it was put there, no move of its own leads off the walkmask):
          // no route starts from here, so it heads straight for the nearest legal ground, still at a walk.
          if (!m.rescuePoint) {
            m.rescuePoint = findNearestWalkablePoint(this.world, m.x, m.y, m.footRadius, 600)
              || { x: m.homeX, y: m.homeY };
          }
          const dx = m.rescuePoint.x - m.x;
          const dy = m.rescuePoint.y - m.y;
          const gap = Math.hypot(dx, dy);
          if (gap > 0.01) {
            const step = Math.min(gap, m.speed * 0.9 * dt);
            m.x += (dx / gap) * step;
            m.y += (dy / gap) * step;
            m.facing = dx >= 0 ? 1 : -1;
          }
          m.path = [];
          m.repathTimer = 0;
        } else {
          m.rescuePoint = null;
          m.repathTimer = (m.repathTimer || 0) - dt;
          if ((!m.path || m.path.length === 0) && m.repathTimer <= 0) {
            m.path = findPath(this.world, { x: m.x, y: m.y }, { x: m.homeX, y: m.homeY }, { clearance: m.footRadius });
            m.repathTimer = 1.0;
          }
          this._moveActorAlongPath(m, m.speed * 0.9, dt);
        }
        continue;
      }
      if (m.heldTimer > 0) {
        m.wanderTarget = null;
        continue;
      }

      // Subtle habitat patrol wandering (keeps monsters lively within their habitat)
      m.wanderTimer -= dt;
      if (m.wanderTimer <= 0) {
        m.wanderTimer = 2.4 + this.rng() * 3.0;
        const ang = this.rng() * Math.PI * 2;
        const dist = 24 + this.rng() * 48;
        const tx = m.homeX + Math.cos(ang) * dist;
        const ty = m.homeY + Math.sin(ang) * dist;
        if (canStandAt(this.world, tx, ty, m.footRadius)) {
          m.wanderTarget = { x: tx, y: ty };
        }
      }

      if (m.wanderTarget) {
        const dx = m.wanderTarget.x - m.x;
        const dy = m.wanderTarget.y - m.y;
        const dist = Math.hypot(dx, dy);
        if (dist <= 6) {
          m.wanderTarget = null;
        } else {
          const step = Math.min(dist, m.speed * 0.45 * dt);
          const res = moveWithWallSlide(this.world, m.x, m.y, (dx / dist) * step, (dy / dist) * step, m.footRadius);
          m.x = res.x;
          m.y = res.y;
          m.facing = dx >= 0 ? 1 : -1;
          if (!res.moved) {
            m.wanderTarget = null;
            // Cannot move at all and not on legal ground: let the walk-home rule get it out
            if (!canStandAt(this.world, m.x, m.y, m.footRadius)) m.returningHome = true;
          }
        }
      }
    }
  }

  _stepWorldProps(dt) {
    // 1. Bounty scrolls flying from Demon Citadel to Guild Board
    for (let i = this.bountyScrolls.length - 1; i >= 0; i -= 1) {
      const s = this.bountyScrolls[i];
      s.progress += dt / s.durationSec;
      this._placeBountyScroll(s);
      if (s.progress >= 1) {
        this.skillEngine.emitVfx({
          type: 'ground_ring',
          phase: 'bounty_pinned',
          x: s.endX,
          y: s.endY,
          radius: 28,
          color: '#00e5ff',
          durationSec: 0.4,
        });
        this.bountyScrolls.splice(i, 1);
      }
    }

    // 2. Airship departure animation
    if (this.airship.state === 'departing') {
      this.airship.timer -= dt;
      this.airship.x += AIRSHIP_DEPART_VX * dt;
      this.airship.y += AIRSHIP_DEPART_VY * dt;
      if (this.airship.timer <= 0) {
        // Back to the dock of the current world (the same berth it left from)
        const dock = this._station('airship_dock');
        this.airship.state = this.airship.stagingCount > 0 ? 'staging' : 'docked';
        this.airship.x = dock.x;
        this.airship.y = dock.y;
      }
    }

    // 3. Overlord casting animation timer
    for (let i = 0; i < this.npcs.length; i += 1) {
      if (this.npcs[i].castingTimer > 0) {
        this.npcs[i].castingTimer = Math.max(0, this.npcs[i].castingTimer - dt);
      }
    }

    // 4. Wild Arena & Periodic Golden Mimic Spawner
    if (this._wildEnabled) {
      const wildCount = this._countAliveWild(false);
      if (wildCount < WILD_MIN_COUNT) {
        this._ensureWildPopulation(WILD_TARGET_COUNT);
      } else if (wildCount < WILD_TARGET_COUNT) {
        this._wildRespawnTimer -= dt;
        if (this._wildRespawnTimer <= 0) {
          this._ensureWildPopulation(wildCount + 1);
          this._wildRespawnTimer = WILD_RESPAWN_DELAY_SEC;
        }
      }

      this._mimicTimer -= dt;
      if (this._mimicTimer <= 0) {
        this._mimicTimer = MIMIC_SPAWN_INTERVAL_SEC;
        if (!this._hasAliveMimic() && this._countAliveWild(true) < WILD_MAX_COUNT) {
          this.spawnWildMonster('wild_mimic', 'crystal_grove');
        }
      }
    }
  }

  _stepDemo(dt) {
    if (!this.demo.active || this.demo.completed) return;
    this.demo.elapsedSec += dt;
    const phaseSchedule = [
      { phase: 2, at: 2.5 },
      { phase: 3, at: 5.5 },
      { phase: 4, at: 9.0 },
      { phase: 5, at: 12.5 },
      { phase: 6, at: 16.0 },
    ];
    for (let i = 0; i < phaseSchedule.length; i += 1) {
      const item = phaseSchedule[i];
      if (this.demo.phase < item.phase && this.demo.elapsedSec >= item.at) {
        this._applyDemoPhase(item.phase);
      }
    }
  }

  step(dt = 1 / 60) {
    const stepDt = Math.max(0.001, Math.min(0.1, Number(dt) || 1 / 60));
    this.time += stepDt;

    // Combo decay timers
    if (this.combo.timer > 0) {
      this.combo.timer = Math.max(0, this.combo.timer - stepDt);
      if (this.combo.timer <= 0) this.combo.count = 0;
    }
    if (this.combo.primaryResetTimer > 0) {
      this.combo.primaryResetTimer = Math.max(0, this.combo.primaryResetTimer - stepDt);
      if (this.combo.primaryResetTimer <= 0) this.combo.primaryStep = 0;
    }

    if (this._sealCastTimer > 0) {
      this._sealCastTimer = Math.max(0, this._sealCastTimer - stepDt);
      if (this._sealCastTimer <= 0 && this.player.pose === 'cast') this.player.pose = 'idle';
    }

    this._stepDemo(stepDt);
    this._stepControlledActor(stepDt);
    this._stepHeroes(stepDt);
    this._stepMonsters(stepDt);

    // Step skills (homing projectiles, delayed AoE zones, autonomous summons, DoTs, buffs)
    const fieldMonsters = this._fieldMonsters();
    this.skillEngine.step(stepDt, {
      world: this.world,
      enemies: fieldMonsters,
      allies: [this.player, ...this.heroes.values()],
    });

    // Layer 3 Zero-Stacking Boids Separation across all live actors!
    const allMovable = [
      this.player,
      ...this.heroes.values(),
      ...fieldMonsters,
    ];
    resolveEntitySeparation(allMovable, this.world, stepDt, {
      iterations: 3,
      minGap: 1.0,
    });

    this._stepWorldProps(stepDt);
  }

  drainEvents() {
    return this.skillEngine.drainEvents();
  }

  _beaconSnapshot() {
    const st = this._station('emergency_beacon');
    return {
      id: 'emergency_beacon',
      x: st.x,
      y: st.y,
      standX: st.standX,
      standY: st.standY,
      pendingCount: this.pendingAsks.count,
      alert: this.pendingAsks.count > 0,
    };
  }

  getSnapshot() {
    const controlled = this.getControlledActor();
    return {
      time: this.time,
      controlledId: this.controlledId,
      cameraTarget: { x: controlled.x, y: controlled.y },
      zone: getZoneAt(this.world, controlled.x, controlled.y),
      player: {
        ...this.player,
        loadout: { ...this.player.loadout },
        cooldowns: {
          primary: this.skillEngine.getCooldownRemaining(this.player.id, this.player.loadout.primary),
          Q: this.skillEngine.getCooldownRemaining(this.player.id, this.player.loadout.Q),
          W: this.skillEngine.getCooldownRemaining(this.player.id, this.player.loadout.W),
          E: this.skillEngine.getCooldownRemaining(this.player.id, this.player.loadout.E),
          R: this.skillEngine.getCooldownRemaining(this.player.id, this.player.loadout.R),
          Space: this.skillEngine.getCooldownRemaining(this.player.id, this.player.loadout.Space),
        },
      },
      heroes: [...this.heroes.values()].map((h) => ({ ...h })),
      // Only the monsters that stand on the field. A task counted on a banner is in `banners`, not here.
      monsters: this._fieldMonsters().map((m) => ({ ...m, affixes: [...m.affixes] })),
      banners: [...this.banners.values()].map((b) => ({ ...b, tasks: b.tasks.map((t) => ({ ...t })) })),
      lod: this.getLodSummary(),
      npcs: this.npcs.map((n) => ({ ...n })),
      bountyScrolls: this.bountyScrolls.map((s) => ({ ...s })),
      projectiles: this.skillEngine.activeProjectiles.map((p) => ({
        id: p.id, x: p.x, y: p.y, vx: p.vx, vy: p.vy, color: p.color, accent: p.accent,
      })),
      zones: this.skillEngine.activeZones.map((z) => ({
        id: z.id, x: z.x, y: z.y, radius: z.radius, remainingSec: z.remainingSec, totalDelaySec: z.totalDelaySec, color: z.color,
      })),
      summons: this.skillEngine.activeSummons.map((s) => ({
        id: s.id, x: s.x, y: s.y, ownerId: s.ownerId, remainingSec: s.remainingSec, shotsFired: s.shotsFired, color: s.color,
      })),
      airship: { ...this.airship },
      beacon: this._beaconSnapshot(),
      combo: { ...this.combo },
      stats: { ...this.stats },
      bestiaryKills: { ...this.bestiaryKills },
      demo: { ...this.demo },
      hitStopRemaining: this.skillEngine.hitStopRemaining,
      shakeIntensity: this.skillEngine.shakeIntensity,
    };
  }
}

export function createRpgSim(options = {}) {
  return new RpgSim(options);
}
