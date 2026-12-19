// shared-command-defs.js — the rules for answering a blocked ask and for briefing a project, shared by the Office
// World (?view=office) and the Magitech Guild (?view=rpg).
//
// A leaf with no import at all: pure functions and constants, no DOM, no fetch, no state. It lives in static/rpg/
// because that directory is served under both /rpg/ and /static/rpg/, so the office (served from /office/) reaches
// it as '../rpg/shared-command-defs.js' and the guild as './shared-command-defs.js', on disk and over HTTP alike;
// a file at the static root is served only when the server lists it by name.
// office/office-chrome-defs.js re-exports every name below unchanged, so the office's public surface is what it was.

// ---------------------------------------------------------------- blocked asks (answer a stuck agent in place)

export const ASK_ANSWER_MAX_CHARS = 2000;
export const ASK_OPTION_MAX_CHARS = 300;
export const BLOCKED_ASKS_STALE_MS = 12000;

// A request id the server accepts (8-64 of [A-Za-z0-9_-], never starting with "-"), with or without crypto.randomUUID
export function makeAskRequestId(cryptoObj = globalThis.crypto, now = Date.now(), rand = Math.random) {
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') return cryptoObj.randomUUID();
  const tail = Array.from({ length: 3 }, () => Math.floor(rand() * 0xffffffff).toString(36)).join('');
  return `ask-${Math.max(0, Math.floor(now)).toString(36)}-${tail}`.slice(0, 64);
}

// P2-10: one request id per draft. Sending the same draft again (a retry after a network error or a timeout) reuses
// the id, so a first attempt that did reach the server is answered from its record instead of creating a second
// task or a second reply. The id changes only when the content does; the caller drops the slot after an HTTP 200.
// `slot` is { requestId, signature } or null; `makeId` may return '' when no id can be made (then none is sent).
export function resolveDraftRequestId(slot, signature, makeId) {
  if (slot && typeof slot.requestId === 'string' && slot.requestId && slot.signature === signature) return slot;
  const made = typeof makeId === 'function' ? makeId() : '';
  return { requestId: typeof made === 'string' ? made : '', signature };
}

// Everything a briefing sends except its request id: two sends with the same signature are the same draft
export function botTalkSignature(payload = {}) {
  return JSON.stringify([
    payload.message, payload.project, payload.target_role, payload.agent_id, payload.agent_name, payload.priority,
  ]);
}

// What the toast says after a briefing. "queued" means the send is still on its way (its real result lands in
// the task's events), so it is never worded as a hand-off that already happened
export function formatBotTalkToast(res, fallbackLabel = '') {
  const label = res?.task_id || fallbackLabel || '';
  const status = res?.relay?.status || 'task_only';
  if (status === 'queued') return `已建立任務並排入送出佇列（${res?.relay?.target || label}）`;
  if (status === 'dispatched') return `已建立任務並背景喚醒（${label}）`;
  return `已建立任務排隊（${label}）`;
}

// Same for an answer to a blocked ask: the POST body without its request id
export function askAnswerSignature(payload = {}) {
  const { request_id: _ignored, ...rest } = payload || {};
  return JSON.stringify(Object.keys(rest).sort().map((k) => [k, rest[k]]));
}

// The bot-talk endpoint only takes a UUID; without crypto.randomUUID the request goes out with no id at all
export function makeBotTalkRequestId(cryptoObj = globalThis.crypto) {
  return cryptoObj && typeof cryptoObj.randomUUID === 'function' ? cryptoObj.randomUUID() : '';
}

// Options grouped by the sub-question they answer (one pick per group); `index` is the option's place in ask.options
export function groupAskOptions(options) {
  const groups = [];
  const byKey = new Map();
  (Array.isArray(options) ? options : []).forEach((opt, index) => {
    if (!opt || typeof opt.label !== 'string' || !opt.label.trim()) return;
    const key = Number.isInteger(opt.group_index) ? opt.group_index : 0;
    if (!byKey.has(key)) {
      const group = { key, question: typeof opt.group === 'string' ? opt.group : '', options: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    byKey.get(key).options.push({
      index,
      label: opt.label,
      detail: typeof opt.detail === 'string' ? opt.detail : '',
      recommended: opt.recommended === true,
    });
  });
  return groups;
}

// The picked options on one line: the label alone for a single question, "question：label；…" for several
export function describeAskPicks(ask, picks) {
  const groups = groupAskOptions(ask?.options);
  const chosen = [];
  for (const group of groups) {
    const picked = group.options.find((o) => o.index === (picks || {})[group.key]);
    if (!picked) continue;
    chosen.push(groups.length > 1 && group.question ? `${group.question}：${picked.label}` : picked.label);
  }
  return chosen.join('；').slice(0, ASK_OPTION_MAX_CHARS);
}

// The POST body for one answer, or the reason it cannot be sent yet
export function buildAskAnswerPayload(ask, draft, requestId) {
  if (!ask || typeof ask.ask_id !== 'string') return { ok: false, error: '找不到這則提問，請重新整理' };
  const text = String(draft?.text || '').trim();
  const selected = describeAskPicks(ask, draft?.picks);
  if (!text && !selected) {
    return { ok: false, error: groupAskOptions(ask.options).length > 0 ? '請先選一個選項或輸入回覆' : '請先輸入回覆內容' };
  }
  if (text.length > ASK_ANSWER_MAX_CHARS) {
    return { ok: false, error: `回覆請控制在 ${ASK_ANSWER_MAX_CHARS} 字以內（目前 ${text.length} 字）` };
  }
  const payload = { kind: ask.kind, ask_id: ask.ask_id, selected_option: selected, answer_text: text, request_id: requestId };
  if (ask.kind === 'runner_item') {
    payload.bot_name = ask.bot_name;
    payload.item_number = ask.item_number;
  } else if (ask.kind === 'runner_gate') {
    payload.gate_id = ask.gate_id;
  } else if (ask.kind === 'tt_task') {
    payload.task_id = ask.task_id;
  } else {
    return { ok: false, error: '這類提問無法在這裡回覆' };
  }
  return { ok: true, payload };
}

// Asked by an agent (a card of its own) vs. a tracked task waiting on the owner (answered from its own row)
export function splitBlockedAsks(asks) {
  const cards = [];
  const taskAsks = new Map();
  for (const ask of Array.isArray(asks) ? asks : []) {
    if (!ask || typeof ask.ask_id !== 'string' || ask.can_answer === false) continue;
    if (ask.kind === 'tt_task') {
      if (ask.task_id) taskAsks.set(String(ask.task_id), ask);
    } else if (ask.kind === 'runner_item' || ask.kind === 'runner_gate') {
      cards.push(ask);
    }
  }
  return { cards, taskAsks };
}

export function asksForProject(cards, projectId) {
  if (!projectId) return [];
  return (Array.isArray(cards) ? cards : []).filter((a) => a && a.project === projectId);
}

// Who is asking, as shown on the card and in the toast
export function askSourceLabel(ask) {
  return ask?.bot_name || ask?.project || (ask?.kind === 'runner_gate' ? '決策關卡' : '任務');
}

// What the toast says after an answer: it only claims a wake-up when one was really dispatched
export function formatAskAnsweredToast(result, ask) {
  const who = result?.bot_name || askSourceLabel(ask);
  if (result?.delivery === 'dispatched') return `已回覆 ${who} 並喚醒繼續處理`;
  return `已記錄回覆：${ask?.title || who}（尚未設定喚醒通道）`;
}

// ---------------------------------------------------------------- briefings (POST /api/office/bot-talk)

// The bot-talk API takes one line of text (control characters, line breaks included, are refused). A briefing written
// on several lines is sent with its lines joined by a full-width slash, so each line stays readable as its own item.
export const BRIEFING_MAX_CHARS = 500;
export const BRIEFING_LINE_JOINER = ' ／ ';

export function flattenBriefing(text) {
  return String(text ?? '')
    .split(/\r\n|\r|\n/)
    // eslint-disable-next-line no-control-regex
    .map((line) => line.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(BRIEFING_LINE_JOINER);
}
