// Office World (?view=office): what the owner reads and answers on the stage. The ask cards answered in place,
// the docked status card with its action row (plus the demo bar, ticker and zoom readout of the same HUD pass)
// and the walk-up briefing dialogue with its per-Bot drafts.
// Feature module of office-view.js: createOfficeDialogue(ctx) is built once per controller and closes over ctx.

import { getLang, t as tr } from '../i18n.js';
import {
  getStationById,
  DIVERGENCE_METER_INTERACT_PT,
} from './office-layout.js';
import {
  composeAvatar,
} from './office-avatar.js';
import {
  CAMERA_LIMITS,
  clampCameraTarget,
  worldToScreen,
} from './office-camera.js';
import {
  DEMO_STEP_COUNT,
} from './office-sim.js';
import {
  getCounterLabels,
} from './office-packs.js';
import { approvalAge, approvalSource, approvalTarget } from '../live.js';
import {
  formatRelativeZh,
} from '../dashboard.js';
import {
  captureFocusTarget,
  restoreFocusTarget,
} from '../scroll-guard.js';
import {
  readJsonResponse,
  tryReadJsonResponse,
  buildHttpError,
  buildInvalidJsonError,
} from '../http-json.js';
import {
  el,
  makeIcon,
  isTypingTarget,
  buildAgentPortraitEl,
  ELEVATOR_REACH_PX,
  resolveOfficeEAction,
  isBossNearChair,
  isBossNearDivergenceMeter,
  E_CARD_ACTIONS,
  localizeEActionLabel,
  localizeAskSourceLabel,
  localizeAskAnsweredToast as formatAskAnsweredToast,
  localizeAskErrorDetail,
  localizeAskAnswerPayload,
  localizeBotTalkToast as formatBotTalkToast,
  COMMAND_DECK_WIDTH_PX,
  BOT_TALK_REACH_PX,
  STATUS_DOCK,
  resolveStatusDockRect,
  ASK_ANSWER_MAX_CHARS,
  ASK_OPTION_MAX_CHARS,
  DECK_ASK_PREVIEW,
  BLOCKED_ASKS_STALE_MS,
  makeAskRequestId,
  resolveDraftRequestId,
  botTalkSignature,
  askAnswerSignature,
  makeBotTalkRequestId,
  groupAskOptions,
  describeAskPickItems,
  describeAskPicks,
  findMatchingApprovalAsk,
  buildAskAnswerPayload,
  buildAskDisplayModel,
  splitBlockedAsks,
  splitStructuredParagraphs,
  stripRecommendationPrefix,
  asksForProject,
  askSourceLabel,
  formatAskErrorDetail,
  askSignature,
  isApprovalPartial,
  formatDetailRefHint,
  resolveTalkTarget,
  resolveBotTalkPlan,
  BRIEFING_MAX_CHARS,
  flattenBriefing,
} from './office-chrome-defs.js';

export function createOfficeDialogue(ctx) {
  const {
    state, doc, win, deckFoldOpen, selectManager, sim, camera, audio, getCurrentOfficePack, readCsrfToken,
    submitBotTalkRequest, root, stageWrap, showFloorToast, switchOfficeFloor, tickerBtn, commandStrip, demoBar,
    demoBadge, demoText, roomCard, controlsHint, helpBtn, minimapBox, zoomLabel, followBtn, drawerEl, bossHudEl,
    botDialogueEl, syncOverlayVisibility, flyCameraToRoom, roomDisplayLabel, updateTopHudStates,
  } = ctx;

  // Owned by sibling modules. The modules call each other in cycles, so these are bound by link() once all exist.
  let closeCustomizerPopover, closeSignPopover, closeTvPopover, openRoomDrawer, renderRoomDrawer, toggleBossHud,
    renderBossHud, openDivergenceMeter, closeDivergenceMeter;

  let botDialogueTarget = null;
  let botDialoguePriority = 1;
  let botDialogueSubmitting = false;
  // Unsent briefing text per Bot, kept in memory only: closing the dialogue and coming back restores it
  const botDialogueDrafts = new Map();
  // Request id of the last briefing sent per Bot, kept until that briefing succeeds (see resolveDraftRequestId).
  // Apart from botDialogueDrafts on purpose: that entry is rewritten on every keystroke.
  const botTalkRequestSlots = new Map();
  let botDialogueAutoGrow = null;
  // PR-3F blocked asks: what waits on the owner, answered in place. Picked options and typed text live here, not
  // in the DOM, so a host refresh that rebuilds the deck or the drawer loses neither.
  const blockedAsksState = { loaded: false, loading: false, runnerAvailable: false, asks: [], answered: 0, sourceIssues: [] };
  let blockedAsksReqSeq = 0;
  let blockedAsksLoadedAt = 0;
  let approvalFilter = '';
  let approvalSignature = '';
  let approvalDiagOpen = false;
  let pendingApprovalFocusId = '';
  const askDrafts = new Map(); // ask_id -> { text, picks, submitting, error, open, detailOpen, techOpen }
  // A clicked character stays the status card's target until something else is picked, the floor is clicked or Esc
  let selectedAgentId = null;
  let cardLatch = null;
  // { agentId, startedMs, moved }: the Boss is walking over to brief this Bot and the dialogue opens on arrival
  let pendingTalk = null;
  let cachedMinimapW = 240;
  let cachedMinimapH = 186;
  let cachedDrawerW = 380;
  let cachedHudW = COMMAND_DECK_WIDTH_PX;
  let cachedObstacles = [];
  let cardMode = 'none'; // 'none' | 'hover' | 'select' | 'boss'
  let cardMeasuredW = STATUS_DOCK.width;
  let cardMeasuredH = 132;
  let cardCovered = false;
  let lastCardSig = '';
  let lastTickerSig = '';
  let lastDemoSig = '';
  let lastZoomSig = '';
  let lastTelemetrySig = '';

  // State this module owns and its siblings also use, published on the shared state object
  Object.defineProperties(state, {
    botDialogueTarget: { get: () => botDialogueTarget },
    selectedAgentId: { get: () => selectedAgentId, set: (v) => { selectedAgentId = v; } },
    cardLatch: { get: () => cardLatch, set: (v) => { cardLatch = v; } },
    pendingTalk: { get: () => pendingTalk },
    cachedObstacles: { get: () => cachedObstacles },
    cardMode: { get: () => cardMode },
    cardMeasuredW: { get: () => cardMeasuredW, set: (v) => { cardMeasuredW = v; } },
    cardMeasuredH: { get: () => cardMeasuredH, set: (v) => { cardMeasuredH = v; } },
    cardCovered: { get: () => cardCovered },
  });

  // Public surface first: every function below is a hoisted declaration
  return {
    link() {
      ({
        closeCustomizerPopover, closeSignPopover, closeTvPopover, openRoomDrawer, renderRoomDrawer, toggleBossHud,
        renderBossHud, openDivergenceMeter, closeDivergenceMeter,
      } = ctx);
    },
    api: {
      approvals, acceptApprovals, renderApprovals, syncApprovalBubbles,
      botDialogueDrafts, blockedAsksState, fetchBlockedAsks, ensureBlockedAsksFresh, currentAskSplit, renderDeckAsks,
      renderDrawerAsks, buildTaskReplyControls, updateDemoBar, updateTicker, updateZoomReadout, sidePanelWidth,
      refreshStageLayoutCache, resolveEAction, performEAction, seatBossAtDesk, currentTalkTarget, positionRoomCard,
      selectAgent, clearAgentSelection, updateRoomCard, updateTelemetryAttrs, positionBotDialogue, closeBotDialogue,
      openBotDialogue, cancelPendingTalk, requestBotTalk, stepPendingTalk, refreshDialogueLocale,
    },
  };

  function refreshDialogueLocale() {
    lastCardSig = '';
    lastDemoSig = '';
    approvalSignature = '';
    for (const draft of askDrafts.values()) draft.forceRepaint = true;
    const filters = bossHudEl.querySelector('[data-role="approval-filters"]');
    if (filters) filters.dataset.sourcesSig = '';
    const diag = bossHudEl.querySelector('[data-role="approval-diagnostics"]');
    if (diag) diag.dataset.diagSig = '';
    updateDemoBar(true);
    updateRoomCard(true);
    if (botDialogueTarget) renderBotDialogue();
    refreshAskSurfaces();
  }

  // ---------------- PR-3F blocked asks: load, draw and answer the questions that wait on the owner

  async function loadBlockedAsksData(refresh) {
    if (typeof state.handlers.onLoadBlockedAsks === 'function') {
      return state.handlers.onLoadBlockedAsks({ refresh });
    }
    if (typeof win.fetch !== 'function') return null;
    const resp = await win.fetch(`/api/office/blocked-asks${refresh ? '?refresh=1' : ''}`, {
      headers: { Accept: 'application/json' },
    });
    return tryReadJsonResponse(resp);
  }

  // Never awaited by a render: the deck and the drawer paint first and take the asks when they arrive
  async function fetchBlockedAsks({ refresh = false } = {}) {
    if (state.handlers.approvalFeed) return state.handlers.approvalFeed.refresh({ refresh });
    const seq = (blockedAsksReqSeq += 1);
    blockedAsksState.loading = true;
    let data = null;
    try {
      data = await loadBlockedAsksData(refresh);
    } catch {
      data = null;
    }
    if (seq !== blockedAsksReqSeq || state.disposed) return;
    blockedAsksState.loading = false;
    acceptApprovals(data);
  }

  function acceptApprovals(data) {
    if (state.disposed) return;
    if (data && typeof data === 'object' && Array.isArray(data.asks)) {
      blockedAsksState.asks = data.asks.filter((a) => a && typeof a.ask_id === 'string');
      blockedAsksState.runnerAvailable = data.runner_available === true;
      blockedAsksState.answered = Number(data.answered_recent) || 0;
      blockedAsksState.loaded = true;
      blockedAsksLoadedAt = Date.now();
      blockedAsksState.now = data.now;
      blockedAsksState.stale = data.stale;
      blockedAsksState.sourceIssues = Array.isArray(data.source_issues) ? data.source_issues : [];
      blockedAsksState.partial = isApprovalPartial(data);
      const sig = JSON.stringify([data.asks, data.stale, blockedAsksState.partial, blockedAsksState.sourceIssues]);
      if (sig === approvalSignature) return;
      approvalSignature = sig;
      const ids = new Set(data.asks.map(a => a.ask_id));
      const askById = new Map(data.asks.map((a) => [a.ask_id, a]));
      for (const [id, draft] of askDrafts.entries()) {
        if (!ids.has(id)) {
          askDrafts.delete(id);
          continue;
        }
        // Clear picks when the underlying card identity or revision changes (even if option labels match),
        // and drop any picked label that no longer exists in the updated option list.
        const nextAsk = askById.get(id);
        if (nextAsk) {
          const nextCardKey = `${nextAsk.card_id || ''}:${nextAsk.card_rev ?? ''}`;
          if (draft.cardKey !== undefined && draft.cardKey !== nextCardKey) {
            draft.picks = {};
            draft.request = null;
            draft.forceRepaint = true;
          }
          draft.cardKey = nextCardKey;
          if (draft?.picks) {
            const validByGroup = new Map(
              groupAskOptions(nextAsk.options).map((g) => [String(g.key), new Set(g.options.map((o) => o.label))]),
            );
            for (const [gKey, pickedVal] of Object.entries(draft.picks)) {
              const labels = validByGroup.get(String(gKey));
              if (!labels || typeof pickedVal !== 'string' || !labels.has(pickedVal)) {
                delete draft.picks[gKey];
              }
            }
          }
        }
      }
      for (const node of root.querySelectorAll('[data-ask-id], [data-ask-for]')) {
        if (!ids.has(node.dataset.askId || node.dataset.askFor)) node.remove();
      }
    }
    refreshAskSurfaces();
  }

  function ensureBlockedAsksFresh() {
    if (blockedAsksState.loading || sim.state.demoMode || state.handlers.approvalFeed) return;
    if (!blockedAsksState.loaded || Date.now() - blockedAsksLoadedAt > BLOCKED_ASKS_STALE_MS) {
      fetchBlockedAsks().catch(() => {});
    }
  }

  async function submitAskAnswerRequest(payload) {
    if (typeof state.handlers.onAnswerBlockedAsk === 'function') {
      return state.handlers.onAnswerBlockedAsk(payload);
    }
    if (typeof win.fetch !== 'function') throw new Error(tr('office.dlg.err_no_fetch'));
    const resp = await win.fetch('/api/office/blocked-asks/answer', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': readCsrfToken(),
      },
      body: JSON.stringify(payload),
    });
    const parsed = await readJsonResponse(resp);
    const body = parsed.data && typeof parsed.data === 'object' ? parsed.data : {};
    if (!parsed.ok) {
      const err = new Error(localizeAskErrorDetail(body, tr('office.dlg.err_send'), parsed.status));
      err.status = parsed.status;
      err.code = typeof body.code === 'string' ? body.code : '';
      err.detail = typeof body.detail === 'string' ? body.detail.trim() : '';
      throw err;
    }
    if (parsed.invalidJson) {
      throw buildInvalidJsonError(parsed.status);
    }
    return body;
  }

  function askDraftFor(askId) {
    let draft = askDrafts.get(askId);
    if (!draft) {
      draft = {
        text: '', picks: {}, submitting: false, error: '', open: false,
        detailOpen: false, techOpen: false, originOpen: false, bgOpen: false,
      };
      askDrafts.set(askId, draft);
    }
    return draft;
  }

  function renderProseBlocks(container, blocks, plainText = '') {
    container.replaceChildren();
    if (blocks.length === 1 && blocks[0].type === 'p') {
      container.textContent = plainText || blocks[0].text;
      return;
    }
    for (const blk of blocks) {
      if (blk.type === 'ul') {
        const ul = el(doc, 'ul', 'of-ask-bullets');
        for (const item of blk.items) ul.append(el(doc, 'li', 'of-ask-bullet', item));
        container.append(ul);
      } else {
        container.append(el(doc, 'p', 'of-ask-para', blk.text));
      }
    }
  }

  function buildTaskDetailLink(taskId, label = '', action = 'open-ask-task') {
    if (!taskId || sim.state.demoMode || typeof state.handlers.onOpenTask !== 'function') return null;
    const btn = el(doc, 'button', 'of-ask-link-btn', label || tr('office.dlg.view_task'));
    btn.type = 'button';
    btn.dataset.action = action;
    btn.dataset.taskId = taskId;
    btn.addEventListener('click', () => state.handlers.onOpenTask(taskId));
    return btn;
  }

  function buildOriginalDemandStrip(ask, draft, model, card) {
    const od = model.originalDemand;
    if (!od) return null;
    const wrap = el(doc, 'div', 'of-ap-demand');
    wrap.dataset.role = 'ap-origin-demand';
    const row = el(doc, 'div', 'of-ap-demand-row');
    if (od.orderLabel) row.append(el(doc, 'span', 'of-ap-demand-order', od.orderLabel));
    row.append(el(doc, 'span', 'of-ap-demand-title', tr('req.origin_prefix', { title: od.title })));
    const toggleBtn = el(doc, 'button', 'of-ap-demand-toggle', '');
    toggleBtn.type = 'button';
    toggleBtn.dataset.action = 'toggle-ap-origin';
    row.append(toggleBtn);
    const body = el(doc, 'div', 'of-ap-demand-body');
    body.dataset.role = 'ap-origin-body';
    const rootLink = od.rootTaskId && od.rootExists
      ? buildTaskDetailLink(od.rootTaskId, tr('office.dlg.open_parent'), 'open-ap-root-task')
      : null;
    if (od.hasQuote) {
      body.append(el(doc, 'p', 'of-ap-demand-quote', od.originalQuote));
    } else {
      body.append(el(
        doc,
        'p',
        'of-ap-demand-empty',
        rootLink ? tr('office.dlg.orig_no_full_parent') : tr('office.dlg.orig_no_full'),
      ));
    }
    if (od.splitRationale) {
      body.append(el(doc, 'p', 'of-ap-demand-rat', tr('office.cards.rationale', { text: od.splitRationale })));
    }
    const metaRow = el(doc, 'div', 'of-ap-demand-meta');
    if (od.orderTotal > 0) {
      metaRow.append(el(doc, 'span', 'of-ap-demand-prog', tr('office.dlg.orig_prog', { done: od.completedCount, total: od.orderTotal })));
    }
    if (rootLink) metaRow.append(rootLink);
    if (metaRow.childNodes.length > 0) body.append(metaRow);
    const applyOrigin = () => {
      const open = Boolean(draft.originOpen);
      toggleBtn.setAttribute('aria-expanded', String(open));
      toggleBtn.textContent = open ? tr('office.dlg.orig_hide') : tr('office.dlg.orig_show');
      body.hidden = !open;
      card.dataset.askSig = askSignature(ask, draft);
    };
    toggleBtn.addEventListener('click', () => {
      draft.originOpen = !draft.originOpen;
      applyOrigin();
    });
    applyOrigin();
    wrap.append(row, body);
    return wrap;
  }

  function buildBackgroundBox(ask, draft, model, variant, card) {
    if (!model.background) return null;
    const box = el(doc, 'div', 'of-ask-bg-box');
    box.dataset.role = 'ask-bg-box';
    box.append(el(doc, 'span', 'of-ask-sec-lbl', tr('office.dlg.bg_lbl')));
    const body = el(doc, 'div', variant === 'drawer' ? 'of-ask-bg-body' : 'of-ask-bg-body of-ask-context');
    body.dataset.role = 'ask-bg-body';
    box.append(body);
    let toggleBtn = null;
    if (model.backgroundCollapsible) {
      toggleBtn = el(doc, 'button', 'of-ask-bg-toggle', '');
      toggleBtn.type = 'button';
      toggleBtn.dataset.action = 'toggle-ask-bg';
      box.append(toggleBtn);
    }
    const applyBg = () => {
      const open = !model.backgroundCollapsible || Boolean(draft.bgOpen);
      const raw = open ? model.background : model.backgroundPreview;
      const blocks = open ? model.backgroundBlocks : splitStructuredParagraphs(model.backgroundPreview);
      renderProseBlocks(body, blocks, raw);
      if (toggleBtn) {
        toggleBtn.setAttribute('aria-expanded', String(open));
        toggleBtn.textContent = open ? tr('office.dlg.bg_hide') : tr('office.dlg.bg_show', { len: model.backgroundLength });
      }
      card.dataset.askSig = askSignature(ask, draft);
    };
    if (toggleBtn) {
      toggleBtn.addEventListener('click', () => {
        draft.bgOpen = !draft.bgOpen;
        applyBg();
      });
    }
    applyBg();
    return box;
  }

  function currentAskSplit() {
    if (sim.state.demoMode) return { cards: [], taskAsks: new Map() };
    return splitBlockedAsks(blockedAsksState.asks);
  }

  // variant: 'deck' (full card), 'drawer' (no background line) or 'inline' (under the task row it belongs to)
  function buildAskCard(ask, variant = 'deck') {
    const draft = askDraftFor(ask.ask_id);
    const cardKey = `${ask.card_id || ''}:${ask.card_rev ?? ''}`;
    if (draft.cardKey !== undefined && draft.cardKey !== cardKey) {
      draft.picks = {};
      draft.request = null;
    }
    draft.cardKey = cardKey;
    draft.forceRepaint = false;
    const who = localizeAskSourceLabel(ask);
    const isPausedBot = ask.bot_paused === true;
    const card = el(doc, 'article', `of-ask-card is-${variant}${ask.snoozed ? ' is-snoozed' : ''}${isPausedBot ? ' is-paused' : ''}`);
    card.dataset.askId = ask.ask_id;
    card.dataset.askKind = ask.kind;
    card.dataset.askVariant = variant;
    card.dataset.askCardKey = cardKey;
    card.dataset.askLang = getLang();
    card.dataset.askSig = askSignature(ask, draft);

    const model = buildAskDisplayModel(ask);
    const hasExplicitOwner = Boolean(model.projectLabel || model.projectCode || model.botName);
    const projChipText = hasExplicitOwner
      ? model.projectChip
      : (ask.kind === 'runner_gate' ? tr('office.dlg.gate_ref') : tr('office.dlg.standalone_ask'));
    const groups = model.optionGroups;
    const detailSections = Array.isArray(ask.detail_sections)
      ? ask.detail_sections.filter((s) => s && typeof s.text === 'string' && s.text.trim())
      : [];
    const detailPreview = ask.detail_preview && typeof ask.detail_preview === 'object' && ask.detail_preview.content
      ? ask.detail_preview
      : null;
    const techDetails = Array.isArray(ask.tech_details)
      ? ask.tech_details.filter((t) => t && t.key && t.value)
      : [];
    const hasExpandableDetail = detailSections.length > 0 || Boolean(detailPreview);

    if (variant === 'center' || variant === 'npc') {
      const originBar = el(doc, 'div', 'of-ask-origin-bar');
      originBar.dataset.role = 'ask-origin-bar';
      const head = el(doc, 'div', 'of-ask-head');
      const since = ask.waiting_since || ask.updated_at || 0;
      const age = el(doc, 'span', 'of-ask-meta', approvalAge(since, blockedAsksState.now || Date.now() / 1000));
      age.dataset.approvalSince = String(since);
      head.append(
        el(doc, 'span', 'of-ask-proj-chip', projChipText),
        el(doc, 'span', `of-pill ${isPausedBot ? 'is-paused' : 'is-cat-owner'}`, isPausedBot ? tr('office.dlg.bot_paused') : approvalSource(ask)),
        age,
      );
      originBar.append(head);
      const originRow = el(doc, 'div', 'of-ask-origin-row');
      originRow.append(el(doc, 'strong', 'of-approval-target', approvalTarget(ask)));
      const taskLink = buildTaskDetailLink(model.taskId);
      if (taskLink) originRow.append(taskLink);
      originBar.append(originRow);
      if (ask.title && ask.title !== ask.worktree) originBar.append(el(doc, 'strong', 'of-ask-title', ask.title));
      if (model.taskTitle) originBar.append(el(doc, 'span', 'of-ask-task-sub', tr('office.dlg.linked_task', { title: model.taskTitle })));
      const demandStrip = buildOriginalDemandStrip(ask, draft, model, card);
      if (demandStrip) originBar.append(demandStrip);
      card.append(originBar);
    } else if (variant !== 'inline') {
      const head = el(doc, 'div', 'of-ask-head');
      const ref = ask.kind === 'runner_item' ? `#${ask.item_number}` : ask.kind === 'runner_gate' ? tr('office.dlg.gate_ref') : '';
      const projMeta = model.projectLabel && model.projectLabel !== who
        ? model.projectLabel
        : (ask.project && ask.project !== who ? ask.project : '');
      const metaBits = [
        projMeta,
        ref,
        ask.updated_at ? formatRelativeZh(ask.updated_at) : '',
      ].filter(Boolean);
      const pillCls = isPausedBot ? 'is-paused' : 'is-cat-owner';
      const pillTxt = isPausedBot ? tr('office.dlg.bot_paused') : (ask.snoozed ? tr('office.dlg.snoozed') : tr('office.dlg.awaiting'));
      head.append(
        el(doc, 'span', `of-pill ${pillCls}`, pillTxt),
        el(doc, 'strong', 'of-ask-who', who),
        el(doc, 'span', 'of-ask-meta', metaBits.join(' · ')),
      );
      card.append(head);
      const titleRow = el(doc, 'div', 'of-ask-origin-row');
      titleRow.append(el(doc, 'strong', 'of-ask-title', ask.title || ask.ask_id));
      const taskLink = buildTaskDetailLink(model.taskId);
      if (taskLink) titleRow.append(taskLink);
      card.append(titleRow);
      const demandStrip = buildOriginalDemandStrip(ask, draft, model, card);
      if (demandStrip) card.append(demandStrip);
    }
    const bgBox = buildBackgroundBox(ask, draft, model, variant, card);
    if (bgBox) card.append(bgBox);
    if (model.question) {
      const qBox = el(doc, 'div', 'of-ask-q-box');
      qBox.dataset.role = 'ask-q-box';
      if (variant !== 'inline') qBox.append(el(doc, 'span', 'of-ask-sec-lbl is-q', tr('office.dlg.need_decision')));
      const qEl = el(doc, 'div', 'of-ask-question');
      qEl.dataset.role = 'ask-question';
      renderProseBlocks(qEl, model.questionBlocks, model.question);
      qBox.append(qEl);
      card.append(qBox);
    }

    if (isPausedBot) {
      card.append(el(doc, 'p', 'of-ask-context', tr('office.dlg.bot_paused_hint')));
      return card;
    }

    if (ask.can_answer === false) {
      const cli = ask.kind === 'cli_session';
      const guide = cli ? tr('office.dlg.guide_cli') : tr('office.dlg.guide_orca');
      card.append(el(doc, 'p', 'of-ask-question', guide));
      if (cli || ask.terminal) card.append(terminalAction(ask, draft, cli));
      return card;
    }

    if (variant === 'center' && groups.length === 0 && !hasExpandableDetail) {
      const hintBox = el(doc, 'div', 'of-ap-empty-hint');
      hintBox.dataset.role = 'ap-empty-hint';
      hintBox.append(el(doc, 'p', 'of-ap-empty-hint-main', tr('office.dlg.brief_only')));
      const subHint = formatDetailRefHint(ask.detail_ref, ask.project);
      if (subHint) hintBox.append(el(doc, 'p', 'of-ap-empty-hint-sub', subHint));
      card.append(hintBox);
    }

    if (model.recommendationReason) {
      const recBar = el(doc, 'div', 'of-ap-rec-bar');
      recBar.dataset.role = 'ap-rec-bar';
      recBar.append(
        el(doc, 'span', 'of-ap-rec-tag', tr('office.dlg.rec')),
        el(doc, 'span', 'of-ap-rec-text', stripRecommendationPrefix(model.recommendationReason)),
      );
      card.append(recBar);
    }

    const optionButtons = [];
    const groupStateBadges = new Map();
    const recBadgeText = variant === 'center' ? tr('office.dlg.rec') : tr('office.dlg.suggest');
    const isMultiGroup = groups.length > 1;
    const groupsContainer = isMultiGroup ? el(doc, 'div', 'of-ask-groups') : card;
    if (isMultiGroup) {
      groupsContainer.dataset.role = 'option-groups';
      groupsContainer.dataset.groupCount = String(groups.length);
    }
    for (let gi = 0; gi < groups.length; gi += 1) {
      const group = groups[gi];
      const box = el(doc, 'div', `of-ask-options${isMultiGroup ? ' is-grouped' : ''}`);
      box.setAttribute('role', 'group');
      box.dataset.askGroupBox = String(group.key);
      box.setAttribute('aria-label', group.question || (isMultiGroup ? tr('office.dlg.q_num_aria', { num: gi + 1 }) : tr('office.dlg.opt_aria')));
      if (isMultiGroup) {
        const gHead = el(doc, 'div', 'of-ask-group-head');
        const gNum = el(doc, 'span', 'of-ask-group-num', tr('office.dlg.q_of', { num: gi + 1, total: groups.length }));
        const gTitle = el(doc, 'span', 'of-ask-group', group.question || tr('office.dlg.sub_q', { num: gi + 1 }));
        const gState = el(doc, 'span', 'of-ask-group-state', tr('office.dlg.unpicked'));
        gState.dataset.role = 'group-state';
        gState.dataset.askGroup = String(group.key);
        groupStateBadges.set(String(group.key), gState);
        gHead.append(gNum, gTitle, gState);
        box.append(gHead);
      }
      for (const opt of group.options) {
        const pickedVal = draft.picks[group.key];
        const picked = pickedVal === opt.label || pickedVal === opt.index;
        const btn = el(doc, 'button', `of-ask-opt${opt.recommended ? ' is-recommended' : ''}`);
        btn.type = 'button';
        btn.dataset.askOption = String(opt.index);
        btn.dataset.askOptionLabel = opt.label;
        btn.dataset.askGroup = String(group.key);
        btn.setAttribute('aria-pressed', String(picked));
        const line = el(doc, 'span', 'of-ask-opt-line');
        line.append(el(doc, 'span', 'of-ask-opt-label', opt.label));
        const badges = el(doc, 'span', 'of-ask-opt-badges');
        if (opt.recommended) badges.append(el(doc, 'span', 'of-ask-rec', recBadgeText));
        const pickedTag = el(doc, 'span', 'of-ask-opt-picked', tr('office.dlg.picked'));
        pickedTag.hidden = !picked;
        badges.append(pickedTag);
        line.append(badges);
        btn.append(line);
        if (opt.detail) btn.append(el(doc, 'span', 'of-ask-opt-detail', opt.detail));
        btn.addEventListener('click', () => {
          if (draft.submitting) return;
          // A second click on the picked option lets go of it; store label so option reordering preserves intent
          if (draft.picks[group.key] === opt.label || draft.picks[group.key] === opt.index) delete draft.picks[group.key];
          else draft.picks[group.key] = opt.label;
          for (const sib of optionButtons) {
            if (sib.dataset.askGroup !== String(group.key)) continue;
            const isNowPicked = draft.picks[group.key] === sib.dataset.askOptionLabel;
            sib.setAttribute('aria-pressed', String(isNowPicked));
            const tag = sib.querySelector('.of-ask-opt-picked');
            if (tag) tag.hidden = !isNowPicked;
          }
          syncSelectedState();
          setError('');
        });
        optionButtons.push(btn);
        box.append(btn);
      }
      groupsContainer.append(box);
    }
    if (isMultiGroup) card.append(groupsContainer);

    const selectedBar = el(doc, 'div', 'of-ap-selected-bar');
    selectedBar.dataset.role = 'ap-selected-bar';
    selectedBar.hidden = true;
    if (groups.length > 0) card.append(selectedBar);

    const form = el(doc, 'form', 'of-ask-form');
    form.noValidate = true;
    const input = el(doc, 'textarea', 'of-input of-ask-input');
    input.name = 'ask_answer';
    const baseRows = groups.length > 0 ? 1 : 2;
    const draftLines = draft.text ? draft.text.split('\n').length : 1;
    input.rows = Math.min(4, Math.max(baseRows, draftLines));
    input.maxLength = ASK_ANSWER_MAX_CHARS;
    input.placeholder = groups.length > 0 ? tr('office.dlg.note_ph') : tr('office.dlg.reply_ph');
    input.setAttribute('aria-label', tr('office.dlg.reply_aria', { who }));
    input.value = draft.text;
    const sendBtn = el(doc, 'button', 'of-btn of-btn-xs of-btn-accent of-ask-send', tr('office.dlg.send_wake'));
    sendBtn.type = 'submit';
    sendBtn.dataset.action = 'ask-send';
    form.append(input, sendBtn);
    const errLine = el(doc, 'p', 'of-ask-error', '');
    errLine.setAttribute('role', 'alert');

    function syncSelectedState() {
      const pickedText = describeAskPicks(ask, draft.picks);
      const summary = describeAskPickItems(ask, draft.picks);
      for (const group of groups) {
        const badge = groupStateBadges.get(String(group.key));
        if (!badge) continue;
        const hasPick = summary.items.some((item) => String(item.key) === String(group.key));
        badge.textContent = hasPick ? tr('office.dlg.picked') : tr('office.dlg.unpicked');
        badge.classList.toggle('is-picked', hasPick);
      }
      if (groups.length > 0) {
        selectedBar.hidden = !pickedText;
        selectedBar.classList.toggle('is-truncated', Boolean(summary.truncated));
        selectedBar.replaceChildren();
        if (pickedText) {
          if (summary.totalGroups > 1) {
            const headLine = el(doc, 'div', 'of-ap-selected-head');
            const missing = summary.totalGroups - summary.pickedCount;
            let statusText = missing > 0
              ? tr('office.dlg.preview_missing', { picked: summary.pickedCount, total: summary.totalGroups, missing })
              : tr('office.dlg.preview_all', { picked: summary.pickedCount, total: summary.totalGroups });
            if (summary.truncated) {
              statusText = tr('office.dlg.preview_trunc', { picked: summary.pickedCount, total: summary.totalGroups, max: ASK_OPTION_MAX_CHARS });
            }
            headLine.append(el(doc, 'span', 'of-ap-selected-title', statusText));
            selectedBar.append(headLine);
            const listEl = el(doc, 'ul', 'of-ap-selected-list');
            for (const item of summary.items) {
              const li = el(doc, 'li', 'of-ap-selected-item');
              const prefix = item.question ? `${item.index + 1}. ${item.question}${getLang() === 'en' ? ': ' : '：'}` : tr('office.dlg.preview_item_prefix', { num: item.index + 1 });
              li.append(el(doc, 'span', 'of-ap-selected-q', prefix), el(doc, 'span', 'of-ap-selected-a', item.label));
              listEl.append(li);
            }
            selectedBar.append(listEl);
            if (summary.truncated) {
              selectedBar.append(el(doc, 'p', 'of-ap-selected-warn', tr('office.dlg.preview_warn', { len: summary.fullLength, max: ASK_OPTION_MAX_CHARS })));
            }
          } else {
            const singleMsg = summary.truncated
              ? tr('office.dlg.picked_trunc', { text: pickedText, max: ASK_OPTION_MAX_CHARS })
              : tr('office.dlg.picked_ok', { text: pickedText });
            selectedBar.append(el(doc, 'p', 'of-ap-selected-single', singleMsg));
          }
        }
      }
      if (!draft.submitting) {
        sendBtn.textContent = (variant === 'center' && pickedText) ? tr('office.dlg.send_picked_wake') : tr('office.dlg.send_wake');
      }
    }

    function setError(msg) {
      draft.error = msg || '';
      errLine.textContent = draft.error;
      errLine.hidden = !draft.error;
    }
    const applyBusy = () => {
      card.classList.toggle('is-sending', draft.submitting);
      card.setAttribute('aria-busy', String(draft.submitting));
      input.disabled = draft.submitting;
      sendBtn.disabled = draft.submitting;
      if (draft.submitting) sendBtn.textContent = tr('office.dlg.sending');
      else syncSelectedState();
      for (const btn of optionButtons) btn.disabled = draft.submitting;
    };
    const autoGrow = () => {
      if (!input.scrollHeight) return;
      input.style.height = 'auto';
      const frame = input.offsetHeight - input.clientHeight;
      input.style.height = `${Math.min(92, input.scrollHeight + frame)}px`;
    };

    const submit = async () => {
      if (draft.submitting) return; // one answer at a time per ask, however fast the clicks come
      const probe = localizeAskAnswerPayload(ask, draft, '');
      if (!probe.ok) {
        setError(probe.error);
        input.focus({ preventScroll: true });
        return;
      }
      // A retry of the same answer goes out under the id of the first attempt; a changed answer gets a new one
      draft.request = resolveDraftRequestId(draft.request, askAnswerSignature(probe.payload), makeAskRequestId);
      const built = buildAskAnswerPayload(ask, draft, draft.request.requestId);
      draft.submitting = true;
      setError('');
      applyBusy();
      try {
        audio.unlock();
        audio.playSfx('stamp');
        const result = await submitAskAnswerRequest(built.payload);
        handleAskAnswered(ask, result);
      } catch (err) {
        draft.submitting = false;
        draft.error = err?.message || '回覆送出失敗，請再試一次';
        if (getLang() === 'en' && !err?.message) draft.error = tr('office.dlg.err_send');
        if (err?.code === 'ask_changed' || (err?.status === 409 && !err?.code)) {
          draft.picks = {};
          draft.forceRepaint = true;
          draft.error = tr('office.dlg.ask_changed');
          showFloorToast(tr('office.dlg.ask_changed'));
          fetchBlockedAsks({ refresh: true }).catch(() => {});
        }
        // The card on screen may be a rebuilt copy by now: repaint whichever one is there
        repaintAskCards(ask);
      }
    };

    input.addEventListener('input', () => {
      draft.text = input.value;
      if (draft.error) setError('');
      autoGrow();
    });
    input.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter' || ev.shiftKey) return;
      // Enter that confirms an IME candidate is not a send
      if (ev.isComposing || ev.keyCode === 229) return;
      ev.preventDefault();
      submit();
    });
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      submit();
    });

    card.append(form, errLine);

    if ((hasExpandableDetail && variant !== 'inline') || (techDetails.length > 0 && variant === 'center')) {
      const footerDisclosures = el(doc, 'div', 'of-ap-footer-disclosures');
      if (hasExpandableDetail && variant !== 'inline') {
        const detWrap = el(doc, 'div', 'of-ap-disclosure');
        detWrap.dataset.role = 'ap-detail-disclosure';
        const detBtn = el(doc, 'button', 'of-ap-disclosure-btn', '');
        detBtn.type = 'button';
        detBtn.dataset.action = 'toggle-ap-detail';
        const detBody = el(doc, 'div', 'of-ap-disclosure-body');
        detBody.dataset.role = 'ap-detail-body';
        for (const sec of detailSections) {
          const secEl = el(doc, 'div', 'of-ap-detail-sec');
          if (sec.label) secEl.append(el(doc, 'span', 'of-ap-detail-lbl', sec.label));
          secEl.append(el(doc, 'p', 'of-ap-detail-text', sec.text));
          detBody.append(secEl);
        }
        if (detailPreview) {
          const prevSec = el(doc, 'div', 'of-ap-detail-sec');
          const headText = tr('office.dlg.src_preview', { ref: detailPreview.ref || detailPreview.title || tr('office.dlg.src_doc_fallback'), trunc: detailPreview.truncated ? tr('office.dlg.truncated') : '' });
          prevSec.append(el(doc, 'span', 'of-ap-detail-lbl', headText));
          const pre = el(doc, 'pre', 'of-ap-preview-pre', detailPreview.content);
          prevSec.append(pre);
          detBody.append(prevSec);
        }
        const applyDet = () => {
          const open = Boolean(draft.detailOpen);
          detBtn.setAttribute('aria-expanded', String(open));
          detBtn.textContent = open
            ? tr('office.dlg.detail_hide')
            : (detailPreview ? tr('office.dlg.detail_show_preview') : tr('office.dlg.detail_show'));
          detBody.hidden = !open;
          card.dataset.askSig = askSignature(ask, draft);
        };
        detBtn.addEventListener('click', () => {
          draft.detailOpen = !draft.detailOpen;
          applyDet();
        });
        applyDet();
        detWrap.append(detBtn, detBody);
        footerDisclosures.append(detWrap);
      }

      if (techDetails.length > 0 && variant === 'center') {
        const techWrap = el(doc, 'div', 'of-ap-tech');
        techWrap.dataset.role = 'ap-tech-disclosure';
        const techBtn = el(doc, 'button', 'of-ap-tech-btn', '');
        techBtn.type = 'button';
        techBtn.dataset.action = 'toggle-ap-tech';
        const techList = el(doc, 'div', 'of-ap-tech-list');
        techList.dataset.role = 'ap-tech-body';
        for (const item of techDetails) {
          techList.append(el(doc, 'span', 'of-ap-tech-item', `${item.key}=${item.value}`));
        }
        const applyTech = () => {
          const open = Boolean(draft.techOpen);
          techBtn.setAttribute('aria-expanded', String(open));
          techBtn.textContent = open ? tr('office.dlg.tech_hide') : tr('office.dlg.tech_show', { count: techDetails.length });
          techList.hidden = !open;
          card.dataset.askSig = askSignature(ask, draft);
        };
        techBtn.addEventListener('click', () => {
          draft.techOpen = !draft.techOpen;
          applyTech();
        });
        applyTech();
        techWrap.append(techBtn, techList);
        footerDisclosures.append(techWrap);
      }
      card.append(footerDisclosures);
    }

    setError(draft.error);
    applyBusy();
    if (draft.text) {
      autoGrow();
      Promise.resolve().then(autoGrow);
    }
    return card;
  }

  function findAskCards(askId) {
    return [...root.querySelectorAll('.of-ask-card')].filter((node) => node.dataset.askId === askId);
  }

  function repaintAskCards(ask) {
    for (const node of findAskCards(ask.ask_id)) {
      node.replaceWith(buildAskCard(ask, node.dataset.askVariant || 'deck'));
    }
  }

  function handleAskAnswered(ask, result) {
    askDrafts.delete(ask.ask_id);
    state.handlers.approvalFeed?.remove(ask.ask_id);
    blockedAsksState.asks = blockedAsksState.asks.filter((a) => a.ask_id !== ask.ask_id);
    for (const node of findAskCards(ask.ask_id)) {
      // An Enter-submit leaves the caret in the card: let go of it so the panels may redraw
      if (node.contains(doc.activeElement) && typeof doc.activeElement.blur === 'function') doc.activeElement.blur();
      node.remove();
    }
    sim.celebrateBossSuccess();
    showFloorToast(formatAskAnsweredToast(result, ask));
    refreshAskSurfaces();
    fetchBlockedAsks({ refresh: true }).catch(() => {});
    if (ask.kind === 'tt_task' && typeof state.handlers.onRefresh === 'function') {
      Promise.resolve(state.handlers.onRefresh()).catch(() => {});
    }
  }

  function hasSelectionInside(node) {
    if (!node || typeof win.getSelection !== 'function') return false;
    const sel = win.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
    return Boolean((sel.anchorNode && node.contains(sel.anchorNode)) || (sel.focusNode && node.contains(sel.focusNode)));
  }

  // Keeps the cards that are still wanted (a card being typed in or selected is never rebuilt), drops the answered
  // ones and adds the new ones in list order
  function reconcileAskList(listEl, asks, variant) {
    const have = new Map();
    for (const node of [...listEl.children]) {
      if (node.dataset.askId) have.set(node.dataset.askId, node);
    }
    const wanted = new Set(asks.map((a) => a.ask_id));
    for (const [askId, node] of have) {
      if (!wanted.has(askId)) node.remove();
    }
    let prev = null;
    for (const ask of asks) {
      let node = have.get(ask.ask_id);
      const draft = askDraftFor(ask.ask_id);
      const typing = Boolean(node) && node.contains(doc.activeElement);
      const selecting = Boolean(node) && hasSelectionInside(node);
      const cardKey = `${ask.card_id || ''}:${ask.card_rev ?? ''}`;
      const cardChanged = Boolean(node) && node.dataset.askCardKey !== cardKey;
      const typingInText = typing && doc.activeElement?.tagName === 'TEXTAREA';
      const langChanged = Boolean(node) && node.dataset.askLang !== getLang();
      const skipForFocus = (draft.forceRepaint || langChanged) ? false : (cardChanged ? typingInText : (typing || selecting));
      if (!node || langChanged || (!skipForFocus && node.dataset.askSig !== askSignature(ask, draft))) {
        const fresh = buildAskCard(ask, variant);
        if (node) node.replaceWith(fresh);
        else if (prev) prev.after(fresh);
        else listEl.prepend(fresh);
        node = fresh;
      }
      prev = node;
    }
  }

  function terminalAction(ask, draft, cli) {
    const box = el(doc, 'div');
    const action = cli ? 'dismiss' : 'locate';
    const button = el(doc, 'button', 'of-btn of-btn-xs', cli ? tr('office.dlg.dismiss_cli') : tr('office.dlg.locate_term'));
    button.type = 'button';
    button.dataset.action = action;
    button.disabled = draft.submitting;
    button.addEventListener('click', async () => {
      if (draft.submitting) return;
      draft.submitting = true;
      button.disabled = true;
      try {
        const response = await win.fetch(`/api/office/blocked-asks/${action}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': readCsrfToken() },
          body: JSON.stringify({ ask_id: ask.ask_id, request_id: makeAskRequestId(), wait_token: ask.wait_token }),
        });
        const parsed = await readJsonResponse(response);
        if (!parsed.ok) throw buildHttpError(parsed.data, parsed.status, tr('office.dlg.op_failed'));
        if (parsed.invalidJson || !parsed.data || typeof parsed.data !== 'object') throw buildInvalidJsonError(parsed.status);
        const data = parsed.data;
        if (!data.ok) throw new Error(data.message || tr('office.dlg.op_failed'));
        draft.error = '';
        if (cli) {
          if (data.dismissed) state.handlers.approvalFeed?.remove(ask.ask_id);
          fetchBlockedAsks().catch(() => {});
        }
        showFloorToast(data.message || (cli ? tr('office.dlg.dismissed_toast') : tr('office.dlg.located_toast')));
      } catch (err) {
        draft.error = err.message || tr('office.dlg.op_failed_retry');
      } finally {
        draft.submitting = false;
        repaintAskCards(ask);
      }
    });
    box.append(button);
    if (draft.error) box.append(el(doc, 'p', 'of-ask-error', draft.error));
    return box;
  }

  function approvals(includeInDemo = false) {
    return sim.state.demoMode && !includeInDemo
      ? []
      : blockedAsksState.asks.filter(a => a && a.approval !== false && !a.snoozed && !a.bot_paused);
  }

  function renderApprovals(focusId = '') {
    const all = approvals();
    if (focusId) pendingApprovalFocusId = focusId;
    const activeFocusId = focusId || pendingApprovalFocusId;
    const matchedAsk = activeFocusId ? findMatchingApprovalAsk(all, activeFocusId) : null;
    const resolvedFocusId = matchedAsk ? matchedAsk.ask_id : activeFocusId;
    const badge = bossHudEl.querySelector('[data-role="approval-count"]');
    if (badge) {
      badge.textContent = String(all.length);
      badge.hidden = !all.length;
    }
    const list = bossHudEl.querySelector('[data-role="approval-list"]');
    if (!list) return;
    const filters = bossHudEl.querySelector('[data-role="approval-filters"]');
    const sources = [...new Set(all.map(approvalSource))];
    if (focusId || (matchedAsk && approvalFilter && approvalSource(matchedAsk) !== approvalFilter) || !sources.includes(approvalFilter)) {
      approvalFilter = '';
    }
    const sourcesSig = JSON.stringify(sources);
    const expectedChips = sources.length > 1 ? sources.length + 1 : 0;
    if (filters.dataset.sourcesSig === sourcesSig && filters.children.length === expectedChips) {
      for (const chip of filters.children) {
        const active = String(chip.dataset?.approvalFilter ?? '') === approvalFilter;
        chip.classList.toggle('is-active', active);
        chip.setAttribute('aria-pressed', String(active));
      }
    } else {
      const savedFilterFocus = captureFocusTarget(filters, doc);
      filters.replaceChildren();
      filters.dataset.sourcesSig = sourcesSig;
      if (sources.length > 1) {
        for (const source of ['', ...sources]) {
          const b = el(doc, 'button', `of-dec-chip${approvalFilter === source ? ' is-active' : ''}`, source || tr('office.panels.all'));
          b.type = 'button';
          b.dataset.approvalFilter = source;
          b.setAttribute('aria-pressed', String(approvalFilter === source));
          b.addEventListener('click', () => {
            approvalFilter = source;
            renderApprovals();
            list.parentElement.scrollTop = 0;
          });
          filters.append(b);
        }
      }
      if (savedFilterFocus && !restoreFocusTarget(filters, savedFilterFocus)) {
        const allBtn = filters.querySelector('button[data-approval-filter=""]');
        if (allBtn && !filters.hidden) allBtn.focus({ preventScroll: true });
      }
    }
    filters.hidden = sources.length <= 1;
    const note = bossHudEl.querySelector('[data-role="approval-note"]');
    note.textContent = sim.state.demoMode ? tr('office.dlg.note_demo')
      : blockedAsksState.stale ? tr('office.dlg.note_stale')
      : !blockedAsksState.loaded ? tr('office.dlg.note_loading')
      : blockedAsksState.partial ? tr('office.dlg.note_partial')
      : all.length ? '' : tr('office.dlg.note_empty');
    note.hidden = !note.textContent;
    const diag = bossHudEl.querySelector('[data-role="approval-diagnostics"]');
    if (diag) {
      const issues = !sim.state.demoMode && blockedAsksState.partial && Array.isArray(blockedAsksState.sourceIssues)
        ? blockedAsksState.sourceIssues
        : [];
      const diagSig = JSON.stringify(issues);
      diag.hidden = issues.length === 0;
      if (diag.dataset.diagSig !== diagSig) {
        const savedDiagFocus = captureFocusTarget(diag, doc);
        diag.replaceChildren();
        diag.dataset.diagSig = diagSig;
        if (issues.length > 0) {
          const diagBtn = el(doc, 'button', 'of-approval-diag-btn', '');
          diagBtn.type = 'button';
          diagBtn.dataset.action = 'toggle-approval-diag';
          const diagList = el(doc, 'ul', 'of-approval-diag-list');
          for (const iss of issues) {
            diagList.append(el(doc, 'li', 'of-approval-diag-item', `${iss.label || iss.source}${getLang() === 'en' ? ': ' : '：'}${iss.reason || 'unavailable'}`));
          }
          const applyDiag = () => {
            diagBtn.setAttribute('aria-expanded', String(approvalDiagOpen));
            diagBtn.textContent = approvalDiagOpen ? tr('office.dlg.diag_hide') : tr('office.dlg.diag_show', { count: issues.length });
            diagList.hidden = !approvalDiagOpen;
          };
          diagBtn.addEventListener('click', () => {
            approvalDiagOpen = !approvalDiagOpen;
            applyDiag();
          });
          applyDiag();
          diag.append(diagBtn, diagList);
        }
        if (savedDiagFocus && !diag.hidden) restoreFocusTarget(diag, savedDiagFocus);
      }
    }
    reconcileAskList(list, all.filter(a => !approvalFilter || approvalSource(a) === approvalFilter), 'center');
    if (resolvedFocusId) {
      const target = [...list.children].find(n => n.dataset.askId === resolvedFocusId);
      if (target) {
        pendingApprovalFocusId = '';
        target.tabIndex = -1;
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: 'nearest' });
      } else if (blockedAsksState.loaded) {
        pendingApprovalFocusId = '';
      }
    }
  }

  function syncApprovalBubbles() {
    const all = approvals();
    for (const agent of sim.state.agents) {
      const project = sim.state.floorplan?.roomsById?.[agent.homeRoomId]?.projectId;
      agent.approvalCount = all.filter(a => (project && a.project === project && !agent.seatIndex) ||
        (a.bot_name && a.bot_name === agent.label)).length;
    }
  }

  function renderNpcApprovals() {
    const list = botDialogueEl.querySelector('[data-role="npc-approvals"]');
    if (!list || !botDialogueTarget) return;
    const mine = approvals().filter(a => (a.project && a.project === botDialogueTarget.project) ||
      (a.bot_name && a.bot_name === botDialogueTarget.name));
    reconcileAskList(list, mine, 'npc');
    list.hidden = !mine.length;
  }

  // 等你決定, top of the Command Deck: one card per agent question, three until "還有 N 則" is pressed
  function renderDeckAsks() {
    const zone = bossHudEl.querySelector('[data-role="deck-asks"]');
    if (!zone) return;
    const { cards } = currentAskSplit();
    const listEl = zone.querySelector('[data-role="ask-list"]');
    const shown = deckFoldOpen.asks ? cards : cards.slice(0, DECK_ASK_PREVIEW);
    reconcileAskList(listEl, shown, 'deck');
    const moreBtn = zone.querySelector('[data-action="deck-asks-more"]');
    const beyond = cards.length - DECK_ASK_PREVIEW;
    moreBtn.hidden = beyond <= 0;
    moreBtn.textContent = deckFoldOpen.asks ? tr('office.hud.collapse') : tr('office.dlg.more_asks', { count: beyond });
    moreBtn.setAttribute('aria-expanded', String(Boolean(deckFoldOpen.asks)));
    zone.hidden = cards.length === 0;
    const count = bossHudEl.querySelector('[data-role="asks-count"]');
    if (count) {
      count.textContent = cards.length > 0 ? tr('office.dlg.answerable_cnt', { count: cards.length }) : '';
      count.hidden = cards.length === 0;
    }
    const emptyNote = bossHudEl.querySelector('[data-role="decide-empty"]');
    if (emptyNote) emptyNote.hidden = cards.length > 0;

    // Paused-bot items stay strictly read-only inside a collapsed disclosure, never mixed into actionable counts.
    const pausedZone = bossHudEl.querySelector('[data-role="deck-paused-asks"]');
    if (pausedZone) {
      const pausedAsks = sim.state.demoMode
        ? []
        : blockedAsksState.asks.filter((a) => a && a.bot_paused === true);
      pausedZone.hidden = pausedAsks.length === 0;
      const toggle = pausedZone.querySelector('[data-action="deck-paused-toggle"]');
      const pausedList = pausedZone.querySelector('[data-role="paused-ask-list"]');
      const open = Boolean(deckFoldOpen.pausedAsks);
      if (toggle) {
        toggle.textContent = open
          ? tr('office.dlg.paused_hide', { count: pausedAsks.length })
          : tr('office.dlg.paused_show', { count: pausedAsks.length });
        toggle.setAttribute('aria-expanded', String(open));
      }
      if (pausedList) {
        pausedList.hidden = !open;
        reconcileAskList(pausedList, open ? pausedAsks : [], 'deck');
      }
    }
  }

  // Top of a project's drawer: the agent questions that belong to this project
  function renderDrawerAsks() {
    const zone = drawerEl.querySelector('[data-role="drawer-asks"]');
    if (!zone) return;
    const projectId = zone.dataset.projectId || '';
    const mine = asksForProject(currentAskSplit().cards, projectId);
    reconcileAskList(zone.querySelector('[data-role="ask-list"]'), mine, 'drawer');
    const count = zone.querySelector('[data-role="drawer-asks-count"]');
    if (count) count.textContent = tr('office.dlg.mine_cnt', { count: mine.length });
    zone.hidden = mine.length === 0;
  }

  // A task that waits on the owner is answered from its own row: a 回覆 key plus the answer box it unfolds
  function buildTaskReplyControls(taskId) {
    const ask = currentAskSplit().taskAsks.get(String(taskId || ''));
    if (!ask) return null;
    const draft = askDraftFor(ask.ask_id);
    const button = el(doc, 'button', 'of-btn of-btn-xs', tr('office.dlg.reply_btn'));
    button.type = 'button';
    button.dataset.action = 'ask-reply';
    button.dataset.askFor = ask.ask_id;
    button.title = tr('office.dlg.reply_tip');
    const panel = buildAskCard(ask, 'inline');
    const apply = () => {
      panel.hidden = !draft.open;
      button.setAttribute('aria-expanded', String(Boolean(draft.open)));
    };
    button.addEventListener('click', () => {
      draft.open = !draft.open;
      apply();
      if (draft.open) panel.querySelector('textarea')?.focus({ preventScroll: true });
    });
    apply();
    return { button, panel, ask };
  }

  function panelIsBusy(panelEl) {
    return (panelEl.contains(doc.activeElement) && isTypingTarget(doc.activeElement)) || selectManager.hasOpenInside(panelEl);
  }

  // After the asks changed: a panel nobody is typing in is redrawn whole (its task rows gain or lose their 回覆
  // key); one being typed in only has its ask cards brought up to date
  function refreshAskSurfaces() {
    syncApprovalBubbles();
    updateTopHudStates();
    renderNpcApprovals();
    if (state.bossHudOpen) renderApprovals();
    if (state.bossHudOpen && state.bossHudTab === 'overview') {
      if (panelIsBusy(bossHudEl)) renderDeckAsks();
      else renderBossHud();
    }
    if (state.drawerRoomId) {
      if (panelIsBusy(drawerEl)) renderDrawerAsks();
      else renderRoomDrawer();
    }
  }

  // ---------------- Demo Caption Bar & Ticker & Status Card

  function updateDemoBar(force = false) {
    const isDemo = Boolean(sim.state.demoMode);
    const sig = `${isDemo}|${sim.state.demoStep}|${sim.state.demoCaption}`;
    if (!force && sig === lastDemoSig) return;
    lastDemoSig = sig;
    root.dataset.demoMode = String(isDemo);
    root.dataset.demoStep = String(sim.state.demoStep);
    demoBar.hidden = !isDemo;
    stageWrap.classList.toggle('has-demo', isDemo);
    if (isDemo) {
      demoBadge.textContent = `DEMO ${sim.state.demoStep + 1}/${DEMO_STEP_COUNT}`;
      demoText.textContent = sim.state.demoCaption || tr('office.hud.demo_default');
    }
    refreshStageLayoutCache();
    positionRoomCard(true);
  }

  function updateTicker(force = false) {
    const logs = sim.state.recentLogs;
    const latest = Array.isArray(logs) && logs.length > 0 ? logs[logs.length - 1] : null;
    const text = latest ? latest.text : '';
    const dir = latest ? latest.direction : 'info';
    const sig = `${text}|${dir}|${latest?.roomId || ''}`;
    if (!force && sig === lastTickerSig) return;
    lastTickerSig = sig;
    state.latestTickerRoomId = latest?.roomId || null;
    // Nothing happened yet: the whole button leaves the toolbar instead of showing an idle placeholder
    tickerBtn.hidden = !latest;
    if (!latest) {
      tickerBtn.replaceChildren();
      return;
    }
    tickerBtn.replaceChildren(
      el(doc, 'span', `of-ticker-dot is-${dir}`),
      el(doc, 'span', 'of-ticker-text', text),
    );
  }

  function updateZoomReadout(force = false) {
    const pct = Math.round((camera.targetZoom || camera.zoom) * 100);
    const sig = `${pct}|${camera.followBoss}`;
    if (!force && sig === lastZoomSig) return;
    lastZoomSig = sig;
    zoomLabel.textContent = `${pct}%`;
    followBtn.setAttribute('aria-pressed', String(Boolean(camera.followBoss)));
  }

  function rectsOverlap(ax, ay, aw, ah, bx, by, bw, bh) {
    return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
  }

  function clampVal(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  // Width of whichever right-hand side panel is open: the Command Deck and the room drawer share one shell and
  // never show together.
  function sidePanelWidth() {
    if (state.bossHudOpen) return cachedHudW || COMMAND_DECK_WIDTH_PX;
    if (state.drawerRoomId) return cachedDrawerW || 380;
    return 0;
  }

  function refreshStageLayoutCache() {
    const obstacles = [];
    const sr = stageWrap.getBoundingClientRect();
    const hasLiveStageRect = sr.width > 0 && sr.height > 0;

    const pushEl = (node, margin = 8) => {
      if (!node || node.hidden || !hasLiveStageRect) return null;
      const r = node.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      obstacles.push({
        x: r.left - sr.left - margin,
        y: r.top - sr.top - margin,
        w: r.width + margin * 2,
        h: r.height + margin * 2,
      });
      return r;
    };

    const mmRect = pushEl(minimapBox, 8);
    if (mmRect) {
      cachedMinimapW = Math.round(mmRect.width);
      cachedMinimapH = Math.round(mmRect.height);
    } else {
      cachedMinimapW = state.minimapOpen ? 240 : 210;
      cachedMinimapH = state.minimapOpen ? 186 : 34;
      obstacles.push({
        x: state.stageCssW - cachedMinimapW - 20 - sidePanelWidth(),
        y: state.stageCssH - cachedMinimapH - 18,
        w: cachedMinimapW + 20,
        h: cachedMinimapH + 18,
      });
    }
    if (state.drawerRoomId) {
      const drRect = pushEl(drawerEl, 8);
      if (drRect) {
        cachedDrawerW = Math.round(drRect.width);
      } else {
        cachedDrawerW = 380;
        obstacles.push({ x: state.stageCssW - cachedDrawerW - 8, y: 0, w: cachedDrawerW + 8, h: state.stageCssH });
      }
    }
    if (state.bossHudOpen) {
      const hdRect = pushEl(bossHudEl, 8);
      if (hdRect) {
        cachedHudW = Math.round(hdRect.width);
      } else {
        cachedHudW = COMMAND_DECK_WIDTH_PX;
        obstacles.push({ x: state.stageCssW - cachedHudW - 8, y: 0, w: cachedHudW + 8, h: state.stageCssH });
      }
    }
    if (!demoBar.hidden) pushEl(demoBar, 6);
    // The two top boards float over the stage: the lens deck (the page header) top-left, the command strip top-right
    pushEl(doc.querySelector('body > header'), 6);
    pushEl(commandStrip, 6);
    pushEl(helpBtn, 6);
    pushEl(controlsHint, 6);
    // The docked status card is an obstacle too: an edge beacon must not end up underneath it
    if (!roomCard.hidden && !cardCovered) pushEl(roomCard, 6);
    cachedObstacles = obstacles;
  }

  function getSelectedAgent() {
    if (!selectedAgentId) return null;
    const agent = sim.state.agents.find((a) => a.id === selectedAgentId) || null;
    if (!agent || !agentRoomId(agent)) {
      selectedAgentId = null;
      return null;
    }
    return agent;
  }

  function agentRoomId(agent) {
    if (!agent) return null;
    const rid = (agent.mode === 'lounge' || agent.mode === 'to_lounge') ? 'lounge' : (agent.homeRoomId || null);
    return rid && sim.state.floorplan?.roomsById?.[rid] ? rid : null;
  }

  function roomLeadBot(roomId) {
    const info = roomId ? sim.getRoomInspectData(roomId) : null;
    const lead = info ? (info.presentAgents[0] || info.agents[0] || null) : null;
    if (!lead) return null;
    return {
      id: lead.id,
      name: lead.label,
      role: lead.role,
      project: info.projectId || '',
      roomId: info.roomId,
      homeRoomId: lead.homeRoomId || info.roomId,
    };
  }

  function resolveEAction() {
    const boss = sim.state.boss;
    const elev = sim.state.floorplan?.elevatorStation;
    const target = resolveCardTarget();
    return resolveOfficeEAction({
      // A selected character (or the card the pointer rests on) is an explicit pick: E opens that room
      focusRoomId: target.mode === 'select' || (state.pointerOverCard && cardLatch) ? target.roomId : null,
      hoverRoomId: state.mouseInsideStage ? state.hoverRoomId : null,
      nearElevator: Boolean(elev) && Math.hypot(boss.x - elev.wx, boss.y - elev.wy) <= ELEVATOR_REACH_PX,
      nearBossChair: isBossNearChair(boss, getStationById(sim.state.floorplan, 'boss_desk')?.entryPoint),
      nearDivergenceMeter: isBossNearDivergenceMeter(boss, DIVERGENCE_METER_INTERACT_PT),
      totalFloors: sim.state.totalFloors || 1,
      bossNearRoomId: boss.nearRoomId,
      bossRoomId: boss.roomId,
      selectedRoomId: state.selectedRoomId,
    });
  }

  function performEAction() {
    const action = resolveEAction();
    if (action.type === 'elevator') {
      const total = Math.max(1, sim.state.totalFloors || 1);
      switchOfficeFloor(((sim.state.floorIndex || 0) + 1) % total, { fromElevator: true });
      return;
    }
    if (action.type === 'sit') {
      seatBossAtDesk();
      return;
    }
    if (action.type === 'meter') {
      cancelPendingTalk();
      openDivergenceMeter();
      return;
    }
    openRoomDrawer(action.roomId);
  }

  // Same sim command as clicking the Boss desk, so every way of sitting down ends in the same seated state
  function seatBossAtDesk() {
    cancelPendingTalk();
    sim.commandBossToStation('boss_desk');
    camera.followBoss = true;
    updateRoomCard(true);
    updateZoomReadout(true);
  }

  // What the docked status card is about, in priority order: the selected character (sticky), the room or
  // character under the cursor (preview), then the room the Boss stands in or next to.
  function resolveCardTarget() {
    const none = { mode: 'none', roomId: null, agentId: null };
    if (botDialogueTarget || state.customizerOpen || state.signPopoverOpen || state.tvPopoverOpen || state.theaterLightboxOpen || state.audioPopoverOpen || state.scenePopoverOpen || state.divergenceOpen) {
      return none;
    }
    const sel = getSelectedAgent();
    if (sel) return { mode: 'select', roomId: agentRoomId(sel), agentId: sel.id };
    // The pointer went from a hovered target onto the card itself: keep showing that target so its buttons stay put
    if (state.pointerOverCard && cardLatch && sim.state.floorplan?.roomsById?.[cardLatch.roomId]) {
      return { mode: 'hover', roomId: cardLatch.roomId, agentId: cardLatch.agentId };
    }
    if (state.isDraggingStage || state.hoverLoungeTv || state.hoverCompanySign || state.hoverElevator || state.hoverDivergenceMeter) return none;
    if (state.hoverRoomId && state.mouseInsideStage) {
      if (state.drawerRoomId && state.hoverRoomId === state.drawerRoomId) return none;
      if (state.bossHudOpen && state.hoverRoomId === 'boss') return none;
      return { mode: 'hover', roomId: state.hoverRoomId, agentId: state.hoverAgentId || null };
    }
    // Never cover 2F Boss Suite hero scene with a card on initial spawn before Boss moves
    if (!state.bossHasMoved) return none;
    const bossFocus = sim.state.boss.nearRoomId || sim.state.boss.roomId || null;
    if (bossFocus) {
      if (state.bossHudOpen && bossFocus === 'boss') return none;
      if (state.drawerRoomId && bossFocus === state.drawerRoomId) return none;
      const nearbyInRoom = sim.state.nearbyBot
        && (sim.state.nearbyBot.homeRoomId === bossFocus || sim.state.nearbyBot.roomId === bossFocus)
        ? sim.state.nearbyBot.id
        : null;
      return { mode: 'boss', roomId: bossFocus, agentId: nearbyInRoom };
    }
    return none;
  }

  // One resolver for the card's "交辦" button and the T key, so the label and the key always mean the same Bot
  function currentTalkTarget(target = resolveCardTarget()) {
    const liveOf = (id) => (id ? sim.state.agents.find((a) => a.id === id) || null : null);
    return resolveTalkTarget({
      selectedAgent: target.mode === 'select' ? liveOf(target.agentId) : null,
      hoveredAgent: target.mode === 'hover' ? liveOf(target.agentId) : null,
      hoverRoomLead: target.mode === 'hover' && target.roomId !== 'boss' ? roomLeadBot(target.roomId) : null,
      nearbyBot: sim.state.nearbyBot,
      bossRoomLead: target.mode === 'boss' && target.roomId !== 'boss' ? roomLeadBot(target.roomId) : null,
    });
  }

  // Screen box of a standing or seated character, generous enough to include the head and the name tag
  function characterScreenBox(entity) {
    const scr = worldToScreen(camera, entity.x, entity.y);
    const z = Math.max(0.4, camera.zoom);
    return { x: scr.x - 34 * z, y: scr.y - 104 * z, w: 68 * z, h: 120 * z };
  }

  // The card is docked by CSS and never moves. The one thing left to decide per frame is whether the character it is
  // about has ended up underneath it (camera pan, a walk): then the card steps aside instead of covering them.
  function positionRoomCard() {
    if (roomCard.hidden || cardMode === 'none') return;
    let entity = null;
    if (cardMode === 'boss') entity = sim.state.boss;
    else if (roomCard.dataset.agentId) entity = sim.state.agents.find((a) => a.id === roomCard.dataset.agentId) || null;
    let covered = false;
    if (entity && !state.pointerOverCard) {
      const dock = resolveStatusDockRect(state.stageCssW, state.stageCssH, cardMeasuredH);
      const box = characterScreenBox(entity);
      covered = rectsOverlap(box.x, box.y, box.w, box.h, dock.x, dock.y, dock.w, dock.h);
    }
    if (covered === cardCovered) return;
    cardCovered = covered;
    roomCard.style.visibility = covered ? 'hidden' : '';
    roomCard.dataset.covered = String(covered);
    refreshStageLayoutCache();
  }

  function hideRoomCard() {
    const wasVisible = !roomCard.hidden;
    roomCard.hidden = true;
    roomCard.dataset.anchor = 'none';
    roomCard.dataset.roomId = '';
    roomCard.dataset.agentId = '';
    roomCard.dataset.covered = 'false';
    roomCard.style.visibility = '';
    cardMode = 'none';
    cardCovered = false;
    lastCardSig = '';
    if (wasVisible) refreshStageLayoutCache();
  }

  function selectAgent(agentId) {
    const agent = sim.state.agents.find((a) => a.id === agentId) || null;
    if (!agent || !agentRoomId(agent)) return false;
    if (selectedAgentId !== agent.id) cancelPendingTalk();
    selectedAgentId = agent.id;
    state.selectedRoomId = agentRoomId(agent);
    ensureClearOfDock(agent);
    updateRoomCard(true);
    return true;
  }

  function clearAgentSelection() {
    if (!selectedAgentId) return false;
    selectedAgentId = null;
    cancelPendingTalk();
    updateRoomCard(true);
    return true;
  }

  // A character picked in the bottom-left corner would sit under the card that is about to appear: slide the camera
  // just enough to bring them out, sideways or upwards, whichever is shorter and the world edge allows.
  function ensureClearOfDock(entity) {
    const dock = resolveStatusDockRect(state.stageCssW, state.stageCssH);
    const box = characterScreenBox(entity);
    if (!rectsOverlap(box.x, box.y, box.w, box.h, dock.x, dock.y, dock.w, dock.h)) return;
    const z = Math.max(0.4, camera.targetZoom);
    const shiftRight = dock.x + dock.w + 14 - box.x;
    const shiftUp = box.y + box.h - (dock.y - 14);
    const tries = shiftRight <= shiftUp
      ? [[-shiftRight / z, 0], [0, shiftUp / z]]
      : [[0, shiftUp / z], [-shiftRight / z, 0]];
    const baseX = camera.targetX;
    const baseY = camera.targetY;
    for (const [dx, dy] of tries) {
      camera.followBoss = false;
      camera.targetX = baseX + dx;
      camera.targetY = baseY + dy;
      clampCameraTarget(camera);
      const moved = Math.hypot(camera.targetX - baseX, camera.targetY - baseY);
      if (moved >= Math.hypot(dx, dy) - 1) break;
    }
    updateZoomReadout(true);
  }

  // "對焦": centre the card's character (or its room) in the part of the stage no side panel covers
  function focusCardTarget() {
    const agentId = roomCard.dataset.agentId || '';
    const agent = agentId ? sim.state.agents.find((a) => a.id === agentId) || null : null;
    if (agent) {
      camera.followBoss = false;
      camera.targetZoom = Math.min(CAMERA_LIMITS.maxZoom, Math.max(1.25, camera.targetZoom));
      camera.targetX = agent.x + (sidePanelWidth() * 0.5) / camera.targetZoom;
      camera.targetY = agent.y;
      clampCameraTarget(camera);
      updateZoomReadout(true);
      return;
    }
    if (roomCard.dataset.roomId) flyCameraToRoom(roomCard.dataset.roomId, 1.25);
  }

  function updateRoomCard(force = false) {
    const target = resolveCardTarget();
    if (target.mode === 'none' || !target.roomId) {
      hideRoomCard();
      return;
    }

    const info = sim.getRoomInspectData(target.roomId);
    if (!info) {
      hideRoomCard();
      return;
    }

    const focusAgent = target.agentId
      ? (info.presentAgents.find((a) => a.id === target.agentId)
        || info.agents.find((a) => a.id === target.agentId)
        || null)
      : null;
    const leadAgent = focusAgent || info.presentAgents[0] || info.agents[0] || null;
    const isDispatcherCard = Boolean(focusAgent && focusAgent.role === 'dispatcher');
    const isCommanderCard = Boolean(focusAgent && focusAgent.role === 'commander' && info.hasDualSeats);
    const isDispatchTask = (t) => {
      const stg = String(t?.stage || '').trim().toLowerCase();
      return stg === 'dispatch' || stg === 'triage' || stg === 'assign';
    };
    const roleTaskPool = isDispatcherCard
      ? info.workingTasks.filter(isDispatchTask)
      : isCommanderCard
        ? info.workingTasks.filter((t) => !isDispatchTask(t))
        : info.workingTasks;
    const primaryTask = (leadAgent?.taskId
      ? info.workingTasks.find((t) => String(t.id) === String(leadAgent.taskId))
      : null)
      || roleTaskPool[0]
      || (isDispatcherCard ? null : (info.workingTasks[0] || info.queuedTasks[0] || info.blockedTasks[0] || null));
    const activePack = getCurrentOfficePack();
    const packLabels = getCounterLabels(activePack);
    const roomObj = sim.state.floorplan?.roomsById?.[info.roomId] || null;
    const roomTitle = roomObj && roomObj.kind !== 'project'
      ? roomDisplayLabel(roomObj)
      : (info.label || roomDisplayLabel(roomObj));
    const displayTitle = isDispatcherCard
      ? `${focusAgent.label}`
      : (focusAgent ? `${focusAgent.label} · ${roomTitle}` : roomTitle);
    const cardAccent = isDispatcherCard
      ? '#f59e0b'
      : isCommanderCard
        ? '#38bdf8'
        : (info.accentColor || '');
    const workCnt = info.roomId === 'boss' && info.summary ? info.summary.totalWorking : info.activeCount;
    const queueCnt = info.roomId === 'boss' && info.summary ? info.summary.totalQueued : info.queuedCount;
    const blockCnt = info.roomId === 'boss' && info.summary ? info.summary.totalBlocked : info.blockedCount;
    const decisionCnt = info.roomId === 'boss' && info.summary ? (info.summary.totalDecisions || 0) : (info.decisionCount || 0);

    // The dot says "someone is on it right now". With sensing (fresh, or gone quiet) that is a live worker or a
    // working bot in this room; in-progress work nobody is seen on keeps its count in the pills but does not light
    // the dot. With no sensing at all (and for the Boss overview / lounge) the ledger counters are all there is.
    const livenessRoom = Boolean(roomObj) && (roomObj.kind === 'dept' || roomObj.kind === 'project' || roomObj.kind === 'terminal');
    const roomLiveNow = livenessRoom && (info.senseFresh || info.senseQuiet)
      ? ((info.liveCount || 0) > 0 || (info.workingBots || []).length > 0)
      : (workCnt > 0 || Boolean(info.isLit));

    const eActionType = resolveEAction().type;
    const talk = info.roomId === 'boss' ? null : currentTalkTarget(target);
    const walkingOver = Boolean(pendingTalk && talk && pendingTalk.agentId === talk.bot.id);

    const sig = [
      target.mode,
      target.agentId || '',
      eActionType,
      activePack.id,
      info.roomId,
      displayTitle,
      cardAccent,
      workCnt,
      queueCnt,
      blockCnt,
      decisionCnt,
      roomLiveNow ? 1 : 0,
      info.dispatcherActive ? 1 : 0,
      info.dispatchTaskCount || 0,
      talk?.bot.id || '',
      walkingOver,
      leadAgent?.id || '',
      leadAgent?.role || '',
      leadAgent?.label || '',
      leadAgent?.activityLabel || '',
      leadAgent?.speechBubble || '',
      primaryTask?.id || '',
      primaryTask?.title || '',
    ].join('|');

    cardMode = target.mode;
    // Same target and a press on the card is in flight: leave its buttons alone so the click lands
    const sameTarget = !roomCard.hidden && roomCard.dataset.roomId === info.roomId
      && (roomCard.dataset.agentId || '') === (target.agentId || '');
    if ((state.cardPressed && sameTarget) || (!force && sig === lastCardSig)) {
      positionRoomCard();
      return;
    }
    lastCardSig = sig;

    const wasHidden = roomCard.hidden;
    roomCard.hidden = false;
    roomCard.dataset.anchor = target.mode;
    roomCard.dataset.roomId = info.roomId;
    roomCard.dataset.agentId = target.agentId || '';
    roomCard.dataset.agentRole = focusAgent?.role || '';
    roomCard.dataset.placement = 'bottom-left';
    roomCard.replaceChildren();

    const head = el(doc, 'div', 'of-rc-head');
    const dotLive = isDispatcherCard ? Boolean(info.dispatcherActive) : roomLiveNow;
    const dot = el(
      doc,
      'span',
      'of-rc-dot ' + (blockCnt > 0 && !isDispatcherCard ? 'is-blocked' : dotLive ? 'is-live' : decisionCnt > 0 && !isDispatcherCard ? 'is-decision' : 'is-idle'),
    );
    if (cardAccent) {
      dot.style.backgroundColor = cardAccent;
    }
    const title = el(doc, 'strong', 'of-rc-title', displayTitle);
    title.title = displayTitle;
    head.append(dot, title);
    if (target.mode === 'select') {
      head.append(el(doc, 'span', 'of-rc-hint', tr('office.rc.selected')));
    }

    const counts = el(doc, 'div', 'of-rc-counts');
    if (isDispatcherCard) {
      const dispStateTxt = info.dispatcherActive
        ? tr('office.rc.live')
        : (sim.state.dispatcherStale ? tr('office.sim.disp_stale') : tr('office.sim.standby'));
      counts.append(
        el(doc, 'span', 'of-pill ' + (info.dispatcherActive ? 'is-work' : 'is-queue'), dispStateTxt),
        el(doc, 'span', 'of-pill is-work', tr('office.rc.dispatch_cnt', { count: info.dispatchTaskCount || 0 })),
      );
    } else {
      counts.append(
        el(doc, 'span', 'of-pill is-work', `${packLabels[0]} ${workCnt}`),
        el(doc, 'span', 'of-pill is-queue', `${packLabels[1]} ${queueCnt}`),
        ...(decisionCnt > 0 ? [el(doc, 'span', 'of-pill is-decision', tr('office.cards.dec_pill', { count: decisionCnt }))] : []),
        el(doc, 'span', 'of-pill is-block' + (blockCnt > 0 ? ' is-hot' : ''), `${packLabels[2]} ${blockCnt}`),
      );
    }

    const lines = el(doc, 'div', 'of-rc-lines');
    const qWrap = (s) => (s ? (getLang() === 'en' ? ` "${s}"` : ` 「${s}」`) : '');
    const bubbleTxt = leadAgent?.speechBubble ? (typeof leadAgent.speechBubble === 'object' ? leadAgent.speechBubble.text : leadAgent.speechBubble) : '';
    if (isDispatcherCard) {
      lines.append(el(doc, 'p', 'of-rc-rpg', `${tr('office.dispatcher_default')} · ${tr('office.dispatcher_sub')}${qWrap(bubbleTxt)}`));
      lines.append(el(doc, 'p', 'of-rc-task', leadAgent?.activityLabel || tr('office.sim.disp_idle')));
    } else if (isCommanderCard) {
      lines.append(el(doc, 'p', 'of-rc-rpg', `${tr('office.commander_default')} · ${tr('office.commander_sub')}${qWrap(bubbleTxt)}`));
      if (!primaryTask) {
        lines.append(el(doc, 'p', 'of-rc-task', leadAgent?.activityLabel || tr('office.rc.cmd_idle')));
      }
    } else if (leadAgent) {
      const sep = getLang() === 'en' ? ': ' : '：';
      lines.append(el(doc, 'p', 'of-rc-rpg', `${leadAgent.label}${sep}${leadAgent.activityLabel || tr('office.sim.standby')}${qWrap(bubbleTxt)}`));
    } else if (info.roomId === 'boss') {
      lines.append(el(doc, 'p', 'of-rc-rpg', tr('office.rc.boss_seat')));
    } else if (info.roomId === 'lounge') {
      lines.append(el(doc, 'p', 'of-rc-rpg', tr('office.rc.lounge_line', { count: info.presentAgents.length })));
    }
    if (primaryTask) {
      lines.append(el(doc, 'p', 'of-rc-task', `${primaryTask.title || primaryTask.id}`));
    }

    // One horizontal action row, always three keys: brief (T) / details (E) / focus. In the Boss suite the first
    // key is the Command Deck instead, and the middle key always names what E does right now (details, sit, ride).
    const acts = el(doc, 'div', 'of-rc-actions');
    acts.setAttribute('role', 'group');
    acts.setAttribute('aria-label', tr('office.rc.acts_aria'));
    const makeAct = (slot, label, action, onClick, gold = false) => {
      const displayLabel = getLang() === 'en'
        ? (slot === 'detail' ? localizeEActionLabel(eActionType) : slot === 'focus' ? tr('office.rc.focus') : label)
        : label;
      const btn = el(doc, 'button', `of-btn of-btn-xs of-rc-act${gold ? ' of-btn-gold' : ''}`, displayLabel);
      btn.type = 'button';
      btn.dataset.slot = slot;
      btn.dataset.action = action;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        audio.unlock();
        onClick();
      });
      return btn;
    };
    let talkBtn;
    if (info.roomId === 'boss') {
      talkBtn = makeAct('talk', tr('office.hud.deck_btn'), 'card-open-boss-hud', () => toggleBossHud(), true);
    } else {
      talkBtn = makeAct('talk', walkingOver ? tr('office.rc.walking') : (getLang() === 'en' ? tr('office.rc.talk_t') : '交辦 (T)'), 'card-bot-talk', () => {
        const live = currentTalkTarget();
        if (live) requestBotTalk(live.bot);
      }, true);
      talkBtn.disabled = !talk || walkingOver;
      talkBtn.title = talk ? tr('office.rc.talk_tip', { name: talk.bot.name || talk.bot.label || talk.bot.id }) : tr('office.rc.talk_none');
      if (talk) talkBtn.dataset.botId = String(talk.bot.id);
    }
    const eCard = E_CARD_ACTIONS[eActionType] || E_CARD_ACTIONS.room;
    const detailBtn = makeAct('detail', eCard.label, eCard.action, () => performEAction());
    const focusBtn = makeAct('focus', '對焦', 'card-focus', () => focusCardTarget());
    focusBtn.title = tr('office.rc.focus_tip');
    acts.append(talkBtn, detailBtn, focusBtn);

    roomCard.append(head, counts, lines, acts);
    cardMeasuredW = roomCard.offsetWidth || STATUS_DOCK.width;
    cardMeasuredH = roomCard.offsetHeight || cardMeasuredH;
    const dockRect = resolveStatusDockRect(state.stageCssW, state.stageCssH, cardMeasuredH);
    roomCard.dataset.posX = String(Math.round(dockRect.x));
    roomCard.dataset.posY = String(Math.round(dockRect.y));
    cardCovered = false;
    roomCard.style.visibility = '';
    roomCard.dataset.covered = 'false';
    positionRoomCard();
    if (wasHidden || !cardCovered) refreshStageLayoutCache();
  }

  function updateTelemetryAttrs() {
    const b = sim.state.boss;
    const fplan = sim.state.floorplan;
    const activeCouriers = sim.state.couriers.filter((c) => c.phase !== 'idle').length;
    const fIdx = sim.state.floorIndex || 0;
    const fTot = sim.state.totalFloors || 1;
    const sig = `${Math.round(b.x)},${Math.round(b.y)},${b.roomId || ''},${b.inBossSuite},${b.pose},${activeCouriers},${sim.state.particles.length},${state.selectedRoomId || ''},${fIdx},${fTot},${fplan?.worldW || 0}x${fplan?.worldH || 0}`;
    if (sig === lastTelemetrySig) return;
    lastTelemetrySig = sig;
    root.dataset.bossX = String(Math.round(b.x));
    root.dataset.bossY = String(Math.round(b.y));
    root.dataset.bossRoom = b.roomId || '';
    root.dataset.bossInSuite = String(Boolean(b.inBossSuite));
    root.dataset.bossPose = b.pose || 'idle';
    root.dataset.activeCouriers = String(activeCouriers);
    root.dataset.particles = String(sim.state.particles.length);
    root.dataset.selectedRoom = state.selectedRoomId || '';
    root.dataset.floorIndex = String(fIdx);
    root.dataset.totalFloors = String(fTot);
    root.dataset.worldW = String(fplan?.worldW || 2240);
    root.dataset.worldH = String(fplan?.worldH || 1472);
  }

  // ---------------- Walk-Up-to-Bot Fire-and-Forget RPG Dialogue Popover

  function resolveBotDescriptor(rawBot) {
    if (!rawBot) return null;
    const live = sim.state.agents.find((a) => a.id === rawBot.id) || null;
    const homeRoomId = live?.homeRoomId || rawBot.homeRoomId || rawBot.roomId || '';
    const homeRoom = sim.state.floorplan?.roomsById?.[homeRoomId] || null;
    const project = rawBot.project || homeRoom?.projectId || 'general';
    let role = rawBot.role || live?.role || 'dev';
    if (role === 'commander') role = 'spec';
    if (!['dispatcher', 'dev', 'spec', 'review', 'sre', 'boss', 'generic'].includes(role)) {
      if (live?.role === 'dispatcher') role = 'dispatcher';
      else if (homeRoom?.wing === 'top_left') role = 'spec';
      else if (homeRoom?.wing === 'top_right') role = 'review';
      else if (homeRoom?.wing === 'bottom_right' || homeRoom?.kind === 'terminal') role = 'sre';
      else role = 'dev';
    }
    const seat = homeRoom?.seats?.[live?.seatIndex ?? 0] || null;
    const interactPt = homeRoom?.hasDualSeats && seat?.interactPt ? seat.interactPt : null;
    return {
      id: live?.id || rawBot.id,
      name: live?.label || rawBot.name || rawBot.label || rawBot.id,
      project,
      role,
      x: Number.isFinite(live?.x) ? live.x : (Number(rawBot.x) || sim.state.boss.x),
      y: Number.isFinite(live?.y) ? live.y : (Number(rawBot.y) || sim.state.boss.y),
      interactPt,
      roomId: homeRoomId || rawBot.roomId || '',
      avatar: live?.avatar || composeAvatar(rawBot.id, { role }),
      pose: live?.pose || 'idle',
    };
  }

  function positionBotDialogue() {
    if (!botDialogueTarget || botDialogueEl.hidden) return;
    const live = sim.state.agents.find((a) => a.id === botDialogueTarget.id);
    const wx = Number.isFinite(live?.x) ? live.x : botDialogueTarget.x;
    const wy = Number.isFinite(live?.y) ? live.y : botDialogueTarget.y;
    const scr = worldToScreen(camera, wx, wy);
    const popW = botDialogueEl.offsetWidth || 348;
    const popH = botDialogueEl.offsetHeight || 176;
    const pad = 14;
    // Stay inside the part of the stage the open side panel leaves free
    const rightEdge = state.stageCssW - sidePanelWidth() - pad;
    let left = scr.x + 28;
    if (left + popW > rightEdge) {
      left = scr.x - popW - 28;
    }
    left = clampVal(left, pad, Math.max(pad, rightEdge - popW));
    let top = scr.y - popH * 0.72;
    top = clampVal(top, pad + 8, Math.max(pad + 8, state.stageCssH - popH - pad - 42));
    botDialogueEl.style.left = `${Math.round(left)}px`;
    botDialogueEl.style.top = `${Math.round(top)}px`;
  }

  function closeBotDialogue() {
    if (!botDialogueTarget) return;
    botDialogueTarget = null;
    botDialogueSubmitting = false;
    botDialogueAutoGrow = null;
    botDialogueEl.replaceChildren();
    syncOverlayVisibility();
  }

  function openBotDialogue(rawBot) {
    const desc = resolveBotDescriptor(rawBot);
    if (!desc) return;
    cancelPendingTalk();
    closeCustomizerPopover({ revert: true });
    closeSignPopover({ revert: true });
    closeTvPopover({ revert: true });
    closeDivergenceMeter();
    state.audioPopoverOpen = false;
    state.scenePopoverOpen = false;
    botDialogueTarget = desc;
    const draft = botDialogueDrafts.get(String(desc.id));
    botDialoguePriority = draft && Number.isInteger(draft.priority) ? draft.priority : 1;
    botDialogueSubmitting = false;
    renderBotDialogue();
    syncOverlayVisibility();
    if (botDialogueAutoGrow) botDialogueAutoGrow(); // a restored multi-line draft shows in full from the first frame
    positionBotDialogue();
    const inp = botDialogueEl.querySelector('[data-role="bot-talk-input"]');
    if (inp && typeof inp.focus === 'function') {
      try {
        inp.focus({ preventScroll: true });
        const end = inp.value.length;
        inp.setSelectionRange(end, end);
      } catch { /* ignore */ }
    }
  }

  // ---- Walk over first, then brief: the Boss closes to within reach of the Bot before the dialogue opens

  function cancelPendingTalk() {
    if (!pendingTalk) return;
    pendingTalk = null;
    lastCardSig = '';
  }

  function requestBotTalk(rawBot) {
    const desc = resolveBotDescriptor(rawBot);
    if (!desc) return;
    const boss = sim.state.boss;
    const plan = resolveBotTalkPlan({ bossX: boss.x, bossY: boss.y, botX: desc.x, botY: desc.y });
    if (!plan.walkFirst || sim.state.demoMode) {
      audio.playSfx('chime');
      openBotDialogue(desc);
      return;
    }
    let path = desc.interactPt && Number.isFinite(desc.interactPt.wx) && Number.isFinite(desc.interactPt.wy)
      ? sim.commandBossToWorld(desc.interactPt.wx, desc.interactPt.wy)
      : [];
    if (!path || path.length === 0) path = sim.commandBossToWorld(desc.x, desc.y);
    if ((!path || path.length === 0) && desc.roomId) path = sim.commandBossToRoom(desc.roomId);
    if (!path || path.length === 0) {
      // Nowhere closer to stand: brief from here rather than leave the button dead
      openBotDialogue(desc);
      return;
    }
    camera.followBoss = true;
    pendingTalk = { agentId: desc.id, bot: desc, startedMs: performance.now() };
    audio.playSfx('footstep');
    updateRoomCard(true);
    updateZoomReadout(true);
  }

  function stepPendingTalk(nowMs) {
    if (!pendingTalk) return;
    const live = sim.state.agents.find((a) => a.id === pendingTalk.agentId) || null;
    if (!live || sim.state.demoMode) {
      cancelPendingTalk();
      return;
    }
    const boss = sim.state.boss;
    const dist = Math.hypot(live.x - boss.x, live.y - boss.y);
    const elapsed = nowMs - pendingTalk.startedMs;
    const walking = boss.path.length > 0 || boss.pose === 'walk' || boss.interactPhase === 'EXITING';
    const arrived = dist <= BOT_TALK_REACH_PX;
    // The path ended short of the reach (an inner seat behind furniture) or the walk took too long: brief anyway
    const gaveUp = (!walking && elapsed > 600) || elapsed > 20000;
    if (!arrived && !gaveUp) return;
    const bot = pendingTalk.bot;
    pendingTalk = null;
    if (arrived && boss.path.length > 0 && boss.interactPhase === 'NONE') {
      sim.commandBossToWorld(boss.x, boss.y);
    }
    audio.playSfx('chime');
    openBotDialogue(bot);
  }

  function renderBotDialogue() {
    if (!botDialogueTarget) return;
    const bot = botDialogueTarget;
    const draftKey = String(bot.id);
    botDialogueEl.replaceChildren();
    botDialogueEl.dataset.botId = draftKey;
    botDialogueEl.dataset.project = String(bot.project || 'general');
    botDialogueEl.dataset.targetRole = String(bot.role || 'dev');

    const head = el(doc, 'div', 'of-bot-dlg-head');
    const idBox = el(doc, 'div', 'of-bot-dlg-id');
    idBox.append(buildAgentPortraitEl(doc, bot.avatar, bot.pose, false, 40, 0.56));
    const nameWrap = el(doc, 'div', 'of-bot-dlg-namewrap');
    const roleMetaTxt = bot.role === 'dispatcher'
      ? tr('office.talk.sub_disp')
      : bot.role === 'spec'
        ? tr('office.talk.sub_cmd')
        : `${bot.project} · ${bot.role.toUpperCase()}`;
    nameWrap.append(
      el(doc, 'strong', 'of-bot-dlg-name', bot.name),
      el(doc, 'span', 'of-bot-dlg-meta', roleMetaTxt),
    );
    idBox.append(nameWrap);

    const headActs = el(doc, 'div', 'of-bot-dlg-head-acts');
    if (bot.roomId && sim.state.floorplan?.roomsById?.[bot.roomId]) {
      const inspectBtn = el(doc, 'button', 'of-btn of-btn-xs', tr('office.talk.inspect'));
      inspectBtn.type = 'button';
      inspectBtn.addEventListener('click', () => {
        const rid = bot.roomId;
        closeBotDialogue();
        openRoomDrawer(rid);
      });
      headActs.append(inspectBtn);
    }
    const closeBtn = el(doc, 'button', 'of-icon-btn');
    closeBtn.type = 'button';
    closeBtn.dataset.action = 'close-bot-dialogue';
    closeBtn.setAttribute('aria-label', tr('office.talk.cancel_aria'));
    closeBtn.append(makeIcon(doc, 'close', 13));
    closeBtn.addEventListener('click', closeBotDialogue);
    headActs.append(closeBtn);
    head.append(idBox, headActs);

    // noValidate + no `required`: an empty briefing gets the dialogue's own pixel-styled message, never the browser bubble
    const form = el(doc, 'form', 'of-bot-dlg-form');
    form.dataset.form = 'bot-talk';
    form.noValidate = true;

    const msgInp = el(doc, 'textarea', 'of-input of-bot-dlg-input');
    const saveDraft = () => {
      if (msgInp.value.trim()) botDialogueDrafts.set(draftKey, { text: msgInp.value, priority: botDialoguePriority });
      else botDialogueDrafts.delete(draftKey);
    };

    const prioRow = el(doc, 'div', 'of-bot-dlg-prios');
    prioRow.append(el(doc, 'span', 'of-bot-dlg-plabel', tr('filter.priority')));
    const prioButtons = [];
    for (const [pVal, pTxt] of [[0, tr('priority.0')], [1, tr('priority.1')], [2, tr('priority.2')]]) {
      const pb = el(doc, 'button', `of-mprio-btn${botDialoguePriority === pVal ? ' is-active' : ''}`, pTxt);
      pb.type = 'button';
      pb.dataset.botPrio = String(pVal);
      pb.setAttribute('aria-pressed', String(botDialoguePriority === pVal));
      pb.addEventListener('click', () => {
        botDialoguePriority = pVal;
        for (const other of prioButtons) {
          const active = Number(other.dataset.botPrio) === pVal;
          other.classList.toggle('is-active', active);
          other.setAttribute('aria-pressed', String(active));
        }
        saveDraft();
      });
      prioButtons.push(pb);
      prioRow.append(pb);
    }

    const inputRow = el(doc, 'div', 'of-bot-dlg-row');
    msgInp.name = 'message';
    msgInp.rows = 2;
    msgInp.dataset.role = 'bot-talk-input';
    msgInp.maxLength = 500;
    msgInp.autocomplete = 'off';
    msgInp.placeholder = '交代任務…';
    if (getLang() === 'en') msgInp.placeholder = tr('office.talk.ph');
    msgInp.setAttribute('aria-label', tr('office.talk.aria', { name: bot.name }));
    msgInp.value = botDialogueDrafts.get(draftKey)?.text || '';

    const sendBtn = el(doc, 'button', 'of-btn of-btn-gold', tr('office.talk.send'));
    sendBtn.type = 'submit';
    sendBtn.dataset.action = 'submit-bot-talk';
    inputRow.append(msgInp, sendBtn);

    const hintLine = el(doc, 'p', 'of-bot-dlg-hint', tr('office.talk.hint', null, 'Enter 送出 · Shift+Enter 換行'));
    hintLine.dataset.role = 'bot-talk-hint';
    const errLine = el(doc, 'p', 'of-bot-dlg-err', '');
    errLine.dataset.role = 'bot-talk-error';
    errLine.setAttribute('role', 'alert');
    errLine.hidden = true;

    const showError = (text) => {
      errLine.textContent = getLang() === 'en' && text === '請先輸入要交代的任務內容' ? tr('office.talk.err_empty') : text;
      errLine.hidden = false;
      msgInp.setAttribute('aria-invalid', 'true');
    };
    const clearError = () => {
      if (errLine.hidden) return;
      errLine.hidden = true;
      errLine.textContent = '';
      msgInp.removeAttribute('aria-invalid');
    };
    // Two lines to start with, growing with the text up to six, then it scrolls
    const autoGrow = () => {
      msgInp.style.height = '';
      if (!msgInp.scrollHeight) return; // not laid out yet: openBotDialogue sizes it again once the dialogue shows
      msgInp.style.height = 'auto';
      const frame = msgInp.offsetHeight - msgInp.clientHeight;
      msgInp.style.height = `${Math.min(152, msgInp.scrollHeight + frame)}px`;
    };

    const submitTalk = async () => {
      if (botDialogueSubmitting) return;
      const text = flattenBriefing(msgInp.value);
      if (!text) {
        showError('請先輸入要交代的任務內容');
        msgInp.focus({ preventScroll: true });
        return;
      }
      if (text.length > BRIEFING_MAX_CHARS) {
        showError(tr('office.talk.err_len', { max: BRIEFING_MAX_CHARS, len: text.length }));
        msgInp.focus({ preventScroll: true });
        return;
      }
      botDialogueSubmitting = true;
      sendBtn.disabled = true;
      clearError();
      try {
        audio.unlock();
        audio.playSfx('stamp');
        const targetStage = bot.role === 'dispatcher'
          ? 'dispatch'
          : (bot.role === 'spec' || bot.role === 'boss' ? 'spec' : 'dev');
        const briefing = {
          message: text,
          project: bot.project || 'general',
          target_role: bot.role || 'dev',
          ...(bot.role === 'dispatcher' ? { stage: 'dispatch' } : {}),
          agent_id: bot.id,
          agent_name: bot.name,
          priority: botDialoguePriority,
        };
        // A retry of the same briefing goes out under the id of the first attempt, so a send that reached the
        // server but lost its answer does not create the task twice; a changed briefing gets a new id
        const slot = resolveDraftRequestId(botTalkRequestSlots.get(draftKey), botTalkSignature(briefing), makeBotTalkRequestId);
        botTalkRequestSlots.set(draftKey, slot);
        const res = await submitBotTalkRequest({
          ...briefing,
          ...(slot.requestId ? { request_id: slot.requestId } : {}),
        });
        botTalkRequestSlots.delete(draftKey); // HTTP 200: this draft is spent, the next briefing starts a new id
        const replyText = res?.bot_reply || tr('office.sim.bot_reply_default');
        sim.triggerBotReply(bot.id, replyText, {
          project: res?.project || bot.project,
          taskId: res?.task_id,
          priority: botDialoguePriority,
          stage: res?.stage || targetStage,
          title: text,
        });
        const relayMsg = formatBotTalkToast(res, bot.project);
        // Sent: the draft is spent. Drop it before closing so the next visit to this Bot starts empty.
        botDialogueDrafts.delete(draftKey);
        closeBotDialogue();
        const newTaskId = res?.task_id;
        showFloorToast(relayMsg, newTaskId && typeof state.handlers.onOpenTask === 'function'
          ? { label: '查看任務', name: 'toast-open-task', onAction: () => state.handlers.onOpenTask(newTaskId) }
          : null);
        if (typeof state.handlers.onRefresh === 'function') {
          Promise.resolve(state.handlers.onRefresh()).catch(() => {});
        }
      } catch (err) {
        showError(err?.message || tr('office.talk.err_send'));
        sendBtn.disabled = false;
        botDialogueSubmitting = false;
      }
    };

    msgInp.addEventListener('input', () => {
      saveDraft();
      clearError();
      autoGrow();
    });
    msgInp.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter' || ev.shiftKey) return;
      // Enter that confirms an IME candidate is not a send
      if (ev.isComposing || ev.keyCode === 229) return;
      ev.preventDefault();
      submitTalk();
    });
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      submitTalk();
    });

    form.append(prioRow, inputRow, hintLine, errLine);
    const inbox = el(doc, 'div', 'of-ask-list of-npc-approvals');
    inbox.dataset.role = 'npc-approvals';
    botDialogueEl.append(head, inbox, form);
    renderNpcApprovals();
    botDialogueAutoGrow = autoGrow;
    autoGrow();
  }
}
