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
export const ASK_OPTION_MAX_CHARS = 1200;
export const ASK_MAX_OPTIONS = 12;
export const ASK_BG_COLLAPSE_CHARS = 700;
export const ASK_BG_COLLAPSE_LINES = 8;
export const BLOCKED_ASKS_STALE_MS = 12000;

const ASK_OPT_BULLET_RE = /^(?:[-*+]\s+|\d+[.)]\s+)/;
const ASK_OPT_NUM_PREFIX_RE = /^\d+[.)]\s+/;
const ASK_OPT_REC_TAG_RE = /^(?:\s*[（(]\s*(?:recommended|推薦|建議)\s*[）)])?\s*(?:[：:].*)?$/i;
const ASK_UNORDERED_BULLET_RE = /^(?:[-*+•]\s+)(.+)$/;
const ASK_TAG_LINE_RE = /^【([^】]{1,28})】\s*(.*)$/;
const GENERIC_STATUS_CONTEXTS = new Set([
  '等你拍板',
  '等你回覆',
  '有確認卡等你回覆',
  '流程卡住',
  '審查完成，等你核准',
]);
const BG_SECTION_TAGS = new Set(['專案與背景', '背景', '目前狀況', '前情脈絡', '前情', '專案背景']);
const Q_SECTION_TAGS = new Set(['卡在哪一題', '問題', '需要你拍板', '待拍板問題', '待決定']);

export function normalizeAskProseCmp(s) {
  return String(s || '')
    .replace(/\s+/g, ' ')
    .replace(/[。．.！!？?：:；;，,]+$/g, '')
    .trim();
}

// Strictly matches a trailing option-list paragraph only when EVERY non-empty line is either an exact known
// option bullet (label + optional recommended/detail suffix) or an exact known group question heading.
export function stripStrictTrailingOptionsBlock(question, rawOptions) {
  const opts = Array.isArray(rawOptions) ? rawOptions : [];
  if (!question || opts.length === 0 || opts.length >= ASK_MAX_OPTIONS) return question;
  const labels = [...new Set(opts.map((o) => String(o?.label || '').trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  const groups = new Set(opts.map((o) => String(o?.group || '').trim()).filter(Boolean));
  if (labels.length === 0) return question;

  const paras = String(question).split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  if (paras.length <= 1) return question;

  const matchesOptionBullet = (stripped) => {
    const m = stripped.match(ASK_OPT_BULLET_RE);
    if (!m) return false;
    let body = stripped.slice(m[0].length).trim();
    if (body.startsWith('**')) {
      const endBold = body.indexOf('**', 2);
      if (endBold > 2) body = body.slice(2, endBold).trim() + body.slice(endBold + 2);
    }
    for (const lbl of labels) {
      if (body.startsWith(lbl)) {
        const tail = body.slice(lbl.length);
        if (!tail || ASK_OPT_REC_TAG_RE.test(tail)) return true;
      }
    }
    return false;
  };

  const matchesGroupHeading = (stripped) => {
    if (groups.size === 0) return false;
    let cand = stripped.replace(ASK_OPT_NUM_PREFIX_RE, '').trim();
    if (cand.startsWith('**') && cand.endsWith('**') && cand.length > 4) {
      cand = cand.slice(2, -2).trim();
    }
    return groups.has(cand);
  };

  const isDupOptionPara = (para) => {
    const lines = para.split('\n').map((l) => l.trim()).filter(Boolean);
    let sawOptBullet = false;
    for (const ln of lines) {
      if (matchesOptionBullet(ln)) {
        sawOptBullet = true;
        continue;
      }
      if (matchesGroupHeading(ln)) continue;
      return false;
    }
    return sawOptBullet;
  };

  while (paras.length > 1 && isDupOptionPara(paras[paras.length - 1])) {
    paras.pop();
  }
  return paras.join('\n\n');
}

// Parse multiline plain-language prose into structured paragraph and bullet-list blocks for clean DOM rendering.
export function splitStructuredParagraphs(text) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!raw) return [];
  const blocks = [];
  let paraLines = [];
  let listItems = [];

  const flushPara = () => {
    if (paraLines.length > 0) {
      blocks.push({ type: 'p', text: paraLines.join('\n') });
      paraLines = [];
    }
  };
  const flushList = () => {
    if (listItems.length > 0) {
      blocks.push({ type: 'ul', items: listItems });
      listItems = [];
    }
  };

  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim();
    if (!line) {
      flushPara();
      flushList();
      continue;
    }
    const bullet = line.match(ASK_UNORDERED_BULLET_RE);
    if (bullet) {
      flushPara();
      listItems.push(bullet[1].trim());
      continue;
    }
    flushList();
    if (ASK_TAG_LINE_RE.test(line) && paraLines.length > 0) {
      flushPara();
    }
    paraLines.push(line);
  }
  flushPara();
  flushList();
  return blocks;
}

function buildBackgroundPreview(text) {
  const lines = String(text || '').split('\n');
  const out = [];
  let chars = 0;
  for (const ln of lines) {
    if (out.length >= 6 || (chars > 0 && chars + ln.length > 520)) break;
    if (ln.length > 520 && out.length === 0) {
      out.push(ln.slice(0, 520).trimEnd());
      break;
    }
    out.push(ln);
    chars += ln.length + 1;
  }
  const joined = out.join('\n').trimEnd();
  return joined.length < text.length ? `${joined}…` : joined;
}

function splitTaggedQuestionProse(questionText) {
  const lines = String(questionText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const sections = [];
  let current = null;
  let hasQuestionTag = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const m = trimmed.match(ASK_TAG_LINE_RE);
    if (m) {
      const tag = m[1].trim();
      const body = m[2].trim();
      let bucket = 'other';
      if (BG_SECTION_TAGS.has(tag)) bucket = 'bg';
      else if (Q_SECTION_TAGS.has(tag)) {
        bucket = 'q';
        hasQuestionTag = true;
      } else if (tag.startsWith('推薦') || tag.startsWith('建議')) {
        bucket = 'rec';
      }
      current = { bucket, tag, lines: body ? [body] : [] };
      sections.push(current);
      continue;
    }
    if (!trimmed) {
      if (current && current.lines.length > 0 && current.lines[current.lines.length - 1] !== '') {
        current.lines.push('');
      }
      continue;
    }
    if (!current) {
      current = { bucket: 'other', tag: '', lines: [trimmed] };
      sections.push(current);
    } else {
      current.lines.push(trimmed);
    }
  }
  if (!hasQuestionTag) return null;

  const bgParts = [];
  const qParts = [];
  const recParts = [];
  for (const sec of sections) {
    const body = sec.lines.join('\n').trim();
    if (!body) continue;
    if (sec.bucket === 'bg') {
      bgParts.push(sec.tag && sec.tag !== '專案與背景' && sec.tag !== '背景' ? `【${sec.tag}】${body}` : body);
    } else if (sec.bucket === 'rec') {
      recParts.push(body);
    } else if (sec.bucket === 'q') {
      qParts.push(body);
    } else {
      qParts.push(sec.tag ? `【${sec.tag}】${body}` : body);
    }
  }
  return { bgParts, qParts, recParts };
}

const PROSE_UNIT_PREFIX_RE = /^(?:近期進展|決策背景|背景|前情脈絡)\s*[：:]\s*/;

function normalizeProseUnit(text) {
  const stripped = String(text || '').trim().replace(PROSE_UNIT_PREFIX_RE, '');
  return normalizeAskProseCmp(stripped);
}

function addProseUnits(unitSet, block) {
  const raw = String(block || '').trim();
  if (!raw) return;
  const whole = normalizeProseUnit(raw);
  if (whole) unitSet.add(whole);
  for (const para of raw.split(/\n\s*\n/)) {
    const np = normalizeProseUnit(para);
    if (np) unitSet.add(np);
    for (const ln of para.split('\n')) {
      const nl = normalizeProseUnit(ln);
      if (nl) unitSet.add(nl);
    }
  }
}

function collectProseUnits(block) {
  const units = new Set();
  addProseUnits(units, block);
  return units;
}

function appendUniquePart(parts, seenUnits, candidate) {
  const clean = String(candidate || '').trim();
  if (!clean) return;
  const norm = normalizeProseUnit(clean);
  if (!norm || seenUnits.has(norm)) return;
  parts.push(clean);
  addProseUnits(seenUnits, clean);
}

const REC_PREFIX_RE = /^(?:(?:推薦|建議)\s*[:：]\s*)+/;

// Strip redundant leading "推薦：" / "建議：" labels when rendered beside a dedicated badge.
export function stripRecommendationPrefix(text) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  const stripped = raw.replace(REC_PREFIX_RE, '').trim();
  return stripped || raw;
}

// Match an approval target id (ask_id, tt_task:<id>, or bare task_id) against direct or folded asks.
export function findMatchingApprovalAsk(asks, targetId) {
  const raw = String(targetId || '').trim();
  if (!raw || !Array.isArray(asks)) return null;
  const exact = asks.find((a) => a && String(a.ask_id || '') === raw);
  if (exact) return exact;
  const taskId = raw.startsWith('tt_task:') ? raw.slice('tt_task:'.length).trim() : raw;
  if (!taskId) return null;
  return asks.find((a) => a && (
    String(a.task_id || '') === taskId
    || (Array.isArray(a.linked_task_ids) && a.linked_task_ids.some((id) => String(id || '') === taskId))
  )) || null;
}

// Build a unified, Zero-Amnesia display model shared by Office Command Deck, Room Drawer, and RPG Guild.
// Never silently discards background context (【專案與背景】 / 【目前狀況】) and gracefully handles legacy asks.
export function buildAskDisplayModel(ask) {
  const title = String(ask?.title || ask?.ask_id || '').trim();
  const normTitle = normalizeAskProseCmp(title);
  const projectCode = String(ask?.project || '').trim();
  const projectLabel = String(ask?.project_label || '').trim();
  const botName = String(ask?.bot_name || '').trim();
  const projectChip = projectLabel || projectCode || botName || (ask?.kind === 'runner_gate' ? '決策關卡' : '獨立提問');
  const taskId = ask?.task_id ? String(ask.task_id).trim() : '';
  const rawTaskTitle = String(ask?.task_title || '').trim();
  const taskTitle = rawTaskTitle && normalizeAskProseCmp(rawTaskTitle) !== normTitle ? rawTaskTitle : '';

  const rawOrigin = ask?.original_demand && typeof ask.original_demand === 'object' ? ask.original_demand : null;
  const originalDemand = rawOrigin && (rawOrigin.title || rawOrigin.id)
    ? {
      id: String(rawOrigin.id || '').trim(),
      title: String(rawOrigin.title || rawOrigin.id || '').trim(),
      source: String(rawOrigin.source || '').trim(),
      orderLabel: String(rawOrigin.order_label || '').trim(),
      completedCount: Number(rawOrigin.completed_count) || 0,
      orderTotal: Number(rawOrigin.order_total) || 0,
      originalQuote: String(rawOrigin.original_quote || '').trim(),
      splitRationale: String(rawOrigin.split_rationale || '').trim(),
      rootTaskId: rawOrigin.root_task_id ? String(rawOrigin.root_task_id).trim() : '',
      rootExists: rawOrigin.root_exists !== false,
      hasQuote: Boolean(String(rawOrigin.original_quote || '').trim()),
    }
    : null;

  const optionGroups = groupAskOptions(ask?.options);
  const hasOptions = optionGroups.length > 0;

  let question = String(ask?.question || '').trim();
  if (question && normTitle && normalizeAskProseCmp(question) === normTitle) question = '';
  if (hasOptions && question) {
    question = stripStrictTrailingOptionsBlock(question, ask?.options);
  }

  let recommendationReason = String(ask?.recommendation_reason || '').trim();
  const bgParts = [];
  const bgUnits = new Set();
  const rawBg = String(ask?.background || '').trim();
  if (rawBg && (!normTitle || normalizeAskProseCmp(rawBg) !== normTitle)) {
    appendUniquePart(bgParts, bgUnits, rawBg);
  }

  const tagged = question ? splitTaggedQuestionProse(question) : null;
  if (tagged) {
    for (const bp of tagged.bgParts) appendUniquePart(bgParts, bgUnits, bp);
    if (tagged.recParts.length > 0) {
      const taggedRec = tagged.recParts.join('\n\n').trim();
      if (taggedRec) {
        if (!recommendationReason) {
          recommendationReason = taggedRec;
        } else {
          const recUnits = collectProseUnits(recommendationReason);
          const taggedUnits = collectProseUnits(taggedRec);
          const recParas = recommendationReason.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
          const recFullyCovered = recParas.length > 0 && recParas.every((p) => {
            const np = normalizeProseUnit(p);
            return !np || taggedUnits.has(np);
          });
          if (recFullyCovered && taggedRec.length >= recommendationReason.length) {
            recommendationReason = taggedRec;
          } else {
            const extraParas = [];
            for (const rawP of taggedRec.split(/\n\s*\n/)) {
              const p = rawP.trim();
              if (!p) continue;
              const np = normalizeProseUnit(p);
              if (!np || recUnits.has(np)) continue;
              extraParas.push(p);
              addProseUnits(recUnits, p);
            }
            if (extraParas.length > 0) {
              recommendationReason = `${recommendationReason}\n${extraParas.join('\n\n')}`;
            }
          }
        }
      }
    }
    if (tagged.qParts.length > 0) {
      question = tagged.qParts.join('\n\n');
    }
  }

  if (bgParts.length === 0) {
    const rawCtx = String(ask?.context || '').trim();
    if (
      rawCtx
      && !GENERIC_STATUS_CONTEXTS.has(rawCtx)
      && (!normTitle || normalizeAskProseCmp(rawCtx) !== normTitle)
    ) {
      appendUniquePart(bgParts, bgUnits, rawCtx);
    }
  }

  let background = bgParts.join('\n\n').trim();
  if (background && question) {
    const normBg = normalizeAskProseCmp(background);
    const normQ = normalizeAskProseCmp(question);
    if (normBg && normBg === normQ) {
      background = '';
    } else if (question.startsWith(background)) {
      const rest = question.slice(background.length).trim();
      if (rest) question = rest;
      else background = '';
    }
  }

  const backgroundBlocks = splitStructuredParagraphs(background);
  const questionBlocks = splitStructuredParagraphs(question);
  const bgLineCount = background ? background.split('\n').length : 0;
  const backgroundCollapsible = Boolean(
    background && (background.length > ASK_BG_COLLAPSE_CHARS || bgLineCount > ASK_BG_COLLAPSE_LINES),
  );
  const backgroundPreview = backgroundCollapsible ? buildBackgroundPreview(background) : background;

  return {
    projectCode,
    projectLabel,
    projectChip,
    botName,
    title,
    taskId,
    taskTitle,
    originalDemand,
    background,
    backgroundBlocks,
    backgroundCollapsible,
    backgroundPreview,
    backgroundLength: background.length,
    question,
    questionBlocks,
    recommendationReason,
    optionGroups,
    hasOptions,
  };
}

// A request id the server accepts (8-64 of [A-Za-z0-9_-], never starting with "-"), with or without crypto.randomUUID.
// Generates a canonical RFC 4122 UUIDv4 in both paths so runner CLIs that require UUID --retry-request always accept it.
export function makeAskRequestId(cryptoObj = globalThis.crypto, now = Date.now(), rand = Math.random) {
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') return cryptoObj.randomUUID();
  const ms = Math.max(0, Math.floor(Number(now) || 0));
  const hi = Math.floor(ms / 0x10000).toString(16).padStart(8, '0').slice(-8);
  const lo = (ms & 0xffff).toString(16).padStart(4, '0');
  const hex = (n) => {
    let s = '';
    for (let i = 0; i < n; i += 1) {
      const v = Math.min(15, Math.max(0, Math.floor((Number(rand()) || 0) * 16)));
      s += v.toString(16);
    }
    return s;
  };
  const variant = (8 + (Math.min(3, Math.max(0, Math.floor((Number(rand()) || 0) * 4))))).toString(16);
  return `${hi}-${lo}-4${hex(3)}-${variant}${hex(3)}-${hex(12)}`;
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

// Per-question breakdown of the picked options so multi-question cards can show a clear structured summary
// and surface an explicit warning if the combined string ever exceeds ASK_OPTION_MAX_CHARS.
export function describeAskPickItems(ask, picks) {
  const groups = groupAskOptions(ask?.options);
  const items = [];
  for (let i = 0; i < groups.length; i += 1) {
    const group = groups[i];
    const pickedVal = (picks || {})[group.key];
    const picked = typeof pickedVal === 'string'
      ? group.options.find((o) => o.label === pickedVal)
      : group.options.find((o) => o.index === pickedVal);
    if (!picked) continue;
    items.push({ index: i, key: group.key, question: group.question || '', label: picked.label });
  }
  const fullText = items
    .map((item) => (groups.length > 1 && item.question ? `${item.question}：${item.label}` : item.label))
    .join('；');
  const truncated = fullText.length > ASK_OPTION_MAX_CHARS;
  return {
    totalGroups: groups.length,
    pickedCount: items.length,
    items,
    text: truncated ? fullText.slice(0, ASK_OPTION_MAX_CHARS) : fullText,
    fullLength: fullText.length,
    truncated,
  };
}

// The picked options on one line: the label alone for a single question, "question：label；…" for several.
// Accepts either label strings (resilient to option reordering) or legacy numeric indices.
export function describeAskPicks(ask, picks) {
  return describeAskPickItems(ask, picks).text;
}

// Combine a server error message with its scrubbed diagnostic detail (if any) without duplicating text.
// When body.message is absent (e.g. non-JSON proxy error page or empty body) and an HTTP status is known,
// include "HTTP <status>" inside the fallback so proxy 403/501/502/504 failures stay diagnosable.
export function formatAskErrorDetail(body, fallback = '回覆送出失敗，請再試一次', status = 0) {
  const hasMsg = typeof body?.message === 'string' && body.message.trim().length > 0;
  const codeTag = Number.isInteger(status) && status > 0 ? `HTTP ${status}` : '';
  let base = hasMsg ? body.message.trim() : fallback;
  if (!hasMsg && base && codeTag && !base.includes(codeTag)) {
    const comma = base.indexOf('，');
    base = comma > 0
      ? `${base.slice(0, comma)}（${codeTag}）${base.slice(comma)}`
      : `${base}（${codeTag}）`;
  }
  const detail = typeof body?.detail === 'string' ? body.detail.trim() : '';
  if (!detail) return base;
  if (!base) return detail;
  return base.includes(detail) ? base : `${base}（${detail}）`;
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
    if (ask.server) payload.server = ask.server;
  } else if (ask.kind === 'runner_gate') {
    payload.gate_id = ask.gate_id;
  } else if (ask.kind === 'tt_task') {
    payload.task_id = ask.task_id;
    if (typeof ask.card_id === 'string' && ask.card_id) {
      payload.card_id = ask.card_id;
      if (Number.isInteger(ask.card_rev)) payload.card_rev = ask.card_rev;
    }
  } else {
    return { ok: false, error: '這類提問無法在這裡回覆' };
  }
  return { ok: true, payload };
}

// Asked by an agent (a card of its own) vs. a tracked task waiting on the owner (answered from its own row).
// Paused bots cannot accept answers until unpaused in the runner, so they are excluded from actionable cards.
export function splitBlockedAsks(asks) {
  const cards = [];
  const taskAsks = new Map();
  for (const ask of Array.isArray(asks) ? asks : []) {
    if (!ask || typeof ask.ask_id !== 'string' || ask.can_answer === false || ask.bot_paused === true) continue;
    if (ask.kind === 'tt_task') {
      if (ask.task_id) taskAsks.set(String(ask.task_id), ask);
    } else if (ask.kind === 'runner_item' || ask.kind === 'runner_gate') {
      cards.push(ask);
    }
  }
  return { cards, taskAsks };
}

export function asksForProject(cards, projectId) {
  const want = String(projectId || '').trim().toLowerCase();
  if (!want) return [];
  return (Array.isArray(cards) ? cards : []).filter(
    (a) => a && String(a.project || '').trim().toLowerCase() === want,
  );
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
