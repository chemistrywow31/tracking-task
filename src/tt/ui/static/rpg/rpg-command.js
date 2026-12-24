// ============================================================================
// rpg-command.js — what the owner decides and hands out from inside the guild: Emergency Bounty (the asks that
// wait on the owner, answered in place), the Project Scroll (one project's open tasks, its asks and a briefing box)
// and the guild's command-palette verbs.
//
// The rules for an answer and for a briefing (payload, request id, option groups, toast wording) are the pure
// functions of shared-command-defs.js, the dependency-free leaf the office re-exports: nothing about them is
// restated here, and no office module is ever loaded for them.
// ============================================================================

import { el, makeIcon } from './rpg-drawers.js';
import {
  ASK_ANSWER_MAX_CHARS,
  BLOCKED_ASKS_STALE_MS,
  BRIEFING_MAX_CHARS,
  askAnswerSignature,
  askSourceLabel,
  asksForProject,
  botTalkSignature,
  buildAskAnswerPayload,
  buildAskDisplayModel,
  flattenBriefing,
  formatAskAnsweredToast,
  formatAskErrorDetail,
  formatBotTalkToast,
  groupAskOptions,
  makeAskRequestId,
  makeBotTalkRequestId,
  resolveDraftRequestId,
  splitBlockedAsks,
} from './shared-command-defs.js';

const BLOCKED_ASKS_PATH = '/api/office/blocked-asks';
const BLOCKED_ASKS_ANSWER_PATH = '/api/office/blocked-asks/answer';
const BACKGROUND_REFRESH_MS = 30000;
const ANSWERED_KEEP = 5;
const PROJECT_VERB_LIMIT = 24;

// ---------------------------------------------------------------------------- pure helpers

// The asks the owner can answer here, in the order the server lists them. The shared split decides which ones
// those are (answerable, of a known kind, one per task).
export function answerableAsks(asks) {
  const list = Array.isArray(asks) ? asks : [];
  const { cards, taskAsks } = splitBlockedAsks(list);
  const keep = new Set([...cards, ...taskAsks.values()]);
  return list.filter((ask) => keep.has(ask));
}

// The asks feed could not be read: the open tasks that wait on the owner, taken from the task feed the view
// already has, in the same shape the server gives a task ask.
// `answeredAt` (ask id -> seconds) holds what the owner answered in this session: like the server, a task ask
// stays hidden until its task has moved on since the answer.
export function deriveLocalTaskAsks(tasks, ownerAliases = ['owner'], answeredAt = null) {
  const aliases = new Set((ownerAliases || []).map((a) => String(a || '').trim().toLowerCase()).filter(Boolean));
  const out = [];
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (!task || typeof task !== 'object' || task.id == null) continue;
    const answeredSec = answeredAt ? answeredAt.get(`tt_task:${task.id}`) : undefined;
    if (answeredSec !== undefined && (Number(task.last_at) || 0) <= answeredSec) continue;
    const state = String(task.state || '').trim().toLowerCase();
    if (state === 'closed' || state === 'done' || state === 'shipped' || state === 'merged' || task.paused) continue;
    const waitFor = String(task.wait_for || '').trim();
    const ownerWait = aliases.has(waitFor.toLowerCase());
    if (state !== 'decision' && state !== 'blocked' && !ownerWait) continue;
    const why = state === 'decision' ? '等你拍板' : ownerWait ? '等你回覆' : '流程卡住';
    const nextAction = String(task.next_action || '').trim();
    const id = String(task.id);
    out.push({
      ask_id: `tt_task:${id}`,
      kind: 'tt_task',
      bot_name: '',
      item_number: null,
      gate_id: null,
      task_id: id,
      project: String(task.project || '').trim(),
      title: String(task.title || id),
      context: [why, String(task.last_action || '').trim()].filter(Boolean).join(' · '),
      question: nextAction || waitFor || why,
      options: [],
      updated_at: Number(task.last_at) || 0,
      can_answer: true,
      snoozed: false,
      state,
      linked_task_ids: [],
      derived: true, // from the task feed, not from the asks feed
    });
  }
  return out;
}

// What the world shows for the pending asks: how many, which projects wait, which tasks carry one
export function summarizePendingAsks(asks) {
  const projectIds = new Set();
  const taskIds = new Set();
  let count = 0;
  for (const ask of Array.isArray(asks) ? asks : []) {
    if (!ask || typeof ask.ask_id !== 'string') continue;
    count += 1;
    const project = String(ask.project || '').trim();
    if (project) projectIds.add(project);
    if (ask.task_id != null && String(ask.task_id)) taskIds.add(String(ask.task_id));
    for (const linked of Array.isArray(ask.linked_task_ids) ? ask.linked_task_ids : []) {
      if (linked != null && String(linked)) taskIds.add(String(linked));
    }
  }
  return { count, projectIds: [...projectIds], taskIds: [...taskIds] };
}

// The stations the palette can send the camera to, in the order a task travels them
export const GUILD_VERB_STATIONS = Object.freeze([
  Object.freeze({ id: 'bounty_board', label: '懸賞板' }),
  Object.freeze({ id: 'emergency_beacon', label: '緊急懸賞信標' }),
  Object.freeze({ id: 'trial_anvil', label: '試煉鐵砧' }),
  Object.freeze({ id: 'appraisal_desk', label: '鑑定台' }),
  Object.freeze({ id: 'elder_spire', label: '長老塔' }),
  Object.freeze({ id: 'airship_dock', label: '飛空艇港' }),
]);

export const GUILD_VERB_DRAWERS = Object.freeze([
  Object.freeze({ id: 'wardrobe', label: '開啟更衣室' }),
  Object.freeze({ id: 'skills', label: '開啟技能書' }),
  Object.freeze({ id: 'bestiary', label: '開啟魔物圖鑑' }),
  Object.freeze({ id: 'guild', label: '開啟戰功榜' }),
]);

const CLOSED_TASK_STATES = new Set(['closed', 'done', 'shipped', 'merged']);

// Projects with at least one open task, in first-seen order
export function openTaskProjects(tasks) {
  const seen = new Set();
  const out = [];
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (!task || typeof task !== 'object') continue;
    if (CLOSED_TASK_STATES.has(String(task.state || task.status || '').trim().toLowerCase())) continue;
    const project = String(task.project || '').trim();
    if (!project || seen.has(project)) continue;
    seen.add(project);
    out.push(project);
  }
  return out;
}

// The guild's palette verbs for the world as it is right now. Plain data: { kind, id?, label }.
export function buildGuildCommandVerbs({ pendingCount = 0, tasks = [] } = {}) {
  const verbs = [];
  const pending = Math.max(0, Math.floor(Number(pendingCount) || 0));
  if (pending > 0) verbs.push({ kind: 'bounty', label: `打開緊急懸賞（${pending}）` });
  for (const project of openTaskProjects(tasks).slice(0, PROJECT_VERB_LIMIT)) {
    verbs.push({ kind: 'hero', id: project, label: `前往 ${project} 冒險者` });
  }
  for (const st of GUILD_VERB_STATIONS) verbs.push({ kind: 'station', id: st.id, label: `前往 ${st.label}` });
  for (const d of GUILD_VERB_DRAWERS) verbs.push({ kind: 'drawer', id: d.id, label: d.label });
  verbs.push({ kind: 'fit', label: '全景' });
  verbs.push({ kind: 'master', label: '切回會長' });
  return verbs;
}

// ---------------------------------------------------------------------------- project scroll: pure helpers

// The six pipeline steps a task stands on, as the guild names them (one table for the scroll and hover cards)
export const GUILD_STAGE_LABELS = Object.freeze({ plan: '懸賞', dev: '討伐', test: '試煉', review: '審核', c3: '長老', deploy: '啟航' });
const GUILD_STAGE_ORDER = Object.keys(GUILD_STAGE_LABELS);

// One project's open tasks grouped by the stage they stand on, in pipeline order. Within a stage: what waits on the
// owner, then failed checks, then stalled, then the rest; ties by task id, so the list never shuffles on a refresh.
// `tasks` rows: { taskId, title, stage, tier, flags: [...] }. A stage nothing stands on is left out.
export function groupProjectTasks(tasks) {
  const byStage = new Map(GUILD_STAGE_ORDER.map((id) => [id, []]));
  for (const row of Array.isArray(tasks) ? tasks : []) {
    if (!row || row.taskId == null) continue;
    const stage = byStage.has(row.stage) ? row.stage : 'dev';
    byStage.get(stage).push(row);
  }
  const weight = (row) => {
    const flags = Array.isArray(row.flags) ? row.flags : [];
    return (flags.includes('decision') ? 0 : flags.includes('cursed') ? 1 : flags.includes('enraged') ? 2 : 3);
  };
  const out = [];
  for (const stage of GUILD_STAGE_ORDER) {
    const rows = byStage.get(stage);
    if (rows.length === 0) continue;
    rows.sort((a, b) => weight(a) - weight(b) || String(a.taskId).localeCompare(String(b.taskId)));
    out.push({ stage, label: GUILD_STAGE_LABELS[stage], tasks: rows });
  }
  return out;
}

// A briefing's priority: P1, P2 or P3 (the bot-talk API also takes P0; the guild does not hand that one out)
export const BRIEF_PRIORITIES = Object.freeze([1, 2, 3]);
export const BRIEF_DEFAULT_PRIORITY = 1;

// The POST body of one project briefing without its request id, or the reason it cannot be sent yet. The API takes
// one line of 1-500 characters: a briefing typed on several lines is flattened first, and the limit is the
// flattened text's.
export function buildProjectBriefPayload(projectId, draft) {
  const project = String(projectId || '').trim();
  if (!project) return { ok: false, error: '找不到這個專案，請重新開啟專案捲軸' };
  const message = flattenBriefing(draft?.text);
  if (!message) return { ok: false, error: '請先輸入要交辦的內容' };
  if (message.length > BRIEFING_MAX_CHARS) {
    return { ok: false, error: `交辦內容請控制在 ${BRIEFING_MAX_CHARS} 字以內（目前 ${message.length} 字）` };
  }
  const priority = BRIEF_PRIORITIES.includes(draft?.priority) ? draft.priority : BRIEF_DEFAULT_PRIORITY;
  return { ok: true, payload: { message, project, target_role: 'dev', priority } };
}

const TASK_FLAG_LABELS = Object.freeze({ decision: '等你決定', cursed: 'CI 失敗', enraged: '停滯', sealed: '封印' });
const TASK_FLAG_CLASSES = Object.freeze({ decision: 'is-assist', cursed: 'is-cursed', enraged: 'is-enraged', sealed: 'is-sealed' });

function clockLabel(ms) {
  const d = new Date(Number(ms) || 0);
  const two = (n) => String(n).padStart(2, '0');
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

const ASK_KIND_LABELS = Object.freeze({ runner_item: 'Bot 提問', runner_gate: '決策關卡', tt_task: '任務等待' });

// ---------------------------------------------------------------------------- controller

// ctx: { doc, sim, callApi, showToast, getTasks, onChange, actions, now,
//        getProject, onBotTalk, onBriefSent, onOpenTask, onOpenProject }
//   actions: what the palette verbs and the scroll's buttons do, supplied by the view
//     { showBounty(), focusHero(projectId), focusStation(stationId), showDrawer(kind), fitMap(), backToMaster(),
//       focusTask(taskId, projectId), possess(projectId), openWardrobe(projectId) }
//   getProject(projectId): what the scroll shows of one project, read from the world as it is right now:
//     { projectId, classLabel, level, stateLabel, color, possessed, leadTaskId, tasks: [row], banner } or null
//   onBotTalk(payload): the host's POST /api/office/bot-talk; resolves with the JSON body, throws on a refusal
export function createRpgCommand(ctx = {}) {
  const doc = ctx.doc;
  const sim = ctx.sim;
  const callApi = typeof ctx.callApi === 'function' ? ctx.callApi : async () => null;
  const showToast = typeof ctx.showToast === 'function' ? ctx.showToast : () => {};
  const getTasks = typeof ctx.getTasks === 'function' ? ctx.getTasks : () => [];
  const onChange = typeof ctx.onChange === 'function' ? ctx.onChange : () => {};
  const actions = ctx.actions || {};
  const now = typeof ctx.now === 'function' ? ctx.now : () => Date.now();
  const getProject = typeof ctx.getProject === 'function' ? ctx.getProject : () => null;
  const onBotTalk = typeof ctx.onBotTalk === 'function' ? ctx.onBotTalk : null;
  const onBriefSent = typeof ctx.onBriefSent === 'function' ? ctx.onBriefSent : () => {};
  const onOpenTask = typeof ctx.onOpenTask === 'function' ? ctx.onOpenTask : null;
  const onOpenProject = typeof ctx.onOpenProject === 'function' ? ctx.onOpenProject : null;

  let disposed = false;
  let asks = [];
  let source = 'none'; // none | server | local
  let runnerAvailable = true;
  let partial = false;
  let loadedAt = 0;
  let loading = false;
  let reqSeq = 0; // latest wins: an answer or a newer fetch makes every older response stale
  let timer = 0;
  const drafts = new Map(); // ask_id -> { text, picks, submitting, error, request }
  const answered = []; // newest first: { askId, title, who, note }
  const answeredAt = new Map(); // ask id -> when it was answered (seconds), for the task-feed fallback
  const briefs = new Map(); // projectId -> { text, priority, submitting, error, request }
  const stats = { fetches: 0, answersSent: 0, answersOk: 0, sealStamps: 0, briefsSent: 0, briefsOk: 0 };

  // Drawer DOM: one root kept for the life of the view, cards reconciled by ask id
  let rootEl = null;
  let statusEl = null;
  let refreshBtn = null;
  let listEl = null;
  let answeredEl = null;
  const cards = new Map(); // ask_id -> { node, sig, refs }

  // Project scroll DOM: one root for the life of the view, re-pointed at the project it shows. Its ask cards are
  // its own nodes (never the bounty list's); the drafts behind them are the same ones.
  let scrollEl = null;
  let scrollProjectId = '';
  let scrollRefs = null;
  const scrollCards = new Map(); // ask_id -> { node, sig, refs }

  function draftFor(askId) {
    let draft = drafts.get(askId);
    if (!draft) {
      draft = { text: '', picks: {}, submitting: false, error: '', request: null };
      drafts.set(askId, draft);
    }
    return draft;
  }

  function pushToWorld() {
    const summary = summarizePendingAsks(asks);
    if (sim && typeof sim.setPendingAsks === 'function') {
      sim.setPendingAsks({ loaded: source !== 'none', ...summary });
    }
    onChange(summary.count);
  }

  function setAsks(next, nextSource) {
    asks = next;
    source = nextSource;
    loadedAt = now();
    const askById = new Map(asks.map((a) => [a.ask_id, a]));
    for (const [askId, draft] of drafts) {
      const nextAsk = askById.get(askId);
      if (!nextAsk) {
        if (!draft.submitting) drafts.delete(askId);
        continue;
      }
      const nextCardKey = `${nextAsk.card_id || ''}:${nextAsk.card_rev ?? ''}`;
      if (draft.cardKey !== undefined && draft.cardKey !== nextCardKey) {
        draft.picks = {};
        draft.request = null;
      }
      draft.cardKey = nextCardKey;
      if (draft.picks) {
        const validByGroup = new Map(
          groupAskOptions(nextAsk.options).map((g) => [String(g.key), new Set(g.options.map((o) => o.label))]),
        );
        for (const [gKey, pickedVal] of Object.entries(draft.picks)) {
          if (typeof pickedVal !== 'string') continue;
          const labels = validByGroup.get(String(gKey));
          if (!labels || !labels.has(pickedVal)) delete draft.picks[gKey];
        }
      }
    }
    pushToWorld();
    renderAll();
  }

  // Whichever of the two bodies exists is brought in line; the one that is not on screen costs a signature compare
  function renderAll() {
    renderDrawer();
    renderScroll();
  }

  function useLocalAsks() {
    runnerAvailable = false;
    partial = false;
    setAsks(answerableAsks(localAsks()), 'local');
  }

  // The task-feed stand-in for the asks feed, without what the owner already answered here
  function localAsks() {
    return deriveLocalTaskAsks(getTasks(), ['owner'], answeredAt);
  }

  // Read the asks. `force` asks the server to skip its 12 second cache (the refresh button, and right after an
  // answer). A failed read falls back to the task feed; a response that is no longer the newest is dropped.
  async function refresh({ force = false } = {}) {
    if (disposed) return false;
    reqSeq += 1;
    const seq = reqSeq;
    loading = true;
    stats.fetches += 1;
    renderStatus();
    let res = null;
    try {
      res = await callApi(force ? `${BLOCKED_ASKS_PATH}?refresh=1` : BLOCKED_ASKS_PATH);
    } catch {
      res = null;
    }
    if (disposed || seq !== reqSeq) return false;
    loading = false;
    if (res && res.ok !== false && Array.isArray(res.asks)) {
      runnerAvailable = res.runner_available !== false;
      partial = res.partial === true;
      setAsks(answerableAsks(res.asks), 'server');
      return true;
    }
    useLocalAsks();
    return false;
  }

  // Called whenever the view gets a new task feed, and by the background timer
  function ensureFresh() {
    if (disposed || loading) return;
    if (source === 'local') {
      // Keep the fallback list in step with the task feed while the asks feed is away
      const next = answerableAsks(localAsks());
      const sameList = next.length === asks.length && next.every((a, i) => a.ask_id === asks[i].ask_id);
      if (!sameList) {
        asks = next;
        pushToWorld();
        renderAll();
      }
    }
    if (now() - loadedAt >= BLOCKED_ASKS_STALE_MS) refresh();
  }

  function handleAnswered(ask, res) {
    stats.answersOk += 1;
    const note = formatAskAnsweredToast(res, ask);
    asks = asks.filter((a) => a.ask_id !== ask.ask_id);
    answeredAt.set(ask.ask_id, Math.floor(now() / 1000));
    drafts.delete(ask.ask_id);
    answered.unshift({ askId: ask.ask_id, title: String(ask.title || ask.ask_id), who: askSourceLabel(ask), note });
    answered.length = Math.min(answered.length, ANSWERED_KEEP);
    pushToWorld(); // the seal icons and the beacon follow in this same frame
    if (sim && typeof sim.playSealStamp === 'function') {
      sim.playSealStamp();
      stats.sealStamps += 1;
    }
    showToast(note, 4.2);
    renderAll();
    // Read the list again past the server cache. This is the newest request from here on, so a fetch that was
    // already in the air (and may still list the answered ask) is dropped when it lands.
    refresh({ force: true });
  }

  // The owner pressed the send button on one card. Nothing else ever calls this.
  async function submit(askId) {
    if (disposed) return false;
    const ask = asks.find((a) => a.ask_id === askId);
    if (!ask) return false;
    const draft = draftFor(askId);
    if (draft.submitting) return false; // a second click while the first is on its way
    const probe = buildAskAnswerPayload(ask, draft, '');
    if (!probe.ok) {
      draft.error = probe.error;
      renderAll();
      return false;
    }
    // One request id per draft: sending the same answer again reuses it, so the server answers from its record
    draft.request = resolveDraftRequestId(draft.request, askAnswerSignature(probe.payload), makeAskRequestId);
    const built = buildAskAnswerPayload(ask, draft, draft.request.requestId);
    draft.submitting = true;
    draft.error = '';
    stats.answersSent += 1;
    renderAll();
    let res = null;
    try {
      res = await callApi(BLOCKED_ASKS_ANSWER_PATH, built.payload);
    } catch (err) {
      res = { ok: false, message: err?.message || '' };
    }
    if (disposed) return false;
    draft.submitting = false;
    if (res && res.ok === true) {
      handleAnswered(ask, res);
      return true;
    }
    if (res && (res.code === 'ask_changed' || (res.status === 409 && !res.code))) {
      draft.picks = {};
      draft.request = null;
      draft.error = '題目已更新，已重新載入最新內容';
      showToast('題目已更新，已重新載入最新內容');
      renderAll();
      refresh({ force: true });
      return false;
    }
    const hasMsg = res && typeof res.message === 'string' && res.message && res.message !== 'offline';
    const why = hasMsg ? formatAskErrorDetail(res, '') : (typeof res?.detail === 'string' ? res.detail.trim() : '');
    draft.error = why ? `送出失敗：${why}` : '送出失敗，請再送一次（會沿用同一筆送出編號，不會重複回覆）';
    renderAll();
    return false;
  }

  // ------------------------------------------------------------------ drawer

  function statusText() {
    if (source === 'none') return loading ? '讀取等你決定的提問中' : '尚未讀取提問';
    const head = asks.length > 0 ? `${asks.length} 件等你決定` : '沒有等你決定的提問';
    const tail = [];
    if (source === 'local') tail.push('提問服務無回應，改列任務帳本中等你決定的項目');
    else if (!runnerAvailable) tail.push('未偵測到派工通道，只列任務帳本的提問');
    else if (partial) tail.push('部分來源沒有回應');
    tail.push(loading ? '更新中' : `更新於 ${clockLabel(loadedAt)}`);
    return `${head} · ${tail.join(' · ')}`;
  }

  function renderStatus() {
    if (!statusEl) return;
    const text = statusText();
    if (statusEl.textContent !== text) statusEl.textContent = text;
    if (refreshBtn) refreshBtn.disabled = loading;
  }

  // What a card shows; a change here rebuilds that one card and no other
  function cardSignature(ask, draft) {
    const od = ask.original_demand && typeof ask.original_demand === 'object'
      ? [ask.original_demand.id || '', ask.original_demand.title || '', ask.original_demand.order_label || '']
      : null;
    return JSON.stringify([
      ask.kind, ask.title, ask.context, ask.background || '', ask.question, ask.recommendation_reason || '',
      ask.project, ask.project_label || '', ask.task_title || '', od, ask.bot_name, ask.snoozed === true,
      ask.item_number, ask.derived === true, ask.card_id || '', ask.card_rev ?? null,
      (Array.isArray(ask.options) ? ask.options : []).map((o) => [o?.label, o?.detail, o?.recommended === true, o?.group_index]),
      draft.submitting === true, draft.error || '',
    ]);
  }

  function syncPickButtons(refs, draft) {
    for (const entry of refs.optionButtons) {
      const pickedVal = draft.picks[entry.group];
      const picked = pickedVal === entry.label || pickedVal === entry.index;
      entry.btn.classList.toggle('is-picked', picked);
      entry.btn.setAttribute('aria-pressed', String(picked));
    }
  }

  function fillCard(node, ask, draft) {
    const cardKey = `${ask.card_id || ''}:${ask.card_rev ?? ''}`;
    if (draft.cardKey !== undefined && draft.cardKey !== cardKey) {
      draft.picks = {};
      draft.request = null;
    }
    draft.cardKey = cardKey;
    const who = askSourceLabel(ask);
    const refs = { optionButtons: [], textEl: null, sendBtn: null };
    node.className = `rpg-ask-card${ask.snoozed ? ' is-snoozed' : ''}${draft.submitting ? ' is-sending' : ''}`;
    node.dataset.askId = ask.ask_id;
    node.dataset.askKind = ask.kind;

    const model = buildAskDisplayModel(ask);
    const head = el(doc, 'div', 'rpg-ask-head');
    const ref = ask.kind === 'runner_item' && ask.item_number != null ? `#${ask.item_number}` : '';
    head.append(
      el(doc, 'span', 'rpg-ask-kind', ask.snoozed ? '已延後' : (ASK_KIND_LABELS[ask.kind] || '提問')),
      el(doc, 'strong', 'rpg-ask-who', who),
    );
    const projDisplay = model.projectLabel || ask.project || '';
    const metaBits = [projDisplay && projDisplay !== who ? projDisplay : '', ref].filter(Boolean);
    if (metaBits.length > 0) head.append(el(doc, 'span', 'rpg-ask-meta', metaBits.join(' · ')));
    const body = [head, el(doc, 'h4', 'rpg-ask-title', ask.title || ask.ask_id)];
    if (model.originalDemand) {
      const prefix = model.originalDemand.orderLabel ? `${model.originalDemand.orderLabel} · ` : '';
      body.push(el(doc, 'p', 'rpg-ask-demand', `${prefix}原始需求：${model.originalDemand.title}`));
    }
    if (model.background) body.push(el(doc, 'p', 'rpg-ask-context', model.background));
    if (model.question) body.push(el(doc, 'p', 'rpg-ask-question', model.question));
    if (model.recommendationReason) body.push(el(doc, 'p', 'rpg-ask-rec-reason', model.recommendationReason));

    const groups = model.optionGroups;
    for (const group of groups) {
      const box = el(doc, 'div', 'rpg-ask-options');
      box.setAttribute('role', 'group');
      box.setAttribute('aria-label', group.question || '回覆選項');
      if (groups.length > 1 && group.question) box.append(el(doc, 'span', 'rpg-ask-group', group.question));
      for (const opt of group.options) {
        const btn = el(doc, 'button', `rpg-ask-opt${opt.recommended ? ' is-recommended' : ''}`);
        btn.type = 'button';
        btn.dataset.askOption = String(opt.index);
        btn.disabled = draft.submitting;
        const optLine = el(doc, 'span', 'rpg-ask-opt-line');
        optLine.append(el(doc, 'span', 'rpg-ask-opt-label', opt.label));
        if (opt.recommended) optLine.append(el(doc, 'span', 'rpg-ask-rec', '建議'));
        btn.append(optLine);
        if (opt.detail) btn.append(el(doc, 'span', 'rpg-ask-opt-detail', opt.detail));
        btn.addEventListener('click', () => {
          // Pick (or un-pick) one option of this group by label so option reordering preserves intent.
          if (draft.submitting) return;
          if (draft.picks[group.key] === opt.label || draft.picks[group.key] === opt.index) delete draft.picks[group.key];
          else draft.picks[group.key] = opt.label;
          syncPickButtons(refs, draft);
        });
        refs.optionButtons.push({ btn, group: group.key, index: opt.index, label: opt.label });
        box.append(btn);
      }
      body.push(box);
    }

    const textEl = el(doc, 'textarea', 'rpg-input rpg-ask-text');
    textEl.rows = 2;
    textEl.maxLength = ASK_ANSWER_MAX_CHARS;
    textEl.placeholder = groups.length > 0 ? '補充說明（可留空，只選選項）' : '輸入你的回覆';
    textEl.setAttribute('aria-label', `回覆 ${who}`);
    textEl.value = draft.text;
    textEl.disabled = draft.submitting;
    textEl.addEventListener('input', () => {
      draft.text = String(textEl.value || '');
    });
    refs.textEl = textEl;
    body.push(textEl);

    if (draft.error) {
      const err = el(doc, 'p', 'rpg-ask-error', draft.error);
      err.setAttribute('role', 'alert');
      body.push(err);
    }

    const actionsRow = el(doc, 'div', 'rpg-ask-actions');
    const sendBtn = el(doc, 'button', 'rpg-btn is-gold rpg-ask-send');
    sendBtn.type = 'button';
    sendBtn.dataset.askSend = ask.ask_id;
    sendBtn.disabled = draft.submitting;
    sendBtn.append(makeIcon(doc, 'seal', 13), el(doc, 'span', null, draft.submitting ? '送出中' : '送出回覆並喚醒'));
    sendBtn.addEventListener('click', () => {
      submit(ask.ask_id);
    });
    refs.sendBtn = sendBtn;
    actionsRow.append(sendBtn);
    body.push(actionsRow);

    node.replaceChildren(...body);
    syncPickButtons(refs, draft);
    return refs;
  }

  function renderAnswered() {
    if (!answeredEl) return;
    const sig = answered.map((a) => a.askId).join('|');
    if (answeredEl.dataset.sig === sig) return;
    answeredEl.dataset.sig = sig;
    answeredEl.hidden = answered.length === 0;
    const nodes = [];
    if (answered.length > 0) nodes.push(el(doc, 'h4', 'rpg-ask-section', '本次已回覆'));
    for (const item of answered) {
      const card = el(doc, 'article', 'rpg-ask-card is-answered');
      card.dataset.askAnswered = item.askId;
      const head = el(doc, 'div', 'rpg-ask-head');
      head.append(el(doc, 'span', 'rpg-ask-kind is-done', '已回覆'), el(doc, 'strong', 'rpg-ask-who', item.who));
      card.append(head, el(doc, 'h4', 'rpg-ask-title', item.title), el(doc, 'p', 'rpg-ask-context', item.note));
      nodes.push(card);
    }
    answeredEl.replaceChildren(...nodes);
  }

  // Bring the drawer in line with the asks. Cards are matched by ask id: a card whose ask did not change is left
  // alone (its text box keeps focus and caret), and the list itself is only re-laid when its order changed.
  function renderDrawer() {
    if (!rootEl) return;
    renderStatus();
    reconcileCards(listEl, cards, asks);
    renderAnswered();
  }

  function reconcileCards(list, cards, asks, heading = '') {
    const order = asks.map((a) => a.ask_id).join('\n');
    for (const askId of [...cards.keys()]) {
      if (!asks.some((a) => a.ask_id === askId)) cards.delete(askId);
    }
    for (const ask of asks) {
      const draft = draftFor(ask.ask_id);
      const sig = cardSignature(ask, draft);
      let card = cards.get(ask.ask_id);
      if (!card) {
        card = { node: el(doc, 'article', 'rpg-ask-card'), sig: '', refs: null };
        cards.set(ask.ask_id, card);
      }
      if (card.sig !== sig) {
        card.sig = sig;
        card.refs = fillCard(card.node, ask, draft);
      }
    }
    if (order === list.dataset.order) return;
    list.dataset.order = order;
    if (!asks.length) {
      list.replaceChildren(el(doc, 'div', 'rpg-empty', '目前沒有等你決定的提問，信標維持待命。'));
      return;
    }
    const nodes = asks.map((a) => cards.get(a.ask_id).node);
    if (heading) nodes.unshift(el(doc, 'h4', 'rpg-ask-section', heading + ' · ' + asks.length));
    list.replaceChildren(...nodes);
  }

  function ensureRoot() {
    if (rootEl) return rootEl;
    rootEl = el(doc, 'div', 'rpg-ask-root');
    rootEl.dataset.rpgBounty = '1';
    const bar = el(doc, 'div', 'rpg-ask-bar');
    statusEl = el(doc, 'span', 'rpg-ask-status', '');
    statusEl.setAttribute('role', 'status');
    refreshBtn = el(doc, 'button', 'rpg-mini-btn rpg-ask-refresh');
    refreshBtn.type = 'button';
    refreshBtn.append(makeIcon(doc, 'refresh', 11), el(doc, 'span', null, '重新整理'));
    refreshBtn.addEventListener('click', () => {
      refresh({ force: true });
    });
    bar.append(statusEl, refreshBtn);
    listEl = el(doc, 'div', 'rpg-ask-list');
    answeredEl = el(doc, 'div', 'rpg-ask-answered');
    answeredEl.hidden = true;
    rootEl.append(bar, listEl, answeredEl);
    return rootEl;
  }

  // Put the bounty list into the drawer body. Called again while it is already there, it only reconciles.
  function mountDrawer(bodyEl) {
    const root = ensureRoot();
    if (root.parentNode !== bodyEl) {
      // Back on screen: what was typed or picked meanwhile on the project scroll's copy of a card shows here too
      for (const card of cards.values()) card.sig = '';
      bodyEl.replaceChildren(root);
    }
    renderDrawer();
    refreshIfStale();
  }

  // Opening either body reads the asks unless what is shown is fresh (the server caches for the same span)
  function refreshIfStale() {
    if (!loading && (source === 'none' || now() - loadedAt >= BLOCKED_ASKS_STALE_MS)) refresh();
  }

  // ------------------------------------------------------------------ project scroll

  function briefFor(projectId) {
    if (!briefs.has(projectId)) {
      briefs.set(projectId, { text: '', priority: BRIEF_DEFAULT_PRIORITY, submitting: false, error: '', request: null });
    }
    return briefs.get(projectId);
  }

  async function submitBrief(projectId) {
    if (disposed || !onBotTalk) return false;
    const draft = briefFor(projectId);
    if (draft.submitting) return false;
    const built = buildProjectBriefPayload(projectId, draft);
    if (!built.ok) {
      draft.error = built.error;
      syncBrief();
      return false;
    }
    draft.request = resolveDraftRequestId(draft.request, botTalkSignature(built.payload), makeBotTalkRequestId);
    if (!draft.request.requestId) {
      draft.error = '無法產生交辦編號，請稍後再試';
      syncBrief();
      return false;
    }
    draft.submitting = true;
    draft.error = '';
    stats.briefsSent += 1;
    syncBrief();
    let res;
    try {
      res = await onBotTalk({ ...built.payload, request_id: draft.request.requestId });
    } catch (err) {
      res = { ok: false, message: err?.message };
    }
    if (disposed) return false;
    draft.submitting = false;
    if (!res?.ok || !res.task_id) {
      draft.error = res?.message || '交辦失敗，請再送一次（沿用原交辦編號）';
      syncBrief();
      return false;
    }
    stats.briefsOk += 1;
    briefs.delete(projectId);
    syncBrief();
    showToast(formatBotTalkToast(res, projectId), 4.2);
    onBriefSent(res);
    return true;
  }

  function button(cls, label, run) {
    const btn = el(doc, 'button', cls, label);
    btn.type = 'button';
    btn.addEventListener('click', run);
    return btn;
  }

  function syncBrief() {
    if (!scrollRefs) return;
    const draft = briefFor(scrollProjectId);
    const { text, send, error, priorities, count } = scrollRefs;
    if (text.value !== draft.text) text.value = draft.text;
    text.disabled = draft.submitting;
    const length = flattenBriefing(draft.text).length;
    count.textContent = length + ' / ' + BRIEFING_MAX_CHARS;
    error.textContent = draft.error;
    error.hidden = !draft.error;
    send.disabled = !onBotTalk || draft.submitting || !length || length > BRIEFING_MAX_CHARS;
    send.textContent = draft.submitting ? '交辦中' : '交辦給此專案';
    for (const [priority, btn] of priorities) {
      btn.disabled = draft.submitting;
      btn.classList.toggle('is-active', draft.priority === priority);
      btn.setAttribute('aria-pressed', String(draft.priority === priority));
    }
  }

  function buildScroll(projectId) {
    scrollProjectId = projectId;
    scrollCards.clear();
    scrollEl = el(doc, 'div', 'rpg-scroll');
    scrollEl.dataset.rpgProject = projectId;
    const head = el(doc, 'div', 'rpg-scroll-head');
    const tasks = el(doc, 'div', 'rpg-qp-list');
    const pending = el(doc, 'div', 'rpg-ask-list');
    const brief = el(doc, 'div', 'rpg-scroll-brief');
    const label = el(doc, 'h4', 'rpg-ask-section', '快速交辦');
    const count = el(doc, 'span', 'rpg-scroll-count');
    label.append(count);
    const text = el(doc, 'textarea', 'rpg-input rpg-brief-text');
    text.rows = 2;
    text.maxLength = BRIEFING_MAX_CHARS;
    text.placeholder = '輸入任務內容，可分行';
    text.setAttribute('aria-label', '交辦內容');
    text.addEventListener('input', () => {
      const draft = briefFor(projectId);
      draft.text = text.value;
      draft.error = '';
      syncBrief();
    });
    const error = el(doc, 'p', 'rpg-ask-error');
    error.setAttribute('role', 'alert');
    const bar = el(doc, 'div', 'rpg-scroll-bar');
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', '交辦優先度');
    const priorities = new Map();
    for (const priority of BRIEF_PRIORITIES) {
      const btn = button('rpg-chip-btn', 'P' + priority, () => {
        briefFor(projectId).priority = priority;
        syncBrief();
      });
      priorities.set(priority, btn);
      bar.append(btn);
    }
    const send = button('rpg-btn is-gold rpg-brief-send', '', () => submitBrief(projectId));
    bar.append(send);
    brief.append(label, text, error, bar);
    const actionsRow = el(doc, 'div', 'rpg-scroll-actions');
    const possess = button('rpg-btn rpg-possess', '', () => {
      if (getProject(projectId)?.possessed) actions.backToMaster();
      else actions.possess(projectId);
    });
    actionsRow.append(possess, button('rpg-btn rpg-dress', '換裝', () => actions.openWardrobe(projectId)));
    scrollRefs = { head, tasks, pending, text, count, error, send, priorities, possess };
    scrollEl.append(head, tasks, pending, brief, actionsRow);
    syncBrief();
  }

  function renderScroll() {
    if (!scrollEl) return;
    const project = getProject(scrollProjectId);
    if (!project) return;
    const { projectId, classLabel, level, stateLabel, leadTaskId, tasks, banner } = project;
    const refs = scrollRefs;
    refs.possess.textContent = project.possessed ? '切回會長' : '附身操作';
    const lead = tasks.find((row) => row.taskId === leadTaskId);
    const headSig = JSON.stringify([classLabel, level, stateLabel, lead]);
    if (refs.head.dataset.sig !== headSig) {
      refs.head.dataset.sig = headSig;
      const name = el(doc, 'strong', 'rpg-scroll-name', projectId);
      const swatch = el(doc, 'span', 'rpg-banner-swatch');
      swatch.style.background = project.color;
      const title = el(doc, 'div', 'rpg-scroll-bar');
      title.append(swatch, name, el(doc, 'span', 'rpg-tier-badge is-hero', 'Lv.' + level));
      refs.head.replaceChildren(title, el(doc, 'span', 'rpg-hc-meta', classLabel + ' · ' + stateLabel));
      if (lead) {
        const focus = button('rpg-qp-task rpg-scroll-focus', '', () => actions.focusTask(leadTaskId));
        focus.append(makeIcon(doc, 'follow', 13), el(doc, 'span', 'rpg-qp-task-title', '目前任務 · ' + lead.title));
        refs.head.append(focus);
      }
    }
    const taskSig = JSON.stringify([tasks, banner]);
    if (refs.tasks.dataset.sig !== taskSig) {
      refs.tasks.dataset.sig = taskSig;
      refs.tasks.replaceChildren(el(doc, 'h4', 'rpg-ask-section', '開啟任務 · ' + tasks.length));
      for (const group of groupProjectTasks(tasks)) {
        const section = el(doc, 'div', 'rpg-scroll-stage');
        section.append(el(doc, 'span', 'rpg-qp-task-stage', group.label));
        for (const task of group.tasks) {
          const row = button('rpg-qp-task', '', () => onOpenTask?.(task.taskId));
          row.dataset.rpgTask = task.taskId;
          row.title = task.title;
          row.append(el(doc, 'span', 'rpg-tier-badge is-t' + task.tier, 'T' + task.tier),
            el(doc, 'span', 'rpg-qp-task-title', task.title));
          for (const flag of task.flags) {
            if (TASK_FLAG_LABELS[flag]) row.append(el(doc, 'span', 'rpg-affix-chip ' + TASK_FLAG_CLASSES[flag], TASK_FLAG_LABELS[flag]));
          }
          section.append(row);
        }
        refs.tasks.append(section);
      }
      if (banner && onOpenProject) {
        refs.tasks.append(button('rpg-mini-btn', '在任務列表篩選此專案', () => onOpenProject(banner)));
      }
    }
    const waiting = asksOfProject(projectId);
    refs.pending.hidden = !waiting.length;
    reconcileCards(refs.pending, scrollCards, waiting, '待決卡點');
  }

  function mountScroll(bodyEl, projectId) {
    if (scrollProjectId !== projectId || !scrollEl) buildScroll(projectId);
    if (scrollEl.parentNode !== bodyEl) {
      for (const card of scrollCards.values()) card.sig = '';
      bodyEl.replaceChildren(scrollEl);
      bodyEl.scrollTop = 0;
    }
    renderScroll();
    refreshIfStale();
  }

  // ------------------------------------------------------------------ palette verbs

  function paletteCommands() {
    const verbs = buildGuildCommandVerbs({ pendingCount: asks.length, tasks: getTasks() });
    const call = (name, ...args) => {
      if (typeof actions[name] === 'function') actions[name](...args);
    };
    return verbs.map((verb) => {
      let run = () => {};
      if (verb.kind === 'bounty') run = () => call('showBounty');
      else if (verb.kind === 'hero') run = () => call('focusHero', verb.id);
      else if (verb.kind === 'station') run = () => call('focusStation', verb.id);
      else if (verb.kind === 'drawer') run = () => call('showDrawer', verb.id);
      else if (verb.kind === 'fit') run = () => call('fitMap');
      else if (verb.kind === 'master') run = () => call('backToMaster');
      return { label: verb.label, run, group: '公會' };
    });
  }

  // ------------------------------------------------------------------ lifecycle

  function start() {
    if (disposed) return;
    refresh();
    if (!timer && typeof globalThis.setInterval === 'function') {
      timer = globalThis.setInterval(() => {
        if (doc && doc.hidden) return;
        ensureFresh();
      }, BACKGROUND_REFRESH_MS);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }
  }

  function dispose() {
    disposed = true;
    reqSeq += 1;
    if (timer && typeof globalThis.clearInterval === 'function') globalThis.clearInterval(timer);
    timer = 0;
    cards.clear();
    drafts.clear();
    scrollCards.clear();
    briefs.clear();
    scrollEl = null;
    scrollRefs = null;
    scrollProjectId = '';
    rootEl = null;
    statusEl = null;
    refreshBtn = null;
    listEl = null;
    answeredEl = null;
  }

  function asksOfProject(projectId) {
    return asksForProject(asks, projectId);
  }

  function getDebugState() {
    return {
      source,
      loading,
      runnerAvailable,
      count: asks.length,
      askIds: asks.map((a) => a.ask_id),
      answered: answered.map((a) => a.askId),
      sending: [...drafts.entries()].filter(([, d]) => d.submitting).map(([id]) => id),
      requestIds: Object.fromEntries([...drafts.entries()].filter(([, d]) => d.request).map(([id, d]) => [id, d.request.requestId])),
      scroll: {
        projectId: scrollProjectId,
        briefs: Object.fromEntries([...briefs.entries()].map(([pid, b]) => [pid, {
          chars: b.text.length,
          priority: b.priority,
          submitting: b.submitting,
          error: b.error,
          requestId: b.request ? b.request.requestId : '',
        }])),
      },
      stats: { ...stats },
    };
  }

  return {
    start,
    dispose,
    refresh,
    ensureFresh,
    submit,
    submitBrief,
    mountDrawer,
    mountScroll,
    renderDrawer,
    renderScroll,
    paletteCommands,
    asksOfProject,
    getCount: () => asks.length,
    getAsks: () => asks.slice(),
    getDraft: (askId) => draftFor(askId),
    getBrief: (projectId) => briefFor(projectId),
    getDebugState,
  };
}
