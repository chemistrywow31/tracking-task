// The four right-hand drawers of the RPG view (wardrobe, skill book, bestiary, guild hall) and the small DOM kit
// they share with the view: el(), the inline icons and the custom dropdown. rpg-view.js owns the drawer shell
// (open / close / title / body host); this module builds what goes inside it and keeps the state of each drawer.
// Pure native ES Module: strict DOM APIs + textContent only, zero custom-HTML injection, zero native select
// controls, zero external URLs, zero Unicode So emoji.

import {
  CLASS_IDS,
  MODERN_CLASSES,
  MONSTER_CATALOG,
  MONSTER_SPECIES_IDS,
  getClassMeta,
  getRankForClass,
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

const SVG_NS = 'http://www.w3.org/2000/svg';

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

export const HABITAT_LABELS = Object.freeze({
  crystal_grove: '晶光林地 (T1-2)',
  rune_ruins: '符文遺跡 (T3-4)',
  rift_bridge: '裂隙大橋 (T5)',
  obsidian_wastes: '黑曜荒原 (T6-7)',
  abyssal_altar: '深淵祭壇 (T8)',
  wild_arena: '荒野試煉場',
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

export function el(doc, tag, cls, text) {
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
  seal: 'M5 2h6l4 6-4 6H5L1 8l4-6zm1 4v4h4V6H6z',
  refresh: 'M13 8a5 5 0 11-1.5-3.5M13 3v2.5h-2.5',
});

export function makeIcon(doc, name, size = 14) {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'rpg-ic');
  const path = doc.createElementNS(SVG_NS, 'path');
  const strokeIcons = new Set(['soundOn', 'soundOff', 'close', 'chevron', 'follow', 'refresh']);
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

export function createSelectManager(doc) {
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
// Drawer Bodies Factory: createRpgDrawers
// ============================================================================

// ctx: { doc, sim, renderer, assetBase, state, slotKeycaps, backendSkillIds, callApi, showToast, syncHud,
//        applyBackendState, renderDrawerBody }
// `state` is read live (getters on the view's own variables): selectManager, lastTasks, backendState, activeDrawer.
export function createRpgDrawers(ctx) {
  const {
    doc, sim, renderer, assetBase, state, backendSkillIds,
    callApi, showToast, syncHud, applyBackendState, renderDrawerBody,
  } = ctx;
  const RPG_SLOT_KEYCAPS = ctx.slotKeycaps;

  // Cached backend data for drawers
  let backendBestiary = null;
  let backendLeaderboard = null;

  // Wardrobe & Skill Book UI state
  let wardrobeTarget = 'player'; // 'player' | projectId
  let wardrobePose = 'idle';
  let wardrobeTab = 'hair'; // which part of the doll the grid shows
  let wardrobeThumbs = []; // { ctx, patch, focus } of the tiles on screen
  let wardrobeThumbTick = 0;
  let skillTab = 'all'; // 'all' | 'mine' | 'any' | 'plugin'
  let skillTargetSlot = 'Q'; // the slot the "equip" buttons fill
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
  let wardrobePreviewCanvas = null;
  let wardrobePreviewCtx = null;

  // --- Drawer 1: Wardrobe (7-Layer Paper-Doll) ---
  function getWardrobeActor() {
    if (wardrobeTarget !== 'player' && sim.heroes.has(wardrobeTarget)) {
      return sim.heroes.get(wardrobeTarget);
    }
    wardrobeTarget = 'player';
    return sim.player;
  }

  // What each tab of the dressing room offers: one part of the doll as a grid of thumbnails (each tile is the
  // doll wearing that option, so what is clicked is what is worn), and the colours that belong to it as swatches.
  // `focus` is which part of the doll the thumbnail zooms on.
  const WARDROBE_TABS = Object.freeze([
    { id: 'class', label: '職業·色彩', swatches: [['膚色', SKIN_TONES, 'skinTone'], ['霓虹光效色', NEON_ACCENTS, 'accentColor']] },
    { id: 'hair', label: '髮型', part: 'hairStyle', options: HAIR_STYLES, labels: HAIR_LABELS, focus: 'head', swatches: [['髮色', HAIR_COLORS, 'hairColor']] },
    { id: 'head', label: '頭飾', part: 'headwear', options: ['none', ...HEADWEAR_STYLES], labels: HEADWEAR_LABELS, focus: 'head', swatches: [] },
    { id: 'top', label: '上衣', part: 'topStyle', options: TOP_STYLES, labels: TOP_LABELS, focus: 'torso', swatches: [['上衣主色', TOP_COLORS, 'topColor']] },
    { id: 'bottom', label: '下裝', part: 'bottomStyle', options: BOTTOM_STYLES, labels: BOTTOM_LABELS, focus: 'legs', swatches: [['下裝色', BOTTOM_COLORS, 'bottomColor']] },
    { id: 'weapon', label: '武裝', part: 'weaponStyle', options: WEAPON_STYLES, labels: WEAPON_LABELS, focus: 'body', swatches: [] },
  ]);
  const THUMB_PX = 112; // backing store of a tile's canvas (shown at half that)
  // zoom and the point of the preview (as a share of its size) each focus keeps in the middle of the tile
  const THUMB_FOCUS = Object.freeze({
    head: { zoom: 2.5, cx: 0.5, cy: 0.36 },
    torso: { zoom: 2.0, cx: 0.5, cy: 0.54 },
    legs: { zoom: 2.0, cx: 0.5, cy: 0.7 },
    body: { zoom: 1.0, cx: 0.5, cy: 0.5 },
  });

  function drawWardrobeThumb(thumb, actor) {
    const f = THUMB_FOCUS[thumb.focus] || THUMB_FOCUS.body;
    const c = thumb.ctx;
    if (!c) return;
    c.save();
    if (typeof c.setTransform === 'function') {
      c.setTransform(f.zoom, 0, 0, f.zoom, THUMB_PX * (0.5 - f.cx * f.zoom), THUMB_PX * (0.5 - f.cy * f.zoom));
    }
    renderer.renderPaperdollPreview(c, { ...actor.paperdoll, ...thumb.patch }, actor.level, {
      width: THUMB_PX,
      height: THUMB_PX,
      pose: 'idle',
      time: 0,
    });
    c.restore();
  }

  function refreshWardrobeThumbs() {
    const actor = getWardrobeActor();
    for (const thumb of wardrobeThumbs) drawWardrobeThumb(thumb, actor);
  }

  function buildWardrobeDrawer(host) {
    const actor = getWardrobeActor();
    wardrobeThumbs = [];

    // Target switcher
    const targetOpts = [{ value: 'player', label: `工會會長 · ${sim.player.name || 'Guild Master'}` }];
    for (const [pid, hero] of sim.heroes.entries()) {
      targetOpts.push({ value: pid, label: `專案冒險者 · ${hero.name || pid}` });
    }
    const targetRow = el(doc, 'div', 'rpg-field');
    targetRow.append(el(doc, 'label', 'rpg-field-label', '換裝對象'));
    const targetSel = createRpgSelect({
      doc,
      manager: state.selectManager,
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

    // Live preview (what the world shows, at the pose picked) beside the pose switcher and the save button
    const previewWrap = el(doc, 'div', 'rpg-wardrobe-preview');
    wardrobePreviewCanvas = el(doc, 'canvas', 'rpg-wardrobe-canvas');
    wardrobePreviewCanvas.width = 220;
    wardrobePreviewCanvas.height = 220;
    wardrobePreviewCtx = wardrobePreviewCanvas.getContext('2d');
    const sideCol = el(doc, 'div', 'rpg-wardrobe-side');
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
    const saveStatus = el(doc, 'div', 'rpg-form-status', '');
    const saveBtn = el(doc, 'button', 'rpg-btn is-accent rpg-btn-block', '儲存紙娃娃造型');
    saveBtn.type = 'button';
    sideCol.append(poseBar, saveBtn, saveStatus);
    previewWrap.append(wardrobePreviewCanvas, sideCol);
    host.append(previewWrap);

    const updateActorDoll = (patch) => {
      actor.paperdoll = normalizePaperdoll({ ...actor.paperdoll, ...patch }, actor.paperdoll);
      syncHud();
      refreshWardrobeThumbs();
    };

    // Part tabs
    const tab = WARDROBE_TABS.find((t) => t.id === wardrobeTab) || WARDROBE_TABS[1];
    const tabBar = el(doc, 'div', 'rpg-tab-bar');
    tabBar.setAttribute('role', 'tablist');
    tabBar.setAttribute('aria-label', '換裝部位');
    for (const t of WARDROBE_TABS) {
      const tBtn = el(doc, 'button', `rpg-tab ${t.id === tab.id ? 'is-active' : ''}`, t.label);
      tBtn.type = 'button';
      tBtn.dataset.rpgWardrobeTab = t.id;
      tBtn.setAttribute('role', 'tab');
      tBtn.setAttribute('aria-selected', t.id === tab.id ? 'true' : 'false');
      tBtn.addEventListener('click', () => {
        wardrobeTab = t.id;
        renderDrawerBody();
      });
      tabBar.append(tBtn);
    }
    host.append(tabBar);

    const panel = el(doc, 'div', 'rpg-wardrobe-panel');
    panel.setAttribute('role', 'tabpanel');

    if (tab.id === 'class') {
      // The six modern classes as tiles in their own accent colour
      const grid = el(doc, 'div', 'rpg-part-grid is-class');
      for (const cid of CLASS_IDS) {
        const meta = MODERN_CLASSES[cid];
        const tile = el(doc, 'button', `rpg-part-tile is-text ${actor.classId === cid ? 'is-active' : ''}`);
        tile.type = 'button';
        tile.dataset.rpgPart = 'classId';
        tile.dataset.value = cid;
        tile.setAttribute('aria-pressed', actor.classId === cid ? 'true' : 'false');
        tile.style.borderLeftColor = meta.accent || '';
        tile.append(el(doc, 'span', 'rpg-part-name', meta.nameZh), el(doc, 'span', 'rpg-part-sub', meta.name));
        tile.addEventListener('click', () => {
          actor.classId = cid;
          actor.rank = getRankForClass(cid, actor.level);
          syncHud();
          for (const c of grid.children) {
            c.classList.toggle('is-active', c === tile);
            c.setAttribute('aria-pressed', c === tile ? 'true' : 'false');
          }
        });
        grid.append(tile);
      }
      panel.append(grid);
    } else {
      // One part of the doll: every option as a thumbnail of this very doll wearing it
      const grid = el(doc, 'div', 'rpg-part-grid');
      for (const value of tab.options) {
        const label = tab.labels[value] || value;
        const active = actor.paperdoll[tab.part] === value;
        const tile = el(doc, 'button', `rpg-part-tile ${active ? 'is-active' : ''}`);
        tile.type = 'button';
        tile.dataset.rpgPart = tab.part;
        tile.dataset.value = value;
        tile.title = label;
        tile.setAttribute('aria-label', `${tab.label}：${label}`);
        tile.setAttribute('aria-pressed', active ? 'true' : 'false');
        const cv = el(doc, 'canvas', 'rpg-part-thumb');
        cv.width = THUMB_PX;
        cv.height = THUMB_PX;
        // a hair tile is shown bare-headed: under the hat the styles would all look the same
        const patch = tab.part === 'hairStyle' ? { hairStyle: value, headwear: 'none' } : { [tab.part]: value };
        const thumb = { ctx: typeof cv.getContext === 'function' ? cv.getContext('2d') : null, patch, focus: tab.focus };
        wardrobeThumbs.push(thumb);
        tile.append(cv, el(doc, 'span', 'rpg-part-name', label));
        tile.addEventListener('click', () => {
          updateActorDoll({ [tab.part]: value });
          for (const c of grid.children) {
            c.classList.toggle('is-active', c === tile);
            c.setAttribute('aria-pressed', c === tile ? 'true' : 'false');
          }
        });
        grid.append(tile);
      }
      panel.append(grid);
    }

    for (const [label, colors, key] of tab.swatches) {
      const row = el(doc, 'div', 'rpg-field');
      row.append(el(doc, 'label', 'rpg-field-label', label));
      const chips = el(doc, 'div', 'rpg-swatch-row');
      const current = String(actor.paperdoll[key] || '').toLowerCase();
      for (const hex of colors) {
        const sw = el(doc, 'button', `rpg-swatch ${current === hex.toLowerCase() ? 'is-active' : ''}`);
        sw.type = 'button';
        sw.style.backgroundColor = hex;
        sw.title = hex;
        sw.dataset.rpgSwatch = key;
        sw.dataset.value = hex;
        sw.setAttribute('aria-label', `${label} ${hex}`);
        sw.addEventListener('click', () => {
          for (const c of chips.children) c.classList.toggle('is-active', c === sw);
          updateActorDoll({ [key]: hex });
        });
        chips.append(sw);
      }
      row.append(chips);
      panel.append(row);
    }
    host.append(panel);
    refreshWardrobeThumbs();

    saveBtn.addEventListener('click', async () => {
      const isPlayer = wardrobeTarget === 'player';
      const endpoint = isPlayer ? '/api/rpg/player' : '/api/rpg/adventurer';
      const payload = isPlayer
        ? { class_id: actor.classId, paperdoll: paperdollToBackendPatch(actor.paperdoll) }
        : { project_id: actor.projectId, class_id: actor.classId, paperdoll: paperdollToBackendPatch(actor.paperdoll) };

      // A hero the demo made up stands for no project the tracker has: nothing to save it under (the
      // server answers 404 unknown_project), so it keeps the local preview and nothing is posted
      const knownTarget = isPlayer
        || state.lastTasks.some((t) => String(t?.project ?? '') === actor.projectId)
        || (Array.isArray(state.backendState?.adventurers) && state.backendState.adventurers.some((a) => a?.project_id === actor.projectId));
      saveBtn.disabled = true;
      const res = knownTarget ? await callApi(endpoint, payload) : null;
      saveBtn.disabled = false;

      if (res && res.ok) {
        saveStatus.textContent = '已同步儲存至公會資料庫！';
        showToast('紙娃娃造型已儲存', 2.4);
      } else {
        saveStatus.textContent = '離線／演示模式：已於本機即時套用造型。';
        showToast('已即時套用造型（本機預覽）', 2.4);
      }
    });
  }

  // --- Drawer 2: Extensible Skill Book & Custom Skill Builder ---
  // Top to bottom: the loadout in one row (the five slots under the keys that fire them; click one to make it
  // the slot the book fills), the category tabs, then one compact card per skill with a single equip button.
  function buildSkillBookDrawer(host) {
    const controlled = sim.getControlledActor();

    if (skillBuilderOpen) {
      const controls = el(doc, 'div', 'rpg-sb-toolbar');
      const backBtn = el(doc, 'button', 'rpg-btn is-gold', '返回技能書目錄');
      backBtn.type = 'button';
      backBtn.addEventListener('click', () => {
        skillBuilderOpen = false;
        renderDrawerBody();
      });
      controls.append(backBtn);
      host.append(controls);
      buildCustomSkillForm(host);
      return;
    }

    // 1. The loadout at a glance
    const loadoutBox = el(doc, 'div', 'rpg-loadout');
    loadoutBox.append(el(doc, 'div', 'rpg-loadout-label', '目前配置 · 點選槽位，再按技能的「裝備」'));
    const loadoutRow = el(doc, 'div', 'rpg-loadout-row');
    loadoutRow.setAttribute('role', 'radiogroup');
    loadoutRow.setAttribute('aria-label', '要裝備的技能槽位');
    for (const slot of ['Q', 'W', 'E', 'R', 'Space']) {
      const sid = controlled.loadout?.[slot];
      const worn = sid ? sim.skillRegistry.get(sid) : null;
      const sBtn = el(doc, 'button', `rpg-loadout-slot ${slot === skillTargetSlot ? 'is-active' : ''}`);
      sBtn.type = 'button';
      sBtn.dataset.rpgLoadoutSlot = slot;
      sBtn.setAttribute('role', 'radio');
      sBtn.setAttribute('aria-checked', slot === skillTargetSlot ? 'true' : 'false');
      sBtn.title = worn ? `${RPG_SLOT_KEYCAPS[slot]}：${worn.nameZh || worn.name}` : `${RPG_SLOT_KEYCAPS[slot]}：未裝備`;
      sBtn.style.borderTopColor = worn?.vfx?.color || '';
      sBtn.append(
        el(doc, 'span', 'rpg-loadout-cap', RPG_SLOT_KEYCAPS[slot]),
        el(doc, 'span', 'rpg-loadout-name', worn ? (worn.nameZh || worn.name) : '未裝備'),
      );
      sBtn.addEventListener('click', () => {
        skillTargetSlot = slot;
        renderDrawerBody();
      });
      loadoutRow.append(sBtn);
    }
    loadoutBox.append(loadoutRow);
    host.append(loadoutBox);

    // 2. Category tabs + the workshop
    const tabs = [
      { id: 'all', label: '全部' },
      { id: 'mine', label: `本職 · ${getClassMeta(controlled.classId).nameZh}` },
      { id: 'any', label: '通用' },
      { id: 'plugin', label: '外掛' },
    ];
    const inTab = (sk) => {
      if (skillTab === 'mine') return sk.classId === controlled.classId;
      if (skillTab === 'any') return sk.classId === 'any' || sk.classId === 'universal';
      if (skillTab === 'plugin') return Boolean(sk.isPlugin);
      return true;
    };
    const everySkill = sim.skillRegistry.list();
    const tabBar = el(doc, 'div', 'rpg-tab-bar');
    tabBar.setAttribute('role', 'tablist');
    tabBar.setAttribute('aria-label', '技能分類');
    for (const t of tabs) {
      const tBtn = el(doc, 'button', `rpg-tab ${t.id === skillTab ? 'is-active' : ''}`, t.label);
      tBtn.type = 'button';
      tBtn.dataset.rpgSkillTab = t.id;
      tBtn.setAttribute('role', 'tab');
      tBtn.setAttribute('aria-selected', t.id === skillTab ? 'true' : 'false');
      tBtn.addEventListener('click', () => {
        skillTab = t.id;
        renderDrawerBody();
      });
      tabBar.append(tBtn);
    }
    const builderBtn = el(doc, 'button', 'rpg-tab is-action', '新增自訂技能 (Schema v1)');
    builderBtn.type = 'button';
    builderBtn.addEventListener('click', () => {
      skillBuilderOpen = true;
      renderDrawerBody();
    });
    tabBar.append(builderBtn);
    host.append(tabBar);

    // 3. Compact cards: name, where it is worn, one line of numbers, one equip button
    const slot = skillTargetSlot;
    const allSkills = everySkill.filter(inTab)
      .sort((a, b) => Number(Boolean(b.isPlugin)) - Number(Boolean(a.isPlugin)));
    const listEl = el(doc, 'div', 'rpg-skill-list');
    if (allSkills.length === 0) listEl.append(el(doc, 'div', 'rpg-empty', '這個分類目前沒有技能'));
    for (let i = 0; i < allSkills.length; i += 1) {
      const sk = allSkills[i];
      const equipped = controlled.loadout?.[slot] === sk.id;
      const card = el(doc, 'div', `rpg-skill-card ${equipped ? 'is-equipped' : ''}`);
      card.dataset.rpgSkillId = sk.id;
      card.style.borderLeftColor = sk.vfx?.color || '#00e5ff';

      const main = el(doc, 'div', 'rpg-skill-card-main');
      const head = el(doc, 'div', 'rpg-skill-card-head');
      head.append(el(doc, 'span', 'rpg-skill-card-name', sk.nameZh || sk.name));
      for (const worn of ['Q', 'W', 'E', 'R', 'Space']) {
        if (controlled.loadout?.[worn] === sk.id) head.append(el(doc, 'span', 'rpg-skill-worn', RPG_SLOT_KEYCAPS[worn]));
      }
      head.append(el(doc, 'span', `rpg-hc-tag ${sk.isPlugin ? 'is-real' : 'is-hero'}`, sk.isPlugin ? '外掛' : sk.delivery));
      const effects = sk.effects.map((eff) => EFFECT_LABELS[eff.type] || eff.type).join('／');
      const metaText = `CD ${sk.cooldownSec}s · 射程 ${sk.range} · Lv.${sk.unlockLevel} · ${effects} · ${sk.id}`;
      const metaEl = el(doc, 'div', 'rpg-skill-card-meta', metaText);
      metaEl.title = metaText;
      main.append(head, metaEl);

      // The one equip button: it fills the slot picked in the row above
      const sBtn = el(doc, 'button', `rpg-chip-btn rpg-equip-btn ${equipped ? 'is-active' : ''}`, equipped ? `已在 ${RPG_SLOT_KEYCAPS[slot]}` : `裝備 ${RPG_SLOT_KEYCAPS[slot]}`);
      sBtn.type = 'button';
      sBtn.dataset.rpgEquipSlot = slot;
      sBtn.setAttribute('aria-label', `將「${sk.nameZh || sk.name}」裝備到目前槽位 ${RPG_SLOT_KEYCAPS[slot]}`);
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
      card.append(main, sBtn);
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
      manager: state.selectManager,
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
      skillTab = 'plugin';
      skillTargetSlot = 'Q';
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
      if (state.activeDrawer === 'bestiary') renderDrawerBody();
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
      if (state.activeDrawer === 'guild') renderDrawerBody();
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

  // The wardrobe's live preview, drawn once per frame while that drawer is open
  function renderWardrobePreview() {
    if (!wardrobePreviewCtx) return;
    const actor = getWardrobeActor();
    // the art may still be streaming in: the tiles catch up twice a second
    wardrobeThumbTick += 1;
    if (wardrobeThumbTick % 30 === 0) refreshWardrobeThumbs();
    renderer.renderPaperdollPreview(wardrobePreviewCtx, actor.paperdoll, actor.level, {
      width: 220,
      height: 220,
      pose: wardrobePose,
      time: sim.time,
    });
  }

  // The drawer body was emptied or the drawer closed: the preview canvas is gone with it
  function dropWardrobePreview() {
    wardrobePreviewCanvas = null;
    wardrobePreviewCtx = null;
    wardrobeThumbs = [];
  }

  return {
    setWardrobeTarget(projectId) { wardrobeTarget = projectId; },
    buildWardrobeDrawer,
    buildSkillBookDrawer,
    buildBestiaryDrawer,
    buildGuildDrawer,
    refreshBestiaryDrawer,
    refreshGuildDrawer,
    renderWardrobePreview,
    dropWardrobePreview,
    setBestiary(next) { backendBestiary = next; },
    setLeaderboard(next) { backendLeaderboard = next; },
  };
}
