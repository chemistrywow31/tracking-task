// Desktop Interactive Office World Controller (?view=office) for tt.
// Pure native ES Module: strict DOM APIs + textContent only, zero external assets, zero Unicode So emoji.
// Preserves live simulation, Boss position, couriers & camera across SSE refreshes.
//
// Coordinator and single entry point of the office-view family (app.js imports this file only). It owns the
// controller lifecycle (renderOffice / destroyOffice), the DOM scaffolding, the rAF loop and the wiring of the
// feature modules. Imports go one way: this file -> feature modules -> office-chrome-defs -> engine modules.

import { getLang, localizeBuiltinPipeline, onLangChange, setLang, t as tr } from '../i18n.js';
import {
  MAX_SEATS_PER_FLOOR,
  getRoomForTask,
} from './office-layout.js';
import { readJsonResponse, tryReadJsonResponse, buildHttpError, buildInvalidJsonError } from '../http-json.js';
import {
  preloadAvatarSprites,
  onAvatarSpritesReady,
  setLocalSkins,
} from './office-avatar.js';
import {
  CAMERA_LIMITS,
  createCameraState,
  clampCameraTarget,
  stepCamera,
  zoomCameraAt,
  fitWorldCamera,
  focusRoomCamera,
} from './office-camera.js';
import {
  createOfficeRenderer,
} from './office-render.js';
import {
  createOfficeSim,
  DEFAULT_OFFICE_BLUEPRINT,
} from './office-sim.js';
import {
  createOfficeAudio,
} from './office-audio.js';
import {
  mergeOfficePacks,
  getActivePack,
  getRoomPackMeta,
  localizeBuiltinOfficePack,
} from './office-packs.js';
import {
  MINIMAP_W,
  MINIMAP_H,
  isValidCharacterId,
  normalizeAgentCharactersPrefs,
  HOTKEYS_AUTO_HIDE_MS,
  HOTKEYS_FADE_MS,
  el,
  makeIcon,
  isTypingTarget,
  normalizeBossPrefs,
  bossPrefsToAvatarOverrides,
  normalizeCompanySignPrefs,
  normalizeLoungeTvPrefs,
  resolveBlueprint,
  buildProjectCatalog, reconcileHiddenProjects, resolveProjectFocusFloor, findProjectFocusRoom,
  createSelectManager,
  SEAT_PUSH_MS,
  resolveSeatCameraPose,
  easeInOutCubic,
  normalizeLightingMode,
  loadLightingMode,
  saveLightingMode,
  resolveLightingTheme,
  buildSceneSnapshot,
  loadSceneSnapshot,
  saveSceneSnapshot,
  resolveSceneRestore,
  LIGHTING_MODE_ZH,
  localizeLightingMode,
  syncOfficeI18n,
  buildOfficeCommandVerbs,
  mergeHandoffHistory,
  createOfficeSelect,
  nextSelectUid,
  mergeHandlers,
  normalizeInitialPrefs,
} from './office-chrome-defs.js';
import { createOfficeDialogue } from './office-dialogue.js';
import { createOfficePanels } from './office-panels.js';
import { createOfficePopovers } from './office-popovers.js';
import { createOfficeInput } from './office-input.js';
import { installOfficeViewSnapshot } from './office-snapshot.js';

// The public helpers and constants live in office-chrome-defs.js; this file stays the one import surface
export {
  BOSS_CHAIR_REACH_PX, resolveOfficeEAction, isBossNearChair, E_CARD_ACTIONS, COMMAND_DECK_WIDTH_PX,
  DECK_ATTENTION_PREVIEW, BOT_TALK_REACH_PX, SEAT_PUSH_MS, SEAT_PUSH_MIN_ZOOM, STATUS_DOCK, resolveStatusDockRect,
  unifyStatusTerms, formatDecisionSummary, ASK_ANSWER_MAX_CHARS, ASK_OPTION_MAX_CHARS, DECK_ASK_PREVIEW,
  BLOCKED_ASKS_STALE_MS, makeAskRequestId, resolveDraftRequestId, botTalkSignature, askAnswerSignature,
  makeBotTalkRequestId, groupAskOptions, describeAskPicks, buildAskAnswerPayload, splitBlockedAsks, asksForProject,
  askSourceLabel, formatAskAnsweredToast, askSignature, resolveTalkTarget, resolveBotTalkPlan, resolveSeatCameraPose,
  BRIEFING_MAX_CHARS, BRIEFING_LINE_JOINER, flattenBriefing, easeInOutCubic, resolveBossHudToggle,
  OFFICE_LIGHTING_STORAGE_KEY, OFFICE_LIGHTING_MODES, OFFICE_LIGHTING_DEFAULT, normalizeLightingMode,
  loadLightingMode, saveLightingMode, resolveLightingTheme, OFFICE_SCENE_STORAGE_KEY, buildSceneSnapshot,
  normalizeSceneSnapshot, loadSceneSnapshot, saveSceneSnapshot, resolveSceneRestore, LIGHTING_MODE_ZH,
  nextLightingMode, buildOfficeCommandVerbs, mergeHandoffHistory, createOfficeSelect,
} from './office-chrome-defs.js';

let activeController = null;

// ============================================================================
// Live Office World Controller
// ============================================================================

function createOfficeController(container, initialTasks, initialOptions, initialHandlers) {
  const doc = container.ownerDocument;
  const win = doc.defaultView || globalThis;

  let tasks = Array.isArray(initialTasks) ? initialTasks : [];
  let options = initialOptions && typeof initialOptions === 'object' ? { ...initialOptions } : {};
  let handlers = mergeHandlers(initialOptions, initialHandlers);

  // Lighting follows the site-wide theme unless this browser remembers an explicit night / day choice
  function lightingStorage() {
    try {
      return win.localStorage || null;
    } catch {
      return null;
    }
  }
  let lightingMode = loadLightingMode(lightingStorage()); // 'night' | 'day' | 'system'
  let prefs = normalizeInitialPrefs(options.prefs);
  let activeProjectsOnly = Boolean(prefs.display.active_projects_only);
  let showPathPreview = prefs.display.show_path_preview !== false;
  let showWalkways = false;
  let minimapOpen = prefs.camera.minimap_open !== false;
  let bossAvatarDraft = normalizeBossPrefs(prefs.boss_avatar);
  let companySignDraft = normalizeCompanySignPrefs(prefs.company_sign);
  let loungeTvDraft = normalizeLoungeTvPrefs(prefs.lounge_tv);
  let officePacks = mergeOfficePacks(options.officePacks);
  let officePacksFetched = Boolean(Array.isArray(options.officePacks) && options.officePacks.length > 0);
  let localSkinsFetched = false;
  let decisionsState = {
    loaded: false,
    loading: false,
    available: true,
    error: '',
    total: 0,
    totalAll: null, // unfiltered total: the fixed denominator of the decision summary
    categories: [],
    scopes: [],
    decisions: [],
    q: '',
    category: '',
  };
  let decisionsReqSeq = 0;
  let recentHandoffHistory = [];
  let prefsAppliedOnce = Boolean(options.prefs);
  let floorToastTimer = null;
  let selectedRoomId = null;
  let bossHudOpen = false;
  const deckFoldOpen = { groups: false, load: false, attn: false, asks: false, pausedAsks: false };
  let audioPopoverOpen = false;
  let scenePopoverOpen = false;
  let hotkeysOpen = true;
  let hotkeysAutoTimer = null;
  let hotkeysFadeTimer = null;
  let dashboardDays = Number(options.dashboardDays) || 7;
  let flashRoomId = null;
  let flashRoomUntilMs = 0;
  const selectManager = createSelectManager(doc);

  // Initialize core simulation, renderer, camera & audio engines
  const initialBlueprint = resolveBlueprint(options);
  const initialProjects = buildProjectCatalog(tasks, options);
  const sim = createOfficeSim({
    blueprint: initialBlueprint,
    projects: initialProjects,
    bossAvatarOverrides: bossPrefsToAvatarOverrides(bossAvatarDraft),
    agentCharacters: prefs.agent_characters,
    dispatcherLabel: options.dispatcherLabel || options.senseData?.dispatcher_label || '',
    dispatcherName: options.dispatcherName || options.senseData?.dispatcher_name || '',
    // Server-aligned clock from the host: lets the sim tell a fresh courier event from an old one
    wallClock: typeof options.serverNow === 'function' ? options.serverNow : null,
  });
  sim.syncWorldData({
    tasks,
    senseData: options.senseData || null,
    blueprint: initialBlueprint,
    projects: initialProjects,
    activeProjectsOnly,
    hiddenEmptyProjects: reconcileHiddenProjects(prefs.display.hidden_empty_projects, { tasks, options }).effectiveHidden,
    dispatcherLabel: options.dispatcherLabel || options.senseData?.dispatcher_label || '',
    dispatcherName: options.dispatcherName || options.senseData?.dispatcher_name || '',
  });
  if (Array.isArray(options.handoffs) && options.handoffs.length > 0) {
    sim.ingestHandoffs(options.handoffs);
  }

  // U5-2: a scene remembered from the last visit (same tab) is applied here, before the camera is made and before
  // anything records where the Boss booted, so the rest of the controller sees it as the starting state. The entry
  // is used once: a page reload boots the office as usual.
  function sceneStorage() {
    try {
      return win.sessionStorage || null;
    } catch {
      return null;
    }
  }
  const scenePlan = resolveSceneRestore(loadSceneSnapshot(sceneStorage()), { totalFloors: sim.state.totalFloors || 1 });
  saveSceneSnapshot(sceneStorage(), null);
  let sceneBossStanding = false;
  if (scenePlan.restore) {
    if (scenePlan.floor !== (sim.state.floorIndex || 0)) sim.setFloor(scenePlan.floor);
    if (scenePlan.stand) sceneBossStanding = sim.placeBossStanding(scenePlan.stand.x, scenePlan.stand.y, scenePlan.stand.facing);
  }
  // The camera belongs to the remembered scene or to a project focus from the URL: late prefs must not reset it
  let cameraClaimed = scenePlan.restore;
  let lastFocusProject = null;

  const renderer = createOfficeRenderer();
  preloadAvatarSprites();
  const offSpritesReady = onAvatarSpritesReady(() => {
    if (disposed) return;
    if (state.customizerOpen) renderCustomizerPopover();
  });
  const initialCamZoom = prefs.camera.default_zoom && Math.abs(prefs.camera.default_zoom - 1.15) > 0.001
    ? prefs.camera.default_zoom
    : CAMERA_LIMITS.defaultZoom;
  const camera = createCameraState({
    worldW: sim.state.floorplan.worldW,
    worldH: sim.state.floorplan.worldH,
    viewW: Math.max(800, container.clientWidth || 1200),
    viewH: Math.max(540, container.clientHeight || 720),
    x: scenePlan.restore && scenePlan.center ? scenePlan.center.x : sim.state.boss.x,
    y: scenePlan.restore && scenePlan.center ? scenePlan.center.y : sim.state.boss.y,
    zoom: scenePlan.restore ? scenePlan.zoom : initialCamZoom,
    followBoss: scenePlan.restore ? scenePlan.follow : prefs.camera.follow_boss !== false,
  });

  const audio = createOfficeAudio({
    sfxEnabled: prefs.audio.sfx_enabled,
    bgmEnabled: prefs.audio.bgm_enabled,
    sfxVolume: prefs.audio.sfx_volume,
    bgmVolume: prefs.audio.bgm_volume,
    win,
  });

  // Runtime loop & event observation state
  let disposed = false;
  let rafId = null;
  let lastFrameMs = 0;
  let lastHudSyncMs = 0;
  let lastMinimapMs = 0;
  let lastFootstepMs = 0;
  let prevBossSeated = Boolean(sim.state.boss.inChair);
  let hudDismissedOnWayToSeat = false;
  let lastDpr = 0;
  let prevBossRoomId = sim.state.boss.roomId;
  const bossSpawnX = sim.state.boss.x;
  const bossSpawnY = sim.state.boss.y;
  let bossHasMoved = sceneBossStanding; // a Boss put back on his feet has already left the boot seat
  const prevCourierPhases = new Map();
  let stageCssW = camera.viewW;
  let stageCssH = camera.viewH;
  // Seat camera: 'idle' -> 'in' (320ms push) -> 'held' -> 'out' (320ms restore) -> 'idle'. `saved` is the camera the
  // push started from; `released` means the user steered the camera meanwhile, so nothing is restored.
  const seatCam = { phase: 'idle', saved: null, pose: null, tween: null, released: false };
  let lastBossFocusId = null;

  function getCurrentOfficePack() {
    return localizeBuiltinOfficePack(getActivePack(officePacks, prefs, sim.state.floorIndex || 0));
  }

  function readCsrfToken() {
    return doc.querySelector?.('meta[name=csrf]')?.content || '';
  }

  async function fetchOfficePacksIfNeeded() {
    if (officePacksFetched || typeof win.fetch !== 'function') return;
    officePacksFetched = true;
    try {
      const resp = await win.fetch('/api/office/packs', { headers: { Accept: 'application/json' } });
      const payload = await tryReadJsonResponse(resp);
      if (payload && Array.isArray(payload.packs)) {
        officePacks = mergeOfficePacks(payload.packs);
        updateOfficeTypeSelect();
        if (state.drawerRoomId) renderRoomDrawer();
        updateRoomCard(true);
      }
    } catch {
      // Fallback safely to bundled built-in packs
    }
  }

  async function fetchLocalSkinsIfNeeded() {
    if (localSkinsFetched || typeof win.fetch !== 'function') return;
    localSkinsFetched = true;
    try {
      const resp = await win.fetch('/api/office/local-skins', { headers: { Accept: 'application/json' } });
      const payload = await tryReadJsonResponse(resp);
      if (payload && Array.isArray(payload.skins)) {
        setLocalSkins(payload.skins);
        if (options.prefs && typeof options.prefs === 'object') {
          prefs.boss_avatar = normalizeBossPrefs(options.prefs.boss_avatar);
          prefs.agent_characters = normalizeAgentCharactersPrefs(options.prefs.agent_characters);
          bossAvatarDraft = normalizeBossPrefs(prefs.boss_avatar);
          sim.setBossAvatar(bossPrefsToAvatarOverrides(prefs.boss_avatar));
          sim.setAgentCharacters(prefs.agent_characters);
        }
        if (state.drawerRoomId) renderRoomDrawer();
        if (state.customizerOpen) renderCustomizerPopover();
      }
    } catch {
      // Fallback safely to original characters only
    }
  }

  async function loadDecisionsPage({ q = '', category = '', limit = 100 } = {}) {
    if (typeof handlers.onLoadDecisions === 'function') {
      const data = await handlers.onLoadDecisions({ q, category, status: 'active', limit });
      if (!data || typeof data !== 'object') throw buildInvalidJsonError(0);
      return data;
    }
    if (typeof win.fetch !== 'function') return null;
    const params = new URLSearchParams({ status: 'active', limit: String(limit) });
    if (q.trim()) params.set('q', q.trim());
    if (category.trim()) params.set('category', category.trim());
    const resp = await win.fetch(`/api/office/decisions?${params.toString()}`, { headers: { Accept: 'application/json' } });
    const parsed = await readJsonResponse(resp);
    if (!parsed.ok) throw buildHttpError(parsed.data, parsed.status, typeof tr === 'function' ? tr('office.err.decisions_load') : '載入決策記憶失敗');
    if (parsed.invalidJson || !parsed.data || typeof parsed.data !== 'object') throw buildInvalidJsonError(parsed.status);
    return parsed.data;
  }

  async function fetchDecisions({ q = decisionsState.q, category = decisionsState.category } = {}) {
    decisionsState.q = String(q || '');
    decisionsState.category = String(category || '');
    decisionsState.loading = true;
    const seq = (decisionsReqSeq += 1);
    const filtered = Boolean(decisionsState.q.trim() || decisionsState.category.trim());
    try {
      const data = await loadDecisionsPage({ q: decisionsState.q, category: decisionsState.category });
      if (seq !== decisionsReqSeq) return; // a newer search owns the panel now
      if (data && typeof data === 'object') {
        decisionsState.error = '';
        decisionsState.available = data.available !== false;
        decisionsState.total = Number(data.total) || 0;
        if (!filtered) {
          decisionsState.totalAll = decisionsState.total;
          decisionsState.categories = Array.isArray(data.categories) ? data.categories : [];
          decisionsState.scopes = Array.isArray(data.scopes) ? data.scopes : [];
        }
        decisionsState.decisions = Array.isArray(data.decisions) ? data.decisions : [];
        decisionsState.loaded = true;
      }
      if (filtered && decisionsState.totalAll == null && decisionsState.available) {
        try {
          const all = await loadDecisionsPage({ limit: 1 });
          if (seq === decisionsReqSeq && all && typeof all === 'object') decisionsState.totalAll = Number(all.total) || 0;
        } catch {}
      }
    } catch (err) {
      if (seq !== decisionsReqSeq) return;
      decisionsState.loaded = true;
      decisionsState.error = typeof err?.message === 'string' && err.message.trim() ? err.message.trim() : (typeof tr === 'function' ? tr('office.err.decisions_load') : '載入決策記憶失敗');
      decisionsState.decisions = [];
    } finally {
      if (seq === decisionsReqSeq) decisionsState.loading = false;
    }
    if (bossHudOpen) updateBossDecisionResults();
    if (state.drawerRoomId) renderRoomDrawer();
  }

  async function submitBotTalkRequest(payload) {
    if (typeof handlers.onBotTalk === 'function') {
      return handlers.onBotTalk(payload);
    }
    if (typeof win.fetch !== 'function') {
      return {
        ok: true,
        task_id: `talk-${Date.now()}`,
        project: payload.project || 'general',
        target_role: payload.target_role || 'dev',
        bot_reply: tr('office.sim.bot_reply_default'),
        relay: { mode: 'none', status: 'task_only', target: '' },
      };
    }
    const resp = await win.fetch('/api/office/bot-talk', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': readCsrfToken(),
      },
      body: JSON.stringify(payload),
    });
    const parsed = await readJsonResponse(resp);
    if (!parsed.ok) throw buildHttpError(parsed.data, parsed.status, tr('office.err.bot_talk'));
    if (parsed.invalidJson || !parsed.data || typeof parsed.data !== 'object') throw buildInvalidJsonError(parsed.status);
    return parsed.data;
  }

  function getActiveCompanySign() {
    return normalizeCompanySignPrefs(state.signPopoverOpen ? companySignDraft : prefs.company_sign);
  }

  function getActiveLoungeTv() {
    return normalizeLoungeTvPrefs(prefs.lounge_tv);
  }

  function resolveRenderTheme() {
    return resolveLightingTheme(lightingMode, doc.documentElement?.dataset?.theme || 'bauhaus-light');
  }

  function setLightingMode(nextMode) {
    lightingMode = saveLightingMode(lightingStorage(), nextMode);
    applyLightingAttr();
  }

  function openScenePopover() {
    closeCustomizerPopover({ revert: true });
    closeSignPopover({ revert: true });
    closeTvPopover({ revert: true });
    closeTheaterLightbox();
    audioPopoverOpen = false;
    bossHudOpen = false;
    scenePopoverOpen = true;
    syncOverlayVisibility();
  }

  function closeScenePopover() {
    if (!scenePopoverOpen) return;
    scenePopoverOpen = false;
    syncOverlayVisibility();
  }

  function persistPrefs(patch) {
    if (patch.camera) Object.assign(prefs.camera, patch.camera);
    if (patch.display) Object.assign(prefs.display, patch.display);
    if (patch.audio) Object.assign(prefs.audio, patch.audio);
    if (patch.boss_avatar) prefs.boss_avatar = normalizeBossPrefs(patch.boss_avatar);
    if (patch.agent_characters && typeof patch.agent_characters === 'object') {
      const merged = { ...(prefs.agent_characters || {}) };
      for (const [aid, cid] of Object.entries(patch.agent_characters)) {
        const key = String(aid || '').trim();
        const val = typeof cid === 'string' ? cid.trim() : '';
        if (!key) continue;
        if (!val) delete merged[key];
        else if (isValidCharacterId(val)) merged[key] = val;
      }
      prefs.agent_characters = merged;
    }
    if (patch.company_sign) prefs.company_sign = normalizeCompanySignPrefs(patch.company_sign);
    if (patch.lounge_tv) prefs.lounge_tv = normalizeLoungeTvPrefs({ ...prefs.lounge_tv, ...patch.lounge_tv });
    if (typeof patch.office_type === 'string' && patch.office_type.trim()) {
      prefs.office_type = patch.office_type.trim().toLowerCase();
    }
    if (patch.floor_packs && typeof patch.floor_packs === 'object') {
      const mergedFp = { ...(prefs.floor_packs || {}) };
      for (const [fk, pid] of Object.entries(patch.floor_packs)) {
        if (!pid) delete mergedFp[fk];
        else mergedFp[fk] = String(pid).trim().toLowerCase();
      }
      prefs.floor_packs = mergedFp;
    }
    if (typeof handlers.onSavePrefs === 'function') {
      return Promise.resolve(handlers.onSavePrefs(patch)).catch((err) => {
        if (handlers.onNotice) handlers.onNotice(err?.message || tr('office.err.save_prefs'));
        return null;
      });
    }
    return Promise.resolve(null);
  }

  function applyLightingAttr() {
    const theme = resolveRenderTheme();
    root.dataset.ofTheme = theme === 'dark' ? 'night' : 'day';
    root.dataset.officeTheme = theme;
    root.dataset.lighting = lightingMode;
    updateLightingSeg();
  }

  // ---------------- DOM Scaffolding

  const i18n = (n, k, tk, ak) => { if (k) n.dataset.i18n = k; if (tk) n.dataset.i18nTitle = tk; if (ak) n.dataset.i18nAria = ak; return n; };
  const root = el(doc, 'div', 'of-root');
  root.dataset.officeTheme = resolveRenderTheme();
  root.dataset.ofTheme = root.dataset.officeTheme === 'dark' ? 'night' : 'day';
  root.dataset.lighting = lightingMode;
  root.dataset.demoMode = 'false';

  // Full-bleed Canvas Viewport
  const stageWrap = el(doc, 'div', 'of-stage-wrap of-stage');
  const stageCanvas = i18n(el(doc, 'canvas', 'of-canvas'), '', '', 'office.hud.stage_aria');
  stageCanvas.tabIndex = 0;

  // Camera-synced World-Space YouTube Cinema TV DOM Overlay (clipped cleanly inside stageWrap, below menus/HUD)
  const ytOverlayEl = el(doc, 'div', 'office-yt-overlay');
  ytOverlayEl.dataset.role = 'lounge-tv-overlay';
  const ytScreenEl = el(doc, 'div', 'office-yt-screen');
  ytScreenEl.dataset.role = 'lounge-tv-screen';
  ytScreenEl.hidden = true;
  const ytFrameSlot = el(doc, 'div', 'office-yt-frame-slot');
  const ytTopBar = el(doc, 'div', 'office-yt-topbar');
  const ytTitleEl = i18n(el(doc, 'span', 'office-yt-title', 'YouTube 劇院'), 'office.hud.yt_title');
  const ytMiniBar = el(doc, 'div', 'office-yt-mini-bar');

  const ytMiniChangeBtn = i18n(el(doc, 'button', 'office-yt-mini-btn', '換片'), 'office.hud.yt_change', 'office.hud.yt_change_tip');
  ytMiniChangeBtn.type = 'button'; ytMiniChangeBtn.dataset.ytMini = 'config';
  ytMiniChangeBtn.addEventListener('click', (ev) => { ev.stopPropagation(); audio.unlock(); openTvPopover(); });

  const ytMiniTheaterBtn = i18n(el(doc, 'button', 'office-yt-mini-btn', '放大'), 'office.hud.yt_zoom', 'office.hud.yt_zoom_tip');
  ytMiniTheaterBtn.type = 'button'; ytMiniTheaterBtn.dataset.ytMini = 'theater';
  ytMiniTheaterBtn.addEventListener('click', (ev) => { ev.stopPropagation(); audio.unlock(); openTheaterLightbox(); });

  const ytMiniOffBtn = i18n(el(doc, 'button', 'office-yt-mini-btn is-danger', '關閉'), 'office.hud.yt_off', 'office.hud.yt_off_tip');
  ytMiniOffBtn.type = 'button'; ytMiniOffBtn.dataset.ytMini = 'off';
  ytMiniOffBtn.addEventListener('click', async (ev) => { ev.stopPropagation(); audio.unlock(); await disableLoungeTvPlayback(); });

  ytMiniBar.append(ytMiniChangeBtn, ytMiniTheaterBtn, ytMiniOffBtn);
  ytTopBar.append(ytTitleEl, ytMiniBar);
  ytScreenEl.append(ytFrameSlot, ytTopBar);
  ytOverlayEl.append(ytScreenEl);

  // Floating Top HUD
  const hudTop = el(doc, 'div', 'of-hud-top');

  const pipeSelect = createOfficeSelect({
    id: 'of-select-pipeline',
    name: 'pipeline',
    ariaLabel: tr('office.hud.pipeline_aria'),
    options: [{ value: initialBlueprint.id, label: initialBlueprint.name || initialBlueprint.id }],
    value: initialBlueprint.id,
    compact: true,
    dropUp: false,
    className: 'of-cselect-pipeline',
    dataset: { control: 'pipeline' },
    doc,
    manager: selectManager,
    onChange(pid) {
      audio.unlock();
      if (typeof handlers.onSelectPipeline === 'function') {
        handlers.onSelectPipeline(pid);
      } else {
        options.pipelineId = pid;
        syncSimWorld();
      }
    },
  });
  i18n(pipeSelect.trigger, '', '', 'office.hud.pipeline_aria'); i18n(pipeSelect.menu, '', '', 'office.hud.pipeline_aria');

  // Office Type Selector (Cozy Lo-Fi custom dropdown, per-floor pluggable Office Packs!)
  const officeTypeSelect = createOfficeSelect({
    id: 'of-select-office-type',
    name: 'office_type',
    ariaLabel: tr('office.hud.pack_aria'),
    options: officePacks.map((p) => ({ value: p.id, label: localizeBuiltinOfficePack(p).name })),
    value: getCurrentOfficePack().id,
    compact: true,
    dropUp: false,
    className: 'of-cselect-office-type',
    dataset: { control: 'office-type' },
    doc,
    manager: selectManager,
    onChange(nextPackId) {
      audio.unlock();
      const fIdx = sim.state.floorIndex || 0;
      const fKey = String(fIdx);
      const nextFloorPacks = { ...(prefs.floor_packs || {}), [fKey]: nextPackId };
      const patch = { floor_packs: { [fKey]: nextPackId } };
      if (fIdx === 0) {
        patch.office_type = nextPackId;
      }
      prefs.floor_packs = nextFloorPacks;
      if (fIdx === 0) prefs.office_type = nextPackId;
      persistPrefs(patch);
      updateOfficeTypeSelect();
      updateRoomCard(true);
      if (state.drawerRoomId) renderRoomDrawer();
      if (bossHudOpen) renderBossHud();
      updateTelemetryAttrs();
      const active = getCurrentOfficePack();
      showFloorToast(tr('office.hud.pack_switched', { floor: fIdx + 1, name: active.name }));
    },
  });
  i18n(officeTypeSelect.trigger, '', '', 'office.hud.pack_aria'); i18n(officeTypeSelect.menu, '', '', 'office.hud.pack_aria');

  // Scenic Elevator Floor Switcher Pill (mounted into the top HUD only while the office has more than one floor)
  const floorSwitcherEl = i18n(el(doc, 'div', 'of-floor-switcher'), '', '', 'office.hud.floor_aria');
  floorSwitcherEl.dataset.control = 'floor-switcher';
  floorSwitcherEl.setAttribute('role', 'group');

  const floorToastEl = el(doc, 'div', 'of-floor-toast');
  floorToastEl.dataset.role = 'floor-toast';
  floorToastEl.hidden = true;

  // A toast may carry one follow-up button (e.g. 查看任務 after a briefing); it then stays long enough to be clicked.
  function showFloorToast(msg, action = null) {
    if (!msg) return;
    const hasAction = Boolean(action && action.label && typeof action.onAction === 'function');
    const text = el(doc, 'span', 'of-floor-toast-text', msg);
    floorToastEl.replaceChildren(text);
    floorToastEl.classList.toggle('has-action', hasAction);
    if (hasAction) {
      const btnLbl = getLang() === 'en' && action.label === '查看任務' ? tr('office.talk.open_task') : action.label;
      const btn = el(doc, 'button', 'of-btn of-btn-xs of-floor-toast-btn', btnLbl);
      btn.type = 'button';
      btn.dataset.action = action.name || 'toast-action';
      btn.addEventListener('click', () => {
        hideFloorToast();
        action.onAction();
      });
      floorToastEl.append(btn);
    }
    floorToastEl.hidden = false;
    floorToastEl.classList.add('is-visible');
    if (floorToastTimer) win.clearTimeout(floorToastTimer);
    floorToastTimer = win.setTimeout(hideFloorToast, hasAction ? 7000 : 2400);
  }

  function hideFloorToast() {
    if (floorToastTimer) win.clearTimeout(floorToastTimer);
    floorToastTimer = null;
    floorToastEl.classList.remove('is-visible', 'has-action');
    floorToastEl.hidden = true;
  }

  function updateFloorSwitcher() {
    const cur = sim.state.floorIndex || 0;
    const total = Math.max(1, sim.state.totalFloors || 1);
    floorSwitcherEl.replaceChildren();
    floorSwitcherEl.dataset.floorIndex = String(cur);
    floorSwitcherEl.dataset.totalFloors = String(total);
    if (total <= 1) {
      // A single-floor office has nothing to switch to, so the pill leaves the DOM instead of showing a lone F1
      floorSwitcherEl.remove();
      return;
    }
    if (floorSwitcherEl.parentNode !== hudLeft) {
      pipeSelect.el.after(floorSwitcherEl);
    }
    for (let i = 0; i < total; i += 1) {
      const btn = el(doc, 'button', `of-floor-tab${i === cur ? ' is-active' : ''}`, `F${i + 1}`);
      btn.type = 'button';
      btn.dataset.floor = String(i);
      btn.setAttribute('aria-pressed', String(i === cur));
      btn.title = tr('office.hud.floor_tip', { floor: i + 1 });
      btn.addEventListener('click', () => {
        audio.unlock();
        switchOfficeFloor(i, { fromElevator: false });
      });
      floorSwitcherEl.append(btn);
    }
  }

  function switchOfficeFloor(nextIndex, { fromElevator = false } = {}) {
    const total = Math.max(1, sim.state.totalFloors || 1);
    const target = ((Math.floor(Number(nextIndex) || 0) % total) + total) % total;
    if (total <= 1) {
      showFloorToast(tr('office.hud.floor_single', { max: MAX_SEATS_PER_FLOOR }, `景觀電梯 · 目前僅有 F1 樓層（每層 ${MAX_SEATS_PER_FLOOR} 席，超過時自動擴展 F2）`));
      return;
    }
    cancelPendingTalk();
    closeBotDialogue();
    state.selectedAgentId = null;
    state.cardLatch = null;
    sim.setFloor(target);
    syncCameraBounds();
    updateFloorSwitcher();
    updateOfficeTypeSelect();
    updateTopHudStates();
    updateTelemetryAttrs();
    if (state.drawerRoomId && !sim.state.floorplan?.roomsById?.[state.drawerRoomId]) {
      closeRoomDrawer();
    }
    if (bossHudOpen) renderBossHud();
    updateRoomCard(true);
    audio.playSfx('chime');
    const occupiedPods = (sim.state.floorplan?.projectPods || []).filter((p) => !p.empty).length;
    showFloorToast(tr('office.hud.floor_arrived', { cur: target + 1, total, pods: occupiedPods }));
  }

  const activeOnlyBtn = el(doc, 'button', 'of-btn');
  activeOnlyBtn.type = 'button';
  activeOnlyBtn.dataset.control = 'active-only';
  activeOnlyBtn.addEventListener('click', () => {
    audio.unlock();
    activeProjectsOnly = !activeProjectsOnly;
    updateTopHudStates();
    syncSimWorld();
    persistPrefs({ display: { active_projects_only: activeProjectsOnly } });
  });

  const pathPreviewBtn = i18n(el(doc, 'button', 'of-btn'), '', 'office.hud.path_preview_tip');
  pathPreviewBtn.type = 'button';
  pathPreviewBtn.dataset.control = 'path-preview';
  pathPreviewBtn.addEventListener('click', () => {
    audio.unlock();
    showWalkways = !showWalkways;
    updateTopHudStates();
  });

  const lightingSeg = i18n(el(doc, 'div', 'of-seg of-scene-seg'), '', '', 'office.lighting.aria');
  lightingSeg.dataset.control = 'lighting';
  lightingSeg.setAttribute('role', 'group');
  const lightingChoices = [
    { mode: 'night', icon: 'moon', label: '夜間', title: '固定夜間燈光' },
    { mode: 'day', icon: 'sun', label: '日間', title: '固定日間燈光' },
    { mode: 'system', icon: 'sync', label: '跟隨全站主題', title: '跟隨全站淺色／深色主題' },
  ];
  const lightingBtns = lightingChoices.map((choice) => {
    const btn = i18n(el(doc, 'button', 'of-seg-btn'), '', `office.lighting.${choice.mode}_title`);
    btn.type = 'button';
    btn.dataset.lighting = choice.mode;
    btn.append(makeIcon(doc, choice.icon, 13), i18n(el(doc, 'span', null, choice.label), `office.lighting.${choice.mode}`));
    btn.addEventListener('click', () => {
      audio.unlock();
      setLightingMode(choice.mode);
    });
    lightingSeg.append(btn);
    return btn;
  });

  const demoBtn = el(doc, 'button', 'of-btn of-btn-demo');
  demoBtn.type = 'button';
  demoBtn.dataset.control = 'demo';
  demoBtn.addEventListener('click', () => {
    audio.unlock();
    const next = !sim.state.demoMode;
    sim.setDemoMode(next);
    if (next) {
      bossHudOpen = false;
      closeCustomizerPopover({ revert: true });
      closeSignPopover({ revert: true });
      closeTvPopover({ revert: true });
      closeTheaterLightbox();
      audioPopoverOpen = false;
      scenePopoverOpen = false;
      fitWorldCamera(camera, 0.96);
      audio.playSfx('chime');
    } else {
      syncSimWorld();
    }
    syncCameraBounds();
    updateTopHudStates();
    syncOverlayVisibility();
    updateDemoBar(true);
  });

  const bossHudBtn = el(doc, 'button', 'of-btn of-btn-gold');
  bossHudBtn.type = 'button';
  bossHudBtn.dataset.control = 'boss-hud';
  bossHudBtn.addEventListener('click', () => {
    audio.unlock();
    toggleBossHud();
  });

  const avatarBtn = el(doc, 'button', 'of-btn');
  avatarBtn.type = 'button';
  avatarBtn.dataset.control = 'avatar';
  avatarBtn.append(makeIcon(doc, 'shirt', 14), i18n(el(doc, 'span', null, '老闆造型'), 'office.hud.avatar'));
  avatarBtn.addEventListener('click', () => {
    audio.unlock();
    if (state.customizerOpen) {
      closeCustomizerPopover({ revert: true });
    } else {
      closeSignPopover({ revert: true });
      closeTvPopover({ revert: true });
      closeTheaterLightbox();
      audioPopoverOpen = false;
      scenePopoverOpen = false;
      bossHudOpen = false;
      state.customizerOpen = true;
      bossAvatarDraft = normalizeBossPrefs(prefs.boss_avatar);
      renderCustomizerPopover();
    }
    syncOverlayVisibility();
  });

  const signBtn = el(doc, 'button', 'of-btn');
  signBtn.type = 'button';
  signBtn.dataset.control = 'company-sign';
  signBtn.append(makeIcon(doc, 'sign', 14), i18n(el(doc, 'span', null, '公司招牌'), 'office.hud.sign'));
  signBtn.addEventListener('click', () => {
    audio.unlock();
    if (state.signPopoverOpen) {
      closeSignPopover({ revert: true });
      syncOverlayVisibility();
    } else {
      openSignPopover();
    }
  });

  const tvBtn = i18n(el(doc, 'button', 'of-btn of-btn-tv'), '', 'office.hud.tv_tip');
  tvBtn.type = 'button';
  tvBtn.dataset.control = 'lounge-tv';
  tvBtn.addEventListener('click', () => {
    audio.unlock();
    if (state.tvPopoverOpen) {
      closeTvPopover({ revert: true });
      syncOverlayVisibility();
    } else {
      openTvPopover();
    }
  });

  const audioBtn = el(doc, 'button', 'of-btn of-btn-icon');
  audioBtn.type = 'button';
  audioBtn.dataset.control = 'audio';
  audioBtn.addEventListener('click', () => {
    audio.unlock();
    audioPopoverOpen = !audioPopoverOpen;
    if (audioPopoverOpen) {
      closeCustomizerPopover({ revert: true });
      closeSignPopover({ revert: true });
      closeTvPopover({ revert: true });
      closeTheaterLightbox();
      scenePopoverOpen = false;
      bossHudOpen = false;
      renderAudioPopover();
    }
    syncOverlayVisibility();
  });

  const tickerBtn = i18n(el(doc, 'button', 'of-ticker'), '', 'office.hud.ticker_tip');
  tickerBtn.type = 'button';
  tickerBtn.dataset.role = 'ticker';
  tickerBtn.hidden = true;
  let latestTickerRoomId = null;
  tickerBtn.addEventListener('click', () => {
    audio.unlock();
    if (latestTickerRoomId) {
      flyCameraToRoom(latestTickerRoomId, 1.2);
    }
  });

  // "Scene" gathers the occasional view / look / demo controls so the top HUD stays on a single row
  const sceneBtn = i18n(el(doc, 'button', 'of-btn of-btn-scene'), '', 'office.scene.title_tip');
  sceneBtn.type = 'button';
  sceneBtn.dataset.control = 'scene';
  sceneBtn.setAttribute('aria-haspopup', 'dialog');
  sceneBtn.append(makeIcon(doc, 'scene', 14), i18n(el(doc, 'span', null, '場景'), 'office.scene.title'));
  sceneBtn.addEventListener('click', () => {
    audio.unlock();
    if (scenePopoverOpen) closeScenePopover();
    else openScenePopover();
  });

  // Site-wide actions the lens deck no longer carries in the game views. The page header keeps owning them (its
  // buttons are only hidden here), so each entry forwards to the real control and stays in step with it.
  const clickSiteControl = (id) => {
    const target = doc.getElementById(id);
    if (!target) return false;
    target.click();
    return true;
  };

  // The label is the site palette button's own text, so the two never drift apart
  const paletteLabel = (doc.getElementById('command')?.textContent || '').trim() || 'Ctrl K';
  const paletteBtn = i18n(el(doc, 'button', 'of-btn of-btn-palette', paletteLabel), '', 'office.hud.palette_title', 'office.hud.palette_aria');
  paletteBtn.type = 'button'; paletteBtn.dataset.control = 'palette';
  paletteBtn.addEventListener('click', () => { audio.unlock(); clickSiteControl('command'); });

  const siteThemeBtn = i18n(el(doc, 'button', 'of-btn'), '', 'office.hud.site_theme_title');
  siteThemeBtn.type = 'button'; siteThemeBtn.dataset.control = 'site-theme';
  siteThemeBtn.append(makeIcon(doc, 'sync', 13), i18n(el(doc, 'span', null, '切換深淺色主題'), 'office.hud.site_theme'));
  siteThemeBtn.addEventListener('click', () => { audio.unlock(); clickSiteControl('themeToggle'); });

  const siteLangBtn = el(doc, 'button', 'of-btn', tr('office.site_lang_btn'));
  siteLangBtn.type = 'button'; siteLangBtn.dataset.control = 'site-lang'; siteLangBtn.title = tr('office.site_lang_title');
  siteLangBtn.addEventListener('click', () => { audio.unlock(); if (!clickSiteControl('langToggle')) setLang(getLang() === 'en' ? 'zh-TW' : 'en'); });

  const newDraftBtn = i18n(el(doc, 'button', 'of-btn'), '', 'office.hud.new_draft_title');
  newDraftBtn.type = 'button'; newDraftBtn.dataset.control = 'new-draft';
  newDraftBtn.append(i18n(el(doc, 'span', null, '\uFF0B 新增草稿'), 'office.hud.new_draft'));
  newDraftBtn.addEventListener('click', () => { audio.unlock(); closeScenePopover(); clickSiteControl('create'); });

  const trendsHudBtn = i18n(el(doc, 'button', 'of-btn', '趨勢報表'), 'office.hud.trends', 'office.hud.trends_title');
  trendsHudBtn.type = 'button'; trendsHudBtn.dataset.control = 'trends-report';
  trendsHudBtn.addEventListener('click', () => { audio.unlock(); if (bossHudOpen && state.bossHudTab === 'trends') closeBossHud(); else openBossHud('trends'); });

  // Top-right command strip: one pixel board holding both groups. The floor switcher joins hudLeft from
  // updateFloorSwitcher(), and only on multi-floor offices.
  const hudLeft = el(doc, 'div', 'of-hud-group of-hud-left');
  hudLeft.append(pipeSelect.el, sceneBtn, trendsHudBtn);

  const hudRight = el(doc, 'div', 'of-hud-group of-hud-right');
  hudRight.append(tickerBtn, bossHudBtn, audioBtn, paletteBtn);

  const commandStrip = i18n(el(doc, 'div', 'of-command-strip'), '', '', 'office.hud.strip_aria');
  commandStrip.dataset.role = 'command-strip';
  commandStrip.setAttribute('role', 'toolbar');
  commandStrip.append(hudLeft, hudRight);

  hudTop.append(commandStrip);

  // Live 8-Step Demo Caption Strip
  const demoBar = el(doc, 'div', 'of-demo-bar');
  demoBar.hidden = true;
  const demoBadge = el(doc, 'span', 'of-demo-badge', 'DEMO 1/8');
  const demoText = el(doc, 'span', 'of-demo-text', '');
  demoText.id = 'ofDemoCaption';
  const demoExitBtn = i18n(el(doc, 'button', 'of-btn of-btn-xs', '結束劇本'), 'office.hud.demo_exit');
  demoExitBtn.type = 'button';
  demoExitBtn.addEventListener('click', () => {
    sim.setDemoMode(false);
    syncSimWorld();
    syncCameraBounds();
    updateTopHudStates();
    updateDemoBar(true);
  });
  demoBar.append(demoBadge, demoText, demoExitBtn);

  // Floating Cursor / Boss-Anchored Status Popover inside .of-stage
  const roomCard = el(doc, 'div', 'of-room-card of-status-card');
  roomCard.dataset.role = 'status-popover';
  roomCard.dataset.anchor = 'none';
  roomCard.hidden = true;

  // Bottom-Left "?" toggle + Keybind Hint Strip (shown for 5s on entry, then folded away behind the toggle)
  const controlsHint = i18n(el(
    doc,
    'div',
    'of-controls-hint is-open',
    'WASD/點擊移動 · E 詳情/互動 · F 全景 · Space 跟隨 · T 交代任務 · B 老闆指令台 · M 小地圖 · / 搜尋 · N 新草稿 · ? 收合說明',
  ), 'office.hud.controls_hint');
  controlsHint.id = `of-hotkeys-${nextSelectUid()}`;
  controlsHint.dataset.role = 'hotkeys';

  const helpBtn = i18n(el(doc, 'button', 'of-help-btn', '?'), '', 'office.hud.help_title', 'office.hud.help_aria');
  helpBtn.type = 'button'; helpBtn.dataset.control = 'hotkeys';
  helpBtn.setAttribute('aria-controls', controlsHint.id); helpBtn.setAttribute('aria-expanded', 'true');
  helpBtn.addEventListener('click', () => { audio.unlock(); setHotkeysOpen(!hotkeysOpen); });

  // Bottom-Right Interactive Corner Minimap
  const minimapBox = el(doc, 'div', 'of-minimap-box');
  const minimapHead = el(doc, 'div', 'of-minimap-head');
  const zoomOutBtn = i18n(el(doc, 'button', 'of-mini-btn of-mini-btn-glyph', '\u2212'), '', 'office.hud.zoom_out_title', 'office.hud.zoom_out');
  zoomOutBtn.type = 'button'; zoomOutBtn.dataset.action = 'zoom-out';
  zoomOutBtn.addEventListener('click', () => zoomByFactor(1 / 1.18));

  const zoomLabel = el(doc, 'span', 'of-zoom-readout', '92%');

  const zoomInBtn = i18n(el(doc, 'button', 'of-mini-btn of-mini-btn-glyph', '\uFF0B'), '', 'office.hud.zoom_in_title', 'office.hud.zoom_in');
  zoomInBtn.type = 'button'; zoomInBtn.dataset.action = 'zoom-in';
  zoomInBtn.addEventListener('click', () => zoomByFactor(1.18));

  // Text-only labels: five 24px-tall buttons plus the readout have to fit the 224px minimap width
  const fitBtn = i18n(el(doc, 'button', 'of-mini-btn', '全景'), 'office.hud.fit', 'office.hud.fit_title');
  fitBtn.type = 'button'; fitBtn.dataset.action = 'fit-all';
  fitBtn.addEventListener('click', () => { audio.unlock(); fitWorldCamera(camera, 0.96); updateZoomReadout(true); });

  const followBtn = i18n(el(doc, 'button', 'of-mini-btn', '跟隨'), 'office.hud.follow', 'office.hud.follow_title');
  followBtn.type = 'button'; followBtn.dataset.action = 'follow-boss';
  followBtn.addEventListener('click', () => { audio.unlock(); camera.followBoss = true; camera.targetX = sim.state.boss.x; camera.targetY = sim.state.boss.y; clampCameraTarget(camera); updateZoomReadout(true); });

  const minimapToggleBtn = i18n(el(doc, 'button', 'of-mini-btn', '收合'), '', 'office.hud.minimap_title');
  minimapToggleBtn.type = 'button'; minimapToggleBtn.dataset.action = 'toggle-minimap';
  minimapToggleBtn.addEventListener('click', () => toggleMinimap());

  minimapHead.append(zoomOutBtn, zoomLabel, zoomInBtn, fitBtn, followBtn, minimapToggleBtn);

  const minimapCanvasWrap = el(doc, 'div', 'of-minimap-canvas-wrap');
  const minimapCanvas = el(doc, 'canvas', 'of-minimap-canvas');
  minimapCanvas.width = MINIMAP_W;
  minimapCanvas.height = MINIMAP_H;
  minimapCanvas.style.width = `${MINIMAP_W}px`;
  minimapCanvas.style.height = `${MINIMAP_H}px`;
  minimapCanvasWrap.append(minimapCanvas);
  minimapBox.append(minimapHead, minimapCanvasWrap);

  // Slide-over Panels & Popovers
  const drawerEl = i18n(el(doc, 'aside', 'of-drawer'), '', '', 'office.hud.drawer_aria');
  drawerEl.dataset.panel = 'room-drawer'; drawerEl.hidden = true;

  const bossHudEl = i18n(el(doc, 'section', 'of-boss-hud'), '', '', 'office.hud.deck_aria');
  bossHudEl.dataset.panel = 'boss-hud'; bossHudEl.dataset.dock = 'right'; bossHudEl.hidden = true;

  const customizerPopEl = i18n(el(doc, 'section', 'of-popover of-avatar-pop'), '', '', 'office.hud.avatar_aria');
  customizerPopEl.dataset.panel = 'avatar-pop'; customizerPopEl.hidden = true;

  const signPopEl = i18n(el(doc, 'section', 'of-popover of-sign-pop'), '', '', 'office.hud.sign_aria');
  signPopEl.dataset.panel = 'sign-pop'; signPopEl.hidden = true;

  const tvPopEl = i18n(el(doc, 'section', 'of-popover of-tv-pop'), '', '', 'office.hud.tv_aria');
  tvPopEl.dataset.panel = 'lounge-tv-pop'; tvPopEl.hidden = true;

  const audioPopEl = i18n(el(doc, 'section', 'of-popover of-audio-pop'), '', '', 'office.hud.audio_aria');
  audioPopEl.dataset.panel = 'audio-pop'; audioPopEl.hidden = true;

  const divergencePopEl = i18n(el(doc, 'section', 'of-divergence'), '', '', 'office.hud.dm_aria');
  divergencePopEl.dataset.panel = 'divergence-pop'; divergencePopEl.setAttribute('role', 'dialog'); divergencePopEl.setAttribute('aria-modal', 'true'); divergencePopEl.hidden = true;

  const scenePopEl = i18n(el(doc, 'section', 'of-popover of-scene-pop'), '', '', 'office.scene.aria');
  scenePopEl.dataset.panel = 'scene-pop'; scenePopEl.setAttribute('role', 'dialog'); scenePopEl.hidden = true;
  {
    const head = el(doc, 'div', 'of-pop-head');
    const title = el(doc, 'strong', 'of-pop-title-inline');
    title.append(makeIcon(doc, 'scene', 14), i18n(el(doc, 'span', null, '場景'), 'office.scene.title'));
    const closeBtn = i18n(el(doc, 'button', 'of-icon-btn'), '', '', 'office.scene.close_aria');
    closeBtn.type = 'button'; closeBtn.dataset.action = 'close-scene';
    closeBtn.append(makeIcon(doc, 'close', 13));
    closeBtn.addEventListener('click', closeScenePopover);
    head.append(title, closeBtn);

    const makeGroup = (key, label, rows) => {
      const group = i18n(el(doc, 'div', 'of-scene-group'), '', '', `office.scene.group.${key}`);
      group.dataset.sceneGroup = key; group.setAttribute('role', 'group');
      group.append(i18n(el(doc, 'div', 'of-scene-title', label), `office.scene.group.${key}`));
      for (const row of rows) {
        const rowEl = el(doc, 'div', 'of-scene-row');
        if (row.label) rowEl.append(i18n(el(doc, 'span', 'of-scene-label', row.label), row.label === '辦公室類型' ? 'office.scene.row.pack' : 'office.scene.row.lighting'));
        rowEl.append(...row.items);
        group.append(rowEl);
      }
      return group;
    };

    const body = el(doc, 'div', 'of-scene-body');
    body.append(
      makeGroup('view', '檢視', [
        { label: '辦公室類型', items: [officeTypeSelect.el] },
        { label: '日夜燈光', items: [lightingSeg] },
        { items: [activeOnlyBtn] },
      ]),
      makeGroup('look', '外觀', [{ items: [avatarBtn, signBtn, tvBtn] }]),
      makeGroup('show', '展示', [{ items: [demoBtn] }]),
      makeGroup('advanced', '進階', [{ items: [pathPreviewBtn] }]),
      makeGroup('site', '全站', [{ items: [siteThemeBtn, newDraftBtn] }]),
    );
    siteThemeBtn.after(siteLangBtn);
    scenePopEl.append(head, body);
  }

  const botDialogueEl = i18n(el(doc, 'section', 'of-bot-dialogue'), '', '', 'office.hud.dialogue_aria');
  botDialogueEl.dataset.panel = 'bot-dialogue'; botDialogueEl.hidden = true;

  const tvLightboxEl = i18n(el(doc, 'section', 'office-yt-lightbox'), '', '', 'office.hud.lightbox_aria');
  tvLightboxEl.dataset.panel = 'tv-lightbox'; tvLightboxEl.setAttribute('role', 'dialog'); tvLightboxEl.setAttribute('aria-modal', 'true'); tvLightboxEl.hidden = true;
  tvLightboxEl.addEventListener('click', (ev) => {
    if (ev.target === tvLightboxEl) {
      closeTheaterLightbox();
    }
  });

  // Put overlays inside stageWrap so docked top HUD NEVER obscures 2F skyline windows or nameplates!
  stageWrap.append(
    stageCanvas,
    ytOverlayEl,
    demoBar,
    floorToastEl,
    roomCard,
    helpBtn,
    controlsHint,
    minimapBox,
    drawerEl,
    bossHudEl,
    customizerPopEl,
    signPopEl,
    tvPopEl,
    audioPopEl,
    scenePopEl,
    botDialogueEl,
    tvLightboxEl,
    divergencePopEl,
  );
  root.append(hudTop, stageWrap);
  container.replaceChildren(root);

  // ---------------- Module wiring
  // The feature modules share one ctx: the engines, the DOM nodes and the view's own functions (hoisted, so the
  // ones declared further down are already there). `state` carries the variables more than one module touches:
  // each stays a plain `let` in the module that owns it and is published as an accessor, read-only unless a
  // sibling really writes it. The modules call each other in cycles, so all are created first and linked after.
  // Nothing above this block may call into a feature module.
  const state = {};
  Object.defineProperties(state, {
    tasks: { get: () => tasks },
    options: { get: () => options },
    handlers: { get: () => handlers },
    lightingMode: { get: () => lightingMode },
    prefs: { get: () => prefs },
    showWalkways: { get: () => showWalkways },
    minimapOpen: { get: () => minimapOpen },
    bossAvatarDraft: { get: () => bossAvatarDraft, set: (v) => { bossAvatarDraft = v; } },
    companySignDraft: { get: () => companySignDraft, set: (v) => { companySignDraft = v; } },
    loungeTvDraft: { get: () => loungeTvDraft, set: (v) => { loungeTvDraft = v; } },
    officePacks: { get: () => officePacks },
    recentHandoffHistory: { get: () => recentHandoffHistory },
    floorToastTimer: { get: () => floorToastTimer, set: (v) => { floorToastTimer = v; } },
    selectedRoomId: { get: () => selectedRoomId, set: (v) => { selectedRoomId = v; } },
    bossHudOpen: { get: () => bossHudOpen, set: (v) => { bossHudOpen = v; } },
    audioPopoverOpen: { get: () => audioPopoverOpen, set: (v) => { audioPopoverOpen = v; } },
    scenePopoverOpen: { get: () => scenePopoverOpen, set: (v) => { scenePopoverOpen = v; } },
    hotkeysOpen: { get: () => hotkeysOpen },
    dashboardDays: { get: () => dashboardDays, set: (v) => { dashboardDays = v; } },
    sceneBossStanding: { get: () => sceneBossStanding },
    lastFocusProject: { get: () => lastFocusProject },
    disposed: { get: () => disposed },
    hudDismissedOnWayToSeat: { get: () => hudDismissedOnWayToSeat, set: (v) => { hudDismissedOnWayToSeat = v; } },
    bossHasMoved: { get: () => bossHasMoved },
    stageCssW: { get: () => stageCssW },
    stageCssH: { get: () => stageCssH },
    latestTickerRoomId: { get: () => latestTickerRoomId, set: (v) => { latestTickerRoomId = v; } },
  });
  const ctx = {
    state,
    container, doc, win, decisionsState, deckFoldOpen, selectManager, sim, scenePlan, renderer, camera, audio,
    seatCam, root, stageWrap, stageCanvas, ytScreenEl, ytFrameSlot, ytTitleEl, ytMiniChangeBtn, signBtn, tvBtn,
    tickerBtn, sceneBtn, commandStrip, demoBar, demoBadge, demoText, roomCard, controlsHint, helpBtn, minimapBox,
    zoomLabel, followBtn, minimapCanvas, drawerEl, bossHudEl, customizerPopEl, signPopEl, tvPopEl, audioPopEl,
    scenePopEl, botDialogueEl, tvLightboxEl, divergencePopEl,
    getCurrentOfficePack, readCsrfToken, fetchDecisions, submitBotTalkRequest, getActiveCompanySign,
    getActiveLoungeTv, resolveRenderTheme, closeScenePopover, persistPrefs, showFloorToast, switchOfficeFloor,
    toggleMinimap, setHotkeysOpen, updateTopHudStates, syncOverlayVisibility, zoomByFactor, flyCameraToRoom,
    officeCommandVerbs, roomDisplayLabel, findRoomHoldingTaskId, startLoop, stopLoop, syncSimWorld,
  };
  const dialogue = createOfficeDialogue(ctx);
  const panels = createOfficePanels(ctx);
  const popovers = createOfficePopovers(ctx);
  const input = createOfficeInput(ctx);
  const modules = [dialogue, panels, popovers, input];
  for (const mod of modules) Object.assign(ctx, mod.api);
  for (const mod of modules) mod.link();
  const {
    updateDemoBar, updateTicker, updateZoomReadout, sidePanelWidth, refreshStageLayoutCache, positionRoomCard,
    updateRoomCard, updateTelemetryAttrs, positionBotDialogue, closeBotDialogue, openBotDialogue, cancelPendingTalk,
    stepPendingTalk,
  } = dialogue.api;
  const {
    closeRoomDrawer, renderRoomDrawer, openBossHud, closeBossHud, bossOnWayToSeat, pendingOwnerDecisions,
    resolveSceneStats, toggleBossHud, updateBossDecisionResults, renderBossHud, syncHiddenEmptyProjects,
  } = panels.api;
  const {
    closeCustomizerPopover, closeSignPopover, closeTvPopover, closeTheaterLightbox, openSignPopover, openTvPopover,
    openTheaterLightbox, renderCustomizerPopover, unmountWallYouTubeIframe, syncLoungeTvOverlay,
    disableLoungeTvPlayback, renderAudioPopover, tickDivergenceMeter,
  } = popovers.api;
  const {
    onStagePointerDown, onStagePointerMove, onStagePointerUp, onStageDblClick, onStagePointerLeave,
    onCardPointerEnter, onCardPointerLeave, onCardPointerDown, onCardPointerUp, onStageWheel, onMinimapPointerDown,
    onMinimapPointerMove, onMinimapPointerUp, clearHeldBossKeys, onKeyDown, onKeyUp, onDocPointerDown,
    onHotkeysKeyCapture, onVisibilityChange,
  } = input.api;

  // ---------------- HUD & UI Helpers

  // The M key and the minimap's own button share this: the corner minimap is the only map there is
  function toggleMinimap() {
    minimapOpen = !minimapOpen;
    syncMinimapCollapse();
    persistPrefs({ camera: { minimap_open: minimapOpen } });
  }

  function syncMinimapCollapse() {
    minimapCanvasWrap.hidden = !minimapOpen;
    minimapToggleBtn.textContent = minimapOpen ? tr('office.hud.collapse') : tr('office.hud.expand');
    minimapToggleBtn.setAttribute('aria-expanded', String(Boolean(minimapOpen)));
    minimapBox.classList.toggle('is-collapsed', !minimapOpen);
    stageWrap.classList.toggle('has-minimap-open', Boolean(minimapOpen));
    refreshStageLayoutCache();
    positionRoomCard(true);
  }

  function updateLightingSeg() {
    for (const btn of lightingBtns) {
      btn.setAttribute('aria-pressed', String(btn.dataset.lighting === lightingMode));
    }
  }

  // Shortcut strip: open on entry, folds itself away after 5s, then only the "?" toggle (button or key) brings it back
  function prefersReducedMotion() {
    try {
      return Boolean(win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch {
      return false;
    }
  }

  function clearHotkeyTimers() {
    if (hotkeysAutoTimer) {
      win.clearTimeout(hotkeysAutoTimer);
      hotkeysAutoTimer = null;
    }
    if (hotkeysFadeTimer) {
      win.clearTimeout(hotkeysFadeTimer);
      hotkeysFadeTimer = null;
    }
  }

  function setHotkeysOpen(nextOpen) {
    clearHotkeyTimers();
    hotkeysOpen = Boolean(nextOpen);
    helpBtn.setAttribute('aria-expanded', String(hotkeysOpen));
    root.dataset.hotkeys = hotkeysOpen ? 'open' : 'closed';
    if (hotkeysOpen) {
      controlsHint.hidden = false;
      controlsHint.classList.add('is-open');
    } else {
      controlsHint.classList.remove('is-open');
      const finish = () => {
        hotkeysFadeTimer = null;
        controlsHint.hidden = true;
        refreshStageLayoutCache();
        positionRoomCard(true);
      };
      // A timer, not transitionend: with reduced motion there is no transition to wait for
      if (prefersReducedMotion()) finish();
      else hotkeysFadeTimer = win.setTimeout(finish, HOTKEYS_FADE_MS);
    }
    refreshStageLayoutCache();
    positionRoomCard(true);
  }

  function updatePipelineSelect() {
    const list = (Array.isArray(options.pipelines) && options.pipelines.length > 0 ? options.pipelines : [DEFAULT_OFFICE_BLUEPRINT]).map(localizeBuiltinPipeline);
    const activeBp = resolveBlueprint(options);
    const sig = `${getLang()}|${list.map((p) => `${p.id}:${p.name || p.id}`).join('|')}=>${activeBp.id}`;
    if (pipeSelect.el.dataset.sig === sig) return;
    pipeSelect.el.dataset.sig = sig;
    pipeSelect.setOptions(list.map((bp) => ({ value: bp.id, label: bp.name || bp.id })), activeBp.id);
  }

  function updateOfficeTypeSelect() {
    const active = getCurrentOfficePack();
    const localized = officePacks.map(localizeBuiltinOfficePack);
    const sig = `${getLang()}|${localized.map((p) => `${p.id}:${p.name}`).join('|')}=>${active.id}`;
    root.dataset.officeType = active.id;
    if (root.style && active.theme_accent) root.style.setProperty('--of-pack-accent', active.theme_accent);
    if (officeTypeSelect.el.dataset.sig === sig) return;
    officeTypeSelect.el.dataset.sig = sig;
    officeTypeSelect.setOptions(localized.map((p) => ({ value: p.id, label: p.name })), active.id);
  }

  function updateTopHudStates() {
    updatePipelineSelect();
    updateOfficeTypeSelect();
    updateLightingSeg();
    sceneBtn.setAttribute('aria-expanded', String(scenePopoverOpen));

    activeOnlyBtn.textContent = tr('office.hud.active_only');
    activeOnlyBtn.setAttribute('aria-pressed', String(activeProjectsOnly));

    pathPreviewBtn.textContent = tr('office.hud.path_preview');
    pathPreviewBtn.setAttribute('aria-pressed', String(showWalkways));

    const isDemo = Boolean(sim.state.demoMode);
    demoBtn.replaceChildren(makeIcon(doc, isDemo ? 'stop' : 'play', 13), el(doc, 'span', null, tr(isDemo ? 'office.hud.demo_stop' : 'office.hud.demo_start')));
    demoBtn.setAttribute('aria-pressed', String(isDemo));

    const urgentCount = dialogue.api.approvals(true).length;
    bossHudBtn.replaceChildren(makeIcon(doc, 'crown', 14), el(doc, 'span', null, tr('office.hud.deck_btn')));
    if (urgentCount > 0) bossHudBtn.append(el(doc, 'span', 'of-hud-badge is-alert', String(urgentCount)));
    bossHudBtn.setAttribute('aria-pressed', String(bossHudOpen));
    updateFloorSwitcher();

    const audioOn = Boolean(prefs.audio.sfx_enabled || prefs.audio.bgm_enabled);
    const audioLabel = tr(audioOn ? 'office.hud.audio_title_on' : 'office.hud.audio_title_off');
    audioBtn.replaceChildren(makeIcon(doc, audioOn ? 'sound' : 'soundOff', 16));
    audioBtn.dataset.audioOn = String(audioOn);
    audioBtn.title = audioLabel;
    audioBtn.setAttribute('aria-label', audioLabel);
    audioBtn.setAttribute('aria-pressed', String(audioPopoverOpen));
    avatarBtn.setAttribute('aria-pressed', String(state.customizerOpen));
    signBtn.setAttribute('aria-pressed', String(state.signPopoverOpen));

    const tvState = getActiveLoungeTv();
    const tvLive = Boolean(tvState.enabled && tvState.video_id);
    tvBtn.replaceChildren(makeIcon(doc, 'tv', 14), el(doc, 'span', null, tr('office.hud.tv')));
    if (tvLive) tvBtn.append(el(doc, 'span', 'of-tv-live-dot'));
    tvBtn.classList.toggle('is-tv-live', tvLive);
    tvBtn.setAttribute('aria-pressed', String(state.tvPopoverOpen || state.theaterLightboxOpen));
  }

  function syncOverlayVisibility() {
    selectManager.closeActive({ restoreFocus: false });
    drawerEl.hidden = !state.drawerRoomId;
    bossHudEl.hidden = !bossHudOpen;
    customizerPopEl.hidden = !state.customizerOpen;
    signPopEl.hidden = !state.signPopoverOpen;
    tvPopEl.hidden = !state.tvPopoverOpen;
    audioPopEl.hidden = !audioPopoverOpen;
    scenePopEl.hidden = !scenePopoverOpen;
    botDialogueEl.hidden = !state.botDialogueTarget;
    tvLightboxEl.hidden = !state.theaterLightboxOpen;
    divergencePopEl.hidden = !state.divergenceOpen;
    stageWrap.classList.toggle('has-drawer', Boolean(state.drawerRoomId));
    stageWrap.classList.toggle('has-boss-hud', Boolean(bossHudOpen));
    refreshStageLayoutCache();
    updateTopHudStates();
    updateRoomCard(true);
  }

  function syncCameraBounds() {
    const fplan = sim.state.floorplan;
    if (!fplan) return;
    camera.worldW = fplan.worldW;
    camera.worldH = fplan.worldH;
    clampCameraTarget(camera);
  }

  function syncSimWorld() {
    const bp = resolveBlueprint(options);
    const projects = buildProjectCatalog(tasks, options);
    sim.syncWorldData({
      tasks,
      senseData: options.senseData || null,
      blueprint: bp,
      projects,
      activeProjectsOnly,
      hiddenEmptyProjects: syncHiddenEmptyProjects(),
      dispatcherLabel: options.dispatcherLabel || options.senseData?.dispatcher_label || '',
      dispatcherName: options.dispatcherName || options.senseData?.dispatcher_name || '',
    });
    dialogue.api.syncApprovalBubbles();
    syncCameraBounds();
  }

  function zoomByFactor(factor, sx = stageCssW * 0.5, sy = stageCssH * 0.5) {
    zoomCameraAt(camera, camera.targetZoom * factor, sx, sy);
    updateZoomReadout(true);
  }

  function flyCameraToRoom(roomId, desiredZoom = 1.2) {
    const fplan = sim.state.floorplan;
    const room = fplan?.roomsById?.[roomId];
    if (!room) return false;
    focusRoomCamera(camera, room, desiredZoom);
    // With the deck or the drawer open the room is centred in the stage that is still visible, not behind the panel
    const sideW = sidePanelWidth();
    if (sideW > 0 && stageCssW - sideW >= 360) {
      camera.targetX += (sideW * 0.5) / camera.targetZoom;
      clampCameraTarget(camera);
    }
    selectedRoomId = room.id;
    flashRoomId = room.id;
    flashRoomUntilMs = performance.now() + 1800;
    updateZoomReadout(true);
    return true;
  }

  // Fly to a project's pod wherever it is: a pod on another floor takes the elevator there first. False when the
  // project has no pod in this office (filtered out, archived, unknown).
  function focusProjectRoom(projectId) {
    const pid = String(projectId || '').trim();
    if (!pid) return false;
    const onFloor = resolveProjectFocusFloor(sim.state.floorplan, pid);
    if (Number.isInteger(onFloor) && onFloor !== (sim.state.floorIndex || 0)) {
      switchOfficeFloor(onFloor, { fromElevator: false });
    }
    const room = findProjectFocusRoom(sim.state.floorplan, pid);
    if (!room) return false;
    return flyCameraToRoom(room.id, 1.25);
  }

  // U5-1: the project in the URL (?view=office&project=<pid>) is where the camera goes, ahead of a remembered scene.
  // Applied on entering and again only when the host passes a different project: a refresh re-sends the same value
  // on every live update and must not pull the camera back.
  function applyProjectFocus(projectId) {
    const pid = typeof projectId === 'string' ? projectId.trim() : '';
    if (!pid) { lastFocusProject = null; return false; }
    if (pid === (lastFocusProject || '')) return false;
    if (!focusProjectRoom(pid)) return false;
    lastFocusProject = pid;
    cameraClaimed = true;
    return true;
  }

  // ---------------- U5-4 palette verbs: what the office offers in the command palette while it is on screen

  function officeCommandVerbs() {
    if (disposed) return [];
    const fplan = sim.state.floorplan;
    const labels = new Map(buildProjectCatalog(tasks, options).map((p) => [p.id, p.label]));
    const projects = Object.keys(fplan?.projectFloorMap || {}).map((id) => ({ id, label: labels.get(id) || id }));
    const bots = sim.state.agents.map((a) => ({ id: a.id, name: a.label }));
    return buildOfficeCommandVerbs({
      projects,
      bots,
      totalFloors: sim.state.totalFloors || 1,
      floorIndex: sim.state.floorIndex || 0,
      lightingMode,
    }).map((verb) => ({ label: verb.label, group: tr('office.cmd.group'), run: () => runOfficeVerb(verb) }));
  }

  function runOfficeVerb(verb) {
    if (disposed || !verb) return;
    audio.unlock();
    if (verb.kind === 'goto') {
      if (focusProjectRoom(verb.id)) {
        lastFocusProject = verb.id;
        cameraClaimed = true;
        audio.playSfx('chime');
        // The project just flown to becomes the one in focus for the other views too (the host puts it in the URL)
        if (typeof handlers.onFocusProject === 'function') handlers.onFocusProject(verb.id);
      } else if (handlers.onNotice) {
        const podLabel = getRoomPackMeta(getCurrentOfficePack(), { kind: 'project' }).label;
        handlers.onNotice(tr('office.cmd.no_pod', { id: verb.id, pod: podLabel }));
      }
      if (typeof stageCanvas.focus === 'function') stageCanvas.focus({ preventScroll: true });
      return;
    }
    if (verb.kind === 'talk') {
      const bot = sim.state.agents.find((a) => a.id === verb.id);
      if (!bot) {
        if (handlers.onNotice) handlers.onNotice(tr('office.cmd.bot_off_floor'));
        return;
      }
      audio.playSfx('chime');
      state.selectedAgentId = bot.id;
      openBotDialogue(bot);
      return;
    }
    if (verb.kind === 'lighting') {
      setLightingMode(verb.next);
      showFloorToast(tr('office.lighting.switched', { mode: localizeLightingMode(verb.next) }));
      return;
    }
    if (verb.kind === 'floor') {
      switchOfficeFloor(verb.next, { fromElevator: false });
    }
  }

  function registerPaletteVerbs(on) {
    if (typeof handlers.onRegisterCommands !== 'function') return;
    try {
      handlers.onRegisterCommands(on ? officeCommandVerbs : null);
    } catch {
      /* the palette is optional: the office works without it */
    }
  }

  function roomDisplayLabel(room) {
    if (!room) return '';
    const activePack = getCurrentOfficePack();
    if (room.kind !== 'project' && activePack) {
      const meta = getRoomPackMeta(activePack, room);
      if (meta && meta.label) return meta.label;
    }
    if (
      sim.state.isSoftwareFactory &&
      (room.kind === 'terminal' || room.roomType === 'publish_gate') &&
      (room.stageKey === 'done' || room.label === '出貨口' || room.roomType === 'publish_gate')
    ) {
      return tr('office.room.sre');
    }
    return String(room.label || room.shortLabel || room.id);
  }

  function findRoomHoldingTaskId(taskId) {
    if (!taskId) return null;
    const tid = String(taskId).trim();
    const fplan = sim.state.floorplan;
    if (!fplan) return null;
    for (const room of fplan.rooms) {
      const m = sim.state.roomMetrics[room.id];
      if (!m) continue;
      if (
        m.workingTasks.some((t) => String(t.id) === tid) ||
        m.queuedTasks.some((t) => String(t.id) === tid) ||
        m.blockedTasks.some((t) => String(t.id) === tid)
      ) {
        return room;
      }
    }
    const found = tasks.find((t) => String(t.id) === tid);
    if (found) {
      const byProj = getRoomForTask(fplan, found.stage || 'dev', found.project);
      if (byProj) return byProj;
      const projFallback = fplan.rooms.find((r) => r.kind === 'project' && r.projectId === found.project);
      if (projFallback) return projFallback;
    }
    return null;
  }

  // ---------------- Canvas Sizing & Rendering Loop

  function resizeStageCanvas() {
    const rect = stageWrap.getBoundingClientRect();
    const cssW = Math.max(320, Math.round(rect.width || container.clientWidth || 1200));
    const cssH = Math.max(400, Math.round(rect.height || container.clientHeight || 720));
    const dpr = Math.min(2, Number(win.devicePixelRatio) || 1);
    lastDpr = dpr;
    stageCssW = cssW;
    stageCssH = cssH;

    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (stageCanvas.width !== targetW || stageCanvas.height !== targetH) {
      stageCanvas.width = targetW;
      stageCanvas.height = targetH;
    }

    const miniW = Math.round(MINIMAP_W * dpr);
    const miniH = Math.round(MINIMAP_H * dpr);
    if (minimapCanvas.width !== miniW || minimapCanvas.height !== miniH) {
      minimapCanvas.width = miniW;
      minimapCanvas.height = miniH;
    }

    camera.viewW = cssW;
    camera.viewH = cssH;
    clampCameraTarget(camera);
    refreshStageLayoutCache();
    if (!roomCard.hidden) {
      state.cardMeasuredW = roomCard.offsetWidth || state.cardMeasuredW;
      state.cardMeasuredH = roomCard.offsetHeight || state.cardMeasuredH;
      positionRoomCard();
    }
  }

  // ---------------- Seat push-in: seated at the desk with the Command Deck open, the camera eases in on the Boss

  function seatPushWanted() {
    const boss = sim.state.boss;
    return Boolean(
      boss.inChair && boss.interactStationId === 'boss_desk' && bossHudOpen
      && !sim.state.demoMode && !state.theaterLightboxOpen,
    );
  }

  // Aim the camera at the seat pose and remember exactly what was set: any later difference means someone else
  // (wheel, drag, fly-to, follow toggle, fit) took the camera, and the push-in lets go of it.
  function aimSeatCamera() {
    const boss = sim.state.boss;
    const pose = resolveSeatCameraPose({
      bossX: boss.x,
      bossY: boss.y,
      viewW: stageCssW,
      deckW: sidePanelWidth(),
      zoom: seatCam.saved ? seatCam.saved.zoom : camera.targetZoom,
    });
    camera.followBoss = false;
    camera.targetX = pose.x;
    camera.targetY = pose.y;
    camera.targetZoom = pose.zoom;
    clampCameraTarget(camera);
    seatCam.pose = {
      x: camera.targetX,
      y: camera.targetY,
      zoom: camera.targetZoom,
      anchorX: pose.anchorX,
      viewW: stageCssW,
      viewH: stageCssH,
    };
  }

  function startSeatPush(nowMs) {
    seatCam.saved = {
      x: camera.targetX,
      y: camera.targetY,
      zoom: camera.targetZoom,
      followBoss: Boolean(camera.followBoss),
    };
    aimSeatCamera();
    if (prefersReducedMotion()) {
      camera.x = camera.targetX;
      camera.y = camera.targetY;
      camera.zoom = camera.targetZoom;
      seatCam.tween = null;
      seatCam.phase = 'held';
    } else {
      seatCam.tween = { fromX: camera.x, fromY: camera.y, fromZoom: camera.zoom, startMs: nowMs };
      seatCam.phase = 'in';
    }
    updateZoomReadout(true);
  }

  // Standing up (or folding the deck) hands the camera back to where it was before the Boss sat down
  function startSeatRestore() {
    const saved = seatCam.saved;
    seatCam.phase = 'idle';
    seatCam.tween = null;
    seatCam.pose = null;
    seatCam.saved = null;
    if (!saved) return;
    camera.followBoss = saved.followBoss;
    camera.targetZoom = saved.zoom;
    if (!saved.followBoss) {
      camera.targetX = saved.x;
      camera.targetY = saved.y;
    } else {
      camera.targetX = sim.state.boss.x;
      camera.targetY = sim.state.boss.y;
    }
    clampCameraTarget(camera);
    if (prefersReducedMotion()) {
      camera.x = camera.targetX;
      camera.y = camera.targetY;
      camera.zoom = camera.targetZoom;
    }
    updateZoomReadout(true);
  }

  function releaseSeatCamera() {
    seatCam.phase = 'idle';
    seatCam.tween = null;
    seatCam.pose = null;
    seatCam.saved = null;
  }

  // Who holds the camera while the push-in is up. 'soft': follow was switched back on (walking off, Space, the
  // follow button) and the zoom is untouched, so the pre-seat framing comes back. 'hard': the user zoomed, dragged
  // or flew somewhere, and the camera is theirs from here on.
  function seatCameraTakeover() {
    const p = seatCam.pose;
    if (!p || camera.targetZoom !== p.zoom) return 'hard';
    if (camera.followBoss) return 'soft';
    if (camera.targetX !== p.x || camera.targetY !== p.y) return 'hard';
    return 'none';
  }

  // Runs right after stepCamera each frame
  function stepSeatCamera(nowMs) {
    const wanted = seatPushWanted();
    if (seatCam.phase === 'idle') {
      if (!wanted) {
        seatCam.released = false;
        return;
      }
      if (seatCam.released) return;
      startSeatPush(nowMs);
    } else {
      const p = seatCam.pose;
      const resized = !p || p.viewW !== stageCssW || p.viewH !== stageCssH;
      const take = resized ? 'none' : seatCameraTakeover();
      if (take === 'hard') {
        releaseSeatCamera();
        seatCam.released = wanted;
        return;
      }
      if (take === 'soft') {
        if (seatCam.saved) seatCam.saved.followBoss = true;
        startSeatRestore();
        seatCam.released = wanted;
        return;
      }
      if (!wanted) {
        startSeatRestore();
        return;
      }
      if (resized) aimSeatCamera(); // the stage was resized under a held push-in: the Boss stays on the left third
    }
    const tw = seatCam.tween;
    if (!tw) return;
    const t = Math.min(1, Math.max(0, (nowMs - tw.startMs) / SEAT_PUSH_MS));
    const k = easeInOutCubic(t);
    camera.x = tw.fromX + (camera.targetX - tw.fromX) * k;
    camera.y = tw.fromY + (camera.targetY - tw.fromY) * k;
    camera.zoom = tw.fromZoom + (camera.targetZoom - tw.fromZoom) * k;
    if (t >= 1) {
      seatCam.tween = null;
      seatCam.phase = 'held';
    }
  }

  function observeSimTransitions(nowMs) {
    // 1. Boss footsteps SFX while walking & track initial movement away from 2F spawn
    if (sim.state.boss.pose === 'walk' && nowMs - lastFootstepMs >= 230) {
      lastFootstepMs = nowMs;
      audio.playSfx('footstep');
    }

    // Standing up from the boot seat counts as moving even when the stand-up spot is right next to the chair
    const bossSeated = Boolean(sim.state.boss.inChair);
    if (!bossHasMoved) {
      const movedFromSpawn = Math.hypot(sim.state.boss.x - bossSpawnX, sim.state.boss.y - bossSpawnY);
      if (movedFromSpawn >= 6 || !sim.state.boss.inBossSuite || bossSeated !== prevBossSeated) {
        bossHasMoved = true;
        updateRoomCard(true);
      }
    }

    // 2. The Boss HUD follows the chair, never the room: sitting down opens it, and standing up collapses it again
    //    only when sitting was what opened it (a HUD the user opened stays under the user's control). Walking in,
    //    out of or past the Boss suite never opens or closes it. Sitting also leaves the HUD alone when the user
    //    closed it or turned to another panel while the Boss was still walking to the chair.
    if (bossSeated !== prevBossSeated) {
      prevBossSeated = bossSeated;
      const popoverOpen = scenePopoverOpen || state.customizerOpen || state.signPopoverOpen || state.tvPopoverOpen || audioPopoverOpen
        || state.theaterLightboxOpen || state.divergenceOpen;
      const busyElsewhere = hudDismissedOnWayToSeat
        || Boolean(state.drawerRoomId || state.botDialogueTarget || popoverOpen);
      if (bossSeated && !bossHudOpen && !busyElsewhere && !sim.state.demoMode) {
        openBossHud(null, { auto: true });
      } else if (!bossSeated && bossHudOpen && state.bossHudAutoOpened) {
        closeBossHud();
      }
    }
    if (!bossOnWayToSeat()) hudDismissedOnWayToSeat = false;
    sim.setBossDeskState({ hudOpen: bossHudOpen, pendingDecisions: pendingOwnerDecisions() });

    // 3. Boss room change SFX
    const nowRoom = sim.state.boss.roomId;
    if (nowRoom !== prevBossRoomId) {
      if (nowRoom) {
        audio.playSfx(nowRoom === 'lounge' ? 'coffee' : 'door');
      }
      prevBossRoomId = nowRoom;
    }

    // 4. Courier dispatch / arrival SFX
    for (const c of sim.state.couriers) {
      const prev = prevCourierPhases.get(c.id);
      if (prev) {
        if (prev.phase === 'idle' && (c.phase === 'pickup' || c.phase === 'deliver')) {
          audio.playSfx(c.rework ? 'alert' : 'chime');
        } else if (prev.phase === 'deliver' && c.phase === 'return') {
          if (prev.direction === 'ship') audio.playSfx('deploy');
          else if (prev.rework) audio.playSfx('stamp');
          else audio.playSfx('paper');
        }
      }
      prevCourierPhases.set(c.id, {
        phase: c.phase,
        direction: c.direction,
        rework: Boolean(c.rework),
      });
    }
  }

  function renderFrame(nowMs) {
    if (disposed) return;
    if (doc.hidden) {
      rafId = null;
      return;
    }

    const dtMs = lastFrameMs > 0 ? Math.min(80, Math.max(4, nowMs - lastFrameMs)) : 16.67;
    lastFrameMs = nowMs;

    sim.step(dtMs);
    const camFrom = seatCam.tween ? { x: camera.x, y: camera.y, zoom: camera.zoom } : null;
    stepCamera(camera, sim.state.boss, 0.16, dtMs);
    if (camFrom) {
      // The push-in tween owns the camera this frame, not the follow lerp
      camera.x = camFrom.x;
      camera.y = camFrom.y;
      camera.zoom = camFrom.zoom;
    }
    observeSimTransitions(nowMs);
    stepPendingTalk(nowMs);
    stepSeatCamera(nowMs);

    const activeFlash = flashRoomId && nowMs < flashRoomUntilMs ? flashRoomId : null;
    if (flashRoomId && nowMs >= flashRoomUntilMs) flashRoomId = null;

    const renderTheme = resolveRenderTheme();
    const currentCompanySign = getActiveCompanySign();
    const currentLoungeTv = getActiveLoungeTv();
    const currentOfficePack = getCurrentOfficePack();
    tickDivergenceMeter(); // the side-table clock and its modal read the same eight tubes
    const uiState = {
      theme: renderTheme,
      hoverRoomId: state.hoverRoomId,
      hoverAgentId: state.hoverAgentId || null,
      selectedRoomId: activeFlash || selectedRoomId || state.drawerRoomId,
      selectedAgentId: state.selectedAgentId || null,
      proximityRoomId: sim.state.boss.nearRoomId,
      showPathPreview,
      showWalkways,
      companySign: currentCompanySign,
      loungeTv: currentLoungeTv,
      officePack: currentOfficePack,
      hoverLoungeTv: state.hoverLoungeTv,
      hoverCompanySign: state.hoverCompanySign,
      hoverElevator: state.hoverElevator,
      hoverDivergenceMeter: state.hoverDivergenceMeter,
      divergenceMeter: state.divergenceMeter,
      sceneStats: resolveSceneStats(),
      overlayRects: state.cachedObstacles,
    };

    // Moving the window between a Retina and a 1x display changes the DPR without any resize event: rebuild the
    // backing stores first, otherwise the new transform paints into canvases sized for the old ratio.
    const dpr = Math.min(2, Number(win.devicePixelRatio) || 1);
    if (dpr !== lastDpr) resizeStageCanvas();
    const ctx = stageCanvas.getContext && stageCanvas.getContext('2d');
    if (ctx) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      renderer.renderWorld(ctx, stageCssW, stageCssH, sim.state, camera, uiState);
    }

    syncLoungeTvOverlay();

    if (minimapOpen && (state.minimapDragging || lastMinimapMs === 0 || nowMs - lastMinimapMs >= 66)) {
      lastMinimapMs = nowMs;
      const mctx = minimapCanvas.getContext && minimapCanvas.getContext('2d');
      if (mctx) {
        mctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        renderer.renderMinimap(mctx, MINIMAP_W, MINIMAP_H, sim.state, camera, uiState);
      }
    }

    // Bot dialogue tracking; the status card itself is docked and only checks that it is not covering its target
    if (state.botDialogueTarget && !botDialogueEl.hidden) {
      positionBotDialogue();
    }
    const nowBossFocus = sim.state.boss.nearRoomId || sim.state.boss.roomId || null;
    if (nowBossFocus !== lastBossFocusId) {
      lastBossFocusId = nowBossFocus;
      updateRoomCard(true);
    } else if (!roomCard.hidden) {
      positionRoomCard();
    }

    if (nowMs - lastHudSyncMs >= 110) {
      lastHudSyncMs = nowMs;
      updateDemoBar();
      updateTicker();
      updateZoomReadout();
      updateRoomCard();
      updateTelemetryAttrs();
      if (lightingMode === 'system') {
        const expected = renderTheme === 'dark' ? 'night' : 'day';
        if (root.dataset.ofTheme !== expected) root.dataset.ofTheme = expected;
        if (root.dataset.officeTheme !== renderTheme) root.dataset.officeTheme = renderTheme;
      }
    }

    rafId = win.requestAnimationFrame(renderFrame);
  }

  function startLoop() {
    if (disposed || rafId !== null || doc.hidden) return;
    lastFrameMs = 0;
    rafId = win.requestAnimationFrame(renderFrame);
  }

  function stopLoop() {
    if (rafId !== null && typeof win.cancelAnimationFrame === 'function') {
      win.cancelAnimationFrame(rafId);
    }
    rafId = null;
  }

  // Bind listeners
  stageCanvas.addEventListener('pointerdown', onStagePointerDown);
  stageCanvas.addEventListener('pointermove', onStagePointerMove);
  stageCanvas.addEventListener('pointerup', onStagePointerUp);
  stageCanvas.addEventListener('pointercancel', onStagePointerUp);
  stageCanvas.addEventListener('pointerleave', onStagePointerLeave);
  roomCard.addEventListener('pointerenter', onCardPointerEnter);
  roomCard.addEventListener('pointerleave', onCardPointerLeave);
  roomCard.addEventListener('pointerdown', onCardPointerDown);
  doc.addEventListener('pointerup', onCardPointerUp);
  doc.addEventListener('pointercancel', onCardPointerUp);
  stageCanvas.addEventListener('dblclick', onStageDblClick);
  stageCanvas.addEventListener('wheel', onStageWheel, { passive: false });

  minimapCanvas.addEventListener('pointerdown', onMinimapPointerDown);
  minimapCanvas.addEventListener('pointermove', onMinimapPointerMove);
  minimapCanvas.addEventListener('pointerup', onMinimapPointerUp);
  minimapCanvas.addEventListener('pointercancel', onMinimapPointerUp);

  win.addEventListener('keydown', onHotkeysKeyCapture, true);
  win.addEventListener('keydown', onKeyDown);
  win.addEventListener('keyup', onKeyUp);
  win.addEventListener('blur', clearHeldBossKeys);
  win.addEventListener('resize', resizeStageCanvas);
  doc.addEventListener('pointerdown', onDocPointerDown);
  doc.addEventListener('visibilitychange', onVisibilityChange);

  let resizeObserver = null;
  if (typeof win.ResizeObserver === 'function') {
    resizeObserver = new win.ResizeObserver(() => resizeStageCanvas());
    resizeObserver.observe(stageWrap);
  }

  // Read-only inspection helper for real-browser E2E & diagnostics (root.getOfficeViewSnapshot)
  installOfficeViewSnapshot(ctx);

  // Initial sync & kick off loop
  const offLangChange = onLangChange(() => {
    if (disposed) return;
    sim.refreshLocale();
    syncOfficeI18n({ root, siteLangBtn });
    syncMinimapCollapse();
    updateTopHudStates();
    dialogue.api.refreshDialogueLocale();
    popovers.api.refreshOpenPopovers();
    if (state.drawerRoomId) renderRoomDrawer();
    if (bossHudOpen) renderBossHud();
    registerPaletteVerbs(true);
  });
  syncOfficeI18n({ root, siteLangBtn });
  applyLightingAttr();
  syncMinimapCollapse();
  syncHiddenEmptyProjects();
  updateTopHudStates();
  setHotkeysOpen(true);
  hotkeysAutoTimer = win.setTimeout(() => {
    hotkeysAutoTimer = null;
    setHotkeysOpen(false);
  }, HOTKEYS_AUTO_HIDE_MS);
  updateDemoBar(true);
  updateTicker(true);
  updateZoomReadout(true);
  resizeStageCanvas();
  // A remembered command deck comes back with the Boss in his chair; then the project named in the URL, if any,
  // takes the camera (it wins over the remembered framing)
  if (scenePlan.restore && scenePlan.deck && sim.state.boss.inChair && !sim.state.demoMode) {
    openBossHud(null, { auto: scenePlan.deck.auto });
  }
  applyProjectFocus(options.focusProject);
  registerPaletteVerbs(true);
  updateTelemetryAttrs();
  fetchOfficePacksIfNeeded();
  fetchLocalSkinsIfNeeded();
  const unsubscribeApprovals = handlers.approvalFeed?.subscribe(dialogue.api.acceptApprovals);
  handlers.onApprovalReady?.((askId) => {
    if (bossHudEl.contains(doc.activeElement)) doc.activeElement.blur();
    openBossHud('approvals');
    dialogue.api.renderApprovals(askId);
  });
  startLoop();

  // ---------------- Live Host Sync (Zero Canvas / Camera / Boss Reset!)

  function syncFromHost(nextTasks, nextOptions, nextHandlers) {
    if (disposed) return root;
    tasks = Array.isArray(nextTasks) ? nextTasks : tasks;
    options = nextOptions && typeof nextOptions === 'object' ? { ...options, ...nextOptions } : options;
    handlers = mergeHandlers(options, nextHandlers);
    if (Number.isFinite(Number(options.dashboardDays))) {
      dashboardDays = Number(options.dashboardDays);
    }

    if (Array.isArray(options.officePacks) && options.officePacks.length > 0) {
      officePacks = mergeOfficePacks(options.officePacks);
      officePacksFetched = true;
    }

    // Apply initial/remote prefs once or when user is not editing popovers
    if (options.prefs && typeof options.prefs === 'object') {
      const incoming = normalizeInitialPrefs(options.prefs);
      if (!prefsAppliedOnce) {
        prefsAppliedOnce = true;
        prefs = incoming;
        activeProjectsOnly = Boolean(prefs.display.active_projects_only);
        showPathPreview = prefs.display.show_path_preview !== false;
        minimapOpen = prefs.camera.minimap_open !== false;
        bossAvatarDraft = normalizeBossPrefs(prefs.boss_avatar);
        companySignDraft = normalizeCompanySignPrefs(prefs.company_sign);
        loungeTvDraft = normalizeLoungeTvPrefs(prefs.lounge_tv);
        sim.setBossAvatar(bossPrefsToAvatarOverrides(bossAvatarDraft));
        sim.setAgentCharacters(prefs.agent_characters);
        if (!cameraClaimed) {
          camera.followBoss = prefs.camera.follow_boss !== false;
          camera.targetZoom = prefs.camera.default_zoom || CAMERA_LIMITS.defaultZoom;
          clampCameraTarget(camera);
        }
        audio.setConfig({
          sfxEnabled: prefs.audio.sfx_enabled,
          bgmEnabled: prefs.audio.bgm_enabled,
          sfxVolume: prefs.audio.sfx_volume,
          bgmVolume: prefs.audio.bgm_volume,
        });
        syncMinimapCollapse();
      } else {
        if (!state.customizerOpen) {
          prefs.boss_avatar = incoming.boss_avatar;
          bossAvatarDraft = normalizeBossPrefs(incoming.boss_avatar);
          sim.setBossAvatar(bossPrefsToAvatarOverrides(bossAvatarDraft));
        }
        if (!state.drawerRoomId || !selectManager.hasOpenInside(drawerEl)) {
          prefs.agent_characters = normalizeAgentCharactersPrefs(incoming.agent_characters);
          sim.setAgentCharacters(prefs.agent_characters);
        }
        if (!state.signPopoverOpen) {
          prefs.company_sign = incoming.company_sign;
          companySignDraft = normalizeCompanySignPrefs(incoming.company_sign);
        }
        if (!state.tvPopoverOpen) {
          prefs.lounge_tv = incoming.lounge_tv;
          loungeTvDraft = normalizeLoungeTvPrefs(incoming.lounge_tv);
          syncLoungeTvOverlay(true);
        }
        if (!audioPopoverOpen) {
          prefs.audio = incoming.audio;
          audio.setConfig({
            sfxEnabled: prefs.audio.sfx_enabled,
            bgmEnabled: prefs.audio.bgm_enabled,
            sfxVolume: prefs.audio.sfx_volume,
            bgmVolume: prefs.audio.bgm_volume,
          });
        }
        prefs.office_type = incoming.office_type;
        prefs.floor_packs = incoming.floor_packs;
        prefs.display.hidden_empty_projects = incoming.display.hidden_empty_projects;
      }
    }

    syncSimWorld();
    if (Array.isArray(options.handoffs) && options.handoffs.length > 0) {
      recentHandoffHistory = mergeHandoffHistory(recentHandoffHistory, options.handoffs, 30);
      sim.ingestHandoffs(options.handoffs);
    }
    registerPaletteVerbs(true); // the host may have handed over a new registrar
    applyProjectFocus(options.focusProject);

    updateTopHudStates();
    if (
      state.drawerRoomId &&
      !(drawerEl.contains(doc.activeElement) && isTypingTarget(doc.activeElement)) &&
      !selectManager.hasOpenInside(drawerEl)
    ) {
      renderRoomDrawer();
    }
    dialogue.api.syncApprovalBubbles();
    if (bossHudOpen) renderBossHud();
    syncLoungeTvOverlay(true);
    updateRoomCard(true);
    updateTicker(true);
    return root;
  }

  function dispose() {
    if (disposed) return;
    offLangChange();
    unsubscribeApprovals?.();
    handlers.onApprovalReady?.(null);
    // U5-2: remember the scene for the next visit, and take the office verbs back out of the palette
    if (!sim.state.demoMode) {
      saveSceneSnapshot(sceneStorage(), buildSceneSnapshot({
        boss: sim.state.boss,
        camera,
        floorIndex: sim.state.floorIndex || 0,
        seatSaved: seatCam.phase !== 'idle' ? seatCam.saved : null,
        deckOpen: bossHudOpen,
        deckAuto: state.bossHudAutoOpened,
      }));
    }
    registerPaletteVerbs(false);
    disposed = true;
    stopLoop();
    clearHeldBossKeys();
    selectManager.dispose();
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }

    stageCanvas.removeEventListener('pointerdown', onStagePointerDown);
    stageCanvas.removeEventListener('pointermove', onStagePointerMove);
    stageCanvas.removeEventListener('pointerup', onStagePointerUp);
    stageCanvas.removeEventListener('pointercancel', onStagePointerUp);
    stageCanvas.removeEventListener('pointerleave', onStagePointerLeave);
    roomCard.removeEventListener('pointerenter', onCardPointerEnter);
    roomCard.removeEventListener('pointerleave', onCardPointerLeave);
    roomCard.removeEventListener('pointerdown', onCardPointerDown);
    doc.removeEventListener('pointerup', onCardPointerUp);
    doc.removeEventListener('pointercancel', onCardPointerUp);
    stageCanvas.removeEventListener('dblclick', onStageDblClick);
    stageCanvas.removeEventListener('wheel', onStageWheel);

    minimapCanvas.removeEventListener('pointerdown', onMinimapPointerDown);
    minimapCanvas.removeEventListener('pointermove', onMinimapPointerMove);
    minimapCanvas.removeEventListener('pointerup', onMinimapPointerUp);
    minimapCanvas.removeEventListener('pointercancel', onMinimapPointerUp);

    win.removeEventListener('keydown', onHotkeysKeyCapture, true);
    win.removeEventListener('keydown', onKeyDown);
    win.removeEventListener('keyup', onKeyUp);
    win.removeEventListener('blur', clearHeldBossKeys);
    win.removeEventListener('resize', resizeStageCanvas);
    doc.removeEventListener('pointerdown', onDocPointerDown);
    doc.removeEventListener('visibilitychange', onVisibilityChange);

    if (floorToastTimer) {
      win.clearTimeout(floorToastTimer);
      floorToastTimer = null;
    }
    clearHotkeyTimers();
    unmountWallYouTubeIframe();
    if (state.theaterIframeEl) {
      state.theaterIframeEl.remove();
      state.theaterIframeEl = null;
    }
    state.mountedTheaterEmbedSrc = '';
    audio.dispose();
    offSpritesReady();
    renderer.dispose();
    if (container && container.contains(root)) {
      container.replaceChildren();
    }
  }

  return {
    container,
    root,
    get disposed() { return disposed; },
    syncFromHost,
    dispose,
  };
}

// ============================================================================
// Public Lifecycle API (Matching renderStudio / destroyStudio Pattern)
// ============================================================================

export function renderOffice(container, tasks = [], options = {}, handlers = {}) {
  if (!container) return null;
  if (activeController && activeController.container === container && !activeController.disposed) {
    return activeController.syncFromHost(tasks, options, handlers);
  }
  if (activeController) {
    activeController.dispose();
    activeController = null;
  }
  activeController = createOfficeController(container, tasks, options, handlers);
  return activeController.root;
}

export function destroyOffice(container = null) {
  if (!activeController) return;
  if (container && activeController.container !== container) return;
  activeController.dispose();
  activeController = null;
}
