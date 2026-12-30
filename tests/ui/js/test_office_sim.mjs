// Comprehensive Node unit tests for tt Office World Simulation Engine (Wave 2B).
// Run directly: node tests/ui/js/test_office_sim.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { BUILTIN_BLUEPRINTS } from '../../../src/tt/ui/static/studio-scene.js';
import {
  TILE_SIZE,
  TILE_KIND,
  computeOfficeFloorplan,
  getRoomAtWorldPos,
  getRoomForTask,
  tileCenterToWorld,
} from '../../../src/tt/ui/static/office/office-layout.js';
import {
  isWalkableTile,
  canStandAtWorldPos,
} from '../../../src/tt/ui/static/office/office-pathfind.js';
import {
  BOSS_SEAT_EMOTIONS,
  BOSS_COFFEE_BREAK_MS,
  BOSS_COFFEE_CYCLE_MS,
  BOSS_SEAT_SUCCESS_MS,
  DEMO_STEP_COUNT,
  DEMO_STEP_DURATION_MS,
  createSeededRng,
  createOfficeSim,
  resolveBossSeatEmotion,
} from '../../../src/tt/ui/static/office/office-sim.js';
import {
  BOSS_CHAIR_REACH_PX,
  isBossNearChair,
  resolveBossHudToggle,
  resolveOfficeEAction,
} from '../../../src/tt/ui/static/office/office-view.js';
import { setLocalSkins } from '../../../src/tt/ui/static/office/office-avatar.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OFFICE_DIR = resolve(__dirname, '../../../src/tt/ui/static/office');

function assertEntityOnWalkableTile(fplan, entity, label) {
  // During scripted ENTERING / PERFORMING / EXITING station transitions, entity is gliding
  // cleanly between entryPoint <-> seatPoint (authorized to enter its own chair/sofa/bed/cabin).
  if (
    entity.interactPhase === 'ENTERING' ||
    entity.interactPhase === 'PERFORMING' ||
    entity.interactPhase === 'EXITING'
  ) {
    assert.ok(
      Number.isFinite(entity.x) && Number.isFinite(entity.y) &&
      entity.x >= 0 && entity.x <= fplan.worldW && entity.y >= 0 && entity.y <= fplan.worldH,
      `${label}: entity out of bounds during ${entity.interactPhase}`,
    );
    return;
  }
  assert.equal(
    canStandAtWorldPos(fplan, entity.x, entity.y, 3.5),
    true,
    `${label}: walking entity at (${entity.x.toFixed(1)}, ${entity.y.toFixed(1)}) clipped solid navGrid or furniture collider!`,
  );
}

// The one seated state every way of sitting at the Boss desk must end in (boot, desk click, E by the chair, B in the suite)
const BOSS_SEATED = Object.freeze({
  inChair: true,
  interactPhase: 'PERFORMING',
  interactStationId: 'boss_desk',
  pose: 'sit_type',
  facing: 'down',
  x: 902,
  y: 396,
});

function bossSeatState(sim) {
  const b = sim.state.boss;
  return {
    inChair: b.inChair,
    interactPhase: b.interactPhase,
    interactStationId: b.interactStationId,
    pose: b.pose,
    facing: b.facing,
    x: Math.round(b.x),
    y: Math.round(b.y),
  };
}

function stepUntil(sim, done, maxSteps = 800, dtMs = 25) {
  for (let i = 0; i < maxSteps; i += 1) {
    if (done()) return true;
    sim.step(dtMs);
  }
  return done();
}

const bossIsFree = (sim) => sim.state.boss.interactPhase === 'NONE' && sim.state.boss.path.length === 0;

test('office-sim: Boss direct glass-door exit, WASD wall-slide collision, Open-Plan pod A* routing, proximity & avatar overrides', () => {
  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  const projects = ['alpha', 'beta', 'gamma'];
  const sim = createOfficeSim({
    blueprint: bp,
    projects,
    bossAvatarOverrides: {
      skin: '#ecc29e',
      hair_style: 'spiky',
      top_color: '#5750a8',
      accessory: 'glasses',
      bad_field: 'ignored',
    },
    rng: createSeededRng(101),
  });

  const fplan = sim.state.floorplan;
  const bossRoom = fplan.roomsById.boss;

  // Initial Boss state: seated behind the Boss desk facing out (S1); bossSpawnTile stays the front-walkway anchor
  assert.equal(sim.state.isSoftwareFactory, true);
  assert.equal(sim.state.boss.roomId, 'boss');
  assert.equal(sim.state.boss.nearRoomId, 'boss');
  assert.equal(sim.state.boss.inBossSuite, true);
  assert.deepEqual(bossSeatState(sim), BOSS_SEATED);
  assert.deepEqual([fplan.bossSpawnTile.wx, fplan.bossSpawnTile.wy], [876, 518]);

  // A floor click stands the Boss up and walks him round the desk to the front walkway (876, 518)
  assert.ok(sim.commandBossToWorld(876, 518).length > 0);
  assert.equal(sim.state.boss.interactPhase, 'EXITING');
  for (let i = 0; i < 400 && (sim.state.boss.path.length > 0 || sim.state.boss.interactPhase !== 'NONE'); i += 1) {
    sim.step(25);
    assertEntityOnWalkableTile(fplan, sim.state.boss, `boot-walk-${i}`);
  }
  sim.step(25);
  assert.equal(sim.state.boss.pose, 'idle');
  assert.equal(sim.state.boss.interactPhase, 'NONE');
  assert.equal(sim.state.boss.inChair, false);
  assert.equal(Math.round(sim.state.boss.x), 876);
  assert.equal(Math.round(sim.state.boss.y), 518);
  assert.equal(sim.state.boss.avatar.skinTone, '#ecc29e');
  assert.equal(sim.state.boss.avatar.hairStyle, 'spiky');
  assert.equal(sim.state.boss.avatar.topColor, '#5750a8');
  assert.equal(sim.state.boss.avatar.accessory, 'glasses');

  // setBossAvatar live update
  const updatedAv = sim.setBossAvatar({ hairStyle: 'bun', top_color: '#c44133', skin: '#f7d7bd' });
  assert.equal(updatedAv.hairStyle, 'bun');
  assert.equal(updatedAv.topColor, '#c44133');
  assert.equal(updatedAv.skinTone, '#f7d7bd');

  // 1. Direct Boss Suite Exit: pressing S/Down walks Boss STRAIGHT through the open double glass doors (y=574) onto the terrazzo concourse!
  sim.setBossKeys({ down: true });
  for (let i = 0; i < 45; i += 1) {
    sim.step(20);
    assert.equal(canStandAtWorldPos(fplan, sim.state.boss.x, sim.state.boss.y, 7), true);
    assertEntityOnWalkableTile(fplan, sim.state.boss, `direct-exit-${i}`);
  }
  assert.ok(sim.state.boss.y > 590, `Boss must walk directly out of Boss Suite onto concourse, got y=${sim.state.boss.y}`);
  assert.equal(sim.state.boss.inBossSuite, false, 'Boss must exit Boss Suite cleanly');

  // 2. Move Boss inside Boss Suite behind left frameless glass wall (x=700, y=544) and push South + East diagonally:
  // must slide smoothly East along the thin glass floor track without EVER breaching it!
  sim.setBossKeys({});
  const walkBehindGlass = sim.commandBossToWorld(700, 544);
  assert.ok(walkBehindGlass.length > 0);
  for (let i = 0; i < 160 && sim.state.boss.path.length > 0; i += 1) {
    sim.step(25);
    assertEntityOnWalkableTile(fplan, sim.state.boss, `to-glass-${i}`);
  }
  const xBeforeSlide = sim.state.boss.x;

  // Pressing keyboard MUST clear any active click path!
  sim.commandBossToRoom('project:dev:beta');
  assert.ok(sim.state.boss.path.length > 5);
  sim.setBossKeys({ down: true, right: true });
  assert.equal(sim.state.boss.path.length, 0, 'keyboard input must immediately clear click-to-move path');

  for (let i = 0; i < 20; i += 1) {
    sim.step(25);
    assert.equal(canStandAtWorldPos(fplan, sim.state.boss.x, sim.state.boss.y, 7), true);
    assertEntityOnWalkableTile(fplan, sim.state.boss, `glass-slide-${i}`);
  }
  assert.ok(sim.state.boss.x > xBeforeSlide + 24, 'Boss should wall-slide smoothly East along frameless glass track');
  sim.setBossKeys({});

  // Optional local skins for Boss & Employees survive syncWorldData rebuilds; stale IDs fall back to '' when uninstalled!
  try {
    setLocalSkins([
      { id: 'guest_a', label: 'A', series: 'Custom', preview: '/assets/local-skins/custom/special/guest_a_down_idle.png', sprites_base: '/assets/local-skins/custom/special', chair_actions_base: '/assets/local-skins/custom/chair_actions' },
      { id: 'guest_b', label: 'B', series: 'Custom', preview: '/assets/local-skins/custom/special/guest_b_down_idle.png', sprites_base: '/assets/local-skins/custom/special', chair_actions_base: '/assets/local-skins/custom/chair_actions' },
      { id: 'guest_c', label: 'C', series: 'Custom', preview: '/assets/local-skins/custom/special/guest_c_down_idle.png', sprites_base: '/assets/local-skins/custom/special', chair_actions_base: '/assets/local-skins/custom/chair_actions' },
      { id: 'guest_d', label: 'D', series: 'Custom', preview: '/assets/local-skins/custom/special/guest_d_down_idle.png', sprites_base: '/assets/local-skins/custom/special', chair_actions_base: '/assets/local-skins/custom/chair_actions' },
    ]);
    sim.setBossAvatar({ character_id: 'guest_a' });
    assert.equal(sim.state.boss.avatar.characterId, 'guest_a');
    const firstAgent = sim.state.agents[0];
    const secondAgent = sim.state.agents.find((a) => a.id !== firstAgent.id);
    assert.ok(firstAgent && secondAgent);
    sim.setAgentCharacter(firstAgent.id, 'guest_b');
    assert.equal(firstAgent.avatar.characterId, 'guest_b');
    sim.setAgentCharacters({ [firstAgent.id]: 'guest_c', [secondAgent.id]: 'guest_d' });
    sim.syncWorldData({ blueprint: bp, projects: ['alpha', 'beta', 'gamma', 'delta'], tasks: [], senseData: null });
    const rebuiltFirst = sim.state.agents.find((a) => a.id === firstAgent.id);
    const rebuiltSecond = sim.state.agents.find((a) => a.id === secondAgent.id);
    assert.equal(rebuiltFirst?.avatar.characterId, 'guest_c', 'agent local skin must persist across syncWorldData');
    assert.equal(rebuiltSecond?.avatar.characterId, 'guest_d');
    assert.equal(sim.state.boss.avatar.characterId, 'guest_a', 'Boss local skin must persist across syncWorldData');
    sim.setAgentCharacter(firstAgent.id, '');
    assert.equal(sim.state.agents.find((a) => a.id === firstAgent.id)?.avatar.characterId, '');
    sim.setBossAvatar({ character_id: '' });
    assert.equal(sim.state.boss.avatar.characterId, '');
  } finally {
    setLocalSkins([]);
  }
  // When no local skins exist, unknown/stale character IDs gracefully fall back to original character ('')
  sim.setBossAvatar({ character_id: 'stale_removed_skin' });
  assert.equal(sim.state.boss.avatar.characterId, '');

  // 3. commandBossToRoom from Boss Suite -> Open-Plan Project Pod ('project:dev:alpha')
  // MUST traverse DOOR -> CORRIDOR -> FLOOR with ZERO collider hits!
  const targetRoom = getRoomForTask(fplan, 'dev', 'alpha');
  assert.ok(targetRoom);
  const route = sim.commandBossToRoom(targetRoom.id);
  assert.ok(route.length > 5, 'expected smooth LOS route from Boss Suite to Open-Plan Project Pod');

  let sawCorridor = false;
  for (const wp of route) {
    assert.equal(canStandAtWorldPos(fplan, wp.x, wp.y, 3.5), true, `route waypoint (${wp.x.toFixed(1)},${wp.y.toFixed(1)}) hit solid`);
    const navVal = fplan.navGrid[Math.floor(wp.y / fplan.navCell) * fplan.navCols + Math.floor(wp.x / fplan.navCell)];
    if (navVal === 2) sawCorridor = true;
  }
  assert.equal(sawCorridor, true, 'route must traverse terrazzo concourse CORRIDOR');

  for (let i = 0; i < 600 && sim.state.boss.path.length > 0; i += 1) {
    sim.step(25);
    assertEntityOnWalkableTile(fplan, sim.state.boss, `boss-route-${i}`);
  }

  assert.equal(sim.state.boss.path.length, 0, 'Boss should finish walking to target Open-Plan pod');
  assert.equal(sim.state.boss.roomId, targetRoom.id, 'Boss roomId must equal target Open-Plan pod');
  assert.equal(sim.state.boss.nearRoomId, targetRoom.id);
  assert.equal(sim.state.boss.inBossSuite, false);
  assert.ok(bossRoom && bossRoom.id === 'boss');
});

test('office-sim: real-data task classification, floorplan continuity, multi-seat scaling, untracked workers & inspect', () => {
  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  const sim = createOfficeSim({
    blueprint: bp,
    projects: ['alpha', 'beta'],
    rng: createSeededRng(202),
  });

  const initialFp = sim.state.floorplan;
  // Move Boss slightly so we can verify Boss position survives task-only updates!
  sim.setBossKeys({ left: true });
  sim.step(50);
  sim.step(50);
  sim.setBossKeys({});
  const bossXBefore = sim.state.boss.x;
  const bossYBefore = sim.state.boss.y;

  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha', 'beta'],
    tasks: [
      { id: 'T-1', project: 'alpha', title: 'Core engine work', state: 'running', stage: 'dev', next_action: '實作核心模組 -> 測試' },
      { id: 'T-2', project: 'alpha', title: 'Ready queued task', state: 'ready', stage: 'dev' },
      { id: 'T-3', project: 'alpha', title: 'Blocked by dep', state: 'ready', stage: 'dev', unmet_deps: ['T-1'] },
      { id: 'T-4', project: 'alpha', title: 'Waiting task', state: 'waiting', stage: 'dev' },
      { id: 'T-5', project: 'alpha', title: 'Explicitly blocked', state: 'blocked', stage: 'dev' },
      { id: 'T-6', project: 'beta', title: 'Draft spec', state: 'draft', stage: 'spec' },
      { id: 'T-7', project: 'beta', title: 'Under review', state: 'review', stage: 'review', next_action: '架構審核邊界' },
      { id: 'T-8', project: 'alpha', title: 'CI pending check', state: 'running', stage: 'dev', pr_ci: 'pending' },
      { id: 'T-9', project: 'alpha', title: 'Already closed', state: 'closed', stage: 'done' },
    ],
    senseData: {
      active_workers: [
        { worktree: 'beta-live-dev', project: 'beta', stage: 'dev', agent: 'claude' },
      ],
    },
  });

  // T-1 (dev) and T-8 (project-tagged test) both sit in alpha's pod, so the pod is sized for two desks: every
  // in-progress item routed to a pod gets a seat there (a test worker next to a dev worker used to have none).
  assert.notEqual(sim.state.floorplan, initialFp, 'alpha grows to two desks for its dev + test work');
  assert.equal(sim.state.agents.filter((a) => a.homeRoomId === 'project:dev:alpha').length, 2);
  assert.equal(sim.state.agents.filter((a) => a.homeRoomId === 'project:dev:beta').length, 1);
  assert.equal(sim.state.boss.x, bossXBefore, 'the Boss keeps its place across the rebuild');
  assert.equal(sim.state.boss.y, bossYBefore);

  // Floorplan MUST NOT rebuild when blueprint, projects, and worker seat counts did not change!
  const sizedFp = sim.state.floorplan;
  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha', 'beta'],
    tasks: [
      { id: 'T-1', project: 'alpha', title: 'Core engine work', state: 'running', stage: 'dev', next_action: '實作核心模組 -> 測試' },
      { id: 'T-2', project: 'alpha', title: 'Ready queued task', state: 'ready', stage: 'dev' },
      { id: 'T-3', project: 'alpha', title: 'Blocked by dep', state: 'ready', stage: 'dev', unmet_deps: ['T-1'] },
      { id: 'T-4', project: 'alpha', title: 'Waiting task', state: 'waiting', stage: 'dev' },
      { id: 'T-5', project: 'alpha', title: 'Explicitly blocked', state: 'blocked', stage: 'dev' },
      { id: 'T-6', project: 'beta', title: 'Draft spec', state: 'draft', stage: 'spec' },
      { id: 'T-7', project: 'beta', title: 'Under review', state: 'review', stage: 'review', next_action: '架構審核邊界' },
      { id: 'T-8', project: 'alpha', title: 'CI pending check', state: 'running', stage: 'dev', pr_ci: 'pending' },
      { id: 'T-9', project: 'alpha', title: 'Already closed', state: 'closed', stage: 'done' },
    ],
    senseData: {
      active_workers: [
        { worktree: 'beta-live-dev', project: 'beta', stage: 'dev', agent: 'claude' },
      ],
    },
  });
  assert.equal(sim.state.floorplan, sizedFp, 'floorplan must be preserved when layout signature is unchanged');
  assert.equal(sim.state.boss.x, bossXBefore);
  assert.equal(sim.state.boss.y, bossYBefore);

  const mAlpha = sim.state.roomMetrics['project:dev:alpha'];
  const mBeta = sim.state.roomMetrics['project:dev:beta'];
  const mSpec = sim.state.roomMetrics['dept:spec'];
  const mReview = sim.state.roomMetrics['dept:review'];

  // Note: In v2 Open-Plan (no independent QA Lab), project-tagged pr_ci=pending task T-8 routes cleanly onto alpha's Open-Plan pod!
  assert.equal(mAlpha.activeCount, 2, 'T-1 + T-8 (project-tagged test) active in alpha Open-Plan pod');
  assert.equal(mAlpha.queuedCount, 3, 'T-2 (ready) + T-3 (unmet_deps) + T-4 (waiting, no stall) stay queued/waiting, never red blocked');
  assert.equal(mAlpha.blockedCount, 1, 'only T-5 (blocked) counts as true blocked');
  assert.equal(mAlpha.alertCount, 1, 'T-5 blocked counts as alert');
  assert.equal(mAlpha.isLit, true);

  assert.equal(mSpec.queuedCount, 1, 'T-6 draft routes to spec queuedTasks');
  assert.equal(mSpec.isLit, false, 'idle spec room stays unlit');
  assert.equal(mReview.activeCount, 1, 'T-7 review routes to review gallery');
  assert.equal(mReview.isLit, true);

  // Untracked live worker in senseData.active_workers lights up beta!
  assert.equal(mBeta.activeCount, 1);
  assert.equal(mBeta.isLit, true);
  assert.equal(mBeta.workingTasks[0]._untrackedLive, true);

  // Verify singleton roles including SRE Operator for software-factory!
  const roleByRoom = new Map(sim.state.agents.map((a) => [a.homeRoomId, a.role]));
  assert.equal(roleByRoom.get('dept:spec'), 'commander');
  assert.equal(roleByRoom.get('dept:review'), 'architect');
  assert.equal(roleByRoom.get('dept:done'), 'sre');

  // Authentic status labels from real task fields
  const alphaAgent = sim.state.agents.find((a) => a.homeRoomId === 'project:dev:alpha');
  assert.ok(alphaAgent.activityLabel.includes('實作核心模組'));

  // Scale alpha to 3 parallel working tasks -> rebuilds floorplan with 3 seats & 3 distinct sibling avatars!
  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha', 'beta'],
    tasks: [
      { id: 'T-1', project: 'alpha', title: 'Parallel 1', state: 'running', stage: 'dev' },
      { id: 'T-10', project: 'alpha', title: 'Parallel 2', state: 'claiming', stage: 'dev' },
      { id: 'T-11', project: 'alpha', title: 'Parallel 3', state: 'saved', stage: 'dev' },
    ],
    senseData: null,
  });
  assert.notEqual(sim.state.floorplan, sizedFp, 'floorplan should rebuild when alpha scales from 2 to 3 parallel seats');
  const alphaAgents = sim.state.agents.filter((a) => a.homeRoomId === 'project:dev:alpha');
  assert.equal(alphaAgents.length, 3);
  const avatarSeeds = new Set(alphaAgents.map((a) => a.avatar.seedKey));
  assert.deepEqual([...avatarSeeds].sort(), ['project:alpha', 'project:alpha#2', 'project:alpha#3']);

  // Inspect data for Boss suite & SRE Ops Bay
  const bossInspect = sim.getRoomInspectData('boss');
  assert.equal(bossInspect.summary.totalWorking, 3);
  assert.equal(bossInspect.summary.isSoftwareFactory, true);
  const sreInspect = sim.getRoomInspectData('dept:done');
  assert.equal(sreInspect.label, 'SRE 上線部署室');

  // Non-software blueprint switches terminal role to 'shipper' & isSoftwareFactory = false
  sim.syncWorldData({
    blueprint: BUILTIN_BLUEPRINTS['content-studio'],
    projects: ['vlog', 'podcast'],
    tasks: [{ id: 'CS-1', project: 'vlog', title: 'Draft script', state: 'running', stage: 'draft' }],
    senseData: null,
    activeProjectsOnly: true,
  });
  assert.equal(sim.state.isSoftwareFactory, false);
  const shipperAgent = sim.state.agents.find((a) => a.homeRoomId === 'dept:publish');
  assert.equal(shipperAgent.role, 'shipper');
  assert.ok(sim.state.floorplan.roomsById['project:draft:vlog'], 'active project must remain when activeProjectsOnly=true');
  assert.equal(sim.state.floorplan.roomsById['project:draft:podcast'], undefined, 'idle project must be filtered when activeProjectsOnly=true');
});

test('office-sim: idle agents claim non-overlapping loungeSpots, emit steam/zzz/smoke & dynamically switch activities', () => {
  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  // 10 idle projects + 3 idle non-terminal depts = 13 idle agents (> 9 loungeSpots) to test strict non-overlap!
  const projects = Array.from({ length: 10 }, (_, i) => `p${i + 1}`);
  const sim = createOfficeSim({
    blueprint: bp,
    projects,
    rng: createSeededRng(303),
  });
  sim.syncWorldData({ blueprint: bp, projects, tasks: [], senseData: null });

  const observedParticleKinds = new Set();
  const activitiesByAgent = new Map();
  let sawSmokeOnBalcony = false;
  let sawTvPose = false;
  let sawBoothDoorOpen = false;
  let sawActivitySwitchWalk = false;
  const hadLoungeOnce = new Set();

  // Run 900 ticks @ 30ms so agents walk to lounge, emit particles, and trigger 160..320 tick switches!
  for (let tick = 0; tick < 900; tick += 1) {
    sim.step(30);
    assert.ok(sim.state.particles.length <= 80, 'particles array must stay bounded at <= 80');
    if (sim.state.boothDoorOpen > 0.4) sawBoothDoorOpen = true;

    for (const p of sim.state.particles) {
      observedParticleKinds.add(p.kind);
    }

    // Check strict non-overlapping lounge occupancy on every tick!
    const loungePosKeys = new Set();
    for (const a of sim.state.agents) {
      assertEntityOnWalkableTile(sim.state.floorplan, a, `lounge-agent-${a.id}-t${tick}`);
      if (a.mode === 'lounge') {
        hadLoungeOnce.add(a.id);
        const key = `${Math.round(a.x)},${Math.round(a.y)}`;
        assert.equal(loungePosKeys.has(key), false, `two agents overlapped in lounge at ${key} on tick ${tick}`);
        loungePosKeys.add(key);

        if (!activitiesByAgent.has(a.id)) activitiesByAgent.set(a.id, new Set());
        activitiesByAgent.get(a.id).add(a.activity);

        if (a.activity === 'tv') {
          assert.equal(a.pose, 'tv', 'TV lounge activity must use dedicated seated tv pose');
          sawTvPose = true;
        }
        if (a.activity === 'smoke') {
          const tx = Math.floor(a.x / sim.state.floorplan.tileSize);
          const ty = Math.floor(a.y / sim.state.floorplan.tileSize);
          assert.equal(sim.state.floorplan.grid[ty][tx], TILE_KIND.BALCONY_FLOOR, 'smoking agent must stand inside Glass Smoking Balcony');
          assert.equal(a.pose, 'smoke');
          sawSmokeOnBalcony = true;
        }
      } else if (a.mode === 'to_lounge' && hadLoungeOnce.has(a.id)) {
        sawActivitySwitchWalk = true;
      }
    }
    assert.ok(loungePosKeys.size <= sim.state.floorplan.loungeSpots.length);
  }

  assert.equal(observedParticleKinds.has('steam'), true, 'coffee lounge activity must emit steam particles');
  assert.equal(observedParticleKinds.has('zzz'), true, 'nap lounge activity must emit zzz particles');
  assert.equal(observedParticleKinds.has('smoke'), true, 'smoking balcony activity must emit smoke particles');
  assert.equal(sawSmokeOnBalcony, true, 'an idle agent must occupy the Glass Smoking Balcony');
  assert.equal(sawTvPose, true, 'an idle agent must sit on the sofa with tv pose');
  assert.equal(sawBoothDoorOpen, true, 'smoking booth sliding glass door must open smoothly as agents enter/exit');
  assert.equal(sawActivitySwitchWalk, true, 'idle lounge agents must switch activities after 160..320 ticks');

  // Also verify free-spot lounge activity switching with 4 idle agents (< 9 loungeSpots)
  const smallSim = createOfficeSim({
    blueprint: bp,
    projects: ['alpha'],
    rng: createSeededRng(309),
  });
  smallSim.syncWorldData({ blueprint: bp, projects: ['alpha'], tasks: [], senseData: null });
  const smallActsByAgent = new Map();
  for (let t = 0; t < 1050; t += 1) {
    smallSim.step(30);
    for (const a of smallSim.state.agents) {
      if (a.mode === 'lounge') {
        if (!smallActsByAgent.has(a.id)) smallActsByAgent.set(a.id, new Set());
        smallActsByAgent.get(a.id).add(a.activity);
      }
    }
  }
  const switchedAgents = [...smallActsByAgent.values()].filter((set) => set.size >= 2);
  assert.ok(switchedAgents.length >= 2, 'idle agents with free loungeSpots must switch to distinct lounge activities');

  // Verify instant abort when a real working task arrives in an idle lounging agent's room!
  const loungingAgent = sim.state.agents.find((a) => a.mode === 'lounge' && a.homeRoomId.startsWith('project:dev:'));
  assert.ok(loungingAgent, 'expected at least one project developer lounging');
  const projId = loungingAgent.homeRoomId.split(':')[2];
  sim.syncWorldData({
    blueprint: bp,
    projects,
    tasks: [{ id: 'T-WAKE', project: projId, title: 'Urgent real task', state: 'running', stage: 'dev' }],
    senseData: null,
  });
  assert.equal(loungingAgent.speechBubble, '!', 'real task start must pop ! on lounging agent');
  assert.equal(loungingAgent.mode, 'to_tray', 'lounging agent must immediately route to homeRoom trayTile');
});

test('office-sim: full closed-loop courier dispatch, Lounge ! wakeup -> tray -> desk, rework, ship & dedupe', () => {
  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  const projects = ['alpha', 'beta'];
  const sim = createOfficeSim({
    blueprint: bp,
    projects,
    rng: createSeededRng(404),
  });
  sim.syncWorldData({ blueprint: bp, projects, tasks: [], senseData: null });

  // Let alpha agent walk to Lounge and settle cleanly.
  const alphaRoom = getRoomForTask(sim.state.floorplan, 'dev', 'alpha');
  const alphaAgent = sim.state.agents.find((a) => a.homeRoomId === alphaRoom.id);
  for (let i = 0; i < 350 && alphaAgent.mode !== 'lounge'; i += 1) {
    sim.step(30);
  }
  assert.equal(alphaAgent.mode, 'lounge', 'alpha engineer must be resting in Lounge before handoff');

  // Dispatch real handoff from 2F Boss -> alpha dev room (priority 1 => urgent)
  const accepted1 = sim.ingestHandoffs([
    {
      id: 9001,
      task_id: 'T-LOOP',
      project: 'alpha',
      title: 'Implement courier loop',
      priority: 1,
      from_stage: 'boss',
      to_stage: 'dev',
      direction: 'dispatch',
    },
  ]);
  assert.equal(accepted1, 1);

  // Dedupe: re-ingesting same handoff id MUST return 0!
  const acceptedDup = sim.ingestHandoffs({
    ok: true,
    handoffs: [
      {
        id: 9001,
        task_id: 'T-LOOP',
        project: 'alpha',
        title: 'Implement courier loop',
        priority: 1,
        from_stage: 'boss',
        to_stage: 'dev',
        direction: 'dispatch',
      },
    ],
  });
  assert.equal(acceptedDup, 0, 'duplicate handoff.id must be ignored');

  const courier = sim.state.couriers.find((c) => c.taskId === 'T-LOOP');
  assert.ok(courier, 'idle courier must be dispatched');
  assert.equal(courier.phase, 'pickup');
  assert.equal(courier.sourceRoomId, 'boss');
  assert.equal(courier.targetRoomId, alphaRoom.id);
  assert.equal(courier.urgent, true);
  assert.equal(courier.rework, false);

  const courierPhasesSeen = [];
  const agentModesSeen = [];
  let sawAlertPop = false;
  let sawCarryDocToDesk = false;

  for (let i = 0; i < 800; i += 1) {
    sim.step(25);
    assertEntityOnWalkableTile(sim.state.floorplan, courier, `courier-loop-${i}`);
    assertEntityOnWalkableTile(sim.state.floorplan, alphaAgent, `agent-loop-${i}`);

    if (courierPhasesSeen[courierPhasesSeen.length - 1] !== courier.phase) {
      courierPhasesSeen.push(courier.phase);
    }
    if (agentModesSeen[agentModesSeen.length - 1] !== alphaAgent.mode) {
      agentModesSeen.push(alphaAgent.mode);
    }
    if (alphaAgent.speechBubble === '!' && alphaAgent.pose === 'alert') {
      sawAlertPop = true;
    }
    if (alphaAgent.mode === 'to_desk' && alphaAgent.pose === 'carry_doc') {
      sawCarryDocToDesk = true;
    }
    if (courier.phase === 'idle' && alphaAgent.mode === 'work') {
      break;
    }
  }

  assert.deepEqual(courierPhasesSeen, ['pickup', 'deliver', 'return', 'idle']);
  assert.equal(sawAlertPop, true, 'idle Lounge agent must pop ! alert on courier dropoff');
  assert.equal(sawCarryDocToDesk, true, 'agent must carry folder from trayTile to desk seat');
  assert.equal(agentModesSeen.includes('to_tray'), true);
  assert.equal(agentModesSeen.includes('to_desk'), true);
  assert.equal(alphaAgent.mode, 'work');
  assert.equal(alphaAgent.pose, 'sit_type');
  assert.equal(Math.round(alphaAgent.x), Math.round(alphaRoom.seats[0].wx));
  assert.equal(Math.round(alphaAgent.y), Math.round(alphaRoom.seats[0].wy));

  // Rework handoff: review -> alpha dev (priority 2 => rework=true, urgent=false, red folder)
  const reworkAccepted = sim.ingestHandoffs([
    {
      id: 9002,
      task_id: 'T-LOOP',
      project: 'alpha',
      title: 'Fix review comments',
      priority: 2,
      from_stage: 'review',
      to_stage: 'dev',
      direction: 'rework',
    },
  ]);
  assert.equal(reworkAccepted, 1);
  const reworkCourier = sim.state.couriers.find((c) => c.direction === 'rework');
  assert.ok(reworkCourier);
  assert.equal(reworkCourier.rework, true);
  assert.equal(reworkCourier.urgent, false);
  assert.equal(reworkCourier.docColor, '#c83226');

  // Ship handoff: review -> done (SRE Ops Bay) triggers deployFlash > 0 + celebration particles + SRE celebrate pose!
  const shipAccepted = sim.ingestHandoffs([
    {
      id: 9003,
      task_id: 'T-SHIP',
      project: 'alpha',
      title: 'Release v2.5',
      priority: 0,
      from_stage: 'review',
      to_stage: 'done',
      direction: 'ship',
    },
  ]);
  assert.equal(shipAccepted, 1);

  let sawDeployFlash = false;
  let sawConfetti = false;
  let sawSreCelebrate = false;
  const sreAgent = sim.state.agents.find((a) => a.homeRoomId === 'dept:done');
  assert.ok(sreAgent && sreAgent.role === 'sre');

  for (let i = 0; i < 450; i += 1) {
    sim.step(25);
    const mDone = sim.state.roomMetrics['dept:done'];
    if (mDone.deployFlash > 0) sawDeployFlash = true;
    if (sim.state.particles.some((p) => p.kind === 'confetti' || p.kind === 'spark')) sawConfetti = true;
    if (sreAgent.pose === 'celebrate') sawSreCelebrate = true;
    if (sawDeployFlash && sawConfetti && sawSreCelebrate) break;
  }
  assert.equal(sawDeployFlash, true, 'ship handoff must trigger deployFlash > 0 in SRE Ops Bay');
  assert.equal(sawConfetti, true, 'ship handoff must spawn emerald/gold celebration particles');
  assert.equal(sawSreCelebrate, true, 'ship handoff must trigger SRE Operator celebrate pose');

  // Verify courier pool queueing when 5 handoffs arrive simultaneously (pool max = 3)
  const batch = [];
  for (let k = 0; k < 5; k += 1) {
    batch.push({
      id: 9100 + k,
      task_id: `T-Q-${k}`,
      project: k % 2 === 0 ? 'alpha' : 'beta',
      title: `Batch ${k}`,
      priority: 2,
      from_stage: 'spec',
      to_stage: 'dev',
      direction: 'split',
    });
  }
  assert.equal(sim.ingestHandoffs(batch), 5);
  assert.equal(sim.state.couriers.length, 3, 'courier pool stays capped at 3');
  assert.equal(sim.state.couriers.filter((c) => c.phase !== 'idle').length, 3);
  assert.ok(sim.state.recentLogs.length <= 25, 'recentLogs must stay bounded at <= 25');

  // Verify seenHandoffIds bounded cap (300): after >300 unique ids, oldest id evicts cleanly without unbounded growth
  const many = [];
  for (let i = 0; i < 310; i += 1) {
    many.push({
      id: 20000 + i,
      task_id: `T-CAP-${i}`,
      project: 'alpha',
      from_stage: 'spec',
      to_stage: 'dev',
      direction: 'advance',
    });
  }
  assert.equal(sim.ingestHandoffs(many), 310);
  // Latest id is still deduped (0), while earliest id (20000) was evicted past cap 300 (1)
  assert.equal(sim.ingestHandoffs([many[309]]), 0, 'recent handoff id within cap 300 must remain deduped');
  assert.equal(sim.ingestHandoffs([many[0]]), 1, 'oldest handoff id beyond cap 300 should evict cleanly');
  assert.ok(sim.state.recentLogs.length <= 25, 'recentLogs must remain bounded <= 25 under burst');
});

test('office-sim: fallback syncWorldData diffing triggers courier once and dedupes against ingestHandoffs', () => {
  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  const projects = ['alpha'];
  const sim = createOfficeSim({ blueprint: bp, projects, rng: createSeededRng(505) });

  // Initial sync does NOT trigger spurious couriers
  sim.syncWorldData({
    blueprint: bp,
    projects,
    tasks: [{ id: 'T-DIFF', project: 'alpha', title: 'Move me', state: 'running', stage: 'dev' }],
  });
  assert.equal(sim.state.couriers.filter((c) => c.phase !== 'idle').length, 0);

  // Subsequent sync moves T-DIFF from dev -> review without ingestHandoffs -> fallback diff dispatches 1 courier!
  sim.syncWorldData({
    blueprint: bp,
    projects,
    tasks: [{ id: 'T-DIFF', project: 'alpha', title: 'Move me', state: 'review', stage: 'review' }],
  });
  const active1 = sim.state.couriers.filter((c) => c.phase !== 'idle');
  assert.equal(active1.length, 1);
  assert.equal(active1[0].sourceRoomId, 'project:dev:alpha');
  assert.equal(active1[0].targetRoomId, 'dept:review');

  // Now ingestHandoffs arrives for review -> done FIRST, followed by syncWorldData -> zero double-couriers!
  sim.ingestHandoffs([
    {
      id: 777,
      task_id: 'T-DIFF',
      project: 'alpha',
      title: 'Move me',
      from_stage: 'review',
      to_stage: 'done',
      direction: 'ship',
    },
  ]);
  const countAfterIngest = sim.state.couriers.filter((c) => c.phase !== 'idle').length;
  assert.equal(countAfterIngest, 2);

  sim.syncWorldData({
    blueprint: bp,
    projects,
    tasks: [{ id: 'T-DIFF', project: 'alpha', title: 'Move me', state: 'closed', stage: 'done' }],
  });
  assert.equal(
    sim.state.couriers.filter((c) => c.phase !== 'idle').length,
    countAfterIngest,
    'fallback diffing must NOT dispatch a duplicate courier for a transition already ingested',
  );
});

test('office-sim: 8-step Demo Choreography completes full cycle and restores real world cleanly with zero leaks', () => {
  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  const realProjects = [{ id: 'realproj', label: 'Real Project' }];
  const realTasks = [
    { id: 'REAL-100', project: 'realproj', title: 'Production task', state: 'running', stage: 'dev' },
    { id: 'REAL-101', project: 'realproj', title: 'Real queued', state: 'ready', stage: 'dev' },
  ];

  const sim = createOfficeSim({
    blueprint: bp,
    projects: realProjects,
    rng: createSeededRng(606),
  });
  sim.syncWorldData({ blueprint: bp, projects: realProjects, tasks: realTasks, senseData: null });
  assert.ok(sim.state.floorplan.roomsById['project:dev:realproj']);
  assert.equal(sim.state.roomMetrics['project:dev:realproj'].activeCount, 1);

  // Enter Demo Mode
  sim.setDemoMode(true);
  assert.equal(sim.state.demoMode, true);
  assert.equal(sim.state.demoStep, 0);
  assert.ok(sim.state.demoCaption.length > 5);

  // Step 0 immediately showcases active rooms + diverse Atrium Lounge staff!
  const step0LoungeActs = new Set(sim.state.agents.filter((a) => a.mode === 'lounge').map((a) => a.activity));
  assert.equal(step0LoungeActs.has('coffee'), true);
  assert.equal(step0LoungeActs.has('tv'), true);
  assert.equal(step0LoungeActs.has('nap'), true);
  assert.equal(step0LoungeActs.has('smoke'), true);

  const visitedSteps = new Set([sim.state.demoStep]);
  const captionsByStep = new Map([[sim.state.demoStep, sim.state.demoCaption]]);
  let sawDemoBossDispatch = false;
  let sawDemoParallelSplit = false;
  let sawDemoRework = false;
  let sawDemoShipDeploy = false;
  let sawDemoWakeup = false;
  let sawDemoStep7DeltaToLounge = false;

  // Step through all 8 demo steps + wrap back to 0 (9 * DEMO_STEP_DURATION_MS)
  const dt = 50;
  const totalSteps = Math.ceil((DEMO_STEP_DURATION_MS * (DEMO_STEP_COUNT + 0.5)) / dt);
  for (let i = 0; i < totalSteps; i += 1) {
    sim.step(dt);
    visitedSteps.add(sim.state.demoStep);
    captionsByStep.set(sim.state.demoStep, sim.state.demoCaption);

    for (const c of sim.state.couriers) {
      if (c.phase !== 'idle') {
        assertEntityOnWalkableTile(sim.state.floorplan, c, `demo-courier-${i}`);
        if (c.direction === 'dispatch' && c.sourceRoomId === 'boss') sawDemoBossDispatch = true;
        if (c.direction === 'rework' && c.rework) sawDemoRework = true;
      }
    }
    if (sim.state.couriers.filter((c) => c.direction === 'split').length >= 2) {
      sawDemoParallelSplit = true;
    }
    if ((sim.state.roomMetrics['dept:done']?.deployFlash || 0) > 0) {
      sawDemoShipDeploy = true;
    }
    if (sim.state.agents.some((a) => a.speechBubble === '!' || a.mode === 'to_tray')) {
      sawDemoWakeup = true;
    }
    if (sim.state.demoStep === 7) {
      const deltaAg = sim.state.agents.find((a) => a.homeRoomId === 'project:dev:delta');
      if (deltaAg && (deltaAg.mode === 'to_lounge' || deltaAg.mode === 'lounge')) {
        sawDemoStep7DeltaToLounge = true;
      }
    }
  }

  for (let s = 0; s < DEMO_STEP_COUNT; s += 1) {
    assert.equal(visitedSteps.has(s), true, `Demo must advance cleanly through step ${s}`);
    assert.ok((captionsByStep.get(s) || '').length > 5, `Demo step ${s} must provide a caption`);
  }
  assert.equal(sawDemoBossDispatch, true, 'Demo step 2 must dispatch courier from 2F Boss Office');
  assert.equal(sawDemoParallelSplit, true, 'Demo step 3 must fan out 2 parallel couriers from Commander');
  assert.equal(sawDemoWakeup, true, 'Demo must wake idle Lounge engineers with ! pickup loop');
  assert.equal(sawDemoRework, true, 'Demo step 6 must send red-stamped rework courier');
  assert.equal(sawDemoShipDeploy, true, 'Demo step 7 must trigger SRE deployFlash celebration');
  assert.equal(sawDemoStep7DeltaToLounge, true, 'Demo step 8 must send idle delta engineer back to Lounge');

  // Exit Demo Mode -> real world MUST restore cleanly with ZERO leaked demo tasks or demo projects!
  sim.setDemoMode(false);
  assert.equal(sim.state.demoMode, false);
  assert.equal(sim.state.demoCaption, '');
  assert.equal(sim.state.demoStep, 0);
  assert.ok(sim.state.floorplan.roomsById['project:dev:realproj'], 'real project room must be restored');
  assert.equal(sim.state.floorplan.roomsById['project:dev:alpha'], undefined, 'demo project alpha must NOT leak');
  assert.equal(sim.state.roomMetrics['project:dev:realproj'].activeCount, 1);
  assert.equal(sim.state.roomMetrics['project:dev:realproj'].workingTasks[0].id, 'REAL-100');
  assert.equal(sim.state.roomMetrics['project:dev:realproj'].queuedCount, 1);

  for (const roomId of Object.keys(sim.state.roomMetrics)) {
    const m = sim.state.roomMetrics[roomId];
    for (const t of [...m.workingTasks, ...m.queuedTasks, ...m.blockedTasks]) {
      assert.equal(String(t.id || '').startsWith('demo-'), false, `leaked demo task ${t.id} in ${roomId}`);
    }
  }
  for (const a of sim.state.agents) {
    assert.equal(String(a.taskId || '').startsWith('demo-'), false, `leaked demo taskId on agent ${a.id}`);
  }
  assert.equal(sim.state.couriers.every((c) => c.phase === 'idle'), true, 'no demo couriers left running after exit');
});

test('office-sim v2 Wave B: 18-project 16-seat multi-floor setFloor(1), autonomous roaming idle couriers, pickup at mailroom_1, nearbyBot, triggerBotReply & 5 proximity frameless glass doors', () => {
  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  const projects = Array.from({ length: 18 }, (_, i) => `p${i + 1}`);
  const sim = createOfficeSim({ blueprint: bp, projects, rng: createSeededRng(707) });
  sim.syncWorldData({ blueprint: bp, projects, tasks: [], senseData: null });

  assert.equal(sim.state.floorplan.worldW, 2240);
  assert.equal(sim.state.floorplan.worldH, 1472);
  assert.equal(sim.state.floorIndex, 0);
  assert.equal(sim.state.totalFloors, 2);
  assert.equal(sim.state.floorplan.projectPods.length, 16, 'F1 must render 4 complete 4-desk rows (16 seats)');

  // 1. Autonomous Roaming Idle Couriers: all idle couriers start empty-handed (carrying=false) and stroll between waypoints!
  assert.equal(sim.state.couriers.every((c) => c.phase === 'idle' && c.carrying === false), true, 'idle couriers must be empty-handed (carrying=false)');
  const initialCourierPos = sim.state.couriers.map((c) => ({ id: c.id, x: c.x, y: c.y }));
  let sawCourierRoamWalk = false;
  for (let i = 0; i < 220; i += 1) {
    sim.step(30);
    for (const c of sim.state.couriers) {
      assert.equal(c.carrying, false, 'roaming idle courier must NEVER hold paper stack');
      const prev = initialCourierPos.find((p) => p.id === c.id);
      if (prev && Math.hypot(c.x - prev.x, c.y - prev.y) > 40) sawCourierRoamWalk = true;
    }
  }
  assert.equal(sawCourierRoamWalk, true, 'idle couriers must autonomously stroll between pleasant waypoints');

  // 2. Dispatch courier -> nearest idle courier jogs to mailroom_1 (pickup), picks up docs (carrying=true), delivers to p8!
  const accepted = sim.ingestHandoffs([
    {
      id: 8801,
      task_id: 'T-POD8',
      project: 'p8',
      title: 'Open-Plan pod delivery test',
      priority: 1,
      from_stage: 'boss',
      to_stage: 'dev',
      direction: 'dispatch',
    },
  ]);
  assert.equal(accepted, 1);

  const runner = sim.state.couriers.find((c) => c.taskId === 'T-POD8');
  assert.ok(runner, 'expected nearest idle courier assigned to T-POD8');
  assert.equal(runner.bundleKind, 'normal');
  assert.ok(runner.bundleCount >= 1 && runner.bundleCount <= 4);

  let sawPickupCarryingTrue = false;
  let sawDropoffPause = false;
  let sawToast = false;
  let sawStackPulse = false;
  let sawCounterPulse = false;

  for (let i = 0; i < 1200; i += 1) {
    sim.step(25);
    assertEntityOnWalkableTile(sim.state.floorplan, runner, `pod8-courier-${i}`);
    if (runner.phase === 'deliver' && runner.carrying === true) sawPickupCarryingTrue = true;
    if (runner.phase === 'deliver' && runner.dropoffTimer > 0) sawDropoffPause = true;
    if (sim.state.particles.some((p) => p.kind === 'toast' && p.text === '送達 +1')) sawToast = true;
    if ((sim.state.roomMetrics['project:dev:p8']?.stackPulse || 0) > 0) sawStackPulse = true;
    if ((sim.state.roomMetrics['project:dev:p8']?.counterPulse || 0) > 0) sawCounterPulse = true;
    if (runner.phase === 'idle') break;
  }

  assert.equal(sawPickupCarryingTrue, true, 'courier must pick up docs (carrying=true) before delivering');
  assert.equal(sawDropoffPause, true, 'courier must perform 0.45s pod dropoff pause');
  assert.equal(sawToast, true, 'courier dropoff must emit floating 送達 +1 toast');
  assert.equal(sawStackPulse, true, 'courier dropoff must pulse target room stackPulse');
  assert.equal(sawCounterPulse, true, 'courier dropoff must trigger Desk Digital Counter counterPulse!');
  assert.equal(runner.carrying, false, 'courier must return to empty-handed roaming after dropoff');

  // 3. Scenic Elevator F1 -> F2 switch preserves Boss position & shows projects p17..p18 (plus 6 empty desks = 8 seats = 2 full rows)!
  const bossBeforeX = sim.state.boss.x;
  const bossBeforeY = sim.state.boss.y;
  const newFloor = sim.setFloor(1);
  assert.equal(newFloor, 1);
  assert.equal(sim.state.floorIndex, 1);
  assert.equal(sim.state.floorplan.floorIndex, 1);
  assert.deepEqual(
    sim.state.floorplan.projectPods.filter((p) => !p.empty).map((p) => p.projectId),
    ['p17', 'p18'],
  );
  assert.equal(sim.state.floorplan.projectPods.length, 8, 'F2 must render 2 complete 4-desk rows (2 occupied + 6 empty)');
  assert.equal(sim.state.boss.x, bossBeforeX);
  assert.equal(sim.state.boss.y, bossBeforeY);
  // Switch back to F1
  assert.equal(sim.setFloor(0), 0);
  assert.equal(sim.state.floorplan.projectPods.length, 16);

  // 4. Smooth Proximity Frameless Glass Door Open/Close Animation (Boss Suite doorway x=808..942, y=574)
  assert.deepEqual(Object.keys(sim.state.doorOpen).sort(), ['balcony', 'boss', 'review', 'sre', 'war']);
  // Move Boss right to Boss Suite doorway -> doorOpen.boss must smoothly rise toward 1.0!
  sim.state.boss.x = 875;
  sim.state.boss.y = 570;
  sim.state.boss.path = [];
  for (let i = 0; i < 20; i += 1) sim.step(25);
  assert.ok(sim.state.doorOpen.boss >= 0.9, `doorOpen.boss must rise toward 1 when Boss approaches (got ${sim.state.doorOpen.boss})`);
  // Move Boss far away (and move agents/couriers away from boss door) -> doorOpen.boss must smoothly settle toward 0.0!
  sim.state.boss.x = 400;
  sim.state.boss.y = 716;
  // The door opens for anyone within its trigger radius of the doorway span (x 808..942 at y 574), a walker who
  // is only passing included. "Nobody nearby" therefore has to hold for the whole settle time, not just at its start.
  const nearBossDoor = (e) => Math.hypot(e.x - Math.max(808, Math.min(942, e.x)), e.y - 574) < 160;
  const keepEveryoneAwayFromBossDoor = () => {
    for (const c of sim.state.couriers) {
      if (nearBossDoor(c)) {
        c.x = 1520;
        c.y = 864;
        c.path = [];
      }
    }
    for (const a of sim.state.agents) {
      if (nearBossDoor(a)) {
        a.x = 448;
        a.y = 448;
        a.path = [];
      }
    }
  };
  for (let i = 0; i < 24; i += 1) {
    keepEveryoneAwayFromBossDoor();
    sim.step(25);
  }
  assert.ok(sim.state.doorOpen.boss <= 0.1, `doorOpen.boss must settle toward 0 when nobody is nearby (got ${sim.state.doorOpen.boss})`);

  // 5. Wave B nearbyBot detection & triggerBotReply ('收到，馬上處理！')
  const targetAg = sim.state.agents.find((a) => a.homeRoomId === 'project:dev:p1');
  assert.ok(targetAg);
  sim.state.boss.x = targetAg.x;
  sim.state.boss.y = targetAg.y + 42;
  sim.step(25);
  assert.ok(sim.state.nearbyBot && sim.state.nearbyBot.id === targetAg.id, 'nearbyBot must detect closest interactive Bot');
  const replied = sim.triggerBotReply(targetAg.id, '收到，馬上處理！', { project: 'p1', taskTitle: '修 bug' });
  assert.equal(replied, true);
  assert.deepEqual(targetAg.speechBubble, { text: '收到，馬上處理！', tone: 'success' });

  // 6. Verify SRE ship sets sreDeployFlash (~1.6s) & release bundleKind + 上線交付 toast
  sim.ingestHandoffs([
    {
      id: 8802,
      task_id: 'T-SRE',
      project: 'p8',
      title: 'Ship p8',
      priority: 0,
      from_stage: 'review',
      to_stage: 'done',
      direction: 'ship',
    },
  ]);
  const shipper = sim.state.couriers.find((c) => c.taskId === 'T-SRE');
  assert.equal(shipper.bundleKind, 'release');
  let sawSreFlash = false;
  let sawShipToast = false;
  for (let i = 0; i < 600; i += 1) {
    sim.step(25);
    if (sim.state.sreDeployFlash > 1.0) sawSreFlash = true;
    if (sim.state.particles.some((p) => p.kind === 'toast' && p.text === '上線交付')) sawShipToast = true;
    if (sawSreFlash && sawShipToast) break;
  }
  assert.equal(sawSreFlash, true, 'SRE delivery must trigger state.sreDeployFlash (1.6s)');
  assert.equal(sawShipToast, true, 'SRE delivery must emit 上線交付 toast');
});

test('office-sim v5/v2: 4-phase interaction lifecycle (APPROACHING -> ENTERING -> PERFORMING -> EXITING), Boss Desk, Outdoor Balcony & Sofa TV', () => {
  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  const sim = createOfficeSim({ blueprint: bp, projects: ['alpha'], rng: createSeededRng(808) });

  // Verify idle top-suite staff (spec, review) remain cleanly seated at their primary desks at t=0..0.75s
  const specAgent = sim.state.agents.find((a) => a.homeRoomId === 'dept:spec');
  const revAgent = sim.state.agents.find((a) => a.homeRoomId === 'dept:review');
  const specSeat = sim.state.floorplan.roomsById['dept:spec'].seats[0];
  const revSeat = sim.state.floorplan.roomsById['dept:review'].seats[0];
  for (let t = 0; t < 30; t += 1) sim.step(25);
  assert.equal(Math.round(specAgent.x), Math.round(specSeat.seatPoint.wx), 'Commander must remain seated inside War Room on startup');
  assert.equal(Math.round(specAgent.y), Math.round(specSeat.seatPoint.wy));
  assert.equal(Math.round(revAgent.x), Math.round(revSeat.seatPoint.wx), 'Reviewer must remain seated inside Review Studio on startup');
  assert.equal(Math.round(revAgent.y), Math.round(revSeat.seatPoint.wy));

  // Keep background agents busy at desks so Boss station interactions are isolated deterministically
  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha'],
    tasks: [
      { id: 'V5-S', project: 'alpha', title: 'Spec', state: 'running', stage: 'spec' },
      { id: 'V5-D', project: 'alpha', title: 'Dev', state: 'running', stage: 'dev' },
      { id: 'V5-R', project: 'alpha', title: 'Rev', state: 'review', stage: 'review' },
    ],
    senseData: null,
  });

  // 0. Boss clicks own Executive Desk -> smoothly sits behind mahogany desk!
  sim.commandBossToStation('boss_desk');
  for (let i = 0; i < 160; i += 1) {
    sim.step(25);
    if (sim.state.boss.interactPhase === 'PERFORMING' && sim.state.boss.interactStationId === 'boss_desk') break;
  }
  assert.equal(sim.state.boss.interactPhase, 'PERFORMING');
  assert.equal(sim.state.boss.interactStationId, 'boss_desk');
  assert.equal(sim.state.boss.inChair, true);

  // 1. Boss clicks Outdoor Night Skyline Balcony -> runs EXITING (boss_desk) -> APPROACHING -> ENTERING -> PERFORMING (smoke)!
  const smokeRoute = sim.commandBossToStation('lounge_smoke_1');
  assert.ok(smokeRoute.length > 5);

  const phasesSeen = new Set([sim.state.boss.interactPhase]);
  for (let i = 0; i < 650; i += 1) {
    sim.step(25);
    phasesSeen.add(sim.state.boss.interactPhase);
    assertEntityOnWalkableTile(sim.state.floorplan, sim.state.boss, `boss-balcony-${i}`);
    if (sim.state.boss.interactPhase === 'PERFORMING' && sim.state.boss.interactStationId === 'lounge_smoke_1') {
      break;
    }
  }
  assert.equal(phasesSeen.has('EXITING'), true, 'Boss must EXIT boss_desk before walking');
  assert.equal(phasesSeen.has('APPROACHING'), true, 'Boss must APPROACH Outdoor Balcony entryPoint');
  assert.equal(phasesSeen.has('ENTERING'), true, 'Boss must ENTER Outdoor Balcony smoothly');
  assert.equal(sim.state.boss.interactPhase, 'PERFORMING');
  assert.equal(sim.state.boss.pose, 'smoke');

  // 2. Boss clicks Sofa TV -> EXITING balcony -> smoothly sits in charcoal sofa watching HUGE 256x144 TV!
  sim.commandBossToStation('lounge_tv_1');
  for (let i = 0; i < 400; i += 1) {
    sim.step(25);
    if (sim.state.boss.interactPhase === 'PERFORMING' && sim.state.boss.interactStationId === 'lounge_tv_1') {
      break;
    }
  }
  assert.equal(sim.state.boss.interactPhase, 'PERFORMING');
  assert.equal(sim.state.boss.pose, 'tv');

  // 3. Pressing WASD while seated in Sofa cleanly triggers EXITING back to entryPoint before free walking!
  sim.setBossKeys({ up: true });
  assert.equal(sim.state.boss.interactPhase, 'EXITING');
  for (let i = 0; i < 30; i += 1) sim.step(25);
  assert.equal(sim.state.boss.interactPhase, 'NONE');
  assert.equal(canStandAtWorldPos(sim.state.floorplan, sim.state.boss.x, sim.state.boss.y, 7), true);
  sim.setBossKeys({});
});

test('office-sim Route-A: 5-emotion state machine (rush/think/frustrated/happy/rock) & live occupiedSeatKeys tracking', () => {
  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  const sim = createOfficeSim({
    blueprint: bp,
    projects: ['alpha', 'beta', 'gamma'],
    rng: createSeededRng(707),
  });
  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha', 'beta', 'gamma'],
    tasks: [
      { id: 'EMO-RUN', project: 'alpha', title: 'Active sprint', state: 'running', stage: 'dev' },
      { id: 'EMO-BLK', project: 'beta', title: 'Stuck CI build', state: 'running', pr_ci: 'fail', stage: 'dev' },
      { id: 'EMO-REV', project: 'gamma', title: 'PR review', state: 'review', stage: 'review' },
      { id: 'EMO-SPEC', project: 'alpha', title: 'Spec plan', state: 'running', stage: 'spec' },
    ],
    senseData: null,
  });

  // Step briefly so seat emotions & occupancy settle
  for (let i = 0; i < 10; i += 1) sim.step(25);

  const alphaAgent = sim.state.agents.find((a) => a.homeRoomId === 'project:dev:alpha');
  const betaAgent = sim.state.agents.find((a) => a.homeRoomId === 'project:dev:beta');
  const revAgent = sim.state.agents.find((a) => a.homeRoomId === 'dept:review');
  const sreAgent = sim.state.agents.find((a) => a.homeRoomId === 'dept:done');
  assert.ok(alphaAgent && betaAgent && revAgent && sreAgent);

  // Occupied seat keys track seated agents cleanly (incl. South Wing & Hub decoupled seats!)
  assert.ok(sim.state.occupiedSeatKeys instanceof Set);
  assert.equal(alphaAgent.inChair, true);
  assert.ok(alphaAgent.seatKey && sim.state.occupiedSeatKeys.has(alphaAgent.seatKey), 'seated alpha dev seatKey must be in occupiedSeatKeys');
  assert.equal(revAgent.inChair, true);
  assert.ok(revAgent.seatKey && sim.state.occupiedSeatKeys.has(revAgent.seatKey), 'seated review decoupled chair must be in occupiedSeatKeys');

  // 1. Running task -> rush / think / rock
  assert.ok(['rush', 'think', 'rock'].includes(alphaAgent.seatEmotion), `unexpected running emotion: ${alphaAgent.seatEmotion}`);
  // 2. Failing / blocked alert task -> frustrated / think
  assert.ok(['frustrated', 'think'].includes(betaAgent.seatEmotion), `unexpected blocked emotion: ${betaAgent.seatEmotion}`);
  // 3. Review stage -> think
  assert.equal(revAgent.seatEmotion, 'think');
  // 4. Boss clicks Executive Desk -> sits behind mahogany desk with rock/think emotion!
  sim.commandBossToStation('boss_desk');
  for (let i = 0; i < 160; i += 1) {
    sim.step(25);
    if (sim.state.boss.interactPhase === 'PERFORMING' && sim.state.boss.interactStationId === 'boss_desk') break;
  }
  assert.equal(sim.state.boss.inChair, true);
  assert.ok(['rock', 'think'].includes(sim.state.boss.seatEmotion));

  // 5. Ship handoff triggers happy celebration emotion on SRE!
  sim.ingestHandoffs([
    {
      id: 9901,
      task_id: 'EMO-SHIP',
      project: 'alpha',
      title: 'Ship Route A',
      priority: 1,
      from_stage: 'review',
      to_stage: 'done',
      direction: 'ship',
    },
  ]);
  let sawHappySre = false;
  for (let i = 0; i < 420; i += 1) {
    sim.step(25);
    if (sreAgent.seatEmotion === 'happy') {
      sawHappySre = true;
      break;
    }
  }
  assert.equal(sawHappySre, true, 'shipped release must trigger happy emotion');

  // 6. When alpha task finishes (closed -> agent leaves desk to lounge), seatKey is removed from occupiedSeatKeys!
  const savedAlphaSeatKey = alphaAgent.seatKey;
  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha', 'beta', 'gamma'],
    tasks: [
      { id: 'EMO-RUN', project: 'alpha', title: 'Active sprint', state: 'closed', stage: 'done' },
      { id: 'EMO-BLK', project: 'beta', title: 'Stuck CI build', state: 'running', pr_ci: 'fail', stage: 'dev' },
      { id: 'EMO-REV', project: 'gamma', title: 'PR review', state: 'review', stage: 'review' },
    ],
    senseData: null,
  });
  for (let i = 0; i < 80; i += 1) sim.step(25);
  assert.equal(sim.state.occupiedSeatKeys.has(savedAlphaSeatKey), false, 'vacated decoupled seat must be removed from occupiedSeatKeys');

  // 7. Demo mode showcases all 5 emotions across seated staff
  sim.setDemoMode(true);
  for (let i = 0; i < 6; i += 1) sim.step(25);
  const demoEmotions = new Set(sim.state.agents.filter((a) => a.inChair).map((a) => a.seatEmotion));
  for (const emo of ['rush', 'think', 'frustrated', 'happy', 'rock']) {
    assert.ok(demoEmotions.has(emo), `Demo mode must visibly showcase '${emo}' emotion across seated cast`);
  }
  sim.setDemoMode(false);

  // 8. Distance-driven walkDistPx tracking on Boss & agents (accumulates while walking, resets cleanly after >0.15s idle)
  assert.equal(sim.state.boss.walkDistPx, 0);
  sim.setBossKeys({ left: true });
  for (let i = 0; i < 20; i += 1) sim.step(25);
  assert.ok(sim.state.boss.walkDistPx > 10, `Expected Boss walkDistPx > 10 while moving, got ${sim.state.boss.walkDistPx}`);
  sim.setBossKeys({});
  for (let i = 0; i < 12; i += 1) sim.step(25); // 300ms idle > 150ms reset threshold
  assert.equal(sim.state.boss.walkDistPx, 0, 'walkDistPx must reset smoothly to 0 after >0.15s idle');
});

test('office-sim: live SRE deploy routing, live SRE agent states, in-room deploy close flash without self-courier & standalone sre exclusion', () => {
  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  const sim = createOfficeSim({
    blueprint: bp,
    projects: ['alpha', 'beta', 'ops', 'sre'],
    rng: createSeededRng(4972),
  });

  // Standalone ops/sre projects must NOT spawn empty dev pods on startup
  assert.ok(sim.state.floorplan.roomsById['project:dev:alpha']);
  assert.ok(sim.state.floorplan.roomsById['project:dev:beta']);
  assert.equal(sim.state.floorplan.roomsById['project:dev:ops'], undefined, 'ops must not spawn an empty dev pod');
  assert.equal(sim.state.floorplan.roomsById['project:dev:sre'], undefined, 'sre must not spawn an empty dev pod');

  const sreAgent = sim.state.agents.find((a) => a.homeRoomId === 'dept:done');
  assert.ok(sreAgent && sreAgent.role === 'sre');

  // 1. Live running deploy task for alpha + active worker stage inference (keeping -dev- priority over -test-)
  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha', 'beta', 'ops', 'sre'],
    tasks: [
      {
        id: 'DEP-1',
        project: 'alpha',
        title: 'Rollout gateway v2',
        state: 'running',
        stage: 'deploy',
        next_action: '執行正式機滾動部署',
      },
      {
        id: 'DEV-TESTFIX',
        project: 'beta',
        title: 'Fix flaky test helper',
        state: 'running',
        live_worker: 'beta-dev-testfix',
      },
      {
        id: 'SRE-READY',
        project: 'sre',
        title: 'Inspect remote node',
        state: 'ready',
      },
    ],
    senseData: {
      active_workers: [
        { worktree: 'beta-dev-testfix', project: 'beta', task_id: 'DEV-TESTFIX' },
        { worktree: 'remote-sre', project: 'sre', task_id: 'DEP-1' },
      ],
    },
  });

  // Standalone "sre" project with non-dev tasks still does NOT spawn an empty dev pod
  assert.equal(sim.state.floorplan.roomsById['project:dev:sre'], undefined);
  assert.equal(sim.state.floorplan.roomsById['project:dev:ops'], undefined);

  const mSre = sim.state.roomMetrics['dept:done'];
  const mAlpha = sim.state.roomMetrics['project:dev:alpha'];
  const mBeta = sim.state.roomMetrics['project:dev:beta'];

  assert.equal(mSre.activeCount, 1, 'deploy task must light up SRE Server Room');
  assert.equal(mSre.queuedCount, 1, 'standalone sre ready task must route to SRE queuedTasks');
  assert.equal(mSre.isLit, true);
  assert.equal(mSre.workingTasks[0].id, 'DEP-1');
  assert.equal(mAlpha.activeCount, 0, 'alpha deploy task must route to SRE room, not alpha dev pod');
  assert.equal(mBeta.activeCount, 1, 'explicit -dev- worker token must keep dev priority over incidental -test-');

  // Live SRE agent binds working deploy task details & authentic bubble
  assert.equal(sreAgent.taskId, 'DEP-1');
  assert.equal(sreAgent.taskTitle, 'Rollout gateway v2');
  assert.equal(sreAgent.mode, 'work');
  assert.equal(sreAgent.pose, 'sit_type');
  assert.equal(sreAgent.activity, 'work');
  assert.ok(sreAgent.activityLabel.includes('執行正式機滾動部署'));
  assert.equal(typeof sreAgent.speechBubble, 'string');
  assert.ok(sreAgent.speechBubble.length > 0);

  // 2. Closing a deploy task ALREADY inside SRE room must trigger sreDeployFlash + celebration with ZERO self-courier!
  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha', 'beta', 'ops', 'sre'],
    tasks: [
      {
        id: 'DEP-1',
        project: 'alpha',
        title: 'Rollout gateway v2',
        state: 'closed',
        stage: 'deploy',
      },
      {
        id: 'SRE-READY',
        project: 'sre',
        title: 'Inspect remote node',
        state: 'ready',
      },
    ],
    senseData: null,
  });

  assert.ok(sim.state.sreDeployFlash > 1.0, 'closing deploy task inside SRE room must trigger sreDeployFlash');
  assert.ok(sim.state.roomMetrics['dept:done'].deployFlash > 0, 'closing deploy task inside SRE room must trigger metrics.deployFlash');
  assert.equal(sreAgent.pose, 'celebrate', 'SRE agent must celebrate when in-room deploy task closes');
  assert.equal(sreAgent.speechBubble, '上線完成!');
  assert.equal(
    sim.state.couriers.filter((c) => c.phase !== 'idle').length,
    0,
    'closing task already inside SRE room must NOT spawn a zero-distance self-courier',
  );

  // Advance past celebration timer -> SRE agent transitions cleanly to queued deploy count!
  for (let i = 0; i < 70; i += 1) sim.step(25);
  assert.equal(sreAgent.taskId, null);
  assert.equal(sreAgent.activity, 'work');
  assert.equal(sreAgent.activityLabel, '待部署佇列（1 筆）');
  assert.equal(sreAgent.speechBubble, null);

  // 3. Blocked deploy task sets SRE alert state & keeps SRE room lit
  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha', 'beta', 'ops', 'sre'],
    tasks: [
      {
        id: 'SRE-BLK',
        project: 'sre',
        title: '憑證續期受阻',
        state: 'blocked',
        next_action: '重啟憑證代理',
      },
    ],
    senseData: null,
  });

  const mSreBlocked = sim.state.roomMetrics['dept:done'];
  assert.equal(mSreBlocked.activeCount, 0);
  assert.equal(mSreBlocked.blockedCount, 1);
  assert.equal(mSreBlocked.isLit, true, 'blocked deploy task must keep SRE room lit');
  assert.equal(sreAgent.taskId, 'SRE-BLK');
  assert.equal(sreAgent.taskTitle, '憑證續期受阻');
  assert.equal(sreAgent.activity, 'alert');
  assert.equal(sreAgent.activityLabel, 'SRE 維運受阻');
  assert.equal(typeof sreAgent.speechBubble, 'string');
  assert.ok(sreAgent.speechBubble.includes('重啟憑證代理'));

  // 4. Completely idle SRE room returns to calm standby
  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha', 'beta', 'ops', 'sre'],
    tasks: [],
    senseData: null,
  });
  assert.equal(sreAgent.taskId, null);
  assert.equal(sreAgent.taskTitle, '');
  assert.equal(sreAgent.activity, 'work');
  assert.equal(sreAgent.activityLabel, '監控正式機健康度');
  assert.equal(sreAgent.speechBubble, null);

  // 5. Transition review -> deploy spawns a real courier from dept:review -> dept:done,
  // and explicit stage="dev" on project="sre" DOES allow an sre dev pod!
  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha', 'beta', 'sre'],
    tasks: [
      { id: 'FLOW-1', project: 'alpha', title: 'Alpha release', state: 'review', stage: 'review' },
      { id: 'SRE-DEV', project: 'sre', title: 'Build SRE CLI tool', state: 'running', stage: 'dev' },
    ],
    senseData: null,
  });
  assert.ok(sim.state.floorplan.roomsById['project:dev:sre'], 'explicit dev task for sre must allocate dev pod');

  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha', 'beta', 'sre'],
    tasks: [
      { id: 'FLOW-1', project: 'alpha', title: 'Alpha release', state: 'running', stage: 'deploy', next_action: '正式機上線' },
      { id: 'SRE-DEV', project: 'sre', title: 'Build SRE CLI tool', state: 'running', stage: 'dev' },
    ],
    senseData: null,
  });
  const deployCourier = sim.state.couriers.find((c) => c.taskId === 'FLOW-1');
  assert.ok(deployCourier, 'review -> deploy transition must dispatch a courier');
  assert.equal(deployCourier.sourceRoomId, 'dept:review');
  assert.equal(deployCourier.targetRoomId, 'dept:done');
});

test('office-sim hygiene: zero innerHTML, zero external URLs, zero Unicode So emoji, zero DOM/Date.now reads', () => {
  const src = readFileSync(resolve(OFFICE_DIR, 'office-sim.js'), 'utf8');
  const innerHtmlRe = new RegExp('\\bin' + 'nerHTML\\b');
  assert.equal(innerHtmlRe.test(src), false, 'office-sim.js must not use innerHTML');
  assert.equal(/\p{So}/u.test(src), false, 'office-sim.js must not contain Unicode So symbols/emoji');
  assert.equal(/https?:\/\//i.test(src), false, 'office-sim.js must not contain external URLs');
  assert.equal(/\b(?:window|document)\./.test(src), false, 'office-sim.js must stay pure without DOM/window reads');
  assert.equal(/\bDate\.now\b/.test(src), false, 'office-sim.js must stay deterministic without Date.now()');

  const testSrc = readFileSync(resolve(__dirname, 'test_office_sim.mjs'), 'utf8');
  assert.equal(/\p{So}/u.test(testSrc), false, 'test_office_sim.mjs must not contain Unicode So symbols/emoji');
  assert.equal(/https?:\/\//i.test(testSrc), false, 'test_office_sim.mjs must not contain external URLs');
});

test('office-sim PR-2B S1 / S5: boots seated, only movement stands the Boss up, and the stand-up takes 0.25s', () => {
  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  const exits = [
    [{ up: true }, 902, 352],
    [{ right: true }, 1038, 450],
    [{ down: true }, 766, 512],
    [{ left: true }, 766, 512],
  ];
  for (const [keys, exitX, exitY] of exits) {
    const label = JSON.stringify(keys);
    const sim = createOfficeSim({ blueprint: bp, projects: ['alpha', 'beta'], rng: createSeededRng(2201) });
    const fplan = sim.state.floorplan;
    assert.deepEqual(bossSeatState(sim), BOSS_SEATED, 'boots seated');

    // Nothing but movement stands the Boss up: time passing, a data refresh, an empty key state (what releasing a
    // non-movement key such as Esc produces), the Boss HUD opening / closing and a success burst all keep the seat
    for (let i = 0; i < 80; i += 1) sim.step(25);
    sim.syncWorldData({ blueprint: bp, projects: ['alpha', 'beta', 'gamma'], tasks: [], senseData: null });
    sim.setBossKeys({});
    sim.setBossDeskState({ hudOpen: true });
    sim.setBossDeskState({ hudOpen: false });
    sim.celebrateBossSuccess();
    for (let i = 0; i < 80; i += 1) sim.step(25);
    assert.deepEqual(bossSeatState(sim), BOSS_SEATED, 'still seated until the Boss is told to move');

    // First movement key: a 0.25s stand-up towards the exit on the pressed side, then normal walking
    sim.setBossKeys(keys);
    assert.equal(sim.state.boss.interactPhase, 'EXITING', `${label}: first key starts the stand-up`);
    for (let i = 0; i < 24; i += 1) sim.step(10);
    assert.equal(sim.state.boss.interactPhase, 'EXITING', `${label}: still standing up at 0.24s`);
    assert.equal(sim.state.boss.inChair, false);
    sim.step(10);
    sim.step(10);
    assert.equal(sim.state.boss.interactPhase, 'NONE', `${label}: on his feet by 0.26s`);
    assert.ok(
      Math.hypot(sim.state.boss.x - exitX, sim.state.boss.y - exitY) < 6,
      `${label}: stood up at (${sim.state.boss.x.toFixed(1)},${sim.state.boss.y.toFixed(1)}), expected (${exitX},${exitY})`,
    );
    assert.equal(canStandAtWorldPos(fplan, sim.state.boss.x, sim.state.boss.y, 7), true, `${label}: stands on a legal spot`);

    const fromX = sim.state.boss.x;
    const fromY = sim.state.boss.y;
    for (let i = 0; i < 20; i += 1) {
      sim.step(25);
      assert.equal(canStandAtWorldPos(fplan, sim.state.boss.x, sim.state.boss.y, 7), true);
    }
    sim.setBossKeys({});
    // The north exit sits against the suite's back wall, so W has nowhere to go; every other side walks on
    if (!keys.up) {
      assert.ok(Math.hypot(sim.state.boss.x - fromX, sim.state.boss.y - fromY) > 20, `${label}: walks on after standing up`);
    }
    assert.equal(sim.state.boss.inChair, false);
  }
});

test('office-sim PR-2B S2 / S3: desk click, E by the chair and B inside the suite all end in the same seated state', () => {
  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  const sim = createOfficeSim({ blueprint: bp, projects: ['alpha', 'beta'], rng: createSeededRng(2202) });
  const chairEntry = sim.state.floorplan.roomsById.boss.seats[0].entryPoint;
  const standUpAt = (wx, wy) => {
    sim.commandBossToWorld(wx, wy);
    assert.ok(stepUntil(sim, () => bossIsFree(sim)), `Boss must reach (${wx},${wy})`);
    sim.step(25);
    assert.equal(sim.state.boss.inChair, false);
  };
  const eContext = () => ({
    hoverRoomId: null,
    nearElevator: false,
    totalFloors: 1,
    nearBossChair: isBossNearChair(sim.state.boss, chairEntry),
    bossNearRoomId: sim.state.boss.nearRoomId,
    bossRoomId: sim.state.boss.roomId,
    selectedRoomId: null,
  });
  const sitAndSettle = (label) => {
    sim.commandBossToStation('boss_desk');
    assert.ok(stepUntil(sim, () => sim.state.boss.inChair), `${label}: Boss must sit down`);
    assert.deepEqual(bossSeatState(sim), BOSS_SEATED, `${label}: identical seated state`);
  };

  // (a) Clicking the Boss chair / desk from the front walkway
  standUpAt(876, 518);
  sitAndSettle('desk click');

  // (b) E within 48px of the chair. Out of reach E still means "inspect the room"; seated it never means "sit".
  assert.equal(resolveOfficeEAction(eContext()).type, 'room', 'already seated: E does not offer the chair');
  standUpAt(876, 518);
  assert.deepEqual(resolveOfficeEAction(eContext()), { type: 'room', roomId: 'boss' }, 'out of reach: E inspects the room');
  standUpAt(chairEntry.wx + 40, chairEntry.wy);
  assert.equal(BOSS_CHAIR_REACH_PX, 48);
  assert.ok(Math.hypot(sim.state.boss.x - chairEntry.wx, sim.state.boss.y - chairEntry.wy) <= BOSS_CHAIR_REACH_PX);
  assert.deepEqual(resolveOfficeEAction(eContext()), { type: 'sit', roomId: null }, 'within 48px: E sits');
  // Hover and a multi-floor elevator in reach still outrank the chair
  assert.equal(resolveOfficeEAction({ ...eContext(), hoverRoomId: 'dept:review' }).roomId, 'dept:review');
  assert.equal(resolveOfficeEAction({ ...eContext(), nearElevator: true, totalFloors: 2 }).type, 'elevator');
  sitAndSettle('E by the chair');

  // Standing up with W held walks the Boss on to the back wall: still in reach, so the prompt does not flicker away
  sim.setBossKeys({ up: true });
  for (let i = 0; i < 60; i += 1) sim.step(20);
  sim.setBossKeys({});
  sim.step(20);
  assert.equal(sim.state.boss.interactPhase, 'NONE');
  assert.deepEqual(resolveOfficeEAction(eContext()), { type: 'sit', roomId: null }, 'held W from the seat: E still sits');
  sitAndSettle('E after a held W');

  // (c) B inside the Boss suite opens the HUD and seats the Boss
  standUpAt(930, 536);
  assert.equal(sim.state.boss.inBossSuite, true);
  assert.deepEqual(
    resolveBossHudToggle({ hudOpen: false, inBossSuite: sim.state.boss.inBossSuite, inChair: sim.state.boss.inChair }),
    { open: true, sit: true },
  );
  sitAndSettle('B in the suite');
  // Seated already: B only opens the HUD. Pressed again it only closes it.
  assert.deepEqual(resolveBossHudToggle({ hudOpen: false, inBossSuite: true, inChair: true }), { open: true, sit: false });
  assert.deepEqual(resolveBossHudToggle({ hudOpen: true, inBossSuite: true, inChair: true }), { open: false, sit: false });

  // S3: outside the suite B opens / closes the HUD in place and never calls the Boss back
  sim.commandBossToRoom('project:dev:alpha');
  assert.ok(stepUntil(sim, () => bossIsFree(sim)));
  assert.equal(sim.state.boss.inBossSuite, false);
  const outside = { inBossSuite: sim.state.boss.inBossSuite, inChair: sim.state.boss.inChair };
  assert.deepEqual(resolveBossHudToggle({ ...outside, hudOpen: false }), { open: true, sit: false });
  assert.deepEqual(resolveBossHudToggle({ ...outside, hudOpen: true }), { open: false, sit: false });
});

test('office-sim PR-2B S4 / PR-3E: seated action follows the desk state (rock + coffee breaks, think, review), with a 0.8s stamp', () => {
  // One table drives every state, so swapping an action is a one-line change
  assert.deepEqual(
    { ...BOSS_SEAT_EMOTIONS },
    { idle: 'rock', coffee: 'coffee', pending: 'think', review: 'review', success: 'stamp' },
  );
  assert.equal(BOSS_SEAT_SUCCESS_MS, 800);
  assert.deepEqual([BOSS_COFFEE_CYCLE_MS, BOSS_COFFEE_BREAK_MS], [24000, 6000]);
  assert.equal(resolveBossSeatEmotion(), 'rock');
  assert.equal(resolveBossSeatEmotion({ hudOpen: false, pendingDecisions: 0 }), 'rock');
  assert.equal(resolveBossSeatEmotion({ hudOpen: true, pendingDecisions: 0 }), 'review');
  assert.equal(resolveBossSeatEmotion({ hudOpen: true, pendingDecisions: 2 }), 'review', 'the open deck wins over waiting decisions');
  assert.equal(resolveBossSeatEmotion({ hudOpen: false, pendingDecisions: 2 }), 'think');
  assert.equal(resolveBossSeatEmotion({ hudOpen: true, pendingDecisions: 2, succeeding: true }), 'stamp');
  // Quiet desk: 18s rocking, 6s coffee, repeat; the rhythm never touches a busy desk
  assert.deepEqual(
    [0, 17999, 18000, 23999, 24000, 41999, 42000].map((idleMs) => resolveBossSeatEmotion({ idleMs })),
    ['rock', 'rock', 'coffee', 'coffee', 'rock', 'rock', 'coffee'],
  );
  assert.equal(resolveBossSeatEmotion({ hudOpen: true, idleMs: 20000 }), 'review');
  assert.equal(resolveBossSeatEmotion({ pendingDecisions: 1, idleMs: 20000 }), 'think');

  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  const sim = createOfficeSim({ blueprint: bp, projects: ['alpha'], rng: createSeededRng(2204) });
  sim.syncWorldData({ blueprint: bp, projects: ['alpha'], tasks: [], senseData: null });
  const boss = sim.state.boss;
  assert.equal(boss.inChair, true);

  // HUD closed and nothing pending: rocking, with a 6s coffee break closing every 24s (never the old think flip)
  const quietStartMs = sim.state.nowMs;
  for (let i = 0; i < 2000; i += 1) {
    sim.step(25);
    const idleMs = (sim.state.nowMs - quietStartMs) % BOSS_COFFEE_CYCLE_MS;
    // The rhythm starts on the first quiet frame, a frame or two after boot: skip the two switch-over instants
    if (Math.abs(idleMs - 18000) < 100 || idleMs < 100 || idleMs > 23900) continue;
    assert.equal(boss.seatEmotion, idleMs > 18000 ? 'coffee' : 'rock', `${boss.seatEmotion} at ${sim.state.nowMs - quietStartMs}ms of quiet`);
  }

  // HUD open -> reviewing the clipboard, applied at once and held; closed again -> relaxed, rhythm restarted
  sim.setBossDeskState({ hudOpen: true, pendingDecisions: 0 });
  assert.equal(boss.seatEmotion, 'review');
  for (let i = 0; i < 1000; i += 1) sim.step(25);
  assert.equal(boss.seatEmotion, 'review', 'no coffee break while the deck is open');
  sim.setBossDeskState({ hudOpen: false, pendingDecisions: 0 });
  assert.equal(boss.seatEmotion, 'rock');
  for (let i = 0; i < 700; i += 1) sim.step(25);
  assert.equal(boss.seatEmotion, 'rock', '17.5s after the deck closed: the coffee rhythm restarted from zero');
  for (let i = 0; i < 40; i += 1) sim.step(25);
  assert.equal(boss.seatEmotion, 'coffee');

  // Decisions waiting keep the Boss thinking even with the HUD closed
  sim.setBossDeskState({ hudOpen: false, pendingDecisions: 3 });
  assert.equal(boss.seatEmotion, 'think');
  for (let i = 0; i < 1000; i += 1) sim.step(25);
  assert.equal(boss.seatEmotion, 'think', 'no coffee break while a decision waits');
  sim.setBossDeskState({ hudOpen: false, pendingDecisions: 0 });

  // Approval / dispatch success: stamp for 0.8s, then back to whatever the desk state says
  for (const hudOpen of [false, true]) {
    const settled = hudOpen ? 'review' : 'rock';
    sim.setBossDeskState({ hudOpen, pendingDecisions: 0 });
    sim.celebrateBossSuccess();
    assert.equal(boss.seatEmotion, 'stamp');
    for (let i = 0; i < 31; i += 1) {
      sim.step(25);
      assert.equal(boss.seatEmotion, 'stamp', `burst ended early at ${(i + 1) * 25}ms`);
    }
    sim.step(25);
    sim.step(25);
    assert.equal(boss.seatEmotion, settled, `back to ${settled} after the 0.8s burst`);
    assert.equal(boss.inChair, true);
  }

  // A dispatch arriving through the handoff feed fires the same short burst
  sim.setBossDeskState({ hudOpen: false, pendingDecisions: 0 });
  assert.equal(sim.ingestHandoffs([
    { id: 2241, task_id: 'S4-DISPATCH', project: 'alpha', title: 'Signed off', priority: 1, from_stage: 'backlog', to_stage: 'dev', direction: 'dispatch' },
  ]), 1);
  sim.step(25);
  assert.equal(boss.seatEmotion, 'stamp');
  for (let i = 0; i < 34; i += 1) sim.step(25);
  assert.equal(boss.seatEmotion, 'rock');
});

test('office-sim PR-D2: Chief Dispatcher real-signal active/idle/stale, recent_dispatches courier, dual War Room seats & customization', () => {
  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  const sim = createOfficeSim({
    blueprint: bp,
    projects: ['alpha', 'beta'],
    rng: createSeededRng(5332),
  });

  const getDisp = () => sim.state.agents.find((a) => a.id === 'agent:dept:dispatch');
  const getCmd = () => sim.state.agents.find((a) => a.id === 'agent:dept:spec');

  // 1. Default idle: both seated in War Room; Chief Dispatcher stays calm/idle
  sim.syncWorldData({ blueprint: bp, projects: ['alpha', 'beta'], tasks: [], senseData: null });
  const disp = getDisp();
  const cmd = getCmd();
  assert.ok(disp && cmd);
  assert.equal(disp.homeRoomId, 'dept:spec');
  assert.equal(cmd.homeRoomId, 'dept:spec');
  assert.equal(disp.role, 'dispatcher');
  assert.equal(cmd.role, 'commander');
  assert.equal(disp.label, '總指揮');
  assert.equal(disp.pose, 'idle');
  assert.equal(cmd.pose, 'idle');
  assert.equal(sim.state.dispatcherActive, false);
  for (let i = 0; i < 20; i += 1) sim.step(30);
  assert.equal(disp.mode, 'work', 'Chief Dispatcher stays on duty in War Room');
  assert.equal(disp.pose, 'idle', 'Idle Chief Dispatcher has zero fake working animation');
  assert.equal(disp.seatEmotion, 'rock');

  // 2. Stale sensor MUST NOT animate Chief Dispatcher even if bot_working/active_bots look active
  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha', 'beta'],
    tasks: [],
    senseData: {
      stale_sensor: true,
      dispatcher_label: 'Pilot 總指揮',
      dispatcher_status: {
        active: true,
        bot_working: true,
        recent_dispatches: [{ id: 'hist-1', project: 'alpha', to_agent: 'dev-alpha', created_at: 100 }],
      },
      active_bots: [{ name: 'disp-bot', role: 'dispatcher', age_text: '5m' }],
    },
  });
  sim.step(30);
  assert.equal(disp.label, 'Pilot 總指揮');
  assert.equal(sim.state.dispatcherActive, false);
  assert.equal(disp.pose, 'idle', 'stale_sensor=true must keep Chief Dispatcher calm/idle');
  assert.equal(sim.state.couriers.some((c) => c.phase !== 'idle'), false, 'initial recent_dispatches seed must NOT spawn couriers');

  // 3. Fresh real bot_working=true activates Chief Dispatcher while Commander stays idle
  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha', 'beta'],
    tasks: [],
    senseData: {
      stale_sensor: false,
      dispatcher_label: 'Pilot 總指揮',
      dispatcher_status: {
        active: true,
        bot_working: true,
        recent_dispatches: [{ id: 'hist-1', project: 'alpha', to_agent: 'dev-alpha', created_at: 100 }],
      },
      active_bots: [],
    },
  });
  sim.step(30);
  assert.equal(sim.state.dispatcherActive, true);
  assert.equal(disp.pose, 'sit_type');
  assert.equal(cmd.pose, 'idle', 'Commander must stay idle when only Chief Dispatcher is active');
  assert.equal(sim.state.couriers.some((c) => c.phase !== 'idle'), false, 'already-seeded hist-1 must NOT replay');

  // 4. Genuine NEW live recent_dispatches event spawns a real amber courier from War Room -> target project pod!
  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha', 'beta'],
    tasks: [],
    senseData: {
      stale_sensor: false,
      dispatcher_label: 'Pilot 總指揮',
      dispatcher_status: {
        active: true,
        bot_working: true,
        recent_dispatches: [
          { id: 'hist-1', project: 'alpha', to_agent: 'dev-alpha', created_at: 100 },
          { id: 'live-2', project: 'alpha', to_agent: 'dev-alpha', created_at: 200 },
        ],
      },
      active_bots: [],
    },
  });
  const liveCourier = sim.state.couriers.find((c) => c.phase !== 'idle' && c.taskId === 'live-2');
  assert.ok(liveCourier, 'new live recent_dispatch event must spawn a real courier');
  assert.equal(liveCourier.sourceRoomId, 'dept:spec');
  assert.equal(liveCourier.targetRoomId, 'project:dev:alpha');
  assert.equal(liveCourier.docColor, '#f59e0b');

  // 5. Real active stage=dispatch task activates Chief Dispatcher even when bot_working=false; stage=spec activates Commander independently
  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha', 'beta'],
    tasks: [{ id: 'T-DISP-1', project: 'alpha', title: '分流新需求', state: 'running', stage: 'dispatch' }],
    senseData: { stale_sensor: false, dispatcher_status: { active: false, bot_working: false, recent_dispatches: [] }, active_bots: [] },
  });
  sim.step(30);
  assert.equal(sim.state.dispatcherActive, true);
  assert.equal(disp.pose, 'sit_type');
  assert.equal(disp.taskId, 'T-DISP-1');
  assert.equal(cmd.pose, 'idle');

  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha', 'beta'],
    tasks: [{ id: 'T-SPEC-1', project: 'alpha', title: '切 PR 規格', state: 'running', stage: 'spec' }],
    senseData: { stale_sensor: false, dispatcher_status: { active: false, bot_working: false, recent_dispatches: [] }, active_bots: [] },
  });
  sim.step(30);
  assert.equal(sim.state.dispatcherActive, false);
  assert.equal(disp.pose, 'idle');
  assert.equal(cmd.pose, 'sit_type');
  assert.equal(cmd.taskId, 'T-SPEC-1');

  // 6. Customization via agent_characters['dispatcher'] & agent_characters['dept:dispatch'] with optional local skins
  try {
    setLocalSkins([
      { id: 'guest_a', label: 'A', series: 'Custom', preview: '/assets/local-skins/custom/special/guest_a_down_idle.png', sprites_base: '/assets/local-skins/custom/special', chair_actions_base: '/assets/local-skins/custom/chair_actions' },
      { id: 'guest_b', label: 'B', series: 'Custom', preview: '/assets/local-skins/custom/special/guest_b_down_idle.png', sprites_base: '/assets/local-skins/custom/special', chair_actions_base: '/assets/local-skins/custom/chair_actions' },
    ]);
    sim.setAgentCharacters({ dispatcher: 'guest_a' });
    assert.equal(getDisp().avatar.characterId, 'guest_a');
    sim.setAgentCharacters({ 'dept:dispatch': 'guest_b' });
    assert.equal(getDisp().avatar.characterId, 'guest_b');
    sim.setAgentCharacters({});
  } finally {
    setLocalSkins([]);
  }

  // 7. Distinct Boss walk-up proximity while both seated: west interactPt selects dispatcher, east interactPt selects spec (commander)
  const warSeats = sim.state.floorplan.roomsById['dept:spec'].seats;
  assert.equal(sim.placeBossStanding(warSeats[0].interactPt.wx, warSeats[0].interactPt.wy), true);
  assert.equal(sim.state.nearbyBot?.id, 'agent:dept:dispatch');
  assert.equal(sim.state.nearbyBot?.role, 'dispatcher');
  assert.equal(sim.placeBossStanding(warSeats[1].interactPt.wx, warSeats[1].interactPt.wy), true);
  assert.equal(sim.state.nearbyBot?.id, 'agent:dept:spec');
  assert.equal(sim.state.nearbyBot?.role, 'spec');

  // 8. Chief Dispatcher stays on duty even across 200 idle ticks (never leaves War Table for lounge)
  sim.syncWorldData({ blueprint: bp, projects: ['alpha', 'beta'], tasks: [], senseData: null });
  for (let i = 0; i < 200; i += 1) sim.step(30);
  assert.equal(disp.mode, 'work', 'Chief Dispatcher must stay seated on duty in War Room');
  assert.equal(disp.pose, 'idle');
});

test('office-sim PR-D2 regression (HIGH 1): spec handoffs and Commander triggerBotReply animate Commander only, keeping Chief Dispatcher idle even when stale', () => {
  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  const sim = createOfficeSim({
    blueprint: bp,
    projects: ['alpha'],
    rng: createSeededRng(5333),
  });
  const getDisp = () => sim.state.agents.find((a) => a.id === 'agent:dept:dispatch');
  const getCmd = () => sim.state.agents.find((a) => a.id === 'agent:dept:spec');

  const staleSense = {
    stale_sensor: true,
    dispatcher_label: 'Pilot 總指揮',
    dispatcher_status: { active: true, bot_working: true, recent_dispatches: [] },
    active_bots: [{ name: 'disp-bot', role: 'dispatcher', age_text: '2m' }],
  };

  // (a) Commander seated at desk on a running spec task + stale sensor; spec handoff arrives at War Room
  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha'],
    tasks: [{ id: 'SPEC-BASE', project: 'alpha', title: '規劃架構', state: 'running', stage: 'spec' }],
    senseData: staleSense,
  });
  sim.step(25);
  assert.equal(sim.state.dispatcherActive, false);
  assert.equal(getDisp().pose, 'idle');
  assert.equal(getCmd().pose, 'sit_type');

  const accepted = sim.ingestHandoffs([
    {
      id: 9101,
      task_id: 'SPEC-NEW',
      project: 'alpha',
      title: '新規格交付',
      priority: 1,
      from_stage: 'boss',
      to_stage: 'spec',
      direction: 'dispatch',
    },
  ]);
  assert.equal(accepted, 1);

  let sawCmdDropoff = false;
  for (let i = 0; i < 900; i += 1) {
    sim.step(25);
    const disp = getDisp();
    const cmd = getCmd();
    assert.equal(sim.state.dispatcherActive, false);
    assert.equal(disp.pose, 'idle', `spec delivery must NEVER animate Chief Dispatcher (step ${i})`);
    assert.equal(disp.activity, 'idle', `spec delivery must keep Chief Dispatcher activity=idle (step ${i})`);
    assert.equal(disp.taskId, null, `spec delivery must NOT stamp taskId onto Chief Dispatcher (step ${i})`);
    assert.equal(disp.speechBubble, null, `spec delivery must NOT put bubble on Chief Dispatcher (step ${i})`);
    if (cmd.taskId === 'SPEC-NEW' && cmd.speechBubble === '收到新件') {
      sawCmdDropoff = true;
    }
    if (i === 400) {
      // Re-sync mid-grace window: Chief Dispatcher must NEVER show 即時分流派工中
      sim.syncWorldData({
        blueprint: bp,
        projects: ['alpha'],
        tasks: [{ id: 'SPEC-BASE', project: 'alpha', title: '規劃架構', state: 'running', stage: 'spec' }],
        senseData: staleSense,
      });
      assert.equal(getDisp().pose, 'idle');
      assert.equal(getDisp().activity, 'idle');
      assert.notEqual(getDisp().activityLabel, '即時分流派工中');
    }
  }
  assert.equal(sawCmdDropoff, true, 'spec handoff must land on Commander');

  // (b) Explicit dispatch handoff while stale / dispatcherActive=false must ALSO keep Chief Dispatcher idle
  sim.syncWorldData({ blueprint: bp, projects: ['alpha'], tasks: [], senseData: staleSense });
  sim.ingestHandoffs([
    {
      id: 9102,
      task_id: 'DISP-STALE',
      project: 'alpha',
      title: '無訊號派工',
      priority: 1,
      from_stage: 'boss',
      to_stage: 'dispatch',
      direction: 'dispatch',
    },
  ]);
  for (let i = 0; i < 650; i += 1) {
    sim.step(25);
    const disp = getDisp();
    assert.equal(disp.pose, 'idle', `stale dispatch courier must NOT animate Chief Dispatcher (step ${i})`);
    assert.equal(disp.activity, 'idle');
    assert.equal(disp.speechBubble, null);
  }

  // (c) triggerBotReply on Commander animates Commander only (and its courier dropoff lands on Commander, never Dispatcher)
  sim.syncWorldData({ blueprint: bp, projects: ['alpha'], tasks: [], senseData: staleSense });
  const cmd = getCmd();
  const okReply = sim.triggerBotReply(cmd.id, '收到，馬上切 PR！', { stage: 'spec', taskId: 'TALK-CMD-1' });
  assert.equal(okReply, true);
  assert.deepEqual(cmd.speechBubble, { text: '收到，馬上切 PR！', tone: 'success' });
  assert.equal(getDisp().speechBubble, null);
  assert.equal(getDisp().pose, 'idle');

  for (let i = 0; i < 700; i += 1) {
    sim.step(25);
    const disp = getDisp();
    assert.equal(disp.pose, 'idle', `Commander triggerBotReply must NEVER animate Chief Dispatcher (step ${i})`);
    assert.equal(disp.activity, 'idle');
    assert.equal(disp.taskId, null);
    assert.equal(disp.speechBubble, null);
  }

  // (d) Lounge branch: when Commander is resting in the lounge, a stale dispatch delivery does NOT wake Commander
  //     and does NOT animate Chief Dispatcher; a spec delivery wakes ONLY Commander!
  sim.syncWorldData({ blueprint: bp, projects: ['alpha'], tasks: [], senseData: staleSense });
  for (let i = 0; i < 900; i += 1) {
    sim.step(30);
    if (getCmd().mode === 'lounge' || getCmd().mode === 'to_lounge') break;
  }
  assert.ok(getCmd().mode === 'lounge' || getCmd().mode === 'to_lounge', 'idle Commander should head to lounge');
  assert.equal(getDisp().mode, 'work', 'Chief Dispatcher stays seated on duty');

  sim.ingestHandoffs([
    {
      id: 9103,
      task_id: 'DISP-LOUNGE-NOOP',
      project: 'alpha',
      title: '離線派工不應喚醒指揮官',
      priority: 1,
      from_stage: 'boss',
      to_stage: 'dispatch',
      direction: 'dispatch',
    },
  ]);
  for (let i = 0; i < 650; i += 1) {
    sim.step(25);
    assert.equal(getDisp().pose, 'idle', `lounge-branch dispatch delivery must NOT animate Chief Dispatcher (step ${i})`);
    assert.notEqual(getCmd().mode, 'to_tray', `dispatch delivery must NOT wake resting Commander (step ${i})`);
  }

  sim.ingestHandoffs([
    {
      id: 9104,
      task_id: 'SPEC-WAKE-CMD',
      project: 'alpha',
      title: '喚醒指揮官規劃',
      priority: 1,
      from_stage: 'boss',
      to_stage: 'spec',
      direction: 'dispatch',
    },
  ]);
  let wokeCmd = false;
  for (let i = 0; i < 750; i += 1) {
    sim.step(25);
    assert.equal(getDisp().pose, 'idle', `spec wakeup must keep Chief Dispatcher idle (step ${i})`);
    assert.equal(getDisp().activity, 'idle');
    if (getCmd().mode === 'to_tray' || getCmd().mode === 'to_desk' || getCmd().taskId === 'SPEC-WAKE-CMD') {
      wokeCmd = true;
    }
  }
  assert.equal(wokeCmd, true, 'spec handoff must wake resting Commander from lounge');
});

test('office-sim PR-D2 regression (HIGH 2): dispatch keywords in free text never hijack dev/review tasks; only explicit dispatch stage lights Chief Dispatcher', () => {
  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  const sim = createOfficeSim({
    blueprint: bp,
    projects: ['alpha'],
    rng: createSeededRng(5334),
  });
  const getDisp = () => sim.state.agents.find((a) => a.id === 'agent:dept:dispatch');
  const staleSense = {
    stale_sensor: true,
    dispatcher_status: { active: false, bot_working: false, recent_dispatches: [] },
    active_bots: [],
  };

  // (a) Running dev task with empty stage + "派工" in title/next_action stays on project dev pod with dispatcherActive=false
  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha'],
    tasks: [
      {
        id: 'DEV-KEYWORD-1',
        project: 'alpha',
        title: '修正派工清單的排序錯誤',
        state: 'running',
        stage: '',
        segment: 'dev',
        next_action: '修正派工清單的排序錯誤',
      },
    ],
    senseData: staleSense,
  });
  sim.step(25);
  assert.equal(sim.state.dispatcherActive, false, 'dev task mentioning 派工 must NOT activate Chief Dispatcher');
  assert.equal(getDisp().pose, 'idle');
  assert.equal(sim.state.roomMetrics['project:dev:alpha'].workingTasks.some((t) => t.id === 'DEV-KEYWORD-1'), true);
  assert.equal(sim.state.roomMetrics['dept:spec'].dispatchWorkingTasks.length, 0);

  // (b) Running task with empty stage + "受理審查意見並修復" routes to dept:review with dispatcherActive=false
  sim.syncWorldData({
    blueprint: bp,
    projects: ['alpha'],
    tasks: [
      {
        id: 'REV-KEYWORD-1',
        project: 'alpha',
        title: '審查修復',
        state: 'running',
        stage: '',
        segment: 'dev',
        next_action: '受理審查意見並修復',
      },
    ],
    senseData: staleSense,
  });
  sim.step(25);
  assert.equal(sim.state.dispatcherActive, false, 'review task mentioning 受理 must NOT activate Chief Dispatcher');
  assert.equal(getDisp().pose, 'idle');
  assert.equal(sim.state.roomMetrics['dept:review'].workingTasks.some((t) => t.id === 'REV-KEYWORD-1'), true);
  assert.equal(sim.state.roomMetrics['dept:spec'].dispatchWorkingTasks.length, 0);

  // (c) Explicit stage='dispatch' (and alias 'triage') running task lights up Chief Dispatcher cleanly
  for (const explicitStage of ['dispatch', 'triage', 'assign']) {
    sim.syncWorldData({
      blueprint: bp,
      projects: ['alpha'],
      tasks: [
        {
          id: `DISP-EXPLICIT-${explicitStage}`,
          project: 'alpha',
          title: '分流新需求',
          state: 'running',
          stage: explicitStage,
          segment: 'spec',
        },
      ],
      senseData: staleSense,
    });
    sim.step(25);
    assert.equal(sim.state.dispatcherActive, true, `explicit stage=${explicitStage} must activate Chief Dispatcher`);
    assert.equal(getDisp().pose, 'sit_type');
    assert.equal(getDisp().taskId, `DISP-EXPLICIT-${explicitStage}`);
  }
});
