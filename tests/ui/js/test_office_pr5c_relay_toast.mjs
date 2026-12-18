// PR-5c (P1-11): what the page says after a briefing follows the relay status the server really reported.
// "queued" is a send that is still on its way (its result lands in the task's events), so it is never worded
// as a hand-off that already happened.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

import { OFFICE_DIR } from './office_view_family.mjs';
import { formatBotTalkToast } from '../../../src/tt/ui/static/office/office-chrome-defs.js';

test('PR-5c toast: a queued relay is announced as queued, with its target, and never as already dispatched', () => {
  const queued = formatBotTalkToast(
    { task_id: 'alpha-7', relay: { mode: 'cli', status: 'queued', target: 'my-agent' } }, 'alpha',
  );
  assert.equal(queued, '已建立任務並排入送出佇列（my-agent）');
  assert.doesNotMatch(queued, /已派發|喚醒/);
  // No target on the relay (older server, odd route): fall back to the task, then to the project
  assert.equal(formatBotTalkToast({ task_id: 'alpha-7', relay: { status: 'queued', target: '' } }, 'alpha'),
    '已建立任務並排入送出佇列（alpha-7）');
  assert.equal(formatBotTalkToast({ relay: { status: 'queued' } }, 'alpha'), '已建立任務並排入送出佇列（alpha）');
});

test('PR-5c toast: the other statuses keep their wording', () => {
  // The built-in owner wake reports "dispatched" itself
  assert.equal(formatBotTalkToast({ task_id: 'alpha-7', relay: { status: 'dispatched', target: 'bot:alpha-owner' } }, 'alpha'),
    '已建立任務並背景喚醒（alpha-7）');
  // No relay, a skipped one (for example a refused flag-like message), a replay, or no answer at all: task only
  for (const relay of [{ status: 'task_only' }, { status: 'skipped', reason: 'flag_like_argument', target: 'echo' },
    { status: 'replayed' }, {}, undefined]) {
    assert.equal(formatBotTalkToast({ task_id: 'alpha-7', relay }, 'alpha'), '已建立任務排隊（alpha-7）');
  }
  assert.equal(formatBotTalkToast(null, 'alpha'), '已建立任務排隊（alpha）');
  assert.equal(formatBotTalkToast(undefined), '已建立任務排隊（）');
});

test('PR-5c wiring: the dialogue takes its toast text from formatBotTalkToast', () => {
  const src = readFileSync(resolve(OFFICE_DIR, 'office-dialogue.js'), 'utf8');
  assert.match(src, /const relayMsg = formatBotTalkToast\(res, bot\.project\);/);
  assert.match(src, /showFloorToast\(relayMsg, /);
  assert.equal(/relayStatus === 'dispatched'/.test(src), false, 'no second copy of the status wording');
});
