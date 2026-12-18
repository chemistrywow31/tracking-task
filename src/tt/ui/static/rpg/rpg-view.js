// Full Interactive Style C Modern Urban Magitech HD-2D RPG View (?view=rpg) for tt.
// Pure native ES Module: strict DOM APIs + textContent only, zero custom-HTML injection,
// zero native select controls, zero external URLs, zero Unicode So emoji.

import {
  WORLD_W,
  WORLD_H,
  findNearestWalkablePoint,
  getStation,
  loadWalkmaskData,
} from './rpg-world.js';
import {
  CLASS_IDS,
  MODERN_CLASSES,
  MONSTER_AFFIXES,
  MONSTER_CATALOG,
  MONSTER_SPECIES_IDS,
  getClassMeta,
  getRankForClass,
  levelFromTotalXp,
} from './rpg-progression.js';
import {
  BOTTOM_COLORS,
  BOTTOM_STYLES,
  HAIR_COLORS,
  HAIR_STYLES,
  HEADWEAR_STYLES,
  NEON_ACCENTS,
  SKIN_TONES,
  TOP_COLORS,
  TOP_STYLES,
  WEAPON_STYLES,
  normalizePaperdoll,
} from './rpg-paperdoll.js';
import {
  DELIVERY_TYPES,
  EFFECT_TYPES,
  validateSkillSpec,
} from './rpg-skills.js';
import { createRpgSim } from './rpg-sim.js';
import {
  DEFAULT_ASSET_BASE,
  createCameraState,
  createRpgRenderer,
  fitWorldCamera,
  minimapPointToWorld,
  panCameraBy,
  screenToWorld,
  stepCamera,
  zoomCameraAt,
} from './rpg-render.js';
import { createRpgAudio } from './rpg-audio.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const DRAG_THRESHOLD_PX = 6;
const MINIMAP_W = 224;
const MINIMAP_H = 140;

const SLOT_ORDER = Object.freeze(['primary', 'Q', 'W', 'E', 'R', 'Space']);

// ---------------------------------------------------------------- Keyboard table (one table for every view)
// The site-wide rules, shared with app.js and the office: E inspects / interacts, F shows the whole map, Space only
// reads (camera back on the hero, never a write), `/` searches and N opens a new draft (both handled by app.js).
// Guild skills therefore live on Q, R and the digits 1-4, the dash on Shift, and W is movement and nothing else.
// The slot ids (Q / W / E / R / Space) are the saved loadout keys and stay as they are: only the keys that fire
// them moved. Keyed by KeyboardEvent.code so the table holds under any layout or input method.
export const RPG_MOVE_CODES = Object.freeze(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
export const RPG_CAST_CODES = Object.freeze({
  Digit1: 'Q',
  Digit2: 'W',
  Digit3: 'E',
  Digit4: 'R',
  KeyQ: 'Q',
  KeyR: 'R',
  ShiftLeft: 'Space',
  ShiftRight: 'Space',
});
// What the skill bar and the skill book print for each slot
export const RPG_SLOT_KEYCAPS = Object.freeze({ primary: 'LMB', Q: 'Q/1', W: '2', E: '3', R: 'R/4', Space: 'Shift' });
export const RPG_HINT_TEXT = 'WASD / Click 移動 · 拖曳平移 · 滾輪縮放 · LMB 連斬 · Q R 1–4 技能 · Shift 閃步 · E 互動 · F 全景 · Space 跟隨';

// What one keydown means in the guild. Ctrl / Cmd / Alt combinations belong to the browser and the OS (Cmd+R,
// Cmd+Tab, Alt+arrow...) and never move the hero or fire a skill.
export function resolveRpgKeyAction(ev) {
  const none = { type: 'none' };
  if (!ev || ev.ctrlKey || ev.metaKey || ev.altKey) return none;
  const code = String(ev.code || '');
  if (code === 'Escape') return { type: 'escape' };
  if (RPG_MOVE_CODES.includes(code)) return { type: 'move', code };
  if (Object.prototype.hasOwnProperty.call(RPG_CAST_CODES, code)) return { type: 'cast', slot: RPG_CAST_CODES[code] };
  if (code === 'KeyE') return { type: 'interact' };
  if (code === 'KeyF') return { type: 'fit' };
  if (code === 'Space') return { type: 'follow' };
  if (code === 'KeyJ') return { type: 'attack' };
  return none;
}

// Movement input from the set of held key codes
export function movementFromKeys(keysDown) {
  const has = (code) => Boolean(keysDown && keysDown.has(code));
  let moveX = 0;
  let moveY = 0;
  if (has('KeyA') || has('ArrowLeft')) moveX -= 1;
  if (has('KeyD') || has('ArrowRight')) moveX += 1;
  if (has('KeyW') || has('ArrowUp')) moveY -= 1;
  if (has('KeyS') || has('ArrowDown')) moveY += 1;
  return { moveX, moveY };
}

// Held keys of one mounted view. `releaseAll` is what a window blur or a hidden tab calls: the keyup of a key held
// while the window lost focus (Cmd+Tab on macOS) never arrives, and the hero would keep walking without it.
export function createKeyState(onChange = () => {}) {
  const down = new Set();
  return {
    down,
    press(code) {
      if (down.has(code)) return false;
      down.add(code);
      onChange(movementFromKeys(down));
      return true;
    },
    release(code) {
      if (!down.delete(code)) return false;
      onChange(movementFromKeys(down));
      return true;
    },
    releaseAll() {
      if (down.size === 0) return false;
      down.clear();
      onChange(movementFromKeys(down));
      return true;
    },
  };
}

const HAIR_LABELS = Object.freeze({
  dreadlocks: '雷鬼髒辮',
  neon_spiky: '霓虹刺蝟頭',
  high_ponytail: '高馬尾',
  sleek_parted: '俐落旁分',
  messy_bun: '率性丸子頭',
  bob_cut: '都會鮑伯',
  undercut: '側削短髮',
  buzz: '俐落寸頭',
});

const HEADWEAR_LABELS = Object.freeze({
  none: '無頭飾',
  fedora: '都會紳士帽',
  punk_beanie: '龐克針織帽',
  cyber_goggles: '賽博護目鏡',
  headphones: '監聽耳罩',
  sunglasses: '霓光墨鏡',
  monocle: '符文單片鏡',
  mask: '街頭面罩',
  halo_crown: '星霓光環',
});

const TOP_LABELS = Object.freeze({
  black_suit: '訂製黑西裝',
  punk_leather: '龐克皮衣',
  rune_trench: '符文長風衣',
  street_hoodie: '機能連帽衣',
  denim_vest: '丹寧背心',
  techwear_parka: '賽博衝鋒衣',
  sweater_vest: '學院針織背心',
  awakened_coat: '星穹覺醒大衣',
});

const BOTTOM_LABELS = Object.freeze({
  ripped_jeans_boots: '刷破牛仔與軍靴',
  suit_slacks_shoes: '西裝長褲與皮鞋',
  cargo_sneakers: '工裝褲與球鞋',
  leather_boots: '皮褲與短靴',
  pleated_boots: '百褶裙與長靴',
  tactical_pants: '機能戰術長褲',
});

const WEAPON_LABELS = Object.freeze({
  neon_katana: '霓虹武士刀',
  runic_rapier: '符文細劍',
  dual_revolvers: '雙魔導左輪',
  holo_grimoire: '全息魔導書',
  power_gauntlets: '動能重拳套',
  plasma_scythe: '電漿戰鐮',
});

const DELIVERY_LABELS = Object.freeze({
  melee_arc: '扇形近戰斬擊 (melee_arc)',
  line_pierce: '直線穿透光束 (line_pierce)',
  projectile_homing: '追蹤魔導飛彈 (projectile_homing)',
  chain_jump: '連鎖電弧跳躍 (chain_jump)',
  aoe_ground: '區域印記爆破 (aoe_ground)',
  dash_strike: '無敵閃步突刺 (dash_strike)',
  aura_buff: '戰術光環增益 (aura_buff)',
  summon_unit: '浮游砲塔召喚 (summon_unit)',
});

const EFFECT_LABELS = Object.freeze({
  damage: '傷害',
  shield_break: '破盾',
  knockback: '擊退',
  stun: '暈眩',
  burn_dot: '灼燒',
  ally_haste: '全隊加速',
  boss_mark: '協戰印記 +15%',
});

const HABITAT_LABELS = Object.freeze({
  crystal_grove: '晶光林地 (T1-2)',
  rune_ruins: '符文遺跡 (T3-4)',
  rift_bridge: '裂隙大橋 (T5)',
  obsidian_wastes: '黑曜荒原 (T6-7)',
  abyssal_altar: '深淵祭壇 (T8)',
  wild_arena: '荒野試煉場',
});

const STAGE_STEPS = Object.freeze([
  Object.freeze({ id: 'plan', label: 'Citadel 懸賞' }),
  Object.freeze({ id: 'dev', label: 'Wilderness 討伐' }),
  Object.freeze({ id: 'test', label: 'Trial Anvil 試煉' }),
  Object.freeze({ id: 'review', label: 'Appraisal 審核' }),
  Object.freeze({ id: 'c3', label: 'Elder Spire 長老' }),
  Object.freeze({ id: 'ship', label: 'Ship 結算' }),
]);

const HERO_STATE_LABELS = Object.freeze({
  lounge_idle: '工會酒館休憩中',
  grab_bounty: '前往懸賞看版接單',
  marching: '行軍前往討伐區',
  fighting: '激戰討伐中',
  carry_test: '搬運寶箱前往試煉鐵砧',
  carry_review: '搬運寶箱前往鑑定台',
  carry_c3: '晉見長老高塔終審',
  claim_reward: '結算領賞慶祝',
  possessed: '會長附身直控中',
});

const DEMO_PHASE_LABELS = Object.freeze({
  citadel_split: 'Phase 1/6 — 魔王城裂隙派發 C1/C2/C3 任務捲軸',
  heroes_march: 'Phase 2/6 — 專案冒險者出發合圍，會長介入支援',
  combat_and_skills: 'Phase 3/6 — 解除封印破盾與 Q/W/R 華麗連招演出',
  trial_and_review: 'Phase 4/6 — 搬運寶箱通過試煉鐵砧與鑑定審核',
  elder_spire: 'Phase 5/6 — C3 巨龍任務晉見長老高塔終審',
  ship_and_evolution: 'Phase 6/6 — 全員結算 Ship、飛空艇啟航與轉職覺醒光柱',
});

const SKILL_COLOR_CHIPS = Object.freeze([
  '#00e5ff',
  '#f43f5e',
  '#eab308',
  '#a855f7',
  '#10b981',
  '#f97316',
  '#38bdf8',
  '#ec4899',
]);

// ============================================================================
// Pure DOM Helpers & Crisp Inline Geometric SVG Icons (Zero Emoji)
// ============================================================================

function el(doc, tag, cls, text) {
  const node = doc.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = String(text);
  return node;
}

const ICON_PATHS = Object.freeze({
  play: 'M4 3l9 5-9 5V3z',
  wardrobe: 'M5 2h6l3 3-2 2-1-1v8H5V6L4 7 2 5l3-3z',
  book: 'M3 2h9a1 1 0 011 1v10a1 1 0 01-1 1H3a1 1 0 01-1-1V3a1 1 0 011-1zm1 2v8h7V4H4zm1 2h5v1H5V6zm0 2h4v1H5V8z',
  bestiary: 'M8 2l5 3v5l-5 4-5-4V5l5-3zm0 2.2L5 6v3l3 2.4L11 9V6L8 4.2zM6.5 7h1v1h-1V7zm2 0h1v1h-1V7z',
  trophy: 'M4 2h8v3a4 4 0 01-3 3.87V11h2v2H5v-2h2V8.87A4 4 0 014 5V2zm-2 1h2v2a2 2 0 01-2-2zm12 0a2 2 0 01-2 2V3h2z',
  soundOn: 'M2 6h3l4-3v10L5 10H2V6zm9.5-.5a4 4 0 010 5M13 3.5a6.5 6.5 0 010 9',
  soundOff: 'M2 6h3l4-3v10L5 10H2V6zm9 0l4 4m0-4l-4 4',
  fit: 'M2 6V2h4v1.5H3.5V6H2zm8-4h4v4h-1.5V3.5H10V2zM2 10h1.5v2.5H6V14H2v-4zm10.5 2.5V10H14v4h-4v-1.5h2.5z',
  follow: 'M8 2v2m0 8v2M2 8h2m8 0h2M8 5a3 3 0 100 6 3 3 0 000-6z',
  gold: 'M8 2a6 6 0 100 12A6 6 0 008 2zm0 2.5a3.5 3.5 0 110 7 3.5 3.5 0 010-7z',
  crystal: 'M8 1l5 6-5 8-5-8 5-6zm0 2.4L5.2 7 8 11.8 10.8 7 8 3.4z',
  close: 'M4 4l8 8m0-8l-8 8',
  chevron: 'M4 6l4 4 4-4',
  spark: 'M8 1l1.8 4.5L14.5 7l-4.7 1.5L8 13l-1.8-4.5L1.5 7l4.7-1.5L8 1z',
});

function makeIcon(doc, name, size = 14) {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'rpg-ic');
  const path = doc.createElementNS(SVG_NS, 'path');
  const strokeIcons = new Set(['soundOn', 'soundOff', 'close', 'chevron', 'follow']);
  if (strokeIcons.has(name)) {
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.6');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
  } else {
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('fill-rule', 'evenodd');
  }
  path.setAttribute('d', ICON_PATHS[name] || ICON_PATHS.spark);
  svg.appendChild(path);
  return svg;
}

// ============================================================================
// Reusable Style C Obsidian-Neon Custom Dropdown (Zero Native Select Control)
// ============================================================================

let selectSeq = 0;

function createSelectManager(doc) {
  let active = null;
  const onDocPointerDown = (ev) => {
    if (!active) return;
    if (active.wrap && !active.wrap.contains(ev.target)) {
      active.close({ restoreFocus: false });
    }
  };
  const onDocKeyDown = (ev) => {
    if (ev.key === 'Escape' && active) {
      active.close({ restoreFocus: true });
      ev.stopPropagation();
    }
  };
  doc.addEventListener('pointerdown', onDocPointerDown, true);
  doc.addEventListener('keydown', onDocKeyDown, true);

  return {
    activate(ctrl) {
      if (active && active !== ctrl) active.close({ restoreFocus: false });
      active = ctrl;
    },
    deactivate(ctrl) {
      if (active === ctrl) active = null;
    },
    closeActive(opts) {
      if (active) active.close(opts);
    },
    dispose() {
      doc.removeEventListener('pointerdown', onDocPointerDown, true);
      doc.removeEventListener('keydown', onDocKeyDown, true);
      active = null;
    },
  };
}

export function createRpgSelect(config = {}) {
  const doc = config.doc || globalThis.document;
  const manager = config.manager || null;
  const onChange = typeof config.onChange === 'function' ? config.onChange : null;
  const uid = `rpg-cs-${++selectSeq}`;

  let items = [];
  let currentValue = '';
  let open = false;
  let activeIdx = -1;
  let optionBtns = [];

  const wrap = el(doc, 'div', `rpg-cselect ${config.className || ''}`.trim());
  const triggerBtn = el(doc, 'button', 'rpg-cselect-trigger');
  triggerBtn.type = 'button';
  triggerBtn.setAttribute('aria-haspopup', 'listbox');
  triggerBtn.setAttribute('aria-expanded', 'false');
  if (config.ariaLabel) triggerBtn.setAttribute('aria-label', config.ariaLabel);

  const labelSpan = el(doc, 'span', 'rpg-cselect-label', '');
  const caretSpan = el(doc, 'span', 'rpg-cselect-caret');
  caretSpan.append(makeIcon(doc, 'chevron', 12));
  triggerBtn.append(labelSpan, caretSpan);

  const menuEl = el(doc, 'div', 'rpg-cselect-menu');
  menuEl.setAttribute('role', 'listbox');
  menuEl.hidden = true;

  wrap.append(triggerBtn, menuEl);

  function syncTrigger() {
    const matched = items.find((it) => it.value === currentValue) || items[0] || null;
    labelSpan.textContent = matched ? matched.label : '';
    wrap.dataset.value = currentValue;
    for (let i = 0; i < optionBtns.length; i += 1) {
      const sel = items[i]?.value === currentValue;
      optionBtns[i].setAttribute('aria-selected', String(sel));
      optionBtns[i].classList.toggle('is-selected', sel);
    }
  }

  function updatePlacement() {
    menuEl.style.maxHeight = '';
    const view = doc.defaultView || globalThis;
    const vh = Number(view.innerHeight) || 900;
    const rect = triggerBtn.getBoundingClientRect ? triggerBtn.getBoundingClientRect() : { top: 100, bottom: 132 };
    const spaceBelow = Math.max(0, vh - rect.bottom - 12);
    const spaceAbove = Math.max(0, rect.top - 12);
    const estH = Math.min(240, items.length * 32 + 12);
    const dropUp = spaceBelow < Math.min(estH, 160) && spaceAbove > spaceBelow;
    wrap.classList.toggle('is-drop-up', dropUp);
    const avail = dropUp ? spaceAbove : spaceBelow;
    if (avail >= 72 && avail < 240) menuEl.style.maxHeight = `${Math.floor(avail)}px`;
  }

  function openMenu() {
    if (open || items.length === 0) return;
    if (manager) manager.activate(ctrl);
    open = true;
    menuEl.hidden = false;
    wrap.classList.add('is-open');
    triggerBtn.setAttribute('aria-expanded', 'true');
    updatePlacement();
    const cur = items.findIndex((it) => it.value === currentValue);
    activeIdx = cur >= 0 ? cur : 0;
    for (let i = 0; i < optionBtns.length; i += 1) {
      optionBtns[i].classList.toggle('is-active', i === activeIdx);
    }
  }

  function close({ restoreFocus = false } = {}) {
    if (!open) return;
    open = false;
    menuEl.hidden = true;
    wrap.classList.remove('is-open');
    triggerBtn.setAttribute('aria-expanded', 'false');
    if (manager) manager.deactivate(ctrl);
    if (restoreFocus && triggerBtn.isConnected && typeof triggerBtn.focus === 'function') {
      triggerBtn.focus();
    }
  }

  function pick(val, emit = true) {
    const str = String(val ?? '');
    const matched = items.find((it) => it.value === str);
    if (!matched) {
      close({ restoreFocus: false });
      return;
    }
    const changed = currentValue !== matched.value;
    currentValue = matched.value;
    syncTrigger();
    close({ restoreFocus: true });
    if (emit && changed && onChange) onChange(currentValue, matched);
  }

  function setOptions(nextItems, nextValue = null) {
    items = (Array.isArray(nextItems) ? nextItems : []).map((it) => (
      typeof it === 'string'
        ? { value: it, label: it }
        : { value: String(it.value ?? ''), label: String(it.label ?? it.value ?? '') }
    ));
    menuEl.replaceChildren();
    optionBtns = [];
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      const btn = el(doc, 'button', 'rpg-cselect-opt', it.label);
      btn.type = 'button';
      btn.id = `${uid}-o-${i}`;
      btn.setAttribute('role', 'option');
      btn.dataset.value = it.value;
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        pick(it.value, true);
      });
      optionBtns.push(btn);
      menuEl.append(btn);
    }
    const candidate = nextValue != null ? String(nextValue) : currentValue;
    currentValue = items.some((it) => it.value === candidate)
      ? candidate
      : (items[0]?.value || '');
    syncTrigger();
  }

  triggerBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (open) close({ restoreFocus: false });
    else openMenu();
  });

  triggerBtn.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (!open) {
        openMenu();
        return;
      }
      const delta = ev.key === 'ArrowDown' ? 1 : -1;
      activeIdx = (activeIdx + delta + items.length) % Math.max(1, items.length);
      for (let i = 0; i < optionBtns.length; i += 1) {
        optionBtns[i].classList.toggle('is-active', i === activeIdx);
      }
    } else if (ev.key === 'Enter' || ev.key === ' ') {
      if (open && activeIdx >= 0 && items[activeIdx]) {
        ev.preventDefault();
        pick(items[activeIdx].value, true);
      }
    }
  });

  const ctrl = {
    wrap,
    triggerBtn,
    setOptions,
    getValue: () => currentValue,
    setValue: (v) => {
      const str = String(v ?? '');
      if (items.some((it) => it.value === str)) {
        currentValue = str;
        syncTrigger();
      }
    },
    close,
  };

  setOptions(config.options || [], config.value ?? null);
  return ctrl;
}

// ============================================================================
// Paper-Doll <-> Backend Snake_Case Payload Mapper
// ============================================================================

function paperdollToBackendPatch(doll) {
  const n = normalizePaperdoll(doll);
  return {
    skin_color: n.skinTone,
    hair_style: n.hairStyle,
    hair_color: n.hairColor,
    headwear: n.headwear,
    top_style: n.topStyle,
    top_color: n.topColor,
    bottom_style: n.bottomStyle,
    bottom_color: n.bottomColor,
    weapon_style: n.weaponStyle,
    accent_color: n.accentColor,
  };
}

function buildBackendCustomSkillPayload(form) {
  const deliveryType = form.delivery || 'melee_arc';
  const rangePx = Math.max(24, Math.min(600, Math.round(Number(form.range) || 160)));
  const cooldownMs = Math.max(400, Math.min(60000, Math.round((Number(form.cooldownSec) || 3.5) * 1000)));
  const delivery = { type: deliveryType };
  if (deliveryType === 'melee_arc') {
    delivery.arc_deg = 135;
    delivery.radius_px = Math.min(420, rangePx);
  } else if (deliveryType === 'line_pierce') {
    delivery.width_px = 36;
  } else if (deliveryType === 'projectile_homing') {
    delivery.speed_px_s = 460;
    delivery.count = 4;
  } else if (deliveryType === 'chain_jump') {
    delivery.jumps = 4;
  } else if (deliveryType === 'aoe_ground') {
    delivery.radius_px = Math.min(200, Math.max(48, Math.round(rangePx * 0.55)));
    delivery.duration_ms = 350;
  } else if (deliveryType === 'dash_strike') {
    delivery.dash_px = Math.min(340, rangePx);
    delivery.width_px = 42;
  } else if (deliveryType === 'aura_buff') {
    delivery.radius_px = Math.min(280, rangePx);
    delivery.duration_ms = 6000;
  } else if (deliveryType === 'summon_unit') {
    delivery.duration_ms = 8000;
  }

  const chosenEffects = form.effects.length > 0 ? form.effects : ['damage'];
  const effects = chosenEffects.slice(0, 6).map((effType) => {
    if (effType === 'damage') return { type: 'damage', power: 1.5 };
    if (effType === 'shield_break') return { type: 'shield_break', power: 1.8 };
    if (effType === 'knockback') return { type: 'knockback', force: 120 };
    if (effType === 'stun') return { type: 'stun', duration_ms: 850 };
    if (effType === 'burn_dot') return { type: 'burn_dot', power: 0.5, duration_ms: 3000, ticks: 5 };
    if (effType === 'ally_haste') return { type: 'ally_haste', power: 1.3, duration_ms: 6000 };
    if (effType === 'boss_mark') return { type: 'boss_mark', bonus_pct: 15, duration_ms: 15000 };
    return { type: effType, power: 1.0 };
  });

  const vfxPresetMap = {
    melee_arc: 'slash_arc',
    line_pierce: 'beam',
    projectile_homing: 'projectile',
    chain_jump: 'lightning_chain',
    aoe_ground: 'ground_ring',
    dash_strike: 'dash_ghost',
    aura_buff: 'ground_ring',
    summon_unit: 'projectile',
  };

  return {
    id: String(form.id || '').trim().toLowerCase(),
    name: String(form.name || '').trim(),
    name_zh: String(form.nameZh || form.name || '').trim(),
    description: String(form.description || 'Custom Style C Magitech Skill').trim(),
    class_id: form.classId === 'any' ? 'universal' : (form.classId || 'universal'),
    unlock_level: 1,
    slot_hint: form.slotHint || 'Q',
    cooldown_ms: cooldownMs,
    range_px: rangePx,
    delivery,
    effects,
    vfx: {
      preset: vfxPresetMap[deliveryType] || 'slash_arc',
      color: form.color || '#00e5ff',
      hit_stop_ms: 45,
      screen_shake: 4.0,
    },
  };
}

// ============================================================================
// Main View Factory: createRpgView
// ============================================================================

// HUD writes: a value the node already shows is not written again, so an idle HUD costs no DOM mutation, style
// recalculation or layout. Text / hidden / title / class compare against the node itself (other code may write them
// too); inline style values are normalised by the browser, so those compare against the last value written here.
function setHudText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}
function setHudHidden(node, hidden) {
  if (node.hidden !== hidden) node.hidden = hidden;
}
function setHudTitle(node, title) {
  if (node.title !== title) node.title = title;
}
function setHudClass(node, cls, on) {
  if (node.classList.contains(cls) !== on) node.classList.toggle(cls, on);
}
const hudStyleWritten = new WeakMap();
function setHudStyle(node, prop, value) {
  let written = hudStyleWritten.get(node);
  if (!written) {
    written = Object.create(null);
    hudStyleWritten.set(node, written);
  }
  if (written[prop] === value) return;
  written[prop] = value;
  node.style[prop] = value;
}

export function createRpgView({
  container,
  api = null,
  getTasks = null,
  getSense = null,
  onOpenTask = null,
  assetBase = DEFAULT_ASSET_BASE,
} = {}) {
  const doc = container?.ownerDocument || globalThis.document;
  let mounted = false;
  let rafId = 0;
  let lastTs = 0;

  // Core simulation, renderer, camera & procedural Web Audio
  const sim = createRpgSim({ enableWildSpawner: true });
  const camera = createCameraState({ x: 760, y: 920, zoom: 1.05, followActive: true });
  const renderer = createRpgRenderer({ assetBase });
  const audio = createRpgAudio({ enabled: true, volume: 0.45 });

  // Cached backend data for drawers
  let backendState = null;
  let backendBestiary = null;
  let backendLeaderboard = null;
  let backendSkillIds = new Set();
  let lastTasks = [];
  let lastSense = null;
  let initialTasksHydrated = false;
  let activatedAtSec = null;
  const autoSyncedShipIds = new Set();
  const initialClosedIds = new Set();
  let liveShipSyncInflight = false;
  let lastLiveShipSyncAt = 0;

  // Interactive UI state
  let activeDrawer = null; // null | 'wardrobe' | 'skills' | 'bestiary' | 'guild'
  let questPopoverMonster = null;
  let hoveredTarget = null;
  let pointerStageX = 0;
  let pointerStageY = 0;
  let pointerDownInfo = null;
  let isDragging = false;
  let isDraggingMinimap = false;
  let toastText = '';
  let toastTimer = 0;
  let hudTickAccum = 0;

  // Keyboard movement: held keys feed the sim, and every change (press, release, release-all) goes through here
  const keyState = createKeyState((move) => sim.setPlayerInput(move));

  // Wardrobe & Skill Book UI state
  let wardrobeTarget = 'player'; // 'player' | projectId
  let wardrobePose = 'idle';
  let skillFilterClass = 'all';
  let skillFilterDelivery = 'all';
  let skillBuilderOpen = false;
  let guildStatusMsg = '';
  const customSkillForm = {
    id: '',
    name: '',
    nameZh: '',
    classId: 'universal',
    delivery: 'line_pierce',
    effects: ['damage', 'shield_break'],
    cooldownSec: 4.0,
    range: 240,
    slotHint: 'Q',
    color: '#00e5ff',
  };

  // DOM refs populated on mount
  let rootEl = null;
  let stageEl = null;
  let canvasEl = null;
  let ctx2d = null;
  let minimapCanvas = null;
  let minimapCtx = null;
  let portraitCanvas = null;
  let portraitCtx = null;
  let wardrobePreviewCanvas = null;
  let wardrobePreviewCtx = null;

  let hudNameEl = null;
  let hudRankEl = null;
  let hudLvEl = null;
  let hudXpFillEl = null;
  let hudGoldEl = null;
  let hudCrystalsEl = null;
  let controlSelect = null;
  let sfxBtn = null;
  let demoBannerEl = null;
  let demoBannerTextEl = null;
  let comboBadgeEl = null;
  let hoverCardEl = null;
  let questPopEl = null;
  let drawerEl = null;
  let drawerTitleEl = null;
  let drawerBodyEl = null;
  let toastEl = null;
  let zoomReadoutEl = null;
  let followBtn = null;
  let slotNodes = new Map();
  let toolbarBtns = new Map();
  let selectManager = null;
  let resizeObserver = null;
  const stageSize = { dpr: 1, w: 0, h: 0 };

  // --------------------------------------------------------------------------
  // Unified Safe API Caller (works with app.js api(path, body), object, or fetch)
  // --------------------------------------------------------------------------

  async function callApi(path, body = undefined) {
    try {
      if (typeof api === 'function') {
        return await api(path, body);
      }
      if (api && typeof api === 'object') {
        if (body !== undefined && typeof api.post === 'function') {
          return await api.post(path, body);
        }
        if (body === undefined && typeof api.get === 'function') {
          return await api.get(path);
        }
      }
      if (typeof globalThis.fetch === 'function') {
        const opts = body !== undefined
          ? {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-CSRF-Token': doc?.querySelector?.('meta[name=csrf]')?.content || '',
            },
            body: JSON.stringify(body),
          }
          : {};
        const res = await globalThis.fetch(path, opts);
        if (!res) return null;
        const data = await res.json();
        if (!res.ok) {
          return { ok: false, status: res.status, message: data?.message || `HTTP ${res.status}`, ...data };
        }
        return data;
      }
    } catch (err) {
      return { ok: false, offline: true, message: err?.message || 'offline' };
    }
    return { ok: false, offline: true, message: 'no_api' };
  }

  function showToast(msg, durationSec = 3.2) {
    toastText = String(msg || '');
    toastTimer = durationSec;
    if (toastEl) {
      toastEl.textContent = toastText;
      toastEl.hidden = !toastText;
    }
  }

  // --------------------------------------------------------------------------
  // Walkmask & Sim Landmark Alignment Bridge
  // --------------------------------------------------------------------------

  function alignActorsToWalkmask(world) {
    if (!world || world.source !== 'walkmask_json') return;
    const recClear = world.recommendedFootClearance || 6;
    sim.world = world;
    sim.player.footRadius = recClear;

    const board = getStation(world, 'bounty_board');
    if (board) {
      const p = findNearestWalkablePoint(world, board.standX, board.standY + 24, recClear) || board;
      sim.player.x = p.x;
      sim.player.y = p.y;
      camera.x = p.x;
      camera.y = p.y;
      camera.targetX = p.x;
      camera.targetY = p.y;
    }

    const stationByRole = {
      overlord: 'citadel_portal',
      clerk: 'reward_counter',
      smith: 'trial_anvil',
      appraiser: 'appraisal_desk',
      elder: 'elder_spire',
    };
    for (let i = 0; i < sim.npcs.length; i += 1) {
      const npc = sim.npcs[i];
      const st = getStation(world, stationByRole[npc.role]);
      if (st) {
        npc.x = st.x;
        npc.y = npc.role === 'overlord' ? st.y - 26 : st.y;
      }
    }

    const dock = getStation(world, 'airship_dock');
    if (dock && sim.airship) {
      sim.airship.x = dock.x;
      sim.airship.y = dock.y;
    }

    // Re-seat heroes & wild monsters onto verified walkmask coordinates
    const lounge = getStation(world, 'campfire_lounge');
    let hIdx = 0;
    for (const hero of sim.heroes.values()) {
      hero.footRadius = recClear;
      if (lounge) {
        const spots = lounge.loungeSpots || [{ x: lounge.x, y: lounge.y }];
        const spotIdx = hIdx % spots.length;
        const sp = spots[spotIdx];
        const pt = findNearestWalkablePoint(world, sp.x, sp.y, recClear) || sp;
        hero.x = pt.x;
        hero.y = pt.y;
        hero.loungeSpotIdx = spotIdx;
        hero.loungeActivity = sp.activity || hero.loungeActivity;
        hero.path = [];
      }
      hIdx += 1;
    }

    realignMonstersToWalkmaskHabitats(world);
  }

  function realignMonstersToWalkmaskHabitats(world) {
    if (!world || world.source !== 'walkmask_json' || !world.habitats) return;
    const habIdxMap = new Map();
    for (const m of sim.monsters.values()) {
      if (!m.alive) continue;
      const hab = world.habitats[m.habitat];
      if (!hab || !Array.isArray(hab.spawnPoints) || hab.spawnPoints.length === 0) continue;
      const distFromHab = Math.hypot(m.x - hab.cx, m.y - hab.cy);
      if (distFromHab > (hab.radius || 110) * 1.35) {
        const idx = habIdxMap.get(m.habitat) || 0;
        habIdxMap.set(m.habitat, idx + 1);
        const sp = hab.spawnPoints[idx % hab.spawnPoints.length];
        m.x = sp.x;
        m.y = sp.y;
        m.homeX = sp.x;
        m.homeY = sp.y;
      }
    }
  }

  async function bootstrapWorldAndState() {
    // 1. Load HD-2D manifest & assets in parallel with walkmask.json
    const cleanBase = String(assetBase || DEFAULT_ASSET_BASE).replace(/\/+$/, '');
    renderer.loadAssets(cleanBase);

    if (typeof globalThis.fetch === 'function') {
      try {
        const res = await globalThis.fetch(`${cleanBase}/walkmask.json`);
        if (res && res.ok) {
          const wmJson = await res.json();
          const world = loadWalkmaskData(wmJson);
          alignActorsToWalkmask(world);
        }
      } catch {
        // Keep procedural world seamlessly
      }
    }

    // 2. Hydrate persisted RPG state & skills catalog from backend
    const [stateRes, skillsRes] = await Promise.all([
      callApi('/api/rpg/state'),
      callApi('/api/rpg/skills'),
    ]);

    if (skillsRes && skillsRes.ok && Array.isArray(skillsRes.skills)) {
      backendSkillIds = new Set(skillsRes.skills.map((s) => s.id));
      sim.registerSkills(skillsRes.skills.map((s) => ({ ...s, isPlugin: s.source === 'custom' })));
    }

    if (stateRes && stateRes.ok) {
      applyBackendState(stateRes, { authoritativeReset: true });
    }

    // 3. Initial task sync from host callbacks
    const initTasks = typeof getTasks === 'function' ? getTasks() : lastTasks;
    const initSense = typeof getSense === 'function' ? getSense() : lastSense;
    updateData(initTasks, initSense);
  }

  function parseTaskShippedSec(task) {
    for (const key of ['shipped_at', 'closed_at', 'last_at', 'updated_at']) {
      const raw = task?.[key];
      if (raw == null || raw === '') continue;
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        return raw > 1e12 ? raw / 1000 : raw;
      }
      const num = Number(raw);
      if (Number.isFinite(num) && String(raw).trim() !== '') {
        return num > 1e12 ? num / 1000 : num;
      }
      const parsed = Date.parse(String(raw));
      if (Number.isFinite(parsed)) return parsed / 1000;
    }
    return null;
  }

  async function maybeAutoSyncLiveShippedTasks(taskList) {
    if (!mounted || sim.demo.active || liveShipSyncInflight || !Array.isArray(taskList) || taskList.length === 0) {
      return;
    }
    if (!backendState) return;

    const pendingLiveIds = [];
    for (let i = 0; i < taskList.length; i += 1) {
      const t = taskList[i];
      const tid = String(t?.id || '').trim();
      if (!tid || autoSyncedShipIds.has(tid)) continue;
      const st = String(t?.state || t?.status || '').trim().toLowerCase();
      if (t?.shipped !== true && st !== 'closed' && st !== 'shipped' && st !== 'done' && st !== 'merged') {
        continue;
      }
      const tsSec = parseTaskShippedSec(t);
      const transitionedLive = initialTasksHydrated && !initialClosedIds.has(tid);
      if (!transitionedLive && activatedAtSec != null && tsSec != null && tsSec < activatedAtSec) {
        // Pre-activation historical task: leave untouched until user clicks one-click 追認歷史戰功!
        autoSyncedShipIds.add(tid);
        continue;
      }
      pendingLiveIds.push(tid);
    }

    if (pendingLiveIds.length === 0) return;
    const nowMs = Date.now();
    if (nowMs - lastLiveShipSyncAt < 1500) return;

    for (let i = 0; i < pendingLiveIds.length; i += 1) {
      autoSyncedShipIds.add(pendingLiveIds[i]);
    }
    liveShipSyncInflight = true;
    lastLiveShipSyncAt = nowMs;
    try {
      const res = await callApi('/api/rpg/sync-history', { include_historical: false });
      if (!mounted) return;
      const awarded = Number(res?.awarded_count ?? res?.credited_count ?? 0) || 0;
      if (res && res.ok && awarded > 0) {
        const st = await callApi('/api/rpg/state');
        if (mounted && st && st.ok) {
          applyBackendState(st, { emitLevelUpVfx: true });
        }
      }
    } finally {
      liveShipSyncInflight = false;
    }
  }

  function applyBackendState(st, { authoritativeReset = false, emitLevelUpVfx = false } = {}) {
    if (!st || typeof st !== 'object') return;
    backendState = st;
    const rawActTs = st.prefs?.activated_at_ts ?? st.player?.prefs?.activated_at_ts;
    const rawActIso = st.prefs?.activated_at ?? st.player?.prefs?.activated_at;
    if (Number.isFinite(Number(rawActTs))) {
      activatedAtSec = Number(rawActTs);
    } else if (typeof rawActIso === 'string' && rawActIso) {
      const parsedAct = Date.parse(rawActIso);
      if (Number.isFinite(parsedAct)) activatedAtSec = parsedAct / 1000;
    }
    if (st.bestiary) backendBestiary = st.bestiary;
    if (Array.isArray(st.leaderboard)) {
      backendLeaderboard = {
        adventurers: st.leaderboard,
        recent_ledger: st.recent_ledger || [],
      };
    }

    const syncActorXp = (actor, xpVal) => {
      const nextXp = Math.max(0, Math.round(Number(xpVal)));
      if (!Number.isFinite(nextXp)) return;
      if (nextXp > (actor.totalXp || 0)) {
        sim._grantXp(actor, nextXp - (actor.totalXp || 0), emitLevelUpVfx);
      } else if (authoritativeReset && nextXp < (actor.totalXp || 0)) {
        const prog = levelFromTotalXp(nextXp);
        actor.totalXp = nextXp;
        actor.level = prog.level;
        actor.paragon = prog.paragon;
        actor.jobTier = prog.jobTier;
        actor.rank = getRankForClass(actor.classId, prog.level);
      }
    };

    const p = st.player;
    if (p) {
      if (p.name) sim.player.name = p.name;
      if (p.class_id && MODERN_CLASSES[p.class_id]) sim.player.classId = p.class_id;
      if (Number.isFinite(Number(p.gold))) sim.player.gold = Number(p.gold);
      if (Number.isFinite(Number(p.crystals))) sim.player.crystals = Number(p.crystals);
      if (p.paperdoll) sim.player.paperdoll = normalizePaperdoll(p.paperdoll, sim.player.paperdoll);
      if (p.loadout && typeof p.loadout === 'object') {
        for (const [slot, sid] of Object.entries(p.loadout)) {
          if (sim.skillRegistry.has(sid)) sim.setPlayerLoadout(slot, sid);
        }
      }
      const pXp = Number(p.xp ?? p.total_xp);
      if (Number.isFinite(pXp)) syncActorXp(sim.player, pXp);
    }

    if (Array.isArray(st.adventurers)) {
      for (let i = 0; i < st.adventurers.length; i += 1) {
        const adv = st.adventurers[i];
        const hero = sim.heroes.get(adv.project_id);
        if (hero && Number.isFinite(Number(adv.xp))) syncActorXp(hero, adv.xp);
      }
    }
    if (authoritativeReset && Array.isArray(st.bestiary?.species)) {
      for (let i = 0; i < st.bestiary.species.length; i += 1) {
        const sp = st.bestiary.species[i];
        sim.bestiaryKills[sp.species_id] = Number(sp.kill_count) || 0;
      }
    }

    const mappedState = {
      player: p
        ? {
          crystals: p.crystals,
          gold: p.gold,
          totalXp: p.xp,
          paperdoll: p.paperdoll,
        }
        : null,
      adventurers: Array.isArray(st.adventurers)
        ? st.adventurers.map((a) => ({
          projectId: a.project_id,
          name: a.display_name || a.project_id,
          classId: a.class_id,
          totalXp: a.xp,
          paperdoll: a.paperdoll,
        }))
        : [],
      bestiary: st.bestiary?.species
        ? Object.fromEntries(st.bestiary.species.map((s) => [s.species_id, s.kill_count || 0]))
        : null,
    };
    sim.syncTasks(lastTasks, lastSense, mappedState);
    if (sim.world.source === 'walkmask_json') {
      for (const h of sim.heroes.values()) h.footRadius = sim.world.recommendedFootClearance || 6;
    }
    syncControlSelectOptions();
    syncHud();
    if (activeDrawer) renderDrawerBody();
  }

  // --------------------------------------------------------------------------
  // Wire Simulation Callbacks (Wild Kill, Assist Mark, Level Up, Interact)
  // --------------------------------------------------------------------------

  sim.callbacks.onWildKill = (ev) => {
    showToast(`討伐荒野魔物 +${ev.xp} XP · +${ev.crystals} 水晶 · +${ev.gold} 金幣`, 2.8);
    callApi('/api/rpg/wild-kill', {
      species_id: ev.speciesId,
      tier: ev.tier,
      combo: Math.max(1, sim.combo.count || 1),
    }).then((res) => {
      if (res && res.ok && activeDrawer === 'bestiary') {
        refreshBestiaryDrawer();
      }
    });
  };

  sim.callbacks.onBossMark = (ev) => {
    showToast(`協戰印記已標記！任務 Ship 時額外獲得 +${ev.bonusPct || 15}% 戰功獎勵`, 3.2);
    callApi('/api/rpg/assist', {
      task_id: ev.taskId,
      combo_peak: Math.max(1, sim.combo.maxCombo || 1),
      shield_broken: sim.stats.shieldsBroken > 0,
    });
  };

  sim.callbacks.onLevelUp = (ev) => {
    const rankLabel = ev.rank?.titleZh || ev.rank?.title || '';
    const msg = ev.evolved
      ? `轉職覺醒！${ev.projectId || '工會會長'} 晉升 Lv.${ev.newLevel}「${rankLabel}」`
      : `升級！${ev.projectId || '工會會長'} 達成 Lv.${ev.newLevel}`;
    showToast(msg, 3.8);
  };

  sim.callbacks.onInteract = (payload) => {
    if (!payload) return;
    if (payload.kind === 'monster') {
      const liveMon = sim.monsters.get(payload.id);
      if (liveMon) openQuestPopover(liveMon);
      return;
    }
    if (payload.kind === 'station') {
      if (payload.role === 'bounty') openDrawer('skills');
      else if (payload.role === 'ship') openDrawer('guild');
      else if (payload.role === 'lounge') openDrawer('wardrobe');
      else showToast(`已檢視據點：${payload.nameZh || payload.name}`, 2.4);
    }
  };

  // --------------------------------------------------------------------------
  // HUD, Action Bar, Smart Floating Hover Card & Quest Scroll Popover
  // --------------------------------------------------------------------------

  function syncControlSelectOptions() {
    if (!controlSelect) return;
    const opts = [{ value: 'player', label: `會長 · ${sim.player.name || 'Guild Master'}` }];
    for (const [pid, hero] of sim.heroes.entries()) {
      const cls = getClassMeta(hero.classId);
      opts.push({
        value: pid,
        label: `附身 · ${hero.name || pid} (Lv.${hero.level} ${cls.nameZh})`,
      });
    }
    controlSelect.setOptions(opts, sim.controlledId);
  }

  function syncHud() {
    if (!mounted) return;
    const actor = sim.getControlledActor();
    const cls = getClassMeta(actor.classId);
    const rank = getRankForClass(actor.classId, actor.level);
    const prog = levelFromTotalXp(actor.totalXp || 0);

    if (hudNameEl) {
      setHudText(hudNameEl, actor.kind === 'player'
        ? (actor.name || 'Guild Master')
        : `${actor.name || actor.projectId} [附身]`);
    }
    if (hudRankEl) setHudText(hudRankEl, `${cls.nameZh} · ${rank.titleZh}`);
    if (hudLvEl) {
      setHudText(hudLvEl, actor.paragon > 0
        ? `Lv.${actor.level} +P${actor.paragon}`
        : `Lv.${actor.level}`);
    }
    if (hudXpFillEl) {
      setHudStyle(hudXpFillEl, 'width', `${Math.round((prog.progress || 0) * 100)}%`);
    }
    if (hudGoldEl) setHudText(hudGoldEl, String(sim.player.gold || 0));
    if (hudCrystalsEl) setHudText(hudCrystalsEl, String(sim.player.crystals || 0));

    if (portraitCtx) {
      renderer.renderPaperdollPreview(portraitCtx, actor.paperdoll, actor.level, {
        width: 44,
        height: 44,
        pose: actor.pose || 'idle',
        time: sim.time,
      });
    }

    // Combo badge
    if (comboBadgeEl) {
      const cnt = sim.combo.count || 0;
      setHudHidden(comboBadgeEl, cnt <= 0);
      if (cnt > 0) setHudText(comboBadgeEl, `COMBO x${cnt}`);
    }

    // Demo phase banner
    if (demoBannerEl && demoBannerTextEl) {
      setHudHidden(demoBannerEl, !sim.demo.active);
      if (sim.demo.active) {
        setHudText(demoBannerTextEl, DEMO_PHASE_LABELS[sim.demo.phaseName] || `Demo Phase ${sim.demo.phase}/6`);
      }
    }

    // Skill action bar live cooldowns
    const controlled = sim.getControlledActor();
    for (let i = 0; i < SLOT_ORDER.length; i += 1) {
      const slotKey = SLOT_ORDER[i];
      const refs = slotNodes.get(slotKey);
      if (!refs) continue;
      const sid = controlled.loadout?.[slotKey];
      const skill = sid ? sim.skillRegistry.get(sid) : null;
      const cdRem = sid ? sim.skillEngine.getCooldownRemaining(controlled.id, sid) : 0;
      const cdMax = Math.max(0.1, skill?.cooldownSec || 1);
      const pct = cdRem > 0.02 ? Math.min(100, (cdRem / cdMax) * 100) : 0;

      setHudText(refs.nameEl, skill ? (skill.nameZh || skill.name).slice(0, 6) : '未裝備');
      setHudStyle(refs.accentEl, 'background', skill?.vfx?.color || '#38bdf8');
      setHudStyle(refs.cdFillEl, 'height', `${pct.toFixed(1)}%`);
      setHudText(refs.cdTextEl, cdRem > 0.05 ? `${cdRem.toFixed(1)}s` : '');
      setHudClass(refs.btn, 'is-cooling', cdRem > 0.05);
      setHudTitle(refs.btn, skill
        ? `${skill.nameZh || skill.name} (${skill.delivery}) · CD ${skill.cooldownSec}s`
        : slotKey);
    }

    if (zoomReadoutEl) {
      setHudText(zoomReadoutEl, `${Math.round((camera.zoom || 1) * 100)}%`);
    }
    if (followBtn) {
      setHudClass(followBtn, 'is-active', Boolean(camera.followActive));
    }
  }

  function updateHoverCard() {
    if (!hoverCardEl || !stageEl) return;
    if (!hoveredTarget || isDragging || activeDrawer) {
      hoverCardEl.hidden = true;
      return;
    }

    hoverCardEl.replaceChildren();
    if (hoveredTarget.kind === 'monster') {
      const m = hoveredTarget.entity;
      const head = el(doc, 'div', 'rpg-hc-head');
      const tierBadge = el(doc, 'span', `rpg-tier-badge is-t${m.tier || 1}`, `T${m.tier || 1}`);
      const title = el(doc, 'span', 'rpg-hc-title', m.speciesNameZh || m.speciesName || m.speciesId);
      const trackTag = el(
        doc,
        'span',
        `rpg-hc-tag ${m.track === 'real' ? 'is-real' : 'is-wild'}`,
        m.track === 'real' ? 'REAL PR' : (m.isMimic ? 'MIMIC' : 'WILD'),
      );
      head.append(tierBadge, title, trackTag);
      hoverCardEl.append(head);

      if (m.track === 'real') {
        hoverCardEl.append(el(doc, 'div', 'rpg-hc-sub', `[${m.projectId}] ${m.title}`));
        hoverCardEl.append(el(
          doc,
          'div',
          'rpg-hc-meta',
          `階段：${m.stage || 'dev'} · 複雜度：${m.riskTier || 'C1'} · ${HABITAT_LABELS[m.habitat] || m.habitat}`,
        ));
      } else {
        hoverCardEl.append(el(
          doc,
          'div',
          'rpg-hc-meta',
          `棲息地：${HABITAT_LABELS[m.habitat] || m.habitat} · 擊殺獎勵 +${m.xpReward} XP / +${m.crystalReward} 水晶`,
        ));
      }

      hoverCardEl.append(el(
        doc,
        'div',
        'rpg-hc-bars',
        `HP ${Math.round(m.hp)} / ${Math.round(m.maxHp)}   ·   護盾 ${Math.round(m.shieldHp || 0)} / ${Math.round(m.maxShieldHp || 0)}`,
      ));

      const chips = el(doc, 'div', 'rpg-hc-chips');
      const affixes = Array.isArray(m.affixes) ? m.affixes : [];
      for (let i = 0; i < affixes.length; i += 1) {
        const meta = MONSTER_AFFIXES[affixes[i]];
        if (meta) chips.append(el(doc, 'span', `rpg-affix-chip is-${meta.id}`, meta.labelZh));
      }
      if (m.bossMark) {
        chips.append(el(doc, 'span', 'rpg-affix-chip is-assist', '協戰印記 +15%'));
      }
      if (chips.childNodes.length > 0) hoverCardEl.append(chips);
    } else {
      const a = hoveredTarget.entity;
      const cls = getClassMeta(a.classId);
      const rank = getRankForClass(a.classId, a.level);
      const head = el(doc, 'div', 'rpg-hc-head');
      head.append(
        el(doc, 'span', 'rpg-tier-badge is-hero', `Lv.${a.level || 1}`),
        el(doc, 'span', 'rpg-hc-title', a.name || a.projectId || 'Hero'),
        el(doc, 'span', 'rpg-hc-tag is-hero', cls.nameZh),
      );
      hoverCardEl.append(
        head,
        el(doc, 'div', 'rpg-hc-sub', `稱號：${rank.titleZh} (${rank.title})`),
        el(doc, 'div', 'rpg-hc-meta', `狀態：${HERO_STATE_LABELS[a.state] || '待命巡邏'} · XP ${a.totalXp || 0}`),
      );
    }

    hoverCardEl.hidden = false;

    // Smart viewport-clamped positioning (never clips stage edges!)
    const sw = stageEl.clientWidth || 1000;
    const sh = stageEl.clientHeight || 600;
    const cardW = Math.min(300, hoverCardEl.offsetWidth || 260);
    const cardH = Math.min(200, hoverCardEl.offsetHeight || 116);
    const margin = 14;

    let left = pointerStageX + 18;
    let top = pointerStageY + 18;
    if (left + cardW + margin > sw) left = pointerStageX - cardW - 16;
    if (top + cardH + margin > sh) top = pointerStageY - cardH - 16;
    left = Math.max(margin, Math.min(sw - cardW - margin, left));
    top = Math.max(66, Math.min(sh - cardH - 86, top));

    hoverCardEl.style.left = `${Math.round(left)}px`;
    hoverCardEl.style.top = `${Math.round(top)}px`;
  }

  function openQuestPopover(monster) {
    if (!questPopEl || !monster) return;
    questPopoverMonster = monster;
    questPopEl.replaceChildren();

    const head = el(doc, 'div', 'rpg-qp-head');
    const titleWrap = el(doc, 'div', 'rpg-qp-title-wrap');
    titleWrap.append(
      el(doc, 'span', `rpg-tier-badge is-t${monster.tier || 1}`, `T${monster.tier || 1}`),
      el(doc, 'h3', 'rpg-qp-title', monster.title || monster.speciesNameZh || monster.speciesId),
    );
    const closeBtn = el(doc, 'button', 'rpg-icon-btn');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '關閉任務捲軸');
    closeBtn.append(makeIcon(doc, 'close', 14));
    closeBtn.addEventListener('click', closeQuestPopover);
    head.append(titleWrap, closeBtn);
    questPopEl.append(head);

    const body = el(doc, 'div', 'rpg-qp-body');
    const cleanBase = String(assetBase || DEFAULT_ASSET_BASE).replace(/\/+$/, '');
    const topRow = el(doc, 'div', 'rpg-qp-meta-row');
    const thumb = el(doc, 'img', 'rpg-qp-thumb');
    thumb.src = `${cleanBase}/monsters/${monster.speciesId}.png`;
    thumb.alt = monster.speciesNameZh || monster.speciesId;
    const infoCol = el(doc, 'div', 'rpg-qp-info');
    infoCol.append(
      el(doc, 'div', 'rpg-qp-line', `物種：${monster.speciesNameZh || monster.speciesName} (${monster.speciesId})`),
      el(doc, 'div', 'rpg-qp-line', monster.track === 'real'
        ? `專案：${monster.projectId} · 任務 ID：${monster.taskId} · 風險：${monster.riskTier || 'C1'}`
        : `荒野討伐目標 · 棲息地：${HABITAT_LABELS[monster.habitat] || monster.habitat}`),
      el(doc, 'div', 'rpg-qp-line', `懸賞：+${monster.xpReward} XP · +${monster.goldReward} 金幣 · +${monster.crystalReward} 水晶`),
    );
    topRow.append(thumb, infoCol);
    body.append(topRow);

    // 6-stage PR Pipeline Progress Stepper
    if (monster.track === 'real') {
      const stageIdx = Math.max(0, STAGE_STEPS.findIndex((s) => s.id === monster.stage));
      const stepper = el(doc, 'div', 'rpg-qp-stepper');
      for (let i = 0; i < STAGE_STEPS.length; i += 1) {
        const st = STAGE_STEPS[i];
        const cls = i < stageIdx ? 'is-done' : i === stageIdx ? 'is-current' : '';
        stepper.append(el(doc, 'div', `rpg-qp-step ${cls}`.trim(), st.label));
      }
      body.append(stepper);
    }

    // Affixes & Assist Bonus Badge
    const chipRow = el(doc, 'div', 'rpg-hc-chips');
    const affixes = Array.isArray(monster.affixes) ? monster.affixes : [];
    for (let i = 0; i < affixes.length; i += 1) {
      const am = MONSTER_AFFIXES[affixes[i]];
      if (am) chipRow.append(el(doc, 'span', `rpg-affix-chip is-${am.id}`, am.labelZh));
    }
    chipRow.append(el(
      doc,
      'span',
      `rpg-affix-chip ${monster.bossMark ? 'is-assist' : 'is-muted'}`,
      monster.bossMark ? '協戰印記已生效 (+15% Ship 獎勵)' : '施放技能命中可附加 +15% 協戰獎勵',
    ));
    body.append(chipRow);

    if (monster.track === 'real') {
      body.append(el(
        doc,
        'div',
        'rpg-qp-note',
        '雙軌安全保護：會長攻擊可破除雜訊護盾與累積協戰加成，但真實 PR 僅在工廠完成 Ship 後才會正式擊殺結算。',
      ));
    }

    const actions = el(doc, 'div', 'rpg-qp-actions');
    const strikeBtn = el(doc, 'button', 'rpg-btn is-accent', '發動連斬協戰');
    strikeBtn.type = 'button';
    strikeBtn.addEventListener('click', () => {
      audio.unlock();
      sim.setPlayerInput({ aimX: monster.x, aimY: monster.y });
      sim.triggerPrimaryAttack();
      closeQuestPopover();
    });
    actions.append(strikeBtn);

    if (monster.track === 'real' && monster.taskId && typeof onOpenTask === 'function') {
      const openBtn = el(doc, 'button', 'rpg-btn is-gold', '開啟任務詳情');
      openBtn.type = 'button';
      openBtn.addEventListener('click', () => {
        onOpenTask(monster.taskId);
      });
      actions.append(openBtn);
    }
    body.append(actions);
    questPopEl.append(body);
    questPopEl.hidden = false;
  }

  function closeQuestPopover() {
    questPopoverMonster = null;
    if (questPopEl) questPopEl.hidden = true;
  }

  // --------------------------------------------------------------------------
  // 4 Style C Dark-Obsidian Neon Glass Drawers
  // --------------------------------------------------------------------------

  function openDrawer(kind) {
    if (activeDrawer === kind) {
      closeDrawer();
      return;
    }
    activeDrawer = kind;
    closeQuestPopover();
    if (hoverCardEl) hoverCardEl.hidden = true;
    for (const [k, btn] of toolbarBtns.entries()) {
      btn.classList.toggle('is-active', k === kind);
    }
    if (drawerEl) drawerEl.hidden = false;
    rootEl?.classList.add('has-drawer');
    renderDrawerBody();

    if (kind === 'bestiary') refreshBestiaryDrawer();
    if (kind === 'guild') refreshGuildDrawer();
  }

  function closeDrawer() {
    activeDrawer = null;
    if (selectManager) selectManager.closeActive({ restoreFocus: false });
    for (const btn of toolbarBtns.values()) btn.classList.remove('is-active');
    if (drawerEl) drawerEl.hidden = true;
    rootEl?.classList.remove('has-drawer');
    wardrobePreviewCanvas = null;
    wardrobePreviewCtx = null;
  }

  function renderDrawerBody() {
    if (!drawerEl || !drawerTitleEl || !drawerBodyEl || !activeDrawer) return;
    if (selectManager) selectManager.closeActive({ restoreFocus: false });
    drawerBodyEl.replaceChildren();
    wardrobePreviewCanvas = null;
    wardrobePreviewCtx = null;

    if (activeDrawer === 'wardrobe') {
      drawerTitleEl.textContent = '公會更衣室 · 7 層都會紙娃娃';
      buildWardrobeDrawer(drawerBodyEl);
    } else if (activeDrawer === 'skills') {
      drawerTitleEl.textContent = '技能書與外掛工坊 (Schema v1)';
      buildSkillBookDrawer(drawerBodyEl);
    } else if (activeDrawer === 'bestiary') {
      drawerTitleEl.textContent = '8 階魔物圖鑑 · 16 物種名錄';
      buildBestiaryDrawer(drawerBodyEl);
    } else if (activeDrawer === 'guild') {
      drawerTitleEl.textContent = '公會戰功榜與歷史追認';
      buildGuildDrawer(drawerBodyEl);
    }
  }

  // --- Drawer 1: Wardrobe (7-Layer Paper-Doll) ---
  function getWardrobeActor() {
    if (wardrobeTarget !== 'player' && sim.heroes.has(wardrobeTarget)) {
      return sim.heroes.get(wardrobeTarget);
    }
    wardrobeTarget = 'player';
    return sim.player;
  }

  function buildWardrobeDrawer(host) {
    const actor = getWardrobeActor();

    // Target switcher
    const targetOpts = [{ value: 'player', label: `工會會長 · ${sim.player.name || 'Guild Master'}` }];
    for (const [pid, hero] of sim.heroes.entries()) {
      targetOpts.push({ value: pid, label: `專案冒險者 · ${hero.name || pid}` });
    }
    const targetRow = el(doc, 'div', 'rpg-field');
    targetRow.append(el(doc, 'label', 'rpg-field-label', '換裝對象'));
    const targetSel = createRpgSelect({
      doc,
      manager: selectManager,
      ariaLabel: '換裝對象',
      options: targetOpts,
      value: wardrobeTarget,
      onChange: (val) => {
        wardrobeTarget = val;
        renderDrawerBody();
      },
    });
    targetRow.append(targetSel.wrap);
    host.append(targetRow);

    // Enlarged HD Live Preview Canvas + Pose Switcher
    const previewWrap = el(doc, 'div', 'rpg-wardrobe-preview');
    wardrobePreviewCanvas = el(doc, 'canvas', 'rpg-wardrobe-canvas');
    wardrobePreviewCanvas.width = 220;
    wardrobePreviewCanvas.height = 220;
    wardrobePreviewCtx = wardrobePreviewCanvas.getContext('2d');
    const poseBar = el(doc, 'div', 'rpg-pose-bar');
    for (const p of ['idle', 'walk', 'attack', 'cast']) {
      const pBtn = el(doc, 'button', `rpg-chip-btn ${wardrobePose === p ? 'is-active' : ''}`, p.toUpperCase());
      pBtn.type = 'button';
      pBtn.addEventListener('click', () => {
        wardrobePose = p;
        for (const c of poseBar.children) c.classList.toggle('is-active', c === pBtn);
      });
      poseBar.append(pBtn);
    }
    previewWrap.append(wardrobePreviewCanvas, poseBar);
    host.append(previewWrap);

    const updateActorDoll = (patch) => {
      actor.paperdoll = normalizePaperdoll({ ...actor.paperdoll, ...patch }, actor.paperdoll);
      syncHud();
    };

    const addSelectField = (label, opts, current, onPick) => {
      const row = el(doc, 'div', 'rpg-field');
      row.append(el(doc, 'label', 'rpg-field-label', label));
      const sel = createRpgSelect({
        doc,
        manager: selectManager,
        ariaLabel: label,
        options: opts,
        value: current,
        onChange: onPick,
      });
      row.append(sel.wrap);
      host.append(row);
    };

    const addColorRow = (label, colors, current, onPick) => {
      const row = el(doc, 'div', 'rpg-field');
      row.append(el(doc, 'label', 'rpg-field-label', label));
      const chips = el(doc, 'div', 'rpg-swatch-row');
      for (let i = 0; i < colors.length; i += 1) {
        const hex = colors[i];
        const sw = el(doc, 'button', `rpg-swatch ${current?.toLowerCase() === hex.toLowerCase() ? 'is-active' : ''}`);
        sw.type = 'button';
        sw.style.backgroundColor = hex;
        sw.title = hex;
        sw.setAttribute('aria-label', `${label} ${hex}`);
        sw.addEventListener('click', () => {
          for (const c of chips.children) c.classList.toggle('is-active', c === sw);
          onPick(hex);
        });
        chips.append(sw);
      }
      row.append(chips);
      host.append(row);
    };

    addSelectField(
      '現代職業 (6 職系)',
      CLASS_IDS.map((cid) => ({ value: cid, label: `${MODERN_CLASSES[cid].nameZh} (${MODERN_CLASSES[cid].name})` })),
      actor.classId,
      (val) => {
        actor.classId = val;
        actor.rank = getRankForClass(val, actor.level);
        syncControlSelectOptions();
        syncHud();
      },
    );

    addSelectField(
      '髮型 (8 款)',
      HAIR_STYLES.map((h) => ({ value: h, label: HAIR_LABELS[h] || h })),
      actor.paperdoll.hairStyle,
      (val) => updateActorDoll({ hairStyle: val }),
    );
    addSelectField(
      '頭飾／臉飾 (9 款)',
      ['none', ...HEADWEAR_STYLES].map((h) => ({ value: h, label: HEADWEAR_LABELS[h] || h })),
      actor.paperdoll.headwear,
      (val) => updateActorDoll({ headwear: val }),
    );
    addSelectField(
      '現代上衣 (8 款)',
      TOP_STYLES.map((t) => ({ value: t, label: TOP_LABELS[t] || t })),
      actor.paperdoll.topStyle,
      (val) => updateActorDoll({ topStyle: val }),
    );
    addSelectField(
      '下裝與鞋靴 (6 款)',
      BOTTOM_STYLES.map((b) => ({ value: b, label: BOTTOM_LABELS[b] || b })),
      actor.paperdoll.bottomStyle,
      (val) => updateActorDoll({ bottomStyle: val }),
    );
    addSelectField(
      '魔導武裝 (6 款)',
      WEAPON_STYLES.map((w) => ({ value: w, label: WEAPON_LABELS[w] || w })),
      actor.paperdoll.weaponStyle,
      (val) => updateActorDoll({ weaponStyle: val }),
    );

    addColorRow('膚色', SKIN_TONES, actor.paperdoll.skinTone, (hex) => updateActorDoll({ skinTone: hex }));
    addColorRow('髮色', HAIR_COLORS, actor.paperdoll.hairColor, (hex) => updateActorDoll({ hairColor: hex }));
    addColorRow('上衣主色', TOP_COLORS, actor.paperdoll.topColor, (hex) => updateActorDoll({ topColor: hex }));
    addColorRow('下裝色', BOTTOM_COLORS, actor.paperdoll.bottomColor, (hex) => updateActorDoll({ bottomColor: hex }));
    addColorRow('霓虹光效色', NEON_ACCENTS, actor.paperdoll.accentColor, (hex) => updateActorDoll({ accentColor: hex }));

    const saveStatus = el(doc, 'div', 'rpg-form-status', '');
    const saveBtn = el(doc, 'button', 'rpg-btn is-accent rpg-btn-block', '儲存紙娃娃造型');
    saveBtn.type = 'button';
    saveBtn.addEventListener('click', async () => {
      const isPlayer = wardrobeTarget === 'player';
      const endpoint = isPlayer ? '/api/rpg/player' : '/api/rpg/adventurer';
      const payload = isPlayer
        ? { class_id: actor.classId, paperdoll: paperdollToBackendPatch(actor.paperdoll) }
        : { project_id: actor.projectId, class_id: actor.classId, paperdoll: paperdollToBackendPatch(actor.paperdoll) };

      saveBtn.disabled = true;
      const res = await callApi(endpoint, payload);
      saveBtn.disabled = false;

      if (res && res.ok) {
        saveStatus.textContent = '已同步儲存至公會資料庫！';
        showToast('紙娃娃造型已儲存', 2.4);
      } else {
        saveStatus.textContent = '離線／演示模式：已於本機即時套用造型。';
        showToast('已即時套用造型（本機預覽）', 2.4);
      }
    });

    host.append(saveBtn, saveStatus);
  }

  // --- Drawer 2: Extensible Skill Book & Custom Skill Builder ---
  function buildSkillBookDrawer(host) {
    const controls = el(doc, 'div', 'rpg-sb-toolbar');
    const toggleBuilderBtn = el(
      doc,
      'button',
      `rpg-btn ${skillBuilderOpen ? 'is-gold' : 'is-accent'}`,
      skillBuilderOpen ? '返回技能書目錄' : '新增自訂技能 (Schema v1)',
    );
    toggleBuilderBtn.type = 'button';
    toggleBuilderBtn.addEventListener('click', () => {
      skillBuilderOpen = !skillBuilderOpen;
      renderDrawerBody();
    });
    controls.append(toggleBuilderBtn);
    host.append(controls);

    if (skillBuilderOpen) {
      buildCustomSkillForm(host);
      return;
    }

    // Filters
    const filterGrid = el(doc, 'div', 'rpg-sb-filters');
    const clsSel = createRpgSelect({
      doc,
      manager: selectManager,
      ariaLabel: '篩選職業',
      options: [
        { value: 'all', label: '全部職業' },
        { value: 'any', label: '通用技能' },
        ...CLASS_IDS.map((cid) => ({ value: cid, label: MODERN_CLASSES[cid].nameZh })),
      ],
      value: skillFilterClass,
      onChange: (val) => {
        skillFilterClass = val;
        renderDrawerBody();
      },
    });
    const delSel = createRpgSelect({
      doc,
      manager: selectManager,
      ariaLabel: '篩選投射原語',
      options: [
        { value: 'all', label: '全部原語 (8)' },
        ...DELIVERY_TYPES.map((d) => ({ value: d, label: d })),
      ],
      value: skillFilterDelivery,
      onChange: (val) => {
        skillFilterDelivery = val;
        renderDrawerBody();
      },
    });
    filterGrid.append(clsSel.wrap, delSel.wrap);
    host.append(filterGrid);

    const controlled = sim.getControlledActor();
    const allSkills = sim.skillRegistry.list().filter((s) => {
      if (skillFilterClass !== 'all') {
        const sc = s.classId === 'universal' ? 'any' : s.classId;
        if (sc !== skillFilterClass) return false;
      }
      if (skillFilterDelivery !== 'all' && s.delivery !== skillFilterDelivery) return false;
      return true;
    }).sort((a, b) => Number(Boolean(b.isPlugin)) - Number(Boolean(a.isPlugin)));

    const listEl = el(doc, 'div', 'rpg-skill-list');
    for (let i = 0; i < allSkills.length; i += 1) {
      const sk = allSkills[i];
      const card = el(doc, 'div', 'rpg-skill-card');
      card.style.borderLeftColor = sk.vfx?.color || '#00e5ff';

      const head = el(doc, 'div', 'rpg-skill-card-head');
      head.append(
        el(doc, 'span', 'rpg-skill-card-name', sk.nameZh || sk.name),
        el(doc, 'span', `rpg-hc-tag ${sk.isPlugin ? 'is-real' : 'is-hero'}`, sk.isPlugin ? '外掛' : sk.delivery),
      );
      card.append(head);

      card.append(el(
        doc,
        'div',
        'rpg-skill-card-meta',
        `${sk.id} · CD ${sk.cooldownSec}s · 射程 ${sk.range}px · 需求 Lv.${sk.unlockLevel}`,
      ));

      const effRow = el(doc, 'div', 'rpg-hc-chips');
      for (let e = 0; e < sk.effects.length; e += 1) {
        const eff = sk.effects[e];
        effRow.append(el(doc, 'span', 'rpg-affix-chip is-muted', EFFECT_LABELS[eff.type] || eff.type));
      }
      card.append(effRow);

      // Slot Equip Bar: the five skill slots, each labelled with the key that fires it
      const equipRow = el(doc, 'div', 'rpg-equip-row');
      equipRow.append(el(doc, 'span', 'rpg-equip-label', '裝備至：'));
      for (const slot of ['Q', 'W', 'E', 'R', 'Space']) {
        const equipped = controlled.loadout?.[slot] === sk.id;
        const sBtn = el(doc, 'button', `rpg-chip-btn ${equipped ? 'is-active' : ''}`, RPG_SLOT_KEYCAPS[slot]);
        sBtn.type = 'button';
        sBtn.dataset.rpgEquipSlot = slot;
        sBtn.addEventListener('click', async () => {
          sim.setPlayerLoadout(slot, sk.id);
          if (controlled.kind === 'hero') controlled.loadout[slot] = sk.id;
          syncHud();
          renderDrawerBody();
          showToast(`已裝備「${sk.nameZh || sk.name}」至 ${RPG_SLOT_KEYCAPS[slot]} 鍵`, 2.2);
          if (sim.controlledId === 'player' && (backendSkillIds.size === 0 || backendSkillIds.has(sk.id))) {
            await callApi('/api/rpg/player', { loadout: { [slot]: sk.id } });
          }
        });
        equipRow.append(sBtn);
      }
      card.append(equipRow);
      listEl.append(card);
    }
    host.append(listEl);
  }

  function buildCustomSkillForm(host) {
    const formBox = el(doc, 'div', 'rpg-builder-form');

    const makeInputRow = (label, placeholder, val, onInput, type = 'text') => {
      const row = el(doc, 'div', 'rpg-field');
      row.append(el(doc, 'label', 'rpg-field-label', label));
      const inp = el(doc, 'input', 'rpg-input');
      inp.type = type;
      inp.placeholder = placeholder;
      inp.value = String(val ?? '');
      inp.addEventListener('input', () => onInput(inp.value));
      row.append(inp);
      formBox.append(row);
      return inp;
    };

    makeInputRow('技能 ID (小寫英文與底線)', 'e.g. cyber_nova_slash', customSkillForm.id, (v) => {
      customSkillForm.id = v;
    });
    makeInputRow('技能名稱 (EN)', 'e.g. Cyber Nova Slash', customSkillForm.name, (v) => {
      customSkillForm.name = v;
    });
    makeInputRow('中文名稱', 'e.g. 賽博超新星斬', customSkillForm.nameZh, (v) => {
      customSkillForm.nameZh = v;
    });

    // Delivery primitive selector (all 8 primitives)
    const delRow = el(doc, 'div', 'rpg-field');
    delRow.append(el(doc, 'label', 'rpg-field-label', '投射原語 (8 種 Delivery Primitive)'));
    const delSel = createRpgSelect({
      doc,
      manager: selectManager,
      ariaLabel: '投射原語',
      options: DELIVERY_TYPES.map((d) => ({ value: d, label: DELIVERY_LABELS[d] || d })),
      value: customSkillForm.delivery,
      onChange: (val) => {
        customSkillForm.delivery = val;
      },
    });
    delRow.append(delSel.wrap);
    formBox.append(delRow);

    // Composable Effects Multi-Toggle
    const effRow = el(doc, 'div', 'rpg-field');
    effRow.append(el(doc, 'label', 'rpg-field-label', '組合效果 (多選 1..6)'));
    const effChips = el(doc, 'div', 'rpg-toggle-wrap');
    for (let i = 0; i < EFFECT_TYPES.length; i += 1) {
      const ef = EFFECT_TYPES[i];
      const active = customSkillForm.effects.includes(ef);
      const btn = el(doc, 'button', `rpg-chip-btn ${active ? 'is-active' : ''}`, EFFECT_LABELS[ef] || ef);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        const idx = customSkillForm.effects.indexOf(ef);
        if (idx >= 0) {
          if (customSkillForm.effects.length > 1) customSkillForm.effects.splice(idx, 1);
        } else {
          customSkillForm.effects.push(ef);
        }
        btn.classList.toggle('is-active', customSkillForm.effects.includes(ef));
      });
      effChips.append(btn);
    }
    effRow.append(effChips);
    formBox.append(effRow);

    // Cooldown & Range side by side
    const numGrid = el(doc, 'div', 'rpg-field-grid');
    const cdCol = el(doc, 'div', 'rpg-field');
    cdCol.append(el(doc, 'label', 'rpg-field-label', '冷卻 (秒)'));
    const cdInp = el(doc, 'input', 'rpg-input');
    cdInp.type = 'number';
    cdInp.min = '0.5';
    cdInp.max = '60';
    cdInp.step = '0.5';
    cdInp.value = String(customSkillForm.cooldownSec);
    cdInp.addEventListener('input', () => { customSkillForm.cooldownSec = Number(cdInp.value) || 3; });
    cdCol.append(cdInp);

    const rngCol = el(doc, 'div', 'rpg-field');
    rngCol.append(el(doc, 'label', 'rpg-field-label', '射程 (px)'));
    const rngInp = el(doc, 'input', 'rpg-input');
    rngInp.type = 'number';
    rngInp.min = '40';
    rngInp.max = '560';
    rngInp.step = '10';
    rngInp.value = String(customSkillForm.range);
    rngInp.addEventListener('input', () => { customSkillForm.range = Number(rngInp.value) || 160; });
    rngCol.append(rngInp);
    numGrid.append(cdCol, rngCol);
    formBox.append(numGrid);

    // Neon Color swatches
    const colRow = el(doc, 'div', 'rpg-field');
    colRow.append(el(doc, 'label', 'rpg-field-label', '霓虹特效主色'));
    const swRow = el(doc, 'div', 'rpg-swatch-row');
    for (let i = 0; i < SKILL_COLOR_CHIPS.length; i += 1) {
      const hex = SKILL_COLOR_CHIPS[i];
      const sw = el(doc, 'button', `rpg-swatch ${customSkillForm.color === hex ? 'is-active' : ''}`);
      sw.type = 'button';
      sw.style.backgroundColor = hex;
      sw.addEventListener('click', () => {
        customSkillForm.color = hex;
        for (const c of swRow.children) c.classList.toggle('is-active', c === sw);
      });
      swRow.append(sw);
    }
    colRow.append(swRow);
    formBox.append(colRow);

    const statusEl = el(doc, 'div', 'rpg-form-status', '');
    const submitBtn = el(doc, 'button', 'rpg-btn is-gold rpg-btn-block', '建立並熱註冊自訂技能');
    submitBtn.type = 'button';
    submitBtn.addEventListener('click', async () => {
      const spec = buildBackendCustomSkillPayload(customSkillForm);
      const localCheck = validateSkillSpec(spec);
      if (!localCheck.ok) {
        statusEl.textContent = `驗證失敗：${localCheck.errors.join('；')}`;
        return;
      }

      submitBtn.disabled = true;
      const res = await callApi('/api/rpg/skills/custom', spec);
      submitBtn.disabled = false;

      // Always hot-register into live SkillRegistry!
      const toRegister = (res && res.ok && res.skill)
        ? { ...res.skill, isPlugin: true }
        : { ...spec, isPlugin: true };
      const reg = sim.skillRegistry.tryRegisterSkill(toRegister);
      if (!reg.ok) {
        statusEl.textContent = `熱註冊失敗：${reg.errors.join('；')}`;
        return;
      }
      backendSkillIds.add(reg.skill.id);
      sim.setPlayerLoadout('Q', reg.skill.id);
      if (res && res.ok) {
        await callApi('/api/rpg/player', { loadout: { Q: reg.skill.id } });
      }
      syncHud();
      showToast(`已熱註冊技能「${reg.skill.nameZh}」並裝備至 Q 鍵！`, 3.2);
      skillBuilderOpen = false;
      renderDrawerBody();
    });

    formBox.append(submitBtn, statusEl);
    host.append(formBox);
  }

  // --- Drawer 3: 8-Tier Monster Bestiary ---
  async function refreshBestiaryDrawer() {
    const res = await callApi('/api/rpg/bestiary');
    if (res && res.ok) {
      backendBestiary = res;
      if (activeDrawer === 'bestiary') renderDrawerBody();
    }
  }

  function buildBestiaryDrawer(host) {
    const cleanBase = String(assetBase || DEFAULT_ASSET_BASE).replace(/\/+$/, '');
    const backendById = new Map();
    if (Array.isArray(backendBestiary?.species)) {
      for (let i = 0; i < backendBestiary.species.length; i += 1) {
        const sp = backendBestiary.species[i];
        backendById.set(sp.species_id, sp);
      }
    }

    let discovered = 0;
    let totalKills = 0;
    let totalAssists = 0;
    const rows = MONSTER_SPECIES_IDS.map((id) => {
      const sp = MONSTER_CATALOG[id];
      const b = backendById.get(id);
      const kills = Math.max(sim.bestiaryKills[id] || 0, b?.kill_count || 0);
      const assists = b?.assisted_count || 0;
      if (kills > 0) discovered += 1;
      totalKills += kills;
      totalAssists += assists;
      return { sp, kills, assists, discovered: kills > 0 };
    });

    const summary = el(
      doc,
      'div',
      'rpg-drawer-summary',
      `已解鎖圖鑑 ${discovered} / ${MONSTER_SPECIES_IDS.length} · 總討伐 ${totalKills} · 協戰支援 ${totalAssists}`,
    );
    host.append(summary);

    const grid = el(doc, 'div', 'rpg-bestiary-grid');
    for (let i = 0; i < rows.length; i += 1) {
      const { sp, kills, assists, discovered: isDisc } = rows[i];
      const card = el(doc, 'div', `rpg-bestiary-card ${isDisc ? 'is-discovered' : ''}`);
      const imgWrap = el(doc, 'div', 'rpg-bestiary-thumb-wrap');
      const img = el(doc, 'img', 'rpg-bestiary-thumb');
      img.src = `${cleanBase}/monsters/${sp.id}.png`;
      img.alt = sp.nameZh;
      img.loading = 'eager';
      imgWrap.append(img, el(doc, 'span', `rpg-tier-badge is-t${sp.tier}`, `T${sp.tier}`));

      const meta = el(doc, 'div', 'rpg-bestiary-meta');
      meta.append(
        el(doc, 'div', 'rpg-bestiary-name', sp.nameZh),
        el(doc, 'div', 'rpg-bestiary-sub', HABITAT_LABELS[sp.habitat] || sp.habitat),
        el(doc, 'div', 'rpg-bestiary-rewards', `+${sp.xpReward} XP · +${sp.goldReward}G · +${sp.crystalReward}C`),
        el(doc, 'div', 'rpg-bestiary-kills', `擊殺 ${kills} · 協戰 ${assists}`),
      );
      card.append(imgWrap, meta);
      grid.append(card);
    }
    host.append(grid);
  }

  // --- Drawer 4: Guild Hall (Leaderboard & History Sync) ---
  async function refreshGuildDrawer() {
    const res = await callApi('/api/rpg/leaderboard');
    if (res && res.ok) {
      backendLeaderboard = res;
      if (activeDrawer === 'guild') renderDrawerBody();
    }
  }

  function buildGuildDrawer(host) {
    const syncBar = el(doc, 'div', 'rpg-guild-actions');
    const statusBox = el(doc, 'div', 'rpg-form-status', guildStatusMsg);

    const syncBtn = el(doc, 'button', 'rpg-btn is-gold', '追認歷史已 Ship 戰功');
    syncBtn.type = 'button';
    syncBtn.dataset.rpgAction = 'sync-history';
    syncBtn.addEventListener('click', async () => {
      syncBtn.disabled = true;
      const res = await callApi('/api/rpg/sync-history', { include_historical: true });
      syncBtn.disabled = false;
      if (res && res.ok) {
        const cnt = res.awarded_count ?? res.credited_count ?? 0;
        const xpGain = res.total_xp_awarded ?? res.xp_awarded ?? 0;
        guildStatusMsg = cnt > 0
          ? `已追認 ${cnt} 筆歷史任務（+${xpGain} XP）！`
          : '所有歷史已 Ship 任務均已追認完成（冪等保護生效）。';
        statusBox.textContent = guildStatusMsg;
        showToast(guildStatusMsg, 3.2);
        const st = await callApi('/api/rpg/state');
        if (st && st.ok) applyBackendState(st);
        await refreshGuildDrawer();
      } else {
        guildStatusMsg = res?.message || '離線／演示模式，無法連接公會資料庫。';
        statusBox.textContent = guildStatusMsg;
      }
    });

    const resetBtn = el(doc, 'button', 'rpg-btn', '還原開荒');
    resetBtn.type = 'button';
    resetBtn.dataset.rpgAction = 'reset-history';
    resetBtn.addEventListener('click', async () => {
      resetBtn.disabled = true;
      const res = await callApi('/api/rpg/reset-history-sync', {});
      resetBtn.disabled = false;
      if (res && res.ok) {
        const rev = res.reverted_tasks ?? res.reverted_count ?? res.removed_count ?? 0;
        guildStatusMsg = `已還原 ${rev} 筆歷史追認戰功。`;
        statusBox.textContent = guildStatusMsg;
        showToast(guildStatusMsg, 3.0);
        const st = await callApi('/api/rpg/state');
        if (st && st.ok) applyBackendState(st, { authoritativeReset: true });
        await refreshGuildDrawer();
      } else {
        guildStatusMsg = res?.message || '離線／演示模式，無法還原資料庫。';
        statusBox.textContent = guildStatusMsg;
      }
    });

    syncBar.append(syncBtn, resetBtn);
    host.append(syncBar, statusBox);

    // Ranked Adventurers
    host.append(el(doc, 'h4', 'rpg-section-title', '專案冒險者戰功榜'));
    const rankedList = Array.isArray(backendLeaderboard?.adventurers) && backendLeaderboard.adventurers.length > 0
      ? backendLeaderboard.adventurers
      : [...sim.heroes.values()]
        .sort((a, b) => (b.totalXp || 0) - (a.totalXp || 0))
        .map((h, idx) => ({
          rank: idx + 1,
          project_id: h.projectId,
          display_name: h.name,
          class_id: h.classId,
          class_name_zh: getClassMeta(h.classId).nameZh,
          job_rank_zh: getRankForClass(h.classId, h.level).titleZh,
          level: h.level,
          paragon_level: h.paragon || 0,
          xp: h.totalXp || 0,
          kills_total: 0,
          c3_kills: 0,
        }));

    if (rankedList.length === 0) {
      host.append(el(doc, 'div', 'rpg-empty', '尚無專案冒險者戰功紀錄，點擊「演示」或完成任務即可上榜！'));
    } else {
      const board = el(doc, 'div', 'rpg-leaderboard');
      for (let i = 0; i < rankedList.length; i += 1) {
        const adv = rankedList[i];
        const row = el(doc, 'div', 'rpg-lb-row');
        row.append(
          el(doc, 'span', 'rpg-lb-rank', `#${adv.rank || i + 1}`),
          el(doc, 'div', 'rpg-lb-main', `${adv.display_name || adv.project_id} · ${adv.class_name_zh || adv.class_id}`),
          el(doc, 'span', 'rpg-tier-badge is-hero', adv.paragon_level > 0 ? `Lv.${adv.level}+P${adv.paragon_level}` : `Lv.${adv.level}`),
          el(doc, 'span', 'rpg-lb-xp', `${adv.xp || 0} XP`),
        );
        board.append(row);
      }
      host.append(board);
    }

    // Recent XP Ledger
    host.append(el(doc, 'h4', 'rpg-section-title', '近期戰功紀錄 (XP Ledger)'));
    const ledger = Array.isArray(backendLeaderboard?.recent_ledger) ? backendLeaderboard.recent_ledger : [];
    if (ledger.length === 0) {
      host.append(el(doc, 'div', 'rpg-empty', '尚無資料庫戰功明細。'));
    } else {
      const list = el(doc, 'div', 'rpg-ledger');
      for (let i = 0; i < Math.min(20, ledger.length); i += 1) {
        const entry = ledger[i];
        const item = el(doc, 'div', 'rpg-ledger-item');
        item.append(
          el(doc, 'div', 'rpg-ledger-note', entry.note || entry.source_key || '戰功'),
          el(
            doc,
            'div',
            'rpg-ledger-meta',
            `${entry.target_id} · +${entry.xp_delta || 0} XP · +${entry.gold_delta || 0}G · +${entry.crystal_delta || 0}C`,
          ),
        );
        list.append(item);
      }
      host.append(list);
    }
  }

  // --------------------------------------------------------------------------
  // Input Handlers (Canvas Pointer, Wheel Zoom, Minimap Click/Drag, Keyboard)
  // --------------------------------------------------------------------------

  function isTextInputFocused() {
    const ae = doc?.activeElement;
    if (!ae) return false;
    const tag = String(ae.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || ae.isContentEditable;
  }

  function fitWholeMap() {
    const vw = stageEl?.clientWidth || 1280;
    const vh = stageEl?.clientHeight || 640;
    fitWorldCamera(camera, vw, vh, 0.96);
  }

  function onKeyDown(ev) {
    if (!mounted || isTextInputFocused()) return;
    // A modal dialog (task panel, palette, new draft) owns the keyboard while it is open
    if (doc.querySelector?.('dialog[open]')) return;
    const action = resolveRpgKeyAction(ev);
    if (action.type === 'none') return;
    audio.unlock();

    if (action.type === 'escape') {
      if (questPopoverMonster) closeQuestPopover();
      else if (activeDrawer) closeDrawer();
      return;
    }

    if (action.type === 'move') {
      keyState.press(action.code);
      camera.followActive = true;
      if (action.code.startsWith('Arrow')) ev.preventDefault();
      return;
    }

    if (action.type === 'cast') {
      sim.castSlot(action.slot);
      syncHud();
    } else if (action.type === 'interact') {
      sim.interactNearest(128);
    } else if (action.type === 'fit') {
      fitWholeMap();
    } else if (action.type === 'follow') {
      // Space scrolls the page by default; here it only brings the camera back to the hero
      ev.preventDefault();
      camera.followActive = true;
    } else if (action.type === 'attack') {
      sim.triggerPrimaryAttack();
      syncHud();
    }
  }

  function onKeyUp(ev) {
    if (!mounted) return;
    keyState.release(ev.code);
  }

  // The window lost focus or the tab went to the background: no keyup will come for what is held
  function releaseHeldKeys() {
    keyState.releaseAll();
  }

  function onVisibilityChange() {
    if (doc.hidden) releaseHeldKeys();
  }

  function getStageCoords(ev) {
    const rect = canvasEl.getBoundingClientRect();
    return {
      sx: ev.clientX - rect.left,
      sy: ev.clientY - rect.top,
      vw: rect.width || canvasEl.clientWidth || 1280,
      vh: rect.height || canvasEl.clientHeight || 720,
    };
  }

  function onCanvasPointerDown(ev) {
    if (ev.button !== 0) return;
    audio.unlock();
    const { sx, sy } = getStageCoords(ev);
    pointerDownInfo = { sx, sy, lastX: sx, lastY: sy };
    isDragging = false;
  }

  function onCanvasPointerMove(ev) {
    const { sx, sy, vw, vh } = getStageCoords(ev);
    pointerStageX = sx;
    pointerStageY = sy;
    const worldPt = screenToWorld(camera, sx, sy, vw, vh);
    sim.setPlayerInput({ aimX: worldPt.x, aimY: worldPt.y });

    if (pointerDownInfo) {
      const totalDist = Math.hypot(sx - pointerDownInfo.sx, sy - pointerDownInfo.sy);
      if (totalDist >= DRAG_THRESHOLD_PX) {
        isDragging = true;
        canvasEl.classList.add('is-dragging');
        panCameraBy(camera, sx - pointerDownInfo.lastX, sy - pointerDownInfo.lastY, vw, vh);
      }
      pointerDownInfo.lastX = sx;
      pointerDownInfo.lastY = sy;
    }

    const snap = sim.getSnapshot();
    hoveredTarget = renderer.hitTestWorld(snap, worldPt.x, worldPt.y);
    updateHoverCard();
  }

  function onCanvasPointerUp(ev) {
    if (!pointerDownInfo) return;
    const { sx, sy, vw, vh } = getStageCoords(ev);
    const wasDrag = isDragging;
    pointerDownInfo = null;
    isDragging = false;
    canvasEl.classList.remove('is-dragging');
    if (wasDrag) return;

    const worldPt = screenToWorld(camera, sx, sy, vw, vh);
    const hit = renderer.hitTestWorld(sim.getSnapshot(), worldPt.x, worldPt.y);
    if (hit && hit.kind === 'monster') {
      sim.setPlayerInput({ aimX: hit.entity.x, aimY: hit.entity.y });
      if (hit.entity.track === 'real') {
        openQuestPopover(hit.entity);
      } else {
        sim.triggerPrimaryAttack();
        syncHud();
      }
      return;
    }

    // Click walkable ground -> smooth click-to-move
    closeQuestPopover();
    camera.followActive = true;
    sim.setPlayerInput({ clickTarget: { x: worldPt.x, y: worldPt.y } });
  }

  function onCanvasWheel(ev) {
    ev.preventDefault();
    const { sx, sy, vw, vh } = getStageCoords(ev);
    const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
    zoomCameraAt(camera, factor, sx, sy, vw, vh);
    if (zoomReadoutEl) zoomReadoutEl.textContent = `${Math.round(camera.zoom * 100)}%`;
  }

  function panCameraFromMinimapEvent(ev) {
    if (!minimapCanvas) return;
    const rect = minimapCanvas.getBoundingClientRect();
    const mx = Math.max(0, Math.min(MINIMAP_W, ev.clientX - rect.left));
    const my = Math.max(0, Math.min(MINIMAP_H, ev.clientY - rect.top));
    const pt = minimapPointToWorld(mx, my, rect.width || MINIMAP_W, rect.height || MINIMAP_H);
    camera.followActive = false;
    camera.targetX = pt.x;
    camera.targetY = pt.y;
  }

  // --------------------------------------------------------------------------
  // Render Loop (60fps with HiDPI scaling, hit-stop, VFX, SFX & Minimap)
  // --------------------------------------------------------------------------

  // Measures the stage (a layout read) and sizes the backing store. Runs when the stage or the window resizes and when
  // the display's pixel ratio changes, not once per frame; the frame loop draws with the size remembered here.
  function resizeCanvas() {
    if (!canvasEl || !stageEl) return;
    const dpr = Math.min(2, Number(globalThis.devicePixelRatio) || 1);
    const w = Math.max(320, Math.floor(stageEl.clientWidth || 1280));
    const h = Math.max(240, Math.floor(stageEl.clientHeight || 640));
    if (canvasEl.width !== Math.floor(w * dpr) || canvasEl.height !== Math.floor(h * dpr)) {
      canvasEl.width = Math.floor(w * dpr);
      canvasEl.height = Math.floor(h * dpr);
    }
    stageSize.dpr = dpr;
    stageSize.w = w;
    stageSize.h = h;
  }

  function tickFrame(ts) {
    if (!mounted) return;
    const rawDt = lastTs ? Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000)) : 1 / 60;
    lastTs = ts;

    // Advance VFX + hit-stop
    renderer.stepVfx(rawDt);
    if (!renderer.isHitStopped()) {
      sim.step(rawDt);
    }

    // Drain & dispatch simulation VFX and Web Audio SFX
    const events = sim.drainEvents();
    if (events.vfx.length > 0) renderer.ingestEvents(events.vfx);
    for (let i = 0; i < events.sfx.length; i += 1) {
      audio.play(events.sfx[i].type);
    }

    // Keep newly spawned wild monsters snapped to walkmask habitats if active
    if (sim.world.source === 'walkmask_json') {
      realignMonstersToWalkmaskHabitats(sim.world);
    }

    const snap = sim.getSnapshot();
    // No ResizeObserver on this host, nothing measured yet, or the window moved to a display with another pixel ratio
    if (!resizeObserver || stageSize.w === 0 || stageSize.dpr !== Math.min(2, Number(globalThis.devicePixelRatio) || 1)) {
      resizeCanvas();
    }
    const dpr = stageSize.dpr;
    const viewW = stageSize.w;
    const viewH = stageSize.h;

    stepCamera(camera, rawDt, snap.cameraTarget, viewW, viewH);

    if (ctx2d) {
      ctx2d.save();
      ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
      renderer.render(ctx2d, snap, camera, viewW, viewH, {
        hoveredId: hoveredTarget?.id || null,
      });
      ctx2d.restore();
    }

    if (minimapCtx) {
      renderer.renderMinimap(minimapCtx, snap, camera, viewW, viewH, MINIMAP_W, MINIMAP_H);
    }

    if (wardrobePreviewCtx && activeDrawer === 'wardrobe') {
      const actor = getWardrobeActor();
      renderer.renderPaperdollPreview(wardrobePreviewCtx, actor.paperdoll, actor.level, {
        width: 220,
        height: 220,
        pose: wardrobePose,
        time: sim.time,
      });
    }

    if (toastTimer > 0) {
      toastTimer -= rawDt;
      if (toastTimer <= 0 && toastEl) toastEl.hidden = true;
    }

    hudTickAccum += rawDt;
    if (hudTickAccum >= 0.1) {
      hudTickAccum = 0;
      syncHud();
    }

    if (typeof globalThis.requestAnimationFrame === 'function') {
      rafId = globalThis.requestAnimationFrame(tickFrame);
    }
  }

  // --------------------------------------------------------------------------
  // DOM Construction (mount) & Cleanup (unmount)
  // --------------------------------------------------------------------------

  function buildDom() {
    rootEl = el(doc, 'section', 'rpg-root');
    rootEl.setAttribute('aria-label', 'Modern Urban Magitech RPG World');

    // 1. Top Compact Magitech HUD
    const topHud = el(doc, 'header', 'rpg-hud-top');

    const profileCluster = el(doc, 'div', 'rpg-hud-profile');
    portraitCanvas = el(doc, 'canvas', 'rpg-portrait-canvas');
    portraitCanvas.width = 44;
    portraitCanvas.height = 44;
    portraitCtx = portraitCanvas.getContext('2d');

    const idCol = el(doc, 'div', 'rpg-hud-id');
    const nameRow = el(doc, 'div', 'rpg-hud-name-row');
    hudNameEl = el(doc, 'span', 'rpg-hud-name', sim.player.name);
    hudLvEl = el(doc, 'span', 'rpg-tier-badge is-hero', 'Lv.1');
    nameRow.append(hudNameEl, hudLvEl);

    hudRankEl = el(doc, 'div', 'rpg-hud-rank', '霓虹刃客 · 街頭刀客');
    const xpBar = el(doc, 'div', 'rpg-hud-xpbar');
    hudXpFillEl = el(doc, 'div', 'rpg-hud-xpfill');
    xpBar.append(hudXpFillEl);
    idCol.append(nameRow, hudRankEl, xpBar);

    const wallet = el(doc, 'div', 'rpg-hud-wallet');
    const goldPill = el(doc, 'span', 'rpg-wallet-pill is-gold');
    hudGoldEl = el(doc, 'span', null, '0');
    goldPill.append(makeIcon(doc, 'gold', 13), hudGoldEl);
    const cryPill = el(doc, 'span', 'rpg-wallet-pill is-crystal');
    hudCrystalsEl = el(doc, 'span', null, '0');
    cryPill.append(makeIcon(doc, 'crystal', 13), hudCrystalsEl);
    wallet.append(goldPill, cryPill);

    profileCluster.append(portraitCanvas, idCol, wallet);

    // Center Control Switcher (Custom Style C Dropdown)
    const centerCluster = el(doc, 'div', 'rpg-hud-center');
    controlSelect = createRpgSelect({
      doc,
      manager: selectManager,
      className: 'rpg-control-select',
      ariaLabel: '切換操作角色',
      options: [{ value: 'player', label: '會長 · Guild Master' }],
      value: 'player',
      onChange: (val) => {
        sim.possessHero(val);
        camera.followActive = true;
        syncHud();
        showToast(val === 'player' ? '已切回會長操控' : `已附身操作專案冒險者：${val}`, 2.2);
      },
    });
    centerCluster.append(controlSelect.wrap);

    // Right Toolbar
    const tools = el(doc, 'div', 'rpg-hud-tools');
    const makeToolBtn = (key, iconName, label, extraCls, onClick) => {
      const b = el(doc, 'button', `rpg-btn ${extraCls || ''}`.trim());
      b.type = 'button';
      if (key) b.dataset.rpgTool = key;
      b.append(makeIcon(doc, iconName, 14), el(doc, 'span', null, label));
      b.addEventListener('click', () => {
        audio.unlock();
        onClick(b);
      });
      if (key) toolbarBtns.set(key, b);
      return b;
    };

    const demoBtn = makeToolBtn('demo', 'play', '演示', 'is-accent', () => triggerDemo());
    const wardrobeBtn = makeToolBtn('wardrobe', 'wardrobe', '更衣室', '', () => openDrawer('wardrobe'));
    const skillsBtn = makeToolBtn('skills', 'book', '技能書', '', () => openDrawer('skills'));
    const bestiaryBtn = makeToolBtn('bestiary', 'bestiary', '圖鑑', '', () => openDrawer('bestiary'));
    const guildBtn = makeToolBtn('guild', 'trophy', '戰功榜', '', () => openDrawer('guild'));

    sfxBtn = el(doc, 'button', 'rpg-btn is-active');
    sfxBtn.type = 'button';
    const syncSfxBtn = () => {
      const on = audio.isEnabled();
      sfxBtn.replaceChildren(makeIcon(doc, on ? 'soundOn' : 'soundOff', 14), el(doc, 'span', null, on ? 'SFX' : '靜音'));
      sfxBtn.classList.toggle('is-active', on);
    };
    syncSfxBtn();
    sfxBtn.addEventListener('click', () => {
      audio.unlock();
      audio.toggle();
      syncSfxBtn();
    });

    const fitTopBtn = makeToolBtn('fit', 'fit', '全景', '', fitWholeMap);

    tools.append(demoBtn, wardrobeBtn, skillsBtn, bestiaryBtn, guildBtn, sfxBtn, fitTopBtn);
    topHud.append(profileCluster, centerCluster, tools);

    // 2. Full-Bleed Interactive HD-2D Stage
    stageEl = el(doc, 'div', 'rpg-stage');
    canvasEl = el(doc, 'canvas', 'rpg-canvas');
    ctx2d = canvasEl.getContext('2d');

    // Demo Phase Banner
    demoBannerEl = el(doc, 'div', 'rpg-demo-banner');
    demoBannerEl.hidden = true;
    demoBannerTextEl = el(doc, 'span', 'rpg-demo-text', '');
    const stopDemoBtn = el(doc, 'button', 'rpg-mini-btn', '結束演示');
    stopDemoBtn.type = 'button';
    stopDemoBtn.addEventListener('click', () => {
      sim.stopDemoScenario();
      updateData(lastTasks, lastSense);
      syncHud();
    });
    demoBannerEl.append(makeIcon(doc, 'spark', 13), demoBannerTextEl, stopDemoBtn);

    // Toast notification
    toastEl = el(doc, 'div', 'rpg-toast');
    toastEl.hidden = true;

    // Smart Floating Cursor Inspection Card
    hoverCardEl = el(doc, 'div', 'rpg-hover-card');
    hoverCardEl.hidden = true;

    // PR Quest Scroll Popover
    questPopEl = el(doc, 'section', 'rpg-quest-popover');
    questPopEl.setAttribute('aria-label', 'PR 任務捲軸詳情');
    questPopEl.hidden = true;

    // Bottom Center RPG Skill Action Bar + Combo Counter
    const bottomDock = el(doc, 'div', 'rpg-bottom-dock');
    comboBadgeEl = el(doc, 'div', 'rpg-combo-badge', 'COMBO x1');
    comboBadgeEl.hidden = true;

    const skillBar = el(doc, 'div', 'rpg-skill-bar');
    const slotDefs = [
      { key: 'primary', cap: RPG_SLOT_KEYCAPS.primary, label: '連斬', ult: false },
      { key: 'Q', cap: RPG_SLOT_KEYCAPS.Q, label: '技能1', ult: false },
      { key: 'W', cap: RPG_SLOT_KEYCAPS.W, label: '技能2', ult: false },
      { key: 'E', cap: RPG_SLOT_KEYCAPS.E, label: '技能3', ult: false },
      { key: 'R', cap: RPG_SLOT_KEYCAPS.R, label: '奧義', ult: true },
      { key: 'Space', cap: RPG_SLOT_KEYCAPS.Space, label: '閃步', ult: false },
    ];
    for (let i = 0; i < slotDefs.length; i += 1) {
      const sd = slotDefs[i];
      const btn = el(doc, 'button', `rpg-skill-slot ${sd.ult ? 'is-ult' : ''}`.trim());
      btn.type = 'button';
      btn.dataset.rpgSlot = sd.key;
      const accentEl = el(doc, 'span', 'rpg-slot-accent');
      const capEl = el(doc, 'span', 'rpg-slot-cap', sd.cap);
      const nameEl = el(doc, 'span', 'rpg-slot-name', sd.label);
      const cdFillEl = el(doc, 'span', 'rpg-slot-cd-fill');
      const cdTextEl = el(doc, 'span', 'rpg-slot-cd-text', '');
      btn.append(accentEl, capEl, nameEl, cdFillEl, cdTextEl);
      btn.addEventListener('click', () => {
        audio.unlock();
        if (sd.key === 'primary') sim.triggerPrimaryAttack();
        else sim.castSlot(sd.key);
        syncHud();
      });
      slotNodes.set(sd.key, { btn, accentEl, nameEl, cdFillEl, cdTextEl });
      skillBar.append(btn);
    }

    // E Interact Slot (the same key that inspects / interacts in the office)
    const fBtn = el(doc, 'button', 'rpg-skill-slot is-utility');
    fBtn.type = 'button';
    fBtn.dataset.rpgUtility = 'interact';
    fBtn.append(
      el(doc, 'span', 'rpg-slot-accent'),
      el(doc, 'span', 'rpg-slot-cap', 'E'),
      el(doc, 'span', 'rpg-slot-name', '互動'),
    );
    fBtn.addEventListener('click', () => {
      audio.unlock();
      sim.interactNearest(128);
    });
    skillBar.append(fBtn);

    const hintStrip = el(
      doc,
      'div',
      'rpg-hint-strip',
      RPG_HINT_TEXT,
    );
    bottomDock.append(comboBadgeEl, skillBar, hintStrip);

    // Bottom-Right Interactive Minimap
    const minimapBox = el(doc, 'div', 'rpg-minimap-box');
    const mmHead = el(doc, 'div', 'rpg-minimap-head');
    const zoomOutBtn = el(doc, 'button', 'rpg-mini-btn', '-');
    zoomOutBtn.type = 'button';
    zoomOutBtn.addEventListener('click', () => {
      const vw = stageEl.clientWidth || 1280;
      const vh = stageEl.clientHeight || 640;
      zoomCameraAt(camera, 1 / 1.18, vw * 0.5, vh * 0.5, vw, vh);
    });
    zoomReadoutEl = el(doc, 'span', 'rpg-zoom-readout', '105%');
    const zoomInBtn = el(doc, 'button', 'rpg-mini-btn', '+');
    zoomInBtn.type = 'button';
    zoomInBtn.addEventListener('click', () => {
      const vw = stageEl.clientWidth || 1280;
      const vh = stageEl.clientHeight || 640;
      zoomCameraAt(camera, 1.18, vw * 0.5, vh * 0.5, vw, vh);
    });
    followBtn = el(doc, 'button', 'rpg-mini-btn is-active');
    followBtn.type = 'button';
    followBtn.append(makeIcon(doc, 'follow', 11), el(doc, 'span', null, '跟隨'));
    followBtn.addEventListener('click', () => {
      camera.followActive = true;
      camera.targetZoom = Math.max(0.95, camera.targetZoom);
    });
    mmHead.append(zoomOutBtn, zoomReadoutEl, zoomInBtn, followBtn);

    minimapCanvas = el(doc, 'canvas', 'rpg-minimap-canvas');
    minimapCanvas.width = MINIMAP_W;
    minimapCanvas.height = MINIMAP_H;
    minimapCtx = minimapCanvas.getContext('2d');
    minimapBox.append(mmHead, minimapCanvas);

    // Slide-Over Right Drawer (Wardrobe / Skill Book / Bestiary / Guild Hall)
    drawerEl = el(doc, 'aside', 'rpg-drawer');
    drawerEl.hidden = true;
    const dHead = el(doc, 'div', 'rpg-drawer-head');
    drawerTitleEl = el(doc, 'h3', 'rpg-drawer-title', '');
    const dClose = el(doc, 'button', 'rpg-icon-btn');
    dClose.type = 'button';
    dClose.setAttribute('aria-label', '關閉面板');
    dClose.append(makeIcon(doc, 'close', 14));
    dClose.addEventListener('click', closeDrawer);
    dHead.append(drawerTitleEl, dClose);
    drawerBodyEl = el(doc, 'div', 'rpg-drawer-body');
    drawerEl.append(dHead, drawerBodyEl);

    stageEl.append(
      canvasEl,
      demoBannerEl,
      toastEl,
      hoverCardEl,
      questPopEl,
      bottomDock,
      minimapBox,
      drawerEl,
    );
    rootEl.append(topHud, stageEl);
    rootEl.getRpgViewSnapshot = () => getDebugState();
    rootEl._rpgDebug = {
      sim,
      camera,
      openDrawer,
      closeDrawer,
      openQuestPopover,
      closeQuestPopover,
      triggerDemo,
      getDebugState,
    };
  }

  // --------------------------------------------------------------------------
  // Public Lifecycle API: mount, unmount, updateData, triggerDemo, getDebugState
  // --------------------------------------------------------------------------

  function mount() {
    if (mounted || !container) return rootEl;
    mounted = true;
    selectManager = createSelectManager(doc);
    buildDom();
    container.replaceChildren(rootEl);

    canvasEl.addEventListener('pointerdown', onCanvasPointerDown);
    canvasEl.addEventListener('pointermove', onCanvasPointerMove);
    canvasEl.addEventListener('pointerup', onCanvasPointerUp);
    canvasEl.addEventListener('pointerleave', () => {
      hoveredTarget = null;
      if (hoverCardEl) hoverCardEl.hidden = true;
    });
    canvasEl.addEventListener('wheel', onCanvasWheel, { passive: false });

    minimapCanvas.addEventListener('pointerdown', (ev) => {
      isDraggingMinimap = true;
      panCameraFromMinimapEvent(ev);
    });
    minimapCanvas.addEventListener('pointermove', (ev) => {
      if (isDraggingMinimap) panCameraFromMinimapEvent(ev);
    });
    const onGlobalPointerUp = () => {
      isDraggingMinimap = false;
      if (pointerDownInfo) {
        pointerDownInfo = null;
        isDragging = false;
        canvasEl?.classList.remove('is-dragging');
      }
    };
    const win = doc.defaultView || globalThis;
    win.addEventListener?.('pointerup', onGlobalPointerUp);
    win.addEventListener?.('keydown', onKeyDown);
    win.addEventListener?.('keyup', onKeyUp);
    win.addEventListener?.('blur', releaseHeldKeys);
    doc.addEventListener?.('visibilitychange', onVisibilityChange);
    win.addEventListener?.('resize', resizeCanvas);
    rootEl._cleanupGlobal = () => {
      win.removeEventListener?.('pointerup', onGlobalPointerUp);
      win.removeEventListener?.('keydown', onKeyDown);
      win.removeEventListener?.('keyup', onKeyUp);
      win.removeEventListener?.('blur', releaseHeldKeys);
      doc.removeEventListener?.('visibilitychange', onVisibilityChange);
      win.removeEventListener?.('resize', resizeCanvas);
    };

    stageSize.w = 0;
    stageSize.h = 0;
    if (typeof globalThis.ResizeObserver === 'function') {
      resizeObserver = new globalThis.ResizeObserver(() => resizeCanvas());
      resizeObserver.observe(stageEl);
    }
    resizeCanvas();

    syncHud();
    bootstrapWorldAndState();

    lastTs = 0;
    if (typeof globalThis.requestAnimationFrame === 'function') {
      rafId = globalThis.requestAnimationFrame(tickFrame);
    }
    return rootEl;
  }

  function unmount() {
    if (!mounted) return;
    mounted = false;
    if (rafId && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (rootEl?._cleanupGlobal) {
      rootEl._cleanupGlobal();
    }
    if (selectManager) {
      selectManager.dispose();
      selectManager = null;
    }
    keyState.releaseAll();
    slotNodes.clear();
    toolbarBtns.clear();
    renderer.dispose();
    audio.dispose();
    if (container && rootEl && rootEl.parentNode === container) {
      container.removeChild(rootEl);
    }
    rootEl = null;
  }

  function updateData(tasks = [], sense = null) {
    lastTasks = Array.isArray(tasks) ? tasks : [];
    lastSense = sense || null;
    if (!initialTasksHydrated && lastTasks.length > 0) {
      initialTasksHydrated = true;
      for (let i = 0; i < lastTasks.length; i += 1) {
        const t = lastTasks[i];
        const st = String(t?.state || t?.status || '').trim().toLowerCase();
        if (t?.id && (st === 'closed' || st === 'shipped' || st === 'done' || st === 'merged')) {
          const tid = String(t.id);
          initialClosedIds.add(tid);
          sim.completedTaskIds.add(tid);
        }
      }
    }
    if (!sim.demo.active) {
      sim.syncTasks(lastTasks, lastSense);
      if (sim.world.source === 'walkmask_json') {
        for (const h of sim.heroes.values()) h.footRadius = sim.world.recommendedFootClearance || 6;
        realignMonstersToWalkmaskHabitats(sim.world);
      }
      syncControlSelectOptions();
      syncHud();
      maybeAutoSyncLiveShippedTasks(lastTasks);
    }
  }

  function triggerDemo() {
    audio.unlock();
    const res = sim.startDemoScenario();
    if (sim.world.source === 'walkmask_json') {
      for (const h of sim.heroes.values()) h.footRadius = sim.world.recommendedFootClearance || 6;
      realignMonstersToWalkmaskHabitats(sim.world);
    }
    camera.followActive = true;
    syncControlSelectOptions();
    syncHud();
    showToast('互動實況演示已啟動：6 階段完整魔導世界流程！', 3.4);
    return res;
  }

  function getDebugState() {
    const snap = sim.getSnapshot();
    return {
      mounted,
      worldSource: sim.world.source,
      worldSize: { width: WORLD_W, height: WORLD_H },
      controlledId: snap.controlledId,
      player: {
        x: snap.player.x,
        y: snap.player.y,
        level: snap.player.level,
        paragon: snap.player.paragon,
        gold: snap.player.gold,
        crystals: snap.player.crystals,
      },
      heroesCount: snap.heroes.length,
      monstersCount: snap.monsters.length,
      skillsCount: sim.skillRegistry.size,
      demo: snap.demo,
      activeDrawer,
      camera: { x: camera.x, y: camera.y, zoom: camera.zoom, followActive: camera.followActive },
      assets: renderer.getAssetStatus(),
      renderStats: renderer.getStats(),
      audioEnabled: audio.isEnabled(),
    };
  }

  return {
    mount,
    unmount,
    updateData,
    triggerDemo,
    getDebugState,
  };
}
