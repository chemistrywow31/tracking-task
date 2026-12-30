// Office World (?view=office): pointer, wheel, minimap and keyboard input handlers. office-view.js binds them
// when the controller boots and unbinds them when it is disposed.
// Feature module of office-view.js: createOfficeInput(ctx) is built once per controller and closes over ctx.

import { t as tr } from '../i18n.js';
import {
  clampCameraTarget,
  wheelZoomFactor,
  zoomCameraAt,
  panCameraBy,
  fitWorldCamera,
  minimapPointToWorld,
} from './office-camera.js';
import {
  DRAG_THRESHOLD_PX,
  MINIMAP_W,
  MINIMAP_H,
  resolveMovementKey,
  isTypingTarget,
  extractUnmetParents,
  STATUS_DOCK,
  resolveStatusDockRect,
} from './office-chrome-defs.js';

export function createOfficeInput(ctx) {
  const {
    state, container, doc, win, selectManager, sim, renderer, camera, audio, closeScenePopover, stageCanvas,
    ytMiniChangeBtn, switchOfficeFloor, signBtn, tvBtn, sceneBtn, roomCard, minimapCanvas, bossHudEl, signPopEl,
    tvPopEl, scenePopEl, divergencePopEl, toggleMinimap, setHotkeysOpen, syncOverlayVisibility, zoomByFactor,
    flyCameraToRoom, roomDisplayLabel, findRoomHoldingTaskId, startLoop, stopLoop,
  } = ctx;

  // Owned by sibling modules. The modules call each other in cycles, so these are bound by link() once all exist.
  let closeCustomizerPopover, closeSignPopover, closeTvPopover, closeTheaterLightbox, openSignPopover, openTvPopover,
    updateZoomReadout, performEAction, currentTalkTarget, selectAgent, clearAgentSelection, updateRoomCard,
    closeBotDialogue, cancelPendingTalk, requestBotTalk, openRoomDrawer, closeRoomDrawer, closeBossHud, toggleBossHud,
    openDivergenceMeter, closeDivergenceMeter;

  // Interactive UI state
  let hoverRoomId = null;
  let hoverAgentId = null;
  let hoverLoungeTv = false;
  let hoverCompanySign = false;
  let hoverElevator = false;
  let hoverDivergenceMeter = false;
  let mouseStageX = 0;
  let mouseStageY = 0;
  let mouseInsideStage = false;
  let isDraggingStage = false;
  let pointerOverCard = false;
  let beaconClickGuardUntilMs = 0;
  const heldKeys = new Set();
  let pointerState = null;
  let minimapDragging = false;
  let cardPressed = false; // a press on the card is in flight: its buttons are not rebuilt underneath it

  // State this module owns and its siblings also use, published on the shared state object
  Object.defineProperties(state, {
    hoverRoomId: { get: () => hoverRoomId },
    hoverAgentId: { get: () => hoverAgentId },
    hoverLoungeTv: { get: () => hoverLoungeTv },
    hoverCompanySign: { get: () => hoverCompanySign },
    hoverElevator: { get: () => hoverElevator },
    hoverDivergenceMeter: { get: () => hoverDivergenceMeter },
    mouseInsideStage: { get: () => mouseInsideStage },
    isDraggingStage: { get: () => isDraggingStage },
    pointerOverCard: { get: () => pointerOverCard },
    minimapDragging: { get: () => minimapDragging },
    cardPressed: { get: () => cardPressed },
  });

  // Public surface first: every function below is a hoisted declaration
  return {
    link() {
      ({
        closeCustomizerPopover, closeSignPopover, closeTvPopover, closeTheaterLightbox, openSignPopover,
        openTvPopover, updateZoomReadout, performEAction, currentTalkTarget, selectAgent, clearAgentSelection,
        updateRoomCard, closeBotDialogue, cancelPendingTalk, requestBotTalk, openRoomDrawer, closeRoomDrawer,
        closeBossHud, toggleBossHud, openDivergenceMeter, closeDivergenceMeter,
      } = ctx);
    },
    api: {
      onStagePointerDown, onStagePointerMove, onStagePointerUp, onStageDblClick, onStagePointerLeave,
      onCardPointerEnter, onCardPointerLeave, onCardPointerDown, onCardPointerUp, onStageWheel, onMinimapPointerDown,
      onMinimapPointerMove, onMinimapPointerUp, clearHeldBossKeys, onKeyDown, onKeyUp, onDocPointerDown,
      onHotkeysKeyCapture, onVisibilityChange,
    },
  };

  // ---------------- Pointer, Wheel, Minimap & Keyboard Input Handlers

  function canvasLocalCoords(canvas, ev) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: ev.clientX - rect.left,
      y: ev.clientY - rect.top,
    };
  }

  function onStagePointerDown(ev) {
    if (ev.button !== 0 && ev.button !== 1) return;
    audio.unlock();
    selectManager.closeActive({ restoreFocus: false });
    if (typeof stageCanvas.focus === 'function') {
      try { stageCanvas.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
    if (ev.button === 1) ev.preventDefault();
    const pt = canvasLocalCoords(stageCanvas, ev);
    mouseStageX = pt.x;
    mouseStageY = pt.y;
    mouseInsideStage = true;
    pointerState = {
      pointerId: ev.pointerId,
      button: ev.button,
      startX: pt.x,
      startY: pt.y,
      lastX: pt.x,
      lastY: pt.y,
      dragged: ev.button === 1,
    };
    if (ev.button === 1) {
      isDraggingStage = true;
      updateRoomCard(true);
    }
    if (typeof stageCanvas.setPointerCapture === 'function') {
      try { stageCanvas.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
    }
  }

  function onStagePointerMove(ev) {
    const pt = canvasLocalCoords(stageCanvas, ev);
    mouseStageX = pt.x;
    mouseStageY = pt.y;
    mouseInsideStage = true;
    if (pointerState && pointerState.pointerId === ev.pointerId) {
      const totalDist = Math.hypot(pt.x - pointerState.startX, pt.y - pointerState.startY);
      if (pointerState.button === 1 || totalDist > DRAG_THRESHOLD_PX) {
        if (!pointerState.dragged) {
          pointerState.dragged = true;
          isDraggingStage = true;
          hoverRoomId = null;
          hoverAgentId = null;
          stageCanvas.classList.add('is-dragging');
          updateRoomCard(true);
        }
        panCameraBy(camera, pt.x - pointerState.lastX, pt.y - pointerState.lastY);
        updateZoomReadout();
      }
      pointerState.lastX = pt.x;
      pointerState.lastY = pt.y;
      return;
    }

    // Screen-space beacons sit above the world: over one, the cursor is a pointer and nothing underneath hovers
    if (renderer.hitTestBeacon(pt.x, pt.y)) {
      if (hoverRoomId !== null || hoverAgentId !== null || hoverLoungeTv || hoverCompanySign || hoverElevator || hoverDivergenceMeter) {
        hoverRoomId = null;
        hoverAgentId = null;
        hoverLoungeTv = false;
        hoverCompanySign = false;
        hoverElevator = false;
        hoverDivergenceMeter = false;
        updateRoomCard(true);
      }
      stageCanvas.style.cursor = 'pointer';
      return;
    }

    const hit = renderer.hitTestWorld(sim.state, camera, pt.x, pt.y, state.stageCssW, state.stageCssH);
    const nextHoverTv = hit.kind === 'lounge_tv';
    const nextHoverSign = hit.kind === 'company_sign';
    const nextHoverElev = hit.kind === 'elevator';
    const nextHoverMeter = hit.kind === 'divergence_meter';
    let nextAgentId = hit.agent ? hit.agent.id : null;
    let nextHover = (nextHoverTv || nextHoverSign || nextHoverElev) ? null : (hit.room ? hit.room.id : null);
    if (!nextHover && !nextHoverTv && !nextHoverSign && !nextHoverElev && hit.agent) {
      nextHover = (hit.agent.mode === 'lounge' || hit.agent.mode === 'to_lounge')
        ? 'lounge'
        : (hit.agent.homeRoomId || null);
    }
    stageCanvas.style.cursor = (nextHoverTv || nextHoverSign || nextHoverElev || nextHoverMeter || hit.stackKind || hit.room || hit.agent) ? 'pointer' : 'grab';
    // The corner the status card docks in: a hover preview already showing stays as it is while the pointer travels
    // to its buttons, and no new preview starts from underneath where the card would appear.
    if (pointInDockZone(pt.x, pt.y)) {
      if (state.cardMode === 'hover') return;
      nextHover = null;
      nextAgentId = null;
    }
    if (
      nextHover !== hoverRoomId ||
      nextAgentId !== hoverAgentId ||
      nextHoverTv !== hoverLoungeTv ||
      nextHoverSign !== hoverCompanySign ||
      nextHoverElev !== hoverElevator ||
      nextHoverMeter !== hoverDivergenceMeter
    ) {
      hoverRoomId = nextHover;
      hoverAgentId = nextAgentId;
      hoverLoungeTv = nextHoverTv;
      hoverCompanySign = nextHoverSign;
      hoverElevator = nextHoverElev;
      hoverDivergenceMeter = nextHoverMeter;
      updateRoomCard(true);
    }
  }

  function pointInDockZone(x, y) {
    const dock = resolveStatusDockRect(state.stageCssW, state.stageCssH, STATUS_DOCK.maxHeight);
    return x >= dock.x - 8 && x <= dock.x + dock.w + 8 && y >= dock.y - 8 && y <= dock.y + dock.h + 8;
  }

  function onStagePointerUp(ev) {
    if (!pointerState || pointerState.pointerId !== ev.pointerId) return;
    const wasDrag = pointerState.dragged;
    const button = pointerState.button;
    pointerState = null;
    isDraggingStage = false;
    stageCanvas.classList.remove('is-dragging');
    if (typeof stageCanvas.releasePointerCapture === 'function') {
      try { stageCanvas.releasePointerCapture(ev.pointerId); } catch { /* ignore */ }
    }

    const pt = canvasLocalCoords(stageCanvas, ev);
    mouseStageX = pt.x;
    mouseStageY = pt.y;
    if (button !== 0 || wasDrag) {
      updateRoomCard(true);
      return;
    }
    // The camera flight a beacon click starts moves the world under the cursor: swallow the tail of that gesture
    if (performance.now() < beaconClickGuardUntilMs) return;
    const beacon = renderer.hitTestBeacon(pt.x, pt.y);
    const hit = renderer.hitTestWorld(sim.state, camera, pt.x, pt.y, state.stageCssW, state.stageCssH);

    // Dismiss floating popovers on canvas click
    if (state.customizerOpen || state.signPopoverOpen || state.tvPopoverOpen || state.audioPopoverOpen || state.scenePopoverOpen || state.botDialogueTarget) {
      closeCustomizerPopover({ revert: true });
      closeSignPopover({ revert: true });
      closeTvPopover({ revert: true });
      state.audioPopoverOpen = false;
      state.scenePopoverOpen = false;
      // Any click on the stage puts the briefing away; its draft is kept for the next visit to that Bot
      if (state.botDialogueTarget) closeBotDialogue();
      syncOverlayVisibility();
    }
    // A walk-over in progress only survives a click on the very Bot it is heading for
    if (beacon || !hit.agent || state.pendingTalk?.agentId !== hit.agent.id) cancelPendingTalk();

    // 0a. Screen-space project beacons and off-screen blocked arrows win over anything in the world beneath them:
    //     fly to the project and open its drawer, straight on the blocked tab when something is blocked.
    if (beacon) {
      audio.playSfx('chime');
      beaconClickGuardUntilMs = performance.now() + 350;
      // Drawer first: the flight then centres the project in the stage the drawer leaves visible
      openRoomDrawer(beacon.roomId, beacon.blocked > 0 ? 'blocked' : undefined);
      flyCameraToRoom(beacon.roomId);
      updateRoomCard(true);
      return;
    }

    // 0. Clicking interactive wall fixtures (Cinema TV, Rooftop Signboard, or Glass Scenic Elevator!)
    if (hit.kind === 'lounge_tv') {
      audio.playSfx('chime');
      openTvPopover();
      return;
    }
    if (hit.kind === 'company_sign') {
      audio.playSfx('chime');
      openSignPopover();
      return;
    }
    if (hit.kind === 'divergence_meter') {
      openDivergenceMeter(); // chimes itself, the same way E opens it
      return;
    }
    if (hit.kind === 'elevator') {
      audio.playSfx('chime');
      const total = Math.max(1, sim.state.totalFloors || 1);
      switchOfficeFloor(((sim.state.floorIndex || 0) + 1) % total, { fromElevator: true });
      return;
    }

    // 1. Clicking a Document Stack opens Room Inspector Drawer directly to queued/blocked tab
    //    (and flies camera to the blocking parent room if a blocked stack has an unmet parent!).
    if (hit.stackKind && hit.room) {
      audio.playSfx('paper');
      if (hit.stackKind === 'blocked') {
        const blockedTasks = sim.state.roomMetrics[hit.room.id]?.blockedTasks || [];
        for (const bt of blockedTasks) {
          const parents = extractUnmetParents(bt);
          for (const pid of parents) {
            const parentRoom = findRoomHoldingTaskId(pid);
            if (parentRoom && parentRoom.id !== hit.room.id) {
              openRoomDrawer(hit.room.id, 'blocked');
              flyCameraToRoom(parentRoom.id, 1.25);
              if (state.handlers.onNotice) {
                state.handlers.onNotice(tr('office.panels.dep_flew_parent', { room: roomDisplayLabel(parentRoom) }));
              }
              return;
            }
          }
        }
      }
      openRoomDrawer(hit.room.id, hit.stackKind);
      return;
    }

    // 2. Clicking directly on an interactive lounge station (sofa, coffee bar, nap bed, smoking booth)
    //    or 2F Boss desk makes Boss walk cleanly to its entryPoint and join the activity!
    if (hit.station && !hit.agent) {
      if (hit.room) state.selectedRoomId = hit.room.id;
      state.selectedAgentId = null;
      sim.commandBossToStation(hit.station.id);
      camera.followBoss = true;
      updateRoomCard(true);
      updateZoomReadout(true);
      return;
    }

    // 2b. One click on a character selects it: the docked card shows who it is with 交辦 / 詳情 / 對焦.
    //     The briefing dialogue only opens from 交辦 (or T), never from the click itself.
    if (hit.agent && selectAgent(hit.agent.id)) {
      audio.playSfx('chime');
      return;
    }

    // 3. Clicking a walkable floor/room commands Boss via A*, engages followBoss, and focuses that room!
    if (hit.room) {
      state.selectedRoomId = hit.room.id;
      state.selectedAgentId = null;
      let path = sim.commandBossToWorld(hit.wx, hit.wy);
      if (!path || path.length === 0) {
        path = sim.commandBossToRoom(hit.room.id);
      }
      camera.followBoss = true;
      updateRoomCard(true);
      updateZoomReadout(true);
      return;
    }

    // 4. Clicking a corridor / staircase tile walks Boss via A*
    state.selectedAgentId = null;
    sim.commandBossToWorld(hit.wx, hit.wy);
    camera.followBoss = true;
    updateRoomCard(true);
    updateZoomReadout(true);
  }

  function onStageDblClick(ev) {
    if (performance.now() < beaconClickGuardUntilMs) return;
    const pt = canvasLocalCoords(stageCanvas, ev);
    if (renderer.hitTestBeacon(pt.x, pt.y)) return;
    const hit = renderer.hitTestWorld(sim.state, camera, pt.x, pt.y, state.stageCssW, state.stageCssH);
    if (hit.room) {
      openRoomDrawer(hit.room.id);
    }
  }

  function onStagePointerLeave(ev) {
    mouseInsideStage = false;
    // Sliding from a hovered target onto the docked card: the card keeps that target so its buttons can be pressed
    if (!pointerState && state.cardMode === 'hover' && ev?.relatedTarget && roomCard.contains(ev.relatedTarget)) {
      latchCardTarget();
    }
    if (!pointerState && (hoverRoomId !== null || hoverAgentId !== null || hoverLoungeTv || hoverCompanySign || hoverElevator || hoverDivergenceMeter)) {
      hoverRoomId = null;
      hoverAgentId = null;
      hoverLoungeTv = false;
      hoverCompanySign = false;
      hoverElevator = false;
      hoverDivergenceMeter = false;
      updateRoomCard(true);
    }
  }

  function latchCardTarget() {
    pointerOverCard = true;
    if (!state.cardLatch && state.cardMode === 'hover' && roomCard.dataset.roomId) {
      state.cardLatch = { roomId: roomCard.dataset.roomId, agentId: roomCard.dataset.agentId || null };
    }
  }

  function onCardPointerEnter() {
    latchCardTarget();
  }

  function onCardPointerLeave() {
    pointerOverCard = false;
    state.cardLatch = null;
    cardPressed = false;
    updateRoomCard(true);
  }

  function onCardPointerDown() {
    cardPressed = true;
  }

  function onCardPointerUp() {
    if (!cardPressed) return;
    // Released after the click has been delivered to the button under the pointer
    win.setTimeout(() => {
      cardPressed = false;
    }, 0);
  }

  function onStageWheel(ev) {
    ev.preventDefault();
    const pt = canvasLocalCoords(stageCanvas, ev);
    const factor = wheelZoomFactor(ev.deltaY, { ctrlKey: ev.ctrlKey, deltaMode: ev.deltaMode });
    zoomCameraAt(camera, camera.targetZoom * factor, pt.x, pt.y);
    updateZoomReadout();
  }

  function jumpCameraFromMinimap(ev) {
    const pt = canvasLocalCoords(minimapCanvas, ev);
    const worldPt = minimapPointToWorld(camera, pt.x, pt.y, MINIMAP_W, MINIMAP_H);
    camera.followBoss = false;
    camera.targetX = worldPt.x;
    camera.targetY = worldPt.y;
    clampCameraTarget(camera);
    updateZoomReadout();
  }

  function onMinimapPointerDown(ev) {
    if (ev.button !== 0) return;
    audio.unlock();
    minimapDragging = true;
    if (typeof minimapCanvas.setPointerCapture === 'function') {
      try { minimapCanvas.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
    }
    jumpCameraFromMinimap(ev);
  }

  function onMinimapPointerMove(ev) {
    if (!minimapDragging) return;
    jumpCameraFromMinimap(ev);
  }

  function onMinimapPointerUp(ev) {
    if (!minimapDragging) return;
    minimapDragging = false;
    if (typeof minimapCanvas.releasePointerCapture === 'function') {
      try { minimapCanvas.releasePointerCapture(ev.pointerId); } catch { /* ignore */ }
    }
  }

  function applyHeldBossKeys() {
    const up = heldKeys.has('w') || heldKeys.has('arrowup');
    const down = heldKeys.has('s') || heldKeys.has('arrowdown');
    const left = heldKeys.has('a') || heldKeys.has('arrowleft');
    const right = heldKeys.has('d') || heldKeys.has('arrowright');
    sim.setBossKeys({ up, down, left, right });
    if (up || down || left || right) {
      camera.followBoss = true;
      cancelPendingTalk(); // taking the wheel calls off the walk-over
    }
  }

  function clearHeldBossKeys() {
    if (heldKeys.size === 0) return;
    heldKeys.clear();
    sim.setBossKeys({ up: false, down: false, left: false, right: false });
  }

  function onKeyDown(ev) {
    if (state.disposed || container.hidden) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (doc.querySelector('dialog[open]')) return;

    const k = String(ev.key || '').toLowerCase();
    const moveKey = resolveMovementKey(ev);

    // Active custom dropdown gets first priority on Escape & blocks stage hotkeys while open
    if (selectManager.getActive()) {
      if (k === 'escape') {
        selectManager.closeActive({ restoreFocus: true });
        ev.preventDefault();
      }
      return;
    }

    if (
      ev.target?.closest?.('[data-office-select]') &&
      (['arrowup', 'arrowdown', 'enter', ' ', 'home', 'end'].includes(k) || moveKey === 'arrowup' || moveKey === 'arrowdown')
    ) {
      return;
    }

    // The divergence meter is a modal: Escape closes it, and no stage hotkey or Boss movement reaches the world
    // behind it (Tab / Enter / Space keep working on its own buttons)
    if (state.divergenceOpen) {
      if (k === 'escape' && !ev.isComposing) {
        closeDivergenceMeter();
        syncOverlayVisibility();
        ev.preventDefault();
      }
      return;
    }

    // IME-safe movement: resolve physical WASD / Arrow keys via ev.code BEFORE ev.isComposing
    // whenever focus is NOT inside a text input / modal / open dropdown!
    if (moveKey && !isTypingTarget(ev.target)) {
      audio.unlockSoon();
      if (moveKey.startsWith('arrow')) ev.preventDefault();
      if (!heldKeys.has(moveKey)) {
        heldKeys.add(moveKey);
        applyHeldBossKeys();
      }
      return;
    }

    if (ev.isComposing) return;

    if (k === 'escape' && state.theaterLightboxOpen) {
      closeTheaterLightbox();
      ev.preventDefault();
      return;
    }

    if (k === 'escape' && state.tvPopoverOpen) {
      closeTvPopover({ revert: true });
      syncOverlayVisibility();
      ev.preventDefault();
      return;
    }

    if (k === 'escape' && state.signPopoverOpen) {
      closeSignPopover({ revert: true });
      syncOverlayVisibility();
      ev.preventDefault();
      return;
    }

    if (k === 'escape' && state.botDialogueTarget) {
      closeBotDialogue();
      ev.preventDefault();
      return;
    }

    if (k === 'escape' && state.bossHudOpen && bossHudEl.contains(ev.target)) {
      closeBossHud();
      ev.preventDefault();
      return;
    }

    if (isTypingTarget(ev.target)) return;

    if (k === 'escape') {
      if (state.customizerOpen || state.signPopoverOpen || state.tvPopoverOpen || state.audioPopoverOpen || state.scenePopoverOpen) {
        const sceneWasOpen = state.scenePopoverOpen;
        closeCustomizerPopover({ revert: true });
        closeSignPopover({ revert: true });
        closeTvPopover({ revert: true });
        state.audioPopoverOpen = false;
        state.scenePopoverOpen = false;
        syncOverlayVisibility();
        if (sceneWasOpen && scenePopEl.contains(ev.target) && typeof sceneBtn.focus === 'function') {
          sceneBtn.focus({ preventScroll: true });
        }
        ev.preventDefault();
        return;
      }
      if (state.pendingTalk) {
        cancelPendingTalk();
        updateRoomCard(true);
        ev.preventDefault();
        return;
      }
      if (state.drawerRoomId) {
        closeRoomDrawer();
        ev.preventDefault();
        return;
      }
      if (clearAgentSelection()) {
        ev.preventDefault();
        return;
      }
      if (state.bossHudOpen) {
        closeBossHud();
        ev.preventDefault();
      }
      return;
    }

    if (ev.repeat) return;

    if (k === ' ') {
      ev.preventDefault();
      audio.unlockSoon();
      camera.followBoss = true;
      camera.targetX = sim.state.boss.x;
      camera.targetY = sim.state.boss.y;
      clampCameraTarget(camera);
      updateZoomReadout(true);
      return;
    }

    if (k === 'b') {
      ev.preventDefault();
      audio.unlockSoon();
      toggleBossHud();
      return;
    }

    if (k === 't') {
      // Same target as the card's 交辦 button: the selected character, the hovered one, then the Bot nearby
      const talk = currentTalkTarget();
      if (talk) {
        ev.preventDefault();
        audio.unlockSoon();
        requestBotTalk(talk.bot);
      }
      return;
    }

    if (k === 'e' || (k === 'enter' && !ev.target?.closest?.('button, a'))) {
      ev.preventDefault();
      audio.unlockSoon();
      performEAction();
      return;
    }

    if (k === 'm') {
      ev.preventDefault();
      audio.unlockSoon();
      toggleMinimap();
      return;
    }

    if (k === 'f') {
      ev.preventDefault();
      audio.unlockSoon();
      fitWorldCamera(camera, 0.96);
      updateZoomReadout(true);
      return;
    }

    if (k === '+' || k === '=') {
      ev.preventDefault();
      zoomByFactor(1.16);
      return;
    }

    if (k === '-' || k === '_') {
      ev.preventDefault();
      zoomByFactor(1 / 1.16);
    }
  }

  function onKeyUp(ev) {
    const moveKey = resolveMovementKey(ev);
    const k = String(ev.key || '').toLowerCase();
    let changed = false;
    if (moveKey && heldKeys.delete(moveKey)) changed = true;
    if (k && heldKeys.delete(k)) changed = true;
    if (changed) {
      applyHeldBossKeys();
    }
  }

  function onDocPointerDown(ev) {
    if (state.disposed) return;
    if (state.scenePopoverOpen && !scenePopEl.contains(ev.target) && !sceneBtn.contains(ev.target)) {
      closeScenePopover();
    }
    if (state.signPopoverOpen && !signPopEl.contains(ev.target) && !signBtn.contains(ev.target)) {
      closeSignPopover({ revert: true });
      syncOverlayVisibility();
    }
    if (state.tvPopoverOpen && !tvPopEl.contains(ev.target) && !tvBtn.contains(ev.target) && !ytMiniChangeBtn.contains(ev.target)) {
      closeTvPopover({ revert: true });
      syncOverlayVisibility();
    }
    // Anything pressed outside the meter (the top boards, a page dialog) puts it away; its own backdrop closes on click
    if (state.divergenceOpen && !divergencePopEl.contains(ev.target)) {
      closeDivergenceMeter();
      syncOverlayVisibility();
    }
  }

  function onHotkeysKeyCapture(ev) {
    if (state.disposed || container.hidden || ev.key !== '?') return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.isComposing) return;
    if (doc.querySelector('dialog[open]') || isTypingTarget(ev.target) || selectManager.getActive()) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.repeat) return;
    audio.unlock();
    setHotkeysOpen(!state.hotkeysOpen);
  }

  function onVisibilityChange() {
    if (doc.hidden) {
      clearHeldBossKeys();
      stopLoop();
    } else {
      startLoop();
    }
  }
}
