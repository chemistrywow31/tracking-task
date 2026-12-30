// Node unit tests for Office World original-only default roster and optional local custom skins plugin.
// Verifies:
//   - Clean public repo bundles 0 IP special skins (100% original characters, base_* & boss_* chair_actions only)
//   - Stale/unknown character IDs gracefully fall back to original recolorable staff / Boss with 0 errors
//   - Optional setLocalSkins(...) dynamically registers /assets/local-skins/* skins and rejects unsafe URLs
// Run directly: node --test tests/ui/js/test_office_local_skins.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BUILTIN_BLUEPRINTS } from '../../../src/tt/ui/static/studio-scene.js';
import {
  SPECIAL_CHARACTERS,
  SPECIAL_SPRITE_POSES,
  VALID_CHARACTER_IDS,
  composeAvatar,
  getSpecialCharacter,
  isValidCharacterId,
  selectSpecialSpritePose,
  setLocalSkins,
  specialCharLabel,
  specialCharSubtitle,
  validateAvatarPatch,
} from '../../../src/tt/ui/static/office/office-avatar.js';
import {
  CHAIR_ACTION_CHARS,
  OFFICE_RIG_SKINS,
  resolveRigSkin,
} from '../../../src/tt/ui/static/office/office-rig.js';
import {
  normalizeAgentCharactersPrefs,
  normalizeBossPrefs,
} from '../../../src/tt/ui/static/office/office-chrome-defs.js';
import { createOfficeSim, createSeededRng } from '../../../src/tt/ui/static/office/office-sim.js';
import { setLang } from '../../../src/tt/ui/static/i18n.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = resolve(HERE, '../../../src/tt/ui/static');
const SPRITES_DIR = resolve(STATIC_DIR, 'assets/office/sprites');
const OFFICE_PY_SRC = readFileSync(resolve(HERE, '../../../src/tt/ui/office.py'), 'utf8');
const BP = BUILTIN_BLUEPRINTS['software-factory'];

test('public repo default: zero bundled special/IP skins, only original base_* and boss_* chair actions remain', () => {
  setLocalSkins([]);
  assert.deepEqual([...SPECIAL_CHARACTERS], []);
  assert.deepEqual([...VALID_CHARACTER_IDS], []);
  assert.deepEqual([...CHAIR_ACTION_CHARS], ['base']);
  assert.deepEqual(Object.keys(OFFICE_RIG_SKINS), []);
  assert.equal(existsSync(resolve(SPRITES_DIR, 'special')), false, 'sprites/special must not exist in public repo');

  const chairPngs = readdirSync(resolve(SPRITES_DIR, 'chair_actions')).sort();
  assert.equal(chairPngs.length, 35, 'only 21 base_* + 14 boss_* original chair_actions PNGs');
  assert.ok(chairPngs.every((f) => f.startsWith('base_') || f.startsWith('boss_')), 'no third-party IP chair_actions');

  const pyMatch = /VALID_CHARACTER_IDS\s*=\s*\(([^)]*)\)/.exec(OFFICE_PY_SRC);
  assert.ok(pyMatch, 'office.py defines VALID_CHARACTER_IDS');
  assert.equal(pyMatch[1].trim(), '', 'office.py VALID_CHARACTER_IDS is empty in public repo');
});

test('stale character IDs gracefully fall back to original characters when no local skin pack is installed', () => {
  setLocalSkins([]);
  assert.equal(isValidCharacterId('legacy_removed_skin'), false);
  assert.equal(getSpecialCharacter('legacy_removed_skin'), null);
  assert.equal(selectSpecialSpritePose('legacy_removed_skin', { facing: 'down', pose: 'idle' }), null);

  assert.deepEqual(validateAvatarPatch({ characterId: 'legacy_removed_skin' }), {});
  const bossAv = composeAvatar('boss:primary', { role: 'boss', characterId: 'legacy_removed_skin' });
  assert.equal(bossAv.characterId, '');
  assert.deepEqual(resolveRigSkin(bossAv), { isSpecial: false, skin: null, chairPrefix: 'chair_actions/base' });

  const normBoss = normalizeBossPrefs({ character_id: 'legacy_removed_skin' });
  assert.equal(normBoss.character_id, '');
  const normAgents = normalizeAgentCharactersPrefs({ 'agent:dev:alpha': 'legacy_removed_skin' });
  assert.deepEqual(normAgents, {});

  const sim = createOfficeSim({ blueprint: BP, projects: ['alpha'], rng: createSeededRng(42) });
  sim.syncWorldData({ blueprint: BP, projects: ['alpha'], tasks: [], senseData: null });
  sim.setBossAvatar({ character_id: 'legacy_removed_skin' });
  assert.equal(sim.state.boss.avatar.characterId, '');
  sim.setAgentCharacters({ 'agent:dev:alpha': 'legacy_removed_skin' });
  assert.ok(sim.state.agents.every((a) => a.avatar.characterId === ''));
});

test('optional local skins plugin registers safe /assets/local-skins/* entries and rejects unsafe URLs', () => {
  try {
    setLocalSkins([
      {
        id: 'studio_mascot',
        label: '工作室吉祥物',
        label_en: 'Studio Mascot',
        series: 'Original',
        subtitle: '原創角色',
        subtitle_en: 'Original Character',
        preview: '/assets/local-skins/custom/special/studio_mascot_down_idle.png',
        sprites_base: '/assets/local-skins/custom/special',
        chair_actions_base: '/assets/local-skins/custom/chair_actions',
      },
      {
        id: 'evil_external',
        label: 'Blocked',
        preview: 'https://example.invalid/evil.png',
        sprites_base: 'https://example.invalid/special',
        chair_actions_base: 'https://example.invalid/chair',
      },
      {
        id: 'evil_traversal',
        label: 'Blocked2',
        preview: '/assets/office/sprites/boss_front.png',
        sprites_base: '/assets/office/sprites',
        chair_actions_base: '/assets/office/sprites/chair_actions',
      },
    ]);

    assert.deepEqual([...VALID_CHARACTER_IDS], ['studio_mascot']);
    assert.equal(isValidCharacterId('studio_mascot'), true);
    assert.equal(isValidCharacterId('evil_external'), false);
    assert.equal(isValidCharacterId('evil_traversal'), false);

    assert.equal(specialCharLabel('studio_mascot'), '工作室吉祥物');
    assert.equal(specialCharSubtitle('studio_mascot'), '原創角色');
    setLang('en', { persist: false, doc: null });
    assert.equal(specialCharLabel('studio_mascot'), 'Studio Mascot');
    assert.equal(specialCharSubtitle('studio_mascot'), 'Original Character');
    setLang('zh-TW', { persist: false, doc: null });

    assert.ok(CHAIR_ACTION_CHARS.includes('studio_mascot'));
    assert.ok(OFFICE_RIG_SKINS.studio_mascot);
    assert.equal(resolveRigSkin({ characterId: 'studio_mascot' }).isSpecial, true);

    const sel = selectSpecialSpritePose('studio_mascot', { facing: 'left', pose: 'walk', step: 0 });
    assert.equal(sel.cid, 'studio_mascot');
    assert.equal(sel.poseKey, 'right_walk_a');
    assert.equal(sel.flipX, true);
    assert.equal(SPECIAL_SPRITE_POSES.length, 13);

    assert.equal(normalizeBossPrefs({ character_id: 'studio_mascot' }).character_id, 'studio_mascot');
    assert.deepEqual(normalizeAgentCharactersPrefs({ 'agent:dev:alpha': 'studio_mascot' }), { 'agent:dev:alpha': 'studio_mascot' });
  } finally {
    setLocalSkins([]);
    setLang('zh-TW', { persist: false, doc: null });
  }

  // After reset, everything returns to clean original-only state
  assert.deepEqual([...VALID_CHARACTER_IDS], []);
  assert.deepEqual([...CHAIR_ACTION_CHARS], ['base']);
  assert.deepEqual(Object.keys(OFFICE_RIG_SKINS), []);
});
