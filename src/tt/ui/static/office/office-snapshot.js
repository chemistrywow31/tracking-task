// Office World (?view=office): the read-only inspection snapshot the real-browser E2E and diagnostics read
// through root.getOfficeViewSnapshot(). It only reads: nothing in the office depends on it.

import { t as tr } from '../i18n.js';
import {
  worldToScreen,
} from './office-camera.js';
import {
  getCounterLabels,
} from './office-packs.js';

export function installOfficeViewSnapshot(ctx) {
  const {
    state, decisionsState, botDialogueDrafts, blockedAsksState, deckFoldOpen, sim, scenePlan, renderer, camera,
    seatCam, getCurrentOfficePack, currentAskSplit, getActiveCompanySign, getActiveLoungeTv, resolveRenderTheme, root,
    ytScreenEl, tickerBtn, roomCard, officeCommandVerbs, roomDisplayLabel, sidePanelWidth, resolveEAction,
    pendingOwnerDecisions, decisionSummaryText, computeLoungeTvScreenBox,
  } = ctx;

  // Expose read-only inspection helper for real-browser E2E & diagnostics
  root.getOfficeViewSnapshot = () => {
    const rooms = sim.state.floorplan.rooms.map((r) => {
      const scr = worldToScreen(camera, r.cx, r.cy);
      const m = sim.state.roomMetrics[r.id];
      return {
        id: r.id,
        kind: r.kind,
        projectId: r.projectId,
        bayRow: r.bayRow ?? null,
        bayCol: r.bayCol ?? null,
        label: roomDisplayLabel(r),
        cx: r.cx,
        cy: r.cy,
        screenX: scr.x,
        screenY: scr.y,
        activeCount: m?.activeCount || 0,
        queuedCount: m?.queuedCount || 0,
        blockedCount: m?.blockedCount || 0,
      };
    });
    const bossScr = worldToScreen(camera, sim.state.boss.x, sim.state.boss.y);
    const stations = (sim.state.floorplan.interactiveStations || []).map((st) => {
      const sp = st.seatPoint || { wx: st.wx, wy: st.wy };
      const scr = worldToScreen(camera, sp.wx, sp.wy);
      return {
        id: st.id,
        kind: st.kind || st.interactType || '',
        label: st.label || '',
        wx: sp.wx,
        wy: sp.wy,
        screenX: scr.x,
        screenY: scr.y,
      };
    });
    return {
      // What the last frame drew in screen space and on the in-scene screens (zoom tier, beacons, war display counts,
      // review whiteboard entries), plus the drawer tab a beacon click lands on
      frame: renderer.getFrameTelemetry(),
      drawer: { roomId: state.drawerRoomId || '', tab: state.drawerRoomId ? state.drawerTab : '' },
      worldW: sim.state.floorplan.worldW,
      worldH: sim.state.floorplan.worldH,
      floorIndex: Number(sim.state.floorplan.floorIndex) || 0,
      totalFloors: Number(sim.state.floorplan.totalFloors) || 1,
      allProjectCount: Number(sim.state.floorplan.allProjectCount) || 0,
      projectPods: (sim.state.floorplan.projectPods || []).map((p) => ({
        projectId: p.projectId,
        facing: p.facing,
        podStyle: p.podStyle,
        hasFg: Boolean(p.hasFg),
        empty: Boolean(p.empty),
        isPrimary: Boolean(p.isPrimary),
        podRect: p.podRect ? { ...p.podRect } : null,
        seatPoint: p.seatPoint,
        entryPoint: p.entryPoint,
        counterRect: p.counterRect,
      })),
      rooms: (sim.state.floorplan.rooms || []).map((r) => ({
        id: r.id,
        kind: r.kind,
        projectId: r.projectId || null,
        entryPoint: r.entryPoint || null,
      })),
      roomMetrics: Object.fromEntries(
        Object.entries(sim.state.roomMetrics || {}).map(([k, v]) => [
          k,
          {
            activeCount: Number(v?.activeCount) || 0,
            liveCount: Number(v?.liveCount) || 0,
            queuedCount: Number(v?.queuedCount) || 0,
            blockedCount: Number(v?.blockedCount) || 0,
            doneCount: Number(v?.doneCount) || 0,
          },
        ]),
      ),
      dioramaMeta: sim.state.floorplan.dioramaMeta || null,
      smokingDoorOpen: sim.state.smokingDoorOpen ?? sim.state.boothDoorOpen ?? 0,
      doorOpen: sim.state.doorOpen ? { ...sim.state.doorOpen } : null,
      officeType: getCurrentOfficePack().id,
      activePackName: getCurrentOfficePack().name,
      availablePacks: state.officePacks.map((p) => p.id),
      counterLabels: getCounterLabels(getCurrentOfficePack()),
      nearbyBot: sim.state.nearbyBot ? { ...sim.state.nearbyBot } : null,
      botDialogueOpen: Boolean(state.botDialogueTarget),
      divergenceOpen: Boolean(state.divergenceOpen),
      showWalkways: state.showWalkways,
      cameraZoom: Number(camera.zoom.toFixed(3)),
      boss: {
        x: sim.state.boss.x,
        y: sim.state.boss.y,
        screenX: bossScr.x,
        screenY: bossScr.y,
        roomId: sim.state.boss.roomId,
        nearRoomId: sim.state.boss.nearRoomId,
        inBossSuite: sim.state.boss.inBossSuite,
        hasMoved: state.bossHasMoved,
        pose: sim.state.boss.pose,
        activity: sim.state.boss.activity || '',
        facing: sim.state.boss.facing,
        seatEmotion: sim.state.boss.seatEmotion || 'rock',
        inChair: Boolean(sim.state.boss.inChair),
        interactPhase: sim.state.boss.interactPhase || 'NONE',
        interactStationId: sim.state.boss.interactStationId || null,
        characterId: sim.state.boss.avatar?.characterId || '',
        pathLen: sim.state.boss.path.length,
      },
      occupiedSeatCount: sim.state.occupiedSeatKeys ? sim.state.occupiedSeatKeys.size : 0,
      decoupledSeatCount: Array.isArray(sim.state.floorplan.decoupledSeats) ? sim.state.floorplan.decoupledSeats.length : 0,
      dispatcherLabel: sim.state.dispatcherLabel || tr('office.dispatcher_default'),
      dispatcherActive: Boolean(sim.state.dispatcherActive),
      // Which live source the NPCs are following right now (see isTaskLiveNow in office-sim.js)
      sense: {
        fresh: Boolean(sim.state.senseFresh),
        stale: Boolean(sim.state.senseStale),
        quiet: Boolean(sim.state.senseQuiet),
        commanderBots: (sim.state.commanderBots || []).map((b) => b.name),
        sreBots: (sim.state.sreBots || []).map((b) => b.name),
      },
      agentCharacters: { ...(state.prefs.agent_characters || {}) },
      agents: sim.state.agents.map((a) => ({
        id: a.id,
        label: a.label,
        role: a.role || '',
        roleSubtitle: a.roleSubtitle || '',
        stageKey: a.stageKey || '',
        homeRoomId: a.homeRoomId,
        approvalCount: a.approvalCount || 0,
        x: Math.round(a.x),
        y: Math.round(a.y),
        characterId: a.avatar?.characterId || '',
        pose: a.pose,
        mode: a.mode || '',
        activity: a.activity || '',
        activityLabel: a.activityLabel || '',
        taskId: a.taskId || '',
        taskTitle: a.taskTitle || '',
        facing: a.facing,
        seatEmotion: a.seatEmotion || 'rock',
        inChair: Boolean(a.inChair),
        speechBubble: typeof a.speechBubble === 'object' ? (a.speechBubble?.text || '') : (a.speechBubble || ''),
      })),
      couriers: sim.state.couriers.map((c) => ({
        id: c.id,
        x: Math.round(c.x),
        y: Math.round(c.y),
        phase: c.phase,
        pose: c.pose,
        carrying: Boolean(c.carrying),
        targetRoomId: c.phase === 'idle' ? '' : (c.targetRoomId || ''),
        taskId: c.phase === 'idle' ? '' : (c.taskId || ''),
        speechBubble: typeof c.speechBubble === 'object' ? (c.speechBubble?.text || '') : (c.speechBubble || ''),
      })),
      stations,
      eAction: resolveEAction().type,
      bossHud: {
        open: state.bossHudOpen,
        autoOpened: state.bossHudOpen && state.bossHudAutoOpened,
        pendingDecisions: pendingOwnerDecisions(),
        dock: state.bossHudOpen ? 'right' : null,
        tab: state.bossHudTab,
        decisionsCount: decisionsState.totalAll ?? decisionsState.total,
        decisionsShown: decisionsState.decisions.length,
        decisionsSummary: decisionSummaryText(),
        decisionsAvailable: decisionsState.available,
        fold: { ...deckFoldOpen },
      },
      blockedAsks: {
        loaded: blockedAsksState.loaded,
        runnerAvailable: blockedAsksState.runnerAvailable,
        ids: blockedAsksState.asks.map((a) => a.ask_id),
        cards: currentAskSplit().cards.map((a) => a.ask_id),
        answeredRecent: blockedAsksState.answered,
      },
      statusPopover: {
        visible: !roomCard.hidden && roomCard.style.visibility !== 'hidden',
        anchor: roomCard.dataset.anchor || 'none',
        roomId: roomCard.dataset.roomId || '',
        agentId: roomCard.dataset.agentId || '',
        placement: roomCard.dataset.placement || '',
        covered: state.cardCovered,
        x: Number(roomCard.dataset.posX) || 0,
        y: Number(roomCard.dataset.posY) || 0,
      },
      selectedAgentId: state.selectedAgentId || '',
      pendingTalk: state.pendingTalk ? { agentId: state.pendingTalk.agentId } : null,
      botDialogueDrafts: botDialogueDrafts.size,
      minimapOpen: Boolean(state.minimapOpen),
      scene: { restored: Boolean(scenePlan.restore), bossStanding: state.sceneBossStanding, focusProject: state.lastFocusProject || '' },
      commandVerbs: officeCommandVerbs().map((v) => v.label),
      sidePanelWidth: sidePanelWidth(),
      seatCamera: {
        phase: seatCam.phase,
        released: seatCam.released,
        anchorX: seatCam.pose ? seatCam.pose.anchorX : null,
        targetZoom: camera.targetZoom,
        saved: seatCam.saved ? { ...seatCam.saved } : null,
      },
      camera: {
        x: camera.x,
        y: camera.y,
        zoom: camera.zoom,
        followBoss: camera.followBoss,
        viewW: state.stageCssW,
        viewH: state.stageCssH,
      },
      demoMode: sim.state.demoMode,
      demoStep: sim.state.demoStep,
      demoCaption: sim.state.demoCaption,
      lightingMode: state.lightingMode,
      renderTheme: resolveRenderTheme(),
      scenePopoverOpen: state.scenePopoverOpen,
      hotkeysOpen: state.hotkeysOpen,
      ticker: { visible: !tickerBtn.hidden, events: sim.state.recentLogs.length },
      companySign: getActiveCompanySign(),
      loungeTv: getActiveLoungeTv(),
      theaterOpen: state.theaterLightboxOpen,
      loungeTvOverlay: {
        visible: !ytScreenEl.hidden,
        hasIframe: Boolean(state.ytIframeEl && state.ytIframeEl.isConnected),
        src: state.ytIframeEl ? state.ytIframeEl.src : '',
        expectedBox: computeLoungeTvScreenBox(),
      },
      activeCouriers: sim.state.couriers.filter((c) => c.phase !== 'idle').length,
      particles: sim.state.particles.length,
      rooms,
    };
  };
}
