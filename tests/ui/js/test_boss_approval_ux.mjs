// Unit tests for Boss Command Deck Pending Approvals helpers (office-chrome-defs.js & shared-command-defs.js).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ASK_BG_COLLAPSE_CHARS,
  ASK_MAX_OPTIONS,
  ASK_OPTION_MAX_CHARS,
  askSignature,
  buildAskAnswerPayload,
  buildAskDisplayModel,
  describeAskPickItems,
  describeAskPicks,
  findMatchingApprovalAsk,
  formatAskErrorDetail,
  formatDetailRefHint,
  isApprovalPartial,
  makeAskRequestId,
  splitStructuredParagraphs,
  stripRecommendationPrefix,
  summarizeAskCardProse,
} from '../../../src/tt/ui/static/office/office-chrome-defs.js';
import { createRpgCommand } from '../../../src/tt/ui/static/rpg/rpg-command.js';

const HERE = dirname(fileURLToPath(import.meta.url));

test('isApprovalPartial: ignores gates_available=false when gates_status is not_applicable and unconfigured runner', () => {
  assert.equal(isApprovalPartial({
    runner_configured: true,
    runner_available: true,
    gates_available: false,
    gates_status: 'not_applicable',
    workers_available: true,
    cli_available: true,
    cli_status: 'ok',
    partial: false,
    source_issues: [],
  }), false);

  assert.equal(isApprovalPartial({
    runner_configured: false,
    runner_available: false,
    gates_available: false,
    gates_status: 'not_applicable',
    workers_available: false,
    cli_available: false,
    cli_status: 'not_configured',
    partial: false,
    source_issues: [],
  }), false);
});

test('isApprovalPartial: flags configured-but-missing runner, genuine partial failures, and source_issues', () => {
  assert.equal(isApprovalPartial({
    runner_configured: true,
    runner_available: false,
    gates_status: 'unavailable',
    partial: true,
    source_issues: [{ source: 'runner_items', label: '執行器來源', reason: 'runner_not_found' }],
  }), true);

  assert.equal(isApprovalPartial({
    runner_configured: true,
    runner_available: true,
    gates_available: false,
    gates_status: 'unavailable',
    workers_available: true,
    partial: false,
    source_issues: [{ source: 'runner_gates', label: '執行器決策關卡', reason: 'timeout' }],
  }), true);

  assert.equal(isApprovalPartial({
    runner_configured: true,
    runner_available: true,
    workers_available: false,
    partial: false,
    source_issues: [],
  }), true);
});

test('describeAskPicks: label-based picks remain accurate when options are reordered and support legacy index picks', () => {
  const askBefore = {
    options: [
      { label: 'approve', detail: 'ship now', recommended: true },
      { label: 'pause', detail: 'hold release', recommended: false },
    ],
  };
  const askReordered = {
    options: [
      { label: 'pause', detail: 'hold release', recommended: false },
      { label: 'approve', detail: 'ship now', recommended: true },
    ],
  };
  // Label pick survives reordering without flipping meaning
  assert.equal(describeAskPicks(askBefore, { 0: 'approve' }), 'approve');
  assert.equal(describeAskPicks(askReordered, { 0: 'approve' }), 'approve');
  // Removed option label safely resolves to empty string
  assert.equal(describeAskPicks({ options: [{ label: 'pause' }] }, { 0: 'approve' }), '');
  // Legacy numeric index pick remains compatible
  assert.equal(describeAskPicks(askBefore, { 0: 1 }), 'pause');
});

test('formatDetailRefHint: explains missing/empty/blocked references cleanly without leaking paths', () => {
  assert.equal(
    formatDetailRefHint({ ref: 'docs/demo-01/intake', status: 'empty_dir' }, 'demo-proj'),
    '來源專案：demo-proj · 參考路徑：docs/demo-01/intake（目錄目前尚無檔案）',
  );
  assert.equal(
    formatDetailRefHint({ ref: 'contracts/plan.md', status: 'unconfigured_root' }, ''),
    '參考路徑：contracts/plan.md（尚未設定允許預覽的專案根目錄）',
  );
  assert.equal(formatDetailRefHint(null, 'demo-proj'), '來源專案：demo-proj');
});

test('askSignature: changes when detail preview, tech details, card_id/card_rev, or disclosure open flags change', () => {
  const baseAsk = {
    ask_id: 'tt_task:t1',
    title: 'T1',
    context: '等你拍板',
    question: '選哪一個？',
    card_id: 'card-1',
    card_rev: 1,
    options: [],
    detail_sections: [],
    detail_preview: null,
    detail_ref: null,
    tech_details: [{ key: 'batch', value: 'demo-01' }],
  };
  const s1 = askSignature(baseAsk, { detailOpen: false, techOpen: false });
  const s2 = askSignature(baseAsk, { detailOpen: true, techOpen: false });
  const s3 = askSignature(baseAsk, { detailOpen: false, techOpen: true });
  const s4 = askSignature({ ...baseAsk, detail_preview: { ref: 'a.md', title: 'a.md', content: 'hi', truncated: false } }, { detailOpen: false, techOpen: false });
  const s5 = askSignature({ ...baseAsk, card_rev: 2 }, { detailOpen: false, techOpen: false });
  const s6 = askSignature({ ...baseAsk, card_id: 'card-2' }, { detailOpen: false, techOpen: false });
  assert.notEqual(s1, s2);
  assert.notEqual(s1, s3);
  assert.notEqual(s1, s4);
  assert.notEqual(s1, s5);
  assert.notEqual(s1, s6);
});

test('buildAskAnswerPayload: carries card_id and card_rev for card-backed tt_task asks and omits them for legacy tasks', () => {
  const withCard = {
    kind: 'tt_task',
    ask_id: 'tt_task:t1',
    task_id: 't1',
    card_id: 'card-t1-abc',
    card_rev: 3,
    options: [{ label: 'approve' }, { label: 'pause' }],
  };
  const res1 = buildAskAnswerPayload(withCard, { text: '', picks: { 0: 'approve' } }, 'req-12345678');
  assert.equal(res1.ok, true);
  assert.equal(res1.payload.card_id, 'card-t1-abc');
  assert.equal(res1.payload.card_rev, 3);
  assert.equal(res1.payload.selected_option, 'approve');

  const withoutCard = {
    kind: 'tt_task',
    ask_id: 'tt_task:t2',
    task_id: 't2',
    card_id: null,
    card_rev: null,
    options: [],
  };
  const res2 = buildAskAnswerPayload(withoutCard, { text: '同意', picks: {} }, 'req-12345678');
  assert.equal(res2.ok, true);
  assert.equal('card_id' in res2.payload, false);
  assert.equal('card_rev' in res2.payload, false);
});

test('createRpgCommand: stores option picks by label, clears picks on card_rev change, and refreshes on 409 ask_changed', async () => {
  const makeNode = (tag) => {
    const node = {
      tagName: String(tag).toUpperCase(),
      className: '',
      dataset: {},
      attributes: {},
      children: [],
      listeners: {},
      hidden: false,
      disabled: false,
      textContent: '',
      value: '',
      parentNode: null,
      classList: {
        set: new Set(),
        toggle(cls, on) { if (on) this.set.add(cls); else this.set.delete(cls); },
        contains(cls) { return this.set.has(cls); },
      },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k]; },
      append(...kids) {
        for (const k of kids) {
          if (k && typeof k === 'object') { k.parentNode = this; this.children.push(k); }
        }
      },
      appendChild(k) { this.append(k); return k; },
      replaceChildren(...kids) {
        this.children = [];
        this.append(...kids);
      },
      addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
      click() { for (const fn of (this.listeners.click || [])) fn(); },
    };
    return node;
  };
  const doc = { createElement: makeNode, createElementNS: (_, tag) => makeNode(tag) };
  const findAll = (root, pred, out = []) => {
    if (!root) return out;
    if (pred(root)) out.push(root);
    for (const c of (root.children || [])) findAll(c, pred, out);
    return out;
  };

  let feed = [{
    ask_id: 'tt_task:r1',
    kind: 'tt_task',
    task_id: 'r1',
    card_id: 'card-r1',
    card_rev: 1,
    title: '重啟測試機？',
    question: 'Q1：是否重啟測試機？',
    options: [{ label: 'approve' }, { label: 'pause' }],
    can_answer: true,
  }];
  let postedPayloads = [];
  let forceRefreshes = 0;
  let answerMode = 'stale';

  const cmd = createRpgCommand({
    doc,
    callApi: async (path, body) => {
      if (path.startsWith('/api/office/blocked-asks/answer')) {
        postedPayloads.push(body);
        if (answerMode === 'stale') {
          return { ok: false, status: 409, code: 'ask_changed', message: '題目已更新' };
        }
        return { ok: true, delivery: 'recorded' };
      }
      if (path.includes('refresh=1')) forceRefreshes += 1;
      return { ok: true, runner_available: true, partial: false, asks: feed };
    },
  });
  const bodyEl = makeNode('div');
  cmd.mountDrawer(bodyEl);
  await cmd.refresh();

  // Click option button -> stores label string (not numeric index)
  const optBtns = findAll(bodyEl, (n) => n.tagName === 'BUTTON' && n.dataset.askOption === '0');
  assert.equal(optBtns.length, 1);
  optBtns[0].click();
  assert.equal(cmd.getDraft('tt_task:r1').picks[0], 'approve');

  // Same ask with bumped card_rev and IDENTICAL option labels -> clears stale picks!
  feed = [{ ...feed[0], card_rev: 2, question: 'Q2：是否刪除資料？' }];
  await cmd.refresh({ force: true });
  assert.deepEqual(cmd.getDraft('tt_task:r1').picks, {});

  // Pick option on rev=2, then server replies 409 ask_changed -> sends card_id/card_rev, clears picks, sets friendly error, refreshes
  const optBtns2 = findAll(bodyEl, (n) => n.tagName === 'BUTTON' && n.dataset.askOption === '0');
  optBtns2[0].click();
  const prevForce = forceRefreshes;
  const ok = await cmd.submit('tt_task:r1');
  assert.equal(ok, false);
  assert.equal(postedPayloads[0].card_id, 'card-r1');
  assert.equal(postedPayloads[0].card_rev, 2);
  assert.deepEqual(cmd.getDraft('tt_task:r1').picks, {});
  assert.equal(cmd.getDraft('tt_task:r1').error, '題目已更新，已重新載入最新內容');
  assert.ok(forceRefreshes > prevForce);
});

test('makeAskRequestId fallback emits canonical RFC 4122 UUIDv4 accepted by strict runner CLIs', () => {
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const id1 = makeAskRequestId(null, 1797821000000);
  const id2 = makeAskRequestId({}, 1797821000001);
  assert.match(id1, uuidRe);
  assert.match(id2, uuidRe);
  assert.notEqual(id1, id2);
});

test('describeAskPickItems & formatAskErrorDetail: multi-group breakdown and scrubbed error formatting', () => {
  const multiAsk = {
    options: [
      { label: '全部收齊', group: '修補範圍？', group_index: 0, recommended: true },
      { label: '最小修補', group: '修補範圍？', group_index: 0, recommended: false },
      { label: '合併但不部署', group: '推進節奏？', group_index: 1, recommended: true },
      { label: '直接部署正式機', group: '推進節奏？', group_index: 1, recommended: false },
    ],
  };
  const partial = describeAskPickItems(multiAsk, { 0: '全部收齊' });
  assert.equal(partial.totalGroups, 2);
  assert.equal(partial.pickedCount, 1);
  assert.deepEqual(partial.items, [{ index: 0, key: 0, question: '修補範圍？', label: '全部收齊' }]);

  const full = describeAskPickItems(multiAsk, { 0: '全部收齊', 1: '直接部署正式機' });
  assert.equal(full.totalGroups, 2);
  assert.equal(full.pickedCount, 2);
  assert.equal(describeAskPicks(multiAsk, { 0: '全部收齊', 1: '直接部署正式機' }), '修補範圍？：全部收齊；推進節奏？：直接部署正式機');

  assert.equal(
    formatAskErrorDetail({ message: '執行器未能送出回覆', detail: 'no_active_sender_terminal: pass --from' }),
    '執行器未能送出回覆（no_active_sender_terminal: pass --from）',
  );
  assert.equal(
    formatAskErrorDetail({ message: '執行器未能送出回覆', detail: '' }),
    '執行器未能送出回覆',
  );
});

test('summarizeAskCardProse: deduplicates overlapping context/question and strips trailing repeated options', () => {
  const ask = {
    title: '全面優化審查拍板',
    context: '【專案與背景】審查發現兩項操作阻擋問題。',
    question: (
      '【專案與背景】審查發現兩項操作阻擋問題。\n'
      + '【卡在哪一題】需拍板修補範圍與後續節奏。\n'
      + '【推薦 vs 替代選項】推薦一次收齊。\n\n'
      + '1. 修補範圍？\n- 全部收齊: 一次修乾淨\n- 最小修補: 最快複審'
    ),
    options: [
      { label: '全部收齊', group: '修補範圍？', group_index: 0 },
      { label: '最小修補', group: '修補範圍？', group_index: 0 },
    ],
  };
  const res = summarizeAskCardProse(ask, true, true);
  assert.equal(res.context, '');
  assert.equal(res.question, '【卡在哪一題】需拍板修補範圍與後續節奏。');
  assert.equal(res.question.includes('【專案與背景】'), false);
  assert.equal(res.question.includes('1. 修補範圍？'), false);
});

test('HIGH-1 summarizeAskCardProse: preserves risk bullets, capped 12-option tails, and prose numbered lists', () => {
  // Counterexample A: risk list mentioning short option label "合併" MUST stay visible
  const riskAsk = {
    title: '資料庫遷移合併拍板',
    context: '背景說明。',
    question: '背景說明。\n【卡在哪一題】是否合併？\n\n合併前注意風險：\n- 合併後會刪除舊資料表，無法還原\n- 需先備份 3 小時',
    options: [
      { label: '合併', group: '是否合併？', group_index: 0 },
      { label: '暫緩', group: '是否合併？', group_index: 0 },
    ],
  };
  const resRisk = summarizeAskCardProse(riskAsk, true, true);
  assert.ok(resRisk.question.includes('合併前注意風險：'));
  assert.ok(resRisk.question.includes('合併後會刪除舊資料表，無法還原'));
  assert.ok(resRisk.question.includes('需先備份 3 小時'));

  // Counterexample B: options hit ASK_MAX_OPTIONS (12) -> never strip trailing text
  const cappedOpts = Array.from({ length: ASK_MAX_OPTIONS }, (_, i) => ({
    label: `方案 ${i + 1}`,
    group: '選擇方案？',
    group_index: 0,
  }));
  const cappedAsk = {
    title: '多選項截斷保護',
    context: '',
    question: '請選擇方案：\n\n1. 選擇方案？\n- 方案 1: 說明 1\n- 方案 15: 溢出選項',
    options: cappedOpts,
  };
  const resCapped = summarizeAskCardProse(cappedAsk, true, true);
  assert.ok(resCapped.question.includes('方案 15: 溢出選項'));

  // Counterexample C: ordinary numbered prose list (non-options) -> kept intact
  const proseListAsk = {
    title: '一般編號清單',
    context: '',
    question: '請確認以下步驟：\n\n1. 確認本機快照完成\n2. 確認通知群組已開啟',
    options: [
      { label: '繼續', group: '是否繼續？', group_index: 0 },
      { label: '中止', group: '是否繼續？', group_index: 0 },
    ],
  };
  const resProse = summarizeAskCardProse(proseListAsk, true, true);
  assert.ok(resProse.question.includes('1. 確認本機快照完成'));
  assert.ok(resProse.question.includes('2. 確認通知群組已開啟'));
});

test('MEDIUM-1 describeAskPickItems: 3-question long selections (>300 chars) stay intact and extreme overflow flags truncated', () => {
  const q1 = 'Question 1: Scope of implementation and automated regression coverage?';
  const a1 = 'Complete full fix with backend unit tests, headless browser checks, and strict security audits';
  const q2 = 'Question 2: Branching, independent review, and merge pacing?';
  const a2 = 'Keep commits isolated on feature branch until UI and security reviews both return SHIP';
  const q3 = 'Question 3: Production deployment and rollback window?';
  const a3 = 'Merge to local main first and wait for explicit owner approval before touching production host';
  const threeQAsk = {
    kind: 'runner_item',
    ask_id: 'runner_item:991',
    bot_name: 'alpha-bot',
    item_number: 991,
    options: [
      { label: a1, group: q1, group_index: 0 },
      { label: a2, group: q2, group_index: 1 },
      { label: a3, group: q3, group_index: 2 },
    ],
  };
  const picks = { 0: a1, 1: a2, 2: a3 };
  const summary = describeAskPickItems(threeQAsk, picks);
  assert.equal(summary.pickedCount, 3);
  assert.equal(summary.truncated, false);
  assert.ok(summary.fullLength > 300, `expected >300 chars, got ${summary.fullLength}`);
  assert.equal(summary.text.includes(a3), true);
  const built = buildAskAnswerPayload(threeQAsk, { text: '', picks }, makeAskRequestId(null, 1797821000123));
  assert.equal(built.ok, true);
  assert.equal(built.payload.selected_option, summary.text);

  // Extreme overflow (> ASK_OPTION_MAX_CHARS = 1200) explicitly flags truncated=true
  const hugeAsk = {
    options: [
      { label: '甲'.repeat(700), group: '第一題', group_index: 0 },
      { label: '乙'.repeat(700), group: '第二題', group_index: 1 },
    ],
  };
  const hugeSummary = describeAskPickItems(hugeAsk, { 0: '甲'.repeat(700), 1: '乙'.repeat(700) });
  assert.equal(hugeSummary.truncated, true);
  assert.ok(hugeSummary.fullLength > ASK_OPTION_MAX_CHARS);
  assert.equal(hugeSummary.text.length, ASK_OPTION_MAX_CHARS);
});

test('MEDIUM-2 RPG view & command: preserves error detail from thrown host api() errors and surfaces it on submit failure', async () => {
  const rpgViewSrc = readFileSync(resolve(HERE, '../../../src/tt/ui/static/rpg/rpg-view.js'), 'utf8');
  assert.match(rpgViewSrc, /if \(typeof err\?\.detail === 'string' && err\.detail\.trim\(\)\) failure\.detail = err\.detail\.trim\(\);/);

  const makeNode = (tag) => ({
    tagName: String(tag).toUpperCase(),
    className: '',
    dataset: {},
    attributes: {},
    children: [],
    listeners: {},
    hidden: false,
    disabled: false,
    textContent: '',
    value: '',
    parentNode: null,
    classList: { set: new Set(), toggle(c, on) { if (on) this.set.add(c); else this.set.delete(c); }, contains(c) { return this.set.has(c); } },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return this.attributes[k]; },
    append(...kids) { for (const k of kids) if (k && typeof k === 'object') { k.parentNode = this; this.children.push(k); } },
    appendChild(k) { this.append(k); return k; },
    replaceChildren(...kids) { this.children = []; this.append(...kids); },
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
  });
  const doc = { createElement: makeNode, createElementNS: (_, tag) => makeNode(tag) };
  const cmd = createRpgCommand({
    doc,
    callApi: async (path) => {
      if (path.startsWith('/api/office/blocked-asks/answer')) {
        return { ok: false, offline: true, code: 'runner_failed', message: '執行器未能送出回覆', detail: 'queue_paused: target busy' };
      }
      return {
        ok: true,
        runner_available: true,
        partial: false,
        asks: [{
          ask_id: 'runner_item:808',
          kind: 'runner_item',
          bot_name: 'alpha-bot',
          item_number: 808,
          title: 'RPG 錯誤診斷測試',
          question: '確認？',
          options: [{ label: '同意' }],
          can_answer: true,
        }],
      };
    },
  });
  cmd.mountDrawer(makeNode('div'));
  await cmd.refresh();
  cmd.getDraft('runner_item:808').picks = { 0: '同意' };
  const ok = await cmd.submit('runner_item:808');
  assert.equal(ok, false);
  assert.ok(cmd.getDraft('runner_item:808').error.includes('執行器未能送出回覆'));
  assert.ok(cmd.getDraft('runner_item:808').error.includes('queue_paused: target busy'));
});

test('splitStructuredParagraphs & buildAskDisplayModel: Zero-Amnesia prose splitting without dropping background', () => {
  const blocks = splitStructuredParagraphs(
    '【專案與背景】API 閘道限流升級。\n- 峰值 QPS 達 3000\n- 舊計數器有抖動\n\n【目前狀況】已完成壓測。',
  );
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].type, 'p');
  assert.ok(blocks[0].text.includes('API 閘道限流升級'));
  assert.equal(blocks[1].type, 'ul');
  assert.deepEqual(blocks[1].items, ['峰值 QPS 達 3000', '舊計數器有抖動']);
  assert.equal(blocks[2].type, 'p');
  assert.ok(blocks[2].text.includes('【目前狀況】已完成壓測'));

  // Tagged question prose promotes 【專案與背景】 into background and 【推薦...】 into recommendationReason
  const model = buildAskDisplayModel({
    ask_id: 'runner_item:701',
    kind: 'runner_item',
    bot_name: 'alpha-bot',
    project: 'alpha',
    project_label: 'Alpha 交易平台',
    task_id: 'alpha-1',
    task_title: 'PR2 結帳逾時保護',
    title: '版本發佈前拍板',
    original_demand: {
      id: 'grp-1',
      title: '結帳流程全面穩定化',
      source: 'formal',
      order_label: 'PR 2/3',
      completed_count: 1,
      order_total: 3,
      original_quote: '希望結帳不再逾時',
      split_rationale: '拆成重試與逾時保護',
      root_task_id: null,
    },
    question: [
      '【專案與背景】所有單元測試與公開稽核皆已通過。',
      '【目前狀況】實機點測也完成，等待決定。',
      '【卡在哪一題】需決定本次修補範圍。',
      '【推薦 vs 替代選項】推薦一次收齊降低返工風險。',
      '',
      '1. 修補範圍？',
      '- 全部收齊: 一次修乾淨',
      '- 最小修補: 最快進複審',
    ].join('\n'),
    options: [
      { label: '全部收齊', detail: '一次修乾淨', recommended: true, group: '修補範圍？', group_index: 0 },
      { label: '最小修補', detail: '最快進複審', recommended: false, group: '修補範圍？', group_index: 0 },
    ],
  });
  assert.equal(model.projectChip, 'Alpha 交易平台');
  assert.equal(model.taskId, 'alpha-1');
  assert.equal(model.taskTitle, 'PR2 結帳逾時保護');
  assert.equal(model.originalDemand.orderLabel, 'PR 2/3');
  assert.equal(model.originalDemand.hasQuote, true);
  assert.ok(model.background.includes('所有單元測試與公開稽核皆已通過'));
  assert.ok(model.background.includes('實機點測也完成'));
  assert.equal(model.question, '需決定本次修補範圍。');
  assert.equal(model.question.includes('1. 修補範圍？'), false);
  assert.ok(model.recommendationReason.includes('推薦一次收齊'));

  // Long background (>700 chars) enables soft collapse while keeping full text intact
  const longBg = '前情說明。'.repeat(Math.ceil(ASK_BG_COLLAPSE_CHARS / 4));
  const longModel = buildAskDisplayModel({
    ask_id: 'tt_task:t-long',
    kind: 'tt_task',
    title: '長前情測試',
    background: longBg,
    question: '請決定？',
  });
  assert.equal(longModel.backgroundCollapsible, true);
  assert.equal(longModel.background, longBg);
  assert.ok(longModel.backgroundPreview.length < longBg.length);

  // Standalone runner_item without project/task_id degrades cleanly
  const soloModel = buildAskDisplayModel({
    ask_id: 'runner_item:901',
    kind: 'runner_item',
    bot_name: 'solo-bot',
    title: '獨立提問',
    background: '來自 runner description 的背景',
    question: '是否核准？',
  });
  assert.equal(soloModel.projectChip, 'solo-bot');
  assert.equal(soloModel.taskId, '');
  assert.equal(soloModel.originalDemand, null);
  assert.equal(soloModel.background, '來自 runner description 的背景');
});

test('askSignature: reacts to originOpen, bgOpen, project_label, original_demand, and recommendation_reason', () => {
  const base = {
    ask_id: 'tt_task:sig1',
    title: 'Sig',
    project: 'alpha',
    project_label: 'Alpha',
    background: 'bg',
    question: 'q',
    recommendation_reason: 'rec',
    original_demand: { id: 'g1', title: '需求 A', order_label: 'PR 1/2' },
    options: [],
  };
  const s0 = askSignature(base, { originOpen: false, bgOpen: false });
  assert.notEqual(askSignature(base, { originOpen: true, bgOpen: false }), s0);
  assert.notEqual(askSignature(base, { originOpen: false, bgOpen: true }), s0);
  assert.notEqual(askSignature({ ...base, project_label: 'Alpha Pro' }, { originOpen: false, bgOpen: false }), s0);
  assert.notEqual(askSignature({ ...base, recommendation_reason: 'rec2' }, { originOpen: false, bgOpen: false }), s0);
  assert.notEqual(
    askSignature({ ...base, original_demand: { id: 'g1', title: '需求 B', order_label: 'PR 1/2' } }, { originOpen: false, bgOpen: false }),
    s0,
  );
});

test('RPG command drawer: renders project_label, original_demand, background, and direct opt.detail text', async () => {
  const makeNode = (tag) => ({
    tagName: String(tag).toUpperCase(),
    className: '',
    dataset: {},
    attributes: {},
    children: [],
    listeners: {},
    hidden: false,
    disabled: false,
    textContent: '',
    value: '',
    parentNode: null,
    classList: { set: new Set(), toggle(c, on) { if (on) this.set.add(c); else this.set.delete(c); }, contains(c) { return this.set.has(c); } },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return this.attributes[k]; },
    append(...kids) { for (const k of kids) if (k && typeof k === 'object') { k.parentNode = this; this.children.push(k); } },
    appendChild(k) { this.append(k); return k; },
    replaceChildren(...kids) { this.children = []; this.append(...kids); },
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
  });
  const doc = { createElement: makeNode, createElementNS: (_, tag) => makeNode(tag) };
  const findAll = (root, pred, out = []) => {
    if (!root) return out;
    if (pred(root)) out.push(root);
    for (const c of (root.children || [])) findAll(c, pred, out);
    return out;
  };
  const cmd = createRpgCommand({
    doc,
    callApi: async () => ({
      ok: true,
      runner_available: true,
      partial: false,
      asks: [{
        ask_id: 'tt_task:rpg-ctx-1',
        kind: 'tt_task',
        task_id: 'rpg-ctx-1',
        project: 'alpha',
        project_label: 'Alpha 交易平台',
        title: '分頁策略確認',
        background: '第一段前情\n第二段進度',
        question: '採用 Cursor 還是 Offset？',
        recommendation_reason: '推薦：Cursor 分頁',
        original_demand: { id: 'g1', title: '高流量列表穩定化', order_label: 'PR 2/3' },
        options: [
          { label: 'Cursor 分頁', detail: '大資料集效能穩定且不跳頁', recommended: true },
          { label: 'Offset 分頁', detail: '改動最小但深頁較慢', recommended: false },
        ],
        can_answer: true,
      }],
    }),
  });
  const bodyEl = makeNode('div');
  cmd.mountDrawer(bodyEl);
  await cmd.refresh();

  const meta = findAll(bodyEl, (n) => n.className.includes('rpg-ask-meta'))[0];
  const demand = findAll(bodyEl, (n) => n.className.includes('rpg-ask-demand'))[0];
  const ctxEl = findAll(bodyEl, (n) => n.className.includes('rpg-ask-context'))[0];
  const optDetails = findAll(bodyEl, (n) => n.className.includes('rpg-ask-opt-detail'));
  assert.ok(meta && meta.textContent.includes('Alpha 交易平台'));
  assert.ok(demand && demand.textContent.includes('PR 2/3') && demand.textContent.includes('高流量列表穩定化'));
  assert.ok(ctxEl && ctxEl.textContent.includes('第一段前情'));
  assert.equal(optDetails.length, 2);
  assert.equal(optDetails[0].textContent, '大資料集效能穩定且不跳頁');
  assert.equal(optDetails[1].textContent, '改動最小但深頁較慢');
});

test('stripRecommendationPrefix: strips redundant leading 推薦：/建議： label without clipping prose verbs', () => {
  assert.equal(
    stripRecommendationPrefix('推薦：選項 A：Cursor 分頁（未回覆預設：暫緩合併）'),
    '選項 A：Cursor 分頁（未回覆預設：暫緩合併）',
  );
  assert.equal(stripRecommendationPrefix('建議：先小範圍灰度'), '先小範圍灰度');
  assert.equal(stripRecommendationPrefix('推薦: 選項 B'), '選項 B');
  assert.equal(stripRecommendationPrefix('建議 : 維持現狀'), '維持現狀');
  assert.equal(stripRecommendationPrefix('推薦：推薦：選項 A'), '選項 A');
  assert.equal(stripRecommendationPrefix('推薦：建議：選項 B'), '選項 B');
  assert.equal(stripRecommendationPrefix('推薦趁尚未推送前一次收齊'), '推薦趁尚未推送前一次收齊');
  assert.equal(stripRecommendationPrefix('推薦：'), '推薦：');
  assert.equal(stripRecommendationPrefix(''), '');
});

test('H2 findMatchingApprovalAsk: resolves direct ask_id, folded task_id, and linked_task_ids', () => {
  const asks = [
    { ask_id: 'tt_task:direct-1', task_id: 'direct-1', linked_task_ids: [] },
    { ask_id: 'runner_item:702', task_id: 'folded-primary', linked_task_ids: ['folded-primary', 'folded-extra'] },
  ];
  assert.equal(findMatchingApprovalAsk(asks, 'tt_task:direct-1')?.ask_id, 'tt_task:direct-1');
  assert.equal(findMatchingApprovalAsk(asks, 'tt_task:folded-primary')?.ask_id, 'runner_item:702');
  assert.equal(findMatchingApprovalAsk(asks, 'tt_task:folded-extra')?.ask_id, 'runner_item:702');
  assert.equal(findMatchingApprovalAsk(asks, 'folded-extra')?.ask_id, 'runner_item:702');
  assert.equal(findMatchingApprovalAsk(asks, 'tt_task:missing'), null);
});

test('H3 & H5 buildAskDisplayModel: respects root_exists=false and preserves multiline recommendation + unstructured options', () => {
  const model = buildAskDisplayModel({
    ask_id: 'runner_item:705',
    kind: 'runner_item',
    title: '多行推薦不吃字測試',
    original_demand: {
      id: 'split:ghost',
      title: '缺父任務測試',
      root_task_id: 't-ghost',
      root_exists: false,
    },
    recommendation_reason: '推薦方案 A（Cursor 分頁）。',
    question: [
      '【專案與背景】列表查詢逾時。',
      '【卡在哪一題】請選分頁協定？',
      '【推薦 vs 替代選項】推薦方案 A（Cursor 分頁）。',
      '補充理由：壓測 P99 穩定在 18ms，不會發生跳頁。',
      '- 方案 A：Cursor 分頁',
      '- 方案 B：Offset 限制 500 頁',
    ].join('\n'),
    options: [],
  });
  assert.equal(model.originalDemand.rootTaskId, 't-ghost');
  assert.equal(model.originalDemand.rootExists, false);
  assert.ok(model.recommendationReason.includes('推薦方案 A'));
  assert.ok(model.recommendationReason.includes('補充理由：壓測 P99 穩定在 18ms'));
  assert.ok(model.recommendationReason.includes('方案 B：Offset 限制 500 頁'));
  const sTrue = askSignature({ ask_id: 'x', original_demand: { id: 'g', title: 't', root_task_id: 'r', root_exists: true } }, {});
  const sFalse = askSignature({ ask_id: 'x', original_demand: { id: 'g', title: 't', root_task_id: 'r', root_exists: false } }, {});
  assert.notEqual(sTrue, sFalse);
});

test('H2 fix3/fix4 buildAskDisplayModel: exact unit dedup keeps both 尚未完成部署 and 完成部署 (exact line assertions)', () => {
  const model = buildAskDisplayModel({
    ask_id: 'runner_item:709',
    kind: 'runner_item',
    title: '部署狀態確認',
    background: '尚未完成部署',
    recommendation_reason: '不建議直接全量上線',
    question: '【背景】完成部署\n【推薦】建議直接全量上線\n【卡在哪一題】要發布嗎？',
    options: [],
  });
  const bgLines = model.background.split('\n').map((s) => s.trim()).filter(Boolean);
  assert.equal(bgLines.length, 2);
  assert.ok(bgLines.includes('尚未完成部署'));
  assert.ok(bgLines.includes('完成部署'));
  assert.equal(model.question, '要發布嗎？');
  const recLines = model.recommendationReason.split('\n').map((s) => s.trim()).filter(Boolean);
  assert.equal(recLines.length, 2);
  assert.ok(recLines.includes('不建議直接全量上線'));
  assert.ok(recLines.includes('建議直接全量上線'));
});

test('fix4 buildAskDisplayModel: single-Set dedup scales linearly O(N) on 320 tagged background sections', () => {
  const parts = [];
  for (let i = 0; i < 320; i += 1) {
    parts.push(`【背景】第 ${i} 段脈絡說明，狀態正常且不重複。`);
  }
  parts.push('【背景】第 0 段脈絡說明，狀態正常且不重複。');
  parts.push('【卡在哪一題】確認放行？');
  const question = parts.join('\n');
  const t0 = performance.now();
  const model = buildAskDisplayModel({
    ask_id: 'runner_item:710',
    kind: 'runner_item',
    title: '線性去重壓測',
    background: '起始摘要',
    question,
    options: [],
  });
  const elapsedMs = performance.now() - t0;
  const lines = model.background.split('\n').map((s) => s.trim()).filter(Boolean);
  assert.equal(lines.length, 321);
  assert.equal(model.question, '確認放行？');
  assert.ok(elapsedMs < 25, `320-section dedup took ${elapsedMs.toFixed(2)}ms (expected linear O(N) < 25ms)`);
});
