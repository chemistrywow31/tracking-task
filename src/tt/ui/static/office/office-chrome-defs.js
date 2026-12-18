// Shared definitions of the Office World view (?view=office): label tables, pixel icon paths, small DOM helpers,
// prefs normalizers, the pure decision helpers the unit tests import and the custom dropdown widget.
// Pure native ES Module: strict DOM APIs + textContent only, zero Unicode So emoji.
// Leaf of the office-view family: it imports the engine modules only, so no sibling can close an import cycle.

import {
  HAIR_STYLES,
  TOP_STYLES,
  PANTS_STYLES,
  SHOE_STYLES,
  ACCESSORIES,
  VALID_CHARACTER_IDS,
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

const VALID_CHARACTER_ID_SET = new Set(VALID_CHARACTER_IDS);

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
    if (id && val && VALID_CHARACTER_ID_SET.has(val)) {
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
    character_id: VALID_CHARACTER_ID_SET.has(rawChar) ? rawChar : '',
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
    return { ok: false, error: '請輸入有效的 YouTube 網址或 11 碼影片 ID' };
  }
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: true, videoId: '', playlistId: '', canonicalUrl: '' };
  }
  if (trimmed.length > 512) {
    return { ok: false, error: '網址長度過長，請貼上標準 YouTube 影片連結' };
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
    return { ok: false, error: '請輸入標準 HTTPS YouTube 網址或 11 碼影片 ID' };
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    return { ok: false, error: '僅支援標準 HTTPS 官方 YouTube 網址' };
  }
  const host = parsed.hostname.toLowerCase();
  if (!YT_ALLOWED_HOSTS.has(host)) {
    return { ok: false, error: '僅支援官方 YouTube 網域（youtube.com / youtu.be）' };
  }
  const segs = parsed.pathname.split('/').filter(Boolean);
  let videoId = '';
  if (host === 'youtu.be') {
    if (segs.length !== 1) {
      return { ok: false, error: 'youtu.be 短網址格式不正確' };
    }
    videoId = segs[0];
  } else if (segs.length === 1 && segs[0] === 'watch') {
    videoId = parsed.searchParams.get('v') || '';
  } else if (segs.length === 2 && (segs[0] === 'live' || segs[0] === 'shorts' || segs[0] === 'embed')) {
    videoId = segs[1];
  } else {
    return { ok: false, error: '僅支援 watch、live、shorts、embed 或 youtu.be 影片網址' };
  }
  if (!YT_VIDEO_ID_RE.test(videoId)) {
    return { ok: false, error: 'YouTube 影片 ID 格式不正確（須為 11 碼）' };
  }
  let playlistId = '';
  const rawList = parsed.searchParams.get('list') || '';
  if (rawList) {
    if (!YT_PLAYLIST_ID_RE.test(rawList)) {
      return { ok: false, error: 'YouTube 播放清單 ID 格式不正確' };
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

function resolveBlueprint(options) {
  const list = Array.isArray(options?.pipelines) ? options.pipelines : [];
  const wantId = options?.pipelineId || options?.defaultPipeline || 'software-factory';
  const found = list.find((p) => p && p.id === wantId)
    || list.find((p) => p && p.id === options?.defaultPipeline)
    || list[0];
  return found || DEFAULT_OFFICE_BLUEPRINT;
}

function buildProjectCatalog(tasks, options) {
  const archived = new Set(Array.isArray(options?.archivedProjects) ? options.archivedProjects : []);
  const meta = options?.projectMeta && typeof options.projectMeta === 'object' ? options.projectMeta : {};
  const map = new Map();

  for (const [id, info] of Object.entries(meta)) {
    if (!id || archived.has(id) || info?.archived) continue;
    map.set(id, { id, label: String(info?.label || info?.name || id) });
  }
  const dashProjs = Array.isArray(options?.dashboard?.projects) ? options.dashboard.projects : [];
  for (const p of dashProjs) {
    if (!p || !p.id || archived.has(p.id) || p.archived) continue;
    if (!map.has(p.id)) map.set(p.id, { id: p.id, label: String(p.label || p.id) });
  }
  for (const t of Array.isArray(tasks) ? tasks : []) {
    const pid = String(t?.project || '').trim();
    if (!pid || archived.has(pid)) continue;
    if (!map.has(pid)) map.set(pid, { id: pid, label: pid });
  }
  const workers = Array.isArray(options?.senseData?.active_workers) ? options.senseData.active_workers : [];
  for (const w of workers) {
    const pid = typeof w === 'object' && w?.project ? String(w.project).trim() : '';
    if (!pid || archived.has(pid)) continue;
    if (!map.has(pid)) map.set(pid, { id: pid, label: pid });
  }

  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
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
  const stages = Array.isArray(blueprint?.stages) ? blueprint.stages : DEFAULT_OFFICE_BLUEPRINT.stages;
  const workStages = stages.filter((s) => s && s.staffing !== 'terminal');
  const curStage = String(task?.stage || '').toLowerCase();
  const idx = workStages.findIndex((s) => s.key === curStage);
  if (st === 'review') {
    return { label: '核准上線', nextState: 'closed', nextStage: 'done' };
  }
  if (idx >= 0 && idx < workStages.length - 1) {
    const next = workStages[idx + 1];
    const nextState = next.state_hint === 'review' ? 'review' : 'running';
    return { label: `進 ${next.short_label || next.label}`, nextState, nextStage: next.key };
  }
  return { label: '送審查', nextState: 'review', nextStage: 'review' };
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
// seated) -> room the Boss stands in / next to -> last selected room -> Boss suite.
export function resolveOfficeEAction(ctx = {}) {
  if (ctx.focusRoomId) return { type: 'room', roomId: ctx.focusRoomId };
  if (ctx.hoverRoomId) return { type: 'room', roomId: ctx.hoverRoomId };
  if (ctx.nearElevator && Number(ctx.totalFloors) > 1) return { type: 'elevator', roomId: null };
  if (ctx.nearBossChair) return { type: 'sit', roomId: null };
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
});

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

export const ASK_ANSWER_MAX_CHARS = 2000;
export const ASK_OPTION_MAX_CHARS = 300;
export const DECK_ASK_PREVIEW = 3;
export const BLOCKED_ASKS_STALE_MS = 12000;

// A request id the server accepts (8-64 of [A-Za-z0-9_-], never starting with "-"), with or without crypto.randomUUID
export function makeAskRequestId(cryptoObj = globalThis.crypto, now = Date.now(), rand = Math.random) {
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') return cryptoObj.randomUUID();
  const tail = Array.from({ length: 3 }, () => Math.floor(rand() * 0xffffffff).toString(36)).join('');
  return `ask-${Math.max(0, Math.floor(now)).toString(36)}-${tail}`.slice(0, 64);
}

// P2-10: one request id per draft. Sending the same draft again (a retry after a network error or a timeout) reuses
// the id, so a first attempt that did reach the server is answered from its record instead of creating a second
// task or a second reply. The id changes only when the content does; the caller drops the slot after an HTTP 200.
// `slot` is { requestId, signature } or null; `makeId` may return '' when no id can be made (then none is sent).
export function resolveDraftRequestId(slot, signature, makeId) {
  if (slot && typeof slot.requestId === 'string' && slot.requestId && slot.signature === signature) return slot;
  const made = typeof makeId === 'function' ? makeId() : '';
  return { requestId: typeof made === 'string' ? made : '', signature };
}

// Everything a briefing sends except its request id: two sends with the same signature are the same draft
export function botTalkSignature(payload = {}) {
  return JSON.stringify([
    payload.message, payload.project, payload.target_role, payload.agent_id, payload.agent_name, payload.priority,
  ]);
}

// What the toast says after a briefing. "queued" means the send is still on its way (its real result lands in
// the task's events), so it is never worded as a hand-off that already happened
export function formatBotTalkToast(res, fallbackLabel = '') {
  const label = res?.task_id || fallbackLabel || '';
  const status = res?.relay?.status || 'task_only';
  if (status === 'queued') return `已建立任務並排入送出佇列（${res?.relay?.target || label}）`;
  if (status === 'dispatched') return `已建立任務並背景喚醒（${label}）`;
  return `已建立任務排隊（${label}）`;
}

// Same for an answer to a blocked ask: the POST body without its request id
export function askAnswerSignature(payload = {}) {
  const { request_id: _ignored, ...rest } = payload || {};
  return JSON.stringify(Object.keys(rest).sort().map((k) => [k, rest[k]]));
}

// The bot-talk endpoint only takes a UUID; without crypto.randomUUID the request goes out with no id at all
export function makeBotTalkRequestId(cryptoObj = globalThis.crypto) {
  return cryptoObj && typeof cryptoObj.randomUUID === 'function' ? cryptoObj.randomUUID() : '';
}

// Options grouped by the sub-question they answer (one pick per group); `index` is the option's place in ask.options
export function groupAskOptions(options) {
  const groups = [];
  const byKey = new Map();
  (Array.isArray(options) ? options : []).forEach((opt, index) => {
    if (!opt || typeof opt.label !== 'string' || !opt.label.trim()) return;
    const key = Number.isInteger(opt.group_index) ? opt.group_index : 0;
    if (!byKey.has(key)) {
      const group = { key, question: typeof opt.group === 'string' ? opt.group : '', options: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    byKey.get(key).options.push({
      index,
      label: opt.label,
      detail: typeof opt.detail === 'string' ? opt.detail : '',
      recommended: opt.recommended === true,
    });
  });
  return groups;
}

// The picked options on one line: the label alone for a single question, "question：label；…" for several
export function describeAskPicks(ask, picks) {
  const groups = groupAskOptions(ask?.options);
  const chosen = [];
  for (const group of groups) {
    const picked = group.options.find((o) => o.index === (picks || {})[group.key]);
    if (!picked) continue;
    chosen.push(groups.length > 1 && group.question ? `${group.question}：${picked.label}` : picked.label);
  }
  return chosen.join('；').slice(0, ASK_OPTION_MAX_CHARS);
}

// The POST body for one answer, or the reason it cannot be sent yet
export function buildAskAnswerPayload(ask, draft, requestId) {
  if (!ask || typeof ask.ask_id !== 'string') return { ok: false, error: '找不到這則提問，請重新整理' };
  const text = String(draft?.text || '').trim();
  const selected = describeAskPicks(ask, draft?.picks);
  if (!text && !selected) {
    return { ok: false, error: groupAskOptions(ask.options).length > 0 ? '請先選一個選項或輸入回覆' : '請先輸入回覆內容' };
  }
  if (text.length > ASK_ANSWER_MAX_CHARS) {
    return { ok: false, error: `回覆請控制在 ${ASK_ANSWER_MAX_CHARS} 字以內（目前 ${text.length} 字）` };
  }
  const payload = { kind: ask.kind, ask_id: ask.ask_id, selected_option: selected, answer_text: text, request_id: requestId };
  if (ask.kind === 'runner_item') {
    payload.bot_name = ask.bot_name;
    payload.item_number = ask.item_number;
  } else if (ask.kind === 'runner_gate') {
    payload.gate_id = ask.gate_id;
  } else if (ask.kind === 'tt_task') {
    payload.task_id = ask.task_id;
  } else {
    return { ok: false, error: '這類提問無法在這裡回覆' };
  }
  return { ok: true, payload };
}

// Asked by an agent (a card of its own) vs. a tracked task waiting on the owner (answered from its own row)
export function splitBlockedAsks(asks) {
  const cards = [];
  const taskAsks = new Map();
  for (const ask of Array.isArray(asks) ? asks : []) {
    if (!ask || typeof ask.ask_id !== 'string' || ask.can_answer === false) continue;
    if (ask.kind === 'tt_task') {
      if (ask.task_id) taskAsks.set(String(ask.task_id), ask);
    } else if (ask.kind === 'runner_item' || ask.kind === 'runner_gate') {
      cards.push(ask);
    }
  }
  return { cards, taskAsks };
}

export function asksForProject(cards, projectId) {
  if (!projectId) return [];
  return (Array.isArray(cards) ? cards : []).filter((a) => a && a.project === projectId);
}

// Who is asking, as shown on the card and in the toast
export function askSourceLabel(ask) {
  return ask?.bot_name || ask?.project || (ask?.kind === 'runner_gate' ? '決策關卡' : '任務');
}

// What the toast says after an answer: it only claims a wake-up when one was really dispatched
export function formatAskAnsweredToast(result, ask) {
  const who = result?.bot_name || askSourceLabel(ask);
  if (result?.delivery === 'dispatched') return `已回覆 ${who} 並喚醒繼續處理`;
  return `已記錄回覆：${ask?.title || who}（尚未設定喚醒通道）`;
}

// Changes whenever a card built for this ask would look different
export function askSignature(ask, draft) {
  return JSON.stringify([
    ask?.title, ask?.context, ask?.question, ask?.updated_at, ask?.snoozed === true, ask?.project, ask?.bot_name,
    (Array.isArray(ask?.options) ? ask.options : []).map((o) => [o?.label, o?.detail, o?.recommended === true, o?.group_index]),
    draft?.submitting === true, draft?.error || '',
  ]);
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

// The bot-talk API takes one line of text (control characters, line breaks included, are refused). A briefing written
// on several lines is sent with its lines joined by a full-width slash, so each line stays readable as its own item.
export const BRIEFING_MAX_CHARS = 500;
export const BRIEFING_LINE_JOINER = ' ／ ';

export function flattenBriefing(text) {
  return String(text ?? '')
    .split(/\r\n|\r|\n/)
    // eslint-disable-next-line no-control-regex
    .map((line) => line.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(BRIEFING_LINE_JOINER);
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
    verbs.push({ kind: 'goto', id, label: `前往 ${String(p.label || id)}` });
  }
  const seenBots = new Set();
  for (const b of Array.isArray(bots) ? bots : []) {
    const id = String(b?.id || '').trim();
    const name = String(b?.name || '').trim();
    if (!id || !name || seenBots.has(name)) continue;
    seenBots.add(name);
    verbs.push({ kind: 'talk', id, label: `派工給 ${name}` });
  }
  const mode = normalizeLightingMode(lightingMode);
  const next = nextLightingMode(mode);
  verbs.push({ kind: 'lighting', next, label: `切日夜（${LIGHTING_MODE_ZH[mode]} → ${LIGHTING_MODE_ZH[next]}）` });
  const floors = Math.max(1, Math.floor(Number(totalFloors) || 1));
  if (floors > 1) {
    const cur = ((Math.floor(Number(floorIndex) || 0) % floors) + floors) % floors;
    const to = (cur + 1) % floors;
    verbs.push({ kind: 'floor', next: to, label: `切樓層（F${cur + 1} → F${to + 1}）` });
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
  VALID_CHARACTER_ID_SET, resolveMovementKey, normalizeAgentCharactersPrefs, SIGN_STYLES, SIGN_STYLE_LABELS,
  SIGN_COLORS, SIGN_PATHLIKE_RE, YT_VIDEO_ID_RE, HAIR_LABELS, TOP_LABELS, PANTS_LABELS, SHOE_LABELS, ACCESSORY_LABELS,
  HEALTH_ZH, ATTN_CAT_ZH, PR_CI_ZH, STATE_ZH, HOTKEYS_AUTO_HIDE_MS, HOTKEYS_FADE_MS, el, makeIcon, isTypingTarget,
  normalizeBossPrefs, bossPrefsToAvatarOverrides, normalizeCompanySignPrefs, parseYouTubeTargetClient,
  buildSafeYouTubeEmbedSrc, normalizeLoungeTvPrefs, resolveBlueprint, buildProjectCatalog, extractUnmetParents,
  nextStageActionFor, buildAgentPortraitEl, drawPortraitCanvas, createSelectManager, ELEVATOR_REACH_PX, nextSelectUid,
  mergeHandlers, normalizeInitialPrefs,
};
