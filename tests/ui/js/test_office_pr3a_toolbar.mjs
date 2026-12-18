// PR-3A single-row toolbar, Scene menu and viewport-filling stage for tt Office World.
// Run directly: node --test tests/ui/js/test_office_pr3a_toolbar.mjs
//
// Locks the PR-3A conditions that are checkable without a browser:
//   - day / night is a three-way choice (night / day / follow the site theme) that defaults to following the site
//   - the choice persists through localStorage only: a broken or missing storage never throws, junk never sticks
//   - the lighting choice never reaches the server preferences payload
//   - the office and guild stages fill the viewport through the flex chain, not a hard-coded header offset
// Pixel-level layout (single row, board height, stage height, Scene menu reachability) lives in office_e2e.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  OFFICE_LIGHTING_DEFAULT,
  OFFICE_LIGHTING_MODES,
  OFFICE_LIGHTING_STORAGE_KEY,
  loadLightingMode,
  normalizeLightingMode,
  resolveLightingTheme,
  saveLightingMode,
} from '../../../src/tt/ui/static/office/office-view.js';
import { readOfficeViewFamily } from './office_view_family.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = resolve(HERE, '../../../src/tt/ui/static');
const VIEW_SRC = readOfficeViewFamily();
const OFFICE_CSS = readFileSync(resolve(STATIC_DIR, 'office/office.css'), 'utf8');
const RPG_CSS = readFileSync(resolve(STATIC_DIR, 'rpg/rpg.css'), 'utf8');

function memoryStorage(seed = {}) {
  const data = new Map(Object.entries(seed));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)); },
    dump: () => Object.fromEntries(data),
  };
}

test('PR-3A lighting: three modes, default follows the site theme', () => {
  assert.deepEqual([...OFFICE_LIGHTING_MODES], ['night', 'day', 'system']);
  assert.equal(OFFICE_LIGHTING_DEFAULT, 'system');
  for (const mode of OFFICE_LIGHTING_MODES) assert.equal(normalizeLightingMode(mode), mode);
  for (const junk of [undefined, null, '', 'auto', 'NIGHT', 'dark', 0, {}, []]) {
    assert.equal(normalizeLightingMode(junk), 'system', `junk value ${JSON.stringify(junk)} falls back to system`);
  }
});

test('PR-3A lighting: night / day pin the office, system follows the site-wide theme', () => {
  assert.equal(resolveLightingTheme('night', 'bauhaus-light'), 'dark');
  assert.equal(resolveLightingTheme('night', 'bauhaus-dark'), 'dark');
  assert.equal(resolveLightingTheme('day', 'bauhaus-dark'), 'light');
  assert.equal(resolveLightingTheme('day', 'bauhaus-light'), 'light');
  assert.equal(resolveLightingTheme('system', 'bauhaus-light'), 'light');
  assert.equal(resolveLightingTheme('system', 'bauhaus-dark'), 'dark');
  assert.equal(resolveLightingTheme('system', undefined), 'light');
});

test('PR-3A lighting: the choice round-trips through storage and survives a fresh load', () => {
  const storage = memoryStorage();
  assert.equal(loadLightingMode(storage), 'system', 'no record yet -> follow the site theme');
  for (const mode of ['night', 'day', 'system']) {
    assert.equal(saveLightingMode(storage, mode), mode);
    assert.equal(storage.dump()[OFFICE_LIGHTING_STORAGE_KEY], mode);
    assert.equal(loadLightingMode(storage), mode);
  }
  assert.equal(saveLightingMode(storage, 'sepia'), 'system', 'an unknown mode is stored as the default, never verbatim');
  assert.equal(storage.dump()[OFFICE_LIGHTING_STORAGE_KEY], 'system');
  assert.equal(loadLightingMode(memoryStorage({ [OFFICE_LIGHTING_STORAGE_KEY]: 'sepia' })), 'system');
});

test('PR-3A lighting: missing or throwing storage degrades to the default without throwing', () => {
  const throwing = {
    getItem() { throw new Error('storage disabled'); },
    setItem() { throw new Error('quota exceeded'); },
  };
  assert.equal(loadLightingMode(null), 'system');
  assert.equal(loadLightingMode(undefined), 'system');
  assert.equal(loadLightingMode(throwing), 'system');
  assert.equal(saveLightingMode(null, 'night'), 'night', 'the choice still applies for the current page');
  assert.equal(saveLightingMode(throwing, 'day'), 'day');
});

test('PR-3A lighting: the choice stays out of the server preferences payload', () => {
  const persistCalls = VIEW_SRC.match(/persistPrefs\(\{[^;]*\}\);/g) || [];
  assert.ok(persistCalls.length >= 5, 'sanity: the view still persists its other preferences');
  for (const call of persistCalls) {
    assert.equal(/lighting/i.test(call), false, `lighting must not be sent to the server prefs: ${call}`);
  }
  assert.equal(/display:\s*\{[^}]*lighting/i.test(VIEW_SRC), false, 'no lighting field inside a display prefs patch');
});

test('PR-3A toolbar: the cycling lighting button is gone and the Scene menu owns four groups', () => {
  assert.equal(/lightingBtn\b/.test(VIEW_SRC), false, 'no cycling lighting button left');
  for (const key of ['view', 'look', 'show', 'advanced']) {
    assert.ok(VIEW_SRC.includes(`makeGroup('${key}'`), `Scene group ${key} is built`);
  }
  for (const label of ['夜間', '日間', '跟隨全站主題', '檢視', '外觀', '展示', '進階']) {
    assert.ok(VIEW_SRC.includes(`'${label}'`), `label ${label} is present`);
  }
});

test('PR-3A stage height: office and guild roots fill the flex chain instead of subtracting a fixed header height', () => {
  for (const [name, css, bodyClass] of [['office.css', OFFICE_CSS, 'is-office-view'], ['rpg.css', RPG_CSS, 'is-rpg-view']]) {
    assert.equal(/height:\s*calc\(100vh - 1\d\dpx\)/.test(css), false, `${name} keeps no hard-coded viewport offset`);
    const bodyRule = css.match(new RegExp(`body\\.${bodyClass} \\{([^}]*)\\}`));
    assert.ok(bodyRule, `${name} styles body.${bodyClass}`);
    assert.match(bodyRule[1], /display:\s*flex/);
    assert.match(bodyRule[1], /flex-direction:\s*column/);
    assert.match(bodyRule[1], /height:\s*100dvh/);
  }
  // PR-3D turned the bar into a floating board: the lane and the strip inside it are both single non-wrapping rows
  const hudRule = OFFICE_CSS.match(/\.of-hud-top \{([^}]*)\}/);
  assert.ok(hudRule);
  assert.match(hudRule[1], /flex-wrap:\s*nowrap/, 'the top HUD lane is a single non-wrapping row');
  const stripRule = OFFICE_CSS.match(/\n\n\.of-command-strip \{([^}]*)\}/);
  assert.ok(stripRule);
  assert.match(stripRule[1], /flex-wrap:\s*nowrap/, 'the command strip is a single non-wrapping row');
  assert.match(OFFICE_CSS, /\.of-ticker\[hidden\] \{\s*display:\s*none;/, 'a hidden ticker really leaves the row');
  assert.match(OFFICE_CSS, /prefers-reduced-motion: reduce\) \{\s*\.of-controls-hint \{\s*transition:\s*none;/);
});
