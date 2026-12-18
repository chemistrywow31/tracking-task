// Dual-Track Modern Urban Magitech RPG World & Playable Combat Simulator.
// Synchronizes real tt factory tasks (Demon Citadel -> Bounty Board -> Wilderness Combat ->
// Trial Anvil -> Appraisal Desk -> Elder's Spire -> Reward Counter & Airship Dock) while running
// an always-playable Wild Arena & Mimic playground with strict Real-PR safety guarantees.
// Pure native ES Module (zero external deps, runs identically in Browser and Node).

import {
  DEFAULT_FOOT_CLEARANCE,
  HABITAT_IDS,
  WILDERNESS_HABITATS,
  WORLD_STATIONS,
  createProceduralWorld,
  findNearestWalkablePoint,
  findPath,
  getStation,
  getZoneAt,
} from './rpg-world.js';
import {
  CombatRingAllocator,
  canStandAt,
  moveWithWallSlide,
  resolveEntitySeparation,
} from './rpg-physics.js';
import {
  MONSTER_CATALOG,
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
  const idStr = String(task.id ?? '');
  const sense = senseData && typeof senseData === 'object'
    ? (senseData[idStr] || senseData.tasks?.[idStr] || senseData)
    : null;

  const explicit = String(task.stage ?? sense?.stage ?? '').trim().toLowerCase();
  if (explicit === 'done' || explicit === 'ship' || explicit === 'shipped') return 'ship';
  if (explicit === 'c3' || explicit === 'architect' || explicit === 'elder') return 'c3';
  if (explicit === 'review') return 'review';
  if (explicit === 'test' || explicit === 'ci') return 'test';
  if (explicit === 'dev' || explicit === 'build') return 'dev';
  if (explicit === 'plan' || explicit === 'spec') return 'plan';

  const st = String(task.state || '').trim().toLowerCase();
  if (st === 'closed' || st === 'done' || st === 'shipped') return 'ship';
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

    // Core world actors
    this.player = this._createPlayer();
    this.heroes = new Map(); // projectId -> hero entity
    this.monsters = new Map(); // monsterId -> monster entity (real + wild)
    this.realTaskToMonsterId = new Map(); // taskId -> monsterId
    this.completedTaskIds = new Set(); // idempotent ship tracking
    this.bossMarkedTaskIds = new Set();

    // Dynamic world storytelling props
    this.bountyScrolls = [];
    this.lootChests = [];
    this.npcs = this._createStaticNpcs();
    this.airship = {
      x: WORLD_STATIONS.airship_dock.x,
      y: WORLD_STATIONS.airship_dock.y,
      state: 'docked', // 'docked' | 'departing' | 'returning'
      timer: 0,
      taskTitle: '',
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

  _createPlayer() {
    const spawn = findNearestWalkablePoint(
      this.world,
      WORLD_STATIONS.bounty_board.standX,
      WORLD_STATIONS.bounty_board.standY + 24,
      DEFAULT_FOOT_CLEARANCE,
    ) || { x: 420, y: 816 };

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
      footRadius: DEFAULT_FOOT_CLEARANCE,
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
    return [
      {
        id: 'npc_demon_overlord',
        role: 'overlord',
        name: 'Obsidian Overlord',
        nameZh: '黑曜魔王',
        zone: 'demon_citadel',
        x: 274,
        y: 238,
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
        x: WORLD_STATIONS.reward_counter.x,
        y: WORLD_STATIONS.reward_counter.y,
        radius: 15,
        facing: -1,
      },
      {
        id: 'npc_anvil_smith',
        role: 'smith',
        name: 'Trial Forgemaster',
        nameZh: '試煉鍛造師',
        zone: 'trial_sanctuary',
        x: WORLD_STATIONS.trial_anvil.x,
        y: WORLD_STATIONS.trial_anvil.y - 12,
        radius: 15,
        facing: 1,
      },
      {
        id: 'npc_appraiser',
        role: 'appraiser',
        name: 'Arcane Appraiser',
        nameZh: '符文鑑定師',
        zone: 'trial_sanctuary',
        x: WORLD_STATIONS.appraisal_desk.x,
        y: WORLD_STATIONS.appraisal_desk.y - 12,
        radius: 15,
        facing: 1,
      },
      {
        id: 'npc_elder_architect',
        role: 'elder',
        name: 'Elder High Architect',
        nameZh: '長老架構師',
        zone: 'trial_sanctuary',
        x: WORLD_STATIONS.elder_spire.x,
        y: WORLD_STATIONS.elder_spire.y - 12,
        radius: 16,
        facing: -1,
      },
    ];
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
      const loungeStation = getStation(this.world, 'tavern_lounge') || WORLD_STATIONS.tavern_lounge;
      const loungeSpots = (Array.isArray(loungeStation?.loungeSpots) && loungeStation.loungeSpots.length > 0)
        ? loungeStation.loungeSpots
        : WORLD_STATIONS.tavern_lounge.loungeSpots;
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
      const spawn = findNearestWalkablePoint(this.world, spot.x, spot.y, DEFAULT_FOOT_CLEARANCE) || { x: spot.x, y: spot.y };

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
        footRadius: DEFAULT_FOOT_CLEARANCE,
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

  _pickHabitatPoint(habitatId, seedKey = null) {
    const hab = WILDERNESS_HABITATS[habitatId] || WILDERNESS_HABITATS.crystal_grove;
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
      if (canStandAt(this.world, x, y, DEFAULT_FOOT_CLEARANCE)) {
        return { x, y };
      }
    }
    return findNearestWalkablePoint(this.world, hab.cx, hab.cy, DEFAULT_FOOT_CLEARANCE) || { x: hab.cx, y: hab.cy };
  }

  spawnWildMonster(speciesId = null, habitatId = null, pos = null) {
    const chosenId = speciesId && MONSTER_CATALOG[speciesId]
      ? speciesId
      : WILD_SPECIES_POOL[Math.floor(this.rng() * WILD_SPECIES_POOL.length)];
    const species = getMonsterSpecies(chosenId);
    const habId = habitatId && WILDERNESS_HABITATS[habitatId] ? habitatId : species.habitat;
    const spawn = pos && canStandAt(this.world, pos.x, pos.y, DEFAULT_FOOT_CLEARANCE)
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
      footRadius: Math.min(DEFAULT_FOOT_CLEARANCE, Math.max(5, species.radius * 0.4)),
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
    const wildHabitats = HABITAT_IDS;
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

  syncTasks(tasks = [], senseData = null, rpgState = null) {
    // 1. Hydrate persisted RPG state (player profile, adventurer levels/paperdolls, bestiary)
    if (rpgState && typeof rpgState === 'object') {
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

    // 2. Process every real task
    for (let i = 0; i < list.length; i += 1) {
      const task = list[i];
      if (!task || typeof task !== 'object') continue;
      const taskId = String(task.id ?? `task_${i}`);
      const projectId = String(task.project || 'guild').trim() || 'guild';
      seenTaskIds.add(taskId);

      const hero = this._ensureHero(projectId);
      const classified = classifyTaskToMonster(task, senseData);
      const stage = deriveTaskStage(task, senseData);

      // Handle Ship / Closed task lifecycle completion
      if (stage === 'ship') {
        this._handleRealTaskShip(task, taskId, hero, classified);
        continue;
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
          footRadius: Math.min(DEFAULT_FOOT_CLEARANCE, Math.max(5, classified.species.radius * 0.4)),
          speed: classified.species.speed * 0.65,
          facing: -1,
          alive: true,
          hp: classified.maxHp,
          maxHp: classified.maxHp,
          shieldHp: classified.shieldHp,
          maxShieldHp: classified.shieldHp,
          xpReward: classified.xpReward,
          goldReward: classified.goldReward,
          crystalReward: classified.crystalReward,
          affixes: [...classified.affixes],
          stage,
          deployed: classified.deployed,
          bossMark: this.bossMarkedTaskIds.has(taskId) ? { bonusPct: 15, active: true } : null,
          stunTimer: 0,
          wanderTimer: 2.0,
          wanderTarget: null,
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

        monster.stage = stage;
        monster.title = String(task.title || monster.title);
        monster.affixes = [...classified.affixes];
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

      // Track highest-priority active task per project for hero assignment
      const prev = activeProjectTask.get(projectId);
      const stageRank = { c3: 5, review: 4, test: 3, dev: 2, plan: 1 };
      const curRank = stageRank[stage] || 1;
      if (!prev || curRank > prev.rank) {
        activeProjectTask.set(projectId, { task, taskId, stage, monster, classified, rank: curRank });
      }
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
      }
    }

    // Prune combat ring slots for dead/removed monsters
    const aliveIds = new Set();
    for (const m of this.monsters.values()) {
      if (m.alive) aliveIds.add(m.id);
    }
    this.ringAllocator.pruneMonsters(aliveIds);
  }

  _spawnBountyScroll(taskId, projectId, title, tier) {
    const start = WORLD_STATIONS.citadel_gate;
    const end = WORLD_STATIONS.bounty_board;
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
    const hasAssistMark = Boolean(
      this.bossMarkedTaskIds.has(taskId) || monster?.bossMark,
    );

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
    const bonusMult = hasAssistMark ? 1.15 : 1.0;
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
    const counter = WORLD_STATIONS.reward_counter;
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
      this.airship.timer = 4.5;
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

  _stampBossMark(target, mark) {
    if (!target) return;
    const pct = Number(mark?.bonusPct) || 15;
    target.bossMark = {
      bonusPct: pct,
      remainingSec: Number(mark?.durationSec) || 15,
      active: true,
    };
    if (target.track === 'real' && target.taskId && !this.bossMarkedTaskIds.has(target.taskId)) {
      this.bossMarkedTaskIds.add(target.taskId);
      this.stats.bossMarksStamped += 1;
      if (this.callbacks.onBossMark) {
        this.callbacks.onBossMark({
          taskId: target.taskId,
          monsterId: target.id,
          bonusPct: pct,
        });
      }
    }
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

      // Compute HP damage, ALWAYS clamping real PR HP >= 1 (NEVER killed by player & never healed by hero floor!)
      const hpFloor = isPlayerHit ? 1 : Math.max(1, Math.round(target.maxHp * 0.08));
      const effectiveFloor = Math.max(1, Math.min(target.hp, hpFloor));
      const hpMult = target.shieldHp > 0 ? 0.35 : 0.85;
      const rawHpDmg = Math.max(1, Math.round(payload.hpDamage * hpMult));
      const nextHp = Math.max(effectiveFloor, target.hp - rawHpDmg);
      const appliedHp = Math.max(0, target.hp - nextHp);
      target.hp = nextHp;
      // Guarantee alive === true ALWAYS for real PR monsters during combat
      target.alive = true;

      if (isPlayerHit) {
        this._registerPlayerComboHit();
        // Any player hit on a real PR monster stamps the +15% Ship assist boss_mark!
        this._stampBossMark(target, { bonusPct: payload.bossMarkPct || 15, durationSec: 20 });
      }

      return {
        appliedHpDamage: appliedHp,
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
    const activeActor = this.getControlledActor();
    this._grantXp(activeActor, monster.xpReward, true);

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
      enemies: [...this.monsters.values()],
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
      enemies: [...this.monsters.values()],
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
      if (!m.alive) continue;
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
          hp: m.hp,
          maxHp: m.maxHp,
          shieldHp: m.shieldHp,
          bossMarked: Boolean(m.bossMark),
          distance: Math.max(0, dist),
        };
      }
    }

    // 2. Check Guild / Sanctuary stations
    for (const station of Object.values(WORLD_STATIONS)) {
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
        const pt = findNearestWalkablePoint(this.world, dragon.x - 86, dragon.y + 18, DEFAULT_FOOT_CLEARANCE);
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
      return true;
    }
    hero.repathTimer -= dt;
    if (hero.path.length === 0 || hero.repathTimer <= 0) {
      hero.path = findPath(this.world, { x: hero.x, y: hero.y }, targetPt, { clearance: hero.footRadius });
      hero.repathTimer = 0.65;
    }
    const speedMult = this.skillEngine.getSpeedMultiplier(hero.id);
    const moved = this._moveActorAlongPath(hero, hero.speed * speedMult, dt);
    hero.pose = moved ? 'walk' : 'idle';
    return Math.hypot(targetPt.x - hero.x, targetPt.y - hero.y) <= arriveRadius;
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
    const enemies = [...this.monsters.values()];
    const allies = [this.player, ...this.heroes.values()];

    for (const hero of this.heroes.values()) {
      if (hero.invulnTimer > 0) hero.invulnTimer = Math.max(0, hero.invulnTimer - dt);
      if (hero.stunTimer > 0) hero.stunTimer = Math.max(0, hero.stunTimer - dt);
      if (hero.attackCooldown > 0) hero.attackCooldown = Math.max(0, hero.attackCooldown - dt);
      if (hero.celebrateTimer > 0) hero.celebrateTimer = Math.max(0, hero.celebrateTimer - dt);

      if (this.controlledId === hero.projectId) continue;

      if (hero.state === 'claim_reward') {
        const counter = WORLD_STATIONS.reward_counter;
        const arrived = this._navigateHeroToPoint(hero, { x: counter.standX, y: counter.standY }, dt, 22);
        if (arrived) {
          hero.pose = 'celebrate';
          if (hero.celebrateTimer <= 0) {
            hero.state = 'lounge_idle';
          }
        }
        continue;
      }

      if (hero.state === 'grab_bounty') {
        const board = WORLD_STATIONS.bounty_board;
        const arrived = this._navigateHeroToPoint(hero, { x: board.standX, y: board.standY }, dt, 26);
        if (arrived) hero.pose = 'reading';
        continue;
      }

      if (hero.state === 'carry_test' || hero.state === 'carry_review' || hero.state === 'carry_c3') {
        const stationKey = hero.state === 'carry_test'
          ? 'trial_anvil'
          : hero.state === 'carry_review'
            ? 'appraisal_desk'
            : 'elder_spire';
        const st = getStation(this.world, stationKey);
        const arrived = this._navigateHeroToPoint(hero, { x: st.standX, y: st.standY }, dt, 24);
        if (arrived) {
          hero.pose = hero.state === 'carry_c3' ? 'channel' : 'work';
        }
        continue;
      }

      if (hero.state === 'fighting') {
        const monster = hero.assignedMonsterId ? this.monsters.get(hero.assignedMonsterId) : null;
        if (!monster || !monster.alive) {
          hero.state = 'lounge_idle';
          continue;
        }

        const slot = this.ringAllocator.acquireSlot(this.world, monster, hero.id, { x: hero.x, y: hero.y }, {
          attackerRadius: hero.radius,
          footRadius: hero.footRadius,
          mode: hero.combatStyle,
        });
        const targetPt = slot ? { x: slot.x, y: slot.y } : { x: monster.x, y: monster.y };
        const arrived = this._navigateHeroToPoint(hero, targetPt, dt, 18);

        if (arrived) {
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

      // Default: Guild Tavern Lounge idle micro-behaviors (use live walkmask spots & avoid spot collision)
      const loungeStation = getStation(this.world, 'tavern_lounge') || WORLD_STATIONS.tavern_lounge;
      const spots = (Array.isArray(loungeStation?.loungeSpots) && loungeStation.loungeSpots.length > 0)
        ? loungeStation.loungeSpots
        : WORLD_STATIONS.tavern_lounge.loungeSpots;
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
      if (!m.alive) continue;
      if (m.stunTimer > 0) {
        m.stunTimer = Math.max(0, m.stunTimer - dt);
        continue;
      }
      if (m.bossMark && m.bossMark.remainingSec > 0) {
        m.bossMark.remainingSec = Math.max(0, m.bossMark.remainingSec - dt);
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
          if (!res.moved) m.wanderTarget = null;
        }
      }
    }
  }

  _stepWorldProps(dt) {
    // 1. Bounty scrolls flying from Demon Citadel to Guild Board
    for (let i = this.bountyScrolls.length - 1; i >= 0; i -= 1) {
      const s = this.bountyScrolls[i];
      s.progress += dt / s.durationSec;
      const t = Math.min(1, s.progress);
      // Smooth arc trajectory
      s.x = s.startX + (s.endX - s.startX) * t;
      s.y = s.startY + (s.endY - s.startY) * t - Math.sin(t * Math.PI) * 72;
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
      this.airship.x += 120 * dt;
      this.airship.y -= 34 * dt;
      if (this.airship.timer <= 0) {
        this.airship.state = 'docked';
        this.airship.x = WORLD_STATIONS.airship_dock.x;
        this.airship.y = WORLD_STATIONS.airship_dock.y;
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

    this._stepDemo(stepDt);
    this._stepControlledActor(stepDt);
    this._stepHeroes(stepDt);
    this._stepMonsters(stepDt);

    // Step skills (homing projectiles, delayed AoE zones, autonomous summons, DoTs, buffs)
    this.skillEngine.step(stepDt, {
      world: this.world,
      enemies: [...this.monsters.values()],
      allies: [this.player, ...this.heroes.values()],
    });

    // Layer 3 Zero-Stacking Boids Separation across all live actors!
    const allMovable = [
      this.player,
      ...this.heroes.values(),
      ...this.monsters.values(),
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
      monsters: [...this.monsters.values()].map((m) => ({ ...m, affixes: [...m.affixes] })),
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
