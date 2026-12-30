// Shared definitions of the Office World view (?view=office): label tables, pixel icon paths, small DOM helpers,
// prefs normalizers, the pure decision helpers the unit tests import and the custom dropdown widget.
// Pure native ES Module: strict DOM APIs + textContent only, zero Unicode So emoji.
// Leaf of the office-view family: it imports the engine modules only, so no sibling can close an import cycle.

import {
  applyDomI18n,
  getLang,
  localizeApiError,
  localizeAttentionReason,
  localizeBottleneckReason,
  localizeBuiltinPipeline,
  t as tr,
} from '../i18n.js';
import {
  HAIR_STYLES,
  TOP_STYLES,
  PANTS_STYLES,
  SHOE_STYLES,
  ACCESSORIES,
  isValidCharacterId,
  getSpecialCharacter,
  drawPaperDollSprite,
} from './office-avatar.js';
import {
  CAMERA_LIMITS,
} from './office-camera.js';
import {
  DEFAULT_COMPANY_SIGN,
} from './office-render.js';
import {
  DEFAULT_OFFICE_BLUEPRINT,
  isSenseFresh,
} from './office-sim.js';
import {
  DEFAULT_OFFICE_PACK_ID,
} from './office-packs.js';

const DECISION_CAT_ZH = Object.freeze({
  arch: '架構',
  test_review: '測試審查',
  delivery: '交付流程',
  ui_product: '介面產品',
  ops_cost: '維運成本',
  security_redline: '安全紅線',
  general: '通用',
});

const DECISION_AUTH_ZH = Object.freeze({
  auto_decide: '自動決策',
  decide_and_notify: '決策並通知',
  must_ask: '必須詢問',
});

const SVG_NS = 'http://www.w3.org/2000/svg';
const DRAG_THRESHOLD_PX = 5;
const MINIMAP_W = 224;
const MINIMAP_H = 144;

const DEFAULT_BOSS_PREFS = Object.freeze({
  skin: '#f4c7a1',
  hair_style: 'part',
  hair_color: '#1e1b18',
  top_style: 'blazer',
  top_color: '#5b21b6',
  pants_style: 'slacks',
  pants_color: '#1e1b4b',
  shoe_style: 'dress',
  shoe_color: '#451a03',
  accessory: 'tie',
  character_id: '',
});

function resolveMovementKey(ev) {
  const code = String(ev?.code || '');
  if (code === 'KeyW') return 'w';
  if (code === 'KeyA') return 'a';
  if (code === 'KeyS') return 's';
  if (code === 'KeyD') return 'd';
  if (code === 'ArrowUp') return 'arrowup';
  if (code === 'ArrowDown') return 'arrowdown';
  if (code === 'ArrowLeft') return 'arrowleft';
  if (code === 'ArrowRight') return 'arrowright';
  const k = String(ev?.key || '').toLowerCase();
  if (
    k === 'w' || k === 'a' || k === 's' || k === 'd' ||
    k === 'arrowup' || k === 'arrowdown' || k === 'arrowleft' || k === 'arrowright'
  ) {
    return k;
  }
  return '';
}

function normalizeAgentCharactersPrefs(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const id = String(k || '').trim();
    const val = typeof v === 'string' ? v.trim() : '';
    if (id && val && isValidCharacterId(val)) {
      out[id] = val;
    }
  }
  return out;
}

const SIGN_STYLES = Object.freeze(['neon', 'metallic', 'holo']);

const SIGN_STYLE_LABELS = Object.freeze({
  neon: '霓虹燈管 (neon)',
  metallic: '拉絲金屬 (metallic)',
  holo: '全息投影 (holo)',
});

const SIGN_COLORS = Object.freeze([
  Object.freeze({ hex: '#38bdf8', label: 'Cyber Cyan' }),
  Object.freeze({ hex: '#f59e0b', label: 'Warm Amber' }),
  Object.freeze({ hex: '#c084fc', label: 'Neon Violet' }),
  Object.freeze({ hex: '#34d399', label: 'Emerald' }),
  Object.freeze({ hex: '#fb7185', label: 'Crimson' }),
  Object.freeze({ hex: '#e2e8f0', label: 'Ice White' }),
]);

const SIGN_PATHLIKE_RE = /\/\S|\\|\.\./;

const DEFAULT_LOUNGE_TV = Object.freeze({
  url: '',
  video_id: '',
  playlist_id: '',
  enabled: false,
  muted: true,
});
const YT_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YT_PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{10,64}$/;
const YT_ALLOWED_HOSTS = new Set([
  'www.youtube.com',
  'youtube.com',
  'm.youtube.com',
  'youtu.be',
  'music.youtube.com',
  'www.youtube-nocookie.com',
]);

const HAIR_LABELS = Object.freeze({
  short: '俐落短髮',
  part: '旁分造型',
  ponytail: '馬尾',
  bun: '包頭',
  curly: '捲髮',
  spiky: '刺蝟頭',
  bob: '鮑伯短髮',
  buzz: '平頭',
  wavy: '波浪長髮',
  side_swept: '斜瀏海',
});

const TOP_LABELS = Object.freeze({
  hoodie: '連帽衫',
  shirt: '襯衫',
  blazer: '西裝外套',
  sweater: '針織毛衣',
  vest: '工作背心',
  lab_coat: '實驗白袍',
});

const PANTS_LABELS = Object.freeze({
  slacks: '西裝褲',
  jeans: '牛仔褲',
  chinos: '卡其褲',
  shorts: '短褲',
});

const SHOE_LABELS = Object.freeze({
  sneakers: '運動鞋',
  dress: '皮鞋',
  canvas: '帆布鞋',
  slippers: '室內拖',
});

const ACCESSORY_LABELS = Object.freeze({
  none: '無配件',
  glasses: '方框眼鏡',
  round_glasses: '圓框眼鏡',
  headphones: '耳罩耳機',
  cap: '鴨舌帽',
  beanie: '毛帽',
  tie: '領帶',
  badge: '識別證',
});

const HEALTH_ZH = Object.freeze({
  red: '需要處理',
  amber: '留意',
  normal: '正常',
  quiet: '靜止',
});

const ATTN_CAT_ZH = Object.freeze({
  owner: '等你決定',
  blocked: '卡住',
  idle: '閒置',
  review: '待審',
});

const PR_CI_ZH = Object.freeze({
  pass: 'CI 通過',
  fail: 'CI 失敗',
  pending: 'CI 執行中',
  conflict: '合併衝突',
  merged: '已合併',
});

const STATE_ZH = Object.freeze({
  draft: '草稿',
  waiting: '等前置',
  ready: '待派工',
  claiming: '接單中',
  running: '進行中',
  saved: '已交接',
  review: '審查中',
  decision: '待拍板',
  blocked: '卡住',
  closed: '已結案',
});

const UNTRACKED_STAGE_ZH = Object.freeze({
  dispatch: '派工中',
  spec: '規劃中',
  dev: '開發中',
  test: '測試中',
  review: '審查中',
  deploy: '部署中',
});

function untrackedStageLabel(task) {
  if (task && task._hasExplicitStage) {
    const st = String(task._explicitStage || task.stage || '').trim().toLowerCase();
    if (UNTRACKED_STAGE_ZH[st]) return tr(`office.stage.${st}`, null, UNTRACKED_STAGE_ZH[st]);
  }
  return tr('office.state.running');
}

function trMap(prefix, key, fallbackMap) {
  const k = String(key || '');
  return tr(`${prefix}.${k}`, null, (fallbackMap && fallbackMap[k]) || k);
}

function localizeLightingMode(mode, full = false) {
  const k = normalizeLightingMode(mode);
  if (k === 'system') return tr(full ? 'office.lighting.system' : 'office.lighting.system_short');
  return tr(`office.lighting.${k}`, null, LIGHTING_MODE_ZH[k] || k);
}

function localizeEActionLabel(kind) {
  const entry = E_CARD_ACTIONS[kind];
  if (!entry) return '';
  return tr(`office.e_action.${kind}`, null, entry.label);
}

const PIXEL_ICON_PATHS = Object.freeze({
  moon: 'M6 2h5v1H6zM4 3h5v1H4zM3 4h4v1H3zM3 5h3v1H3zM2 6h3v4H2zM3 10h3v1H3zM3 11h4v1H3zM4 12h5v1H4zM6 13h5v1H6z',
  sun: 'M7 1h2v2H7zM7 13h2v2H7zM1 7h2v2H1zM13 7h2v2H13zM3 3h2v2H3zM11 3h2v2H11zM3 11h2v2H3zM11 11h2v2H11zM6 5h4v6H6zM5 6h6v4H5z',
  sync: 'M4 3h6v2H4zM10 2h2v4h-2zM2 6h2v5H2zM6 11h6v2H6zM4 10h2v4H4zM12 5h2v5h-2z',
  crown: 'M2 4h2v2H2zM7 3h2v3H7zM12 4h2v2h-2zM2 6h12v5H2zM3 12h10v2H3z',
  shirt: 'M5 2h6v2H5zM3 3h2v4H3zM11 3h2v4h-2zM1 5h2v3H1zM13 5h2v3h-2zM4 5h8v9H4z',
  sound: 'M2 6h3v4H2zM5 4h2v8H5zM7 2h2v12H7zM11 5h1v6h-1zM13 3h1v10h-1z',
  soundOff: 'M2 6h3v4H2zM5 4h2v8H5zM7 2h2v12H7zM11 5h1v2h-1zM13 5h1v2h-1zM12 7h1v2h-1zM11 9h1v2h-1zM13 9h1v2h-1z',
  play: 'M4 2h2v12H4zM6 4h2v8H6zM8 5h2v6H8zM10 6h2v4h-2zM12 7h1v2h-1z',
  stop: 'M3 3h10v10H3z',
  fit: 'M2 2h4v2H4v2H2zM10 2h4v4h-2V4h-2zM2 10h2v2h2v2H2zM12 10h2v4h-4v-2h2z',
  compass: 'M6 2h4v2H6zM4 4h2v2H4zM10 4h2v2h-2zM2 6h2v4H2zM12 6h2v4h-2zM4 10h2v2H4zM10 10h2v2h-2zM6 12h4v2H6zM7 6h2v4H7z',
  close: 'M3 3h2v2H3zM11 3h2v2h-2zM5 5h2v2H5zM9 5h2v2H9zM7 7h2v2H7zM5 9h2v2H5zM9 9h2v2H9zM3 11h2v2H3zM11 11h2v2h-2z',
  lock: 'M5 2h6v2H5zM4 4h2v3H4zM10 4h2v3h-2zM3 7h10v7H3zM7 9h2v3H7z',
  folder: 'M2 3h5v2h7v8H2zM4 7v4h8V7H4z',
  bolt: 'M8 1h3v4H8zM6 5h5v2H6zM4 7h7v2H4zM7 9h3v3H7zM5 12h3v3H5z',
  refresh: 'M5 2h6v2H5zM11 1h2v4h-2zM3 4h2v7H3zM5 12h6v2H5zM11 10h2v2h-2z',
  walk: 'M7 2h2v2H7zM6 5h4v4H6zM4 6h2v2H4zM10 7h2v2h-2zM5 9h2v5H5zM9 9h2v5H9z',
  chevronDown: 'M3 5h2v2H3zM5 7h2v2H5zM7 9h2v2H7zM9 7h2v2H9zM11 5h2v2h-2z',
  check: 'M2 8h2v2H2zM4 10h2v2H4zM6 11h2v2H6zM8 9h2v2H8zM10 7h2v2h-2zM12 5h2v2h-2zM13 3h2v2h-2z',
  sign: 'M4 2h2v2H4zM10 2h2v2h-2zM1 4h14v10H1zM2 5h12v8H2zM4 7h8v2H4zM5 10h6v1H5z',
  tv: 'M5 1h2v2H5zM9 1h2v2H9zM1 3h14v10H1zM2 4h12v8H2zM5 13h6v2H5z',
  scene: 'M2 4h7v1H2zM9 2h3v5H9zM12 4h2v1h-2zM2 8h2v1H2zM4 6h3v5H4zM7 8h7v1H7zM2 12h8v1H2zM10 10h3v5h-3zM13 12h1v1h-1z',
  external: 'M2 4h5v2H4v6h6V9h2v5H2zM9 2h5v5h-2V4H9zM10 4h2v2h-2zM8 6h2v2H8zM6 8h2v2H6z',
});

const HOTKEYS_AUTO_HIDE_MS = 5000;
const HOTKEYS_FADE_MS = 420;

let selectUidSeq = 0;

// One counter for every generated element id (select widgets, the hotkey strip), so they never collide
function nextSelectUid() {
  selectUidSeq += 1;
  return selectUidSeq;
}

function el(doc, tag, cls, text) {
  const n = doc.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
}

function makeIcon(doc, name, size = 14) {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('class', 'of-ic');
  const path = doc.createElementNS(SVG_NS, 'path');
  path.setAttribute('fill', 'currentColor');
  path.setAttribute('fill-rule', 'evenodd');
  path.setAttribute('d', PIXEL_ICON_PATHS[name] || PIXEL_ICON_PATHS.bolt);
  svg.append(path);
  return svg;
}

function isTypingTarget(target) {
  if (!target || typeof target.closest !== 'function') return false;
  return Boolean(target.closest('input, textarea, select, [contenteditable="true"]'));
}

function normalizeBossPrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawChar = typeof src.character_id === 'string' ? src.character_id.trim() : '';
  return {
    skin: typeof src.skin === 'string' && /^#[0-9a-f]{6}$/i.test(src.skin) ? src.skin.toLowerCase() : DEFAULT_BOSS_PREFS.skin,
    hair_style: HAIR_STYLES.includes(src.hair_style) ? src.hair_style : DEFAULT_BOSS_PREFS.hair_style,
    hair_color: typeof src.hair_color === 'string' && /^#[0-9a-f]{6}$/i.test(src.hair_color) ? src.hair_color.toLowerCase() : DEFAULT_BOSS_PREFS.hair_color,
    top_style: TOP_STYLES.includes(src.top_style) ? src.top_style : DEFAULT_BOSS_PREFS.top_style,
    top_color: typeof src.top_color === 'string' && /^#[0-9a-f]{6}$/i.test(src.top_color) ? src.top_color.toLowerCase() : DEFAULT_BOSS_PREFS.top_color,
    pants_style: PANTS_STYLES.includes(src.pants_style) ? src.pants_style : DEFAULT_BOSS_PREFS.pants_style,
    pants_color: typeof src.pants_color === 'string' && /^#[0-9a-f]{6}$/i.test(src.pants_color) ? src.pants_color.toLowerCase() : DEFAULT_BOSS_PREFS.pants_color,
    shoe_style: SHOE_STYLES.includes(src.shoe_style) ? src.shoe_style : DEFAULT_BOSS_PREFS.shoe_style,
    shoe_color: typeof src.shoe_color === 'string' && /^#[0-9a-f]{6}$/i.test(src.shoe_color) ? src.shoe_color.toLowerCase() : DEFAULT_BOSS_PREFS.shoe_color,
    accessory: ACCESSORIES.includes(src.accessory) ? src.accessory : DEFAULT_BOSS_PREFS.accessory,
    character_id: isValidCharacterId(rawChar) ? rawChar : '',
  };
}

function bossPrefsToAvatarOverrides(bp) {
  return {
    skinTone: bp.skin,
    hairStyle: bp.hair_style,
    hairColor: bp.hair_color,
    topStyle: bp.top_style,
    topColor: bp.top_color,
    pantsStyle: bp.pants_style,
    pantsColor: bp.pants_color,
    shoeStyle: bp.shoe_style,
    shoeColor: bp.shoe_color,
    accessory: bp.accessory,
    characterId: bp.character_id || '',
  };
}

function normalizeCompanySignPrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawName = typeof src.name === 'string' ? src.name.trim().slice(0, 28) : '';
  const name = rawName || DEFAULT_COMPANY_SIGN.name;
  const subtitle = typeof src.subtitle === 'string'
    ? src.subtitle.trim().slice(0, 36)
    : DEFAULT_COMPANY_SIGN.subtitle;
  const color = typeof src.color === 'string' && /^#[0-9a-f]{6}$/i.test(src.color.trim())
    ? src.color.trim().toLowerCase()
    : DEFAULT_COMPANY_SIGN.color;
  const style = SIGN_STYLES.includes(src.style) ? src.style : DEFAULT_COMPANY_SIGN.style;
  return { name, subtitle, color, style };
}

function parseYouTubeTargetClient(rawInput) {
  if (typeof rawInput !== 'string') {
    return { ok: false, error: tr('office.yt.err_empty') };
  }
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: true, videoId: '', playlistId: '', canonicalUrl: '' };
  }
  if (trimmed.length > 512) {
    return { ok: false, error: tr('office.yt.err_len') };
  }
  if (YT_VIDEO_ID_RE.test(trimmed)) {
    return {
      ok: true,
      videoId: trimmed,
      playlistId: '',
      canonicalUrl: `https://www.youtube.com/watch?v=${trimmed}`,
    };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: tr('office.yt.err_scheme') };
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    return { ok: false, error: tr('office.yt.err_https') };
  }
  const host = parsed.hostname.toLowerCase();
  if (!YT_ALLOWED_HOSTS.has(host)) {
    return { ok: false, error: tr('office.yt.err_host') };
  }
  const segs = parsed.pathname.split('/').filter(Boolean);
  let videoId = '';
  if (host === 'youtu.be') {
    if (segs.length !== 1) {
      return { ok: false, error: tr('office.yt.err_short') };
    }
    videoId = segs[0];
  } else if (segs.length === 1 && segs[0] === 'watch') {
    videoId = parsed.searchParams.get('v') || '';
  } else if (segs.length === 2 && (segs[0] === 'live' || segs[0] === 'shorts' || segs[0] === 'embed')) {
    videoId = segs[1];
  } else {
    return { ok: false, error: tr('office.yt.err_path') };
  }
  if (!YT_VIDEO_ID_RE.test(videoId)) {
    return { ok: false, error: tr('office.yt.err_vid') };
  }
  let playlistId = '';
  const rawList = parsed.searchParams.get('list') || '';
  if (rawList) {
    if (!YT_PLAYLIST_ID_RE.test(rawList)) {
      return { ok: false, error: tr('office.yt.err_pl') };
    }
    playlistId = rawList;
  }
  return {
    ok: true,
    videoId,
    playlistId,
    canonicalUrl: `https://www.youtube.com/watch?v=${videoId}${playlistId ? `&list=${playlistId}` : ''}`,
  };
}

function buildSafeYouTubeEmbedSrc(videoId, playlistId = '', muted = true) {
  const vid = String(videoId || '').trim();
  if (!YT_VIDEO_ID_RE.test(vid)) return '';
  const params = ['rel=0', 'modestbranding=1', 'playsinline=1'];
  if (muted) params.push('mute=1');
  const pl = String(playlistId || '').trim();
  if (pl && YT_PLAYLIST_ID_RE.test(pl)) {
    params.push(`list=${pl}`);
  }
  return `https://www.youtube-nocookie.com/embed/${vid}?${params.join('&')}`;
}

function normalizeLoungeTvPrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  let videoId = typeof src.video_id === 'string' && YT_VIDEO_ID_RE.test(src.video_id.trim())
    ? src.video_id.trim()
    : '';
  let playlistId = typeof src.playlist_id === 'string' && YT_PLAYLIST_ID_RE.test(src.playlist_id.trim())
    ? src.playlist_id.trim()
    : '';
  if (!videoId && typeof src.url === 'string' && src.url.trim()) {
    const parsed = parseYouTubeTargetClient(src.url);
    if (parsed.ok && parsed.videoId) {
      videoId = parsed.videoId;
      playlistId = parsed.playlistId || '';
    }
  }
  if (!videoId) playlistId = '';
  const canonicalUrl = videoId
    ? `https://www.youtube.com/watch?v=${videoId}${playlistId ? `&list=${playlistId}` : ''}`
    : '';
  return {
    url: canonicalUrl,
    video_id: videoId,
    playlist_id: playlistId,
    enabled: Boolean(src.enabled) && Boolean(videoId),
    muted: src.muted !== false,
  };
}

const MAX_HIDDEN_EMPTY_PROJECTS = 200;
const HIDDEN_PROJECT_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;

function normalizeHiddenEmptyProjects(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (out.length >= MAX_HIDDEN_EMPTY_PROJECTS) break;
    if (typeof item !== 'string') continue;
    const cleaned = item.trim();
    if (!cleaned || !HIDDEN_PROJECT_CODE_RE.test(cleaned)) continue;
    const low = cleaned.toLowerCase();
    if (!seen.has(low)) {
      seen.add(low);
      out.push(low);
    }
  }
  return out;
}

function collectActiveProjectLowerSet({ tasks, options } = {}) {
  const sufficient = Array.isArray(tasks) && options?.tasksLoaded !== false;
  const openTaskLower = new Set();
  const dashOpenLower = new Set();
  const liveWorkerLower = new Set();
  const activeLower = new Set();

  if (sufficient) {
    for (const t of tasks) {
      if (!t || typeof t !== 'object') continue;
      const st = String(t.state || '').trim().toLowerCase();
      if (st === 'closed') continue;
      const pid = String(t.project || '').trim().toLowerCase();
      if (!pid) continue;
      openTaskLower.add(pid);
      activeLower.add(pid);
    }
  }

  const dashProjs = Array.isArray(options?.dashboard?.projects) ? options.dashboard.projects : [];
  const dashOpenKeys = ['open', 'needs_owner', 'blocked', 'overdue', 'idle', 'waiting_dep', 'running', 'review', 'ready', 'draft'];
  for (const p of dashProjs) {
    if (!p || !p.id) continue;
    const low = String(p.id).trim().toLowerCase();
    if (!low) continue;
    const c = p.counts || {};
    if (dashOpenKeys.some((k) => (Number(c[k]) || 0) > 0)) {
      dashOpenLower.add(low);
      activeLower.add(low);
    }
  }

  const senseData = options?.senseData;
  if (isSenseFresh(senseData)) {
    if (Array.isArray(senseData.active_workers)) {
      for (const w of senseData.active_workers) {
        const pid = typeof w === 'object' && w?.project ? String(w.project).trim().toLowerCase() : '';
        if (!pid) continue;
        liveWorkerLower.add(pid);
        activeLower.add(pid);
      }
    }
    if (Array.isArray(senseData.active_bots)) {
      for (const b of senseData.active_bots) {
        const pid = typeof b === 'object' && b?.project ? String(b.project).trim().toLowerCase() : '';
        if (!pid) continue;
        liveWorkerLower.add(pid);
        activeLower.add(pid);
      }
    }
  }

  return { sufficient, activeLower, openTaskLower, dashOpenLower, liveWorkerLower };
}

function canHideEmptyProject(projectId, { tasks, options, roomInfo = null } = {}) {
  const raw = String(projectId || '').trim();
  if (!raw || !HIDDEN_PROJECT_CODE_RE.test(raw)) {
    return { eligible: false, reason: 'invalid_project' };
  }
  const low = raw.toLowerCase();
  const sig = collectActiveProjectLowerSet({ tasks, options });
  if (!sig.sufficient) {
    return { eligible: false, reason: 'insufficient_data' };
  }
  if (sig.openTaskLower.has(low)) {
    return { eligible: false, reason: 'open_tasks' };
  }
  if (sig.dashOpenLower.has(low)) {
    return { eligible: false, reason: 'dashboard_open' };
  }
  if (sig.liveWorkerLower.has(low)) {
    return { eligible: false, reason: 'active_worker' };
  }
  if (roomInfo && typeof roomInfo === 'object') {
    if (
      (Number(roomInfo.activeCount) || 0) > 0
      || (Number(roomInfo.queuedCount) || 0) > 0
      || (Number(roomInfo.blockedCount) || 0) > 0
      || (Number(roomInfo.liveCount) || 0) > 0
      || (Number(roomInfo.decisionCount) || 0) > 0
      || (Array.isArray(roomInfo.workingBots) && roomInfo.workingBots.length > 0)
    ) {
      return { eligible: false, reason: 'room_active' };
    }
  }
  return { eligible: true, reason: 'empty', id: low };
}

function reconcileHiddenProjects(hiddenList, { tasks, options } = {}) {
  const normalized = normalizeHiddenEmptyProjects(hiddenList);
  const focusLower = String(options?.focusProject || '').trim().toLowerCase();
  const sig = collectActiveProjectLowerSet({ tasks, options });
  if (!sig.sufficient) {
    return { effectiveHidden: [], persistedHidden: normalized, revived: [], changed: false };
  }
  const persistedHidden = [];
  const revived = [];
  for (const low of normalized) {
    if (sig.activeLower.has(low)) {
      revived.push(low);
    } else {
      persistedHidden.push(low);
    }
  }
  const effectiveHidden = focusLower
    ? persistedHidden.filter((low) => low !== focusLower)
    : persistedHidden;
  return {
    effectiveHidden,
    persistedHidden,
    revived,
    changed: revived.length > 0,
  };
}

function resolveProjectFocusFloor(floorplan, projectId) {
  const pid = String(projectId || '').trim();
  const map = floorplan?.projectFloorMap;
  if (!pid || !map || typeof map !== 'object') return null;
  if (Number.isInteger(map[pid])) return map[pid];
  const low = pid.toLowerCase();
  for (const [key, idx] of Object.entries(map)) {
    if (String(key).trim().toLowerCase() === low && Number.isInteger(idx)) return idx;
  }
  return null;
}

function findProjectFocusRoom(floorplan, projectId) {
  const pid = String(projectId || '').trim();
  const rooms = Array.isArray(floorplan?.rooms) ? floorplan.rooms : [];
  if (!pid) return null;
  const low = pid.toLowerCase();
  return rooms.find((r) => r && r.kind === 'project' && String(r.projectId || '').trim().toLowerCase() === low) || null;
}

function resolveHiddenProjectEntries(hiddenList, { tasks, options } = {}) {
  const normalized = normalizeHiddenEmptyProjects(hiddenList);
  if (normalized.length === 0) return [];
  const byLower = new Map();
  for (const p of buildProjectCatalog(tasks, options)) {
    const low = String(p?.id || '').trim().toLowerCase();
    if (low && !byLower.has(low)) {
      byLower.set(low, { id: p.id, label: p.label || p.id });
    }
  }
  const dashProjs = Array.isArray(options?.dashboard?.projects) ? options.dashboard.projects : [];
  for (const p of dashProjs) {
    const id = String(p?.id || '').trim();
    const low = id.toLowerCase();
    if (low && !byLower.has(low)) {
      byLower.set(low, { id, label: String(p.label || '').trim() || id });
    }
  }
  const meta = options?.projectMeta && typeof options.projectMeta === 'object' ? options.projectMeta : {};
  for (const [id, info] of Object.entries(meta)) {
    const cleanId = String(id || '').trim();
    const low = cleanId.toLowerCase();
    if (low && !byLower.has(low)) {
      byLower.set(low, { id: cleanId, label: String(info?.label || info?.name || '').trim() || cleanId });
    }
  }
  return normalized.map((low) => {
    const found = byLower.get(low);
    return found ? { key: low, id: found.id, label: found.label } : { key: low, id: low, label: low };
  });
}

function resolveBlueprint(options) {
  const list = Array.isArray(options?.pipelines) ? options.pipelines : [];
  const wantId = options?.pipelineId || options?.defaultPipeline || 'software-factory';
  const found = list.find((p) => p && p.id === wantId)
    || list.find((p) => p && p.id === options?.defaultPipeline)
    || list[0];
  return localizeBuiltinPipeline(found || DEFAULT_OFFICE_BLUEPRINT);
}

function buildProjectCatalog(tasks, options) {
  const archivedLower = new Set(
    (Array.isArray(options?.archivedProjects) ? options.archivedProjects : [])
      .map((id) => String(id || '').trim().toLowerCase())
      .filter(Boolean),
  );
  const meta = options?.projectMeta && typeof options.projectMeta === 'object' ? options.projectMeta : {};
  const dashProjs = Array.isArray(options?.dashboard?.projects) ? options.dashboard.projects : [];
  const hasDashboard = dashProjs.length > 0 || Boolean(options?.dashboard && typeof options.dashboard === 'object');
  const configuredLower = new Set();
  for (const id of (Array.isArray(options?.configuredProjects) ? options.configuredProjects : [])) {
    const low = String(id || '').trim().toLowerCase();
    if (low) configuredLower.add(low);
  }
  if (options?.projectBindings && typeof options.projectBindings === 'object') {
    for (const id of Object.keys(options.projectBindings)) {
      const low = String(id || '').trim().toLowerCase();
      if (low) configuredLower.add(low);
    }
  }
  const hasConfiguredSignal = hasDashboard || Array.isArray(options?.configuredProjects);

  const openCountById = new Map();
  const openCountByLower = new Map();
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (!t || typeof t !== 'object') continue;
    const st = String(t.state || '').trim().toLowerCase();
    if (st === 'closed') continue;
    const pid = String(t.project || '').trim();
    if (!pid) continue;
    const low = pid.toLowerCase();
    openCountById.set(pid, (openCountById.get(pid) || 0) + 1);
    openCountByLower.set(low, (openCountByLower.get(low) || 0) + 1);
  }

  // A stale reading cannot open a room for a worker nobody has seen lately (same rule the sim applies)
  const senseData = options?.senseData;
  const workers = senseData && senseData.stale_sensor !== true && Array.isArray(senseData.active_workers)
    ? senseData.active_workers
    : [];
  const liveWorkerLower = new Set();
  for (const w of workers) {
    const pid = typeof w === 'object' && w?.project ? String(w.project).trim() : '';
    if (pid) liveWorkerLower.add(pid.toLowerCase());
  }

  const dashInfoByLower = new Map();
  for (const p of dashProjs) {
    if (!p || !p.id) continue;
    const pid = String(p.id).trim();
    const low = pid.toLowerCase();
    if (p.archived) archivedLower.add(low);
    const isConf = Boolean(p.registered || p.repo_bound || p.configured || configuredLower.has(low));
    const open = Number(p.counts?.open ?? 0) || 0;
    const prev = dashInfoByLower.get(low);
    if (!prev) {
      dashInfoByLower.set(low, { configured: isConf, open });
    } else {
      prev.configured = prev.configured || isConf;
      prev.open += open;
    }
  }
  for (const [id, info] of Object.entries(meta)) {
    if (info?.archived) archivedLower.add(String(id || '').trim().toLowerCase());
  }

  // Candidate scorer for case-insensitive canonical id selection (configured > open tasks > custom label > mixed case).
  const groups = new Map();
  const addCandidate = (rawId, rawLabel, { configured = false, openCount = 0 } = {}) => {
    const id = String(rawId || '').trim();
    if (!id) return;
    const low = id.toLowerCase();
    if (archivedLower.has(low)) return;
    const label = String(rawLabel || '').trim() || id;
    const isConf = Boolean(configured || configuredLower.has(low) || dashInfoByLower.get(low)?.configured);
    const hasCustomLabel = Boolean(label && label !== id);
    const hasUpper = id !== low;
    const candOpen = Math.max(openCount, openCountById.get(id) || 0);
    const score = (isConf ? 100000 : 0) + (candOpen > 0 ? 10000 + Math.min(candOpen, 999) : 0) + (hasCustomLabel ? 500 : 0) + (hasUpper ? 10 : 0);
    const cur = groups.get(low);
    if (!cur) {
      groups.set(low, { id, label, configured: isConf, score });
      return;
    }
    cur.configured = cur.configured || isConf;
    if (score > cur.score || (score === cur.score && id < cur.id)) {
      const bestLabel = hasCustomLabel ? label : ((cur.label && cur.label !== cur.id) ? cur.label : id);
      cur.id = id;
      cur.label = bestLabel;
      cur.score = score;
    } else if ((!cur.label || cur.label === cur.id) && hasCustomLabel) {
      cur.label = label;
    }
  };

  for (const [id, info] of Object.entries(meta)) {
    if (!id || info?.archived) continue;
    const low = id.toLowerCase();
    const isConf = Boolean(info?.registered || info?.configured || configuredLower.has(low));
    addCandidate(id, info?.label || info?.name || id, { configured: isConf });
  }
  for (const p of dashProjs) {
    if (!p || !p.id || p.archived) continue;
    const isConf = Boolean(p.registered || p.repo_bound || p.configured);
    addCandidate(p.id, p.label || p.id, { configured: isConf, openCount: Number(p.counts?.open ?? 0) || 0 });
  }
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (!t || typeof t !== 'object') continue;
    if (String(t.state || '').trim().toLowerCase() === 'closed') continue;
    const pid = String(t.project || '').trim();
    if (!pid) continue;
    addCandidate(pid, pid);
  }
  for (const w of workers) {
    const pid = typeof w === 'object' && w?.project ? String(w.project).trim() : '';
    if (!pid) continue;
    addCandidate(pid, pid);
  }

  const out = [];
  for (const [low, entry] of groups.entries()) {
    const openTotal = (openCountByLower.get(low) || 0) || (dashInfoByLower.get(low)?.open || 0);
    const hasLive = liveWorkerLower.has(low);
    // Drop unconfigured historical residual projects with 0 open tasks and 0 live workers.
    if (hasConfiguredSignal && !entry.configured && openTotal === 0 && !hasLive) {
      continue;
    }
    out.push({ id: entry.id, label: entry.label });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id));
}

// Boss Command Deck: exclude normal queued/waiting tasks (stall_reason empty or "none") that /api/dashboard
// places under category="blocked" (waiting_dep), so they never show up with a red "卡住" pill on the deck.
function filterDeckAttention(attention, tasks = []) {
  const list = Array.isArray(attention) ? attention : [];
  const taskById = new Map();
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (t && t.id) taskById.set(String(t.id), t);
  }
  return list.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    if (item.category !== 'blocked') return true;
    const t = item.task_id ? taskById.get(String(item.task_id)) : null;
    if (t) {
      const st = String(t.state || '').trim().toLowerCase();
      const lv = String(t.live_state || '').trim().toLowerCase();
      const sr = String(t.stall_reason || '').trim().toLowerCase();
      const noStall = !sr || sr === 'none';
      if ((st === 'waiting' || lv === 'queued') && noStall) {
        return false;
      }
      return true;
    }
    const itemSt = String(item.state || '').trim().toLowerCase();
    if (itemSt === 'waiting' && !item.overdue) {
      return false;
    }
    return true;
  });
}

const DECK_HEALTH_ORDER = Object.freeze(['red', 'amber', 'normal', 'quiet']);

function computeDeckProjectHealth(c) {
  if ((c.blocked || 0) > 0 || (c.overdue || 0) > 0) return 'red';
  if ((c.needs_owner || 0) > 0 || (c.idle || 0) > 0 || (c.waiting_dep || 0) > 0 || (c.review || 0) >= 3) return 'amber';
  return (c.open || 0) > 0 ? 'normal' : 'quiet';
}

function computeDeckProjectHealthReason(c, health) {
  if (health === 'red') {
    const items = [[tr('office.health.reason.blocked'), c.blocked || 0], [tr('office.health.reason.overdue'), c.overdue || 0], [tr('office.health.reason.owner'), c.needs_owner || 0]];
    return items.filter(([, v]) => v > 0).map(([k, v]) => `${k} ${v}`).join(' · ');
  }
  if (health === 'amber') {
    const items = [[tr('office.health.reason.decision'), c.needs_owner || 0], [tr('office.health.reason.idle'), c.idle || 0], [tr('office.health.reason.dep'), c.waiting_dep || 0], [tr('office.health.reason.review'), c.review || 0]];
    return items.filter(([, v]) => v > 0).map(([k, v]) => `${k} ${v}`).join(' · ');
  }
  if (health === 'normal') {
    return (c.running || 0) > 0
      ? tr('office.health.reason.open_run', { open: c.open || 0, running: c.running || 0 })
      : tr('office.health.reason.open', { open: c.open || 0 });
  }
  return tr('office.health.reason.quiet');
}

// Boss Command Deck "專案健康": share the exact same case-insensitive merge & unconfigured 0-open-task residual
// project filter as buildProjectCatalog so the Project Health matrix matches the office floorplan 1:1.
function buildDeckProjectHealthList(dashProjects, tasks = [], options = {}) {
  const rawList = Array.isArray(dashProjects) ? dashProjects : [];
  if (rawList.length === 0) return [];
  const configuredList = Array.isArray(options?.configuredProjects) ? options.configuredProjects : [];
  const configuredLower = new Set(
    configuredList.map((p) => String(typeof p === 'string' ? p : (p?.id || '')).trim().toLowerCase()).filter(Boolean),
  );
  const hasConfiguredSignal = configuredLower.size > 0
    || rawList.some((p) => p && (p.registered === true || p.repo_bound === true || p.configured === true));

  const senseData = options?.senseData;
  const senseFresh = isSenseFresh(senseData);
  const workers = senseFresh && Array.isArray(senseData.active_workers)
    ? senseData.active_workers
    : [];
  const liveWorkerLower = new Set();
  const liveWorkerTaskIds = new Set();
  for (const w of workers) {
    if (!w || typeof w !== 'object') continue;
    const pid = String(w.project || '').trim();
    if (pid) liveWorkerLower.add(pid.toLowerCase());
    const tid = String(w.task_id || '').trim();
    if (tid) liveWorkerTaskIds.add(tid);
  }
  if (senseFresh && Array.isArray(senseData.active_bots)) {
    for (const b of senseData.active_bots) {
      const pid = typeof b === 'object' && b?.project ? String(b.project).trim() : '';
      if (pid) liveWorkerLower.add(pid.toLowerCase());
    }
  }
  const hasTasksSignal = Array.isArray(tasks) && options?.tasksLoaded !== false;
  const openTaskLower = new Set();
  if (hasTasksSignal) {
    for (const t of tasks) {
      if (!t || typeof t !== 'object') continue;
      if (String(t.state || '').trim().toLowerCase() === 'closed') continue;
      const pid = String(t.project || '').trim().toLowerCase();
      if (pid) openTaskLower.add(pid);
    }
  }
  const hiddenLower = new Set(normalizeHiddenEmptyProjects(options?.hiddenEmptyProjects));
  const focusLower = String(options?.focusProject || '').trim().toLowerCase();

  // Count undisproved stalled running tasks per project so Project Health agrees with the office floor & sidebar.
  const stalledRunningByLower = new Map();
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (!t || typeof t !== 'object' || t.paused) continue;
    const st = String(t.state || '').trim().toLowerCase();
    if (st !== 'running') continue;
    const lv = String(t.live_state || '').trim().toLowerCase();
    if (lv !== 'stalled') continue;
    if (t.id && liveWorkerTaskIds.has(String(t.id))) continue;
    const pid = String(t.project || '').trim().toLowerCase();
    if (!pid) continue;
    stalledRunningByLower.set(pid, (stalledRunningByLower.get(pid) || 0) + 1);
  }

  const archivedLower = new Set();
  for (const p of rawList) {
    if (p && p.id && p.archived) archivedLower.add(String(p.id).trim().toLowerCase());
  }

  const countKeys = ['open', 'needs_owner', 'blocked', 'overdue', 'idle', 'waiting_dep', 'running', 'review', 'ready', 'draft', 'closed_window', 'closed_total'];
  const groups = new Map();
  for (const p of rawList) {
    if (!p || !p.id || p.archived) continue;
    const id = String(p.id).trim();
    if (!id) continue;
    const low = id.toLowerCase();
    if (archivedLower.has(low)) continue;
    const label = String(p.label || '').trim() || id;
    const isConf = Boolean(p.registered || p.repo_bound || p.configured || configuredLower.has(low));
    const c = p.counts || {};
    const candOpen = Number(c.open) || 0;
    const hasCustomLabel = Boolean(label && label !== id);
    const hasUpper = id !== low;
    const score = (isConf ? 100000 : 0) + (candOpen > 0 ? 10000 + Math.min(candOpen, 999) : 0) + (hasCustomLabel ? 500 : 0) + (hasUpper ? 10 : 0);

    let g = groups.get(low);
    if (!g) {
      const mergedCounts = {};
      for (const k of countKeys) mergedCounts[k] = Number(c[k]) || 0;
      g = {
        id,
        label,
        description: p.description || '',
        registered: Boolean(p.registered),
        repo_bound: Boolean(p.repo_bound),
        repo_display: p.repo_display || '',
        configured: isConf,
        archived: false,
        counts: mergedCounts,
        last_at: p.last_at ?? null,
        score,
      };
      groups.set(low, g);
      continue;
    }

    g.configured = g.configured || isConf;
    g.registered = g.registered || Boolean(p.registered);
    g.repo_bound = g.repo_bound || Boolean(p.repo_bound);
    if (!g.repo_display && p.repo_display) g.repo_display = p.repo_display;
    if (!g.description && p.description) g.description = p.description;
    for (const k of countKeys) g.counts[k] += Number(c[k]) || 0;
    if (p.last_at != null && (g.last_at == null || p.last_at > g.last_at)) g.last_at = p.last_at;

    if (score > g.score || (score === g.score && id < g.id)) {
      const bestLabel = hasCustomLabel ? label : ((g.label && g.label !== g.id) ? g.label : id);
      g.id = id;
      g.label = bestLabel;
      g.score = score;
    } else if ((!g.label || g.label === g.id) && hasCustomLabel) {
      g.label = label;
    }
  }

  const out = [];
  for (const [low, g] of groups.entries()) {
    if (hasConfiguredSignal && !g.configured && (g.counts.open || 0) === 0 && !liveWorkerLower.has(low)) {
      continue;
    }
    if (
      hiddenLower.has(low)
      && low !== focusLower
      && hasTasksSignal
      && (g.counts.open || 0) === 0
      && !openTaskLower.has(low)
      && !liveWorkerLower.has(low)
    ) {
      continue;
    }
    const stalledMove = Math.min(g.counts.running || 0, stalledRunningByLower.get(low) || 0);
    if (stalledMove > 0) {
      g.counts.running -= stalledMove;
      g.counts.blocked += stalledMove;
    }
    const health = computeDeckProjectHealth(g.counts);
    const health_reason = computeDeckProjectHealthReason(g.counts, health);
    out.push({
      id: g.id,
      label: g.label,
      description: g.description,
      registered: g.registered,
      archived: false,
      repo_bound: g.repo_bound,
      repo_display: g.repo_display,
      configured: g.configured,
      health,
      health_reason,
      counts: g.counts,
      last_at: g.last_at,
    });
  }
  out.sort((a, b) => (
    DECK_HEALTH_ORDER.indexOf(a.health) - DECK_HEALTH_ORDER.indexOf(b.health)
    || (b.counts.open || 0) - (a.counts.open || 0)
    || a.id.localeCompare(b.id, undefined, { sensitivity: 'base' })
    || a.id.localeCompare(b.id)
  ));
  return out;
}

function extractUnmetParents(task) {
  const out = [];
  const seen = new Set();
  const push = (val) => {
    const s = String(val || '').trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  };
  if (Array.isArray(task?.unmet_deps)) {
    for (const id of task.unmet_deps) push(id);
  }
  if (Array.isArray(task?.unmet)) {
    for (const u of task.unmet) {
      if (typeof u === 'string') push(u);
      else if (u && typeof u === 'object') push(u.parent || u.id);
    }
  }
  return out;
}

function nextStageActionFor(task, blueprint) {
  const st = String(task?.state || '').toLowerCase();
  const bp = localizeBuiltinPipeline(blueprint || DEFAULT_OFFICE_BLUEPRINT);
  const stages = Array.isArray(bp?.stages) ? bp.stages : DEFAULT_OFFICE_BLUEPRINT.stages;
  const workStages = stages.filter((s) => s && s.staffing !== 'terminal');
  const curStage = String(task?.stage || '').toLowerCase();
  const idx = workStages.findIndex((s) => s.key === curStage);
  if (st === 'review') {
    return { label: tr('office.action.approve_ship'), nextState: 'closed', nextStage: 'done' };
  }
  if (idx >= 0 && idx < workStages.length - 1) {
    const next = workStages[idx + 1];
    const nextState = next.state_hint === 'review' ? 'review' : 'running';
    return { label: tr('office.action.advance', { stage: next.short_label || next.label }), nextState, nextStage: next.key };
  }
  return { label: tr('office.action.send_review'), nextState: 'review', nextStage: 'review' };
}

function buildAgentPortraitEl(doc, avatar, pose = 'idle', isBoss = false, size = 56, scale = 0.64, facing = 'down') {
  const sp = getSpecialCharacter(avatar?.characterId);
  if (sp) {
    const wrap = el(doc, 'div', 'of-portrait-special');
    wrap.style.width = `${size}px`;
    wrap.style.height = `${size}px`;
    const img = el(doc, 'img', 'of-portrait-special-img');
    img.src = sp.preview;
    img.alt = sp.label;
    img.loading = 'lazy';
    img.decoding = 'async';
    wrap.append(img);
    return wrap;
  }
  return drawPortraitCanvas(doc, avatar, pose, isBoss, size, scale, facing);
}

function drawPortraitCanvas(doc, avatar, pose = 'idle', isBoss = false, size = 56, scale = 0.64, facing = 'down') {
  const c = el(doc, 'canvas', 'of-portrait-canvas');
  c.width = size;
  c.height = size;
  c.style.width = `${size}px`;
  c.style.height = `${size}px`;
  const ctx = c.getContext && c.getContext('2d');
  if (ctx) {
    ctx.imageSmoothingEnabled = true;
    drawPaperDollSprite(ctx, Math.round(size * 0.5), Math.round(size * 0.90), avatar, {
      facing,
      pose: pose === 'sit_type' ? 'idle' : pose,
      frame: 0,
      scale: scale * 0.74,
      isBoss,
    });
  }
  return c;
}

// ============================================================================
// Accessible Cozy Lo-Fi Custom Dropdown Widget (Zero Native <select>)
// ============================================================================

function createSelectManager(doc) {
  let active = null;

  const closeActive = (opts = {}) => {
    if (!active) return;
    const cur = active;
    active = null;
    cur.close(opts);
  };

  const onDocPointerDown = (ev) => {
    if (!active) return;
    if (!active.el.isConnected) {
      active = null;
      return;
    }
    if (!active.el.contains(ev.target)) {
      closeActive({ restoreFocus: false });
    }
  };

  doc.addEventListener('pointerdown', onDocPointerDown, true);

  return {
    getActive() {
      if (active && !active.el.isConnected) active = null;
      return active;
    },
    activate(ctrl) {
      if (active && active !== ctrl) {
        const prev = active;
        active = null;
        prev.close({ restoreFocus: false });
      }
      active = ctrl;
    },
    deactivate(ctrl) {
      if (active === ctrl) active = null;
    },
    closeActive,
    hasOpenInside(containerEl) {
      const cur = this.getActive();
      return Boolean(cur && containerEl && containerEl.contains(cur.el));
    },
    dispose() {
      closeActive({ restoreFocus: false });
      doc.removeEventListener('pointerdown', onDocPointerDown, true);
    },
  };
}

function normalizeSelectOptions(rawList) {
  const out = [];
  for (const item of Array.isArray(rawList) ? rawList : []) {
    if (item == null) continue;
    if (typeof item === 'object') {
      const val = String(item.value ?? '');
      out.push({
        value: val,
        label: String(item.label ?? val),
        disabled: Boolean(item.disabled),
      });
    } else {
      const s = String(item);
      out.push({ value: s, label: s, disabled: false });
    }
  }
  return out;
}

const ELEVATOR_REACH_PX = 130;
export const BOSS_CHAIR_REACH_PX = 48;

// E / Enter target priority, shared by the key handler and the status card so the label always names the real action:
// room of the selected character -> hovered room -> scenic elevator (multi-floor, Boss within reach) -> Boss chair (Boss within reach and not
// seated) -> divergence meter (Boss on the concourse in front of it) -> room the Boss stands in / next to -> last
// selected room -> Boss suite.
export function resolveOfficeEAction(ctx = {}) {
  if (ctx.focusRoomId) return { type: 'room', roomId: ctx.focusRoomId };
  if (ctx.hoverRoomId) return { type: 'room', roomId: ctx.hoverRoomId };
  if (ctx.nearElevator && Number(ctx.totalFloors) > 1) return { type: 'elevator', roomId: null };
  if (ctx.nearBossChair) return { type: 'sit', roomId: null };
  if (ctx.nearDivergenceMeter) return { type: 'meter', roomId: null };
  return { type: 'room', roomId: ctx.bossNearRoomId || ctx.bossRoomId || ctx.selectedRoomId || 'boss' };
}

// Reach is measured from the chair's entry point, the floor spot the Boss steps in from: the seat itself is tucked
// into the desk, so its own point sits further from anywhere the Boss can stand. Seated, sitting down, standing up
// and walking to the chair all hold the desk as the Boss station: none of them is "next to the chair, not seated".
export function isBossNearChair(boss, chairEntry) {
  return Boolean(boss && chairEntry) && boss.interactStationId !== 'boss_desk'
    && Math.hypot(boss.x - chairEntry.wx, boss.y - chairEntry.wy) <= BOSS_CHAIR_REACH_PX;
}

export const E_CARD_ACTIONS = Object.freeze({
  room: { label: '詳情 (E)', action: 'card-open-drawer' },
  elevator: { label: '搭電梯 (E)', action: 'card-ride-elevator' },
  sit: { label: '入座 (E)', action: 'card-sit-boss-chair' },
  meter: { label: '輝光管時鐘 (E)', action: 'card-open-divergence-meter' },
});

// ---------------------------------------------------------------- Studio Nixie clock & signal meter by the Boss doorway

export const DIVERGENCE_METER_REACH_PX = 115;
export const DIVERGENCE_TARGET = '1.000000';
export const DIVERGENCE_ROLL_MS = 850;
const DIVERGENCE_ROLL_FIRST_LOCK_MS = 300;
const DIVERGENCE_ROLL_LOCK_STEP_MS = 70;

// Within reach on the concourse only: from inside the Boss suite the meter is behind the glass, and E stays with the room
export function isBossNearDivergenceMeter(boss, interactPt) {
  return Boolean(boss && interactPt) && !boss.roomId
    && Math.hypot(boss.x - interactPt.wx, boss.y - interactPt.wy) <= DIVERGENCE_METER_REACH_PX;
}

const pad2 = (n) => String(n).padStart(2, '0');

// Mode 01: the local time on the eight tubes, 0.HHMMSS
export function formatDivergenceTime(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '0.000000';
  return `0.${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
}

// Mode 02: one observation, a signal calibration reading between 0.000000 and 1.999999
export function sampleDivergenceReading(rand = Math.random) {
  const n = Math.min(1999999, Math.max(0, Math.floor((Number(rand()) || 0) * 2000000)));
  const s = String(n).padStart(7, '0');
  return `${s[0]}.${s.slice(1)}`;
}

// How far a reading sits from the 1.000000 calibration target: error, alignment score 0-100 and its verdict
export function rateDivergence(reading) {
  const target = Number(DIVERGENCE_TARGET);
  const value = Number(reading);
  const distance = Number.isFinite(value) ? Math.abs(value - target) : target;
  if (String(reading) === DIVERGENCE_TARGET) {
    return { label: tr('office.dm.tier.sg.label'), title: tr('office.dm.tier.sg.title'), copy: tr('office.dm.tier.sg.copy'), score: 100, distance: 0, isTargetMatch: true };
  }
  const score = Math.min(99, Math.max(0, Math.round((1 - Math.min(distance, target) / target) * 100)));
  const tier = score >= 85 ? 0 : score >= 65 ? 1 : score >= 45 ? 2 : score >= 25 ? 3 : 4;
  return { label: tr(`office.dm.tier.${tier}.label`), title: tr(`office.dm.tier.${tier}.title`), copy: tr(`office.dm.tier.${tier}.copy`), score, distance, isTargetMatch: false };
}

// What the tubes show `elapsedMs` into an observation: they tumble and lock one by one, left to right, onto the reading
export function resolveDivergenceRoll(reading, elapsedMs, rand = Math.random) {
  const final = String(reading);
  if (!(elapsedMs < DIVERGENCE_ROLL_MS)) return final;
  let out = '';
  for (let i = 0; i < final.length; i += 1) {
    const locked = final[i] === '.' || elapsedMs >= DIVERGENCE_ROLL_FIRST_LOCK_MS + i * DIVERGENCE_ROLL_LOCK_STEP_MS;
    out += locked ? final[i] : String(Math.min(9, Math.floor((Number(rand()) || 0) * 10)));
  }
  return out;
}

// ---------------------------------------------------------------- PR-3C Command Deck, docked status card & seat camera

export const COMMAND_DECK_WIDTH_PX = 420;
export const DECK_ATTENTION_PREVIEW = 4;
export const BOT_TALK_REACH_PX = 115;
export const SEAT_PUSH_MS = 320;
export const SEAT_PUSH_MIN_ZOOM = 1.25;

// The status card lives in one fixed spot, the bottom-left corner of the stage above the "?" toggle and the shortcut
// strip. It never follows the cursor, a desk or the Boss, so its box is a pure function of the stage size.
export const STATUS_DOCK = Object.freeze({ left: 12, bottom: 46, width: 320, maxHeight: 172 });

export function resolveStatusDockRect(stageW, stageH, cardH = STATUS_DOCK.maxHeight) {
  const w = Math.max(0, Math.min(STATUS_DOCK.width, (Number(stageW) || 0) - STATUS_DOCK.left * 2));
  const h = Math.max(0, Math.min(STATUS_DOCK.maxHeight, Number(cardH) || 0));
  return { x: STATUS_DOCK.left, y: (Number(stageH) || 0) - STATUS_DOCK.bottom - h, w, h };
}

// Every label the panels show for a stuck task is the same word. Server-made sentences (health reasons, attention
// reasons, bottleneck summaries) still carry the older wording, so they pass through here on their way to the screen.
export function unifyStatusTerms(text) {
  if (getLang() === 'en') {
    const raw = String(text ?? '');
    if (!raw) return '';
    if (raw === '目前進度正常') return tr('office.health.normal');
    const attn = localizeAttentionReason(raw);
    if (attn !== raw) return attn;
    const bn = localizeBottleneckReason({ reason_zh: raw });
    return (bn && bn !== raw) ? bn : raw;
  }
  return String(text ?? '').replace(/受阻|阻擋/g, '卡住');
}

// "3 / 12": the denominator is the unfiltered total, so it stays put while a search or a category narrows the list.
export function formatDecisionSummary(shown, unfilteredTotal) {
  const n = Math.max(0, Math.floor(Number(shown) || 0));
  const total = Math.max(n, Math.floor(Number(unfilteredTotal) || 0));
  return `${n} / ${total}`;
}

// Who the "交辦" button and the T key brief, in order: the selected character, the character under the cursor, the
// lead of the hovered room, the Bot the Boss stands next to, then the lead of the room the Boss is in.
// ---------------------------------------------------------------- PR-3F blocked asks (answer a stuck agent in place)

// The rules for answering an ask and for briefing a project are shared with the guild (?view=rpg): they live in the
// dependency-free leaf rpg/shared-command-defs.js and are re-exported here unchanged.
import {
  ASK_ANSWER_MAX_CHARS,
  buildAskAnswerPayload as sharedBuildAskAnswerPayload,
  formatAskErrorDetail as sharedFormatAskErrorDetail,
  groupAskOptions as sharedGroupAskOptions,
  normalizeAskProseCmp,
  stripStrictTrailingOptionsBlock,
} from '../rpg/shared-command-defs.js';

export {
  ASK_ANSWER_MAX_CHARS, ASK_BG_COLLAPSE_CHARS, ASK_BG_COLLAPSE_LINES, ASK_MAX_OPTIONS, ASK_OPTION_MAX_CHARS,
  BLOCKED_ASKS_STALE_MS, BRIEFING_LINE_JOINER, BRIEFING_MAX_CHARS, askAnswerSignature, askSourceLabel,
  asksForProject, botTalkSignature, buildAskAnswerPayload, buildAskDisplayModel, describeAskPickItems,
  describeAskPicks, findMatchingApprovalAsk, flattenBriefing, formatAskAnsweredToast, formatAskErrorDetail, formatBotTalkToast,
  groupAskOptions, makeAskRequestId, makeBotTalkRequestId, normalizeAskProseCmp, resolveDraftRequestId,
  splitBlockedAsks, splitStructuredParagraphs, stripRecommendationPrefix, stripStrictTrailingOptionsBlock,
} from '../rpg/shared-command-defs.js';

export const DECK_ASK_PREVIEW = 3;

// Deduplicate card-surface context & question prose so multi-question cards do not print the same background twice
// or dump the entire option list as plain text right above the clickable option buttons.
export function summarizeAskCardProse(ask, hasDetail = false, hasOptions = false) {
  const title = String(ask?.title || '').trim();
  let context = String(ask?.context || '').trim();
  let question = String(ask?.question || '').trim();
  const normTitle = normalizeAskProseCmp(title);
  if (context && (context === title || (normTitle && normalizeAskProseCmp(context) === normTitle))) context = '';
  if (question && (question === title || (normTitle && normalizeAskProseCmp(question) === normTitle))) question = '';

  if (hasOptions && question) {
    question = stripStrictTrailingOptionsBlock(question, ask?.options);
  }

  if (context && question) {
    const normCtx = normalizeAskProseCmp(context);
    const normQ = normalizeAskProseCmp(question);
    if (question === context || (normCtx && normCtx === normQ)) {
      return { context: '', question };
    }
    if (question.startsWith(context)) {
      const rest = question.slice(context.length).trim();
      if (!rest) return { context: '', question: context };
      if (hasDetail) {
        const paras = rest.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
        const firstLines = (paras[0] || '').split('\n').map((l) => l.trim()).filter(Boolean);
        const focusLine = firstLines.find((l) => l.startsWith('【卡在哪一題】') || l.startsWith('【問題】'));
        // Preserve any extra non-option trailing paragraph (e.g. risk warning) on the card face as well
        const extraParas = paras.slice(1);
        if (hasOptions && focusLine) {
          return { context: '', question: [focusLine, ...extraParas].join('\n\n') };
        }
        return { context, question: [focusLine || firstLines[0] || '', ...extraParas].filter(Boolean).join('\n\n') };
      }
      return { context, question: rest };
    }
    if (normCtx && normQ.includes(normCtx)) {
      return { context: '', question };
    }
    if (normQ && normCtx.includes(normQ)) {
      return { context: '', question: context };
    }
  }
  return { context, question };
}

// Changes whenever a card built for this ask would look different
export function askSignature(ask, draft) {
  const od = ask?.original_demand && typeof ask.original_demand === 'object'
    ? [
      ask.original_demand.id || '', ask.original_demand.title || '', ask.original_demand.order_label || '',
      ask.original_demand.completed_count ?? 0, ask.original_demand.order_total ?? 0,
      ask.original_demand.original_quote || '', ask.original_demand.split_rationale || '',
      ask.original_demand.root_task_id || '',
      ask.original_demand.root_exists !== false,
    ]
    : null;
  return JSON.stringify([
    ask?.wait_token, ask?.source, ask?.worktree, ask?.terminal, ask?.waiting_since, ask?.harness, ask?.can_answer,
    ask?.bot_paused === true,
    ask?.title, ask?.context, ask?.background || '', ask?.question, ask?.recommendation_reason || '',
    ask?.updated_at, ask?.snoozed === true, ask?.project, ask?.project_label || '', ask?.task_title || '',
    ask?.bot_name, ask?.task_id || '', od,
    ask?.card_id || '', ask?.card_rev ?? null,
    (Array.isArray(ask?.options) ? ask.options : []).map((o) => [o?.label, o?.detail, o?.recommended === true, o?.group_index, o?.group || '']),
    (Array.isArray(ask?.detail_sections) ? ask.detail_sections : []).map((s) => [s?.label, s?.text]),
    ask?.detail_preview ? [ask.detail_preview.ref, ask.detail_preview.title, ask.detail_preview.content, ask.detail_preview.truncated === true] : null,
    ask?.detail_ref ? [ask.detail_ref.ref, ask.detail_ref.status] : null,
    (Array.isArray(ask?.tech_details) ? ask.tech_details : []).map((t) => [t?.key, t?.value]),
    draft?.submitting === true, draft?.error || '', draft?.detailOpen === true, draft?.techOpen === true,
    draft?.originOpen === true, draft?.bgOpen === true,
  ]);
}

// True only when a real source read failed or was truncated; gates outside an active run (gates_status === 'not_applicable')
// and an optional unconfigured runner/hook table never trigger a false partial-read warning.
export function isApprovalPartial(data) {
  if (!data || typeof data !== 'object') return false;
  const issues = Array.isArray(data.source_issues) ? data.source_issues : [];
  const gateIssue = data.gates_status === 'unavailable';
  const cliIssue = data.cli_status === 'unavailable';
  const runnerIssue = data.runner_configured === false ? false : (data.runner_available === false);
  const workerIssue = data.runner_available === true && data.workers_available === false;
  return Boolean(data.partial || issues.length > 0 || runnerIssue || workerIssue || gateIssue || cliIssue);
}

const DETAIL_REF_STATUS_ZH = Object.freeze({
  empty_dir: '目錄目前尚無檔案',
  unconfigured_root: '尚未設定允許預覽的專案根目錄',
  not_found: '找不到對應檔案',
  too_large: '檔案超過預覽大小上限',
  blocked: '基於安全規則不開放預覽',
});

export function formatDetailRefHint(detailRef, project = '') {
  const parts = [];
  if (project) parts.push(tr('office.detail_ref.project', { project }));
  if (detailRef && typeof detailRef === 'object' && detailRef.ref) {
    const note = detailRef.status && DETAIL_REF_STATUS_ZH[detailRef.status]
      ? tr(`office.detail_ref.${detailRef.status}`, null, DETAIL_REF_STATUS_ZH[detailRef.status])
      : '';
    parts.push(note
      ? tr('office.detail_ref.path_note', { ref: detailRef.ref, note })
      : tr('office.detail_ref.path', { ref: detailRef.ref }));
  }
  return parts.join(' · ');
}

function localizeAskSourceLabel(ask) {
  return ask?.bot_name || ask?.project || (ask?.kind === 'runner_gate' ? tr('office.source.gate') : tr('office.source.task'));
}

function localizeAskAnsweredToast(result, ask) {
  const who = result?.bot_name || localizeAskSourceLabel(ask);
  if (result?.delivery === 'dispatched') return tr('office.dlg.toast_answered_dispatched', { who });
  return tr('office.dlg.toast_answered_recorded', { target: ask?.title || who });
}

function localizeBotTalkToast(res, fallbackLabel = '') {
  const label = res?.task_id || fallbackLabel || '';
  const status = res?.relay?.status || 'task_only';
  if (status === 'queued') return tr('office.dlg.toast_talk_queued', { target: res?.relay?.target || label });
  if (status === 'dispatched') return tr('office.dlg.toast_talk_dispatched', { label });
  return tr('office.dlg.toast_talk_plain', { label });
}

function localizeAskErrorDetail(body, fallback, status = 0) {
  const fb = fallback || tr('office.dlg.err_send');
  if (getLang() === 'en') {
    const base = localizeApiError(body?.code, body?.message, fb, status) || fb;
    const detail = typeof body?.detail === 'string' ? body.detail.trim() : '';
    return detail && !base.includes(detail) ? `${base} (${detail})` : base;
  }
  return sharedFormatAskErrorDetail(body, fb, status);
}

function localizeAskAnswerPayload(ask, draft, requestId) {
  const res = sharedBuildAskAnswerPayload(ask, draft, requestId);
  if (res.ok || getLang() !== 'en') return res;
  if (!ask || typeof ask.ask_id !== 'string') return { ok: false, error: tr('office.dlg.err_ask_missing') };
  const text = String(draft?.text || '').trim();
  if (text.length > ASK_ANSWER_MAX_CHARS) return { ok: false, error: tr('office.dlg.err_len', { max: ASK_ANSWER_MAX_CHARS, len: text.length }) };
  if (!['runner_item', 'runner_gate', 'tt_task'].includes(ask.kind)) return { ok: false, error: tr('office.dlg.err_unsupported_kind') };
  return { ok: false, error: sharedGroupAskOptions(ask.options).length > 0 ? tr('office.dlg.err_pick_or_type') : tr('office.dlg.err_type_req') };
}

function syncOfficeI18n(refs = {}) {
  if (refs.root) applyDomI18n(refs.root);
  if (refs.siteLangBtn) {
    refs.siteLangBtn.textContent = tr('office.site_lang_btn');
    refs.siteLangBtn.title = tr('office.site_lang_title');
  }
}

export function resolveTalkTarget(ctx = {}) {
  const order = [
    ['selected', ctx.selectedAgent],
    ['hover', ctx.hoveredAgent],
    ['hover-room', ctx.hoverRoomLead],
    ['nearby', ctx.nearbyBot],
    ['boss-room', ctx.bossRoomLead],
  ];
  for (const [source, bot] of order) {
    if (bot && bot.id) return { source, bot };
  }
  return null;
}

// Briefing keeps its walk-up ritual: further than the reach, the Boss walks over first and the dialogue opens on arrival.
export function resolveBotTalkPlan(ctx = {}) {
  const reach = Number.isFinite(ctx.reach) ? ctx.reach : BOT_TALK_REACH_PX;
  const distance = Math.hypot((Number(ctx.botX) || 0) - (Number(ctx.bossX) || 0), (Number(ctx.botY) || 0) - (Number(ctx.bossY) || 0));
  return { distance, reach, walkFirst: distance > reach };
}

// Camera pose for "seated with the Command Deck open": zoom in to at least 1.25 and put the Boss on the one-third
// line of the stage that the deck leaves visible, so the Boss and the deck read together. A stage too narrow to
// leave a third keeps the Boss in the middle of whatever is left.
export function resolveSeatCameraPose(ctx = {}) {
  const viewW = Math.max(1, Number(ctx.viewW) || 1);
  const deckW = Math.max(0, Number(ctx.deckW ?? COMMAND_DECK_WIDTH_PX) || 0);
  const freeW = Math.max(0, viewW - deckW);
  const zoom = Math.min(CAMERA_LIMITS.maxZoom, Math.max(SEAT_PUSH_MIN_ZOOM, Number(ctx.zoom) || 0));
  const anchorX = freeW >= 360 ? freeW / 3 : freeW >= 120 ? freeW / 2 : viewW / 2;
  return {
    zoom,
    anchorX,
    freeW,
    x: (Number(ctx.bossX) || 0) + (viewW * 0.5 - anchorX) / zoom,
    y: Number(ctx.bossY) || 0,
  };
}

export function easeInOutCubic(t) {
  const p = Math.max(0, Math.min(1, Number(t) || 0));
  return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
}

// B is a pure Boss HUD toggle. Opening it from inside the Boss suite also seats the Boss; anywhere else the HUD
// opens in place and nobody is called back. Closing never moves the Boss.
export function resolveBossHudToggle(ctx = {}) {
  if (ctx.hudOpen) return { open: false, sit: false };
  return { open: true, sit: Boolean(ctx.inBossSuite) && !ctx.inChair };
}

// One dispatch can reach the handoff log twice: overlapping refreshes poll the feed with the same cursor and both
// deliver the row. Identity is task + transition rather than the row id, so a copy arriving under a different id
// still collapses. A repeated transition of the same task (e.g. a second rework round) is a new event and is kept:
// only rows at the same instant collapse.
function isSameHandoff(a, b) {
  const taskA = a.task_id ? String(a.task_id) : '';
  const taskB = b.task_id ? String(b.task_id) : '';
  if (!taskA || !taskB) {
    return taskA === taskB && a.id !== undefined && a.id !== null && a.id === b.id;
  }
  if (taskA !== taskB) return false;
  if ((a.direction || '') !== (b.direction || '') || (a.to_stage || '') !== (b.to_stage || '')) return false;
  return !a.happened_at || !b.happened_at || a.happened_at === b.happened_at;
}

// Day/night choice is a per-browser preference: it lives in localStorage only and never goes to the server prefs
export const OFFICE_LIGHTING_STORAGE_KEY = 'tt.office.lighting.v1';
export const OFFICE_LIGHTING_MODES = Object.freeze(['night', 'day', 'system']);
export const OFFICE_LIGHTING_DEFAULT = 'system';

export function normalizeLightingMode(raw) {
  return OFFICE_LIGHTING_MODES.includes(raw) ? raw : OFFICE_LIGHTING_DEFAULT;
}

export function loadLightingMode(storage) {
  try {
    return normalizeLightingMode(storage ? storage.getItem(OFFICE_LIGHTING_STORAGE_KEY) : null);
  } catch {
    return OFFICE_LIGHTING_DEFAULT;
  }
}

export function saveLightingMode(storage, mode) {
  const next = normalizeLightingMode(mode);
  try {
    if (storage) storage.setItem(OFFICE_LIGHTING_STORAGE_KEY, next);
  } catch {
    /* private mode or a full quota: the choice still applies for this page */
  }
  return next;
}

// 'system' follows the site-wide theme toggle; the other two pin the office regardless of it
export function resolveLightingTheme(mode, siteTheme) {
  if (mode === 'night') return 'dark';
  if (mode === 'day') return 'light';
  return siteTheme === 'bauhaus-dark' ? 'dark' : 'light';
}

// ---------------------------------------------------------------- U5-2 scene memory (leave the office, come back)

export const OFFICE_SCENE_STORAGE_KEY = 'tt.office.scene.v1';

// What leaving the office remembers: where the Boss stood, the zoom, the floor and whether the camera followed him
// (plus where the camera was when it did not). `seated` is true for a Boss sitting behind his own desk, the pose
// every visit boots in; `settled` is false while he is walking into or out of a seat or using another station.
// While the seat push-in holds the camera, the framing saved is the one it will hand back, not the push itself.
export function buildSceneSnapshot({ boss, camera, floorIndex, seatSaved = null, deckOpen = false, deckAuto = false } = {}) {
  if (!boss || !camera) return null;
  const phase = String(boss.interactPhase || 'NONE');
  const seated = phase === 'PERFORMING' && boss.interactStationId === 'boss_desk';
  const frame = seatSaved || { x: camera.targetX, y: camera.targetY, zoom: camera.targetZoom, followBoss: camera.followBoss };
  return {
    v: 1,
    x: Math.round(Number(boss.x) * 100) / 100,
    y: Math.round(Number(boss.y) * 100) / 100,
    facing: boss.facing || 'down',
    seated,
    settled: seated || phase === 'NONE',
    zoom: Number(frame.zoom),
    follow: frame.followBoss !== false,
    cx: Number(frame.x),
    cy: Number(frame.y),
    floor: Math.max(0, Math.floor(Number(floorIndex) || 0)),
    deck: Boolean(seated && deckOpen),
    deckAuto: Boolean(seated && deckOpen && deckAuto),
  };
}

// A stored snapshot is trusted only as far as it is well-formed; anything else reads as "nothing remembered"
export function normalizeSceneSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || raw.v !== 1) return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const x = num(raw.x);
  const y = num(raw.y);
  const zoom = num(raw.zoom);
  if (x == null || y == null || zoom == null) return null;
  if (!Number.isInteger(raw.floor) || raw.floor < 0 || raw.floor > 99) return null;
  return {
    x,
    y,
    facing: ['up', 'down', 'left', 'right'].includes(raw.facing) ? raw.facing : 'down',
    seated: raw.seated === true,
    settled: raw.settled === true,
    zoom: Math.max(CAMERA_LIMITS.minZoom, Math.min(CAMERA_LIMITS.maxZoom, zoom)),
    follow: raw.follow !== false,
    cx: num(raw.cx),
    cy: num(raw.cy),
    floor: raw.floor,
    deck: raw.deck === true,
    deckAuto: raw.deckAuto === true,
  };
}

export function loadSceneSnapshot(storage) {
  try {
    const raw = storage && storage.getItem(OFFICE_SCENE_STORAGE_KEY);
    return raw ? normalizeSceneSnapshot(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export function saveSceneSnapshot(storage, snapshot) {
  try {
    if (!storage) return false;
    if (!snapshot) storage.removeItem(OFFICE_SCENE_STORAGE_KEY);
    else storage.setItem(OFFICE_SCENE_STORAGE_KEY, JSON.stringify(snapshot));
    return true;
  } catch {
    return false; // private mode or a full quota: the office simply boots as usual next time
  }
}

// What to do with a remembered scene in the world as it is now. The floor must still exist; the Boss stands where
// he stood only if he was standing still and the sim confirms the point (see sim.placeBossStanding). In every other
// case (he was seated, mid-way into a chair, at another station, or the floor is gone) he takes the legal default:
// the boot seat behind his desk. Zoom and follow are restored whenever the floor is.
export function resolveSceneRestore(snapshot, { totalFloors = 1 } = {}) {
  if (!snapshot) return { restore: false };
  const floors = Math.max(1, Math.floor(Number(totalFloors) || 1));
  if (snapshot.floor >= floors) return { restore: false };
  return {
    restore: true,
    floor: snapshot.floor,
    stand: snapshot.settled && !snapshot.seated ? { x: snapshot.x, y: snapshot.y, facing: snapshot.facing } : null,
    zoom: snapshot.zoom,
    follow: snapshot.follow,
    center: !snapshot.follow && snapshot.cx != null && snapshot.cy != null ? { x: snapshot.cx, y: snapshot.cy } : null,
    deck: snapshot.seated && snapshot.deck ? { auto: snapshot.deckAuto } : null,
  };
}

// ---------------------------------------------------------------- U5-4 office verbs for the command palette

export const LIGHTING_MODE_ZH = Object.freeze({ night: '夜間', day: '日間', system: '跟隨主題' });

export function nextLightingMode(mode) {
  const at = OFFICE_LIGHTING_MODES.indexOf(normalizeLightingMode(mode));
  return OFFICE_LIGHTING_MODES[(at + 1) % OFFICE_LIGHTING_MODES.length];
}

// The verbs the office adds to the palette while it is on screen: one "前往" per project, one "派工給" per Bot,
// the lighting switch, and the floor switch when there is more than one floor. Pure data; the controller runs them.
export function buildOfficeCommandVerbs({ projects = [], bots = [], totalFloors = 1, floorIndex = 0, lightingMode = OFFICE_LIGHTING_DEFAULT } = {}) {
  const verbs = [];
  const seenProjects = new Set();
  for (const p of Array.isArray(projects) ? projects : []) {
    const id = String(p?.id || '').trim();
    if (!id || seenProjects.has(id)) continue;
    seenProjects.add(id);
    verbs.push({ kind: 'goto', id, label: tr('office.cmd.goto', { label: String(p.label || id) }) });
  }
  const seenBots = new Set();
  for (const b of Array.isArray(bots) ? bots : []) {
    const id = String(b?.id || '').trim();
    const name = String(b?.name || '').trim();
    if (!id || !name || seenBots.has(name)) continue;
    seenBots.add(name);
    verbs.push({ kind: 'talk', id, label: tr('office.cmd.talk', { name }) });
  }
  const mode = normalizeLightingMode(lightingMode);
  const next = nextLightingMode(mode);
  verbs.push({ kind: 'lighting', next, label: tr('office.cmd.lighting', { cur: localizeLightingMode(mode), next: localizeLightingMode(next) }) });
  const floors = Math.max(1, Math.floor(Number(totalFloors) || 1));
  if (floors > 1) {
    const cur = ((Math.floor(Number(floorIndex) || 0) % floors) + floors) % floors;
    const to = (cur + 1) % floors;
    verbs.push({ kind: 'floor', next: to, label: tr('office.cmd.floor', { cur: cur + 1, next: to + 1 }) });
  }
  return verbs;
}

export function mergeHandoffHistory(history, incoming, limit = 30) {
  const merged = Array.isArray(history) ? history.slice() : [];
  for (const hf of Array.isArray(incoming) ? incoming : []) {
    if (!hf || typeof hf !== 'object' || merged.some((prev) => isSameHandoff(prev, hf))) continue;
    merged.unshift(hf);
  }
  return merged.length > limit ? merged.slice(0, limit) : merged;
}

export function createOfficeSelect(config = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const d = cfg.doc || globalThis.document;
  const manager = cfg.manager || null;
  const uid = `of-cs-${++selectUidSeq}`;
  const listboxId = `${uid}-list`;
  const selectId = cfg.id ? String(cfg.id) : '';
  const selectKey = selectId || (cfg.name ? String(cfg.name) : uid);
  const compact = Boolean(cfg.compact);
  const preferDropUp = Boolean(cfg.dropUp);
  const onChange = typeof cfg.onChange === 'function' ? cfg.onChange : null;

  let items = normalizeSelectOptions(cfg.options);
  let currentValue = '';
  let open = false;
  let activeIdx = -1;
  let disabled = Boolean(cfg.disabled);
  let optionBtns = [];

  const wrapCls = ['of-cselect'];
  if (compact) wrapCls.push('is-compact');
  if (preferDropUp) wrapCls.push('is-drop-up');
  if (cfg.className) wrapCls.push(String(cfg.className));

  const wrap = el(d, 'div', wrapCls.join(' '));
  wrap.dataset.officeSelect = selectKey;
  if (cfg.name) wrap.dataset.selectName = String(cfg.name);
  if (cfg.dataset && typeof cfg.dataset === 'object') {
    for (const [k, v] of Object.entries(cfg.dataset)) {
      if (v != null) wrap.dataset[k] = String(v);
    }
  }

  const triggerBtn = el(d, 'button', 'of-cselect-trigger');
  triggerBtn.type = 'button';
  if (selectId) triggerBtn.id = selectId;
  triggerBtn.setAttribute('aria-haspopup', 'listbox');
  triggerBtn.setAttribute('aria-expanded', 'false');
  triggerBtn.setAttribute('aria-controls', listboxId);
  if (cfg.ariaLabel) triggerBtn.setAttribute('aria-label', String(cfg.ariaLabel));
  triggerBtn.disabled = disabled;

  const labelSpan = el(d, 'span', 'of-cselect-label', '');
  const caretIcon = makeIcon(d, 'chevronDown', 12);
  caretIcon.classList.add('of-cselect-caret');
  triggerBtn.append(labelSpan, caretIcon);

  const menuEl = el(d, 'div', 'of-cselect-menu');
  menuEl.id = listboxId;
  menuEl.setAttribute('role', 'listbox');
  if (cfg.ariaLabel) menuEl.setAttribute('aria-label', String(cfg.ariaLabel));
  menuEl.hidden = true;

  wrap.append(triggerBtn, menuEl);

  function resolveValidValue(candidate) {
    if (candidate !== undefined && candidate !== null) {
      const s = String(candidate);
      if (items.some((it) => it.value === s)) return s;
    }
    const firstEnabled = items.find((it) => !it.disabled) || items[0];
    return firstEnabled ? firstEnabled.value : '';
  }

  function findNextEnabledIndex(startIdx, delta) {
    if (items.length === 0) return -1;
    let idx = startIdx;
    for (let step = 0; step < items.length; step += 1) {
      idx += delta;
      if (idx < 0 || idx >= items.length) return -1;
      if (!items[idx].disabled) return idx;
    }
    return -1;
  }

  function findFirstEnabledIndex() {
    return items.findIndex((it) => !it.disabled);
  }

  function findLastEnabledIndex() {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (!items[i].disabled) return i;
    }
    return -1;
  }

  function syncTriggerDisplay() {
    const matched = items.find((it) => it.value === currentValue) || items[0] || null;
    labelSpan.textContent = matched ? matched.label : '';
    wrap.dataset.value = currentValue;
    for (let i = 0; i < optionBtns.length; i += 1) {
      const btn = optionBtns[i];
      const selected = items[i]?.value === currentValue;
      btn.setAttribute('aria-selected', String(selected));
      btn.classList.toggle('is-selected', selected);
    }
  }

  function setActiveIndex(idx, shouldScroll = true) {
    if (idx < 0 || idx >= optionBtns.length || items[idx]?.disabled) return;
    activeIdx = idx;
    for (let i = 0; i < optionBtns.length; i += 1) {
      optionBtns[i].classList.toggle('is-active', i === activeIdx);
    }
    const activeBtn = optionBtns[activeIdx];
    if (activeBtn) {
      triggerBtn.setAttribute('aria-activedescendant', activeBtn.id);
      if (shouldScroll && typeof activeBtn.scrollIntoView === 'function') {
        activeBtn.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function updateMenuPlacement() {
    menuEl.style.maxHeight = '';
    const view = d.defaultView || globalThis;
    const vw = Number(view.innerWidth) || 1440;
    const vh = Number(view.innerHeight) || 900;
    const trigRect = triggerBtn.getBoundingClientRect();
    const clipEl = wrap.closest('.of-avatar-fields, .of-boss-hud, .of-drawer, .of-root');
    const clipRect = clipEl ? clipEl.getBoundingClientRect() : { top: 0, bottom: vh, left: 0, right: vw };

    const boundTop = Math.max(4, clipRect.top);
    const boundBottom = Math.min(vh - 4, clipRect.bottom);
    const boundLeft = Math.max(4, clipRect.left);
    const boundRight = Math.min(vw - 4, clipRect.right);

    const spaceBelow = Math.max(0, boundBottom - trigRect.bottom - 8);
    const spaceAbove = Math.max(0, trigRect.top - boundTop - 8);
    const estH = Math.min(224, items.length * 32 + 12);

    const shouldDropUp = preferDropUp
      ? (spaceAbove >= Math.min(estH, 120) || spaceAbove >= spaceBelow)
      : (spaceBelow < Math.min(estH, 180) && spaceAbove > spaceBelow);

    wrap.classList.toggle('is-drop-up', shouldDropUp);

    const availH = shouldDropUp ? spaceAbove : spaceBelow;
    if (availH >= 64 && availH < 224) {
      menuEl.style.maxHeight = `${Math.floor(availH)}px`;
    }

    const menuW = Math.max(trigRect.width, menuEl.offsetWidth || 160);
    const roomRight = boundRight - trigRect.left;
    const roomLeft = trigRect.right - boundLeft;
    wrap.classList.toggle('is-align-right', menuW > roomRight && roomLeft >= roomRight);
  }

  function syncHostStackClass(isOpenNow) {
    const hudHost = wrap.closest('.of-hud-top');
    if (hudHost) {
      hudHost.classList.toggle('has-open-select', isOpenNow);
    }
  }

  function openMenu() {
    if (disabled || open || items.length === 0) return;
    if (manager) manager.activate(ctrl);
    open = true;
    menuEl.hidden = false;
    wrap.classList.add('is-open');
    triggerBtn.setAttribute('aria-expanded', 'true');
    syncHostStackClass(true);
    updateMenuPlacement();
    const curIdx = items.findIndex((it) => it.value === currentValue && !it.disabled);
    const targetIdx = curIdx >= 0 ? curIdx : findFirstEnabledIndex();
    if (targetIdx >= 0) setActiveIndex(targetIdx, true);
    if (d.activeElement !== triggerBtn && typeof triggerBtn.focus === 'function') {
      triggerBtn.focus({ preventScroll: true });
    }
  }

  function closeMenu({ restoreFocus = false } = {}) {
    if (!open) return;
    open = false;
    menuEl.hidden = true;
    wrap.classList.remove('is-open');
    triggerBtn.setAttribute('aria-expanded', 'false');
    triggerBtn.removeAttribute('aria-activedescendant');
    syncHostStackClass(false);
    if (manager) manager.deactivate(ctrl);
    if (restoreFocus && triggerBtn.isConnected && typeof triggerBtn.focus === 'function') {
      triggerBtn.focus();
    }
  }

  function selectValue(nextVal, { triggerChange = true, closeAfter = true } = {}) {
    const targetStr = String(nextVal ?? '');
    const matched = items.find((it) => it.value === targetStr && !it.disabled);
    if (!matched) {
      if (closeAfter) closeMenu({ restoreFocus: true });
      return;
    }
    const changed = currentValue !== matched.value;
    currentValue = matched.value;
    syncTriggerDisplay();
    if (closeAfter) closeMenu({ restoreFocus: true });
    if (triggerChange && changed && onChange) {
      onChange(currentValue, matched);
    }
  }

  function rebuildOptions() {
    menuEl.replaceChildren();
    optionBtns = [];
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      const optBtn = el(d, 'button', 'of-cselect-option');
      optBtn.type = 'button';
      optBtn.id = `${uid}-opt-${i}`;
      optBtn.setAttribute('role', 'option');
      optBtn.dataset.value = it.value;
      optBtn.setAttribute('aria-selected', String(it.value === currentValue));
      optBtn.tabIndex = -1;
      if (it.disabled) {
        optBtn.disabled = true;
        optBtn.setAttribute('aria-disabled', 'true');
      }

      const textSpan = el(d, 'span', 'of-cselect-opt-text', it.label);
      const checkIcon = makeIcon(d, 'check', 12);
      checkIcon.classList.add('of-cselect-check');
      optBtn.append(textSpan, checkIcon);

      optBtn.addEventListener('pointerenter', () => {
        if (!it.disabled) setActiveIndex(i, false);
      });
      optBtn.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
      });
      optBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (!it.disabled) {
          selectValue(it.value, { triggerChange: true, closeAfter: true });
        }
      });

      optionBtns.push(optBtn);
      menuEl.append(optBtn);
    }
    syncTriggerDisplay();
  }

  function handleSelectKeyDown(ev) {
    if (disabled) return;
    const key = ev.key;
    if (key === 'ArrowDown') {
      ev.preventDefault();
      ev.stopPropagation();
      if (!open) {
        openMenu();
      } else {
        const next = findNextEnabledIndex(activeIdx, 1);
        if (next >= 0) setActiveIndex(next, true);
      }
      return;
    }
    if (key === 'ArrowUp') {
      ev.preventDefault();
      ev.stopPropagation();
      if (!open) {
        openMenu();
      } else {
        const prev = findNextEnabledIndex(activeIdx, -1);
        if (prev >= 0) setActiveIndex(prev, true);
      }
      return;
    }
    if (key === 'Home' && open) {
      ev.preventDefault();
      ev.stopPropagation();
      const first = findFirstEnabledIndex();
      if (first >= 0) setActiveIndex(first, true);
      return;
    }
    if (key === 'End' && open) {
      ev.preventDefault();
      ev.stopPropagation();
      const last = findLastEnabledIndex();
      if (last >= 0) setActiveIndex(last, true);
      return;
    }
    if (key === 'Enter' || key === ' ') {
      ev.preventDefault();
      ev.stopPropagation();
      if (!open) {
        openMenu();
      } else if (activeIdx >= 0 && items[activeIdx] && !items[activeIdx].disabled) {
        selectValue(items[activeIdx].value, { triggerChange: true, closeAfter: true });
      }
      return;
    }
    if (key === 'Escape' && open) {
      ev.preventDefault();
      ev.stopPropagation();
      closeMenu({ restoreFocus: true });
      return;
    }
    if (key === 'Tab' && open) {
      closeMenu({ restoreFocus: false });
    }
  }

  triggerBtn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (open) closeMenu({ restoreFocus: false });
    else openMenu();
  });
  triggerBtn.addEventListener('keydown', handleSelectKeyDown);
  menuEl.addEventListener('keydown', handleSelectKeyDown);

  currentValue = resolveValidValue(cfg.value);
  rebuildOptions();

  const ctrl = {
    el: wrap,
    trigger: triggerBtn,
    menu: menuEl,
    getValue() {
      return currentValue;
    },
    setValue(nextVal, { silent = true } = {}) {
      const resolved = resolveValidValue(nextVal);
      if (!resolved && items.length === 0) {
        currentValue = '';
        syncTriggerDisplay();
        return;
      }
      selectValue(resolved, { triggerChange: !silent, closeAfter: false });
    },
    setOptions(nextOptions, nextValue = undefined) {
      items = normalizeSelectOptions(nextOptions);
      currentValue = resolveValidValue(nextValue !== undefined ? nextValue : currentValue);
      rebuildOptions();
      if (open) updateMenuPlacement();
    },
    open: openMenu,
    close: closeMenu,
    isOpen() {
      return open;
    },
    setDisabled(flag) {
      disabled = Boolean(flag);
      triggerBtn.disabled = disabled;
      if (disabled) closeMenu({ restoreFocus: false });
    },
  };

  wrap.getValue = ctrl.getValue;
  wrap.setValue = ctrl.setValue;
  wrap.setOptions = ctrl.setOptions;
  wrap.openSelect = ctrl.open;
  wrap.closeSelect = ctrl.close;

  return ctrl;
}

// Host handler table and the prefs the controller boots with (pure: they close over nothing)

function mergeHandlers(opts, h) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const c = h && typeof h === 'object' ? h : {};
  return {
    approvalFeed: c.approvalFeed || null,
    onApprovalReady: c.onApprovalReady || null,
    onLoadBlockedAsks: c.onLoadBlockedAsks || null,
    onAnswerBlockedAsk: c.onAnswerBlockedAsk || null,
    onSavePrefs: c.onSavePrefs || o.onSavePrefs || null,
    onDispatch: c.onDispatch || o.onDispatch || null,
    onTaskState: c.onTaskState || o.onTaskState || null,
    onNudge: c.onNudge || o.onNudge || null,
    onOpenTask: c.onOpenTask || o.onOpenTask || null,
    onLoadDashboard: c.onLoadDashboard || o.onLoadDashboard || null,
    onLoadDecisions: c.onLoadDecisions || o.onLoadDecisions || null,
    onBotTalk: c.onBotTalk || o.onBotTalk || null,
    onSelectPipeline: c.onSelectPipeline || o.onSelectPipeline || null,
    onRefresh: c.onRefresh || o.onRefresh || null,
    onNotice: c.onNotice || o.onNotice || null,
    onRegisterCommands: c.onRegisterCommands || o.onRegisterCommands || null,
    onFocusProject: c.onFocusProject || o.onFocusProject || null,
  };
}

function normalizeFloorPacksPrefs(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const fk = String(k || '').trim();
    const pid = typeof v === 'string' ? v.trim().toLowerCase() : '';
    if (/^[0-9]$/.test(fk) && /^[a-z0-9][a-z0-9_-]{1,39}$/.test(pid)) {
      out[fk] = pid;
    }
  }
  return out;
}

function normalizeInitialPrefs(raw) {
  const p = raw && typeof raw === 'object' ? raw : {};
  const rawType = typeof p.office_type === 'string' ? p.office_type.trim().toLowerCase() : '';
  const officeType = /^[a-z0-9][a-z0-9_-]{1,39}$/.test(rawType) ? rawType : DEFAULT_OFFICE_PACK_ID;
  return {
    camera: {
      follow_boss: p.camera?.follow_boss !== false,
      default_zoom: Number.isFinite(Number(p.camera?.default_zoom)) ? Number(p.camera.default_zoom) : CAMERA_LIMITS.defaultZoom,
      minimap_open: p.camera?.minimap_open !== false,
    },
    display: {
      active_projects_only: Boolean(p.display?.active_projects_only),
      show_path_preview: p.display?.show_path_preview !== false,
      hidden_empty_projects: normalizeHiddenEmptyProjects(p.display?.hidden_empty_projects),
    },
    audio: {
      sfx_enabled: Boolean(p.audio?.sfx_enabled),
      bgm_enabled: Boolean(p.audio?.bgm_enabled),
      sfx_volume: Number.isFinite(Number(p.audio?.sfx_volume)) ? Number(p.audio.sfx_volume) : 0.6,
      bgm_volume: Number.isFinite(Number(p.audio?.bgm_volume)) ? Number(p.audio.bgm_volume) : 0.35,
    },
    boss_avatar: normalizeBossPrefs(p.boss_avatar),
    agent_characters: normalizeAgentCharactersPrefs(p.agent_characters),
    company_sign: normalizeCompanySignPrefs(p.company_sign),
    lounge_tv: normalizeLoungeTvPrefs(p.lounge_tv),
    office_type: officeType,
    floor_packs: normalizeFloorPacksPrefs(p.floor_packs),
  };
}

// Module-private in the old single file; the split modules import them from here
export {
  DECISION_CAT_ZH, DECISION_AUTH_ZH, DRAG_THRESHOLD_PX, MINIMAP_W, MINIMAP_H, DEFAULT_BOSS_PREFS,
  isValidCharacterId, resolveMovementKey, normalizeAgentCharactersPrefs, SIGN_STYLES, SIGN_STYLE_LABELS,
  SIGN_COLORS, SIGN_PATHLIKE_RE, YT_VIDEO_ID_RE, HAIR_LABELS, TOP_LABELS, PANTS_LABELS, SHOE_LABELS, ACCESSORY_LABELS,
  HEALTH_ZH, ATTN_CAT_ZH, PR_CI_ZH, STATE_ZH, untrackedStageLabel, HOTKEYS_AUTO_HIDE_MS, HOTKEYS_FADE_MS, el, makeIcon, isTypingTarget,
  normalizeBossPrefs, bossPrefsToAvatarOverrides, normalizeCompanySignPrefs, parseYouTubeTargetClient,
  buildSafeYouTubeEmbedSrc, normalizeLoungeTvPrefs, resolveBlueprint, buildProjectCatalog, filterDeckAttention,
  buildDeckProjectHealthList, extractUnmetParents,
  nextStageActionFor, buildAgentPortraitEl, drawPortraitCanvas, createSelectManager, ELEVATOR_REACH_PX, nextSelectUid,
  mergeHandlers, normalizeInitialPrefs, MAX_HIDDEN_EMPTY_PROJECTS, normalizeHiddenEmptyProjects,
  canHideEmptyProject, reconcileHiddenProjects, resolveHiddenProjectEntries,
  resolveProjectFocusFloor, findProjectFocusRoom,
  trMap, localizeLightingMode, localizeEActionLabel, localizeAskSourceLabel, localizeAskAnsweredToast,
  localizeBotTalkToast, localizeAskErrorDetail, localizeAskAnswerPayload, syncOfficeI18n,
};
