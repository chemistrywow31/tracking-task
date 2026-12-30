// ---------------- Boss Paper-Doll Customizer Popover, Company Signboard Popover, Lounge TV & Audio Popover
// Office World (?view=office): the settings popovers and the lounge TV wall (world-synced YouTube overlay, its
// control popover, the theater lightbox and the iframe lifecycle), with the rules that open and close them, and the
// Studio Nixie clock & signal meter modal behind the side-table clock by the Boss doorway.
// Feature module of office-view.js: createOfficePopovers(ctx) is built once per controller and closes over ctx.

import { getLang, t as tr } from '../i18n.js';
import {
  SKIN_TONES,
  HAIR_STYLES,
  HAIR_COLORS,
  TOP_STYLES,
  TOP_COLORS,
  PANTS_STYLES,
  PANTS_COLORS,
  SHOE_STYLES,
  SHOE_COLORS,
  ACCESSORIES,
  SPECIAL_CHARACTERS,
  getSpecialCharacter,
  specialCharLabel,
  specialCharSubtitle,
  composeAvatar,
} from './office-avatar.js';
import {
  worldToScreen,
} from './office-camera.js';
import {
  DEFAULT_COMPANY_SIGN,
} from './office-render.js';
import {
  DEFAULT_BOSS_PREFS,
  SIGN_STYLES,
  SIGN_STYLE_LABELS,
  SIGN_COLORS,
  SIGN_PATHLIKE_RE,
  YT_VIDEO_ID_RE,
  HAIR_LABELS,
  TOP_LABELS,
  PANTS_LABELS,
  SHOE_LABELS,
  ACCESSORY_LABELS,
  el,
  makeIcon,
  normalizeBossPrefs,
  bossPrefsToAvatarOverrides,
  normalizeCompanySignPrefs,
  parseYouTubeTargetClient,
  buildSafeYouTubeEmbedSrc,
  normalizeLoungeTvPrefs,
  drawPortraitCanvas,
  createOfficeSelect,
  DIVERGENCE_TARGET,
  DIVERGENCE_ROLL_MS,
  formatDivergenceTime,
  sampleDivergenceReading,
  rateDivergence,
  resolveDivergenceRoll,
  resolveHiddenProjectEntries,
  trMap,
} from './office-chrome-defs.js';

// The modal's tube canvas is drawn in a fixed 620 x 210 box and scaled by CSS (HiDPI backing store up to 2x)
const DM_W = 620;
const DM_H = 210;
const DM_TUBE_W = 54;
const DM_TUBE_GAP = 16;
const DM_TUBE_TOP = 16;
const DM_TUBE_BOTTOM = 146;
const DM_ROLL_STEP_MS = 58;
const DM_MODE_LABELS = Object.freeze({ time: '01 時間', worldline: '02 頻率校準' });
const DM_KICKERS = Object.freeze({ time: '時序計時 // STUDIO NIXIE', worldline: '頻率校準 // STUDIO NIXIE' });

export function createOfficePopovers(ctx) {
  const {
    state, doc, win, selectManager, sim, camera, audio, getActiveLoungeTv, persistPrefs, ytScreenEl, ytFrameSlot,
    ytTitleEl, customizerPopEl, signPopEl, tvPopEl, audioPopEl, scenePopEl, tvLightboxEl, divergencePopEl, updateTopHudStates,
    syncOverlayVisibility,
  } = ctx;

  // Owned by sibling modules. The modules call each other in cycles, so these are bound by link() once all exist.
  let restoreHiddenEmptyProject, restoreAllHiddenEmptyProjects;

  let customizerFacing = 'down';
  let customizerOpen = false;
  let signPopoverOpen = false;
  let tvPopoverOpen = false;
  let theaterLightboxOpen = false;
  let ytIframeEl = null;
  let mountedWallEmbedSrc = '';
  let lastYtPosSig = '';
  let lastYtBox = null;
  let theaterIframeEl = null;
  let mountedTheaterEmbedSrc = '';
  // Divergence meter: what the eight tubes show right now (also drawn on the side table in the world), the mode,
  // the last worldline observation and the tumble that settles onto it
  let divergenceOpen = false;
  let divergenceMeter = Object.freeze({ mode: 'time', reading: formatDivergenceTime(new Date()), still: false });
  let divergenceMode = 'time';
  let divergenceObserved = '';
  let divergenceRollStartMs = -1;
  let divergenceRollText = '';
  let divergenceRollStepMs = 0;
  let divergenceDom = null;
  let divergencePaintKey = '';
  let divergenceTextKey = '';
  let divergenceMotionQuery = null;

  // State this module owns and its siblings also use, published on the shared state object
  Object.defineProperties(state, {
    customizerOpen: { get: () => customizerOpen, set: (v) => { customizerOpen = v; } },
    signPopoverOpen: { get: () => signPopoverOpen },
    tvPopoverOpen: { get: () => tvPopoverOpen },
    theaterLightboxOpen: { get: () => theaterLightboxOpen },
    ytIframeEl: { get: () => ytIframeEl },
    theaterIframeEl: { get: () => theaterIframeEl, set: (v) => { theaterIframeEl = v; } },
    mountedTheaterEmbedSrc: { get: () => mountedTheaterEmbedSrc, set: (v) => { mountedTheaterEmbedSrc = v; } },
    divergenceOpen: { get: () => divergenceOpen },
    divergenceMeter: { get: () => divergenceMeter },
  });
  // A click on the dimmed backdrop (not on the card) puts the meter away
  divergencePopEl.addEventListener('click', (ev) => {
    if (ev.target !== divergencePopEl) return;
    closeDivergenceMeter();
    syncOverlayVisibility();
  });

  // Public surface first: every function below is a hoisted declaration
  return {
    link() {
      ({
        restoreHiddenEmptyProject, restoreAllHiddenEmptyProjects,
      } = ctx);
    },
    api: {
      closeCustomizerPopover, closeSignPopover, closeTvPopover, closeTheaterLightbox, openSignPopover, openTvPopover,
      openTheaterLightbox, renderCustomizerPopover, unmountWallYouTubeIframe, computeLoungeTvScreenBox,
      syncLoungeTvOverlay, disableLoungeTvPlayback, renderAudioPopover, openDivergenceMeter, closeDivergenceMeter,
      tickDivergenceMeter, renderSceneHiddenDesks, refreshOpenPopovers,
    },
  };

  function refreshOpenPopovers() {
    if (customizerOpen) renderCustomizerPopover();
    if (signPopoverOpen) renderSignPopover();
    if (tvPopoverOpen) renderTvPopover();
    if (theaterLightboxOpen) renderTheaterLightbox(getActiveLoungeTv());
    if (state.audioPopoverOpen) renderAudioPopover();
    renderSceneHiddenDesks();
    if (divergenceDom) {
      divergenceDom = buildDivergenceDom();
      divergenceTextKey = '';
      divergencePaintKey = '';
      if (divergenceOpen) tickDivergenceMeter();
    }
  }

  function renderSceneHiddenDesks() {
    const body = scenePopEl?.querySelector('.of-scene-body');
    if (!body) return;
    let box = body.querySelector('[data-role="scene-hidden-desks"]');
    const hiddenEntries = sim.state.demoMode
      ? []
      : resolveHiddenProjectEntries(state.prefs.display.hidden_empty_projects, {
        tasks: state.tasks,
        options: state.options,
      });
    if (hiddenEntries.length === 0) {
      if (box) box.remove();
      return;
    }
    if (!box) {
      box = el(doc, 'div', 'of-scene-group');
      box.dataset.role = 'scene-hidden-desks';
      box.setAttribute('role', 'group');
      box.setAttribute('aria-label', tr('office.pop.hidden_aria'));
      const viewGroup = body.querySelector('[data-scene-group="view"]');
      if (viewGroup && typeof viewGroup.after === 'function') viewGroup.after(box);
      else body.append(box);
    } else {
      box.setAttribute('aria-label', tr('office.pop.hidden_aria'));
    }
    box.replaceChildren();
    const headRow = el(doc, 'div', 'of-scene-row');
    headRow.append(el(doc, 'span', 'of-scene-title', tr('office.panels.hidden_head', { count: hiddenEntries.length })));
    const allBtn = el(doc, 'button', 'of-btn of-btn-xs', tr('office.panels.restore_all_btn'));
    allBtn.type = 'button';
    allBtn.dataset.action = 'restore-all-hidden-desks';
    allBtn.addEventListener('click', () => {
      allBtn.disabled = true;
      restoreAllHiddenEmptyProjects().finally(() => {
        if (allBtn.isConnected) allBtn.disabled = false;
      });
    });
    headRow.append(allBtn);
    box.append(headRow);
    for (const entry of hiddenEntries) {
      const row = el(doc, 'div', 'of-scene-row');
      row.dataset.hiddenDeskProject = entry.id;
      const displayName = entry.label && entry.label !== entry.id ? `${entry.label} (${entry.id})` : entry.id;
      row.append(el(doc, 'span', 'of-muted', displayName));
      const restoreBtn = el(doc, 'button', 'of-btn of-btn-xs', tr('office.panels.restore_btn'));
      restoreBtn.type = 'button';
      restoreBtn.dataset.action = 'restore-hidden-desk';
      restoreBtn.dataset.project = entry.key;
      restoreBtn.addEventListener('click', () => {
        restoreBtn.disabled = true;
        restoreHiddenEmptyProject(entry.key).finally(() => {
          if (restoreBtn.isConnected) restoreBtn.disabled = false;
        });
      });
      row.append(restoreBtn);
      box.append(row);
    }
  }

  function closeCustomizerPopover({ revert = true } = {}) {
    if (!customizerOpen) return;
    if (revert) {
      state.bossAvatarDraft = normalizeBossPrefs(state.prefs.boss_avatar);
      sim.setBossAvatar(bossPrefsToAvatarOverrides(state.bossAvatarDraft));
    }
    customizerOpen = false;
  }

  function closeSignPopover({ revert = true } = {}) {
    if (!signPopoverOpen) return;
    if (revert) {
      state.companySignDraft = normalizeCompanySignPrefs(state.prefs.company_sign);
    }
    signPopoverOpen = false;
  }

  function closeTvPopover({ revert = true } = {}) {
    if (!tvPopoverOpen) return;
    if (revert) {
      state.loungeTvDraft = normalizeLoungeTvPrefs(state.prefs.lounge_tv);
    }
    tvPopoverOpen = false;
  }

  function closeTheaterLightbox() {
    if (!theaterLightboxOpen) return;
    theaterLightboxOpen = false;
    if (theaterIframeEl) {
      theaterIframeEl.remove();
      theaterIframeEl = null;
    }
    mountedTheaterEmbedSrc = '';
    tvLightboxEl.replaceChildren();
    syncOverlayVisibility();
    syncLoungeTvOverlay(true);
  }

  function openSignPopover() {
    closeCustomizerPopover({ revert: true });
    closeTvPopover({ revert: true });
    closeTheaterLightbox();
    closeDivergenceMeter();
    state.audioPopoverOpen = false;
    state.scenePopoverOpen = false;
    state.bossHudOpen = false;
    signPopoverOpen = true;
    state.companySignDraft = normalizeCompanySignPrefs(state.prefs.company_sign);
    renderSignPopover();
    syncOverlayVisibility();
  }

  function openTvPopover() {
    closeCustomizerPopover({ revert: true });
    closeSignPopover({ revert: true });
    closeTheaterLightbox();
    closeDivergenceMeter();
    state.audioPopoverOpen = false;
    state.scenePopoverOpen = false;
    state.bossHudOpen = false;
    tvPopoverOpen = true;
    const cur = getActiveLoungeTv();
    state.loungeTvDraft = {
      ...cur,
      enabled: cur.video_id ? cur.enabled : true,
    };
    renderTvPopover();
    syncOverlayVisibility();
  }

  function openTheaterLightbox(explicitTarget = null) {
    const src = explicitTarget && YT_VIDEO_ID_RE.test(explicitTarget.video_id || '')
      ? explicitTarget
      : getActiveLoungeTv();
    if (!YT_VIDEO_ID_RE.test(src.video_id || '')) return;
    closeCustomizerPopover({ revert: true });
    closeSignPopover({ revert: true });
    closeTvPopover({ revert: true });
    closeDivergenceMeter();
    state.audioPopoverOpen = false;
    state.scenePopoverOpen = false;
    state.bossHudOpen = false;
    theaterLightboxOpen = true;
    if (state.floorToastTimer) {
      win.clearTimeout(state.floorToastTimer);
      state.floorToastTimer = null;
    }
    unmountWallYouTubeIframe();
    renderTheaterLightbox(src);
    syncOverlayVisibility();
  }

  // ---------------- Boss Paper-Doll Customizer Popover

  function renderCustomizerPopover() {
    if (!customizerOpen) return;
    customizerPopEl.replaceChildren();

    const head = el(doc, 'div', 'of-pop-head');
    head.append(el(doc, 'strong', null, tr('office.pop.avatar_title')));
    const closeBtn = el(doc, 'button', 'of-icon-btn');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', tr('office.pop.avatar_close'));
    closeBtn.append(makeIcon(doc, 'close', 13));
    closeBtn.addEventListener('click', () => {
      // Revert live sprite to persisted prefs when closed without saving
      closeCustomizerPopover({ revert: true });
      syncOverlayVisibility();
    });
    head.append(closeBtn);

    // Enlarged live canvas preview
    const previewRow = el(doc, 'div', 'of-avatar-preview-row');
    const previewAvatar = composeAvatar('boss:primary', {
      role: 'boss',
      overrides: bossPrefsToAvatarOverrides(state.bossAvatarDraft),
    });
    const previewCanvas = drawPortraitCanvas(doc, previewAvatar, 'idle', true, 96, 1.24, customizerFacing);
    previewCanvas.classList.add('of-avatar-preview-canvas');

    const turnBtn = el(doc, 'button', 'of-btn of-btn-xs', tr('office.pop.turn_preview'));
    turnBtn.type = 'button';
    turnBtn.addEventListener('click', () => {
      const dirs = ['down', 'right', 'up', 'left'];
      customizerFacing = dirs[(dirs.indexOf(customizerFacing) + 1) % dirs.length];
      renderCustomizerPopover();
    });
    previewRow.append(previewCanvas, turnBtn);

    const fields = el(doc, 'div', 'of-avatar-fields');

    // Special Character / Custom Paper-Doll Selector Grid (the custom card, then one card per special character)
    const charSection = el(doc, 'div', 'of-char-section');
    charSection.append(el(doc, 'span', 'of-field-label', tr('office.pop.char_section')));
    const charGrid = el(doc, 'div', 'of-char-grid');
    charGrid.setAttribute('role', 'radiogroup');
    charGrid.setAttribute('aria-label', tr('office.pop.char_grid_aria'));

    const pickBossChar = (cid) => {
      state.bossAvatarDraft.character_id = cid;
      sim.setBossAvatar(bossPrefsToAvatarOverrides(state.bossAvatarDraft));
      renderCustomizerPopover();
    };

    // Card 0: Custom Paper-Doll
    const customPicked = !state.bossAvatarDraft.character_id;
    const customCard = el(doc, 'button', 'of-char-card' + (customPicked ? ' is-picked' : ''));
    customCard.type = 'button';
    customCard.dataset.bossCharCard = '';
    customCard.setAttribute('role', 'radio');
    customCard.setAttribute('aria-checked', String(customPicked));
    const customThumbWrap = el(doc, 'div', 'of-char-thumb-wrap');
    const customMiniAv = composeAvatar('boss:primary', {
      role: 'boss',
      overrides: { ...bossPrefsToAvatarOverrides(state.bossAvatarDraft), characterId: '' },
    });
    const customMiniCanvas = drawPortraitCanvas(doc, customMiniAv, 'idle', true, 40, 0.56, 'down');
    customMiniCanvas.className = 'of-char-thumb';
    customThumbWrap.append(customMiniCanvas);
    customCard.append(
      customThumbWrap,
      el(doc, 'span', 'of-char-name', tr('office.pop.custom_doll')),
      el(doc, 'span', 'of-char-series', 'Custom'),
    );
    customCard.addEventListener('click', () => pickBossChar(''));
    charGrid.append(customCard);

    // One card per special character
    for (const sp of SPECIAL_CHARACTERS) {
      const picked = state.bossAvatarDraft.character_id === sp.id;
      const cBtn = el(doc, 'button', 'of-char-card' + (picked ? ' is-picked' : ''));
      cBtn.type = 'button';
      cBtn.dataset.bossCharCard = sp.id;
      cBtn.setAttribute('role', 'radio');
      cBtn.setAttribute('aria-checked', String(picked));
      const spLbl = specialCharLabel(sp);
      const spSub = specialCharSubtitle(sp);
      cBtn.title = `${spLbl} (${sp.series}) · ${spSub}`;
      const thumbWrap = el(doc, 'div', 'of-char-thumb-wrap');
      const img = el(doc, 'img', 'of-char-thumb');
      img.src = sp.preview;
      img.alt = spLbl;
      img.loading = 'lazy';
      img.decoding = 'async';
      thumbWrap.append(img);
      cBtn.append(
        thumbWrap,
        el(doc, 'span', 'of-char-name', spLbl),
        el(doc, 'span', 'of-char-series', sp.series),
      );
      cBtn.addEventListener('click', () => pickBossChar(sp.id));
      charGrid.append(cBtn);
    }

    charSection.append(charGrid);
    const hasSpecialChar = Boolean(state.bossAvatarDraft.character_id);
    if (hasSpecialChar) {
      const activeSp = getSpecialCharacter(state.bossAvatarDraft.character_id);
      const activeName = activeSp ? `${specialCharLabel(activeSp)} (${activeSp.series})` : state.bossAvatarDraft.character_id;
      charSection.append(
        el(
          doc,
          'p',
          'of-char-note',
          tr('office.pop.char_active_note', { name: activeName }),
        ),
      );
    }
    fields.append(charSection);

    const customGroup = el(doc, 'div', 'of-avatar-custom-group' + (hasSpecialChar ? ' is-disabled' : ''));
    if (hasSpecialChar) customGroup.setAttribute('aria-disabled', 'true');

    const applyDraft = (key, val) => {
      state.bossAvatarDraft[key] = val;
      sim.setBossAvatar(bossPrefsToAvatarOverrides(state.bossAvatarDraft));
      renderCustomizerPopover();
    };

    const addSwatches = (label, key, palette) => {
      const grp = el(doc, 'div', 'of-field');
      grp.append(el(doc, 'span', 'of-field-label', label));
      const row = el(doc, 'div', 'of-swatch-row');
      for (const hex of palette) {
        const sw = el(doc, 'button', 'of-swatch' + (state.bossAvatarDraft[key] === hex ? ' is-picked' : ''));
        sw.type = 'button';
        sw.style.backgroundColor = hex;
        sw.dataset.avatarField = key;
        sw.dataset.avatarVal = hex;
        sw.setAttribute('aria-label', `${label} ${hex}`);
        sw.addEventListener('click', () => applyDraft(key, hex));
        row.append(sw);
      }
      grp.append(row);
      customGroup.append(grp);
    };

    const addSelect = (label, key, list, labelsMap, i18nPrefix) => {
      const grp = el(doc, 'div', 'of-field');
      grp.append(el(doc, 'span', 'of-field-label', label));
      const sel = createOfficeSelect({
        id: `of-avatar-${key}`,
        name: key,
        ariaLabel: label,
        options: list.map((item) => ({ value: item, label: trMap(i18nPrefix, item, labelsMap) })),
        value: state.bossAvatarDraft[key],
        dropUp: key === 'shoe_style' || key === 'accessory',
        className: 'of-cselect-block',
        dataset: { avatarField: key },
        doc,
        manager: selectManager,
        onChange(val) {
          applyDraft(key, val);
        },
      });
      grp.append(sel.el);
      customGroup.append(grp);
    };

    addSwatches(tr('office.pop.f_skin'), 'skin', SKIN_TONES);
    addSelect(tr('office.pop.f_hair_style'), 'hair_style', HAIR_STYLES, HAIR_LABELS, 'office.avatar.hair');
    addSwatches(tr('office.pop.f_hair_color'), 'hair_color', HAIR_COLORS);
    addSelect(tr('office.pop.f_top_style'), 'top_style', TOP_STYLES, TOP_LABELS, 'office.avatar.top');
    addSwatches(tr('office.pop.f_top_color'), 'top_color', TOP_COLORS);
    addSelect(tr('office.pop.f_pants_style'), 'pants_style', PANTS_STYLES, PANTS_LABELS, 'office.avatar.pants');
    addSwatches(tr('office.pop.f_pants_color'), 'pants_color', PANTS_COLORS);
    addSelect(tr('office.pop.f_shoe_style'), 'shoe_style', SHOE_STYLES, SHOE_LABELS, 'office.avatar.shoe');
    addSwatches(tr('office.pop.f_shoe_color'), 'shoe_color', SHOE_COLORS);
    addSelect(tr('office.pop.f_acc'), 'accessory', ACCESSORIES, ACCESSORY_LABELS, 'office.avatar.acc');
    fields.append(customGroup);

    const foot = el(doc, 'div', 'of-pop-foot');
    const resetBtn = el(doc, 'button', 'of-btn of-btn-xs', tr('office.pop.reset_default'));
    resetBtn.type = 'button';
    resetBtn.addEventListener('click', () => {
      state.bossAvatarDraft = { ...DEFAULT_BOSS_PREFS };
      sim.setBossAvatar(bossPrefsToAvatarOverrides(state.bossAvatarDraft));
      renderCustomizerPopover();
    });

    const saveBtn = el(doc, 'button', 'of-btn of-btn-gold', tr('office.pop.save_avatar'));
    saveBtn.type = 'button';
    saveBtn.dataset.action = 'save-avatar';
    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      const payload = normalizeBossPrefs(state.bossAvatarDraft);
      const res = await persistPrefs({ boss_avatar: payload });
      if (saveBtn.isConnected) saveBtn.disabled = false;
      if (res && state.handlers.onNotice) state.handlers.onNotice(tr('office.pop.saved_avatar'));
      customizerOpen = false;
      syncOverlayVisibility();
    });
    foot.append(resetBtn, saveBtn);

    customizerPopEl.append(head, previewRow, fields, foot);
  }

  // ---------------- Company Signboard Popover

  function renderSignPopover() {
    if (!signPopoverOpen) return;
    signPopEl.replaceChildren();

    const head = el(doc, 'div', 'of-pop-head');
    const headTitle = el(doc, 'span', 'of-pop-title-inline');
    headTitle.append(makeIcon(doc, 'sign', 14), el(doc, 'strong', null, tr('office.pop.sign_title')));
    const closeBtn = el(doc, 'button', 'of-icon-btn');
    closeBtn.type = 'button';
    closeBtn.dataset.action = 'close-sign';
    closeBtn.setAttribute('aria-label', tr('office.pop.sign_close'));
    closeBtn.append(makeIcon(doc, 'close', 13));
    closeBtn.addEventListener('click', () => {
      closeSignPopover({ revert: true });
      syncOverlayVisibility();
    });
    head.append(headTitle, closeBtn);

    // Compact live signboard preview strip (mirrors 2F mezzanine live canvas signboard)
    const previewWrap = el(doc, 'div', 'of-sign-preview-wrap');
    const previewPlate = el(doc, 'div', 'of-sign-preview');
    const previewName = el(doc, 'div', 'of-sign-preview-name', '');
    const previewSub = el(doc, 'div', 'of-sign-preview-sub', '');
    previewPlate.append(previewName, previewSub);
    previewWrap.append(previewPlate, el(doc, 'span', 'of-sign-preview-hint', tr('office.pop.sign_hint')));

    const form = el(doc, 'form', 'of-sign-form');
    form.noValidate = true;

    const fields = el(doc, 'div', 'of-sign-fields');

    // Field 1: 公司名稱 (required, maxlength 28)
    const nameField = el(doc, 'div', 'of-field');
    const nameHead = el(doc, 'div', 'of-sign-field-head');
    const nameLabel = el(doc, 'label', 'of-field-label', tr('office.pop.sign_name'));
    nameLabel.htmlFor = 'of-sign-name';
    const nameCounter = el(doc, 'span', 'of-sign-counter', '');
    nameHead.append(nameLabel, nameCounter);

    const nameInp = el(doc, 'input', 'of-input of-sign-input');
    nameInp.id = 'of-sign-name';
    nameInp.name = 'name';
    nameInp.type = 'text';
    nameInp.maxLength = 28;
    nameInp.required = true;
    nameInp.autocomplete = 'off';
    nameInp.placeholder = tr('office.pop.sign_name_ph', { example: DEFAULT_COMPANY_SIGN.name });
    nameInp.dataset.signField = 'name';
    nameInp.value = state.companySignDraft.name;
    nameField.append(nameHead, nameInp);

    // Field 2: 副標小字 (optional, maxlength 36)
    const subField = el(doc, 'div', 'of-field');
    const subHead = el(doc, 'div', 'of-sign-field-head');
    const subLabel = el(doc, 'label', 'of-field-label', tr('office.pop.sign_sub'));
    subLabel.htmlFor = 'of-sign-subtitle';
    const subCounter = el(doc, 'span', 'of-sign-counter', '');
    subHead.append(subLabel, subCounter);

    const subInp = el(doc, 'input', 'of-input of-sign-input');
    subInp.id = 'of-sign-subtitle';
    subInp.name = 'subtitle';
    subInp.type = 'text';
    subInp.maxLength = 36;
    subInp.autocomplete = 'off';
    subInp.placeholder = tr('office.pop.sign_sub_ph', { example: DEFAULT_COMPANY_SIGN.subtitle });
    subInp.dataset.signField = 'subtitle';
    subInp.value = state.companySignDraft.subtitle;
    subField.append(subHead, subInp);

    // Field 3: 招牌風格 (custom createOfficeSelect)
    const styleField = el(doc, 'div', 'of-field');
    styleField.append(el(doc, 'span', 'of-field-label', tr('office.pop.sign_style')));
    const styleSel = createOfficeSelect({
      id: 'of-sign-style',
      name: 'style',
      ariaLabel: tr('office.pop.sign_style'),
      options: SIGN_STYLES.map((st) => ({ value: st, label: trMap('office.sign.style', st, SIGN_STYLE_LABELS) })),
      value: state.companySignDraft.style,
      dropUp: false,
      className: 'of-cselect-block',
      dataset: { signField: 'style' },
      doc,
      manager: selectManager,
      onChange(val) {
        state.companySignDraft.style = val;
        syncSignControls();
      },
    });
    styleField.append(styleSel.el);

    // Field 4: 霓虹／主題色票
    const colorField = el(doc, 'div', 'of-field');
    const colorHead = el(doc, 'div', 'of-sign-field-head');
    const colorTag = el(doc, 'span', 'of-sign-color-tag', '');
    colorHead.append(el(doc, 'span', 'of-field-label', tr('office.pop.sign_color')), colorTag);
    const swatchRow = el(doc, 'div', 'of-swatch-row of-sign-swatches');
    const swatchBtns = [];
    for (const item of SIGN_COLORS) {
      const sw = el(doc, 'button', 'of-swatch of-sign-swatch');
      sw.type = 'button';
      sw.style.backgroundColor = item.hex;
      sw.dataset.signField = 'color';
      sw.dataset.signVal = item.hex;
      sw.title = `${item.label} (${item.hex})`;
      sw.setAttribute('aria-label', tr('office.pop.sign_color_aria', { label: item.label, hex: item.hex }));
      sw.addEventListener('click', () => {
        state.companySignDraft.color = item.hex;
        syncSignControls();
      });
      swatchBtns.push(sw);
      swatchRow.append(sw);
    }
    colorField.append(colorHead, swatchRow);

    const errEl = el(doc, 'p', 'of-sign-error', '');
    errEl.setAttribute('role', 'alert');
    errEl.hidden = true;

    fields.append(nameField, subField, styleField, colorField, errEl);

    const foot = el(doc, 'div', 'of-pop-foot');
    const resetBtn = el(doc, 'button', 'of-btn of-btn-xs', tr('office.pop.reset_default'));
    resetBtn.type = 'button';
    resetBtn.dataset.action = 'reset-sign';

    const saveBtn = el(doc, 'button', 'of-btn of-btn-gold', tr('office.pop.save_sign'));
    saveBtn.type = 'submit';
    saveBtn.dataset.action = 'save-sign';
    foot.append(resetBtn, saveBtn);

    function validateDraft() {
      const trimmedName = String(state.companySignDraft.name || '').trim();
      const trimmedSub = String(state.companySignDraft.subtitle || '').trim();
      if (!trimmedName) return tr('office.pop.sign_err_empty');
      if (trimmedName.length > 28) return tr('office.pop.sign_err_name_len');
      if (trimmedSub.length > 36) return tr('office.pop.sign_err_sub_len');
      if (SIGN_PATHLIKE_RE.test(trimmedName) || SIGN_PATHLIKE_RE.test(trimmedSub)) {
        return tr('office.pop.sign_err_path');
      }
      return '';
    }

    function syncSignControls() {
      const preview = normalizeCompanySignPrefs(state.companySignDraft);
      const rawNameLen = String(state.companySignDraft.name || '').trim().length;
      const rawSubLen = String(state.companySignDraft.subtitle || '').trim().length;
      nameCounter.textContent = `${rawNameLen}/28`;
      subCounter.textContent = `${rawSubLen}/36`;

      previewPlate.dataset.signStyle = preview.style;
      previewPlate.style.setProperty('--of-sign-color', preview.color);
      previewName.textContent = preview.name;
      previewSub.textContent = preview.subtitle;
      previewSub.hidden = !preview.subtitle;

      const matchedColor = SIGN_COLORS.find((c) => c.hex === preview.color);
      colorTag.textContent = matchedColor ? `${matchedColor.label} · ${preview.color}` : preview.color;
      for (const sw of swatchBtns) {
        const picked = sw.dataset.signVal === preview.color;
        sw.classList.toggle('is-picked', picked);
        sw.setAttribute('aria-pressed', String(picked));
      }

      if (!errEl.hidden) {
        const msg = validateDraft();
        if (!msg) errEl.hidden = true;
        else errEl.textContent = msg;
      }
    }

    nameInp.addEventListener('input', () => {
      state.companySignDraft.name = nameInp.value.slice(0, 28);
      syncSignControls();
    });

    subInp.addEventListener('input', () => {
      state.companySignDraft.subtitle = subInp.value.slice(0, 36);
      syncSignControls();
    });

    resetBtn.addEventListener('click', () => {
      state.companySignDraft = { ...DEFAULT_COMPANY_SIGN };
      nameInp.value = state.companySignDraft.name;
      subInp.value = state.companySignDraft.subtitle;
      styleSel.setValue(state.companySignDraft.style, { silent: true });
      errEl.hidden = true;
      syncSignControls();
    });

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const errMsg = validateDraft();
      if (errMsg) {
        errEl.textContent = errMsg;
        errEl.hidden = false;
        if (!String(state.companySignDraft.name || '').trim()) nameInp.focus();
        return;
      }
      errEl.hidden = true;
      saveBtn.disabled = true;
      const normalized = normalizeCompanySignPrefs(state.companySignDraft);
      const payload = {
        name: String(state.companySignDraft.name || '').trim().slice(0, 28),
        subtitle: String(state.companySignDraft.subtitle || '').trim().slice(0, 36),
        color: normalized.color,
        style: normalized.style,
      };
      const prevSign = { ...state.prefs.company_sign };
      const res = await persistPrefs({ company_sign: payload });
      if (saveBtn.isConnected) saveBtn.disabled = false;
      if (typeof state.handlers.onSavePrefs === 'function' && !res) {
        state.prefs.company_sign = prevSign;
        return;
      }
      state.prefs.company_sign = normalizeCompanySignPrefs(res?.company_sign || payload);
      state.companySignDraft = { ...state.prefs.company_sign };
      if (state.handlers.onNotice) state.handlers.onNotice(tr('office.pop.saved_sign'));
      signPopoverOpen = false;
      syncOverlayVisibility();
    });

    syncSignControls();
    form.append(fields, foot);
    signPopEl.append(head, previewWrap, form);
  }

  // ---------------- World-Synced YouTube Cinema TV Overlay, Control Popover & Theater Lightbox

  function unmountWallYouTubeIframe() {
    if (ytIframeEl) {
      ytIframeEl.remove();
      ytIframeEl = null;
    }
    mountedWallEmbedSrc = '';
    lastYtPosSig = '';
    lastYtBox = null;
    ytScreenEl.hidden = true;
  }

  function getLoungeTvWorldRect() {
    return sim.state.floorplan?.loungeTvRect || sim.state.floorplan?.dioramaMeta?.loungeTvRect || { x: 1590, y: 658, w: 256, h: 144 };
  }

  function computeLoungeTvScreenBox() {
    const r = getLoungeTvWorldRect();
    const tl = worldToScreen(camera, r.x, r.y);
    const br = worldToScreen(camera, r.x + r.w, r.y + r.h);
    return {
      left: tl.x,
      top: tl.y,
      width: Math.max(0, br.x - tl.x),
      height: Math.max(0, br.y - tl.y),
      right: br.x,
      bottom: br.y,
    };
  }

  function syncLoungeTvOverlay(force = false) {
    const tv = getActiveLoungeTv();
    const isEnabled = Boolean(tv.enabled && YT_VIDEO_ID_RE.test(tv.video_id));
    if (!isEnabled || theaterLightboxOpen) {
      if (ytIframeEl || !ytScreenEl.hidden) {
        if (state.floorToastTimer) {
      win.clearTimeout(state.floorToastTimer);
      state.floorToastTimer = null;
    }
    unmountWallYouTubeIframe();
      }
      return;
    }

    const box = computeLoungeTvScreenBox();
    const outOfView = box.right <= 0 || box.left >= state.stageCssW || box.bottom <= 0 || box.top >= state.stageCssH;
    const tooSmall = box.width < 56 || box.height < 32;
    if (outOfView || tooSmall) {
      ytScreenEl.hidden = true;
      return;
    }

    if (ytScreenEl.hidden) {
      ytScreenEl.hidden = false;
    }
    ytScreenEl.classList.toggle('is-dragging-pass', state.isDraggingStage);

    const movedEnough = !lastYtBox
      || Math.abs(box.left - lastYtBox.left) >= 0.25
      || Math.abs(box.top - lastYtBox.top) >= 0.25
      || Math.abs(box.width - lastYtBox.width) >= 0.25
      || Math.abs(box.height - lastYtBox.height) >= 0.25;
    if (force || movedEnough) {
      const lx = box.left.toFixed(1);
      const ty = box.top.toFixed(1);
      const sw = box.width.toFixed(1);
      const sh = box.height.toFixed(1);
      const posSig = `${lx},${ty},${sw},${sh}`;
      lastYtBox = { left: box.left, top: box.top, width: box.width, height: box.height };
      if (force || posSig !== lastYtPosSig) {
        lastYtPosSig = posSig;
        ytScreenEl.style.left = `${lx}px`;
        ytScreenEl.style.top = `${ty}px`;
        ytScreenEl.style.width = `${sw}px`;
        ytScreenEl.style.height = `${sh}px`;
      }
    }

    const embedSrc = buildSafeYouTubeEmbedSrc(tv.video_id, tv.playlist_id, tv.muted);
    if (!embedSrc) {
      if (state.floorToastTimer) {
      win.clearTimeout(state.floorToastTimer);
      state.floorToastTimer = null;
    }
    unmountWallYouTubeIframe();
      return;
    }
    if (!ytIframeEl) {
      ytIframeEl = doc.createElement('iframe');
      ytIframeEl.className = 'office-yt-iframe';
      ytIframeEl.setAttribute('allow', 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture');
      ytIframeEl.setAttribute('allowfullscreen', '');
      ytIframeEl.referrerPolicy = 'strict-origin-when-cross-origin';
      ytIframeEl.title = tr('office.pop.tv_iframe_title');
      ytFrameSlot.replaceChildren(ytIframeEl);
    }
    if (mountedWallEmbedSrc !== embedSrc) {
      mountedWallEmbedSrc = embedSrc;
      ytIframeEl.src = embedSrc;
    }
    const ytLabel = tv.playlist_id ? tr('office.pop.tv_label_pl', { id: tv.video_id }) : `YouTube · ${tv.video_id}`;
    if (ytTitleEl.textContent !== ytLabel) {
      ytTitleEl.textContent = ytLabel;
      ytTitleEl.title = ytLabel;
    }
  }

  async function disableLoungeTvPlayback() {
    const prev = { ...state.prefs.lounge_tv };
    const nextPatch = { enabled: false };
    const res = await persistPrefs({ lounge_tv: nextPatch });
    if (typeof state.handlers.onSavePrefs === 'function' && !res) {
      state.prefs.lounge_tv = prev;
      return false;
    }
    state.prefs.lounge_tv = normalizeLoungeTvPrefs(res?.lounge_tv || { ...prev, enabled: false });
    state.loungeTvDraft = { ...state.prefs.lounge_tv };
    if (state.floorToastTimer) {
      win.clearTimeout(state.floorToastTimer);
      state.floorToastTimer = null;
    }
    unmountWallYouTubeIframe();
    if (theaterLightboxOpen) closeTheaterLightbox();
    if (tvPopoverOpen) renderTvPopover();
    updateTopHudStates();
    if (state.handlers.onNotice) state.handlers.onNotice(tr('office.pop.tv_off_notice'));
    return true;
  }

  function renderTheaterLightbox(targetTv) {
    if (!theaterLightboxOpen) return;
    const tv = normalizeLoungeTvPrefs(targetTv || state.prefs.lounge_tv);
    const embedSrc = buildSafeYouTubeEmbedSrc(tv.video_id, tv.playlist_id, tv.muted);
    if (!embedSrc) {
      closeTheaterLightbox();
      return;
    }

    tvLightboxEl.replaceChildren();
    const card = el(doc, 'div', 'office-yt-lightbox-card');

    const head = el(doc, 'div', 'office-yt-lightbox-head');
    const titleWrap = el(doc, 'div', 'of-pop-title-inline');
    titleWrap.append(
      makeIcon(doc, 'tv', 15),
      el(doc, 'strong', null, tr('office.pop.theater_title')),
      el(doc, 'span', 'of-chip', tv.video_id),
    );
    if (tv.playlist_id) {
      titleWrap.append(el(doc, 'span', 'of-chip is-work', tr('office.pop.playlist_chip')));
    }

    const headActs = el(doc, 'div', 'office-yt-lightbox-acts');
    const cfgBtn = el(doc, 'button', 'of-btn of-btn-xs', tr('office.pop.tv_change_cfg'));
    cfgBtn.type = 'button';
    cfgBtn.addEventListener('click', () => {
      openTvPopover();
    });
    const closeBtn = el(doc, 'button', 'of-btn of-btn-xs of-btn-gold', tr('office.pop.theater_close'));
    closeBtn.type = 'button';
    closeBtn.dataset.action = 'close-theater';
    closeBtn.addEventListener('click', () => {
      closeTheaterLightbox();
    });
    headActs.append(cfgBtn, closeBtn);
    head.append(titleWrap, headActs);

    const stage = el(doc, 'div', 'office-yt-lightbox-stage');
    theaterIframeEl = doc.createElement('iframe');
    theaterIframeEl.className = 'office-yt-lightbox-iframe';
    theaterIframeEl.setAttribute('allow', 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture');
    theaterIframeEl.setAttribute('allowfullscreen', '');
    theaterIframeEl.referrerPolicy = 'strict-origin-when-cross-origin';
    theaterIframeEl.title = tr('office.pop.theater_iframe_title');
    mountedTheaterEmbedSrc = embedSrc;
    theaterIframeEl.src = embedSrc;
    stage.append(theaterIframeEl);

    card.append(head, stage);
    tvLightboxEl.append(card);
  }

  function renderTvPopover() {
    if (!tvPopoverOpen) return;
    tvPopEl.replaceChildren();

    const cur = getActiveLoungeTv();
    const isLive = Boolean(cur.enabled && cur.video_id);

    const head = el(doc, 'div', 'of-pop-head');
    const headTitle = el(doc, 'span', 'of-pop-title-inline');
    headTitle.append(
      makeIcon(doc, 'tv', 14),
      el(doc, 'strong', null, tr('office.pop.tv_iframe_title')),
      el(doc, 'span', 'of-pill ' + (isLive ? 'is-work' : 'is-idle'), isLive ? tr('office.pop.tv_playing') : tr('office.pop.tv_standby')),
    );
    const closeBtn = el(doc, 'button', 'of-icon-btn');
    closeBtn.type = 'button';
    closeBtn.dataset.action = 'close-tv';
    closeBtn.setAttribute('aria-label', tr('office.pop.tv_close'));
    closeBtn.append(makeIcon(doc, 'close', 13));
    closeBtn.addEventListener('click', () => {
      closeTvPopover({ revert: true });
      syncOverlayVisibility();
    });
    head.append(headTitle, closeBtn);

    const form = el(doc, 'form', 'of-tv-form');
    form.noValidate = true;

    const fields = el(doc, 'div', 'of-tv-fields');

    // URL / Video ID Input
    const urlField = el(doc, 'div', 'of-field');
    const urlHead = el(doc, 'div', 'of-sign-field-head');
    const urlLabel = el(doc, 'label', 'of-field-label', tr('office.pop.tv_url_lbl'));
    urlLabel.htmlFor = 'of-tv-url';
    const clearUrlBtn = el(doc, 'button', 'of-tv-clear-link', tr('studio.roster.clear'));
    clearUrlBtn.type = 'button';
    urlHead.append(urlLabel, clearUrlBtn);

    const urlInp = el(doc, 'input', 'of-input of-sign-input');
    urlInp.id = 'of-tv-url';
    urlInp.name = 'url';
    urlInp.type = 'text';
    urlInp.autocomplete = 'off';
    urlInp.spellcheck = false;
    urlInp.maxLength = 512;
    urlInp.placeholder = tr('office.pop.tv_url_ph', { example: 'https://youtu.be/jfKfPfyJRdk', id: 'jfKfPfyJRdk' });
    urlInp.dataset.tvField = 'url';
    urlInp.value = state.loungeTvDraft.url || state.loungeTvDraft.video_id || '';

    const parsedMeta = el(doc, 'div', 'of-tv-parsed-meta', '');
    urlField.append(urlHead, urlInp, parsedMeta);

    // Switches: Enabled & Muted
    const togglesRow = el(doc, 'div', 'of-tv-toggles');

    const enableToggleBtn = el(doc, 'button', 'of-btn of-btn-xs of-tv-toggle');
    enableToggleBtn.type = 'button';
    enableToggleBtn.dataset.tvField = 'enabled';

    const muteToggleBtn = el(doc, 'button', 'of-btn of-btn-xs of-tv-toggle');
    muteToggleBtn.type = 'button';
    muteToggleBtn.dataset.tvField = 'muted';

    togglesRow.append(enableToggleBtn, muteToggleBtn);

    const errEl = el(doc, 'p', 'of-sign-error', '');
    errEl.setAttribute('role', 'alert');
    errEl.hidden = true;

    const privacyNote = el(
      doc,
      'p',
      'of-tv-privacy-note',
      tr('office.pop.tv_privacy'),
    );

    fields.append(urlField, togglesRow, errEl, privacyNote);

    const foot = el(doc, 'div', 'of-pop-foot of-tv-foot');
    const offBtn = el(doc, 'button', 'of-btn of-btn-xs', tr('office.pop.tv_off_btn'));
    offBtn.type = 'button';
    offBtn.dataset.action = 'disable-tv';

    const footRight = el(doc, 'div', 'of-tv-foot-right');
    const theaterBtn = el(doc, 'button', 'of-btn of-btn-xs', tr('office.pop.tv_theater_btn'));
    theaterBtn.type = 'button';
    theaterBtn.dataset.action = 'open-theater';

    const saveBtn = el(doc, 'button', 'of-btn of-btn-gold', tr('office.pop.tv_apply_btn'));
    saveBtn.type = 'submit';
    saveBtn.dataset.action = 'save-tv';

    footRight.append(theaterBtn, saveBtn);
    foot.append(offBtn, footRight);

    function syncTvControls(showErr = false) {
      const parsed = parseYouTubeTargetClient(urlInp.value);
      enableToggleBtn.textContent = state.loungeTvDraft.enabled ? tr('office.pop.tv_enable_on') : tr('office.pop.tv_enable_off');
      enableToggleBtn.setAttribute('aria-pressed', String(Boolean(state.loungeTvDraft.enabled)));
      muteToggleBtn.textContent = state.loungeTvDraft.muted ? tr('office.pop.tv_mute_on') : tr('office.pop.tv_mute_off');
      muteToggleBtn.setAttribute('aria-pressed', String(Boolean(state.loungeTvDraft.muted)));

      if (!parsed.ok) {
        parsedMeta.textContent = '';
        parsedMeta.hidden = true;
        if (showErr || !errEl.hidden) {
          errEl.textContent = parsed.error;
          errEl.hidden = false;
        }
      } else {
        errEl.hidden = true;
        if (parsed.videoId) {
          parsedMeta.textContent = parsed.playlistId
            ? tr('office.pop.tv_parsed_pl', { vid: parsed.videoId, pl: parsed.playlistId.slice(0, 14) })
            : tr('office.pop.tv_parsed', { vid: parsed.videoId });
          parsedMeta.hidden = false;
        } else {
          parsedMeta.textContent = tr('office.pop.tv_empty_meta');
          parsedMeta.hidden = false;
        }
      }

      const activeVid = (parsed.ok && parsed.videoId) || cur.video_id;
      theaterBtn.disabled = !activeVid;
      clearUrlBtn.hidden = !urlInp.value.trim();
    }

    urlInp.addEventListener('input', () => {
      state.loungeTvDraft.url = urlInp.value;
      const parsed = parseYouTubeTargetClient(urlInp.value);
      if (parsed.ok && parsed.videoId && !state.loungeTvDraft.enabled) {
        state.loungeTvDraft.enabled = true;
      }
      syncTvControls(false);
    });

    clearUrlBtn.addEventListener('click', () => {
      urlInp.value = '';
      state.loungeTvDraft.url = '';
      state.loungeTvDraft.video_id = '';
      state.loungeTvDraft.playlist_id = '';
      state.loungeTvDraft.enabled = false;
      errEl.hidden = true;
      syncTvControls(false);
      urlInp.focus();
    });

    enableToggleBtn.addEventListener('click', () => {
      state.loungeTvDraft.enabled = !state.loungeTvDraft.enabled;
      syncTvControls(false);
    });

    muteToggleBtn.addEventListener('click', () => {
      state.loungeTvDraft.muted = !state.loungeTvDraft.muted;
      syncTvControls(false);
    });

    offBtn.addEventListener('click', async () => {
      offBtn.disabled = true;
      await disableLoungeTvPlayback();
      if (offBtn.isConnected) offBtn.disabled = false;
      tvPopoverOpen = false;
      syncOverlayVisibility();
    });

    async function applyTvDraft({ openTheaterAfter = false } = {}) {
      const parsed = parseYouTubeTargetClient(urlInp.value);
      if (!parsed.ok) {
        errEl.textContent = parsed.error;
        errEl.hidden = false;
        urlInp.focus();
        return;
      }
      if (openTheaterAfter && !parsed.videoId) {
        errEl.textContent = tr('office.pop.tv_need_url');
        errEl.hidden = false;
        urlInp.focus();
        return;
      }
      errEl.hidden = true;
      saveBtn.disabled = true;
      theaterBtn.disabled = true;

      const payload = {
        url: parsed.canonicalUrl,
        enabled: parsed.videoId ? Boolean(openTheaterAfter ? true : state.loungeTvDraft.enabled) : false,
        muted: Boolean(state.loungeTvDraft.muted),
      };
      const prevTv = { ...state.prefs.lounge_tv };
      const res = await persistPrefs({ lounge_tv: payload });
      if (saveBtn.isConnected) saveBtn.disabled = false;
      if (theaterBtn.isConnected) theaterBtn.disabled = false;

      if (typeof state.handlers.onSavePrefs === 'function' && !res) {
        state.prefs.lounge_tv = prevTv;
        return;
      }
      state.prefs.lounge_tv = normalizeLoungeTvPrefs(res?.lounge_tv || {
        ...payload,
        video_id: parsed.videoId,
        playlist_id: parsed.playlistId,
      });
      state.loungeTvDraft = { ...state.prefs.lounge_tv };
      tvPopoverOpen = false;
      if (openTheaterAfter) {
        openTheaterLightbox(state.prefs.lounge_tv);
      } else {
        syncOverlayVisibility();
        syncLoungeTvOverlay(true);
      }
      if (state.handlers.onNotice) {
        state.handlers.onNotice(
          state.prefs.lounge_tv.enabled && state.prefs.lounge_tv.video_id
            ? tr('office.pop.tv_started', { vid: state.prefs.lounge_tv.video_id })
            : tr('office.pop.tv_saved'),
        );
      }
    }

    theaterBtn.addEventListener('click', async () => {
      const parsed = parseYouTubeTargetClient(urlInp.value);
      if (parsed.ok && parsed.videoId) {
        if (parsed.videoId === cur.video_id && parsed.playlistId === cur.playlist_id && cur.muted === state.loungeTvDraft.muted && cur.enabled) {
          openTheaterLightbox(cur);
        } else {
          await applyTvDraft({ openTheaterAfter: true });
        }
      } else if (cur.video_id) {
        openTheaterLightbox(cur);
      }
    });

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      await applyTvDraft({ openTheaterAfter: false });
    });

    syncTvControls(false);
    form.append(fields, foot);
    tvPopEl.append(head, form);
  }

  // ---------------- Audio Popover

  function renderAudioPopover() {
    if (!state.audioPopoverOpen) return;
    audioPopEl.replaceChildren();

    const head = el(doc, 'div', 'of-pop-head');
    head.append(el(doc, 'strong', null, tr('office.pop.audio_title')));
    const closeBtn = el(doc, 'button', 'of-icon-btn');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', tr('office.pop.audio_close'));
    closeBtn.append(makeIcon(doc, 'close', 13));
    closeBtn.addEventListener('click', () => {
      state.audioPopoverOpen = false;
      syncOverlayVisibility();
    });
    head.append(closeBtn);

    const body = el(doc, 'div', 'of-audio-body');

    const saveAudioState = () => {
      audio.setConfig({
        sfxEnabled: state.prefs.audio.sfx_enabled,
        bgmEnabled: state.prefs.audio.bgm_enabled,
        sfxVolume: state.prefs.audio.sfx_volume,
        bgmVolume: state.prefs.audio.bgm_volume,
      });
      audio.unlock();
      updateTopHudStates();
      persistPrefs({ audio: { ...state.prefs.audio } });
    };

    // SFX Toggle + Slider
    const sfxRow = el(doc, 'div', 'of-audio-row');
    const sfxToggle = el(doc, 'button', 'of-btn of-btn-xs', state.prefs.audio.sfx_enabled ? tr('office.pop.sfx_on') : tr('office.pop.sfx_off'));
    sfxToggle.type = 'button';
    sfxToggle.dataset.control = 'sfx-toggle';
    sfxToggle.setAttribute('aria-pressed', String(state.prefs.audio.sfx_enabled));
    sfxToggle.addEventListener('click', () => {
      state.prefs.audio.sfx_enabled = !state.prefs.audio.sfx_enabled;
      saveAudioState();
      if (state.prefs.audio.sfx_enabled) audio.playSfx('chime');
      renderAudioPopover();
    });

    const testBtn = el(doc, 'button', 'of-btn of-btn-xs', tr('office.pop.sfx_test'));
    testBtn.type = 'button';
    testBtn.addEventListener('click', () => {
      audio.unlock();
      const prev = audio.getConfig().sfxEnabled;
      if (!prev) audio.setConfig({ sfxEnabled: true });
      audio.playSfx('deploy');
      if (!prev) audio.setConfig({ sfxEnabled: false });
    });
    sfxRow.append(sfxToggle, testBtn);

    const sfxSlider = el(doc, 'input', 'of-slider');
    sfxSlider.type = 'range';
    sfxSlider.min = '0';
    sfxSlider.max = '100';
    sfxSlider.value = String(Math.round(state.prefs.audio.sfx_volume * 100));
    sfxSlider.setAttribute('aria-label', tr('office.pop.sfx_vol_aria'));
    sfxSlider.addEventListener('input', () => {
      state.prefs.audio.sfx_volume = Number(sfxSlider.value) / 100;
      audio.setConfig({ sfxVolume: state.prefs.audio.sfx_volume });
    });
    sfxSlider.addEventListener('change', saveAudioState);

    // BGM Toggle + Slider
    const bgmRow = el(doc, 'div', 'of-audio-row');
    const bgmToggle = el(doc, 'button', 'of-btn of-btn-xs', state.prefs.audio.bgm_enabled ? tr('office.pop.bgm_on') : tr('office.pop.bgm_off'));
    bgmToggle.type = 'button';
    bgmToggle.dataset.control = 'bgm-toggle';
    bgmToggle.setAttribute('aria-pressed', String(state.prefs.audio.bgm_enabled));
    bgmToggle.addEventListener('click', () => {
      state.prefs.audio.bgm_enabled = !state.prefs.audio.bgm_enabled;
      saveAudioState();
      renderAudioPopover();
    });
    bgmRow.append(bgmToggle, el(doc, 'span', 'of-muted', tr('office.pop.bgm_note')));

    const bgmSlider = el(doc, 'input', 'of-slider');
    bgmSlider.type = 'range';
    bgmSlider.min = '0';
    bgmSlider.max = '100';
    bgmSlider.value = String(Math.round(state.prefs.audio.bgm_volume * 100));
    bgmSlider.setAttribute('aria-label', tr('office.pop.bgm_vol_aria'));
    bgmSlider.addEventListener('input', () => {
      state.prefs.audio.bgm_volume = Number(bgmSlider.value) / 100;
      audio.setConfig({ bgmVolume: state.prefs.audio.bgm_volume });
    });
    bgmSlider.addEventListener('change', saveAudioState);

    body.append(sfxRow, sfxSlider, bgmRow, bgmSlider);
    audioPopEl.append(head, body);
  }

  // ---------------- Divergence meter (worldline detector) modal

  function closeDivergenceMeter() {
    divergenceOpen = false;
  }

  // Opened by a click on the side-table clock or by E from the floor in front of it
  function openDivergenceMeter() {
    if (divergenceOpen) return;
    closeCustomizerPopover({ revert: true });
    closeSignPopover({ revert: true });
    closeTvPopover({ revert: true });
    closeTheaterLightbox();
    state.audioPopoverOpen = false;
    state.scenePopoverOpen = false;
    state.bossHudOpen = false;
    audio.playSfx('chime');
    divergenceOpen = true;
    if (!divergenceDom) divergenceDom = buildDivergenceDom();
    divergencePaintKey = '';
    divergenceTextKey = '';
    tickDivergenceMeter();
    syncOverlayVisibility();
    if (typeof divergenceDom.card.focus === 'function') divergenceDom.card.focus({ preventScroll: true });
  }

  function divergenceStill() {
    try {
      if (!divergenceMotionQuery && win.matchMedia) divergenceMotionQuery = win.matchMedia('(prefers-reduced-motion: reduce)');
      return Boolean(divergenceMotionQuery && divergenceMotionQuery.matches);
    } catch {
      return false;
    }
  }

  // A new observation: the tubes tumble for ~0.85s and lock onto it (at once under reduced motion)
  function observeDivergence(reading) {
    divergenceObserved = reading;
    divergenceRollStartMs = divergenceStill() ? -1 : performance.now();
    divergenceRollText = '';
  }

  function setDivergenceMode(mode) {
    if (mode === divergenceMode) return;
    divergenceMode = mode;
    if (mode === 'worldline') observeDivergence(sampleDivergenceReading());
    tickDivergenceMeter();
  }

  // Once per frame from the view's loop: keeps the reading current (the world clock on the side table shows it too)
  // and, while the modal is open, repaints only what changed.
  function tickDivergenceMeter() {
    const still = divergenceStill();
    const now = new Date();
    let reading = formatDivergenceTime(now);
    let rolling = false;
    if (divergenceMode === 'worldline' && divergenceObserved) {
      const nowMs = performance.now();
      const elapsed = divergenceRollStartMs < 0 ? DIVERGENCE_ROLL_MS : nowMs - divergenceRollStartMs;
      if (elapsed >= DIVERGENCE_ROLL_MS) {
        divergenceRollStartMs = -1;
        reading = divergenceObserved;
      } else {
        // The tumble steps every 58ms, not every frame
        if (!divergenceRollText || nowMs - divergenceRollStepMs >= DM_ROLL_STEP_MS) {
          divergenceRollText = resolveDivergenceRoll(divergenceObserved, elapsed);
          divergenceRollStepMs = nowMs;
        }
        reading = divergenceRollText;
        rolling = true;
      }
    }
    if (reading !== divergenceMeter.reading || divergenceMode !== divergenceMeter.mode || still !== divergenceMeter.still) {
      divergenceMeter = Object.freeze({ mode: divergenceMode, reading, still });
    }
    if (!divergenceOpen || !divergenceDom) return;

    const verdict = divergenceMode === 'worldline' && !rolling ? rateDivergence(reading) : null;
    const gate = Boolean(verdict && verdict.isTargetMatch);
    // The filament glow breathes in twelve steps a second; a still meter repaints only when a digit changes
    const breathStep = still ? 0 : Math.floor(performance.now() / 83) % 48;
    const paintKey = `${reading}|${gate}|${breathStep}`;
    if (paintKey !== divergencePaintKey) {
      divergencePaintKey = paintKey;
      const breath = still ? 1 : 0.9 + 0.1 * Math.sin((breathStep / 48) * Math.PI * 2);
      paintDivergenceTubes(divergenceDom.canvas, reading, { gate, breath });
    }
    const textKey = `${divergenceMode}|${reading}|${rolling}`;
    if (textKey !== divergenceTextKey) {
      divergenceTextKey = textKey;
      syncDivergenceText(now, reading, rolling, verdict);
    }
  }

  function buildDivergenceDom() {
    const card = el(doc, 'div', 'of-dm-card');
    card.tabIndex = -1; // takes focus on open, so Tab starts inside the modal
    const head = el(doc, 'div', 'of-dm-head');
    const kicker = el(doc, 'span', 'of-dm-kicker', tr('office.dm.kicker.time'));
    const closeBtn = el(doc, 'button', 'of-dm-close');
    closeBtn.type = 'button';
    closeBtn.dataset.action = 'close-divergence';
    closeBtn.setAttribute('aria-label', tr('office.dm.close_aria'));
    closeBtn.append(makeIcon(doc, 'close', 13));
    closeBtn.addEventListener('click', () => {
      closeDivergenceMeter();
      syncOverlayVisibility();
    });
    head.append(el(doc, 'strong', 'of-dm-brand', getLang() === 'en' ? `STUDIO // ${tr('office.render.dm_tag')}` : 'STUDIO // 輝光管時鐘'), kicker, closeBtn);

    const tabRow = el(doc, 'div', 'of-dm-tabs');
    tabRow.setAttribute('role', 'tablist');
    tabRow.setAttribute('aria-label', tr('office.dm.mode_aria'));
    const tabs = {};
    for (const mode of ['time', 'worldline']) {
      const label = tr(`office.dm.mode.${mode}`, null, DM_MODE_LABELS[mode]);
      const tab = el(doc, 'button', 'of-dm-tab', label);
      tab.type = 'button';
      tab.dataset.dmMode = mode;
      tab.setAttribute('role', 'tab');
      tab.addEventListener('click', () => setDivergenceMode(mode));
      tabs[mode] = tab;
      tabRow.append(tab);
    }

    const stage = el(doc, 'div', 'of-dm-stage');
    const canvas = el(doc, 'canvas', 'of-dm-canvas');
    canvas.setAttribute('role', 'img');
    stage.append(canvas);

    const cell = (key, label) => {
      const box = el(doc, 'div', 'of-dm-cell');
      box.dataset.dmCell = key;
      const value = el(doc, 'span', 'of-dm-value');
      box.append(el(doc, 'span', 'of-dm-label', label), value);
      return { box, value };
    };
    const cells = {
      date: cell('date', tr('office.dm.cell.date')),
      clock: cell('clock', tr('office.dm.cell.clock')),
      reading: cell('reading', tr('office.dm.cell.reading')),
      target: cell('target', tr('office.dm.cell.target')),
      error: cell('error', tr('office.dm.cell.error')),
      score: cell('score', tr('office.dm.cell.score')),
    };
    const readout = el(doc, 'div', 'of-dm-readout');
    readout.append(...Object.values(cells).map((c) => c.box));
    cells.target.value.textContent = DIVERGENCE_TARGET;

    const verdictBox = el(doc, 'div', 'of-dm-verdict');
    const verdictLabel = el(doc, 'span', 'of-dm-grade');
    const verdictTitle = el(doc, 'strong', 'of-dm-verdict-title');
    const verdictCopy = el(doc, 'p', 'of-dm-verdict-copy');
    const verdictText = el(doc, 'div', 'of-dm-verdict-text');
    verdictText.append(verdictTitle, verdictCopy);
    verdictBox.append(verdictLabel, verdictText);

    const actions = el(doc, 'div', 'of-dm-actions');
    const rescanBtn = el(doc, 'button', 'of-dm-btn', tr('office.dm.rescan', null, '重新校準訊號'));
    rescanBtn.type = 'button';
    rescanBtn.dataset.action = 'divergence-rescan';
    rescanBtn.addEventListener('click', () => {
      observeDivergence(sampleDivergenceReading());
      tickDivergenceMeter();
    });
    const gateBtn = el(doc, 'button', 'of-dm-btn of-dm-btn-gate', tr('office.dm.gate', { target: DIVERGENCE_TARGET }, `對齊基準 ${DIVERGENCE_TARGET}`));
    gateBtn.type = 'button';
    gateBtn.dataset.action = 'divergence-gate';
    gateBtn.title = tr('office.dm.gate_title');
    gateBtn.addEventListener('click', () => {
      observeDivergence(DIVERGENCE_TARGET);
      tickDivergenceMeter();
    });
    actions.append(rescanBtn, gateBtn);

    card.append(head, tabRow, stage, readout, verdictBox, actions);
    divergencePopEl.replaceChildren(card);
    return { card, kicker, tabs, canvas, cells, verdictBox, verdictLabel, verdictTitle, verdictCopy, rescanBtn, gateBtn };
  }

  function syncDivergenceText(now, reading, rolling, verdict) {
    const dom = divergenceDom;
    const isTime = divergenceMode === 'time';
    dom.card.dataset.mode = divergenceMode;
    dom.card.dataset.reading = reading;
    dom.card.dataset.rolling = String(rolling);
    dom.card.dataset.gate = String(Boolean(verdict && verdict.isTargetMatch));
    dom.kicker.textContent = tr(`office.dm.kicker.${divergenceMode}`, null, DM_KICKERS[divergenceMode]);
    dom.canvas.setAttribute('aria-label', isTime ? tr('office.dm.canvas_time', { reading }) : tr('office.dm.canvas_wl', { reading }));
    for (const mode of ['time', 'worldline']) {
      dom.tabs[mode].setAttribute('aria-selected', String(mode === divergenceMode));
    }
    for (const key of ['date', 'clock']) dom.cells[key].box.hidden = !isTime;
    for (const key of ['reading', 'target', 'error', 'score']) dom.cells[key].box.hidden = isTime;
    dom.verdictBox.hidden = isTime;
    dom.rescanBtn.hidden = isTime;
    dom.gateBtn.hidden = isTime;
    if (isTime) {
      let dateText = `${now.getFullYear()}.${String(now.getMonth() + 1).padStart(2, '0')}.${String(now.getDate()).padStart(2, '0')}`;
      try {
        dateText = new Intl.DateTimeFormat(getLang() === 'en' ? 'en-US' : 'zh-TW', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' }).format(now);
      } catch { /* keep the numeric date */ }
      dom.cells.date.value.textContent = dateText;
      dom.cells.clock.value.textContent = `${reading.slice(2, 4)}:${reading.slice(4, 6)}:${reading.slice(6, 8)} LOCAL`;
      return;
    }
    dom.cells.reading.value.textContent = rolling ? tr('office.dm.rolling') : reading;
    dom.cells.error.value.textContent = verdict ? verdict.distance.toFixed(6) : '—';
    dom.cells.score.value.textContent = verdict ? `${verdict.score} / 100` : '—';
    dom.verdictLabel.textContent = verdict ? verdict.label : tr('office.dm.rolling_short');
    dom.verdictTitle.textContent = verdict ? verdict.title : tr('office.dm.rolling_title');
    dom.verdictCopy.textContent = verdict
      ? verdict.copy
      : tr('office.dm.rolling_copy', { target: DIVERGENCE_TARGET });
  }

  // Eight IN-14 style Nixie tubes on a dark metal base with an amber perfboard, drawn in canvas so the glow can be
  // soft while the DOM shell around it stays hard-edged. `chars` is the 8-character reading (digit / point per tube).
  function paintDivergenceTubes(canvas, chars, { gate = false, breath = 1 } = {}) {
    const dpr = Math.min(2, Number(win.devicePixelRatio) || 1);
    if (canvas.width !== Math.round(DM_W * dpr) || canvas.height !== Math.round(DM_H * dpr)) {
      canvas.width = Math.round(DM_W * dpr);
      canvas.height = Math.round(DM_H * dpr);
    }
    const g = canvas.getContext && canvas.getContext('2d');
    if (!g || typeof g.createLinearGradient !== 'function') return;
    const core = gate ? '#fffdf5' : '#ffe0b5';
    const inner = gate ? '#ffe9c4' : '#ff7418';
    const outer = gate ? '#ffc072' : '#ec4307';
    const glowRgb = gate ? '255, 214, 150' : '255, 116, 24';
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.globalAlpha = 1;
    g.shadowBlur = 0;
    g.fillStyle = '#070807';
    g.fillRect(0, 0, DM_W, DM_H);

    // Warm air around the lit tubes
    const air = g.createRadialGradient(DM_W / 2, 96, 20, DM_W / 2, 96, 330);
    air.addColorStop(0, `rgba(${glowRgb}, ${(0.17 * breath).toFixed(3)})`);
    air.addColorStop(1, `rgba(${glowRgb}, 0)`);
    g.fillStyle = air;
    g.fillRect(0, 0, DM_W, DM_H);

    // Deep metal base, bevelled top edge, amber perfboard deck with its hole grid
    const baseGrad = g.createLinearGradient(0, 152, 0, 200);
    baseGrad.addColorStop(0, '#343632');
    baseGrad.addColorStop(0.5, '#20211e');
    baseGrad.addColorStop(1, '#0b0c0b');
    g.fillStyle = baseGrad;
    g.fillRect(20, 152, DM_W - 40, 48);
    g.fillStyle = '#555751';
    g.fillRect(20, 152, DM_W - 40, 1);
    g.fillStyle = '#060706';
    g.fillRect(20, 198, DM_W - 40, 2);
    const deck = g.createLinearGradient(0, 138, 0, 154);
    deck.addColorStop(0, '#8a5a24');
    deck.addColorStop(1, '#4f2f12');
    g.fillStyle = deck;
    g.fillRect(28, 138, DM_W - 56, 15);
    g.fillStyle = 'rgba(20, 10, 4, 0.62)';
    for (let hx = 34; hx < DM_W - 32; hx += 8) {
      g.fillRect(hx, 142, 2, 2);
      g.fillRect(hx + 4, 148, 2, 2);
    }
    g.fillStyle = `rgba(${glowRgb}, ${(0.16 * breath).toFixed(3)})`;
    g.fillRect(28, 138, DM_W - 56, 15);
    g.font = '600 9px ui-monospace, SFMono-Regular, Menlo, monospace';
    g.textAlign = 'left';
    g.textBaseline = 'middle';
    g.fillStyle = '#77766f';
    g.fillText('NIXIE CHRONOMETER', 34, 178);
    g.textAlign = 'right';
    g.fillText('STUDIO // IN-14 x 8', DM_W - 34, 178);

    const x0 = (DM_W - (DM_TUBE_W * 8 + DM_TUBE_GAP * 7)) / 2;
    const r = DM_TUBE_W / 2;
    for (let i = 0; i < 8; i += 1) {
      const x = x0 + i * (DM_TUBE_W + DM_TUBE_GAP);
      const cx = x + r;
      const ch = chars[i] || ' ';
      const tubePath = () => {
        g.beginPath();
        g.moveTo(x, DM_TUBE_BOTTOM);
        g.lineTo(x, DM_TUBE_TOP + r);
        g.arc(cx, DM_TUBE_TOP + r, r, Math.PI, 0);
        g.lineTo(x + DM_TUBE_W, DM_TUBE_BOTTOM);
        g.closePath();
      };
      // Socket collar and the bounce of the tube's light on the deck
      g.fillStyle = '#282a26';
      g.fillRect(x - 3, DM_TUBE_BOTTOM - 2, DM_TUBE_W + 6, 10);
      g.fillStyle = '#666861';
      g.fillRect(x - 3, DM_TUBE_BOTTOM - 2, DM_TUBE_W + 6, 1);
      const bounce = g.createRadialGradient(cx, DM_TUBE_BOTTOM + 8, 2, cx, DM_TUBE_BOTTOM + 8, 34);
      bounce.addColorStop(0, `rgba(${glowRgb}, ${(0.3 * breath).toFixed(3)})`);
      bounce.addColorStop(1, `rgba(${glowRgb}, 0)`);
      g.fillStyle = bounce;
      g.fillRect(cx - 34, DM_TUBE_BOTTOM - 4, 68, 30);

      g.save();
      tubePath();
      g.clip();
      // Smoked glass, lit from inside
      const glass = g.createLinearGradient(x, 0, x + DM_TUBE_W, 0);
      glass.addColorStop(0, 'rgba(120, 104, 86, 0.5)');
      glass.addColorStop(0.2, 'rgba(34, 22, 14, 0.72)');
      glass.addColorStop(0.8, 'rgba(34, 22, 14, 0.72)');
      glass.addColorStop(1, 'rgba(96, 82, 68, 0.5)');
      g.fillStyle = glass;
      g.fillRect(x, DM_TUBE_TOP, DM_TUBE_W, DM_TUBE_BOTTOM - DM_TUBE_TOP);
      const lit = g.createRadialGradient(cx, 88, 4, cx, 88, 62);
      lit.addColorStop(0, `rgba(${glowRgb}, ${(0.34 * breath).toFixed(3)})`);
      lit.addColorStop(1, `rgba(${glowRgb}, 0)`);
      g.fillStyle = lit;
      g.fillRect(x, DM_TUBE_TOP, DM_TUBE_W, DM_TUBE_BOTTOM - DM_TUBE_TOP);
      // Anode mesh in front of the cathode stack, and the unlit numerals behind the lit one
      g.strokeStyle = 'rgba(255, 196, 140, 0.11)';
      g.lineWidth = 0.6;
      g.beginPath();
      for (let mx = x + 9; mx <= x + DM_TUBE_W - 9; mx += 4) {
        g.moveTo(mx, 44);
        g.lineTo(mx, 132);
      }
      for (let my = 44; my <= 132; my += 4) {
        g.moveTo(x + 9, my);
        g.lineTo(x + DM_TUBE_W - 9, my);
      }
      g.stroke();
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.font = '300 72px "Helvetica Neue", "PingFang TC", Arial, sans-serif';
      g.fillStyle = 'rgba(255, 170, 110, 0.055)';
      g.fillText('8', cx, 90);
      // The lit cathode: wide halo, inner glow, filament core
      if (ch === '.') {
        for (const [blur, color, rad] of [[26, outer, 5], [10, inner, 4.4], [2, core, 3.4]]) {
          g.shadowColor = color;
          g.shadowBlur = blur * breath;
          g.fillStyle = color;
          g.beginPath();
          g.arc(cx + 12, 122, rad, 0, Math.PI * 2);
          g.fill();
        }
      } else if (ch >= '0' && ch <= '9') {
        for (const [blur, color] of [[30, outer], [12, inner], [3, core]]) {
          g.shadowColor = color;
          g.shadowBlur = blur * breath;
          g.fillStyle = color;
          g.fillText(ch, cx, 90);
        }
      }
      g.shadowBlur = 0;
      g.shadowColor = 'transparent';
      // Specular streaks down the glass
      const streak = g.createLinearGradient(x + 5, 0, x + 13, 0);
      streak.addColorStop(0, 'rgba(255, 255, 255, 0)');
      streak.addColorStop(0.5, 'rgba(255, 255, 255, 0.2)');
      streak.addColorStop(1, 'rgba(255, 255, 255, 0)');
      g.fillStyle = streak;
      g.fillRect(x + 5, DM_TUBE_TOP + 16, 8, 104);
      g.fillStyle = 'rgba(255, 255, 255, 0.07)';
      g.fillRect(x + DM_TUBE_W - 9, DM_TUBE_TOP + 26, 2, 84);
      g.restore();

      // Glass edge and the sealed tip
      tubePath();
      g.strokeStyle = 'rgba(222, 216, 200, 0.36)';
      g.lineWidth = 1;
      g.stroke();
      g.fillStyle = 'rgba(222, 216, 200, 0.42)';
      g.fillRect(cx - 1.5, DM_TUBE_TOP - 6, 3, 7);
    }
  }
}
