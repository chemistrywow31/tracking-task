// ---------------- Boss Paper-Doll Customizer Popover, Company Signboard Popover, Lounge TV & Audio Popover
// Office World (?view=office): the settings popovers and the lounge TV wall (world-synced YouTube overlay, its
// control popover, the theater lightbox and the iframe lifecycle), with the rules that open and close them.
// Feature module of office-view.js: createOfficePopovers(ctx) is built once per controller and closes over ctx.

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
} from './office-chrome-defs.js';

export function createOfficePopovers(ctx) {
  const {
    state, doc, win, selectManager, sim, camera, audio, getActiveLoungeTv, persistPrefs, ytScreenEl, ytFrameSlot,
    ytTitleEl, customizerPopEl, signPopEl, tvPopEl, audioPopEl, tvLightboxEl, updateTopHudStates,
    syncOverlayVisibility,
  } = ctx;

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

  // State this module owns and its siblings also use, published on the shared state object
  Object.defineProperties(state, {
    customizerOpen: { get: () => customizerOpen, set: (v) => { customizerOpen = v; } },
    signPopoverOpen: { get: () => signPopoverOpen },
    tvPopoverOpen: { get: () => tvPopoverOpen },
    theaterLightboxOpen: { get: () => theaterLightboxOpen },
    ytIframeEl: { get: () => ytIframeEl },
    theaterIframeEl: { get: () => theaterIframeEl, set: (v) => { theaterIframeEl = v; } },
    mountedTheaterEmbedSrc: { get: () => mountedTheaterEmbedSrc, set: (v) => { mountedTheaterEmbedSrc = v; } },
  });

  // Public surface first: every function below is a hoisted declaration
  return {
    link() {},
    api: {
      closeCustomizerPopover, closeSignPopover, closeTvPopover, closeTheaterLightbox, openSignPopover, openTvPopover,
      openTheaterLightbox, renderCustomizerPopover, unmountWallYouTubeIframe, computeLoungeTvScreenBox,
      syncLoungeTvOverlay, disableLoungeTvPlayback, renderAudioPopover,
    },
  };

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
    head.append(el(doc, 'strong', null, '老闆紙娃娃造型'));
    const closeBtn = el(doc, 'button', 'of-icon-btn');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '關閉造型設定');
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

    const turnBtn = el(doc, 'button', 'of-btn of-btn-xs', '轉身預覽');
    turnBtn.type = 'button';
    turnBtn.addEventListener('click', () => {
      const dirs = ['down', 'right', 'up', 'left'];
      customizerFacing = dirs[(dirs.indexOf(customizerFacing) + 1) % dirs.length];
      renderCustomizerPopover();
    });
    previewRow.append(previewCanvas, turnBtn);

    const fields = el(doc, 'div', 'of-avatar-fields');

    // Special Character / Custom Paper-Doll Selector Grid (6 cards)
    const charSection = el(doc, 'div', 'of-char-section');
    charSection.append(el(doc, 'span', 'of-field-label', '角色選擇（特別角色 / 客製紙娃娃）'));
    const charGrid = el(doc, 'div', 'of-char-grid');
    charGrid.setAttribute('role', 'radiogroup');
    charGrid.setAttribute('aria-label', '老闆角色選擇');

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
      el(doc, 'span', 'of-char-name', '客製紙娃娃'),
      el(doc, 'span', 'of-char-series', 'Custom'),
    );
    customCard.addEventListener('click', () => pickBossChar(''));
    charGrid.append(customCard);

    // Cards 1-5: Special Characters
    for (const sp of SPECIAL_CHARACTERS) {
      const picked = state.bossAvatarDraft.character_id === sp.id;
      const cBtn = el(doc, 'button', 'of-char-card' + (picked ? ' is-picked' : ''));
      cBtn.type = 'button';
      cBtn.dataset.bossCharCard = sp.id;
      cBtn.setAttribute('role', 'radio');
      cBtn.setAttribute('aria-checked', String(picked));
      cBtn.title = `${sp.label} (${sp.series}) · ${sp.subtitle}`;
      const thumbWrap = el(doc, 'div', 'of-char-thumb-wrap');
      const img = el(doc, 'img', 'of-char-thumb');
      img.src = sp.preview;
      img.alt = sp.label;
      img.loading = 'lazy';
      img.decoding = 'async';
      thumbWrap.append(img);
      cBtn.append(
        thumbWrap,
        el(doc, 'span', 'of-char-name', sp.label),
        el(doc, 'span', 'of-char-series', sp.series),
      );
      cBtn.addEventListener('click', () => pickBossChar(sp.id));
      charGrid.append(cBtn);
    }

    charSection.append(charGrid);
    const hasSpecialChar = Boolean(state.bossAvatarDraft.character_id);
    if (hasSpecialChar) {
      const activeSp = getSpecialCharacter(state.bossAvatarDraft.character_id);
      charSection.append(
        el(
          doc,
          'p',
          'of-char-note',
          `目前角色：${activeSp ? `${activeSp.label} (${activeSp.series})` : state.bossAvatarDraft.character_id}；切回「客製紙娃娃」即可調整膚色與服裝。`,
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

    const addSelect = (label, key, list, labelsMap) => {
      const grp = el(doc, 'div', 'of-field');
      grp.append(el(doc, 'span', 'of-field-label', label));
      const sel = createOfficeSelect({
        id: `of-avatar-${key}`,
        name: key,
        ariaLabel: label,
        options: list.map((item) => ({ value: item, label: labelsMap[item] || item })),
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

    addSwatches('膚色', 'skin', SKIN_TONES);
    addSelect('髮型（10 款）', 'hair_style', HAIR_STYLES, HAIR_LABELS);
    addSwatches('髮色', 'hair_color', HAIR_COLORS);
    addSelect('上衣款式', 'top_style', TOP_STYLES, TOP_LABELS);
    addSwatches('上衣顏色', 'top_color', TOP_COLORS);
    addSelect('褲款', 'pants_style', PANTS_STYLES, PANTS_LABELS);
    addSwatches('褲色', 'pants_color', PANTS_COLORS);
    addSelect('鞋款', 'shoe_style', SHOE_STYLES, SHOE_LABELS);
    addSwatches('鞋色', 'shoe_color', SHOE_COLORS);
    addSelect('配件', 'accessory', ACCESSORIES, ACCESSORY_LABELS);
    fields.append(customGroup);

    const foot = el(doc, 'div', 'of-pop-foot');
    const resetBtn = el(doc, 'button', 'of-btn of-btn-xs', '重設預設');
    resetBtn.type = 'button';
    resetBtn.addEventListener('click', () => {
      state.bossAvatarDraft = { ...DEFAULT_BOSS_PREFS };
      sim.setBossAvatar(bossPrefsToAvatarOverrides(state.bossAvatarDraft));
      renderCustomizerPopover();
    });

    const saveBtn = el(doc, 'button', 'of-btn of-btn-gold', '儲存造型');
    saveBtn.type = 'button';
    saveBtn.dataset.action = 'save-avatar';
    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      const payload = normalizeBossPrefs(state.bossAvatarDraft);
      const res = await persistPrefs({ boss_avatar: payload });
      if (saveBtn.isConnected) saveBtn.disabled = false;
      if (res && state.handlers.onNotice) state.handlers.onNotice('已儲存老闆造型設定');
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
    headTitle.append(makeIcon(doc, 'sign', 14), el(doc, 'strong', null, '公司招牌設定'));
    const closeBtn = el(doc, 'button', 'of-icon-btn');
    closeBtn.type = 'button';
    closeBtn.dataset.action = 'close-sign';
    closeBtn.setAttribute('aria-label', '關閉公司招牌設定');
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
    previewWrap.append(previewPlate, el(doc, 'span', 'of-sign-preview-hint', '即時同步至屋頂天際線看板'));

    const form = el(doc, 'form', 'of-sign-form');
    form.noValidate = true;

    const fields = el(doc, 'div', 'of-sign-fields');

    // Field 1: 公司名稱 (required, maxlength 28)
    const nameField = el(doc, 'div', 'of-field');
    const nameHead = el(doc, 'div', 'of-sign-field-head');
    const nameLabel = el(doc, 'label', 'of-field-label', '公司名稱');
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
    nameInp.placeholder = `例如：${DEFAULT_COMPANY_SIGN.name}`;
    nameInp.dataset.signField = 'name';
    nameInp.value = state.companySignDraft.name;
    nameField.append(nameHead, nameInp);

    // Field 2: 副標小字 (optional, maxlength 36)
    const subField = el(doc, 'div', 'of-field');
    const subHead = el(doc, 'div', 'of-sign-field-head');
    const subLabel = el(doc, 'label', 'of-field-label', '副標小字');
    subLabel.htmlFor = 'of-sign-subtitle';
    const subCounter = el(doc, 'span', 'of-sign-counter', '');
    subHead.append(subLabel, subCounter);

    const subInp = el(doc, 'input', 'of-input of-sign-input');
    subInp.id = 'of-sign-subtitle';
    subInp.name = 'subtitle';
    subInp.type = 'text';
    subInp.maxLength = 36;
    subInp.autocomplete = 'off';
    subInp.placeholder = `選填，例如：${DEFAULT_COMPANY_SIGN.subtitle}`;
    subInp.dataset.signField = 'subtitle';
    subInp.value = state.companySignDraft.subtitle;
    subField.append(subHead, subInp);

    // Field 3: 招牌風格 (custom createOfficeSelect)
    const styleField = el(doc, 'div', 'of-field');
    styleField.append(el(doc, 'span', 'of-field-label', '招牌風格'));
    const styleSel = createOfficeSelect({
      id: 'of-sign-style',
      name: 'style',
      ariaLabel: '招牌風格',
      options: SIGN_STYLES.map((st) => ({ value: st, label: SIGN_STYLE_LABELS[st] || st })),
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
    colorHead.append(el(doc, 'span', 'of-field-label', '霓虹／主題色票'), colorTag);
    const swatchRow = el(doc, 'div', 'of-swatch-row of-sign-swatches');
    const swatchBtns = [];
    for (const item of SIGN_COLORS) {
      const sw = el(doc, 'button', 'of-swatch of-sign-swatch');
      sw.type = 'button';
      sw.style.backgroundColor = item.hex;
      sw.dataset.signField = 'color';
      sw.dataset.signVal = item.hex;
      sw.title = `${item.label} (${item.hex})`;
      sw.setAttribute('aria-label', `招牌色票 ${item.label} ${item.hex}`);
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
    const resetBtn = el(doc, 'button', 'of-btn of-btn-xs', '重設預設');
    resetBtn.type = 'button';
    resetBtn.dataset.action = 'reset-sign';

    const saveBtn = el(doc, 'button', 'of-btn of-btn-gold', '儲存招牌');
    saveBtn.type = 'submit';
    saveBtn.dataset.action = 'save-sign';
    foot.append(resetBtn, saveBtn);

    function validateDraft() {
      const trimmedName = String(state.companySignDraft.name || '').trim();
      const trimmedSub = String(state.companySignDraft.subtitle || '').trim();
      if (!trimmedName) return '公司名稱不可為空白';
      if (trimmedName.length > 28) return '公司名稱最多 28 字';
      if (trimmedSub.length > 36) return '副標小字最多 36 字';
      if (SIGN_PATHLIKE_RE.test(trimmedName) || SIGN_PATHLIKE_RE.test(trimmedSub)) {
        return '招牌文字不可含路徑字元（/、\\、..）';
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
      if (state.handlers.onNotice) state.handlers.onNotice('已更新公司招牌設定');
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
      ytIframeEl.title = '休息室 YouTube 電視牆';
      ytFrameSlot.replaceChildren(ytIframeEl);
    }
    if (mountedWallEmbedSrc !== embedSrc) {
      mountedWallEmbedSrc = embedSrc;
      ytIframeEl.src = embedSrc;
    }
    const ytLabel = tv.playlist_id ? `YouTube · ${tv.video_id} (清單)` : `YouTube · ${tv.video_id}`;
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
    if (state.handlers.onNotice) state.handlers.onNotice('電視牆已切換為 Lo-Fi 待機畫面');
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
      el(doc, 'strong', null, '休息室劇院模式'),
      el(doc, 'span', 'of-chip', tv.video_id),
    );
    if (tv.playlist_id) {
      titleWrap.append(el(doc, 'span', 'of-chip is-work', '播放清單'));
    }

    const headActs = el(doc, 'div', 'office-yt-lightbox-acts');
    const cfgBtn = el(doc, 'button', 'of-btn of-btn-xs', '換片設定');
    cfgBtn.type = 'button';
    cfgBtn.addEventListener('click', () => {
      openTvPopover();
    });
    const closeBtn = el(doc, 'button', 'of-btn of-btn-xs of-btn-gold', '關閉劇院 (Esc)');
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
    theaterIframeEl.title = '休息室 YouTube 劇院模式';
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
      el(doc, 'strong', null, '休息室 YouTube 電視牆'),
      el(doc, 'span', 'of-pill ' + (isLive ? 'is-work' : 'is-idle'), isLive ? '播放中' : '待機中'),
    );
    const closeBtn = el(doc, 'button', 'of-icon-btn');
    closeBtn.type = 'button';
    closeBtn.dataset.action = 'close-tv';
    closeBtn.setAttribute('aria-label', '關閉電視牆設定');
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
    const urlLabel = el(doc, 'label', 'of-field-label', 'YouTube 網址 / 直播 / Shorts / 11 碼 ID');
    urlLabel.htmlFor = 'of-tv-url';
    const clearUrlBtn = el(doc, 'button', 'of-tv-clear-link', '清除');
    clearUrlBtn.type = 'button';
    urlHead.append(urlLabel, clearUrlBtn);

    const urlInp = el(doc, 'input', 'of-input of-sign-input');
    urlInp.id = 'of-tv-url';
    urlInp.name = 'url';
    urlInp.type = 'text';
    urlInp.autocomplete = 'off';
    urlInp.spellcheck = false;
    urlInp.maxLength = 512;
    urlInp.placeholder = '例如：https://youtu.be/jfKfPfyJRdk 或 jfKfPfyJRdk';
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
      '僅採用 youtube-nocookie.com 隱私嵌入 · 待機畫面零外部連線',
    );

    fields.append(urlField, togglesRow, errEl, privacyNote);

    const foot = el(doc, 'div', 'of-pop-foot of-tv-foot');
    const offBtn = el(doc, 'button', 'of-btn of-btn-xs', '關閉待機');
    offBtn.type = 'button';
    offBtn.dataset.action = 'disable-tv';

    const footRight = el(doc, 'div', 'of-tv-foot-right');
    const theaterBtn = el(doc, 'button', 'of-btn of-btn-xs', '劇院放大');
    theaterBtn.type = 'button';
    theaterBtn.dataset.action = 'open-theater';

    const saveBtn = el(doc, 'button', 'of-btn of-btn-gold', '套用播放');
    saveBtn.type = 'submit';
    saveBtn.dataset.action = 'save-tv';

    footRight.append(theaterBtn, saveBtn);
    foot.append(offBtn, footRight);

    function syncTvControls(showErr = false) {
      const parsed = parseYouTubeTargetClient(urlInp.value);
      enableToggleBtn.textContent = state.loungeTvDraft.enabled ? '開啟播放：開' : '待機畫面：關';
      enableToggleBtn.setAttribute('aria-pressed', String(Boolean(state.loungeTvDraft.enabled)));
      muteToggleBtn.textContent = state.loungeTvDraft.muted ? '預設靜音：開' : '預設靜音：關';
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
            ? `已解析影片 ID：${parsed.videoId} · 清單：${parsed.playlistId.slice(0, 14)}…`
            : `已解析影片 ID：${parsed.videoId}`;
          parsedMeta.hidden = false;
        } else {
          parsedMeta.textContent = '目前為空白（顯示 Lo-Fi 待機畫面）';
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
        errEl.textContent = '請先輸入有效的 YouTube 影片網址或 ID 再開啟劇院模式';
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
            ? `休息室電視牆已開始播放（${state.prefs.lounge_tv.video_id}）`
            : '已更新休息室電視牆設定',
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
    head.append(el(doc, 'strong', null, '辦公室音效與 Lo-Fi BGM'));
    const closeBtn = el(doc, 'button', 'of-icon-btn');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '關閉音效設定');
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
    const sfxToggle = el(doc, 'button', 'of-btn of-btn-xs', state.prefs.audio.sfx_enabled ? '音效 SFX：開' : '音效 SFX：關');
    sfxToggle.type = 'button';
    sfxToggle.dataset.control = 'sfx-toggle';
    sfxToggle.setAttribute('aria-pressed', String(state.prefs.audio.sfx_enabled));
    sfxToggle.addEventListener('click', () => {
      state.prefs.audio.sfx_enabled = !state.prefs.audio.sfx_enabled;
      saveAudioState();
      if (state.prefs.audio.sfx_enabled) audio.playSfx('chime');
      renderAudioPopover();
    });

    const testBtn = el(doc, 'button', 'of-btn of-btn-xs', '試聽');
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
    sfxSlider.setAttribute('aria-label', '音效音量');
    sfxSlider.addEventListener('input', () => {
      state.prefs.audio.sfx_volume = Number(sfxSlider.value) / 100;
      audio.setConfig({ sfxVolume: state.prefs.audio.sfx_volume });
    });
    sfxSlider.addEventListener('change', saveAudioState);

    // BGM Toggle + Slider
    const bgmRow = el(doc, 'div', 'of-audio-row');
    const bgmToggle = el(doc, 'button', 'of-btn of-btn-xs', state.prefs.audio.bgm_enabled ? 'Lo-Fi BGM：開' : 'Lo-Fi BGM：關');
    bgmToggle.type = 'button';
    bgmToggle.dataset.control = 'bgm-toggle';
    bgmToggle.setAttribute('aria-pressed', String(state.prefs.audio.bgm_enabled));
    bgmToggle.addEventListener('click', () => {
      state.prefs.audio.bgm_enabled = !state.prefs.audio.bgm_enabled;
      saveAudioState();
      renderAudioPopover();
    });
    bgmRow.append(bgmToggle, el(doc, 'span', 'of-muted', '純本機合成 · 預設靜音'));

    const bgmSlider = el(doc, 'input', 'of-slider');
    bgmSlider.type = 'range';
    bgmSlider.min = '0';
    bgmSlider.max = '100';
    bgmSlider.value = String(Math.round(state.prefs.audio.bgm_volume * 100));
    bgmSlider.setAttribute('aria-label', 'Lo-Fi BGM 音量');
    bgmSlider.addEventListener('input', () => {
      state.prefs.audio.bgm_volume = Number(bgmSlider.value) / 100;
      audio.setConfig({ bgmVolume: state.prefs.audio.bgm_volume });
    });
    bgmSlider.addEventListener('change', saveAudioState);

    body.append(sfxRow, sfxSlider, bgmRow, bgmSlider);
    audioPopEl.append(head, body);
  }
}
