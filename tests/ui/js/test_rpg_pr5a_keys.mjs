// PR-5a guild keys (U5-3 + P2-9): the guild answers to the same key table as the office.
// Run directly: node --test tests/ui/js/test_rpg_pr5a_keys.mjs
//
//   E interact   F whole map   Space follow the hero (reads only)   WASD / arrows move
//   Q R and 1-4 cast the four skill slots   Shift dash   J / LMB basic attack
// W is a movement key and nothing else: the old "tap W to cast" is gone. Ctrl / Cmd / Alt combinations belong to the
// browser, and a window blur or a hidden tab releases whatever is held, because that keyup never arrives.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readRpgViewFamily } from './rpg_view_family.mjs';
import {
  RPG_CAST_CODES,
  RPG_DASH_CODES,
  RPG_HINT_TEXT,
  RPG_MOVE_CODES,
  RPG_SLOT_KEYCAPS,
  createDashGate,
  createKeyState,
  movementFromKeys,
  resolveRpgKeyAction,
} from '../../../src/tt/ui/static/rpg/rpg-view.js';

// rpg-view.js and the modules split out of it, read as one text (the skill book's equip row lives in rpg-drawers.js)
const VIEW_SRC = readRpgViewFamily();

function sliceBetween(src, from, to) {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `missing start marker: ${from}`);
  const b = src.indexOf(to, a + from.length);
  assert.ok(b > a, `missing end marker: ${to}`);
  return src.slice(a, b);
}

const key = (code, mods = {}) => ({ code, ...mods });

test('guild keys: E interacts, F shows the whole map, Space follows, Q R and 1-4 cast, Shift dashes', () => {
  assert.deepEqual(resolveRpgKeyAction(key('KeyE')), { type: 'interact' });
  assert.deepEqual(resolveRpgKeyAction(key('KeyF')), { type: 'fit' });
  assert.deepEqual(resolveRpgKeyAction(key('Space')), { type: 'follow' });
  assert.deepEqual(resolveRpgKeyAction(key('KeyJ')), { type: 'attack' });
  assert.deepEqual(resolveRpgKeyAction(key('Escape')), { type: 'escape' });
  // The four skill slots: two letters that do not collide with movement, and the number row for all four
  assert.deepEqual(resolveRpgKeyAction(key('KeyQ')), { type: 'cast', slot: 'Q' });
  assert.deepEqual(resolveRpgKeyAction(key('KeyR')), { type: 'cast', slot: 'R' });
  assert.deepEqual(['Digit1', 'Digit2', 'Digit3', 'Digit4'].map((c) => resolveRpgKeyAction(key(c)).slot), ['Q', 'W', 'E', 'R']);
  // The dash moved off Space, which now only follows
  assert.deepEqual(resolveRpgKeyAction(key('ShiftLeft')), { type: 'cast', slot: 'Space' });
  assert.deepEqual(resolveRpgKeyAction(key('ShiftRight')), { type: 'cast', slot: 'Space' });
  // Every loadout slot can still be cast from the keyboard, and no code does two things
  assert.deepEqual([...new Set(Object.values(RPG_CAST_CODES))].sort(), ['E', 'Q', 'R', 'Space', 'W']);
  for (const code of Object.keys(RPG_CAST_CODES)) assert.ok(!RPG_MOVE_CODES.includes(code), code);
  for (const code of ['KeyE', 'KeyF', 'Space', 'KeyW']) assert.ok(!(code in RPG_CAST_CODES), `${code} casts nothing`);
  // Anything else is left to the page
  for (const code of ['KeyN', 'Slash', 'KeyT', 'Digit5', 'Tab', 'Enter', '']) {
    assert.deepEqual(resolveRpgKeyAction(key(code)), { type: 'none' }, code);
  }
  assert.deepEqual(resolveRpgKeyAction(null), { type: 'none' });
});

test('guild keys: W only moves; holding or tapping it never casts', () => {
  assert.deepEqual(resolveRpgKeyAction(key('KeyW')), { type: 'move', code: 'KeyW' });
  for (const code of RPG_MOVE_CODES) assert.deepEqual(resolveRpgKeyAction(key(code)), { type: 'move', code });
  assert.deepEqual([...RPG_MOVE_CODES], ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);

  // A quick tap of W: the hero steps up and stops. The cast log stays empty, whatever the timing.
  const moves = [];
  const state = createKeyState((m) => moves.push(m));
  assert.equal(state.press('KeyW'), true);
  assert.equal(state.press('KeyW'), false, 'key repeat changes nothing');
  assert.equal(state.release('KeyW'), true);
  assert.deepEqual(moves, [{ moveX: 0, moveY: -1 }, { moveX: 0, moveY: 0 }]);
  assert.equal(state.release('KeyW'), false, 'a keyup for a key that is not held is ignored');

  // The tap-to-cast bookkeeping is gone from the view. Keyup releases the key; the one thing it may also do is
  // fire the standing dash when Shift comes up clean (PR-R1, see the dash tests below).
  assert.ok(!/wDownTime|wMovedWithOtherKeys|W_TAP/.test(VIEW_SRC));
  const up = sliceBetween(VIEW_SRC, '  function onKeyUp(ev) {', '  // The window lost focus');
  assert.ok(!/castSlot|triggerPrimaryAttack|interactNearest/.test(up));
  assert.match(up, /if \(!mounted\) return;\s*keyState\.release\(ev\.code\);/);
  // castSlot is reached from the key table only through the resolved slot
  const down = sliceBetween(VIEW_SRC, '  function onKeyDown(ev) {', '  function onKeyUp(ev) {');
  assert.equal((down.match(/sim\.castSlot\(/g) || []).length, 1);
  assert.ok(down.includes('sim.castSlot(action.slot);'));
  assert.ok(!/sim\.castSlot\('W'\)/.test(VIEW_SRC));
});

test('guild keys: Ctrl / Cmd / Alt combinations are never taken', () => {
  const codes = [...RPG_MOVE_CODES, ...Object.keys(RPG_CAST_CODES), 'KeyE', 'KeyF', 'Space', 'KeyJ', 'Escape'];
  for (const mod of ['ctrlKey', 'metaKey', 'altKey']) {
    for (const code of codes) {
      assert.deepEqual(resolveRpgKeyAction(key(code, { [mod]: true })), { type: 'none' }, `${mod}+${code}`);
    }
  }
  // Cmd+R reloads, Cmd+W closes the tab, Alt+Left goes back: nothing in the guild reacts to them.
  // Shift is not a modifier here: Shift+W (running with the dash held) still moves.
  assert.deepEqual(resolveRpgKeyAction(key('KeyW', { shiftKey: true })), { type: 'move', code: 'KeyW' });
  // The handler asks the table first and returns before touching the sim, the audio or the event
  const down = sliceBetween(VIEW_SRC, '  function onKeyDown(ev) {', '  function onKeyUp(ev) {');
  const resolved = down.indexOf('const action = resolveRpgKeyAction(ev);');
  const bail = down.indexOf("if (action.type === 'none') return;");
  assert.ok(resolved > 0 && bail > resolved);
  for (const effect of ['audio.unlock();', 'keyState.press(', 'sim.castSlot(', 'ev.preventDefault();']) {
    assert.ok(down.indexOf(effect) > bail, effect);
  }
});

test('guild keys: a window blur or a hidden tab releases every held key, and the hero stops', () => {
  assert.deepEqual(movementFromKeys(new Set(['KeyW', 'KeyD'])), { moveX: 1, moveY: -1 });
  assert.deepEqual(movementFromKeys(new Set(['KeyA', 'ArrowRight'])), { moveX: 0, moveY: 0 });
  assert.deepEqual(movementFromKeys(new Set(['ArrowDown'])), { moveX: 0, moveY: 1 });
  assert.deepEqual(movementFromKeys(null), { moveX: 0, moveY: 0 });

  // Holding W + D, then Cmd+Tab away: the keyups never come
  const moves = [];
  const state = createKeyState((m) => moves.push(m));
  state.press('KeyW');
  state.press('KeyD');
  assert.deepEqual(moves.at(-1), { moveX: 1, moveY: -1 });
  assert.equal(state.releaseAll(), true);
  assert.deepEqual(moves.at(-1), { moveX: 0, moveY: 0 }, 'the sim is told to stop');
  assert.equal(state.down.size, 0);
  // Nothing held: nothing is sent
  const sent = moves.length;
  assert.equal(state.releaseAll(), false);
  assert.equal(moves.length, sent);
  // Coming back, the keys work again from a clean state
  state.press('KeyS');
  assert.deepEqual(moves.at(-1), { moveX: 0, moveY: 1 });

  // The view: the movement the key state reports is what the sim receives
  assert.ok(VIEW_SRC.includes('const keyState = createKeyState((move) => sim.setPlayerInput(move));'));
  // blur on the window, visibilitychange on the document, both removed again with the other global listeners
  assert.ok(VIEW_SRC.includes("win.addEventListener?.('blur', releaseHeldKeys);"));
  assert.ok(VIEW_SRC.includes("doc.addEventListener?.('visibilitychange', onVisibilityChange);"));
  const cleanup = sliceBetween(VIEW_SRC, '    rootEl._cleanupGlobal = () => {', '    };');
  assert.ok(cleanup.includes("win.removeEventListener?.('blur', releaseHeldKeys);"));
  assert.ok(cleanup.includes("doc.removeEventListener?.('visibilitychange', onVisibilityChange);"));
  assert.ok(cleanup.includes("win.removeEventListener?.('keydown', onKeyDown);"));
  // ...and a Shift that was waiting for its keyup is forgotten with them (PR-R1)
  assert.match(VIEW_SRC, /function releaseHeldKeys\(\) \{\s*keyState\.releaseAll\(\);\s*dashGate\.cancel\(\);\s*\}/);
  // Only a tab that went to the background releases; coming back to the front does not
  assert.match(VIEW_SRC, /function onVisibilityChange\(\) \{\s*if \(doc\.hidden\) releaseHeldKeys\(\);\s*\}/);
  // Leaving the guild releases too
  const unmount = VIEW_SRC.slice(VIEW_SRC.indexOf("doc.removeEventListener?.('visibilitychange', onVisibilityChange);"));
  assert.ok(unmount.includes('keyState.releaseAll();'));
  assert.ok(unmount.includes('dashGate.cancel();'));
});

// ============================================================================
// PR-R1 P1-2: Shift dashes only when it is meant (decision D1-B), and a held key never re-fires
// ============================================================================

test('PR-R1 dash gate: moving + Shift dashes at once; a standing Shift dashes on a clean release only', () => {
  assert.deepEqual([...RPG_DASH_CODES], ['ShiftLeft', 'ShiftRight']);
  for (const code of RPG_DASH_CODES) assert.equal(RPG_CAST_CODES[code], 'Space', 'the dash codes cast the dash slot');

  // Holding a direction, then Shift: no waiting
  const gate = createDashGate();
  assert.equal(gate.shiftDown(true), true);
  assert.equal(gate.isPending(), false);
  assert.equal(gate.shiftUp(), false, 'and the release does not dash a second time');

  // Standing still: nothing on the way down, the dash on a clean way up
  assert.equal(gate.shiftDown(false), false);
  assert.equal(gate.isPending(), true);
  assert.equal(gate.shiftUp(), true);
  assert.equal(gate.shiftUp(), false, 'one tap, one dash');

  // Shift + `/` (the `?` of the search shortcut) or Shift + Tab: a chord, never a dash
  assert.equal(gate.shiftDown(false), false);
  gate.otherKeyDown();
  assert.equal(gate.isPending(), false);
  assert.equal(gate.shiftUp(), false);

  // The window lost focus while Shift was down: that keyup may arrive much later, or for another purpose
  assert.equal(gate.shiftDown(false), false);
  gate.cancel();
  assert.equal(gate.shiftUp(), false);

  // A key pressed with no Shift down changes nothing for the next tap
  gate.otherKeyDown();
  assert.equal(gate.shiftDown(false), false);
  assert.equal(gate.shiftUp(), true);
});

test('PR-R1 dash gate: the key handlers ask the gate before every way out, and a repeat fires nothing', () => {
  const down = sliceBetween(VIEW_SRC, '  function onKeyDown(ev) {', '  function onKeyUp(ev) {');
  const up = sliceBetween(VIEW_SRC, '  function onKeyUp(ev) {', '  // The window lost focus');

  // The chord check is the first thing keydown does: before the text-field, dialog and unknown-key returns,
  // because `/` and Tab are not guild keys and the palette they open may already own the keyboard
  const chord = down.indexOf('if (mounted && !ev.repeat && !RPG_DASH_CODES.includes(ev.code)) dashGate.otherKeyDown();');
  assert.ok(chord > 0);
  for (const exit of ['if (!mounted || isTextInputFocused()) return;', "if (doc.querySelector?.('dialog[open]')) return;", "if (action.type === 'none') return;"]) {
    assert.ok(down.indexOf(exit) > chord, exit);
  }

  // Shift goes through the gate; every other cast key goes straight to its slot
  assert.match(down, /if \(action\.type === 'cast' && RPG_DASH_CODES\.includes\(ev\.code\)\) \{\s*if \(dashGate\.shiftDown\(keyState\.down\.size > 0\)\) castDash\(\);\s*\} else if \(action\.type === 'cast'\) \{\s*sim\.castSlot\(action\.slot\);/);
  assert.match(VIEW_SRC, /function castDash\(\) \{\s*sim\.castSlot\('Space'\);\s*syncHud\(\);\s*\}/);
  // The standing dash fires on keyup, and not into a text field or over a dialog that opened meanwhile
  assert.match(up, /if \(RPG_DASH_CODES\.includes\(ev\.code\) && dashGate\.shiftUp\(\)\s*&& !isTextInputFocused\(\) && !doc\.querySelector\?\.\('dialog\[open\]'\)\) \{\s*castDash\(\);/);

  // Key repeat: handled after the unknown-key bail and before anything that acts
  const repeat = down.indexOf('if (ev.repeat) {');
  assert.ok(repeat > down.indexOf("if (action.type === 'none') return;"));
  for (const effect of ['audio.unlock();', 'keyState.press(', 'sim.castSlot(', 'sim.interactNearest(', 'sim.triggerPrimaryAttack(', 'fitWholeMap();', 'castDash();', "if (action.type === 'escape')"]) {
    assert.ok(down.indexOf(effect) > repeat, `${effect} sits behind the repeat filter`);
  }
  // A repeat still keeps the page from scrolling under the arrows and Space
  const repeatBlock = sliceBetween(down, 'if (ev.repeat) {', 'audio.unlock();');
  assert.ok(repeatBlock.includes("if (action.type === 'follow' || (action.type === 'move' && action.code.startsWith('Arrow'))) ev.preventDefault();"));
  assert.match(repeatBlock, /ev\.preventDefault\(\);\s*return;\s*\}/);
});

test('guild keys: typing in a field or an open dialog keeps the keyboard; Space follows and writes nothing', () => {
  const down = sliceBetween(VIEW_SRC, '  function onKeyDown(ev) {', '  function onKeyUp(ev) {');
  // `/` and N reach the page handler (search / new draft) because the guild does not claim them, and text typed
  // into an input never moves the hero
  assert.match(down, /if \(!mounted \|\| isTextInputFocused\(\)\) return;/);
  // With the task panel, the palette or the new-draft dialog open, E / Space / Q belong to the dialog
  assert.ok(down.includes("if (doc.querySelector?.('dialog[open]')) return;"));
  assert.ok(down.indexOf("doc.querySelector?.('dialog[open]')") < down.indexOf('const action = resolveRpgKeyAction(ev);'));
  // Space: the page does not scroll, the camera follows, and that is all
  const follow = sliceBetween(down, "} else if (action.type === 'follow') {", "} else if (action.type === 'attack') {");
  assert.ok(follow.includes('ev.preventDefault();'));
  assert.ok(follow.includes('camera.followActive = true;'));
  assert.ok(!/sim\.|handlers\.|fetch\(|save|persist/i.test(follow), 'Space reads only');
  // E and F
  assert.match(down, /\} else if \(action\.type === 'interact'\) \{\s*sim\.interactNearest\(128\);/);
  assert.match(down, /\} else if \(action\.type === 'fit'\) \{\s*fitWholeMap\(\);/);
  assert.match(VIEW_SRC, /function fitWholeMap\(\) \{[^}]*fitWorldCamera\(camera, vw, vh, 0\.96\);/);
});

test('guild keys: the skill bar, the skill book and the hint strip print the keys that work', () => {
  // The slot ids are saved in the loadout and stay as they were; only what is printed on them changed
  assert.deepEqual(Object.keys(RPG_SLOT_KEYCAPS), ['primary', 'Q', 'W', 'E', 'R', 'Space']);
  assert.deepEqual({ ...RPG_SLOT_KEYCAPS }, { primary: 'LMB', Q: 'Q/1', W: '2', E: '3', R: 'R/4', Space: 'Shift' });
  // Each printed key really casts that slot
  const codeOf = { Q: 'KeyQ', R: 'KeyR', 1: 'Digit1', 2: 'Digit2', 3: 'Digit3', 4: 'Digit4', Shift: 'ShiftLeft' };
  for (const [slot, cap] of Object.entries(RPG_SLOT_KEYCAPS)) {
    if (slot === 'primary') continue;
    for (const part of cap.split('/')) {
      assert.deepEqual(resolveRpgKeyAction(key(codeOf[part])), { type: 'cast', slot }, `${cap} -> ${slot}`);
    }
  }
  // No slot is labelled with a key that now means something else
  for (const cap of Object.values(RPG_SLOT_KEYCAPS)) assert.ok(!/^(W|E|F|Space)$/.test(cap), cap);
  const bar = sliceBetween(VIEW_SRC, "      { key: 'primary', cap: RPG_SLOT_KEYCAPS.primary,", '    // E Interact Slot');
  for (const slot of ['Q', 'W', 'E', 'R', 'Space']) assert.ok(bar.includes(`{ key: '${slot}', cap: RPG_SLOT_KEYCAPS.${slot},`), slot);
  // The utility button beside the bar is E 互動
  const util = sliceBetween(VIEW_SRC, '    // E Interact Slot', "    fBtn.addEventListener('click', () => {");
  assert.ok(util.includes("fBtn.dataset.rpgUtility = 'interact';"));
  assert.ok(util.includes("el(doc, 'span', 'rpg-slot-cap', 'E'),"));
  // The skill book equips by slot id and shows the keycap
  // (PR-R4: the five slots are one row at the top of the book, each under its keycap; a card has one equip button
  // that fills the slot picked there)
  assert.ok(VIEW_SRC.includes("for (const slot of ['Q', 'W', 'E', 'R', 'Space']) {"));
  assert.ok(VIEW_SRC.includes("el(doc, 'span', 'rpg-loadout-cap', RPG_SLOT_KEYCAPS[slot]),"));
  assert.ok(VIEW_SRC.includes('sBtn.dataset.rpgLoadoutSlot = slot;'));
  assert.ok(VIEW_SRC.includes('sBtn.dataset.rpgEquipSlot = slot;'));
  assert.ok(VIEW_SRC.includes('sim.setPlayerLoadout(slot, sk.id);'));
  // One line under the stage, the same words as the table
  assert.equal(RPG_HINT_TEXT, 'WASD / Click 移動 · 拖曳平移 · 滾輪縮放 · LMB 連斬 · Q R 1–4 技能 · Shift 閃步 · E 互動 · F 全景 · Space 跟隨');
  assert.equal((VIEW_SRC.match(/RPG_HINT_TEXT/g) || []).length, 2, 'defined once, shown once');
  assert.equal(/\p{So}/u.test(RPG_HINT_TEXT + Object.values(RPG_SLOT_KEYCAPS).join('')), false);
});
