// ---------------- Room & Document Stack Inspector Drawer
// Office World (?view=office): the two panels docked on the right. The project / department room drawer (role
// cards, task buckets, inline ask cards, dispatch / inspect actions) and the Boss Command Deck (KPI strip, the
// asks waiting on the owner, decision memory search, project health, quick dispatch), with the rules that open,
// close and toggle them.
// Feature module of office-view.js: createOfficePanels(ctx) is built once per controller and closes over ctx.

import { getLang, localizeBottleneckReason, t as tr } from '../i18n.js';
import {
  SPECIAL_CHARACTERS,
  getSpecialCharacter,
  specialCharLabel,
  composeAvatar,
} from './office-avatar.js';
import {
  getRoomPackMeta,
  getCounterLabels,
} from './office-packs.js';
import {
  renderRoomModularCards,
} from './office-cards.js';
import {
  formatDurationZh,
  formatRelativeZh,
} from '../dashboard.js';
import {
  createTrendsController,
} from '../trends-report.js';
import {
  renderRequirementBadge,
} from '../requirement-view.js';
import {
  captureFocusTarget,
  captureScrollState,
  isEditingInside,
  restoreFocusTarget,
} from '../scroll-guard.js';
import {
  readJsonResponse,
  buildHttpError,
  buildInvalidJsonError,
} from '../http-json.js';
import {
  isTaskTrueStuck,
} from './office-sim.js';
import {
  DECISION_CAT_ZH,
  DECISION_AUTH_ZH,
  isValidCharacterId,
  HEALTH_ZH,
  ATTN_CAT_ZH,
  PR_CI_ZH,
  STATE_ZH,
  untrackedStageLabel,
  el,
  makeIcon,
  isTypingTarget,
  resolveBlueprint,
  buildProjectCatalog,
  filterDeckAttention,
  buildDeckProjectHealthList,
  extractUnmetParents,
  nextStageActionFor,
  buildAgentPortraitEl,
  DECK_ATTENTION_PREVIEW,
  unifyStatusTerms,
  formatDecisionSummary,
  resolveBossHudToggle,
  createOfficeSelect,
  MAX_HIDDEN_EMPTY_PROJECTS,
  normalizeHiddenEmptyProjects,
  canHideEmptyProject,
  reconcileHiddenProjects,
  resolveHiddenProjectEntries,
  trMap,
} from './office-chrome-defs.js';

export function createOfficePanels(ctx) {
  const {
    state, doc, win, decisionsState, deckFoldOpen, selectManager, sim, camera, audio, getCurrentOfficePack,
    fetchDecisions, persistPrefs, showFloorToast, drawerEl, bossHudEl, syncOverlayVisibility, flyCameraToRoom,
    roomDisplayLabel, findRoomHoldingTaskId, syncSimWorld,
  } = ctx;

  // Owned by sibling modules. The modules call each other in cycles, so these are bound by link() once all exist.
  let fetchBlockedAsks, ensureBlockedAsksFresh, approvals, currentAskSplit, renderApprovals, renderDeckAsks, renderDrawerAsks, buildTaskReplyControls,
    closeCustomizerPopover, closeSignPopover, closeTvPopover, closeTheaterLightbox, openTvPopover, seatBossAtDesk,
    closeBotDialogue, openBotDialogue, cancelPendingTalk, closeDivergenceMeter, renderSceneHiddenDesks;

  let bossHudTab = 'overview';
  let drawerRoomId = null;
  let drawerTab = 'working'; // 'working' | 'queued' | 'blocked'
  const bossDispatchDraft = { project: '', priority: '1', stage: 'spec', title: '' };
  const roomDispatchDrafts = new Map();
  let bossHudAutoOpened = false;
  const drawerSplitGroupsOpen = new Set();
  const drawerTaskReqsOpen = new Set();
  let bossTrendsHost = null;
  let bossTrendsCtrl = null;
  let lastBossTrendsSig = '';
  let bossTrendsLoadPending = false;
  let bossTrendsNeedsReopenRefresh = false;
  let autoPruneInFlightSig = '';

  function computeBossTrendsSig() {
    const now = new Date();
    const localDay = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const utcDay = now.toISOString().slice(0, 10);
    const tasksSummary = Array.isArray(state.tasks)
      ? state.tasks.map((t) => [
        t.id, t.state, t.stage, t.priority, t.pr || '', t.title || '', t.last_at ?? '', t.ui_rev ?? '',
      ])
      : [];
    const dashSummary = state.options.dashboard?.summary || null;
    const dashDataRev = state.options.dashboard?.data_rev ?? '';
    return JSON.stringify([localDay, utcDay, state.dashboardDays, dashDataRev, tasksSummary, dashSummary]);
  }

  // State this module owns and its siblings also use, published on the shared state object
  Object.defineProperties(state, {
    bossHudTab: { get: () => bossHudTab },
    drawerRoomId: { get: () => drawerRoomId },
    drawerTab: { get: () => drawerTab },
    bossHudAutoOpened: { get: () => bossHudAutoOpened },
  });

  // Public surface first: every function below is a hoisted declaration
  return {
    link() {
      ({
        fetchBlockedAsks, ensureBlockedAsksFresh, approvals, currentAskSplit, renderApprovals, renderDeckAsks, renderDrawerAsks, buildTaskReplyControls,
        closeCustomizerPopover, closeSignPopover, closeTvPopover, closeTheaterLightbox, openTvPopover, seatBossAtDesk,
        closeBotDialogue, openBotDialogue, cancelPendingTalk, closeDivergenceMeter, renderSceneHiddenDesks,
      } = ctx);
    },
    api: {
      openRoomDrawer, closeRoomDrawer, renderRoomDrawer, openBossHud, closeBossHud, bossOnWayToSeat,
      pendingOwnerDecisions, resolveSceneStats, toggleBossHud, decisionSummaryText, updateBossDecisionResults,
      renderBossHud, syncHiddenEmptyProjects, hideEmptyProject, restoreHiddenEmptyProject, restoreAllHiddenEmptyProjects,
    },
  };

  // ---------------- Reversible Empty Desk Hide / Restore

  function syncHiddenEmptyProjects() {
    const res = reconcileHiddenProjects(state.prefs.display.hidden_empty_projects, {
      tasks: state.tasks,
      options: state.options,
    });
    if (!sim.state.demoMode && res.changed) {
      state.prefs.display.hidden_empty_projects = res.persistedHidden;
      const sig = `${res.revived.join(',')}->${res.persistedHidden.join(',')}`;
      if (sig !== autoPruneInFlightSig) {
        autoPruneInFlightSig = sig;
        Promise.resolve(persistPrefs({ display: { hidden_empty_projects: res.persistedHidden } })).finally(() => {
          if (autoPruneInFlightSig === sig) autoPruneInFlightSig = '';
        });
      }
    }
    if (typeof renderSceneHiddenDesks === 'function') renderSceneHiddenDesks();
    return res.effectiveHidden;
  }

  async function hideEmptyProject(projectId, { roomInfo = null } = {}) {
    if (sim.state.demoMode) return false;
    const check = canHideEmptyProject(projectId, {
      tasks: state.tasks,
      options: state.options,
      roomInfo,
    });
    const entry = resolveHiddenProjectEntries([projectId], { tasks: state.tasks, options: state.options })[0];
    const label = entry?.label || String(projectId || '').trim();
    if (!check.eligible) {
      showFloorToast(tr('office.panels.hide_busy', { label }));
      if (drawerRoomId) renderRoomDrawer();
      return false;
    }
    const prevHidden = normalizeHiddenEmptyProjects(state.prefs.display.hidden_empty_projects);
    if (!prevHidden.includes(check.id) && prevHidden.length >= MAX_HIDDEN_EMPTY_PROJECTS) {
      showFloorToast(tr('office.panels.hide_limit', { max: MAX_HIDDEN_EMPTY_PROJECTS }, '已達隱藏空桌上限'));
      return false;
    }
    const nextHidden = normalizeHiddenEmptyProjects([...prevHidden, check.id]);
    state.prefs.display.hidden_empty_projects = nextHidden;
    const openRoom = drawerRoomId ? sim.state.floorplan?.roomsById?.[drawerRoomId] : null;
    if (openRoom && openRoom.kind === 'project' && String(openRoom.projectId || '').trim().toLowerCase() === check.id) {
      closeRoomDrawer();
    }
    syncSimWorld();
    if (state.bossHudOpen) renderBossHud();
    if (typeof renderSceneHiddenDesks === 'function') renderSceneHiddenDesks();
    const saved = await persistPrefs({ display: { hidden_empty_projects: nextHidden } });
    if (typeof state.handlers.onSavePrefs === 'function' && !saved) {
      state.prefs.display.hidden_empty_projects = prevHidden;
      syncSimWorld();
      if (state.bossHudOpen) renderBossHud();
      if (typeof renderSceneHiddenDesks === 'function') renderSceneHiddenDesks();
      return false;
    }
    showFloorToast(tr('office.panels.hide_done', { label }));
    return true;
  }

  async function restoreHiddenEmptyProject(projectId) {
    if (sim.state.demoMode) return false;
    const low = String(projectId || '').trim().toLowerCase();
    if (!low) return false;
    const prevHidden = normalizeHiddenEmptyProjects(state.prefs.display.hidden_empty_projects);
    const nextHidden = prevHidden.filter((id) => id !== low);
    if (nextHidden.length === prevHidden.length) return false;
    const entry = resolveHiddenProjectEntries([low], { tasks: state.tasks, options: state.options })[0];
    const label = entry?.label || low;
    state.prefs.display.hidden_empty_projects = nextHidden;
    syncSimWorld();
    if (state.bossHudOpen) renderBossHud();
    if (typeof renderSceneHiddenDesks === 'function') renderSceneHiddenDesks();
    const saved = await persistPrefs({ display: { hidden_empty_projects: nextHidden } });
    if (typeof state.handlers.onSavePrefs === 'function' && !saved) {
      state.prefs.display.hidden_empty_projects = prevHidden;
      syncSimWorld();
      if (state.bossHudOpen) renderBossHud();
      if (typeof renderSceneHiddenDesks === 'function') renderSceneHiddenDesks();
      return false;
    }
    showFloorToast(tr('office.panels.restore_one', { label }));
    return true;
  }

  async function restoreAllHiddenEmptyProjects() {
    if (sim.state.demoMode) return false;
    const prevHidden = normalizeHiddenEmptyProjects(state.prefs.display.hidden_empty_projects);
    if (prevHidden.length === 0) return false;
    state.prefs.display.hidden_empty_projects = [];
    syncSimWorld();
    if (state.bossHudOpen) renderBossHud();
    if (typeof renderSceneHiddenDesks === 'function') renderSceneHiddenDesks();
    const saved = await persistPrefs({ display: { hidden_empty_projects: [] } });
    if (typeof state.handlers.onSavePrefs === 'function' && !saved) {
      state.prefs.display.hidden_empty_projects = prevHidden;
      syncSimWorld();
      if (state.bossHudOpen) renderBossHud();
      if (typeof renderSceneHiddenDesks === 'function') renderSceneHiddenDesks();
      return false;
    }
    showFloorToast(tr('office.panels.restore_all', { count: prevHidden.length }));
    return true;
  }

  // ---------------- Room & Document Stack Inspector Drawer

  function openRoomDrawer(roomId, preferredTab = null) {
    if (!roomId || !sim.state.floorplan?.roomsById?.[roomId]) return;
    drawerRoomId = roomId;
    state.selectedRoomId = roomId;
    if (preferredTab && ['working', 'queued', 'blocked'].includes(preferredTab)) {
      drawerTab = preferredTab;
    } else {
      // Same order as the task list itself: stuck, then moving, then waiting
      const info = sim.getRoomInspectData(roomId);
      if (info && info.blockedTasks.length > 0) drawerTab = 'blocked';
      else if (info && info.workingTasks.length > 0) drawerTab = 'working';
      else if (info && info.queuedTasks.length > 0) drawerTab = 'queued';
      else drawerTab = 'working';
    }
    // The drawer and the Command Deck share the right edge; the drawer also takes over from a picked character
    state.bossHudOpen = false;
    bossHudAutoOpened = false;
    state.selectedAgentId = null;
    cancelPendingTalk();
    closeBotDialogue();
    closeDivergenceMeter();
    renderRoomDrawer();
    syncOverlayVisibility();
    const roomObj = sim.state.floorplan?.roomsById?.[roomId];
    const meta = getRoomPackMeta(getCurrentOfficePack(), roomObj);
    if (!decisionsState.loaded && meta.cards.some((c) => c.type === 'decision_feed')) {
      fetchDecisions().catch(() => {});
    }
    ensureBlockedAsksFresh();
  }

  function closeRoomDrawer() {
    drawerRoomId = null;
    state.selectedRoomId = null;
    syncOverlayVisibility();
  }

  function triggerInstantDispatchCourier(project, stageKey, title, priority, taskId = null) {
    if (sim.state.demoMode) return;
    const targetStage = stageKey || 'dev';
    sim.ingestHandoffs([
      {
        id: `local-dispatch:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`,
        task_id: taskId || `disp-${Date.now()}`,
        project: project || '',
        title: title || '',
        priority: Number(priority) || 2,
        from_stage: 'boss',
        to_stage: targetStage,
        direction: 'dispatch',
      },
    ]);
  }

  function renderRoomDrawer() {
    if (!drawerRoomId) return;
    const info = sim.getRoomInspectData(drawerRoomId);
    if (!info) {
      closeRoomDrawer();
      return;
    }
    const blueprint = resolveBlueprint(state.options);
    const isDemo = Boolean(sim.state.demoMode);
    const activePack = getCurrentOfficePack();
    const roomObj = sim.state.floorplan?.roomsById?.[drawerRoomId] || null;
    const roomMeta = getRoomPackMeta(activePack, roomObj || { roomId: info.roomId, kind: info.kind, wing: info.wing, roomType: info.roomType });
    const drawerTitle = info.kind === 'project' ? info.label : (roomMeta.label || info.label);

    if (drawerEl.dataset.roomId === info.roomId && isEditingInside(drawerEl)) {
      return;
    }
    const sameRoom = drawerEl.dataset.roomId === info.roomId;
    const restoreDrawerScroll = sameRoom
      ? captureScrollState([drawerEl, '.of-drawer-mcards', '.of-drawer-roster', '.of-drawer-asks'], { scope: drawerEl, includeDetails: true })
      : null;
    const savedDrawerFocus = sameRoom ? captureFocusTarget(drawerEl, doc) : null;

    drawerEl.replaceChildren();
    drawerEl.dataset.roomId = info.roomId;
    drawerEl.dataset.officeType = activePack.id;
    drawerEl.dataset.roomRole = roomMeta.role || 'dev';

    // Header
    const head = el(doc, 'div', 'of-drawer-head');
    const titleWrap = el(doc, 'div', 'of-drawer-title-wrap');
    const isLiveWorking = (info.senseFresh || info.senseQuiet)
      ? ((info.liveCount || 0) > 0 || (info.wing === 'top_left' && info.dispatcherActive) || (info.workingBots || []).length > 0)
      : (info.activeCount > 0 || (info.wing === 'top_left' && info.dispatcherActive));
    const hasDecision = (info.decisionCount || 0) > 0;
    const badgeText = info.blockedCount > 0
      ? tr('office.panels.room_st.blocked')
      : isLiveWorking
        ? tr('office.panels.room_st.working')
        : hasDecision
          ? tr('office.panels.room_st.decision')
          : info.isLit
            ? tr('office.panels.room_st.ready')
            : tr('office.panels.room_st.idle');
    const badgeCls = info.blockedCount > 0
      ? 'is-block'
      : isLiveWorking
        ? 'is-work'
        : hasDecision
          ? 'is-decision'
          : 'is-idle';
    titleWrap.append(
      el(doc, 'h2', 'of-drawer-title', drawerTitle),
      el(doc, 'span', `of-pill ${badgeCls}`, badgeText),
    );
    if (roomMeta.subtitle) {
      titleWrap.append(el(doc, 'span', 'of-drawer-sub', roomMeta.subtitle));
    }
    const closeBtn = el(doc, 'button', 'of-icon-btn');
    closeBtn.type = 'button';
    closeBtn.dataset.action = 'close-drawer';
    closeBtn.setAttribute('aria-label', tr('office.panels.close_drawer'));
    closeBtn.append(makeIcon(doc, 'close', 14));
    closeBtn.addEventListener('click', closeRoomDrawer);
    head.append(titleWrap, closeBtn);

    // Quick room navigation buttons
    const quickBar = el(doc, 'div', 'of-drawer-quick');
    const focusCamBtn = el(doc, 'button', 'of-btn of-btn-xs');
    focusCamBtn.type = 'button';
    focusCamBtn.append(makeIcon(doc, 'compass', 12), el(doc, 'span', null, tr('office.cards.act.focus_camera')));
    focusCamBtn.addEventListener('click', () => flyCameraToRoom(info.roomId, 1.25));

    const walkHereBtn = el(doc, 'button', 'of-btn of-btn-xs');
    walkHereBtn.type = 'button';
    walkHereBtn.append(makeIcon(doc, 'walk', 12), el(doc, 'span', null, tr('office.cards.act.send_boss')));
    walkHereBtn.addEventListener('click', () => {
      sim.commandBossToRoom(info.roomId);
      camera.followBoss = true;
    });
    quickBar.append(focusCamBtn, walkHereBtn);

    let emptyDeskHint = null;
    if (info.kind === 'project' && info.projectId && !isDemo) {
      const hideCheck = canHideEmptyProject(info.projectId, {
        tasks: state.tasks,
        options: state.options,
        roomInfo: info,
      });
      if (hideCheck.eligible) {
        const hideDeskBtn = el(doc, 'button', 'of-btn of-btn-xs', tr('office.panels.hide_desk', null, '隱藏空桌'));
        hideDeskBtn.type = 'button';
        hideDeskBtn.dataset.action = 'hide-empty-desk';
        hideDeskBtn.dataset.project = info.projectId;
        hideDeskBtn.title = tr('office.panels.hide_desk_tip');
        hideDeskBtn.addEventListener('click', () => {
          hideDeskBtn.disabled = true;
          hideEmptyProject(info.projectId, { roomInfo: info }).finally(() => {
            if (hideDeskBtn.isConnected) hideDeskBtn.disabled = false;
          });
        });
        quickBar.append(hideDeskBtn);
        emptyDeskHint = el(doc, 'div', 'of-drawer-quick of-muted', tr('office.panels.hide_desk_hint'));
        emptyDeskHint.dataset.role = 'empty-desk-hint';
      }
    }

    if (info.roomId === 'boss') {
      const openExecBtn = el(doc, 'button', 'of-btn of-btn-xs of-btn-gold', tr('office.panels.open_deck'));
      openExecBtn.type = 'button';
      openExecBtn.addEventListener('click', () => openBossHud());
      const openTrendsBtn = el(doc, 'button', 'of-btn of-btn-xs', tr('office.hud.trends'));
      openTrendsBtn.type = 'button';
      openTrendsBtn.dataset.action = 'open-boss-trends';
      openTrendsBtn.addEventListener('click', () => openBossHud('trends'));
      quickBar.append(openExecBtn, openTrendsBtn);
      if (typeof state.options.onOpenModelSettings === 'function') {
        const openModelBtn = el(doc, 'button', 'of-btn of-btn-xs', tr('topbar.models'));
        openModelBtn.type = 'button';
        openModelBtn.dataset.action = 'open-model-settings';
        openModelBtn.addEventListener('click', () => state.options.onOpenModelSettings({ pipelineId: state.options.pipelineId, trigger: openModelBtn }));
        quickBar.append(openModelBtn);
      }
    }

    // Paper-Doll Portrait(s) + RPG real-status quote + Special Character Picker
    const rosterBox = el(doc, 'div', 'of-drawer-roster');
    if (info.roomId === 'boss') {
      const card = el(doc, 'div', 'of-agent-card');
      card.append(buildAgentPortraitEl(doc, sim.state.boss.avatar, sim.state.boss.pose, true, 56, 0.76));
      const meta = el(doc, 'div', 'of-agent-meta');
      const bossSp = getSpecialCharacter(sim.state.boss.avatar?.characterId);
      meta.append(
        el(doc, 'strong', null, bossSp ? tr('office.panels.boss_named', { name: specialCharLabel(bossSp) }) : tr('office.panels.boss_plain')),
        el(doc, 'span', 'of-agent-loc', sim.state.boss.inBossSuite ? tr('office.panels.boss_in_suite') : tr('office.panels.boss_roaming')),
        el(doc, 'p', 'of-agent-quote', tr('office.panels.boss_quote', { working: info.summary?.totalWorking || 0, queued: info.summary?.totalQueued || 0, blocked: info.summary?.totalBlocked || 0 })),
      );
      card.append(meta);
      rosterBox.append(card);
    } else {
      const list = info.roomId === 'lounge' ? info.presentAgents : info.agents;
      rosterBox.classList.toggle('is-scrollable', list.length > 3);
      if (list.length === 0) {
        rosterBox.append(el(doc, 'p', 'of-muted', info.roomId === 'lounge' ? tr('office.panels.lounge_empty') : tr('office.panels.room_empty')));
      } else {
        const charOptions = [
          { value: '', label: tr('office.panels.default_staff') },
          ...SPECIAL_CHARACTERS.map((c) => ({ value: c.id, label: `${specialCharLabel(c)} (${c.series})` })),
        ];
        for (const a of list) {
          const liveEntity = sim.state.agents.find((x) => x.id === a.id);
          const av = liveEntity?.avatar || composeAvatar(a.id, { role: a.role || 'dev', overrides: { characterId: a.characterId || '' } });
          const card = el(doc, 'div', 'of-agent-card');
          card.dataset.agentId = a.id;
          card.append(buildAgentPortraitEl(doc, av, a.pose, false, 52, 0.72));
          const meta = el(doc, 'div', 'of-agent-meta');
          const loc = a.inLounge ? tr('office.panels.loc_lounge') : tr('office.panels.loc_desk');
          const rawQuote = a.speechBubble ? (typeof a.speechBubble === 'object' ? a.speechBubble.text : a.speechBubble) : (a.activityLabel || tr('office.sim.standby'));
          const quote = getLang() === 'en' ? `"${rawQuote}"` : `「${rawQuote}」`;
          const charRow = el(doc, 'div', 'of-agent-char-row');
          charRow.append(el(doc, 'span', 'of-agent-char-label', tr('office.panels.char_label')));
          const safeAid = String(a.id).replace(/[^A-Za-z0-9_-]/g, '_');
          const charSel = createOfficeSelect({
            id: `of-agent-char-${safeAid}`,
            name: `agent_char_${safeAid}`,
            ariaLabel: tr('office.panels.char_aria', { label: a.label }),
            options: charOptions,
            value: av.characterId || '',
            compact: true,
            dropUp: false,
            className: 'of-agent-char-select',
            dataset: { agentCharSelect: a.id },
            doc,
            manager: selectManager,
            onChange(nextVal) {
              const cid = typeof nextVal === 'string' && isValidCharacterId(nextVal) ? nextVal : '';
              sim.setAgentCharacter(a.id, cid);
              const nextMap = { ...(state.prefs.agent_characters || {}) };
              if (cid) nextMap[a.id] = cid;
              else delete nextMap[a.id];
              state.prefs.agent_characters = nextMap;
              persistPrefs({ agent_characters: { [a.id]: cid } });
              renderRoomDrawer();
              const pickedSp = getSpecialCharacter(cid);
              if (state.handlers.onNotice) {
                state.handlers.onNotice(pickedSp ? tr('office.panels.char_picked', { label: a.label, char: specialCharLabel(pickedSp) }) : tr('office.panels.char_reset', { label: a.label }));
              }
            },
          });
          charRow.append(charSel.el);
          const talkAgentBtn = el(doc, 'button', 'of-btn of-btn-xs of-btn-gold', tr('office.panels.talk_btn'));
          talkAgentBtn.type = 'button';
          talkAgentBtn.dataset.action = 'drawer-bot-talk';
          const talkRole = a.role === 'dispatcher'
            ? 'dispatcher'
            : (a.role === 'commander' ? 'spec' : (a.role || roomMeta.role || 'dev'));
          talkAgentBtn.addEventListener('click', () => {
            openBotDialogue({
              id: a.id,
              name: a.label,
              project: info.projectId || 'general',
              role: talkRole,
              roomId: info.roomId,
              homeRoomId: a.homeRoomId || info.roomId,
            });
          });
          charRow.append(talkAgentBtn);
          const roleLine = a.role === 'dispatcher'
            ? `${tr('office.dispatcher_default')} · ${tr('office.dispatcher_sub')}`
            : (a.role === 'commander' && info.hasDualSeats ? `${tr('office.commander_default')} · ${tr('office.commander_sub')}` : '');
          const shortRoleTag = a.role === 'dispatcher' ? tr('office.panels.role_disp_short') : tr('office.panels.role_cmd_short');
          meta.append(
            el(doc, 'strong', null, roleLine ? (getLang() === 'en' ? `${a.label} (${shortRoleTag})` : `${a.label}（${shortRoleTag}）`) : a.label),
            el(doc, 'span', 'of-agent-loc', `${roleLine ? roleLine + ' · ' : loc + ' · '}${a.activityLabel || tr('office.sim.standby')}`),
            el(doc, 'p', 'of-agent-quote', quote),
          );
          const boundTaskId = a.taskId || liveEntity?.taskId || null;
          if (boundTaskId) {
            const boundTask = state.tasks.find((x) => x.id === boundTaskId)
              || (info.workingTasks || []).find((x) => x.id === boundTaskId)
              || (info.blockedTasks || []).find((x) => x.id === boundTaskId)
              || (info.queuedTasks || []).find((x) => x.id === boundTaskId)
              || null;
            if (boundTask) {
              const agentReq = renderRequirementBadge(doc, boundTask, {
                allTasks: state.tasks,
                compact: true,
                showProgress: true,
                className: 'of-agent-req',
              });
              if (agentReq) {
                agentReq.dataset.boundTaskId = String(boundTask.id || '');
                if (!isDemo && typeof state.handlers.onOpenTask === 'function') {
                  const openReqBtn = el(doc, 'button', 'of-btn of-btn-xs', tr('office.cards.detail'));
                  openReqBtn.type = 'button';
                  openReqBtn.addEventListener('click', () => state.handlers.onOpenTask(boundTask.id));
                  agentReq.append(openReqBtn);
                }
                meta.append(agentReq);
              }
            }
          }
          meta.append(charRow);
          card.append(meta);
          rosterBox.append(card);
        }
      }
    }

    // Declarative Modular Role Cards Section (powered by active Office Pack!)
    const mcardsWrap = el(doc, 'div', 'of-drawer-mcards');
    mcardsWrap.dataset.role = 'modular-cards';
    const fpRooms = Array.isArray(sim.state.floorplan?.rooms) ? sim.state.floorplan.rooms : [];
    const allRoomsCtx = fpRooms.map((r) => {
      const rm = sim.state.roomMetrics[r.id] || {};
      return {
        id: r.id,
        roomId: r.id,
        kind: r.kind,
        label: r.label,
        displayLabel: roomDisplayLabel(r),
        activeCount: rm.activeCount || 0,
        queuedCount: rm.queuedCount || 0,
        blockedCount: rm.blockedCount || 0,
      };
    });
    const projectsCtx = fpRooms
      .filter((r) => r.kind === 'project')
      .map((r) => {
        const rm = sim.state.roomMetrics[r.id] || {};
        return {
          id: r.projectId || r.id,
          roomId: r.id,
          label: r.label || r.projectId,
          displayLabel: r.label || r.projectId,
          activeCount: rm.activeCount || 0,
          queuedCount: rm.queuedCount || 0,
          blockedCount: rm.blockedCount || 0,
        };
      });
    const catalog = buildProjectCatalog(state.tasks, state.options);
    if (info.projectId && !catalog.some((p) => p.id === info.projectId)) {
      catalog.unshift({ id: info.projectId, label: info.projectId });
    }
    if (catalog.length === 0) {
      catalog.push({ id: 'general', label: 'general' });
    }

    renderRoomModularCards(mcardsWrap, roomObj || { id: info.roomId, kind: info.kind, wing: info.wing, roomType: info.roomType, projectId: info.projectId }, activePack, {
      doc,
      inspectData: info,
      allTasks: state.tasks,
      quickDispatchDrafts: roomDispatchDrafts,
      expandedSplitGroups: drawerSplitGroupsOpen,
      expandedTaskReqs: drawerTaskReqsOpen,
      focusBucket: drawerTab,
      companySummary: sim.getRoomInspectData('boss')?.summary || {},
      activeCouriers: sim.state.couriers.filter((c) => c.phase !== 'idle').length,
      allRooms: allRoomsCtx,
      projects: projectsCtx,
      projectCatalog: catalog,
      decisions: decisionsState.decisions,
      decisionsAvailable: decisionsState.available,
      recentEvents: state.recentHandoffHistory,
      isDemo,
      createSelect(selCfg) {
        return createOfficeSelect({
          ...selCfg,
          doc,
          manager: selectManager,
        });
      },
      async onDispatch({ project, title, priority, stage }) {
        audio.unlock();
        audio.playSfx('stamp');
        if (typeof state.handlers.onDispatch === 'function') {
          return await state.handlers.onDispatch({ project, title, priority, stage });
        }
        triggerInstantDispatchCourier(project, stage, title, priority, null);
        return { ok: true };
      },
      onDispatchFailed({ draftKey, draft, error, restoreFields }) {
        if (drawerRoomId !== info.roomId) return;
        const forms = drawerEl.querySelectorAll('[data-card-form="quick_dispatch"]');
        const liveForm = [...forms].find((f) => f.dataset?.draftKey === draftKey) || null;
        if (liveForm && typeof liveForm._applyQuickDispatchRestore === 'function') {
          liveForm._applyQuickDispatchRestore({ draft, error, restoreFields });
          return;
        }
        if (restoreFields && !isEditingInside(drawerEl)) {
          renderRoomDrawer();
        }
      },
      onOpenTask: typeof state.handlers.onOpenTask === 'function' ? state.handlers.onOpenTask : null,
      onTaskState: typeof state.handlers.onTaskState === 'function' ? state.handlers.onTaskState : null,
      buildTaskReply: isDemo ? null : (task) => buildTaskReplyControls(task?.id),
      onFocusRoom(targetRoomId) {
        if (sim.state.floorplan?.roomsById?.[targetRoomId]) {
          openRoomDrawer(targetRoomId);
          flyCameraToRoom(targetRoomId, 1.25);
        }
      },
      onAction(actionId) {
        audio.unlock();
        if (actionId === 'focus_camera') {
          flyCameraToRoom(info.roomId, 1.25);
        } else if (actionId === 'send_boss') {
          sim.commandBossToRoom(info.roomId);
          camera.followBoss = true;
        } else if (actionId === 'open_boss_hud') {
          openBossHud('overview');
        } else if (actionId === 'open_trends') {
          openBossHud('trends');
        } else if (actionId === 'open_decisions') {
          openBossHud('decisions');
        } else if (actionId === 'open_tv') {
          closeRoomDrawer();
          openTvPopover();
        }
      },
    });

    // Agent questions that belong to this project sit right under the header: answer without leaving the room
    const drawerAsks = el(doc, 'section', 'of-drawer-asks');
    drawerAsks.dataset.role = 'drawer-asks';
    drawerAsks.dataset.projectId = info.kind === 'project' ? String(info.projectId || '') : '';
    drawerAsks.hidden = true;
    const drawerAsksHead = el(doc, 'div', 'of-drawer-asks-head');
    const drawerAsksCount = el(doc, 'span', 'of-exec-sec-count', '');
    drawerAsksCount.dataset.role = 'drawer-asks-count';
    drawerAsksHead.append(el(doc, 'span', 'of-pill is-cat-owner', tr('office.panels.drawer_asks_pill')), drawerAsksCount);
    const drawerAskList = el(doc, 'div', 'of-ask-list');
    drawerAskList.dataset.role = 'ask-list';
    drawerAsks.append(drawerAsksHead, drawerAskList);

    if (emptyDeskHint) {
      drawerEl.append(head, quickBar, emptyDeskHint, drawerAsks, rosterBox, mcardsWrap);
    } else {
      drawerEl.append(head, quickBar, drawerAsks, rosterBox, mcardsWrap);
    }
    renderDrawerAsks();
    if (restoreDrawerScroll) restoreDrawerScroll(drawerEl);
    if (savedDrawerFocus) restoreFocusTarget(drawerEl, savedDrawerFocus);
  }

  function buildDrawerTaskItem(t, bucket, blueprint, isDemo) {
    const item = el(doc, 'div', `of-task-card is-${bucket}`);
    item.dataset.taskId = String(t.id || '');
    const isSynthetic = Boolean(t._untrackedLive) || String(t.id || '').startsWith('__live__:');

    const top = el(doc, 'div', 'of-task-top');
    const prio = Number.isFinite(Number(t.priority)) ? Number(t.priority) : 2;
    top.append(
      el(doc, 'span', `of-prio p${prio}`, `P${prio}`),
      el(doc, 'strong', 'of-task-title', t.title || t.id),
    );

    const meta = el(doc, 'div', 'of-task-meta');
    if (t.project) meta.append(el(doc, 'span', 'of-chip', t.project));
    if (isSynthetic) {
      meta.append(el(doc, 'span', 'of-chip', untrackedStageLabel(t)));
      const untrackedChip = el(doc, 'span', 'of-chip', tr('office.panels.untracked_chip'));
      untrackedChip.title = tr('office.cards.untracked_note');
      meta.append(untrackedChip);
    } else if (t.state) {
      meta.append(el(doc, 'span', 'of-chip', trMap('office.state', t.state, STATE_ZH)));
    }
    if (t.live_worker) meta.append(el(doc, 'span', 'of-chip is-work', t.live_worker));
    if (t.pr_ci && PR_CI_ZH[t.pr_ci]) {
      const bad = t.pr_ci === 'fail' || t.pr_ci === 'conflict';
      meta.append(el(doc, 'span', 'of-chip' + (bad ? ' is-block' : ' is-work'), trMap('office.pr_ci', t.pr_ci, PR_CI_ZH)));
    }
    if (Number.isFinite(Number(t.idle_mins)) && Number(t.idle_mins) > 0) {
      meta.append(el(doc, 'span', 'of-chip', tr('office.panels.idle_mins', { mins: t.idle_mins })));
    } else if (Number.isFinite(Number(t.last_at)) && Number(t.last_at) > 0) {
      meta.append(el(doc, 'span', 'of-chip', formatRelativeZh(Number(t.last_at))));
    }

    item.append(top, meta);

    // Explicit clickable blocking parent task IDs -> fly camera to blocking parent room!
    if (bucket === 'blocked') {
      const parents = extractUnmetParents(t);
      if (parents.length > 0) {
        const depRow = el(doc, 'div', 'of-dep-row');
        depRow.append(makeIcon(doc, 'lock', 12), el(doc, 'span', 'of-dep-label', tr('office.panels.dep_prefix')));
        for (const pid of parents) {
          const pill = el(doc, 'button', 'of-dep-pill', pid);
          pill.type = 'button';
          pill.dataset.parentTask = pid;
          pill.title = tr('office.panels.dep_fly_tip', { id: pid });
          pill.addEventListener('click', () => {
            const parentRoom = findRoomHoldingTaskId(pid);
            if (parentRoom) {
              flyCameraToRoom(parentRoom.id, 1.25);
              openRoomDrawer(parentRoom.id);
              if (state.handlers.onNotice) state.handlers.onNotice(tr('office.panels.dep_flew', { id: pid, room: roomDisplayLabel(parentRoom) }));
            } else if (!isDemo && typeof state.handlers.onOpenTask === 'function') {
              state.handlers.onOpenTask(pid);
            }
          });
          depRow.append(pill);
        }
        item.append(depRow);
      } else if (t.wait_for) {
        item.append(el(doc, 'p', 'of-task-note', tr('office.panels.wait_prefix', { text: t.wait_for })));
      }
    } else if (t.next_action) {
      item.append(el(doc, 'p', 'of-task-note', String(t.next_action)));
    }

    // Quick Action Row
    if (!isSynthetic) {
      const actions = el(doc, 'div', 'of-task-actions');
      if (!isDemo && typeof state.handlers.onOpenTask === 'function') {
        const detailBtn = el(doc, 'button', 'of-btn of-btn-xs', tr('office.panels.open_detail'));
        detailBtn.type = 'button';
        detailBtn.addEventListener('click', () => state.handlers.onOpenTask(t.id));
        actions.append(detailBtn);
      }

      if (bucket === 'working' && !isDemo) {
        if (typeof state.handlers.onNudge === 'function') {
          const nudged = state.options.nudgedIds && state.options.nudgedIds.has(t.id);
          const nudgeBtn = el(doc, 'button', 'of-btn of-btn-xs' + (nudged ? ' is-done' : ''), nudged ? tr('nudge.done') : tr('nudge.btn'));
          nudgeBtn.type = 'button';
          nudgeBtn.disabled = Boolean(nudged);
          nudgeBtn.addEventListener('click', () => state.handlers.onNudge(t, nudgeBtn));
          actions.append(nudgeBtn);
        }
        if (typeof state.handlers.onTaskState === 'function') {
          const stepInfo = nextStageActionFor(t, blueprint);
          const advBtn = el(doc, 'button', 'of-btn of-btn-xs of-btn-accent', stepInfo.label);
          advBtn.type = 'button';
          advBtn.addEventListener('click', () => {
            state.handlers.onTaskState(t, stepInfo.nextState, { stage: stepInfo.nextStage, btn: advBtn });
          });
          actions.append(advBtn);
        }
      } else if (bucket === 'queued' && !isDemo && typeof state.handlers.onTaskState === 'function') {
        const startBtn = el(doc, 'button', 'of-btn of-btn-xs of-btn-accent', tr('office.panels.start_work'));
        startBtn.type = 'button';
        startBtn.addEventListener('click', () => state.handlers.onTaskState(t, 'running', { btn: startBtn }));
        actions.append(startBtn);
      } else if (bucket === 'blocked' && !isDemo && typeof state.handlers.onNudge === 'function') {
        const nudged = state.options.nudgedIds && state.options.nudgedIds.has(t.id);
        const nudgeBtn = el(doc, 'button', 'of-btn of-btn-xs', nudged ? tr('nudge.done') : tr('nudge.btn'));
        nudgeBtn.type = 'button';
        nudgeBtn.disabled = Boolean(nudged);
        nudgeBtn.addEventListener('click', () => state.handlers.onNudge(t, nudgeBtn));
        actions.append(nudgeBtn);
      }

      if (actions.childNodes.length > 0) item.append(actions);
    }

    return item;
  }

  // ---------------- Boss Command Deck: right-docked, full-height, same shell as the room drawer

  async function fetchOfficeTrends({ days = 14, project = null } = {}) {
    if (typeof state.handlers.onLoadTrends === 'function') {
      return state.handlers.onLoadTrends({ days, project });
    }
    if (typeof win.fetch !== 'function') {
      return {
        window: days,
        granularity: 'day',
        project,
        summary: { pr_count: 0, delivered_tasks: 0, local_delivered_tasks: 0, active_projects: 0, delivered_projects: 0, daily_delivered_avg: 0, daily_pr_avg: 0, in_progress_count: 0, decision_count: 0, blocked_count: 0, open_tasks: 0 },
        comparison: null,
        series: [],
        projects: [],
        available_projects: [],
      };
    }
    const qs = new URLSearchParams();
    if (days != null && String(days) !== '') qs.set('days', String(days));
    if (project) qs.set('project', String(project));
    const resp = await win.fetch(`/api/trends${qs.toString() ? `?${qs.toString()}` : ''}`, {
      headers: { Accept: 'application/json' },
    });
    const parsed = await readJsonResponse(resp);
    if (!parsed.ok) throw buildHttpError(parsed.data, parsed.status, tr('office.err.trends_load'));
    if (parsed.invalidJson || !parsed.data || typeof parsed.data !== 'object') throw buildInvalidJsonError(parsed.status);
    return parsed.data;
  }

  function ensureBossTrendsController() {
    if (!bossTrendsHost) {
      bossTrendsHost = el(doc, 'div', 'of-trends-wrap');
      bossTrendsHost.dataset.role = 'boss-trends-wrap';
    }
    if (!bossTrendsCtrl) {
      bossTrendsCtrl = createTrendsController({
        container: bossTrendsHost,
        fetchTrends: fetchOfficeTrends,
        onOpenTask: typeof state.handlers.onOpenTask === 'function' ? state.handlers.onOpenTask : null,
        compact: true,
        initialDays: 14,
        initialProject: null,
      });
    }
    return bossTrendsCtrl;
  }

  function syncBossTrendsLoad({ force = false, silent = false } = {}) {
    const ctrl = ensureBossTrendsController();
    const curSig = computeBossTrendsSig();
    const hasData = Boolean(ctrl.getState().data);
    const needsReopen = bossTrendsNeedsReopenRefresh;
    if (!force && !needsReopen && curSig === lastBossTrendsSig && (hasData || bossTrendsLoadPending)) {
      return false;
    }
    if (!force && bossTrendsLoadPending) {
      return false;
    }
    bossTrendsNeedsReopenRefresh = false;
    lastBossTrendsSig = curSig;
    bossTrendsLoadPending = true;
    const useSilent = silent || (!force && hasData);
    let loadedOk = false;
    ctrl.load({ silent: useSilent })
      .then((res) => {
        if (res) {
          loadedOk = true;
        } else if (lastBossTrendsSig === curSig) {
          lastBossTrendsSig = '';
        }
      })
      .catch(() => {
        if (lastBossTrendsSig === curSig) lastBossTrendsSig = '';
      })
      .finally(() => {
        bossTrendsLoadPending = false;
        if (loadedOk && state.bossHudOpen && bossHudTab === 'trends'
          && (bossTrendsNeedsReopenRefresh || computeBossTrendsSig() !== lastBossTrendsSig)) {
          syncBossTrendsLoad({ silent: true });
        }
      });
    return true;
  }

  function openBossHud(initialTab = null, { auto = false } = {}) {
    const wasClosed = !state.bossHudOpen;
    if (initialTab === 'overview' || initialTab === 'decisions' || initialTab === 'approvals' || initialTab === 'trends') {
      bossHudTab = initialTab;
    }
    if (wasClosed && bossTrendsCtrl && bossTrendsCtrl.getState().data) {
      bossTrendsNeedsReopenRefresh = true;
    }
    state.bossHudOpen = true;
    bossHudAutoOpened = auto;
    // The deck and the room drawer share the right edge: opening one folds the other
    if (drawerRoomId) {
      drawerRoomId = null;
      state.selectedRoomId = null;
    }
    closeBotDialogue();
    closeCustomizerPopover({ revert: true });
    closeSignPopover({ revert: true });
    closeTvPopover({ revert: true });
    closeTheaterLightbox();
    closeDivergenceMeter();
    state.audioPopoverOpen = false;
    state.scenePopoverOpen = false;
    renderBossHud();
    syncOverlayVisibility();
    if (!state.options.dashboard && typeof state.handlers.onLoadDashboard === 'function') {
      Promise.resolve(state.handlers.onLoadDashboard(state.dashboardDays)).catch(() => {});
    }
    if (!decisionsState.loaded || bossHudTab === 'decisions') {
      fetchDecisions().catch(() => {});
    }
    ensureBlockedAsksFresh();
  }

  function closeBossHud() {
    state.bossHudOpen = false;
    bossHudAutoOpened = false;
    bossHudEl.classList.remove('is-trends-wide');
    if (bossTrendsCtrl) {
      bossTrendsCtrl.closeMenus();
      if (bossTrendsCtrl.getState().data) {
        bossTrendsNeedsReopenRefresh = true;
      }
    }
    state.hudDismissedOnWayToSeat = bossOnWayToSeat();
    syncOverlayVisibility();
  }

  function bossOnWayToSeat() {
    const boss = sim.state.boss;
    return boss.interactStationId === 'boss_desk' && !boss.inChair && boss.interactPhase !== 'EXITING';
  }

  function pendingOwnerDecisions() {
    return Number(state.options.dashboard?.summary?.needs_owner) || 0;
  }

  // Live counts for the War Room wall display, from the same summary the Command Deck KPIs read so the two always
  // agree. Without a summary (or in the scripted demo) only the pending count is passed and the display totals the
  // rooms on screen.
  function resolveSceneStats() {
    const summary = state.options.dashboard?.summary;
    const pending = pendingOwnerDecisions();
    if (!summary || sim.state.demoMode) return { pending };
    return {
      active: Number(summary.running) || 0,
      queued: Number(summary.ready_unblocked) || 0,
      blocked: Number(summary.blocked_total) || 0,
      review: Number(summary.review) || 0,
      pending,
    };
  }

  function toggleBossHud() {
    const boss = sim.state.boss;
    const next = resolveBossHudToggle({ hudOpen: state.bossHudOpen, inBossSuite: boss.inBossSuite, inChair: boss.inChair });
    if (!next.open) {
      closeBossHud();
      return;
    }
    openBossHud();
    if (next.sit) seatBossAtDesk();
  }

  // Shown / total of the decision memory. The total is the unfiltered one: it does not move while a search narrows the list.
  function decisionSummaryText() {
    return formatDecisionSummary(decisionsState.decisions.length, decisionsState.totalAll ?? decisionsState.total);
  }

  function syncDecisionCounters() {
    const totalAll = decisionsState.totalAll ?? decisionsState.total;
    const badge = bossHudEl.querySelector('[data-role="decisions-badge"]');
    if (badge) badge.textContent = decisionsState.loaded ? String(totalAll) : '…';
    const digest = bossHudEl.querySelector('[data-role="decisions-digest"]');
    if (digest) {
      digest.textContent = decisionsState.error
        ? tr('office.panels.dec_digest_err')
        : decisionsState.available
          ? tr('office.panels.dec_digest_ok', { summary: decisionsState.loaded ? decisionSummaryText() : '…' })
          : tr('office.panels.dec_digest_unmounted');
    }
    const countLabel = bossHudEl.querySelector('[data-role="decisions-summary"]');
    if (countLabel) {
      countLabel.textContent = decisionsState.error
        ? decisionsState.error
        : decisionsState.available
          ? tr('office.panels.dec_count_ok', { summary: decisionSummaryText() })
          : tr('office.panels.dec_count_unmounted');
    }
  }

  function updateBossDecisionResults() {
    const listWrap = bossHudEl.querySelector('[data-role="decisions-list"]');
    syncDecisionCounters();
    if (!listWrap) return;
    listWrap.replaceChildren();

    if (decisionsState.loading && !decisionsState.loaded) {
      listWrap.append(el(doc, 'p', 'of-muted', tr('office.panels.dec_loading')));
      return;
    }
    if (decisionsState.error) {
      const errBox = el(doc, 'div', 'of-dec-unmounted');
      errBox.dataset.role = 'decisions-error';
      errBox.append(
        el(doc, 'strong', null, tr('office.panels.dec_err_title')),
        el(doc, 'p', 'of-ask-error', decisionsState.error),
      );
      listWrap.append(errBox);
      return;
    }
    if (!decisionsState.available) {
      const hintBox = el(doc, 'div', 'of-dec-unmounted');
      hintBox.append(
        el(doc, 'strong', null, tr('office.panels.dec_count_unmounted')),
        el(doc, 'p', 'of-muted', tr('office.panels.dec_unmounted_hint')),
      );
      listWrap.append(hintBox);
      return;
    }
    if (decisionsState.decisions.length === 0) {
      listWrap.append(el(doc, 'p', 'of-muted', tr('office.panels.dec_no_match')));
      return;
    }
    for (const d of decisionsState.decisions) {
      const card = el(doc, 'article', 'of-dec-card');
      card.dataset.decisionId = String(d.id || '');
      if (d.policy_code) card.dataset.policyCode = d.policy_code;

      const top = el(doc, 'div', 'of-dec-card-top');
      const leftMeta = el(doc, 'div', 'of-dec-badges');
      if (d.policy_code) {
        leftMeta.append(el(doc, 'span', 'of-dec-code', d.policy_code));
      }
      leftMeta.append(
        el(doc, 'span', 'of-chip', trMap('office.dec.cat', d.category || 'general', DECISION_CAT_ZH)),
        el(doc, 'span', 'of-chip', d.scope || 'global'),
      );
      const rightMeta = el(doc, 'div', 'of-dec-right');
      if (d.authority) {
        rightMeta.append(el(doc, 'span', `of-dec-auth is-${d.authority}`, trMap('office.dec.auth', d.authority, DECISION_AUTH_ZH)));
      }
      rightMeta.append(el(doc, 'span', 'of-dec-hits', tr('office.panels.dec_hits', { count: d.hit_count || 0 })));
      top.append(leftMeta, rightMeta);

      const topicEl = el(doc, 'h4', 'of-dec-topic', d.topic || d.id || tr('office.panels.dec_unnamed'));
      card.append(top, topicEl);

      const fields = el(doc, 'div', 'of-dec-fields');
      if (d.when_trigger) {
        const row = el(doc, 'div', 'of-dec-field');
        row.append(el(doc, 'span', 'of-dec-flbl', tr('office.panels.dec_f_trigger')), el(doc, 'span', 'of-dec-fval', d.when_trigger));
        fields.append(row);
      }
      if (d.principle) {
        const row = el(doc, 'div', 'of-dec-field');
        row.append(el(doc, 'span', 'of-dec-flbl', tr('office.panels.dec_f_principle')), el(doc, 'span', 'of-dec-fval', d.principle));
        fields.append(row);
      }
      if (d.default_action) {
        const row = el(doc, 'div', 'of-dec-field');
        row.append(el(doc, 'span', 'of-dec-flbl', tr('office.panels.dec_f_action')), el(doc, 'span', 'of-dec-fval', d.default_action));
        fields.append(row);
      }
      if (!d.when_trigger && !d.principle && !d.default_action && d.decision) {
        const row = el(doc, 'div', 'of-dec-field');
        row.append(el(doc, 'span', 'of-dec-flbl', tr('office.panels.dec_f_decision')), el(doc, 'span', 'of-dec-fval', d.decision));
        fields.append(row);
      }
      card.append(fields);
      listWrap.append(card);
    }
  }

  // Fly to a project from the deck. The deck stays open: it is the place the Boss keeps issuing from.
  function flyToProjectFromDeck(projectId, label) {
    const want = String(projectId || '').trim().toLowerCase();
    const targetRoom = sim.state.floorplan.rooms.find(
      (r) => r.kind === 'project' && String(r.projectId || '').trim().toLowerCase() === want,
    );
    if (targetRoom) {
      flyCameraToRoom(targetRoom.id, 1.25);
      return true;
    }
    if (state.handlers.onNotice) {
      const podLabel = getRoomPackMeta(getCurrentOfficePack(), { kind: 'project' }).label;
      state.handlers.onNotice(tr('office.cmd.no_pod', { id: label || projectId, pod: podLabel }));
    }
    return false;
  }

  function renderBossHud() {
    if (!state.bossHudOpen) return;
    const curLang = getLang();
    const sameLang = bossHudEl.dataset.bossLang === curLang;
    const sameTab = bossHudEl.dataset.bossTab === bossHudTab;
    // Never wipe form on same-language, same-tab background refreshes while user is typing or picking from a dropdown.
    // On a language or tab switch, close open dropdowns, snapshot active input draft/focus/caret, and redraw immediately.
    if (sameLang && sameTab && ((bossHudEl.contains(doc.activeElement) && isTypingTarget(doc.activeElement)) || selectManager.hasOpenInside(bossHudEl))) {
      return;
    }
    if (!sameLang || !sameTab) {
      const liveTitleInp = bossHudEl.querySelector('.of-exec-dispatch input[name="title"]');
      if (liveTitleInp) bossDispatchDraft.title = liveTitleInp.value;
      const liveDecInp = bossHudEl.querySelector('input[data-role="decision-search"]');
      if (liveDecInp) decisionsState.q = liveDecInp.value;
      if (selectManager.hasOpenInside(bossHudEl)) selectManager.closeAll();
    }

    const dash = state.options.dashboard;
    const summary = dash?.summary || {};
    const throughput = dash?.throughput || {};
    const dashProjects = buildDeckProjectHealthList(
      Array.isArray(dash?.projects) ? dash.projects : [],
      state.tasks,
      { ...state.options, hiddenEmptyProjects: state.prefs.display.hidden_empty_projects },
    );
    const rawAttention = Array.isArray(dash?.attention) ? dash.attention : [];
    const attention = filterDeckAttention(rawAttention, state.tasks);
    const hiddenAttention = Math.max(0, (Number(dash?.attention_total) || 0) - rawAttention.length);
    const actionableCards = typeof currentAskSplit === 'function' ? currentAskSplit().cards : [];
    const liveApprovalsCount = typeof approvals === 'function' ? approvals().length : 0;
    const localNeedsOwner = Number(summary.needs_owner) || 0;
    const effectiveNeedsOwner = Math.max(liveApprovalsCount, localNeedsOwner + actionableCards.length);
    const apiTrueBlocked = Math.max(0, (Number(summary.blocked_total) || 0) - (Number(summary.waiting_dep) || 0));
    const trueStuckCount = Array.isArray(state.tasks)
      ? state.tasks.filter((t) => t && String(t.state || '').trim().toLowerCase() !== 'closed' && !t.paused && isTaskTrueStuck(t)).length
      : 0;
    const effectiveBlocked = Math.max(apiTrueBlocked, trueStuckCount);
    const activeGroups = Array.isArray(dash?.active_groups_preview) && dash.active_groups_preview.length > 0
      ? dash.active_groups_preview
      : (Array.isArray(state.options.groupsData?.groups) ? state.options.groupsData.groups.slice(0, 6) : []);
    const isDemo = Boolean(sim.state.demoMode);
    const activePack = getCurrentOfficePack();
    const packLabels = getCounterLabels(activePack);

    bossHudEl.classList.toggle('is-trends-wide', bossHudTab === 'trends');
    if (sameLang && bossHudTab === 'trends' && bossHudEl.dataset.bossTab === 'trends' && bossTrendsHost && bossTrendsHost.parentNode === bossHudEl) {
      renderApprovals();
      syncDecisionCounters();
      syncBossTrendsLoad({ silent: true });
      return;
    }
    if (sameLang && bossHudTab === 'approvals' && bossHudEl.dataset.bossTab === 'approvals' && bossHudEl.querySelector('[data-role="approval-list"]')) {
      const restoreApprovalScroll = captureScrollState(['.of-exec-grid'], { scope: bossHudEl });
      renderApprovals();
      syncDecisionCounters();
      restoreApprovalScroll(bossHudEl);
      return;
    }
    if (sameLang && bossHudEl.dataset.bossTab === bossHudTab && isEditingInside(bossHudEl)) {
      syncDecisionCounters();
      return;
    }

    // Host refreshes re-render the deck: keep the reader's place in the scrolling middle
    const prevScroll = bossHudEl.querySelector('.of-exec-grid, .of-dec-list-wrap, .of-trends-wrap');
    const keepScrollTop = prevScroll ? prevScroll.scrollTop : 0;
    const sameHudTab = bossHudEl.dataset.bossTab === bossHudTab;
    const restoreHudDetails = sameHudTab
      ? captureScrollState(['.of-exec-grid', '.of-dec-list-wrap', '.of-trends-wrap'], { scope: bossHudEl, includeDetails: true })
      : null;
    const savedHudFocus = sameHudTab ? captureFocusTarget(bossHudEl, doc) : null;

    bossHudEl.replaceChildren();
    bossHudEl.dataset.bossTab = bossHudTab;
    bossHudEl.dataset.bossLang = curLang;
    bossHudEl.classList.toggle('is-trends-wide', bossHudTab === 'trends');

    // Header (Row 1: full title + refresh/close so 420px width never clips 老闆指令台; Row 2: window & model controls)
    const head = el(doc, 'div', 'of-exec-head');
    const headTop = el(doc, 'div', 'of-exec-head-top');
    const titleBox = el(doc, 'div', 'of-exec-title-box');
    const h2 = el(doc, 'h2', 'of-exec-title');
    h2.append(makeIcon(doc, 'crown', 16), el(doc, 'span', null, tr('office.panels.deck_title')));
    titleBox.append(h2);

    const controls = el(doc, 'div', 'of-exec-controls');
    const subControls = el(doc, 'div', 'of-exec-head-sub');
    let hasSubControls = false;
    if (bossHudTab === 'overview') {
      const winSeg = el(doc, 'div', 'of-seg');
      winSeg.setAttribute('role', 'group');
      winSeg.setAttribute('aria-label', tr('office.panels.days_aria'));
      for (const d of [7, 14, 30]) {
        const b = el(doc, 'button', 'of-seg-btn', tr('office.panels.days_btn', { days: d }));
        b.type = 'button';
        b.dataset.days = String(d);
        b.setAttribute('aria-pressed', String(state.dashboardDays === d));
        b.addEventListener('click', () => {
          if (state.dashboardDays === d) return;
          state.dashboardDays = d;
          if (typeof state.handlers.onLoadDashboard === 'function') {
            Promise.resolve(state.handlers.onLoadDashboard(d)).catch(() => {});
          }
          renderBossHud();
        });
        winSeg.append(b);
      }
      subControls.append(winSeg);
      hasSubControls = true;
    }

    const refBtn = el(doc, 'button', 'of-btn of-btn-xs');
    refBtn.type = 'button';
    refBtn.title = bossHudTab === 'decisions'
      ? tr('office.panels.ref_dec')
      : bossHudTab === 'trends'
        ? tr('office.panels.ref_trends')
        : tr('office.panels.ref_deck');
    refBtn.append(makeIcon(doc, 'refresh', 12), el(doc, 'span', null, tr('office.panels.refresh')));
    refBtn.addEventListener('click', () => {
      if (bossHudTab === 'decisions') {
        fetchDecisions().catch(() => {});
      } else if (bossHudTab === 'trends') {
        syncBossTrendsLoad({ force: true, silent: false });
      } else {
        if (typeof state.handlers.onLoadDashboard === 'function') state.handlers.onLoadDashboard(state.dashboardDays);
        if (typeof state.handlers.onRefresh === 'function') state.handlers.onRefresh();
        if (!isDemo) fetchBlockedAsks({ refresh: true }).catch(() => {});
      }
    });

    const closeBtn = el(doc, 'button', 'of-icon-btn');
    closeBtn.type = 'button';
    closeBtn.dataset.action = 'close-boss-hud';
    closeBtn.setAttribute('aria-label', tr('office.panels.close_deck'));
    closeBtn.append(makeIcon(doc, 'close', 14));
    closeBtn.addEventListener('click', closeBossHud);

    if (typeof state.options.onOpenModelSettings === 'function') {
      const modelBtn = el(doc, 'button', 'of-btn of-btn-xs');
      modelBtn.type = 'button';
      modelBtn.dataset.action = 'open-model-settings';
      modelBtn.title = tr('topbar.models_title');
      modelBtn.append(makeIcon(doc, 'scene', 12), el(doc, 'span', null, tr('topbar.models')));
      modelBtn.addEventListener('click', () => state.options.onOpenModelSettings({ pipelineId: state.options.pipelineId, trigger: modelBtn }));
      subControls.append(modelBtn);
      hasSubControls = true;
    }
    controls.append(refBtn, closeBtn);
    headTop.append(titleBox, controls);
    head.append(headTop);
    if (hasSubControls) head.append(subControls);

    // 指令台 | 待批准 | 決策記憶庫
    const tabBar = el(doc, 'div', 'of-exec-tabs');
    tabBar.setAttribute('role', 'tablist');

    const overviewTabBtn = el(doc, 'button', `of-exec-tab${bossHudTab === 'overview' ? ' is-active' : ''}`, tr('office.panels.tab.overview'));
    overviewTabBtn.type = 'button';
    overviewTabBtn.dataset.bossTab = 'overview';
    overviewTabBtn.setAttribute('aria-pressed', String(bossHudTab === 'overview'));
    overviewTabBtn.addEventListener('click', () => {
      if (bossHudTab === 'overview') return;
      bossHudTab = 'overview';
      renderBossHud();
    });

    const openDecisionsTab = () => {
      if (bossHudTab === 'decisions') return;
      bossHudTab = 'decisions';
      renderBossHud();
      fetchDecisions().catch(() => {});
    };
    const decTabBtn = el(doc, 'button', `of-exec-tab${bossHudTab === 'decisions' ? ' is-active' : ''}`);
    decTabBtn.type = 'button';
    decTabBtn.dataset.bossTab = 'decisions';
    decTabBtn.setAttribute('aria-pressed', String(bossHudTab === 'decisions'));
    const decTotalAll = decisionsState.totalAll ?? decisionsState.total;
    const decBadge = el(doc, 'span', 'of-exec-tab-badge', decisionsState.loaded ? String(decTotalAll) : '…');
    decBadge.dataset.role = 'decisions-badge';
    decTabBtn.append(el(doc, 'span', null, tr('office.panels.tab.decisions')), decBadge);
    decTabBtn.addEventListener('click', openDecisionsTab);

    const approvalsTabBtn = el(doc, 'button', `of-exec-tab${bossHudTab === 'approvals' ? ' is-active' : ''}`, tr('office.panels.tab.approvals'));
    approvalsTabBtn.type = 'button';
    approvalsTabBtn.dataset.bossTab = 'approvals';
    approvalsTabBtn.setAttribute('aria-pressed', String(bossHudTab === 'approvals'));
    const badge = el(doc, 'span', 'of-exec-tab-badge');
    badge.dataset.role = 'approval-count';
    approvalsTabBtn.append(badge);
    approvalsTabBtn.addEventListener('click', () => openBossHud('approvals'));
    const trendsTabBtn = el(doc, 'button', `of-exec-tab${bossHudTab === 'trends' ? ' is-active' : ''}`, tr('office.panels.tab.trends'));
    trendsTabBtn.type = 'button';
    trendsTabBtn.dataset.bossTab = 'trends';
    trendsTabBtn.setAttribute('aria-pressed', String(bossHudTab === 'trends'));
    trendsTabBtn.addEventListener('click', () => {
      if (bossHudTab === 'trends') return;
      bossHudTab = 'trends';
      renderBossHud();
    });
    tabBar.append(overviewTabBtn, approvalsTabBtn, decTabBtn, trendsTabBtn);
    if (bossHudTab === 'trends') {
      const ctrl = ensureBossTrendsController();
      bossHudEl.append(head, tabBar, bossTrendsHost);
      renderApprovals();
      syncDecisionCounters();
      const loaded = syncBossTrendsLoad({ silent: Boolean(ctrl.getState().data) });
      if (!loaded && ctrl.getState().data) {
        ctrl.draw();
      }
      bossTrendsHost.scrollTop = keepScrollTop;
      return;
    }
    if (bossHudTab === 'approvals') {
      const grid = el(doc, 'div', 'of-exec-grid of-approvals');
      const filters = el(doc, 'div', 'of-dec-chips');
      filters.dataset.role = 'approval-filters';
      const note = el(doc, 'p', 'of-ask-context');
      note.dataset.role = 'approval-note';
      note.setAttribute('role', 'status');
      const diag = el(doc, 'div', 'of-approval-diag');
      diag.dataset.role = 'approval-diagnostics';
      diag.hidden = true;
      const list = el(doc, 'div', 'of-ask-list');
      list.dataset.role = 'approval-list';
      grid.append(filters, note, diag, list);
      bossHudEl.append(head, tabBar, grid);
      renderApprovals();
      syncDecisionCounters();
      grid.scrollTop = keepScrollTop;
      if (restoreHudDetails) restoreHudDetails(bossHudEl);
      if (savedHudFocus) restoreFocusTarget(bossHudEl, savedHudFocus);
      return;
    }
    if (bossHudTab === 'decisions') {
      const decBody = el(doc, 'div', 'of-dec-panel');
      const searchRow = el(doc, 'div', 'of-dec-search-row');
      const searchInp = el(doc, 'input', 'of-input of-input-grow');
      searchInp.type = 'search';
      searchInp.name = 'decision_q';
      searchInp.dataset.role = 'decision-search';
      searchInp.value = decisionsState.q;
      searchInp.placeholder = tr('office.panels.dec_search_ph');
      let searchTimer = null;
      searchInp.addEventListener('input', () => {
        const val = searchInp.value;
        if (searchTimer) win.clearTimeout(searchTimer);
        searchTimer = win.setTimeout(() => {
          fetchDecisions({ q: val, category: decisionsState.category }).catch(() => {});
        }, 120);
      });
      const sumLbl = el(doc, 'span', 'of-dec-summary', '');
      sumLbl.dataset.role = 'decisions-summary';
      searchRow.append(searchInp, sumLbl);

      const chipRow = el(doc, 'div', 'of-dec-chips');
      const cats = ['', ...(decisionsState.categories.length > 0
        ? decisionsState.categories
        : ['arch', 'test_review', 'delivery', 'ui_product', 'ops_cost', 'security_redline', 'general'])];
      for (const catKey of cats) {
        const cBtn = el(
          doc,
          'button',
          `of-dec-chip${decisionsState.category === catKey ? ' is-active' : ''}`,
          catKey ? trMap('office.dec.cat', catKey, DECISION_CAT_ZH) : tr('office.panels.all'),
        );
        cBtn.type = 'button';
        cBtn.dataset.decCategory = catKey;
        cBtn.setAttribute('aria-pressed', String(decisionsState.category === catKey));
        cBtn.addEventListener('click', () => {
          decisionsState.category = catKey;
          for (const sib of chipRow.querySelectorAll('.of-dec-chip')) {
            const active = sib.dataset.decCategory === catKey;
            sib.classList.toggle('is-active', active);
            sib.setAttribute('aria-pressed', String(active));
          }
          fetchDecisions({ q: searchInp.value, category: catKey }).catch(() => {});
        });
        chipRow.append(cBtn);
      }

      const listWrap = el(doc, 'div', 'of-dec-list-wrap');
      listWrap.dataset.role = 'decisions-list';
      decBody.append(searchRow, chipRow, listWrap);
      bossHudEl.append(head, tabBar, decBody);
      renderApprovals();
      updateBossDecisionResults();
      listWrap.scrollTop = keepScrollTop;
      if (savedHudFocus) restoreFocusTarget(bossHudEl, savedHudFocus);
      return;
    }

    // KPI strip: five numbers on one row; the longer reading of each sits in its tooltip
    const kpiStrip = el(doc, 'div', 'of-exec-kpis');
    const kpiDefs = [
      {
        key: 'needs_owner',
        label: tr('office.panels.kpi.owner'),
        val: String(effectiveNeedsOwner),
        hint: effectiveNeedsOwner > 0
          ? (summary.overdue_cards ? tr('office.panels.kpi.owner_overdue', { count: summary.overdue_cards }) : tr('office.panels.kpi.owner_some', { count: effectiveNeedsOwner }))
          : tr('office.panels.kpi.owner_none'),
        tone: effectiveNeedsOwner > 0 ? 'is-gold' : '',
      },
      {
        key: 'blocked_total',
        label: tr('office.panels.kpi.blocked'),
        val: String(effectiveBlocked),
        hint: effectiveBlocked > 0
          ? tr('office.panels.kpi.blocked_some', { count: effectiveBlocked })
          : tr('office.panels.kpi.blocked_none'),
        tone: effectiveBlocked > 0 ? 'is-danger' : '',
      },
      {
        key: 'open_tasks',
        label: tr('office.panels.kpi.open'),
        val: String(summary.open_tasks ?? state.tasks.filter((t) => t.state !== 'closed').length),
        hint: tr('office.panels.kpi.open_hint', { count: summary.running ?? 0 }),
        tone: '',
      },
      {
        key: 'closed_count',
        label: tr('office.panels.kpi.done', { days: state.dashboardDays }),
        val: String(throughput.closed_count ?? 0),
        hint: tr('office.panels.kpi.done_hint', { count: throughput.merged_count ?? 0 }),
        tone: 'is-ok',
      },
      {
        key: 'avg_dwell',
        label: tr('office.panels.kpi.dwell'),
        val: formatDurationZh(throughput.avg_open_dwell_sec),
        hint: throughput.avg_lead_sec != null ? tr('office.panels.kpi.dwell_lead', { dur: formatDurationZh(throughput.avg_lead_sec) }) : tr('office.panels.kpi.dwell_hint'),
        tone: '',
      },
    ];
    for (const k of kpiDefs) {
      const card = el(doc, 'div', `of-kpi-card ${k.tone}`.trim());
      card.dataset.kpi = k.key;
      card.dataset.hint = k.hint;
      card.title = getLang() === 'en' ? `${k.label}: ${k.val} (${k.hint})` : `${k.label}：${k.val}（${k.hint}）`;
      card.append(
        el(doc, 'span', 'of-kpi-label', k.label),
        el(doc, 'strong', 'of-kpi-val', k.val),
      );
      kpiStrip.append(card);
    }

    // Scrolling middle: 等你決定 -> 專案健康 -> two fold-away rows (需求群組, 科室負荷)
    const scrollWrap = el(doc, 'div', 'of-exec-scroll');
    const grid = el(doc, 'div', 'of-exec-grid');
    grid.dataset.role = 'deck-scroll';

    const makeSection = (key, titleText, countText) => {
      const panel = el(doc, 'section', 'of-exec-panel');
      panel.dataset.deckSection = key;
      const headRow = el(doc, 'div', 'of-exec-sec-head');
      headRow.append(el(doc, 'h3', 'of-exec-sec-title', tr(`office.deck.section.${key}`, null, titleText)));
      if (countText) headRow.append(el(doc, 'span', 'of-exec-sec-count', countText));
      panel.append(headRow);
      return { panel, headRow };
    };

    // Section 1: 等你決定 (nudge or open details right here)
    const attnTotal = attention.length + hiddenAttention;
    const decideTotal = actionableCards.length + attnTotal;
    const decide = makeSection('decide', '等你決定', tr('office.panels.sec_decide_meta', { count: decideTotal }));
    const digestBtn = el(doc, 'button', 'of-exec-digest', '');
    digestBtn.type = 'button';
    digestBtn.dataset.role = 'decisions-digest';
    digestBtn.title = tr('office.panels.open_dec_tip');
    digestBtn.addEventListener('click', openDecisionsTab);
    const asksCount = el(doc, 'span', 'of-exec-sec-count', '');
    asksCount.dataset.role = 'asks-count';
    asksCount.hidden = true;
    decide.headRow.append(asksCount, digestBtn);
    // Agent questions that can be answered right here lead the section; empty, the zone takes no room at all
    const askZone = el(doc, 'div', 'of-ask-zone');
    askZone.dataset.role = 'deck-asks';
    askZone.hidden = true;
    const askList = el(doc, 'div', 'of-ask-list');
    askList.dataset.role = 'ask-list';
    const askMoreBtn = el(doc, 'button', 'of-exec-more', '');
    askMoreBtn.type = 'button';
    askMoreBtn.dataset.action = 'deck-asks-more';
    askMoreBtn.hidden = true;
    askMoreBtn.addEventListener('click', () => {
      deckFoldOpen.asks = !deckFoldOpen.asks;
      renderDeckAsks();
    });
    askZone.append(askList, askMoreBtn);
    decide.panel.append(askZone);

    // Paused bots' historical items stay out of actionable counts and submit buttons: collapsed read-only disclosure.
    const pausedZone = el(doc, 'div', 'of-paused-asks');
    pausedZone.dataset.role = 'deck-paused-asks';
    pausedZone.hidden = true;
    const pausedToggle = el(doc, 'button', 'of-exec-more', '');
    pausedToggle.type = 'button';
    pausedToggle.dataset.action = 'deck-paused-toggle';
    pausedToggle.setAttribute('aria-expanded', String(Boolean(deckFoldOpen.pausedAsks)));
    pausedToggle.addEventListener('click', () => {
      deckFoldOpen.pausedAsks = !deckFoldOpen.pausedAsks;
      renderDeckAsks();
    });
    const pausedList = el(doc, 'div', 'of-ask-list');
    pausedList.dataset.role = 'paused-ask-list';
    pausedList.hidden = !deckFoldOpen.pausedAsks;
    pausedZone.append(pausedToggle, pausedList);
    decide.panel.append(pausedZone);
    if (attention.length === 0) {
      const emptyNote = el(doc, 'p', 'of-muted', dash ? tr('office.panels.decide_empty') : tr('office.panels.syncing'));
      emptyNote.dataset.role = 'decide-empty';
      decide.panel.append(emptyNote);
    } else {
      // Four rows by default so 專案健康 stays in view under it; the rest opens in place
      const shown = deckFoldOpen.attn ? attention : attention.slice(0, DECK_ATTENTION_PREVIEW);
      const list = el(doc, 'ul', 'of-attn-list');
      for (const a of shown) {
        const li = el(doc, 'li', 'of-attn-item');
        li.dataset.attnTask = String(a.task_id || '');
        const info = el(doc, 'div', 'of-attn-info');
        const top = el(doc, 'div', 'of-attn-top');
        top.append(
          el(doc, 'span', `of-pill is-cat-${a.category || 'owner'}`, a.category ? trMap('office.attn', a.category, ATTN_CAT_ZH) : tr('office.panels.attn_fallback')),
          el(doc, 'strong', 'of-attn-title', a.title || a.task_id),
        );
        const taskObj = state.tasks.find((x) => x.id === a.task_id) || { id: a.task_id, state: a.state };
        const attnReq = renderRequirementBadge(doc, taskObj, {
          allTasks: state.tasks,
          compact: true,
          showProgress: true,
          className: 'of-attn-req',
        });
        const metaBits = [a.project, unifyStatusTerms(a.reason || ''), formatRelativeZh(a.since_at)].filter(Boolean);
        info.append(top);
        if (attnReq) info.append(attnReq);
        info.append(el(doc, 'span', 'of-attn-meta', metaBits.join(' · ')));
        const acts = el(doc, 'div', 'of-attn-actions');
        if (!isDemo && typeof state.handlers.onNudge === 'function') {
          const nudged = state.options.nudgedIds && state.options.nudgedIds.has(a.task_id);
          const nBtn = el(doc, 'button', 'of-btn of-btn-xs', nudged ? tr('nudge.done') : tr('nudge.btn'));
          nBtn.type = 'button';
          nBtn.disabled = Boolean(nudged);
          nBtn.addEventListener('click', () => state.handlers.onNudge(taskObj, nBtn));
          acts.append(nBtn);
        }
        if (!isDemo && typeof state.handlers.onOpenTask === 'function') {
          const dBtn = el(doc, 'button', 'of-btn of-btn-xs', tr('office.cards.detail'));
          dBtn.type = 'button';
          dBtn.addEventListener('click', () => state.handlers.onOpenTask(a.task_id));
          acts.append(dBtn);
        }
        const reply = isDemo ? null : buildTaskReplyControls(a.task_id);
        if (reply) acts.append(reply.button);
        li.append(info, acts);
        list.append(li);
        if (reply) {
          const replyRow = el(doc, 'li', 'of-attn-ask');
          replyRow.dataset.attnAskFor = String(a.task_id || '');
          replyRow.append(reply.panel);
          list.append(replyRow);
        }
      }
      decide.panel.append(list);
      const beyondPreview = Math.max(attnTotal, attention.length) - DECK_ATTENTION_PREVIEW;
      if (beyondPreview > 0) {
        const moreBtn = el(doc, 'button', 'of-exec-more', deckFoldOpen.attn ? tr('office.hud.collapse') : tr('office.panels.more_items', { count: beyondPreview }));
        moreBtn.type = 'button';
        moreBtn.dataset.action = 'deck-attn-more';
        moreBtn.setAttribute('aria-expanded', String(Boolean(deckFoldOpen.attn)));
        moreBtn.addEventListener('click', () => {
          deckFoldOpen.attn = !deckFoldOpen.attn;
          renderBossHud();
        });
        decide.panel.append(moreBtn);
      }
    }

    // Section 2: 專案健康 (click = fly there and select; the deck stays open)
    const hiddenEntries = isDemo
      ? []
      : resolveHiddenProjectEntries(state.prefs.display.hidden_empty_projects, {
        tasks: state.tasks,
        options: state.options,
      });
    const health = makeSection('health', '專案健康', dashProjects.length > 0 ? tr('office.panels.proj_cnt', { count: dashProjects.length }) : '');
    if (dashProjects.length === 0) {
      health.panel.append(el(
        doc,
        'p',
        'of-muted',
        hiddenEntries.length > 0
          ? tr('office.panels.proj_all_hidden')
          : tr('office.panels.proj_empty'),
      ));
    } else {
      const matrixGrid = el(doc, 'div', 'of-proj-matrix');
      for (const p of dashProjects) {
        const healthKey = p.health || 'normal';
        const btn = el(doc, 'button', `of-proj-card is-${healthKey}`);
        btn.type = 'button';
        btn.dataset.execProject = p.id;
        const c = p.counts || {};
        const top = el(doc, 'div', 'of-proj-top');
        top.append(
          el(doc, 'strong', 'of-proj-name', p.label || p.id),
          el(doc, 'span', `of-health-pill is-${healthKey}`, trMap('office.health', healthKey, HEALTH_ZH)),
        );
        const stats = el(
          doc,
          'div',
          'of-proj-stats',
          tr('office.panels.proj_stats', { blocked: c.blocked || 0, running: c.running || 0, open: c.open || 0 }),
        );
        btn.append(top, stats);
        if (p.health_reason) {
          btn.append(el(doc, 'span', 'of-proj-reason', unifyStatusTerms(p.health_reason)));
        }
        btn.title = tr('office.panels.proj_fly_tip', { name: p.label || p.id, days: state.dashboardDays, closed: c.closed_window || 0 });
        btn.addEventListener('click', () => flyToProjectFromDeck(p.id, p.label));
        matrixGrid.append(btn);
      }
      health.panel.append(matrixGrid);
    }
    if (hiddenEntries.length > 0) {
      const hiddenBox = el(doc, 'div', 'of-scene-group');
      hiddenBox.dataset.role = 'deck-hidden-desks';
      const hiddenHead = el(doc, 'div', 'of-exec-sec-head');
      hiddenHead.append(el(doc, 'strong', 'of-scene-title', tr('office.panels.hidden_head', { count: hiddenEntries.length }, '已隱藏空桌')));
      const restoreAllBtn = el(doc, 'button', 'of-btn of-btn-xs', tr('office.panels.restore_all_btn', null, '全部恢復'));
      restoreAllBtn.type = 'button';
      restoreAllBtn.dataset.action = 'restore-all-hidden-desks';
      restoreAllBtn.addEventListener('click', () => {
        restoreAllBtn.disabled = true;
        restoreAllHiddenEmptyProjects().finally(() => {
          if (restoreAllBtn.isConnected) restoreAllBtn.disabled = false;
        });
      });
      hiddenHead.append(restoreAllBtn);
      const hiddenHint = el(doc, 'p', 'of-muted', tr('office.panels.hidden_hint'));
      const hiddenList = el(doc, 'ul', 'of-attn-list');
      for (const entry of hiddenEntries) {
        const li = el(doc, 'li', 'of-attn-item');
        li.dataset.hiddenDeskProject = entry.id;
        const infoBox = el(doc, 'div', 'of-attn-info');
        const displayName = entry.label && entry.label !== entry.id ? `${entry.label} (${entry.id})` : entry.id;
        infoBox.append(el(doc, 'strong', 'of-attn-title', displayName));
        const acts = el(doc, 'div', 'of-attn-actions');
        const restoreBtn = el(doc, 'button', 'of-btn of-btn-xs', tr('office.panels.restore_btn', null, '恢復顯示'));
        restoreBtn.type = 'button';
        restoreBtn.dataset.action = 'restore-hidden-desk';
        restoreBtn.dataset.project = entry.key;
        restoreBtn.addEventListener('click', () => {
          restoreBtn.disabled = true;
          restoreHiddenEmptyProject(entry.key).finally(() => {
            if (restoreBtn.isConnected) restoreBtn.disabled = false;
          });
        });
        acts.append(restoreBtn);
        li.append(infoBox, acts);
        hiddenList.append(li);
      }
      hiddenBox.append(hiddenHead, hiddenHint, hiddenList);
      health.panel.append(hiddenBox);
    }

    // Fold-away rows: closed they are one line each, so the three main blocks keep the room
    const makeFold = (key, titleText, countText, buildBody) => {
      const wrap = el(doc, 'section', 'of-exec-fold');
      wrap.dataset.deckFold = key;
      const toggle = el(doc, 'button', 'of-exec-fold-toggle');
      toggle.type = 'button';
      toggle.dataset.action = `deck-fold-${key}`;
      const body = el(doc, 'div', 'of-exec-fold-body');
      body.id = `of-deck-fold-${key}`;
      toggle.setAttribute('aria-controls', body.id);
      const caret = el(doc, 'span', 'of-exec-fold-caret', '');
      toggle.append(caret, el(doc, 'span', 'of-exec-fold-title', tr(`office.panels.fold.${key}`, null, titleText)), el(doc, 'span', 'of-exec-sec-count', countText));
      const apply = () => {
        const open = Boolean(deckFoldOpen[key]);
        toggle.setAttribute('aria-expanded', String(open));
        wrap.classList.toggle('is-open', open);
        caret.textContent = open ? '\u2212' : '\uFF0B';
        body.hidden = !open;
        if (open && body.childNodes.length === 0) buildBody(body);
      };
      toggle.addEventListener('click', () => {
        deckFoldOpen[key] = !deckFoldOpen[key];
        apply();
      });
      wrap.append(toggle, body);
      apply();
      return wrap;
    };

    const groupFold = makeFold('groups', '需求群組', tr('office.panels.fold.groups_cnt', { count: activeGroups.length }), (body) => {
      if (activeGroups.length === 0) {
        body.append(el(doc, 'p', 'of-muted', tr('office.panels.fold.groups_empty')));
        return;
      }
      const gList = el(doc, 'div', 'of-grp-list');
      for (const g of activeGroups) {
        const prog = g.progress || { total: 0, merged: 0 };
        const total = Number(prog.total) || 0;
        const merged = Number(prog.merged) || 0;
        const pct = total > 0 ? Math.round((merged / total) * 100) : 0;
        const row = el(doc, 'button', 'of-grp-item');
        row.type = 'button';
        row.dataset.execGroup = g.id;
        const headRow = el(doc, 'div', 'of-grp-top');
        headRow.append(
          el(doc, 'span', `of-prio p${g.priority ?? 2}`, `P${g.priority ?? 2}`),
          el(doc, 'strong', 'of-grp-title', g.title || g.id),
          el(doc, 'span', 'of-chip', g.project || ''),
        );
        const barWrap = el(doc, 'div', 'of-grp-prog');
        const bar = el(doc, 'span', 'of-prog-bar');
        const fill = el(doc, 'span', 'of-prog-fill');
        fill.style.width = `${pct}%`;
        bar.append(fill);
        barWrap.append(bar, el(doc, 'span', 'of-grp-pct', `${merged}/${total} PR (${pct}%)`));
        const bnText = g.bottleneck?.reason_zh
          ? tr('group.bottleneck', { pos: '', reason: getLang() === 'en' ? (localizeBottleneckReason(g.bottleneck) || unifyStatusTerms(g.bottleneck.reason_zh)) : unifyStatusTerms(g.bottleneck.reason_zh) })
          : unifyStatusTerms(g.bottleneck_summary || '目前進度正常');
        row.append(headRow, barWrap, el(doc, 'span', 'of-grp-bn' + (g.bottleneck ? ' is-warn' : ''), bnText));
        row.addEventListener('click', () => {
          const found = sim.state.floorplan.rooms.some((r) => r.kind === 'project' && r.projectId === g.project);
          if (found) {
            flyToProjectFromDeck(g.project, g.project);
          } else if (g.bottleneck?.task_id && typeof state.handlers.onOpenTask === 'function') {
            state.handlers.onOpenTask(g.bottleneck.task_id);
          }
        });
        gList.append(row);
      }
      body.append(gList);
    });

    const loadRooms = sim.state.floorplan.rooms.filter((r) => r.kind !== 'boss' && r.kind !== 'lounge');
    const loadFold = makeFold('load', '科室負荷', `${packLabels[0]} / ${packLabels[1]} / ${packLabels[2]}`, (body) => {
      const loadList = el(doc, 'div', 'of-load-list');
      let maxLoad = 1;
      for (const r of loadRooms) {
        const m = sim.state.roomMetrics[r.id];
        const total = (m?.activeCount || 0) + (m?.queuedCount || 0) + (m?.blockedCount || 0);
        if (total > maxLoad) maxLoad = total;
      }
      for (const r of loadRooms) {
        const m = sim.state.roomMetrics[r.id] || { activeCount: 0, queuedCount: 0, blockedCount: 0 };
        const row = el(doc, 'button', 'of-load-row');
        row.type = 'button';
        row.dataset.loadRoom = r.id;
        row.append(el(doc, 'span', 'of-load-name', roomDisplayLabel(r)));
        const track = el(doc, 'span', 'of-load-track');
        for (const [cls, count] of [['is-work', m.activeCount], ['is-queue', m.queuedCount], ['is-block', m.blockedCount]]) {
          if (count > 0) {
            const seg = el(doc, 'span', `of-load-seg ${cls}`);
            seg.style.width = `${Math.round((count / maxLoad) * 100)}%`;
            track.append(seg);
          }
        }
        row.append(track, el(doc, 'span', 'of-load-nums', `${m.activeCount}/${m.queuedCount}/${m.blockedCount}`));
        row.addEventListener('click', () => flyCameraToRoom(r.id, 1.25));
        loadList.append(row);
      }
      body.append(loadList);
    });

    grid.append(decide.panel, health.panel, groupFold, loadFold);
    scrollWrap.append(grid);

    // Section 3 (pinned at the bottom): 快速開單
    const dispatchForm = el(doc, 'form', 'of-exec-dispatch');
    dispatchForm.dataset.form = 'boss-dispatch';
    dispatchForm.dataset.deckSection = 'dispatch';
    dispatchForm.noValidate = true;
    const dispHead = el(doc, 'div', 'of-exec-disp-head');
    const dLabel = el(doc, 'span', 'of-exec-disp-label');
    dLabel.append(makeIcon(doc, 'bolt', 13), el(doc, 'span', null, tr('office.panels.quick_create', null, '快速開單')));
    dispHead.append(dLabel);

    const catalog = buildProjectCatalog(state.tasks, state.options);
    if (catalog.length === 0) catalog.push({ id: 'general', label: 'general' });
    const initialProj = catalog.some((p) => p.id === bossDispatchDraft.project)
      ? bossDispatchDraft.project
      : catalog[0].id;
    bossDispatchDraft.project = initialProj;

    const pSel = createOfficeSelect({
      id: 'of-boss-dispatch-project',
      name: 'project',
      ariaLabel: tr('filter.project'),
      options: catalog.map((p) => ({
        value: p.id,
        label: p.label && p.label !== p.id ? `${p.label} (${p.id})` : p.id,
      })),
      value: initialProj,
      compact: true,
      dropUp: true,
      className: 'of-cselect-proj',
      dataset: { selectField: 'project' },
      doc,
      manager: selectManager,
      onChange(val) {
        bossDispatchDraft.project = val;
      },
    });

    const prioSel = createOfficeSelect({
      id: 'of-boss-dispatch-priority',
      name: 'priority',
      ariaLabel: tr('filter.priority'),
      options: [
        { value: '0', label: tr('priority.0') },
        { value: '1', label: tr('priority.1') },
        { value: '2', label: tr('priority.2') },
        { value: '3', label: tr('priority.3') },
      ],
      value: bossDispatchDraft.priority || '1',
      compact: true,
      dropUp: true,
      className: 'of-cselect-prio',
      dataset: { selectField: 'priority' },
      doc,
      manager: selectManager,
      onChange(val) {
        bossDispatchDraft.priority = val;
      },
    });

    // Destination names come from the active office type, never from the pipeline's default room names
    const specRoomLabel = getRoomPackMeta(activePack, { kind: 'dept', wing: 'top_left', stageKey: 'spec' }).label;
    const podRoomLabel = getRoomPackMeta(activePack, { kind: 'project' }).label;
    const destSel = createOfficeSelect({
      id: 'of-boss-dispatch-stage',
      name: 'stage',
      ariaLabel: tr('office.panels.dest_aria'),
      options: [
        { value: 'spec', label: tr('office.panels.dest_spec', { room: specRoomLabel }) },
        { value: 'dev', label: tr('office.panels.dest_dev', { room: podRoomLabel }) },
      ],
      value: bossDispatchDraft.stage || 'spec',
      compact: true,
      dropUp: true,
      className: 'of-cselect-stage',
      dataset: { selectField: 'stage' },
      doc,
      manager: selectManager,
      onChange(val) {
        bossDispatchDraft.stage = val;
      },
    });

    const dispSelects = el(doc, 'div', 'of-exec-disp-selects');
    dispSelects.append(pSel.el, prioSel.el, destSel.el);

    const titleInp = el(doc, 'input', 'of-input of-input-grow');
    titleInp.name = 'title';
    titleInp.dataset.role = 'boss-dispatch-title';
    titleInp.type = 'text';
    titleInp.maxLength = 120;
    titleInp.value = bossDispatchDraft.title || '';
    titleInp.placeholder = tr('office.panels.title_ph');
    titleInp.setAttribute('aria-label', tr('office.panels.title_aria'));

    const sendBtn = el(doc, 'button', 'of-btn of-btn-gold', tr('office.panels.sign_dispatch'));
    sendBtn.type = 'submit';
    sendBtn.disabled = isDemo;

    const dispInputRow = el(doc, 'div', 'of-exec-disp-input');
    dispInputRow.append(titleInp, sendBtn);
    const dispErr = el(doc, 'p', 'of-bot-dlg-err', '');
    dispErr.dataset.role = 'boss-dispatch-error';
    dispErr.setAttribute('role', 'alert');
    dispErr.hidden = true;
    titleInp.addEventListener('input', () => {
      bossDispatchDraft.title = titleInp.value;
      dispErr.hidden = true;
    });

    dispatchForm.append(dispHead, dispSelects, dispInputRow, dispErr);
    dispatchForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (isDemo) return;
      const rawTitle = titleInp.value;
      const title = rawTitle.trim();
      const project = pSel.getValue().trim();
      const priority = Number(prioSel.getValue());
      const stage = destSel.getValue() || 'spec';
      if (!title || !project) {
        dispErr.textContent = tr('office.panels.err_title_req');
        dispErr.hidden = false;
        titleInp.focus({ preventScroll: true });
        return;
      }
      sendBtn.disabled = true;
      // Clear draft & input BEFORE awaiting onDispatch because onDispatch triggers refresh()/redraw before resolving (H5).
      bossDispatchDraft.title = '';
      titleInp.value = '';
      try {
        audio.unlock();
        audio.playSfx('stamp');
        if (typeof state.handlers.onDispatch === 'function') {
          const res = await state.handlers.onDispatch({ project, title, priority, stage });
          if (res && res.ok === false) {
            throw new Error(res.message || tr('office.panels.err_create'));
          }
        } else {
          triggerInstantDispatchCourier(project, stage, title, priority, null);
        }
        sim.celebrateBossSuccess();
        // The deck stays open after a sign-off: the next order is one line away
        showFloorToast(tr('office.panels.toast_dispatched', { title }));
      } catch (err) {
        if (!bossDispatchDraft.title) bossDispatchDraft.title = rawTitle;
        const liveInp = titleInp.isConnected !== false ? titleInp : bossHudEl.querySelector('.of-exec-dispatch input');
        if (liveInp && !liveInp.value) liveInp.value = rawTitle;
        const liveErr = dispErr.isConnected !== false ? dispErr : bossHudEl.querySelector('[data-role="boss-dispatch-error"]');
        if (liveErr) {
          liveErr.textContent = err?.message || tr('office.panels.err_create');
          liveErr.hidden = false;
        }
      } finally {
        if (sendBtn.isConnected !== false) sendBtn.disabled = false;
      }
    });

    bossHudEl.append(head, tabBar, kpiStrip, scrollWrap, dispatchForm);
    renderApprovals();
    syncDecisionCounters();
    renderDeckAsks();
    grid.scrollTop = keepScrollTop;
    if (restoreHudDetails) restoreHudDetails(bossHudEl);
    if (savedHudFocus) restoreFocusTarget(bossHudEl, savedHudFocus);
  }
}
