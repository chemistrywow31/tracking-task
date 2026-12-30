// 8-Bit Bauhaus Dynamic Pipeline Studio Floor — procedural 480x176 pixel-art diorama engine.
// Pure Canvas 2D integer-pixel rendering (no blur/glow gradients, no external URLs, no Unicode So).
// Supports 3..8 dynamic pipeline stages via blueprint geometry, parameterized room renderers,
// multi-bay per-project staffing, dynamic staging shelves, and real event-driven conveyor physics.

import { getLang, localizeBuiltinPipeline, stageLabel, t } from './i18n.js';

export const STAGE_W = 480;
export const STAGE_H = 176;
export const BAY_COUNT = 6;
export const BAY_W = STAGE_W / BAY_COUNT; // Legacy average width (80); use computePipelineGeometry / BAY_RECTS
export const FPS_INTERVAL_MS = 84; // ~12 FPS stepped retro cadence

export const DEFAULT_SOFTWARE_BLUEPRINT = Object.freeze({
  id: 'software-factory',
  name: '軟體工程產線',
  theme: 'factory',
  builtin: true,
  sensing: Object.freeze({ worktree_roles: true, pr_ci: true }),
  fast_tracks: Object.freeze(['C0', 'C1']),
  stages: Object.freeze([
    Object.freeze({
      key: 'spec',
      label: '指揮官室',
      short_label: '規劃',
      room: 'exec_suite',
      staffing: 'singleton',
      state_hint: 'running',
      shelf_label: '待切分貨架',
      short_shelf_label: '待切分',
      keywords: Object.freeze(['規劃', '規格', '調研', '設計', '拆刀', '盤點', '藍圖', 'spec', 'plan']),
    }),
    Object.freeze({
      key: 'dev',
      label: '專案開發線',
      short_label: '開發',
      room: 'multi_desk',
      staffing: 'per_project',
      state_hint: 'running',
      shelf_label: '待開發貨架',
      short_shelf_label: '待開發',
      keywords: Object.freeze(['開發', '實作', '修復', '重構', '編碼', '切版', '實裝', 'implement', 'build', 'code', 'fix']),
    }),
    Object.freeze({
      key: 'test',
      label: '測試台',
      short_label: '測試',
      room: 'studio_lab',
      staffing: 'singleton',
      state_hint: 'running',
      shelf_label: '待測試貨架',
      short_shelf_label: '待測試',
      keywords: Object.freeze(['測試', '實測', '驗證', '驗收', '煙霧', '截圖', '回歸', 'ci', 'pytest', 'vitest', 'unittest', 'smoke', 'e2e']),
    }),
    Object.freeze({
      key: 'review',
      label: '審查關',
      short_label: '審查',
      room: 'review_gallery',
      staffing: 'singleton',
      state_hint: 'review',
      shelf_label: '待審查貨架',
      short_shelf_label: '待審查',
      keywords: Object.freeze(['審查', '審核', '架構審', '獨立審', 'review', '終審']),
    }),
    Object.freeze({
      key: 'deploy',
      label: 'SRE 部署',
      short_label: '部署',
      room: 'studio_lab',
      staffing: 'singleton',
      state_hint: 'running',
      shelf_label: '待部署貨架',
      short_shelf_label: '待部署',
      keywords: Object.freeze([
        '部署', '上線', '發布', '維運', '重啟', '巡檢', '事故', '憑證',
        'sre', 'deploy', 'release', 'rollout', 'ops',
      ]),
    }),
    Object.freeze({
      key: 'done',
      label: '出貨口',
      short_label: '交付',
      room: 'publish_gate',
      staffing: 'terminal',
      state_hint: 'closed',
      shelf_label: '',
      short_shelf_label: '',
      keywords: Object.freeze([]),
    }),
  ]),
});

export const BUILTIN_BLUEPRINTS = Object.freeze({
  'software-factory': Object.freeze({
    id: 'software-factory',
    name: '軟體工程產線',
    theme: 'factory',
    builtin: true,
    sensing: Object.freeze({ worktree_roles: true, pr_ci: true }),
    fast_tracks: Object.freeze(['C0', 'C1']),
    stages: Object.freeze([
      Object.freeze({
        key: 'dispatch',
        label: '總指揮派工',
        short_label: '派工',
        room: 'exec_suite',
        staffing: 'singleton',
        state_hint: 'running',
        shelf_label: '待派工貨架',
        short_shelf_label: '待派工',
        keywords: Object.freeze(['派工', '受理', '分流', '分派', 'dispatch', 'triage', 'assign']),
      }),
      ...DEFAULT_SOFTWARE_BLUEPRINT.stages,
    ]),
  }),
  'content-studio': Object.freeze({
    id: 'content-studio',
    name: '內容影音工作坊',
    theme: 'factory',
    builtin: true,
    sensing: Object.freeze({ worktree_roles: false, pr_ci: false }),
    fast_tracks: Object.freeze([]),
    stages: Object.freeze([
      Object.freeze({
        key: 'research',
        label: '選題調研',
        short_label: '選題',
        room: 'exec_suite',
        staffing: 'singleton',
        state_hint: 'running',
        shelf_label: '待選題貨架',
        short_shelf_label: '待選題',
        keywords: Object.freeze(['選題', '調研', '企劃', '靈感', '研究', 'research', 'topic']),
      }),
      Object.freeze({
        key: 'draft',
        label: '腳本撰寫',
        short_label: '撰寫',
        room: 'multi_desk',
        staffing: 'per_project',
        state_hint: 'running',
        shelf_label: '待撰寫貨架',
        short_shelf_label: '待撰寫',
        keywords: Object.freeze(['腳本', '撰寫', '初稿', '文案', '大綱', 'draft', 'script']),
      }),
      Object.freeze({
        key: 'produce',
        label: '剪輯後製',
        short_label: '後製',
        room: 'studio_lab',
        staffing: 'per_project',
        state_hint: 'running',
        shelf_label: '待後製貨架',
        short_shelf_label: '待後製',
        keywords: Object.freeze(['剪輯', '後製', '配音', '字幕', '封面', '拍攝', 'produce', 'edit']),
      }),
      Object.freeze({
        key: 'approve',
        label: '校稿終審',
        short_label: '審核',
        room: 'review_gallery',
        staffing: 'singleton',
        state_hint: 'review',
        shelf_label: '待審核貨架',
        short_shelf_label: '待審核',
        keywords: Object.freeze(['校稿', '終審', '審核', '複查', 'approve', 'proofread']),
      }),
      Object.freeze({
        key: 'publish',
        label: '上架發布',
        short_label: '發布',
        room: 'publish_gate',
        staffing: 'terminal',
        state_hint: 'closed',
        shelf_label: '',
        short_shelf_label: '',
        keywords: Object.freeze([]),
      }),
    ]),
  }),
  'ops-desk': Object.freeze({
    id: 'ops-desk',
    name: '輕量營運作業流',
    theme: 'factory',
    builtin: true,
    sensing: Object.freeze({ worktree_roles: false, pr_ci: false }),
    fast_tracks: Object.freeze([]),
    stages: Object.freeze([
      Object.freeze({
        key: 'intake',
        label: '收件分派',
        short_label: '收件',
        room: 'exec_suite',
        staffing: 'singleton',
        state_hint: 'running',
        shelf_label: '待收件貨架',
        short_shelf_label: '待收件',
        keywords: Object.freeze(['收件', '分派', '受理', '評估', 'intake', 'triage']),
      }),
      Object.freeze({
        key: 'execute',
        label: '專案執行',
        short_label: '執行',
        room: 'multi_desk',
        staffing: 'per_project',
        state_hint: 'running',
        shelf_label: '待執行貨架',
        short_shelf_label: '待執行',
        keywords: Object.freeze(['執行', '處理', '跟進', '作業', 'execute', 'handle']),
      }),
      Object.freeze({
        key: 'done',
        label: '完成歸檔',
        short_label: '歸檔',
        room: 'publish_gate',
        staffing: 'terminal',
        state_hint: 'closed',
        shelf_label: '',
        short_shelf_label: '',
        keywords: Object.freeze([]),
      }),
    ]),
  }),
});

// Unified canonical 7-stage software blueprint alias (no duplicate definition).
export const STUDIO_DEFAULT_SOFTWARE_BLUEPRINT = BUILTIN_BLUEPRINTS['software-factory'];

export const BAY_RECTS = Object.freeze([
  Object.freeze({ index: 0, x: 0, w: 68, cx: 34 }),
  Object.freeze({ index: 1, x: 68, w: 128, cx: 132 }),
  Object.freeze({ index: 2, x: 196, w: 70, cx: 231 }),
  Object.freeze({ index: 3, x: 266, w: 72, cx: 302 }),
  Object.freeze({ index: 4, x: 338, w: 74, cx: 375 }),
  Object.freeze({ index: 5, x: 412, w: 68, cx: 446 }),
]);

export const BAYS = Object.freeze([
  { index: 0, key: 'spec', filter: 'spec', code: '01', label: '指揮官室' },
  { index: 1, key: 'dev', filter: 'dev', code: '02', label: '專案開發線' },
  { index: 2, key: 'test', filter: 'test', code: '03', label: '測試台' },
  { index: 3, key: 'review', filter: 'review', code: '04', label: '審查關' },
  { index: 4, key: 'deploy', filter: 'deploy', code: '05', label: 'SRE 部署' },
  { index: 5, key: 'done', filter: null, code: '06', label: '出貨口' },
]);

export const SHELVES = Object.freeze([
  Object.freeze({ index: 0, key: 'spec_queue', stage: 'spec', targetBay: 0, label: '待切分貨架', shortLabel: '待切分', x: 2, y: 88, w: 16, h: 44, cx: 10, pinX: 10, pinY: 78, align: 'left' }),
  Object.freeze({ index: 1, key: 'dev_queue', stage: 'dev', targetBay: 1, label: '待開發貨架', shortLabel: '待開發', x: 60, y: 88, w: 16, h: 44, cx: 68, pinX: 68, pinY: 78, align: 'center' }),
  Object.freeze({ index: 2, key: 'test_queue', stage: 'test', targetBay: 2, label: '待測試貨架', shortLabel: '待測試', x: 188, y: 88, w: 16, h: 44, cx: 196, pinX: 196, pinY: 78, align: 'center' }),
  Object.freeze({ index: 3, key: 'review_queue', stage: 'review', targetBay: 3, label: '待審查貨架', shortLabel: '待審查', x: 258, y: 88, w: 16, h: 44, cx: 266, pinX: 266, pinY: 78, align: 'center' }),
  Object.freeze({ index: 4, key: 'deploy_queue', stage: 'deploy', targetBay: 4, label: '待部署貨架', shortLabel: '待部署', x: 330, y: 88, w: 16, h: 44, cx: 338, pinX: 338, pinY: 78, align: 'center' }),
]);

const GOLDEN_STAGE_KEYS = Object.freeze(['spec', 'dev', 'test', 'review', 'deploy', 'done']);
const GOLDEN_WIDTHS = Object.freeze([68, 128, 70, 72, 74, 68]);
const GOLDEN_7_STAGE_KEYS = Object.freeze(['dispatch', 'spec', 'dev', 'test', 'review', 'deploy', 'done']);
const GOLDEN_7_WIDTHS = Object.freeze([58, 56, 120, 62, 62, 62, 60]);
const MIN_STAGE_W = 64;
const MIN_PER_PROJECT_W = 112;
const DEFAULT_STAGE_WEIGHTS = Object.freeze({
  per_project: 1.75,
  singleton: 1.0,
  terminal: 0.9,
});
const ROOM_ACCENT_INDEX = Object.freeze({
  exec_suite: 0,
  multi_desk: 1,
  studio_lab: 2,
  review_gallery: 3,
  publish_gate: 4,
});
const VALID_ROOM_SET = new Set(Object.keys(ROOM_ACCENT_INDEX));

const SHELF_REVIEW_RE = /審查|審核|架構審|獨立審|code\s*review|\breview\b|終審/i;
const SHELF_DEPLOY_RE = /部署|上線|發布|維運|重啟|巡檢|事故|憑證|\bsre\b|\bdeploy\b|\brelease\b|\brollout\b|\bops\b/i;
const SHELF_TEST_RE = /測試|實測|驗證(?!策略|計畫|條件|標準|邊界)|驗收(?!條件|標準|邊界)|煙霧|冒煙|包版|截圖|回歸|\bci\b|pytest|vitest|unittest|smoke|\be2e\b/i;
const SHELF_SPEC_RE = /規劃|規格|調研|設計|拆刀|盤點|藍圖|\bspec\b|\bplan\b/i;
const SHELF_DISPATCH_RE = /總指揮|受理|分流|分派|\bdispatch\b|\btriage\b|\bassign\b/i;

const WORKER_STAGE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,24}$/;
const WORKER_EXPLICIT_ROLE_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*?[-_](dispatch|triage|assign|rev|review|test|qa|e2e|spec|plan|grill|dev|sre|deploy)(?:[-_]|$)/i;
const WORKER_EXPLICIT_ROLE_STAGE = Object.freeze({
  dispatch: 'dispatch',
  triage: 'dispatch',
  assign: 'dispatch',
  rev: 'review',
  review: 'review',
  test: 'test',
  qa: 'test',
  e2e: 'test',
  spec: 'spec',
  plan: 'spec',
  grill: 'spec',
  dev: 'dev',
  sre: 'deploy',
  deploy: 'deploy',
});
const WORKER_DISPATCH_RE = /(?:^|[-_/])(?:dispatch|triage|assign)(?:$|[-_/])/i;
const WORKER_REVIEW_RE = /(?:^|[-_/])(?:rev|review|verifier)(?:$|[-_/])|reviewer|verify[-_]pr/i;
const WORKER_TEST_RE = /(?:^|[-_/])(?:test|qa|e2e|smoke|verify)(?:$|[-_/])/i;
const WORKER_SPEC_RE = /(?:^|[-_/])(?:spec|plan|grill|design)(?:$|[-_/])/i;
const WORKER_DEPLOY_RE = /(?:^|[-_/])(?:sre|deploy|deployer|rollout)(?:$|[-_/])/i;
const WORKER_DEV_RE = /(?:^|[-_/])(?:dev|develop)(?:$|[-_/])/i;

export const CATCHUP_STORAGE_KEY = 'tt.studio.catchup_seen.v1';
const CATCHUP_WINDOW_SEC = 20;
const CATCHUP_MAX_ITEMS = 2;
const CATCHUP_SEEN_CAP = 50;
const COMMANDER_STAGGER_FRAMES = 10;
const MAX_DISPATCH_BATCH = 4;

export function inferWorkerStage(worktreeName, options = {}) {
  const fallback = (options && typeof options === 'object' && Object.prototype.hasOwnProperty.call(options, 'fallback'))
    ? options.fallback
    : 'dev';
  const raw = String(worktreeName || '').trim();
  if (!raw) return fallback;
  const explicit = WORKER_EXPLICIT_ROLE_RE.exec(raw);
  if (explicit) {
    return WORKER_EXPLICIT_ROLE_STAGE[explicit[1].toLowerCase()] || fallback;
  }
  if (WORKER_REVIEW_RE.test(raw)) return 'review';
  if (WORKER_TEST_RE.test(raw)) return 'test';
  if (WORKER_DISPATCH_RE.test(raw)) return 'dispatch';
  if (WORKER_SPEC_RE.test(raw)) return 'spec';
  if (WORKER_DEPLOY_RE.test(raw)) return 'deploy';
  if (WORKER_DEV_RE.test(raw)) return 'dev';
  return fallback;
}

const STAGE_SHORT_ZH = Object.freeze({
  queue: '待命',
  dispatch: '派工',
  spec: '規劃',
  dev: '開發',
  test: '測試',
  review: '審查',
  deploy: '部署',
  alert: '警示',
  decision: '待決',
  blocked: '受阻',
  done: '交付',
});

const DROP_FRAMES = 8;
const PICKUP_FRAMES = 8;
const SHIP_ENTRY_FRAMES = 6;
const CRATE_DESK_Y = 108;
const CRATE_BACK_DESK_Y = 76;
const CRATE_BELT_Y = 125;
const ROLL_SPEED = 3.0;
const SHIP_VAULT_X = 448;
const INTAKE_X = 20;
export const DEV_FLOOR_SIZE = 8;
const MAX_VISIBLE_PROJECTS = DEV_FLOOR_SIZE;

const HELMET_SWATCHES_LIGHT = Object.freeze([
  { id: 'vermilion', fill: '#c83226', hi: '#eb5e52', shade: '#8a1e16', visor: '#1e2736' },
  { id: 'cobalt', fill: '#1851a8', hi: '#4b86e3', shade: '#0f3470', visor: '#182438' },
  { id: 'ochre', fill: '#d49312', hi: '#f2c44d', shade: '#916107', visor: '#241f18' },
  { id: 'forest', fill: '#1f6b3b', hi: '#45a86a', shade: '#134525', visor: '#162820' },
  { id: 'indigo', fill: '#5054b8', hi: '#8287e6', shade: '#333680', visor: '#1b1d36' },
  { id: 'teal', fill: '#13757a', hi: '#3fb2b8', shade: '#0b4d52', visor: '#14292b' },
  { id: 'terracotta', fill: '#b85028', hi: '#e37e54', shade: '#7d3115', visor: '#241c18' },
  { id: 'plum', fill: '#7a3b7d', hi: '#ad6cb0', shade: '#4f2052', visor: '#211826' },
]);

const HELMET_SWATCHES_DARK = Object.freeze([
  { id: 'vermilion', fill: '#e8584d', hi: '#ff968f', shade: '#a12b22', visor: '#0e1320' },
  { id: 'cobalt', fill: '#4e8ef0', hi: '#91beff', shade: '#24529e', visor: '#0c1322' },
  { id: 'ochre', fill: '#e8b538', hi: '#ffe07d', shade: '#9c7112', visor: '#17130d' },
  { id: 'forest', fill: '#3ec27d', hi: '#80ebb2', shade: '#1e784a', visor: '#0d1c16' },
  { id: 'indigo', fill: '#8187f0', hi: '#b8bcff', shade: '#484da3', visor: '#111226' },
  { id: 'teal', fill: '#38bdc4', hi: '#84edf2', shade: '#18757a', visor: '#0d1b1e' },
  { id: 'terracotta', fill: '#e87f54', hi: '#ffb394', shade: '#9c4c2a', visor: '#1a120f' },
  { id: 'plum', fill: '#b978bd', hi: '#e1ace6', shade: '#734078', visor: '#16101c' },
]);

const ROLE_HELMETS_LIGHT = Object.freeze({
  dispatcher: { id: 'dispatcher', fill: '#a82835', hi: '#e35d6a', shade: '#6e1620', visor: '#1e1620' },
  commander: { id: 'commander', fill: '#3c4099', hi: '#7c80e0', shade: '#232663', visor: '#161a2e' },
  specialist: { id: 'specialist', fill: '#1a6b4e', hi: '#35b584', shade: '#0e4230', visor: '#13241c' },
  architect: { id: 'architect', fill: '#b87a0a', hi: '#f2c44d', shade: '#784c04', visor: '#1e1912' },
  sre: { id: 'sre', fill: '#0d7480', hi: '#2cb6c4', shade: '#084b54', visor: '#112328' },
  shipper: { id: 'shipper', fill: '#1f6b3b', hi: '#45a86a', shade: '#134525', visor: '#13241c' },
});

const ROLE_HELMETS_DARK = Object.freeze({
  dispatcher: { id: 'dispatcher', fill: '#e85d6c', hi: '#ff9ea8', shade: '#9e2835', visor: '#120c14' },
  commander: { id: 'commander', fill: '#6e73e6', hi: '#b0b4ff', shade: '#3c4099', visor: '#0c0f1f' },
  specialist: { id: 'specialist', fill: '#35b584', hi: '#8af2c6', shade: '#1a6b4e', visor: '#0b1812' },
  architect: { id: 'architect', fill: '#e3ac2e', hi: '#ffe285', shade: '#966b0d', visor: '#14110b' },
  sre: { id: 'sre', fill: '#30bfc9', hi: '#8cf2fa', shade: '#136b73', visor: '#09191d' },
  shipper: { id: 'shipper', fill: '#3ec27d', hi: '#82f0b6', shade: '#1e784a', visor: '#0b1812' },
});

const CANONICAL_PROJECT_SLOT = Object.freeze({
  alpha: 0,
  beta: 1,
  tt: 2,
  gamma: 3,
  delta: 4,
  ops: 5,
});

const PALETTES = Object.freeze({
  light: {
    ink: '#1e1b18',
    ceiling: '#332f2b',
    ceilingHi: '#59534b',
    truss: '#4a453e',
    wallTop: '#f5efe1',
    wallMid: '#ede4d1',
    wallPanel: '#e3d8c1',
    wallBrick: '#ded2b9',
    dadoTop: '#8f8473',
    dadoMain: '#cfc3ab',
    pillar: '#3d3832',
    pillarHi: '#6b6359',
    floorA: '#dfd4be',
    floorB: '#d6c9b0',
    floorLine: '#c5b79c',
    deskTop: '#cca174',
    deskFront: '#a67b50',
    deskDark: '#7a5736',
    metal: '#d8d2c5',
    metalShade: '#9f9788',
    paper: '#fffdf7',
    paperShade: '#e3dccb',
    crtFrame: '#544e47',
    crtScreen: '#182232',
    crtIdle: '#263852',
    skyTop: '#92c4f0',
    skyMid: '#b5d8f7',
    skyLow: '#d7ebfc',
    citySil: '#aac7e3',
    cloud: '#fffdf7',
    cloudShade: '#c6dff5',
    windowFrame: '#3a3630',
    windowGlint: '#eef7ff',
    beltRail: '#4b4640',
    beltBody: '#34312d',
    beltTread: '#544f48',
    apron: '#cfc4ad',
    apronLine: '#b8ab92',
    gear: '#70695e',
    gearHi: '#a69e90',
    gearHub: '#d49312',
    lampShade: '#3d3832',
    lampBulb: '#ffe478',
    lightCone: 'rgba(255, 240, 175, 0.24)',
    sunCone: 'rgba(255, 251, 224, 0.28)',
    monGlow: 'rgba(90, 175, 255, 0.14)',
    sirenGlow: 'rgba(218, 48, 38, 0.30)',
    scanGlow: 'rgba(30, 168, 122, 0.24)',
    shadow: 'rgba(30, 27, 24, 0.22)',
    bayAccents: ['#484ba6', '#1851a8', '#1a6b4e', '#b07208', '#1f5a2e', '#7a3b7d', '#0d7480', '#a82835'],
    baySofts: ['#e2e3f6', '#dce7f7', '#d5efe5', '#f5e6c8', '#d7ede0', '#eedff0', '#d4eff2', '#f7dfe2'],
    bayHis: ['#7c80e0', '#4d88e8', '#35b584', '#e8b538', '#42a868', '#b06cb5', '#2cb6c4', '#e35d6a'],
    alert: '#c83226',
    alertHi: '#ff7066',
    rework: '#d97706',
    reworkSoft: '#fef0c7',
    gold: '#e8b538',
    goldHi: '#fff0a6',
    emerald: '#28a870',
    emeraldHi: '#6bf0b5',
    cyan: '#32b8d4',
    coral: '#e05850',
    botBody: '#e6e0d2',
    botShade: '#b5ad9e',
    clockFace: '#fffdf7',
    clockTick: '#1e1b18',
    clockHour: '#1e1b18',
    ledBg: '#171d26',
    ledGreen: '#4ef09c',
    ledAmber: '#ffd15c',
    ledOff: '#364152',
    plantPot: '#b85c38',
    plantLeaf: '#2d7a47',
    plantHi: '#52b36e',
    shelfFrame: '#3a3632',
    shelfFrameHi: '#6b645c',
    shelfBack: '#cbc0aa',
    shelfWood: '#cfa575',
    shelfWoodShade: '#9d7448',
    lockGold: '#e2a312',
    lockSteel: '#cfd6e2',
    woodWallA: '#a6764c',
    woodWallB: '#996a42',
    woodSeam: '#754b2a',
    woodHi: '#be8e64',
    wainscotBg: '#5e3820',
    wainscotPanel: '#4b2b17',
    wainscotHi: '#7d4d2e',
    brass: '#d49a1e',
    brassHi: '#f7d874',
    blindWood: '#875734',
    blindShade: '#59351c',
    parquetA: '#cfa678',
    parquetB: '#c29666',
    parquetLine: '#a67b4e',
    rugOuter: '#9c2924',
    rugTrim: '#e0a828',
    rugInner: '#23365e',
    leatherBg: '#3e1e1c',
    leatherHi: '#63332f',
    leatherShade: '#26100f',
    mahoganyTop: '#733e22',
    mahoganyHi: '#965734',
    mahoganyFront: '#522915',
    mahoganyDark: '#36190b',
    blotter: '#1c5e3f',
    blotterHi: '#2f825a',
    bankerShade: '#197a4f',
    bankerHi: '#4ce09e',
    warmGlow: 'rgba(255, 224, 138, 0.28)',
    loftWall: '#e7dac8',
    loftBrickA: '#dcc9b2',
    loftBrickB: '#d1bba2',
    loftJoint: '#c7b299',
    conduit: '#6f7887',
    conduitHi: '#9aa4b5',
    cork: '#c4945e',
    corkShade: '#9e7040',
    devFloorA: '#d4dae1',
    devFloorB: '#c8d0d9',
    devFloorLine: '#b4bec9',
    devDeskTop: '#566275',
    devDeskFront: '#3e4859',
    devDeskDark: '#2a313e',
    rackBody: '#2b3240',
    rackSlot: '#181d26',
    rackHi: '#4a556b',
    labTileA: '#edf7f4',
    labTileB: '#e1f1ec',
    labGrout: '#c2dcd4',
    labGlint: '#ffffff',
    labFloor: '#d5dfe2',
    labFloorHi: '#e4ecef',
    labFloorLine: '#b8c7cc',
    steelTop: '#e0e7ec',
    steelHi: '#f7fbff',
    steelFront: '#b7c4ce',
    steelDark: '#7b8a96',
    domeRim: '#7adce8',
    domeHi: '#e6fcff',
    domeTint: 'rgba(130, 232, 245, 0.24)',
    labLight: '#e6fff7',
    labCone: 'rgba(148, 245, 218, 0.22)',
    galleryWall: '#faf7f0',
    galleryWallLow: '#f2ede2',
    galleryTrim: '#d8d0be',
    terrazzoBg: '#e7e2d7',
    terrazzoFleckA: '#c49b56',
    terrazzoFleckB: '#7a828f',
    terrazzoLine: '#d2cbbd',
    marbleTop: '#f4f1ea',
    marbleVein: '#c8c4ba',
    oakFront: '#d9b784',
    oakRib: '#c29c67',
    oakDark: '#8f6e42',
    lightTableBg: '#dff7ff',
    lightTableGlow: '#8ce3ff',
    lightTableCone: 'rgba(156, 232, 255, 0.26)',
    steelWallBase: '#b7c0c9',
    steelWallHi: '#cfd8e0',
    steelWallShade: '#909aa6',
    steelWallCrease: '#687380',
    concreteA: '#bab7b0',
    concreteB: '#aba8a0',
    concreteJoint: '#8d8a82',
    palletWood: '#cca06a',
    palletShade: '#966e3f',
    opsWallA: '#dce6e9',
    opsWallB: '#cfdce0',
    opsWallSeam: '#aec2c8',
    opsFloorA: '#c9d4d9',
    opsFloorB: '#bdc9cf',
    opsFloorLine: '#a1b2ba',
    opsRack: '#25313b',
    opsRackSlot: '#131b22',
    opsRackHi: '#425869',
    opsConsoleTop: '#4c616e',
    opsConsoleHi: '#7591a3',
    opsConsoleFront: '#33444f',
    opsConsoleDark: '#1d2830',
    opsLight: '#d8fbff',
    opsCone: 'rgba(44, 182, 196, 0.22)',
  },
  dark: {
    ink: '#070910',
    ceiling: '#0f1320',
    ceilingHi: '#2a334f',
    truss: '#242c45',
    wallTop: '#1a2033',
    wallMid: '#151a2b',
    wallPanel: '#1f263c',
    wallBrick: '#111626',
    dadoTop: '#3e4a6b',
    dadoMain: '#232a40',
    pillar: '#2d354f',
    pillarHi: '#4f5c82',
    floorA: '#22283d',
    floorB: '#1c2234',
    floorLine: '#151a29',
    deskTop: '#876956',
    deskFront: '#634b3d',
    deskDark: '#423128',
    metal: '#ced6eb',
    metalShade: '#7d88a8',
    paper: '#ece7db',
    paperShade: '#b7b2a6',
    crtFrame: '#4e5a7a',
    crtScreen: '#09111f',
    crtIdle: '#162540',
    skyTop: '#070b1a',
    skyMid: '#0e1630',
    skyLow: '#19264d',
    citySil: '#0c1224',
    cloud: '#22315c',
    cloudShade: '#152040',
    windowFrame: '#364161',
    windowGlint: '#334678',
    beltRail: '#3a4463',
    beltBody: '#131724',
    beltTread: '#2e3652',
    apron: '#171c2b',
    apronLine: '#262f47',
    gear: '#495475',
    gearHi: '#7b89b0',
    gearHub: '#f2c45a',
    lampShade: '#3d4766',
    lampBulb: '#ffe994',
    lightCone: 'rgba(255, 214, 115, 0.10)',
    sunCone: 'rgba(130, 175, 255, 0.08)',
    monGlow: 'rgba(96, 185, 255, 0.16)',
    sirenGlow: 'rgba(255, 86, 102, 0.34)',
    scanGlow: 'rgba(79, 214, 156, 0.26)',
    shadow: 'rgba(4, 6, 12, 0.42)',
    bayAccents: ['#8187f0', '#5a9bff', '#42cf96', '#f2c45a', '#4fd69c', '#c682cc', '#43d4e0', '#e85d6c'],
    baySofts: ['#23264a', '#1b2b47', '#143328', '#332814', '#163326', '#2e1d33', '#133138', '#381920'],
    bayHis: ['#b2b6ff', '#9ec4ff', '#8af2c6', '#ffe38f', '#8af2c6', '#e6b2eb', '#8cf2fa', '#ff9ea8'],
    alert: '#ff5e6e',
    alertHi: '#ff9ea8',
    rework: '#f59e0b',
    reworkSoft: '#3b260c',
    gold: '#f2c45a',
    goldHi: '#fff0a8',
    emerald: '#4fd69c',
    emeraldHi: '#96f7cd',
    cyan: '#66dcff',
    coral: '#ff7a8a',
    botBody: '#dce3f5',
    botShade: '#8a95b5',
    clockFace: '#1c2438',
    clockTick: '#f2c45a',
    clockHour: '#f1ede5',
    ledBg: '#090d16',
    ledGreen: '#5ef5a8',
    ledAmber: '#ffd466',
    ledOff: '#2b354d',
    plantPot: '#b05b3c',
    plantLeaf: '#348c55',
    plantHi: '#62cc88',
    shelfFrame: '#29324c',
    shelfFrameHi: '#5a6890',
    shelfBack: '#141928',
    shelfWood: '#96765d',
    shelfWoodShade: '#5f4837',
    lockGold: '#f2c45a',
    lockSteel: '#a9b5d4',
    woodWallA: '#332016',
    woodWallB: '#2a1a11',
    woodSeam: '#1a0f09',
    woodHi: '#4a3021',
    wainscotBg: '#24150d',
    wainscotPanel: '#180d07',
    wainscotHi: '#523421',
    brass: '#c99628',
    brassHi: '#ffe082',
    blindWood: '#4d301e',
    blindShade: '#26160d',
    parquetA: '#2e2018',
    parquetB: '#251912',
    parquetLine: '#170f0b',
    rugOuter: '#732127',
    rugTrim: '#dfa838',
    rugInner: '#15203d',
    leatherBg: '#2e161b',
    leatherHi: '#4f2730',
    leatherShade: '#190b0e',
    mahoganyTop: '#4d2817',
    mahoganyHi: '#6b3b23',
    mahoganyFront: '#33190d',
    mahoganyDark: '#1f0e07',
    blotter: '#144731',
    blotterHi: '#24704f',
    bankerShade: '#1b8a5b',
    bankerHi: '#62f5b5',
    warmGlow: 'rgba(255, 206, 98, 0.16)',
    loftWall: '#181f30',
    loftBrickA: '#1d2538',
    loftBrickB: '#141a29',
    loftJoint: '#25304a',
    conduit: '#404c69',
    conduitHi: '#6677a1',
    cork: '#6e5034',
    corkShade: '#4a3420',
    devFloorA: '#1d2436',
    devFloorB: '#171d2c',
    devFloorLine: '#111622',
    devDeskTop: '#36415c',
    devDeskFront: '#242c40',
    devDeskDark: '#151a28',
    rackBody: '#161c29',
    rackSlot: '#0c1018',
    rackHi: '#34405c',
    labTileA: '#14262b',
    labTileB: '#182f35',
    labGrout: '#0d1a1e',
    labGlint: '#274952',
    labFloor: '#18242a',
    labFloorHi: '#213138',
    labFloorLine: '#10181c',
    steelTop: '#8e9fb0',
    steelHi: '#c5d6e6',
    steelFront: '#536273',
    steelDark: '#303b47',
    domeRim: '#5ee3f0',
    domeHi: '#b8fbff',
    domeTint: 'rgba(92, 224, 240, 0.18)',
    labLight: '#9cfce0',
    labCone: 'rgba(90, 238, 198, 0.12)',
    galleryWall: '#131829',
    galleryWallLow: '#181e33',
    galleryTrim: '#2e3859',
    terrazzoBg: '#1c2233',
    terrazzoFleckA: '#d9aa48',
    terrazzoFleckB: '#4a5778',
    terrazzoLine: '#141926',
    marbleTop: '#bcc5d6',
    marbleVein: '#8692a8',
    oakFront: '#8c7252',
    oakRib: '#6e583e',
    oakDark: '#4a3a28',
    lightTableBg: '#2e6f8c',
    lightTableGlow: '#78e4ff',
    lightTableCone: 'rgba(110, 224, 255, 0.18)',
    steelWallBase: '#232b3b',
    steelWallHi: '#344057',
    steelWallShade: '#181e29',
    steelWallCrease: '#0e121a',
    concreteA: '#1b202b',
    concreteB: '#151922',
    concreteJoint: '#293040',
    palletWood: '#8f6d46',
    palletShade: '#5c4328',
    opsWallA: '#13212a',
    opsWallB: '#182a35',
    opsWallSeam: '#0d171f',
    opsFloorA: '#16222b',
    opsFloorB: '#1c2b36',
    opsFloorLine: '#0f181f',
    opsRack: '#111a24',
    opsRackSlot: '#080e14',
    opsRackHi: '#2a4152',
    opsConsoleTop: '#2b4757',
    opsConsoleHi: '#528099',
    opsConsoleFront: '#1b303d',
    opsConsoleDark: '#0f1c24',
    opsLight: '#8cf2fa',
    opsCone: 'rgba(67, 212, 224, 0.14)',
  },
});

const GLYPHS = Object.freeze({
  '0': ['111', '101', '101', '101', '111'],
  '1': ['010', '110', '010', '010', '111'],
  '2': ['111', '001', '111', '100', '111'],
  '3': ['111', '001', '111', '001', '111'],
  '4': ['101', '101', '111', '001', '001'],
  '5': ['111', '100', '111', '001', '111'],
  '6': ['111', '100', '111', '101', '111'],
  '7': ['111', '001', '001', '010', '010'],
  '8': ['111', '101', '111', '101', '111'],
  '9': ['111', '101', '111', '001', '111'],
  ':': ['0', '1', '0', '1', '0'],
  'B': ['110', '101', '110', '101', '110'],
  'O': ['111', '101', '101', '101', '111'],
  'K': ['101', '101', '110', '101', '101'],
  'S': ['111', '100', '111', '001', '111'],
  'R': ['110', '101', '110', '101', '101'],
  'E': ['111', '100', '110', '100', '111'],
  'H': ['101', '101', '111', '101', '101'],
  'I': ['111', '010', '010', '010', '111'],
  'P': ['111', '101', '111', '100', '100'],
  '!': ['1', '1', '1', '0', '1'],
  '+': ['000', '010', '111', '010', '000'],
  'z': ['000', '111', '010', '100', '111'],
});

const CONFETTI_COLORS = Object.freeze(['#e0463c', '#f2c45a', '#4d88e8', '#4fd69c', '#fffdf7']);

// ---------------------------------------------------------------- Dynamic Pipeline Geometry Engine (3..8 Stages)

function matchesStageKeyList(bp, keyList) {
  if (!bp || !Array.isArray(bp.stages) || bp.stages.length !== keyList.length) return false;
  for (let i = 0; i < keyList.length; i += 1) {
    if (bp.stages[i]?.key !== keyList[i]) return false;
  }
  const hasCustomWeight = bp.stages.some(s => s && s.weight != null && Number.isFinite(Number(s.weight)));
  return !hasCustomWeight;
}

function isGoldenSoftwareBlueprint(bp) {
  return matchesStageKeyList(bp, GOLDEN_STAGE_KEYS);
}

function isGoldenSoftware7Blueprint(bp) {
  return matchesStageKeyList(bp, GOLDEN_7_STAGE_KEYS);
}

export function isDispatcherSignalActive(senseData = null, activeDispatchTasks = []) {
  if (Array.isArray(activeDispatchTasks) && activeDispatchTasks.length > 0) return true;
  if (!senseData || typeof senseData !== 'object') return false;
  if (senseData.stale_sensor === true) return false;
  const ds = senseData.dispatcher_status;
  if (ds && typeof ds === 'object') {
    if (ds.active === true || ds.bot_working === true) return true;
    if (Array.isArray(ds.active_dispatch_tasks) && ds.active_dispatch_tasks.length > 0) return true;
  }
  if (Array.isArray(senseData.active_bots)) {
    if (senseData.active_bots.some(b => b && String(b.role || '').trim().toLowerCase() === 'dispatcher')) {
      return true;
    }
  }
  return false;
}

function allocateStageWidths(stages) {
  const n = stages.length;
  const weights = stages.map(s => {
    const w = Number(s?.weight);
    if (s?.weight != null && Number.isFinite(w) && w >= 0.7 && w <= 2.2) return w;
    return DEFAULT_STAGE_WEIGHTS[s?.staffing] ?? 1.0;
  });

  const perProjIndices = [];
  for (let i = 0; i < n; i += 1) {
    if (stages[i].staffing === 'per_project') perProjIndices.push(i);
  }
  const effMinStageW = n >= 8 ? 50 : (n === 7 ? 54 : MIN_STAGE_W);
  const nonPerProjCount = n - perProjIndices.length;
  const remainingForPerProj = STAGE_W - nonPerProjCount * effMinStageW;
  const perProjMin = perProjIndices.length > 0
    ? Math.max(effMinStageW, Math.min(MIN_PER_PROJECT_W, Math.floor(remainingForPerProj / perProjIndices.length)))
    : effMinStageW;

  const minW = stages.map(s => (s.staffing === 'per_project' ? perProjMin : effMinStageW));

  // Water-filling proportional allocation respecting every stage's minimum floor.
  const fixed = new Array(n).fill(false);
  const raw = new Array(n).fill(0);
  for (let pass = 0; pass < n; pass += 1) {
    let usedFixed = 0;
    let freeWeight = 0;
    for (let i = 0; i < n; i += 1) {
      if (fixed[i]) usedFixed += minW[i];
      else freeWeight += weights[i];
    }
    const rem = STAGE_W - usedFixed;
    if (freeWeight <= 0) break;
    let clampedAny = false;
    for (let i = 0; i < n; i += 1) {
      if (fixed[i]) continue;
      const share = rem * (weights[i] / freeWeight);
      if (share < minW[i]) {
        raw[i] = minW[i];
        fixed[i] = true;
        clampedAny = true;
      } else {
        raw[i] = share;
      }
    }
    if (!clampedAny) break;
  }

  // Largest-remainder integer rounding guaranteeing sum(widths) === STAGE_W and widths[i] >= minW[i].
  const widths = raw.map((v, i) => Math.max(minW[i], Math.floor(v)));
  let diff = STAGE_W - widths.reduce((sum, w) => sum + w, 0);
  if (diff > 0) {
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
      const fa = raw[a] - widths[a];
      const fb = raw[b] - widths[b];
      if (Math.abs(fb - fa) > 1e-9) return fb - fa;
      const pa = stages[a].staffing === 'per_project' ? 1 : 0;
      const pb = stages[b].staffing === 'per_project' ? 1 : 0;
      if (pb !== pa) return pb - pa;
      return a - b;
    });
    for (let k = 0; k < diff; k += 1) {
      widths[order[k % n]] += 1;
    }
  } else if (diff < 0) {
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => (widths[b] - raw[b]) - (widths[a] - raw[a]));
    let idx = 0;
    while (diff < 0 && idx < n * 4) {
      const i = order[idx % n];
      if (widths[i] > minW[i]) {
        widths[i] -= 1;
        diff += 1;
      }
      idx += 1;
    }
  }
  return widths;
}

function normalizeBlueprintForScene(blueprint) {
  if (!blueprint || !Array.isArray(blueprint.stages) || blueprint.stages.length < 3 || blueprint.stages.length > 8) {
    return DEFAULT_SOFTWARE_BLUEPRINT;
  }
  return blueprint;
}

export function computePipelineGeometry(blueprint = null) {
  const bp = localizeBuiltinPipeline(normalizeBlueprintForScene(blueprint));
  const golden6 = isGoldenSoftwareBlueprint(bp);
  const golden7 = isGoldenSoftware7Blueprint(bp);
  const golden = golden6 || golden7;
  const rawStages = bp.stages;
  const widths = golden7 ? [...GOLDEN_7_WIDTHS] : (golden6 ? [...GOLDEN_WIDTHS] : allocateStageWidths(rawStages));

  const bayRects = [];
  const stages = [];
  const bays = [];
  const stageIndexByKey = new Map();
  const perProjectBayIndices = [];

  let curX = 0;
  for (let i = 0; i < rawStages.length; i += 1) {
    const st = rawStages[i];
    const w = widths[i];
    const cx = Math.floor(curX + w / 2);
    const room = VALID_ROOM_SET.has(st.room) ? st.room : 'multi_desk';
    const staffing = st.staffing || (i === rawStages.length - 1 ? 'terminal' : 'singleton');
    const key = String(st.key || `stage_${i}`);
    const accentIndex = key === 'dispatch'
      ? 7
      : key === 'deploy'
        ? 6
        : (golden7
          ? (staffing === 'terminal' ? 4 : Math.max(0, i - 1))
          : golden6
            ? (staffing === 'terminal' ? 4 : i)
            : (ROOM_ACCENT_INDEX[room] ?? (i % 6)));
    const code = String(i + 1).padStart(2, '0');
    const label = String(st.label || key);
    const shortLabel = String(st.short_label || label.slice(0, 4));
    const stateHint = st.state_hint || (staffing === 'terminal' ? 'closed' : 'running');

    bayRects.push(Object.freeze({ index: i, x: curX, w, cx }));
    stages.push(Object.freeze({
      ...st,
      index: i,
      key,
      label,
      short_label: shortLabel,
      room,
      staffing,
      state_hint: stateHint,
      accentIndex,
      code,
      keywords: Array.isArray(st.keywords) ? st.keywords : [],
    }));
    bays.push(Object.freeze({
      index: i,
      key,
      filter: staffing === 'terminal' ? null : key,
      code,
      label,
      shortLabel,
      room,
      staffing,
      stateHint,
      accentIndex,
    }));
    stageIndexByKey.set(key, i);
    if (staffing === 'per_project') perProjectBayIndices.push(i);
    curX += w;
  }

  const shelves = [];
  let shelfIdx = 0;
  for (let i = 0; i < stages.length; i += 1) {
    const st = stages[i];
    if (st.staffing === 'terminal') continue;
    const rect = bayRects[i];
    const shortShelf = String(
      st.short_shelf_label
      || (st.shelf_label ? String(st.shelf_label).replace(/貨架$/, '') : `待${st.short_label}`),
    );
    const shelfLabel = String(st.shelf_label || `${shortShelf}貨架`);
    const isFirst = i === 0;
    const x = isFirst ? 2 : rect.x - 8;
    const cx = isFirst ? 10 : rect.x;
    shelves.push(Object.freeze({
      index: shelfIdx,
      key: `${st.key}_queue`,
      stage: st.key,
      targetBay: i,
      accentIndex: st.accentIndex,
      label: shelfLabel,
      shortLabel: shortShelf,
      x,
      y: 88,
      w: 16,
      h: 44,
      cx,
      pinX: cx,
      pinY: 78,
      align: isFirst ? 'left' : 'center',
    }));
    shelfIdx += 1;
  }

  const terminalBayIndex = stages.length - 1;
  const intakeX = bayRects[0].cx;
  const shipVaultX = bayRects[terminalBayIndex].cx + 2;

  return Object.freeze({
    blueprint: bp,
    id: String(bp.id || 'custom'),
    name: String(bp.name || ''),
    theme: String(bp.theme || 'factory'),
    stageCount: stages.length,
    stages: Object.freeze(stages),
    bays: Object.freeze(bays),
    bayRects: Object.freeze(bayRects),
    shelves: Object.freeze(shelves),
    terminalBayIndex,
    intakeX,
    shipVaultX,
    stageIndexByKey,
    perProjectBayIndices: Object.freeze(perProjectBayIndices),
    isGoldenSoftware: golden,
    isGoldenSoftware6: golden6,
    isGoldenSoftware7: golden7,
  });
}

const DEFAULT_GEOMETRY = computePipelineGeometry(DEFAULT_SOFTWARE_BLUEPRINT);

function resolveGeometry(blueprintOrGeometry) {
  if (!blueprintOrGeometry) return DEFAULT_GEOMETRY;
  if (Array.isArray(blueprintOrGeometry.bayRects) && Number.isInteger(blueprintOrGeometry.terminalBayIndex)) {
    return blueprintOrGeometry;
  }
  return computePipelineGeometry(blueprintOrGeometry);
}

// ---------------------------------------------------------------- Pure Layout & Determinism Helpers

export function projectHelmetColor(project, isDark = false) {
  const key = String(project || 'tt').trim().toLowerCase();
  const swatches = isDark ? HELMET_SWATCHES_DARK : HELMET_SWATCHES_LIGHT;
  if (Object.prototype.hasOwnProperty.call(CANONICAL_PROJECT_SLOT, key)) {
    return swatches[CANONICAL_PROJECT_SLOT[key]];
  }
  let hash = 5381;
  for (let i = 0; i < key.length; i += 1) {
    hash = ((hash * 33) ^ key.charCodeAt(i)) >>> 0;
  }
  return swatches[hash % swatches.length];
}

function findReviewBayIndex(geom) {
  const byHint = geom.stages.find(s => s.staffing !== 'terminal' && s.state_hint === 'review');
  if (byHint) return byHint.index;
  const byRoom = geom.stages.find(s => s.staffing !== 'terminal' && s.room === 'review_gallery');
  if (byRoom) return byRoom.index;
  return Math.max(0, geom.terminalBayIndex - 1);
}

function findPrimaryWorkBayIndex(geom) {
  if (geom.perProjectBayIndices.length > 0) return geom.perProjectBayIndices[0];
  return Math.min(1, Math.max(0, geom.terminalBayIndex - 1));
}

function normalizeStageAlias(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'triage' || s === 'assign') return 'dispatch';
  if (s === 'sre' || s === 'ship') return 'deploy';
  return s;
}

export function bayIndexForStage(task, stage, blueprintOrGeometry = null) {
  const geom = resolveGeometry(blueprintOrGeometry);
  const normStage = normalizeStageAlias(stage);
  if (geom.isGoldenSoftware) {
    const off = geom.isGoldenSoftware7 ? 1 : 0;
    if (normStage === 'dispatch') return 0;
    if (normStage === 'spec') return off;
    if (normStage === 'dev') return off + 1;
    if (normStage === 'test') return off + 2;
    if (normStage === 'review') return off + 3;
    if (normStage === 'deploy') return off + 4;
    if (normStage === 'done') return off + 5;
    const taskStage = normalizeStageAlias(task?.live_stage || task?.stage || '');
    if (normStage === 'decision') {
      if (taskStage === 'dispatch') return 0;
      if (taskStage === 'deploy') return off + 4;
      return String(task?.segment || '') === 'spec' ? off : (off + 3);
    }
    if (normStage === 'blocked' || normStage === 'alert') {
      const seg = String(task?.segment || '');
      if (taskStage === 'dispatch') return 0;
      if (taskStage === 'deploy') return off + 4;
      if (seg === 'spec') return off;
      if (seg === 'ship' || String(task?.state || '') === 'review' || task?.pr_ci === 'fail' || task?.pr_ci === 'conflict') return off + 3;
      return off + 1;
    }
    return off + 1;
  }

  const stKey = normStage;
  if (geom.stageIndexByKey.has(stKey)) return geom.stageIndexByKey.get(stKey);
  if (stKey === 'done' || String(task?.state || '') === 'closed') return geom.terminalBayIndex;

  const reviewIdx = findReviewBayIndex(geom);
  const workIdx = findPrimaryWorkBayIndex(geom);

  if (stKey === 'decision' || stKey === 'blocked' || stKey === 'alert') {
    const taskLive = normalizeStageAlias(task?.live_stage || '');
    if (taskLive && geom.stageIndexByKey.has(taskLive) && geom.stageIndexByKey.get(taskLive) < geom.terminalBayIndex) {
      return geom.stageIndexByKey.get(taskLive);
    }
    const taskExplicit = normalizeStageAlias(task?.stage || '');
    if (taskExplicit && geom.stageIndexByKey.has(taskExplicit) && geom.stageIndexByKey.get(taskExplicit) < geom.terminalBayIndex) {
      return geom.stageIndexByKey.get(taskExplicit);
    }
    const seg = String(task?.segment || '');
    if (stKey === 'decision') {
      return seg === 'spec' ? 0 : reviewIdx;
    }
    if (seg === 'spec') return 0;
    if (seg === 'ship' || String(task?.state || '') === 'review' || task?.pr_ci === 'fail' || task?.pr_ci === 'conflict') {
      return reviewIdx;
    }
    return workIdx;
  }

  // Legacy stage fallbacks when viewing a custom blueprint
  if (stKey === 'spec') return 0;
  if (stKey === 'review' || stKey === 'deploy') return reviewIdx;
  if (stKey === 'test') {
    const lab = geom.stages.find(s => s.staffing !== 'terminal' && s.room === 'studio_lab');
    return lab ? lab.index : workIdx;
  }
  return workIdx;
}

function shelfCurrentStep(task) {
  return String(task?.next_action || '').split(/→|->|；|;|\n/)[0].trim();
}

function isShelfTaskBlocked(task) {
  if (!task) return false;
  if (Array.isArray(task.unmet_deps) && task.unmet_deps.length > 0) return true;
  if (Array.isArray(task.unmet) && task.unmet.length > 0) return true;
  return task.state === 'waiting' && Boolean(task.wait_for);
}

function hasDownstreamDeps(task) {
  if (!task || typeof task !== 'object') return false;
  if (Array.isArray(task.unmet_deps) && task.unmet_deps.length > 0) return true;
  if (Array.isArray(task.unmet) && task.unmet.length > 0) return true;
  if (Array.isArray(task.after) && task.after.length > 0) return true;
  if (typeof task.after === 'string' && task.after.trim() !== '') return true;
  if (typeof task.handoff_ref === 'string' && /(?:^|\|)after=[^|\s]+/.test(task.handoff_ref)) return true;
  return false;
}

// Pure shelf classifier: maps a task (and optional stage) to Shelf 0..N-1 or null when not shelf-eligible.
export function classifyShelfForTask(task, stage = null, blueprintOrGeometry = null) {
  if (!task || typeof task !== 'object') return null;
  const geom = resolveGeometry(blueprintOrGeometry);
  const state = String(task.state || '');
  const terminalKey = geom.stages[geom.terminalBayIndex].key;
  if (state === 'closed' || stage === 'done' || stage === terminalKey) return null;

  if (geom.isGoldenSoftware) {
    const off = geom.isGoldenSoftware7 ? 1 : 0;
    const maxShelf = off + 4;
    const normArg = normalizeStageAlias(stage);
    const explicitStage = normalizeStageAlias(task.stage || '');
    if (normArg === 'dispatch') return 0;
    if (normArg === 'deploy') return off + 4;
    if (normArg === 'test') return off + 2;
    if (normArg === 'review' || state === 'review') return off + 3;
    if (normArg === 'spec') return off;
    if (state === 'draft') return explicitStage === 'dispatch' ? 0 : off;
    if (normArg === 'decision' || normArg === 'blocked' || normArg === 'alert') {
      const bi = bayIndexForStage(task, normArg, geom);
      return bi >= 0 && bi <= maxShelf ? bi : (off + 1);
    }
    if (normArg === 'dev') return off + 1;

    const seg = String(task.segment || '');
    const step = shelfCurrentStep(task);
    const waitingUpstream = /^(?:等待|等|待)(?:前置|上游)/.test(step);
    const downstreamReady = state === 'ready' && hasDownstreamDeps(task);
    const routeDownstreamSpec = () => {
      const targetText = `${task.title || ''} ${waitingUpstream ? '' : step}`;
      return SHELF_TEST_RE.test(targetText) ? (off + 2) : (off + 1);
    };
    if (explicitStage === 'dispatch') return 0;
    if (explicitStage === 'deploy') return off + 4;
    if (explicitStage === 'review') return off + 3;
    if (explicitStage === 'test') return off + 2;
    if (explicitStage === 'spec') return downstreamReady ? routeDownstreamSpec() : off;
    if (explicitStage === 'dev') return off + 1;
    if (!waitingUpstream && SHELF_DEPLOY_RE.test(step) && !SHELF_REVIEW_RE.test(step)) return off + 4;
    if (seg === 'ship' || (!waitingUpstream && SHELF_REVIEW_RE.test(step))) return off + 3;
    if (!waitingUpstream && SHELF_TEST_RE.test(step)) return off + 2;
    if (geom.isGoldenSoftware7 && seg === 'spec' && !waitingUpstream && SHELF_DISPATCH_RE.test(step) && !SHELF_SPEC_RE.test(step)) {
      return 0;
    }
    if (seg === 'spec' || (!waitingUpstream && SHELF_SPEC_RE.test(step) && seg !== 'dev')) {
      return downstreamReady ? routeDownstreamSpec() : off;
    }
    return off + 1;
  }

  const shelfForBay = bi => {
    const found = geom.shelves.find(s => s.targetBay === bi);
    return found ? found.index : null;
  };
  const stKey = normalizeStageAlias(stage || '');
  if (stKey && geom.stageIndexByKey.has(stKey)) {
    const bi = geom.stageIndexByKey.get(stKey);
    return bi < geom.terminalBayIndex ? shelfForBay(bi) : null;
  }
  if (state === 'review') return shelfForBay(findReviewBayIndex(geom));
  if (state === 'draft') return shelfForBay(0);
  if (stKey === 'decision' || stKey === 'blocked' || stKey === 'alert') {
    const bi = bayIndexForStage(task, stKey, geom);
    return shelfForBay(bi) ?? shelfForBay(findPrimaryWorkBayIndex(geom)) ?? 0;
  }

  const explicitStage = normalizeStageAlias(task.stage || '');
  if (explicitStage && geom.stageIndexByKey.has(explicitStage)) {
    const bi = geom.stageIndexByKey.get(explicitStage);
    if (bi < geom.terminalBayIndex) return shelfForBay(bi);
  }

  const step = shelfCurrentStep(task);
  const stepLower = step.toLowerCase();
  const waitingUpstream = /^(?:等待|等|待)(?:前置|上游)/.test(step);
  if (step && !waitingUpstream) {
    for (let i = geom.terminalBayIndex - 1; i >= 0; i -= 1) {
      const kws = geom.stages[i].keywords || [];
      if (kws.some(kw => kw && stepLower.includes(String(kw).toLowerCase()))) {
        const si = shelfForBay(i);
        if (si != null) return si;
      }
    }
  }

  const seg = String(task.segment || '');
  if (seg === 'ship') return shelfForBay(findReviewBayIndex(geom));
  if (seg === 'spec') return shelfForBay(0);
  return shelfForBay(findPrimaryWorkBayIndex(geom)) ?? 0;
}

function sortShelfTasks(a, b) {
  const pa = a.priority ?? 2;
  const pb = b.priority ?? 2;
  if (pa !== pb) return pa - pb;
  const sa = a.sort_key ?? 0;
  const sb = b.sort_key ?? 0;
  if (sa !== sb) return sa - sb;
  return (b.last_at || 0) - (a.last_at || 0);
}

// Pure epic rollup map: finds every parent task p referenced by >=1 child task (t.parent === p.id)
// and computes { parentTask, total, done, open }.
export function buildSplitEpicMap(tasks = []) {
  const map = new Map();
  if (!Array.isArray(tasks) || tasks.length === 0) return map;
  const byId = new Map();
  for (const t of tasks) {
    if (!t || t.id == null) continue;
    const tid = String(t.id).trim();
    if (tid) byId.set(tid, t);
  }
  for (const t of byId.values()) {
    const rawParent = String(t.parent || '').trim();
    if (!rawParent || rawParent === '-' || rawParent.toLowerCase() === 'none' || rawParent.toLowerCase() === 'null') {
      continue;
    }
    const tid = String(t.id).trim();
    if (rawParent === tid) continue;
    const parentTask = byId.get(rawParent);
    if (!parentTask) continue;
    let info = map.get(rawParent);
    if (!info) {
      info = { parentTask, total: 0, done: 0, open: 0 };
      map.set(rawParent, info);
    }
    info.total += 1;
    if (String(t.state || '') === 'closed') info.done += 1;
    else info.open += 1;
  }
  return map;
}

export function isSplitEpicContainer(task, splitEpicMap) {
  if (!task || task.id == null || !(splitEpicMap instanceof Map)) return false;
  const tid = String(task.id).trim();
  if (!tid || !splitEpicMap.has(tid)) return false;
  const st = String(task.state || '');
  return st === 'waiting' || st === 'ready';
}

// Pure layout function for physical 3-tier pixel shelves (16x44 each, y = 88..131).
export function computeShelfLayout(tasks = [], activeItems = [], options = {}) {
  const isDark = Boolean(options.isDark);
  const geom = resolveGeometry(options.geometry || options.layout?.geometry || options.blueprint);
  const shelvesMeta = geom.shelves;
  const rawTasks = Array.isArray(tasks) ? tasks.filter(t => t && t.id) : [];
  const splitEpicMap = options.splitEpicMap instanceof Map ? options.splitEpicMap : buildSplitEpicMap(rawTasks);
  const allList = rawTasks.filter(t => t.state !== 'closed' && !t._untrackedLive && !isSplitEpicContainer(t, splitEpicMap));
  const activeList = Array.isArray(activeItems) ? activeItems.filter(e => e && e.task && e.task.id) : [];

  const layout = options.layout || computeStageLayout(activeList, {
    isDark,
    projects: options.projects,
    allTasks: allList,
    blueprint: geom.blueprint,
    geometry: geom,
  });

  const seatedIds = new Set();
  for (const agent of layout.agents || []) {
    if (agent.task && agent.task.id) seatedIds.add(String(agent.task.id));
  }

  const allProjects = Array.isArray(options.allProjects) ? options.allProjects : null;
  if (allProjects && allProjects.length > 0 && geom.perProjectBayIndices.length > 0) {
    const visibleProjSet = new Set(layout.projects || []);
    const allProjSet = new Set(allProjects.map(p => String(p || '').trim()).filter(Boolean));
    const perProjSet = new Set(geom.perProjectBayIndices);
    const offFloorSeated = new Set();
    for (const entry of activeList) {
      const bi = bayIndexForStage(entry.task, entry.stage, geom);
      if (!perProjSet.has(bi)) continue;
      const p = String(entry.task.project || '').trim();
      if (!p || visibleProjSet.has(p) || !allProjSet.has(p)) continue;
      const key = `${bi}:${p}`;
      if (!offFloorSeated.has(key)) {
        offFloorSeated.add(key);
        seatedIds.add(String(entry.task.id));
      }
    }
  }

  const activeStageById = new Map();
  for (const entry of activeList) {
    activeStageById.set(String(entry.task.id), entry.stage);
  }

  const buckets = Array.from({ length: shelvesMeta.length }, () => []);
  const seenIds = new Set();

  for (const entry of activeList) {
    const tid = String(entry.task.id);
    if (seatedIds.has(tid) || seenIds.has(tid)) continue;
    if (entry.task._untrackedLive || isSplitEpicContainer(entry.task, splitEpicMap)) continue;
    const si = classifyShelfForTask(entry.task, entry.stage, geom);
    if (si !== null && si >= 0 && si < buckets.length) {
      buckets[si].push(entry.task);
      seenIds.add(tid);
    }
  }

  for (const task of allList) {
    const tid = String(task.id);
    if (seatedIds.has(tid) || seenIds.has(tid)) continue;
    const stage = activeStageById.get(tid) || (task.paused ? 'paused' : 'queue');
    const si = classifyShelfForTask(task, stage, geom);
    if (si !== null && si >= 0 && si < buckets.length) {
      buckets[si].push(task);
      seenIds.add(tid);
    }
  }

  const tierCrateYs = [32, 20, 8];

  return shelvesMeta.map(meta => {
    const list = buckets[meta.index].sort(sortShelfTasks);
    const crates = [];
    let blockedCount = 0;
    let readyCount = 0;
    for (const t of list) {
      if (isShelfTaskBlocked(t)) blockedCount += 1;
      else if (!t.paused && t.state !== 'draft') readyCount += 1;
    }
    const visible = list.slice(0, 6);
    visible.forEach((task, i) => {
      const tier = Math.floor(i / 2);
      const slot = i % 2;
      const locked = isShelfTaskBlocked(task);
      const ready = !locked && !task.paused && task.state !== 'draft';
      crates.push({
        task,
        taskId: String(task.id),
        project: String(task.project || 'tt'),
        tier,
        slot,
        x: meta.x + 2 + slot * 6,
        y: meta.y + tierCrateYs[tier],
        w: 6,
        h: 5,
        helmet: projectHelmetColor(task.project, isDark),
        locked,
        ready,
        paused: Boolean(task.paused),
      });
    });
    return {
      ...meta,
      hitX: meta.x - 2,
      hitY: meta.y - 4,
      hitW: meta.w + 4,
      hitH: meta.h + 6,
      tasks: list,
      count: list.length,
      blockedCount,
      readyCount,
      overflow: Math.max(0, list.length - crates.length),
      crates,
    };
  });
}

export function hitTestShelves(shelves, lx, ly) {
  if (!Array.isArray(shelves)) return null;
  for (let i = shelves.length - 1; i >= 0; i -= 1) {
    const s = shelves[i];
    if (lx >= s.hitX && lx <= s.hitX + s.hitW && ly >= s.hitY && ly <= s.hitY + s.hitH) {
      return s;
    }
  }
  return null;
}

// Golden Bay 1 (x = 68..196, w = 128) stepped 1-row (1..3 projects) & 2-row (4..8 projects) seating.
// Every seat cx fits cleanly inside [88, 184] with zero overlap against Shelf 1 (x=60..76) or Shelf 2 (x=188..204).
const BAY1_SEAT_PATTERNS = Object.freeze({
  1: [{ row: 1, cx: 132 }],
  2: [{ row: 1, cx: 108 }, { row: 1, cx: 156 }],
  3: [{ row: 1, cx: 132 }, { row: 1, cx: 96 }, { row: 1, cx: 168 }],
  4: [
    { row: 1, cx: 108 }, { row: 1, cx: 156 },
    { row: 0, cx: 108 }, { row: 0, cx: 156 },
  ],
  5: [
    { row: 1, cx: 132 }, { row: 1, cx: 96 }, { row: 1, cx: 168 },
    { row: 0, cx: 108 }, { row: 0, cx: 156 },
  ],
  6: [
    { row: 1, cx: 132 }, { row: 1, cx: 96 }, { row: 1, cx: 168 },
    { row: 0, cx: 96 }, { row: 0, cx: 132 }, { row: 0, cx: 168 },
  ],
  7: [
    { row: 1, cx: 132 }, { row: 1, cx: 96 }, { row: 1, cx: 168 },
    { row: 0, cx: 90 }, { row: 0, cx: 118 }, { row: 0, cx: 146 }, { row: 0, cx: 174 },
  ],
  8: [
    { row: 1, cx: 118 }, { row: 1, cx: 146 }, { row: 1, cx: 90 }, { row: 1, cx: 174 },
    { row: 0, cx: 90 }, { row: 0, cx: 118 }, { row: 0, cx: 146 }, { row: 0, cx: 174 },
  ],
});

const BAY2_TEST_XS = Object.freeze({
  1: [231],
  2: [218, 244],
});

// Pure dynamic per-project seat calculator for any bay width (>= 64px, guaranteed clearance from shelves & peers).
export function computePerProjectSeats(bay, count, isGoldenBay1 = false) {
  const n = Math.min(MAX_VISIBLE_PROJECTS, Math.max(0, Number(count) || 0));
  if (n === 0 || !bay) return [];
  if (isGoldenBay1 && bay.x === 68 && bay.w === 128 && BAY1_SEAT_PATTERNS[n]) {
    return BAY1_SEAT_PATTERNS[n];
  }
  const pad = bay.w >= 112 ? 18 : Math.max(14, Math.floor(bay.w * 0.16));
  const minCx = bay.x + pad;
  const maxCx = bay.x + bay.w - pad;
  const span = Math.max(0, maxCx - minCx);
  const mid = Math.round((minCx + maxCx) / 2);

  const spreadRow = (k, primeCenter) => {
    if (k <= 0) return [];
    if (k === 1) return [mid];
    if (k === 2) {
      if (span >= 68) {
        return [Math.round(minCx + span * 0.22), Math.round(minCx + span * 0.78)];
      }
      return [minCx, maxCx];
    }
    const xs = Array.from({ length: k }, (_, i) => Math.round(minCx + (span * i) / (k - 1)));
    if (primeCenter && k === 3) return [xs[1], xs[0], xs[2]];
    if (primeCenter && k === 4) return [xs[1], xs[2], xs[0], xs[3]];
    return xs;
  };

  if (n <= 3) {
    return spreadRow(n, true).map(cx => ({ row: 1, cx }));
  }
  const frontCount = n === 4 ? 2 : (n <= 7 ? 3 : 4);
  const backCount = n - frontCount;
  return [
    ...spreadRow(frontCount, true).map(cx => ({ row: 1, cx })),
    ...spreadRow(backCount, false).map(cx => ({ row: 0, cx })),
  ];
}

export function groupActiveWorkersByProject(activeWorkers = [], allTasks = []) {
  const map = new Map();
  if (activeWorkers instanceof Map) {
    for (const [k, v] of activeWorkers) {
      const proj = String(k || '').trim();
      if (!proj || !Array.isArray(v) || v.length === 0) continue;
      map.set(proj, v.map(w => ({ ...w, project: proj })));
    }
    return map;
  }
  if (!Array.isArray(activeWorkers) || activeWorkers.length === 0) return map;
  const projByTaskId = new Map();
  for (const t of Array.isArray(allTasks) ? allTasks : []) {
    if (t && t.id && t.project) projByTaskId.set(String(t.id), String(t.project).trim());
  }
  const seenKeys = new Set();
  for (const raw of activeWorkers) {
    if (!raw) continue;
    const isObj = typeof raw === 'object';
    const taskId = isObj && raw.task_id ? String(raw.task_id).trim() : null;
    let proj = isObj && raw.project ? String(raw.project).trim() : '';
    if (!proj && taskId && projByTaskId.has(taskId)) {
      proj = projByTaskId.get(taskId);
    }
    if (!proj) continue;
    const label = typeof raw === 'string'
      ? raw.trim()
      : String(raw.worktree || raw.worker || raw.name || raw.handle || taskId || '').trim();
    const dedupeKey = `${proj}\u0000${label || taskId || ''}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    const rawStage = isObj && typeof raw.stage === 'string' ? normalizeStageAlias(raw.stage) : '';
    const explicitStage = (rawStage && rawStage !== 'none' && rawStage !== 'null' && WORKER_STAGE_SLUG_RE.test(rawStage))
      ? rawStage
      : inferWorkerStage(label, { fallback: '' });
    const stage = explicitStage || (taskId ? 'dev' : '');
    const rec = {
      project: proj,
      label: label || proj,
      worktree: isObj && raw.worktree ? String(raw.worktree).trim() : null,
      worker: isObj && raw.worker ? String(raw.worker).trim() : null,
      runner: isObj && raw.runner ? String(raw.runner).trim() : null,
      host: isObj && raw.host ? String(raw.host).trim() : null,
      agent: isObj && raw.agent ? String(raw.agent).trim() : null,
      task_id: taskId,
      session_key: isObj && raw.session_key ? String(raw.session_key).trim() : '',
      stage,
      hasExplicitStage: Boolean(explicitStage),
      pr_num: isObj && raw.pr_num != null ? raw.pr_num : null,
      raw,
    };
    if (!map.has(proj)) map.set(proj, []);
    map.get(proj).push(rec);
  }
  return map;
}

// Workers lent to another project: a task on the floor names a worker (by task_id, or by live_worker when its own
// project has no worker of that name) that the sensor files under a different project. That worker already
// stands for the task, so it is not also "live with no task" in the project it is filed under. Returned as a
// predicate over (project, worker record of groupActiveWorkersByProject).
export function findLentWorkers(activeItems = [], workersByProject = new Map()) {
  const taskProject = new Map();
  const lentLabels = new Set();
  const workers = workersByProject instanceof Map ? workersByProject : new Map();
  for (const item of Array.isArray(activeItems) ? activeItems : []) {
    const task = item && item.task;
    if (!task || task._untrackedLive) continue;
    const proj = String(task.project || '').trim();
    if (task.id) taskProject.set(String(task.id), proj);
    const name = String(task.live_worker || '').trim();
    if (!name || (workers.get(proj) || []).some(w => w.label === name)) continue;
    for (const [p, list] of workers) {
      if (p !== proj && list.some(w => w.label === name)) lentLabels.add(`${p}\u0000${name}`);
    }
  }
  return (project, w) => {
    if (!w) return false;
    const proj = String(project || '').trim();
    if (w.task_id && taskProject.has(String(w.task_id)) && taskProject.get(String(w.task_id)) !== proj) return true;
    return Boolean(w.label && lentLabels.has(`${proj}\u0000${w.label}`));
  };
}

function resolveVisibleProjects(activeItems, rawProjects, options = {}) {
  const geom = resolveGeometry(options.geometry || options.blueprint);
  const excludeSet = options.excludeProjects instanceof Set
    ? options.excludeProjects
    : new Set(Array.isArray(options.excludeProjects) ? options.excludeProjects : []);
  const workersByProject = options.workersByProject instanceof Map ? options.workersByProject : new Map();
  const hasExplicitProjects = Array.isArray(rawProjects);
  const strictProjects = Boolean(options.strictProjects);
  const perProjSet = new Set(geom.perProjectBayIndices);
  if (geom.isGoldenSoftware && geom.stageIndexByKey.has('test')) {
    perProjSet.add(geom.stageIndexByKey.get('test'));
  }

  const activeSet = new Set();
  const seen = [];
  const add = p => {
    const k = String(p || '').trim();
    if (k && !excludeSet.has(k) && !seen.includes(k)) seen.push(k);
  };
  for (const entry of activeItems) {
    if (entry?.task?.project) {
      const p = String(entry.task.project).trim();
      if (p && !excludeSet.has(p)) activeSet.add(p);
    }
  }
  for (const [p, list] of workersByProject) {
    if (p && list.length > 0 && !excludeSet.has(p)) activeSet.add(p);
  }
  if (hasExplicitProjects) {
    for (const p of rawProjects) add(p);
  }
  if (!strictProjects) {
    for (const entry of activeItems) {
      if (!entry?.task?.project) continue;
      const bi = bayIndexForStage(entry.task, entry.stage, geom);
      if (!hasExplicitProjects || perProjSet.has(bi)) {
        add(entry.task.project);
      }
    }
    for (const [p, list] of workersByProject) {
      if (list.length > 0) add(p);
    }
  }
  if (seen.length <= MAX_VISIBLE_PROJECTS) {
    return { visible: seen, overflow: 0, total: seen.length };
  }
  const activeOrdered = seen.filter(p => activeSet.has(p));
  const idleOrdered = seen.filter(p => !activeSet.has(p));
  const visible = [...activeOrdered, ...idleOrdered].slice(0, MAX_VISIBLE_PROJECTS);
  return { visible, overflow: Math.max(0, seen.length - visible.length), total: seen.length };
}

// Pure layout function: computes exact logical 480x176 coordinates & non-overlapping hitboxes
// for any 3..8 stage pipeline blueprint (preserving exact golden baseline for software-factory).
export function computeStageLayout(activeItems = [], options = {}) {
  const isDark = Boolean(options.isDark);
  const geom = resolveGeometry(options.geometry || options.blueprint);
  const roleHelmets = isDark ? ROLE_HELMETS_DARK : ROLE_HELMETS_LIGHT;
  const list = Array.isArray(activeItems) ? activeItems.filter(e => e && e.task) : [];
  const workersByProject = groupActiveWorkersByProject(options.activeWorkers, options.allTasks);
  const nBays = geom.stageCount;
  const terminalBay = geom.terminalBayIndex;
  const reviewBay = findReviewBayIndex(geom);
  const firstPerProjBay = geom.perProjectBayIndices[0] ?? -1;
  const dispatchBayIdx = geom.stageIndexByKey.has('dispatch') ? geom.stageIndexByKey.get('dispatch') : -1;
  const specBayIdx = geom.stageIndexByKey.has('spec') ? geom.stageIndexByKey.get('spec') : 0;
  const devBayIdx = geom.stageIndexByKey.has('dev') ? geom.stageIndexByKey.get('dev') : firstPerProjBay;
  const testBayIdx = geom.isGoldenSoftware && geom.stageIndexByKey.has('test') ? geom.stageIndexByKey.get('test') : -1;
  const deployBayIdx = geom.stageIndexByKey.has('deploy') ? geom.stageIndexByKey.get('deploy') : -1;
  const rawDispOpt = options.dispatcherLabel || options.senseData?.dispatcher_label || '';
  const dispatcherLabel = (
    rawDispOpt && !(getLang() === 'en' && rawDispOpt === '總指揮')
      ? String(rawDispOpt).trim()
      : ''
  ) || t('studio.dispatcher_default');
  const dispatcherStatus = options.dispatcherStatus || options.senseData?.dispatcher_status || null;
  const dispatcherSignalActive = Boolean(options.dispatcherActive) || isDispatcherSignalActive(options.senseData);

  const pausedByBay = new Map();
  const pausedByProj = new Map();
  for (const t of Array.isArray(options.allTasks) ? options.allTasks : []) {
    if (!t || !t.paused || t.state === 'closed') continue;
    const p = String(t.project || '');
    if (geom.isGoldenSoftware) {
      const seg = String(t.segment || '');
      const expStage = normalizeStageAlias(t.stage || '');
      if (expStage === 'dispatch' && dispatchBayIdx >= 0 && !pausedByBay.has(dispatchBayIdx)) pausedByBay.set(dispatchBayIdx, t);
      else if (expStage === 'deploy' && deployBayIdx >= 0 && !pausedByBay.has(deployBayIdx)) pausedByBay.set(deployBayIdx, t);
      else if (seg === 'spec' && !pausedByBay.has(specBayIdx)) pausedByBay.set(specBayIdx, t);
      else if ((seg === 'ship' || t.state === 'review') && !pausedByBay.has(reviewBay)) pausedByBay.set(reviewBay, t);
      else if (p && !pausedByProj.has(p)) pausedByProj.set(p, t);
    } else {
      const si = classifyShelfForTask(t, 'paused', geom);
      const bi = si != null && geom.shelves[si] ? geom.shelves[si].targetBay : findPrimaryWorkBayIndex(geom);
      const st = geom.stages[bi];
      if (st?.staffing === 'singleton' && !pausedByBay.has(bi)) {
        pausedByBay.set(bi, t);
      } else if (p) {
        const key = `${bi}:${p}`;
        if (!pausedByProj.has(key)) pausedByProj.set(key, t);
        if (!pausedByProj.has(p)) pausedByProj.set(p, t);
      }
    }
  }

  const grouped = Array.from({ length: nBays }, () => []);
  for (const entry of list) {
    const bi = bayIndexForStage(entry.task, entry.stage, geom);
    if (bi >= 0 && bi < nBays) grouped[bi].push(entry);
  }

  const isAlertStage = s => s === 'decision' || s === 'blocked' || s === 'alert';
  const agents = [];
  const baySummary = geom.bayRects.map((rect, idx) => {
    const st = geom.stages[idx];
    return {
      index: idx,
      key: st.key,
      label: st.label,
      shortLabel: st.short_label,
      room: st.room,
      staffing: st.staffing,
      accentIndex: st.accentIndex,
      total: grouped[idx].length,
      liveOnlyCount: 0,
      visible: 0,
      overflow: 0,
      queuedCount: 0,
      hasAlert: grouped[idx].some(it => isAlertStage(it.stage)),
      x0: rect.x,
      x1: rect.x + rect.w,
      w: rect.w,
      cx: rect.cx,
    };
  });

  const { visible: visibleProjects, overflow: projectOverflow, total: totalProjects } =
    resolveVisibleProjects(list, options.projects, {
      excludeProjects: options.excludeProjects,
      strictProjects: options.strictProjects,
      workersByProject,
      geometry: geom,
    });

  // Pre-index tasks per bay by project for cross-bay status hints & worker deduplication
  const byBayProj = Array.from({ length: nBays }, () => new Map());
  const nonPrimaryTaskIds = new Set();
  const nonPrimaryWorkerLabels = new Set();
  for (let bi = 0; bi < nBays; bi += 1) {
    for (const e of grouped[bi]) {
      const p = String(e.task.project || '');
      if (!byBayProj[bi].has(p)) byBayProj[bi].set(p, []);
      byBayProj[bi].get(p).push(e);
      if (bi !== firstPerProjBay) {
        if (e.task.id) nonPrimaryTaskIds.add(String(e.task.id));
        if (e.task.live_worker) nonPrimaryWorkerLabels.add(String(e.task.live_worker).trim());
      }
    }
  }

  const isLentWorker = findLentWorkers(list, workersByProject);

  const desksByBay = {};
  const twoRowByBay = {};
  let assignedCommander = false;
  let assignedArchitect = false;

  for (let bi = 0; bi < nBays; bi += 1) {
    const st = geom.stages[bi];
    const rect = geom.bayRects[bi];
    const bayItems = grouped[bi];

    // ---- Terminal Bay (ALWAYS 1 Shipper beside Vault!) ----
    if (st.staffing === 'terminal') {
      baySummary[bi].visible = 1;
      const cx = geom.isGoldenSoftware6
        ? 425
        : Math.max(rect.x + 12, Math.min(rect.x + 13, rect.x + Math.floor(rect.w * 0.22)));
      const w = 16;
      const h = 22;
      const x = Math.round(cx - w / 2);
      const y = 95;
      agents.push({
        id: 'role:shipper',
        role: 'shipper',
        room: st.room,
        accentIndex: st.accentIndex,
        status: 'standby',
        stage: st.key,
        task: null,
        project: null,
        queuedCount: 0,
        queuedTasks: [],
        bayIndex: bi,
        slotIndex: 0,
        row: 1,
        cx,
        x,
        y,
        w,
        h,
        deskY: CRATE_BELT_Y,
        hitX: x - 2,
        hitY: y - 4,
        hitW: w + 4,
        hitH: h + 6,
        pinX: cx + 2,
        pinY: 82,
        isAlert: false,
        helmet: roleHelmets.shipper,
      });
      continue;
    }

    // ---- Golden Test Lab (0 fake bots when idle; up to 2 active project bots) ----
    if (geom.isGoldenSoftware && bi === testBayIdx) {
      const shownTests = bayItems.slice(0, 2);
      baySummary[bi].visible = shownTests.length;
      baySummary[bi].overflow = Math.max(0, bayItems.length - shownTests.length);
      const testXs = geom.isGoldenSoftware6
        ? (BAY2_TEST_XS[shownTests.length] || [])
        : (shownTests.length === 1 ? [rect.cx] : shownTests.length === 2 ? [rect.cx - 13, rect.cx + 13] : []);
      shownTests.forEach((entry, idx) => {
        const cx = testXs[idx];
        const w = 16;
        const h = 22;
        const x = Math.round(cx - w / 2);
        const y = 84;
        const proj = String(entry.task.project || 'tt');
        const pWorkers = workersByProject.get(proj) || [];
        const isUntrackedTest = Boolean(entry.task._untrackedLive);
        const effWorkers = pWorkers.length > 0
          ? pWorkers
          : (isUntrackedTest && entry.task.live_worker
            ? [{ project: proj, label: String(entry.task.live_worker), worktree: String(entry.task.live_worker), stage: entry.stage }]
            : []);
        agents.push({
          id: String(entry.task.id),
          role: 'project_bot',
          room: st.room,
          accentIndex: st.accentIndex,
          status: 'working',
          stage: entry.stage,
          task: entry.task,
          project: proj,
          liveWorkers: effWorkers,
          workerCount: Math.max(effWorkers.length, isUntrackedTest ? 1 : 0),
          queuedCount: 0,
          queuedTasks: [],
          bayIndex: bi,
          slotIndex: idx,
          row: 1,
          cx,
          x,
          y,
          w,
          h,
          deskY: CRATE_DESK_Y,
          hitX: x - 3,
          hitY: y - 4,
          hitW: w + 6,
          hitH: h + 8,
          pinX: cx,
          pinY: 70,
          isAlert: false,
          helmet: projectHelmetColor(proj, isDark),
        });
      });
      continue;
    }

    // ---- Dynamic Per-Project Bay (supports 1 OR MULTIPLE per_project bays!) ----
    if (st.staffing === 'per_project') {
      const isGoldenBay1 = geom.isGoldenSoftware6 && bi === 1;
      const isTwoRow = visibleProjects.length >= 4;
      twoRowByBay[bi] = isTwoRow;
      const seatPattern = computePerProjectSeats(rect, visibleProjects.length, isGoldenBay1);
      const desks = [];
      const bayProjMap = byBayProj[bi];
      const testProjMap = geom.isGoldenSoftware && testBayIdx >= 0 ? byBayProj[testBayIdx] : null;
      const revProjMap = reviewBay >= 0 && reviewBay !== bi ? byBayProj[reviewBay] : null;
      const deployProjMap = deployBayIdx >= 0 && deployBayIdx !== bi ? byBayProj[deployBayIdx] : null;
      const specProjMap = specBayIdx >= 0 && specBayIdx !== bi ? byBayProj[specBayIdx] : null;
      const dispatchProjMap = dispatchBayIdx >= 0 && dispatchBayIdx !== bi ? byBayProj[dispatchBayIdx] : null;

      visibleProjects.forEach((proj, idx) => {
        const seat = seatPattern[idx];
        const pHere = bayProjMap.get(proj) || [];
        const pTest = testProjMap ? (testProjMap.get(proj) || []) : [];
        const pRev = revProjMap ? (revProjMap.get(proj) || []) : [];
        const pDeploy = deployProjMap ? (deployProjMap.get(proj) || []) : [];
        const pSpec = specProjMap ? (specProjMap.get(proj) || []) : [];
        const pDispatch = dispatchProjMap ? (dispatchProjMap.get(proj) || []) : [];
        const pWorkers = workersByProject.get(proj) || [];
        const ownStageWorkers = pWorkers.filter(w => w.stage !== 'deploy');
        const workerCount = ownStageWorkers.length;

        const liveOnlyEligible = bi === firstPerProjBay && (geom.blueprint?.sensing?.worktree_roles !== false);
        const bayLiveWorkers = liveOnlyEligible
          ? ownStageWorkers.filter(w => {
            if (w.task_id && nonPrimaryTaskIds.has(w.task_id)) return false;
            if (w.label && nonPrimaryWorkerLabels.has(w.label)) return false;
            if (isLentWorker(proj, w)) return false;
            if (w.stage === 'review' && pRev.length > 0) return false;
            if (w.stage === 'test' && pTest.length > 0) return false;
            if (w.stage === 'spec' && pSpec.length > 0) return false;
            if (w.stage === 'dispatch' && pDispatch.length > 0) return false;
            if (w.stage === 'deploy') return false;
            return true;
          })
          : [];

        const helmet = projectHelmetColor(proj, isDark);
        const isBackRow = seat.row === 0;
        const w = isBackRow ? 14 : 16;
        const h = isBackRow ? 19 : 22;
        const y = isBackRow ? 56 : (isTwoRow ? 90 : 85);
        const x = Math.round(seat.cx - w / 2);
        const pinY = isBackRow ? 53 : (isTwoRow ? 90 : 70);
        const deskY = isBackRow ? CRATE_BACK_DESK_Y : CRATE_DESK_Y;

        const awayTesting = geom.isGoldenSoftware && bi === devBayIdx && pHere.length === 0 && pTest.length > 0;
        const hasLiveOnly = pHere.length === 0 && !awayTesting && bayLiveWorkers.length > 0;

        desks.push({
          project: proj,
          row: seat.row,
          cx: seat.cx,
          x,
          y,
          deskY,
          helmet,
          active: pHere.length > 0 || hasLiveOnly,
          awayTesting,
          inReview: pHere.length === 0 && !hasLiveOnly && pRev.length > 0,
          inDeploy: pHere.length === 0 && !hasLiveOnly && pDeploy.length > 0,
          inSpec: pHere.length === 0 && !hasLiveOnly && (pSpec.length > 0 || pDispatch.length > 0),
          workerCount,
          liveWorkers: ownStageWorkers,
        });

        if (awayTesting) return;

        const primaryTaskEntry = pHere[0] || null;
        const pausedKey = geom.isGoldenSoftware ? proj : `${bi}:${proj}`;
        const pausedProjTask = !primaryTaskEntry && !hasLiveOnly ? (pausedByProj.get(pausedKey) || null) : null;
        const isAlert = Boolean(primaryTaskEntry && isAlertStage(primaryTaskEntry.stage));
        const isPaused = Boolean(pausedProjTask && pRev.length === 0 && pDeploy.length === 0 && pSpec.length === 0 && pDispatch.length === 0);

        let status = 'standby';
        let linkedTask = null;
        let linkedStage = null;
        if (primaryTaskEntry) {
          status = isAlert ? 'alert' : 'working';
        } else if (hasLiveOnly) {
          status = 'working';
          baySummary[bi].liveOnlyCount += 1;
        } else if (isPaused) {
          status = 'paused';
        } else if (bi === firstPerProjBay && pDeploy.length > 0) {
          status = 'waiting_deploy';
          linkedTask = pDeploy[0].task;
          linkedStage = pDeploy[0].stage;
        } else if (bi === firstPerProjBay && pRev.length > 0) {
          status = 'waiting_review';
          linkedTask = pRev[0].task;
          linkedStage = pRev[0].stage;
        } else if (bi === firstPerProjBay && (pSpec.length > 0 || pDispatch.length > 0)) {
          status = 'waiting_spec';
          const up = pSpec[0] || pDispatch[0];
          linkedTask = up.task;
          linkedStage = up.stage;
        }

        const isUntrackedPrimary = Boolean(primaryTaskEntry && primaryTaskEntry.task && primaryTaskEntry.task._untrackedLive);
        const standbyId = bi === firstPerProjBay ? `proj:${proj}` : `proj:${proj}:${st.key}`;
        const effWorkers = ownStageWorkers.length > 0
          ? ownStageWorkers
          : (isUntrackedPrimary && primaryTaskEntry.task.live_worker
            ? [{ project: proj, label: String(primaryTaskEntry.task.live_worker), worktree: String(primaryTaskEntry.task.live_worker), stage: primaryTaskEntry.stage }]
            : []);
        agents.push({
          id: primaryTaskEntry
            ? (isUntrackedPrimary ? standbyId : String(primaryTaskEntry.task.id))
            : (isPaused ? String(pausedProjTask.id) : standbyId),
          role: 'project_bot',
          room: st.room,
          accentIndex: st.accentIndex,
          status,
          stage: primaryTaskEntry ? primaryTaskEntry.stage : (hasLiveOnly ? st.key : (isPaused ? 'paused' : 'standby')),
          task: primaryTaskEntry ? primaryTaskEntry.task : (isPaused ? pausedProjTask : null),
          linkedTask,
          linkedStage,
          project: proj,
          liveWorkers: effWorkers,
          workerCount: Math.max(workerCount, effWorkers.length, isUntrackedPrimary ? 1 : 0),
          isLiveOnly: hasLiveOnly,
          queuedCount: Math.max(0, pHere.length - 1),
          queuedTasks: pHere.slice(1).map(e => e.task),
          bayIndex: bi,
          slotIndex: idx,
          row: seat.row,
          cx: seat.cx,
          x,
          y,
          w,
          h,
          deskY,
          hitX: x - 2,
          hitY: y - 3,
          hitW: w + 4,
          hitH: h + 5,
          pinX: seat.cx,
          pinY,
          isAlert,
          isPaused,
          helmet,
        });
      });

      desksByBay[bi] = desks;
      baySummary[bi].visible = bayItems.length + baySummary[bi].liveOnlyCount;
      baySummary[bi].overflow = projectOverflow;
      baySummary[bi].projectCount = totalProjects;
      baySummary[bi].visibleProjects = visibleProjects.length;
      continue;
    }

    // ---- Singleton Bay (Dispatcher / Commander / Architect / SRE / Specialist — ALWAYS 1 bot!) ----
    const primary = bayItems[0] || null;
    const queued = Math.max(0, bayItems.length - 1);
    baySummary[bi].visible = primary ? 1 : 0;
    baySummary[bi].queuedCount = queued;
    baySummary[bi].overflow = 0;

    let role = 'specialist';
    let standbyId = `role:${st.key}`;
    if (st.key === 'dispatch') {
      role = 'dispatcher';
      standbyId = 'role:dispatcher';
    } else if (!assignedCommander && (st.room === 'exec_suite' || bi === 0)) {
      role = 'commander';
      standbyId = 'role:commander';
      assignedCommander = true;
    } else if (!assignedArchitect && (st.room === 'review_gallery' || st.state_hint === 'review')) {
      role = 'architect';
      standbyId = 'role:architect';
      assignedArchitect = true;
    } else if (st.key === 'deploy' || st.key === 'sre') {
      role = 'sre';
      standbyId = 'role:sre';
    }

    const pausedTask = pausedByBay.get(bi) || null;
    const cx = rect.cx;
    const w = 16;
    const h = 22;
    const x = Math.round(cx - w / 2);
    const y = 84;
    const isAlert = Boolean(primary && isAlertStage(primary.stage))
      || ((role === 'architect' || role === 'sre') && baySummary[bi].hasAlert);
    const isPaused = !primary && Boolean(pausedTask);
    const isDispLiveOnly = role === 'dispatcher' && !primary && !isPaused && dispatcherSignalActive;
    if (isDispLiveOnly) {
      baySummary[bi].liveOnlyCount += 1;
      baySummary[bi].visible = 1;
    }
    const proj = primary ? String(primary.task.project || '') : (isPaused ? String(pausedTask.project || '') : null);
    const isUntrackedPrimary = Boolean(primary && primary.task && primary.task._untrackedLive);
    const rawProjWorkers = primary && proj ? (workersByProject.get(proj) || []) : [];
    const workers = role === 'sre'
      ? rawProjWorkers.filter(wRec => wRec.stage === 'deploy' || (primary?.task?.id && wRec.task_id === String(primary.task.id)))
      : rawProjWorkers;
    const primaryLiveWorker = primary?.task?.live_worker ? String(primary.task.live_worker).trim() : '';
    const primaryIsLive = Boolean(primary && (isUntrackedPrimary || primary.task.live_state === 'live'));
    const effWorkers = workers.length > 0
      ? workers
      : (primaryIsLive && primaryLiveWorker
        ? [{
          project: proj || '',
          label: primaryLiveWorker,
          worktree: primaryLiveWorker,
          runner: (primary.task.runner && !['unknown', 'active', 'idle'].includes(String(primary.task.runner)))
            ? String(primary.task.runner)
            : null,
          host: primary.task.host ? String(primary.task.host) : null,
          stage: primary.stage,
        }]
        : []);

    agents.push({
      id: primary ? String(primary.task.id) : (isPaused ? String(pausedTask.id) : standbyId),
      role,
      room: st.room,
      accentIndex: st.accentIndex,
      status: primary ? (isAlert ? 'alert' : 'working') : (isDispLiveOnly ? 'working' : (isPaused ? 'paused' : 'standby')),
      stage: primary ? primary.stage : (isDispLiveOnly ? 'dispatch' : (isPaused ? 'paused' : 'standby')),
      task: primary ? primary.task : (isPaused ? pausedTask : null),
      project: proj,
      projectHelmet: primary
        ? projectHelmetColor(primary.task.project, isDark)
        : (isPaused ? projectHelmetColor(pausedTask.project, isDark) : null),
      liveWorkers: effWorkers,
      workerCount: Math.max(effWorkers.length, primaryIsLive ? 1 : 0, isDispLiveOnly ? 1 : 0),
      isLiveOnly: isDispLiveOnly,
      dispatcherLabel: role === 'dispatcher' ? dispatcherLabel : undefined,
      dispatcherStatus: role === 'dispatcher' ? dispatcherStatus : undefined,
      queuedCount: queued,
      queuedTasks: bayItems.slice(1).map(e => e.task),
      bayIndex: bi,
      slotIndex: 0,
      row: 1,
      cx,
      x,
      y,
      w,
      h,
      deskY: CRATE_DESK_Y,
      hitX: x - 3,
      hitY: y - 5,
      hitW: w + 6,
      hitH: h + 9,
      pinX: cx,
      pinY: 70,
      isAlert,
      isPaused,
      helmet: roleHelmets[role] || roleHelmets.specialist,
    });
  }

  const bay1Desks = firstPerProjBay >= 0 ? (desksByBay[firstPerProjBay] || []) : [];
  const isTwoRow = firstPerProjBay >= 0 ? Boolean(twoRowByBay[firstPerProjBay]) : false;

  return {
    width: STAGE_W,
    height: STAGE_H,
    bayWidth: STAGE_W / nBays,
    bayRects: geom.bayRects,
    geometry: geom,
    blueprint: geom.blueprint,
    agents,
    bays: baySummary,
    bay1Desks,
    desksByBay,
    isTwoRow,
    twoRowByBay,
    projects: visibleProjects,
    projectOverflow,
  };
}

export function hitTestAgents(layout, lx, ly) {
  if (!layout || !Array.isArray(layout.agents)) return null;
  for (let i = layout.agents.length - 1; i >= 0; i -= 1) {
    const a = layout.agents[i];
    if (lx >= a.hitX && lx <= a.hitX + a.hitW && ly >= a.hitY && ly <= a.hitY + a.hitH) {
      return a;
    }
  }
  return null;
}

// ---------------------------------------------------------------- Event-Driven Handoff State Machine

export function createInitialState(blueprint = null) {
  const geom = resolveGeometry(blueprint);
  return {
    frame: 0,
    beltOffset: 0,
    gearStep: 0,
    beltDir: 0, // 0 resting, +1 forward right, -1 reverse rework left
    shipFlash: 0,
    shipCheer: 0,
    commanderDispatchTimer: 0,
    shelfFlash: Array.from({ length: geom.shelves.length }, () => 0),
    hydrated: false,
    prevTaskMap: new Map(),
    transitCrates: [],
    finisherGhosts: [],
    pickupGlints: [],
    confetti: [],
    clouds: [
      { x: 4, y: 12, w: 10, speed: 0.18 },
      { x: 10, y: 5, w: 16, speed: 0.20 },
      { x: 38, y: 11, w: 14, speed: 0.16 },
      { x: 64, y: 6, w: 12, speed: 0.22 },
      { x: 18, y: 7, w: 13, speed: 0.18 },
    ],
    shootingStar: { x: 8, y: 17, ttl: 0, cooldown: 28 },
    nextCrateSeq: 1,
  };
}

function findReceiverForTask(layout, task, bayIndex, geometry = null) {
  const geom = resolveGeometry(geometry || layout?.geometry);
  if (bayIndex === geom.terminalBayIndex) {
    return { cx: geom.shipVaultX, deskY: CRATE_BELT_Y, agentId: 'role:shipper' };
  }
  const agents = layout?.agents || [];
  const tid = String(task?.id || '');
  const proj = String(task?.project || '');
  const exactInBay = agents.find(a => a.id === tid && a.bayIndex === bayIndex);
  if (exactInBay) return { cx: exactInBay.cx, deskY: exactInBay.deskY || CRATE_DESK_Y, agentId: exactInBay.id };
  const exact = agents.find(a => a.id === tid);
  if (exact && exact.bayIndex === bayIndex) {
    return { cx: exact.cx, deskY: exact.deskY || CRATE_DESK_Y, agentId: exact.id };
  }

  const stageMeta = geom.stages[bayIndex];
  const testBay = geom.isGoldenSoftware && geom.stageIndexByKey.has('test') ? geom.stageIndexByKey.get('test') : -1;
  if (stageMeta?.staffing === 'per_project' || (geom.isGoldenSoftware && bayIndex === testBay)) {
    const pb = agents.find(a => a.bayIndex === bayIndex && a.project === proj);
    if (pb) return { cx: pb.cx, deskY: pb.deskY || CRATE_DESK_Y, agentId: pb.id };
    const desks = layout?.desksByBay?.[bayIndex] || (bayIndex === 1 ? layout?.bay1Desks : null) || [];
    const desk = desks.find(d => d.project === proj);
    if (desk) return { cx: desk.cx, deskY: desk.deskY, agentId: `proj:${proj}` };
  }

  const bayAgent = agents.find(a => a.bayIndex === bayIndex);
  if (bayAgent) return { cx: bayAgent.cx, deskY: bayAgent.deskY || CRATE_DESK_Y, agentId: bayAgent.id };

  const rect = geom.bayRects[bayIndex] || geom.bayRects[Math.min(1, geom.bayRects.length - 1)];
  return { cx: rect.cx, deskY: CRATE_DESK_Y, agentId: null };
}

function stageShortLabel(stageKey, geometry) {
  const key = String(stageKey || '');
  if (geometry && geometry.stageIndexByKey?.has(key)) {
    const idx = geometry.stageIndexByKey.get(key);
    const st = geometry.stages[idx];
    if (st?.short_label) return st.short_label;
  }
  if (getLang() === 'en') {
    if (key === 'queue') return t('studio.stage_meta.queue.short');
    if (key === 'alert') return t('studio.stage_meta.alert.short');
    if (key === 'decision') return t('studio.stage_meta.decision.short');
    if (key === 'blocked') return t('studio.stage_meta.blocked.short');
    const loc = stageLabel(key);
    return loc || key || t('studio.scene.line_fallback');
  }
  return STAGE_SHORT_ZH[key] || key || t('studio.scene.line_fallback');
}

function buildTransitLabel(project, fromStage, toStage, rework, geometry = null) {
  const proj = String(project || 'tt');
  const toLbl = stageShortLabel(toStage, geometry);
  if (rework) return t('studio.scene.parcel_rework', { proj, to: toLbl });
  if (fromStage === 'queue') return t('studio.scene.parcel_dispatch', { proj, to: toLbl });
  const fromLbl = stageShortLabel(fromStage, geometry);
  return `${proj} ${fromLbl}→${toLbl}`;
}

function confettiOriginX(geom) {
  const termRect = geom.bayRects[geom.terminalBayIndex];
  return Math.min(STAGE_W - 14, termRect.cx + 10);
}

// Pure diff detector: compares previous task positions against next snapshot and returns real handoff crates.
// Works across any 3..6 stage blueprint; on initial hydration (options.hydrated === false), emits 0 crates.
export function diffTaskTransitions(prevMap, nextActiveItems = [], nextAllTasks = [], nextLayout = null, options = {}) {
  const isDark = Boolean(options.isDark);
  const hydrated = Boolean(options.hydrated);
  const geom = resolveGeometry(options.geometry || nextLayout?.geometry || options.blueprint);
  const terminalBay = geom.terminalBayIndex;
  const lastWorkBay = terminalBay - 1;
  const shelvesMeta = geom.shelves;
  const firstStageKey = geom.stages[0].key;
  const terminalKey = geom.stages[terminalBay].key;
  const intakeX = geom.isGoldenSoftware6 ? INTAKE_X : geom.intakeX;
  const shipVaultX = geom.shipVaultX;
  const confettiX = confettiOriginX(geom);

  let seq = Number(options.nextCrateSeq) || 1;
  const oldMap = prevMap instanceof Map ? prevMap : new Map();
  const nextMap = new Map();

  const nextShelves = Array.isArray(options.shelves)
    ? options.shelves
    : computeShelfLayout(nextAllTasks, nextActiveItems, {
      isDark,
      layout: nextLayout,
      blueprint: geom.blueprint,
      geometry: geom,
    });
  const shelfPosByTask = new Map();
  for (const shelf of nextShelves) {
    for (const crate of shelf.crates || []) {
      shelfPosByTask.set(crate.taskId, { shelfIndex: shelf.index, cx: shelf.cx, y: crate.y });
    }
    for (const t of shelf.tasks || []) {
      const tid = String(t.id);
      if (!shelfPosByTask.has(tid)) {
        shelfPosByTask.set(tid, { shelfIndex: shelf.index, cx: shelf.cx, y: shelf.y + 20 });
      }
    }
  }

  for (const entry of Array.isArray(nextActiveItems) ? nextActiveItems : []) {
    if (!entry || !entry.task || entry.task._untrackedLive) continue;
    const tid = String(entry.task.id);
    const closed = entry.stage === 'done' || entry.stage === terminalKey || entry.task.state === 'closed';
    const bayIndex = closed ? terminalBay : bayIndexForStage(entry.task, entry.stage, geom);
    const recv = findReceiverForTask(nextLayout, entry.task, bayIndex, geom);
    const onShelf = !closed && shelfPosByTask.has(tid);
    const shelfPos = onShelf ? shelfPosByTask.get(tid) : null;
    nextMap.set(tid, {
      taskId: tid,
      project: String(entry.task.project || 'tt'),
      title: String(entry.task.title || ''),
      stage: closed ? terminalKey : entry.stage,
      isRegisterTrack: Boolean(entry.task.last_action && String(entry.task.last_action).includes('補建追蹤單')),
      bayIndex,
      onShelf,
      shelfIndex: shelfPos ? shelfPos.shelfIndex : null,
      cx: shelfPos ? shelfPos.cx : recv.cx,
      deskY: shelfPos ? shelfPos.y : recv.deskY,
      agentId: recv.agentId,
      closed,
    });
  }

  const splitEpicMapForDiff = options.splitEpicMap instanceof Map
    ? options.splitEpicMap
    : buildSplitEpicMap(Array.isArray(nextAllTasks) ? nextAllTasks : []);
  for (const task of Array.isArray(nextAllTasks) ? nextAllTasks : []) {
    if (!task || !task.id || task._untrackedLive) continue;
    const tid = String(task.id);
    if (nextMap.has(tid)) continue;
    if (isSplitEpicContainer(task, splitEpicMapForDiff)) continue;
    const closed = task.state === 'closed';
    const shelfPos = !closed ? shelfPosByTask.get(tid) : null;
    const inferredIdx = !closed && !shelfPos ? classifyShelfForTask(task, task.paused ? 'paused' : 'queue', geom) : null;
    const fallbackShelf = inferredIdx != null ? shelvesMeta[inferredIdx] : null;
    const shelfIndex = shelfPos ? shelfPos.shelfIndex : (fallbackShelf ? fallbackShelf.index : null);
    nextMap.set(tid, {
      taskId: tid,
      project: String(task.project || 'tt'),
      title: String(task.title || ''),
      stage: closed ? terminalKey : 'queue',
      bayIndex: closed ? terminalBay : -1,
      onShelf: !closed && shelfIndex != null,
      shelfIndex,
      cx: closed ? shipVaultX : (shelfPos ? shelfPos.cx : (fallbackShelf ? fallbackShelf.cx : intakeX)),
      deskY: closed ? CRATE_BELT_Y : (shelfPos ? shelfPos.y : (fallbackShelf ? fallbackShelf.y + 20 : CRATE_DESK_Y)),
      agentId: closed ? 'role:shipper' : null,
      closed,
    });
  }

  if (!hydrated) {
    return { transitions: [], finisherGhosts: [], nextMap, nextCrateSeq: seq, commanderDispatchCount: 0 };
  }

  const transitions = [];
  const finisherGhosts = [];
  const cmdAgent = (nextLayout?.agents || []).find(a => a.role === 'commander' || a.bayIndex === 0);
  const commanderCx = cmdAgent ? cmdAgent.cx : geom.bayRects[0].cx;
  let commanderDispatchCount = 0;

  for (const [tid, next] of nextMap) {
    const prev = oldMap.get(tid);

    // 0. New queued task on Shelf (Commander PR split / Quick Dispatch -> Shelf)
    if (!prev && !next.closed && next.bayIndex < 0 && next.onShelf && next.shelfIndex != null) {
      const targetShelf = shelvesMeta[next.shelfIndex];
      if (targetShelf && commanderDispatchCount < MAX_DISPATCH_BATCH) {
        const helmet = projectHelmetColor(next.project, isDark);
        const startX = commanderCx;
        const startY = CRATE_DESK_Y;
        const endX = targetShelf.cx;
        const endY = next.deskY || (targetShelf.y + 20);
        const dir = endX >= startX ? 1 : -1;
        const delayFrames = commanderDispatchCount * COMMANDER_STAGGER_FRAMES;
        commanderDispatchCount += 1;
        transitions.push({
          id: `crate-${seq++}`,
          taskId: tid,
          project: next.project,
          title: next.title,
          helmet,
          fromBay: 0,
          fromShelf: null,
          toBay: -1,
          toShelf: next.shelfIndex,
          toRoom: null,
          isTerminal: false,
          terminalBayIndex: terminalBay,
          fromStage: firstStageKey,
          toStage: 'queue',
          rework: false,
          dir,
          delayFrames,
          phase: 'dropping',
          phaseFrame: 0,
          startX,
          startY,
          endX,
          endY,
          x: startX,
          y: startY,
          receiverAgentId: null,
          label: t('studio.scene.parcel_to_shelf', { proj: next.project }),
        });
      }
      continue;
    }

    // 1. Shelf / Queue / Unseen -> Active Bay (0..lastWorkBay)
    if ((!prev || prev.bayIndex < 0) && next.bayIndex >= 0 && next.bayIndex <= lastWorkBay && !next.closed) {
      const helmet = projectHelmetColor(next.project, isDark);
      const fromShelf = prev && prev.shelfIndex != null ? prev.shelfIndex : null;
      const originShelf = fromShelf != null ? shelvesMeta[fromShelf] : null;
      const startX = originShelf ? originShelf.cx : intakeX;
      const startY = originShelf ? (prev.deskY || originShelf.y + 20) : CRATE_BELT_Y;
      const dir = next.cx >= startX ? 1 : -1;
      transitions.push({
        id: `crate-${seq++}`,
        taskId: tid,
        project: next.project,
        title: next.title,
        helmet,
        fromBay: -1,
        fromShelf,
        toBay: next.bayIndex,
        toShelf: null,
        toRoom: geom.stages[next.bayIndex]?.room || null,
        isTerminal: false,
        terminalBayIndex: terminalBay,
        fromStage: 'queue',
        toStage: next.stage,
        rework: false,
        dir,
        delayFrames: 0,
        phase: originShelf ? 'dropping' : 'rolling',
        phaseFrame: 0,
        startX,
        startY,
        endX: next.cx,
        endY: next.deskY || CRATE_DESK_Y,
        x: startX,
        y: startY,
        receiverAgentId: next.agentId,
        label: (!prev && next.isRegisterTrack)
          ? t('studio.scene.parcel_track', { proj: next.project, to: stageShortLabel(next.stage, geom) })
          : buildTransitLabel(next.project, 'queue', next.stage, false, geom),
      });
      continue;
    }

    if (!prev || prev.bayIndex < 0 || prev.bayIndex > lastWorkBay) continue;

    // 0b. Active Bay (0..lastWorkBay) -> Shelf (Rework / kicked back to shelf or set to waiting!)
    if (!next.closed && next.bayIndex < 0 && next.onShelf && next.shelfIndex != null) {
      const targetShelf = shelvesMeta[next.shelfIndex];
      if (targetShelf) {
        const helmet = projectHelmetColor(prev.project || next.project, isDark);
        const startY = prev.deskY || CRATE_DESK_Y;
        const endX = targetShelf.cx;
        const endY = next.deskY || (targetShelf.y + 20);
        const dir = endX >= prev.cx ? 1 : -1;
        transitions.push({
          id: `crate-${seq++}`,
          taskId: tid,
          project: prev.project || next.project,
          title: next.title || prev.title,
          helmet,
          fromBay: prev.bayIndex,
          fromShelf: prev.onShelf ? prev.shelfIndex : null,
          toBay: -1,
          toShelf: next.shelfIndex,
          toRoom: null,
          isTerminal: false,
          terminalBayIndex: terminalBay,
          fromStage: prev.stage,
          toStage: 'queue',
          rework: true,
          dir,
          delayFrames: 0,
          phase: 'dropping',
          phaseFrame: 0,
          startX: prev.cx,
          startY,
          endX,
          endY,
          x: prev.cx,
          y: startY,
          receiverAgentId: null,
          label: t('studio.scene.parcel_return_shelf', { proj: prev.project || next.project }),
        });
        finisherGhosts.push({
          x: prev.cx,
          y: startY - 4,
          bayIndex: prev.bayIndex,
          project: prev.project,
          color: '#f59e0b',
          ttl: DROP_FRAMES,
        });
      }
      continue;
    }

    // 1b. Overflow Shelf -> Promoted onto same bay's primary desk
    if (prev.onShelf && !next.onShelf && !next.closed && next.bayIndex === prev.bayIndex) {
      const helmet = projectHelmetColor(next.project, isDark);
      const originShelf = prev.shelfIndex != null ? shelvesMeta[prev.shelfIndex] : null;
      const startX = originShelf ? originShelf.cx : prev.cx;
      const startY = prev.deskY || (originShelf ? originShelf.y + 20 : CRATE_DESK_Y);
      const dir = next.cx >= startX ? 1 : -1;
      transitions.push({
        id: `crate-${seq++}`,
        taskId: tid,
        project: next.project,
        title: next.title,
        helmet,
        fromBay: prev.bayIndex,
        fromShelf: prev.shelfIndex,
        toBay: next.bayIndex,
        toShelf: null,
        toRoom: geom.stages[next.bayIndex]?.room || null,
        isTerminal: false,
        terminalBayIndex: terminalBay,
        fromStage: 'queue',
        toStage: next.stage,
        rework: false,
        dir,
        delayFrames: 0,
        phase: 'dropping',
        phaseFrame: 0,
        startX,
        startY,
        endX: next.cx,
        endY: next.deskY || CRATE_DESK_Y,
        x: startX,
        y: startY,
        receiverAgentId: next.agentId,
        label: (!prev && next.isRegisterTrack)
          ? t('studio.scene.parcel_track', { proj: next.project, to: stageShortLabel(next.stage, geom) })
          : buildTransitLabel(next.project, 'queue', next.stage, false, geom),
      });
      continue;
    }

    // 2. Active Bay (0..lastWorkBay) -> Terminal Vault!
    if (next.closed) {
      const helmet = projectHelmetColor(prev.project || next.project, isDark);
      const startY = prev.deskY || CRATE_DESK_Y;
      transitions.push({
        id: `crate-${seq++}`,
        taskId: tid,
        project: prev.project || next.project,
        title: next.title || prev.title,
        helmet,
        fromBay: prev.bayIndex,
        fromShelf: prev.onShelf ? prev.shelfIndex : null,
        toBay: terminalBay,
        toShelf: null,
        toRoom: geom.stages[terminalBay]?.room || 'publish_gate',
        isTerminal: true,
        terminalBayIndex: terminalBay,
        shipVaultX,
        confettiX,
        fromStage: prev.stage,
        toStage: terminalKey,
        rework: false,
        dir: 1,
        delayFrames: 0,
        phase: 'dropping',
        phaseFrame: 0,
        startX: prev.cx,
        startY,
        endX: shipVaultX,
        endY: CRATE_BELT_Y,
        x: prev.cx,
        y: startY,
        receiverAgentId: 'role:shipper',
        label: buildTransitLabel(prev.project || next.project, prev.stage, terminalKey, false, geom),
      });
      finisherGhosts.push({
        x: prev.cx,
        y: startY - 4,
        bayIndex: prev.bayIndex,
        project: prev.project,
        color: helmet.hi,
        ttl: DROP_FRAMES,
      });
      continue;
    }

    // 3. Stage-to-Stage Handoff (including Rework when toBay < fromBay!)
    if (next.bayIndex >= 0 && next.bayIndex <= lastWorkBay && next.bayIndex !== prev.bayIndex) {
      const rework = next.bayIndex < prev.bayIndex;
      const dir = next.cx >= prev.cx ? 1 : -1;
      const helmet = projectHelmetColor(next.project, isDark);
      const startY = prev.deskY || CRATE_DESK_Y;
      transitions.push({
        id: `crate-${seq++}`,
        taskId: tid,
        project: next.project,
        title: next.title,
        helmet,
        fromBay: prev.bayIndex,
        fromShelf: prev.onShelf ? prev.shelfIndex : null,
        toBay: next.bayIndex,
        toShelf: null,
        toRoom: geom.stages[next.bayIndex]?.room || null,
        isTerminal: false,
        terminalBayIndex: terminalBay,
        fromStage: prev.stage,
        toStage: next.stage,
        rework,
        dir,
        delayFrames: 0,
        phase: 'dropping',
        phaseFrame: 0,
        startX: prev.cx,
        startY,
        endX: next.cx,
        endY: next.deskY || CRATE_DESK_Y,
        x: prev.cx,
        y: startY,
        receiverAgentId: next.agentId,
        label: buildTransitLabel(next.project, prev.stage, next.stage, rework, geom),
      });
      finisherGhosts.push({
        x: prev.cx,
        y: startY - 4,
        bayIndex: prev.bayIndex,
        project: prev.project,
        color: rework ? '#f59e0b' : helmet.hi,
        ttl: DROP_FRAMES,
      });
    }
  }

  return { transitions, finisherGhosts, nextMap, nextCrateSeq: seq, commanderDispatchCount };
}

function readSeenCatchupIds(options = {}) {
  if (options.seenIds instanceof Set) return [...options.seenIds].map(String);
  if (Array.isArray(options.seenIds)) return options.seenIds.map(String);
  const storage = options.storage;
  if (storage && typeof storage.getItem === 'function') {
    try {
      const raw = storage.getItem(CATCHUP_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      return [];
    }
  }
  return [];
}

function writeSeenCatchupIds(ids, options = {}) {
  const trimmed = ids.slice(-CATCHUP_SEEN_CAP);
  const storage = options.storage;
  if (options.persist !== false && storage && typeof storage.setItem === 'function') {
    try {
      storage.setItem(CATCHUP_STORAGE_KEY, JSON.stringify(trimmed));
    } catch {
      // ignore storage errors in restricted contexts
    }
  }
  return trimmed;
}

export function computeRecentCatchupTransitions(events = [], tasks = [], layout = null, options = {}) {
  const nowSec = Number.isFinite(Number(options.nowSec)) ? Number(options.nowSec) : Date.now() / 1000;
  const windowSec = Number.isFinite(Number(options.windowSec)) ? Number(options.windowSec) : CATCHUP_WINDOW_SEC;
  const maxCount = Number.isFinite(Number(options.maxCount)) ? Number(options.maxCount) : CATCHUP_MAX_ITEMS;
  const isDark = Boolean(options.isDark);
  const geom = resolveGeometry(options.geometry || layout?.geometry || options.blueprint);
  const terminalBay = geom.terminalBayIndex;
  const reviewBay = findReviewBayIndex(geom);
  const workBay = findPrimaryWorkBayIndex(geom);
  const firstStageKey = geom.stages[0].key;
  const terminalKey = geom.stages[terminalBay].key;
  const reviewKey = geom.stages[reviewBay]?.key || 'review';
  const workKey = geom.stages[workBay]?.key || 'dev';
  const shipVaultX = geom.shipVaultX;
  const confettiX = confettiOriginX(geom);

  let seq = Number(options.nextCrateSeq) || 1;

  const existingSeen = readSeenCatchupIds(options);
  const seenSet = new Set(existingSeen);
  const nextSeen = [...existingSeen];

  if (!Array.isArray(events) || events.length === 0) {
    return { transitions: [], seenIds: nextSeen.slice(-CATCHUP_SEEN_CAP), nextCrateSeq: seq, commanderDispatchCount: 0 };
  }

  const taskById = new Map();
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (t && t.id) taskById.set(String(t.id), t);
  }

  const shelves = Array.isArray(options.shelves)
    ? options.shelves
    : computeShelfLayout(tasks, [], { isDark, layout, blueprint: geom.blueprint, geometry: geom });
  const shelfPosByTask = new Map();
  for (const shelf of shelves) {
    for (const crate of shelf.crates || []) {
      shelfPosByTask.set(crate.taskId, { shelfIndex: shelf.index, cx: shelf.cx, y: crate.y });
    }
    for (const t of shelf.tasks || []) {
      const tid = String(t.id);
      if (!shelfPosByTask.has(tid)) {
        shelfPosByTask.set(tid, { shelfIndex: shelf.index, cx: shelf.cx, y: shelf.y + 20 });
      }
    }
  }

  const cmdAgent = (layout?.agents || []).find(a => a.role === 'commander' || a.bayIndex === 0);
  const commanderCx = cmdAgent ? cmdAgent.cx : geom.bayRects[0].cx;
  const archAgent = (layout?.agents || []).find(a => a.role === 'architect' || a.bayIndex === reviewBay);
  const archCx = archAgent ? archAgent.cx : geom.bayRects[reviewBay].cx;
  const archY = archAgent ? archAgent.deskY : CRATE_DESK_Y;

  const sorted = [...events]
    .filter(ev => ev && typeof ev === 'object')
    .sort((a, b) => (Number(b.happened_at) || 0) - (Number(a.happened_at) || 0));

  const transitions = [];
  const usedTasks = new Set();
  let commanderDispatchCount = 0;

  for (const ev of sorted) {
    if (transitions.length >= maxCount) break;
    const ts = Number(ev.happened_at);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    const age = nowSec - ts;
    if (age < -5 || age > windowSec) continue;

    const evKey = ev.id != null
      ? `ev:${ev.id}`
      : `${ev.task_id || ''}:${ev.kind || ''}:${ts}:${ev.summary || ''}`;
    if (seenSet.has(evKey)) continue;

    const tid = ev.task_id ? String(ev.task_id) : '';
    if (!tid || usedTasks.has(tid)) continue;

    const task = taskById.get(tid) || null;
    const project = String(task?.project || ev.project || 'tt');
    const title = String(task?.title || ev.title || '');
    const kind = String(ev.kind || '').trim();
    const summary = String(ev.summary || '');
    const helmet = projectHelmetColor(project, isDark);

    const isClosedEv = kind === 'closed'
      || kind === 'DONE'
      || kind === 'merged'
      || ((kind === 'set-state' || kind === 'ui_task_state' || kind === 'progress')
        && /(?:->|→)\s*closed\b/i.test(summary));
    const isAddEv = kind === 'add' || kind === 'task_add';
    const isToReviewEv = (kind === 'progress' || kind === 'ui_task_state' || kind === 'set-state')
      && /(?:running\s*)?(?:->|→)\s*review\b/i.test(summary);

    let crate = null;

    if (isClosedEv) {
      const deployBayIdx = geom.stageIndexByKey.has('deploy') ? geom.stageIndexByKey.get('deploy') : -1;
      const taskStageNorm = normalizeStageAlias(task?.stage || '');
      const fromDeploy = deployBayIdx >= 0 && (taskStageNorm === 'deploy' || /deploy\s*(?:->|→)\s*closed/i.test(summary));
      const fromReview = !fromDeploy && (task?.segment === 'ship' || /review\s*(?:->|→)\s*closed/i.test(summary));
      const fromBay = fromDeploy ? deployBayIdx : (fromReview ? reviewBay : workBay);
      const fromStage = fromDeploy ? 'deploy' : (fromReview ? reviewKey : workKey);
      const origin = findReceiverForTask(layout, task || { id: tid, project }, fromBay, geom);
      crate = {
        id: `crate-${seq++}`,
        taskId: tid,
        project,
        title,
        helmet,
        fromBay,
        fromShelf: null,
        toBay: terminalBay,
        toShelf: null,
        toRoom: geom.stages[terminalBay]?.room || 'publish_gate',
        isTerminal: true,
        terminalBayIndex: terminalBay,
        shipVaultX,
        confettiX,
        fromStage,
        toStage: terminalKey,
        rework: false,
        dir: 1,
        delayFrames: transitions.length * COMMANDER_STAGGER_FRAMES,
        phase: 'dropping',
        phaseFrame: 0,
        startX: origin.cx,
        startY: origin.deskY || CRATE_DESK_Y,
        endX: shipVaultX,
        endY: CRATE_BELT_Y,
        x: origin.cx,
        y: origin.deskY || CRATE_DESK_Y,
        receiverAgentId: 'role:shipper',
        label: buildTransitLabel(project, fromStage, terminalKey, false, geom),
        catchup: true,
      };
    } else if (isAddEv && task && (task.state === 'ready' || task.state === 'waiting' || task.state === 'draft')) {
      const sp = shelfPosByTask.get(tid);
      const inferredShelf = sp ? sp.shelfIndex : classifyShelfForTask(task, 'queue', geom);
      if (inferredShelf != null && (inferredShelf === 0 || inferredShelf === 1) && geom.shelves[inferredShelf]) {
        const targetShelf = geom.shelves[inferredShelf];
        const endX = targetShelf.cx;
        const endY = sp ? sp.y : (targetShelf.y + 20);
        const dir = endX >= commanderCx ? 1 : -1;
        commanderDispatchCount += 1;
        crate = {
          id: `crate-${seq++}`,
          taskId: tid,
          project,
          title,
          helmet,
          fromBay: 0,
          fromShelf: null,
          toBay: -1,
          toShelf: inferredShelf,
          toRoom: null,
          isTerminal: false,
          terminalBayIndex: terminalBay,
          fromStage: firstStageKey,
          toStage: 'queue',
          rework: false,
          dir,
          delayFrames: transitions.length * COMMANDER_STAGGER_FRAMES,
          phase: 'dropping',
          phaseFrame: 0,
          startX: commanderCx,
          startY: CRATE_DESK_Y,
          endX,
          endY,
          x: commanderCx,
          y: CRATE_DESK_Y,
          receiverAgentId: null,
          label: t('studio.scene.parcel_to_shelf', { proj: project }),
          catchup: true,
        };
      }
    } else if (isToReviewEv && (!task || task.state !== 'closed') && reviewBay !== workBay) {
      const origin = findReceiverForTask(layout, task || { id: tid, project }, workBay, geom);
      const dir = archCx >= origin.cx ? 1 : -1;
      crate = {
        id: `crate-${seq++}`,
        taskId: tid,
        project,
        title,
        helmet,
        fromBay: workBay,
        fromShelf: null,
        toBay: reviewBay,
        toShelf: null,
        toRoom: geom.stages[reviewBay]?.room || 'review_gallery',
        isTerminal: false,
        terminalBayIndex: terminalBay,
        fromStage: workKey,
        toStage: reviewKey,
        rework: false,
        dir,
        delayFrames: transitions.length * COMMANDER_STAGGER_FRAMES,
        phase: 'dropping',
        phaseFrame: 0,
        startX: origin.cx,
        startY: origin.deskY || CRATE_DESK_Y,
        endX: archCx,
        endY: archY,
        x: origin.cx,
        y: origin.deskY || CRATE_DESK_Y,
        receiverAgentId: archAgent ? archAgent.id : 'role:architect',
        label: buildTransitLabel(project, workKey, reviewKey, false, geom),
        catchup: true,
      };
    }

    if (crate) {
      transitions.push(crate);
      usedTasks.add(tid);
      seenSet.add(evKey);
      nextSeen.push(evKey);
    }
  }

  const savedSeen = writeSeenCatchupIds(nextSeen, options);
  return { transitions, seenIds: savedSeen, nextCrateSeq: seq, commanderDispatchCount };
}

function spawnConfettiBurst(state, originX = 452, originY = 104) {
  state.shipFlash = 14;
  state.shipCheer = 18;
  for (let i = 0; i < 22; i += 1) {
    const angle = -Math.PI * 0.92 + (i / 21) * Math.PI * 0.84;
    const speed = 1.7 + (i % 4) * 0.7;
    state.confetti.push({
      x: originX + ((i % 3) - 1) * 3,
      y: originY,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - 1.2,
      life: 18 + (i % 5) * 3,
      size: i % 3 === 0 ? 2 : 1,
      color: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
    });
  }
}

// Steps a single in-flight crate (delayed -> dropping -> rolling -> picking_up / shipping).
// Dynamically supports any 3..6 stage terminal bay, vault X, and shelf index without sticking.
export function stepCrate(crate, state, options = {}) {
  if (!crate) return { keep: false, shipped: false, pickedUp: false };
  if ((crate.delayFrames || 0) > 0) {
    crate.delayFrames -= 1;
    return { keep: true, shipped: false, pickedUp: false };
  }

  const geom = options?.geometry || (options?.blueprint ? computePipelineGeometry(options.blueprint) : null);
  const terminalBay = geom
    ? geom.terminalBayIndex
    : (Number.isInteger(crate.terminalBayIndex) ? crate.terminalBayIndex : BAY_COUNT - 1);
  const isTerminal = crate.isTerminal != null ? Boolean(crate.isTerminal) : crate.toBay === terminalBay;
  const vaultX = Number.isFinite(crate.shipVaultX)
    ? crate.shipVaultX
    : (geom ? geom.shipVaultX : (isTerminal && Number.isFinite(crate.endX) ? crate.endX : SHIP_VAULT_X));
  const burstX = Number.isFinite(crate.confettiX)
    ? crate.confettiX
    : (geom ? confettiOriginX(geom) : Math.min(STAGE_W - 14, vaultX + 8));

  if (crate.phase === 'dropping') {
    crate.phaseFrame += 1;
    const t = Math.min(1, crate.phaseFrame / DROP_FRAMES);
    const y0 = crate.startY ?? CRATE_DESK_Y;
    crate.y = Math.round(y0 + (CRATE_BELT_Y - y0) * t);
    if (crate.phaseFrame >= DROP_FRAMES) {
      crate.y = CRATE_BELT_Y;
      crate.phase = 'rolling';
      crate.phaseFrame = 0;
    }
    return { keep: true, shipped: false, pickedUp: false };
  }
  if (crate.phase === 'rolling') {
    crate.y = CRATE_BELT_Y;
    const stepDir = crate.dir < 0 ? -1 : 1;
    crate.x += stepDir * ROLL_SPEED;
    if (isTerminal && ((stepDir > 0 && crate.x >= vaultX) || (stepDir < 0 && crate.x <= vaultX))) {
      crate.x = vaultX;
      crate.phase = 'shipping';
      crate.phaseFrame = 0;
      spawnConfettiBurst(state, burstX, 104);
      return { keep: true, shipped: true, pickedUp: false };
    }
    const reachedTarget = (stepDir > 0 && crate.x >= crate.endX)
      || (stepDir < 0 && crate.x <= crate.endX);
    if (reachedTarget) {
      crate.x = crate.endX;
      crate.phase = 'picking_up';
      crate.phaseFrame = 0;
      return { keep: true, shipped: false, pickedUp: false };
    }
    return { keep: true, shipped: false, pickedUp: false };
  }
  if (crate.phase === 'picking_up') {
    crate.phaseFrame += 1;
    const t = Math.min(1, crate.phaseFrame / PICKUP_FRAMES);
    const y1 = crate.endY ?? CRATE_DESK_Y;
    crate.y = Math.round(CRATE_BELT_Y - (CRATE_BELT_Y - y1) * t);
    if (crate.phaseFrame >= PICKUP_FRAMES) {
      if (crate.toBay === -1 && crate.toShelf != null && crate.toShelf >= 0) {
        if (!Array.isArray(state.shelfFlash)) state.shelfFlash = [];
        while (state.shelfFlash.length <= crate.toShelf) state.shelfFlash.push(0);
        state.shelfFlash[crate.toShelf] = 10;
      }
      if (!Array.isArray(state.pickupGlints)) state.pickupGlints = [];
      state.pickupGlints.push({
        x: crate.x,
        y: y1 - 4,
        color: crate.rework ? '#f59e0b' : (crate.helmet?.hi || '#fff0a6'),
        ttl: 8,
      });
      return { keep: false, shipped: false, pickedUp: true };
    }
    return { keep: true, shipped: false, pickedUp: false };
  }
  if (crate.phase === 'shipping') {
    crate.phaseFrame += 1;
    crate.x += 2;
    return { keep: crate.phaseFrame < SHIP_ENTRY_FRAMES, shipped: false, pickedUp: false };
  }
  return { keep: false, shipped: false, pickedUp: false };
}

export function stepTransitCrates(state, options = {}) {
  const crates = Array.isArray(state.transitCrates) ? state.transitCrates : [];
  const activeRolling = crates.find(c => !(c.delayFrames > 0) && (c.phase === 'rolling' || c.phase === 'shipping'));
  const beltDir = activeRolling ? (activeRolling.dir < 0 ? -1 : 1) : 0;
  state.beltDir = beltDir;

  if (beltDir > 0) {
    state.beltOffset = (state.beltOffset + 2) % 12;
    state.gearStep = (state.gearStep + 1) % 2;
  } else if (beltDir < 0) {
    state.beltOffset = (state.beltOffset + 10) % 12;
    state.gearStep = (state.gearStep + 1) % 2;
  }

  const nextCrates = [];
  const shipped = [];
  const pickedUp = [];

  for (const crate of crates) {
    const res = stepCrate(crate, state, options);
    if (res.shipped) shipped.push(crate);
    if (res.pickedUp) pickedUp.push(crate);
    if (res.keep) nextCrates.push(crate);
  }

  state.transitCrates = nextCrates;

  state.finisherGhosts = (state.finisherGhosts || []).filter(g => {
    g.ttl -= 1;
    return g.ttl > 0;
  });
  state.pickupGlints = (state.pickupGlints || []).filter(g => {
    g.ttl -= 1;
    return g.ttl > 0;
  });

  return { beltDir, shipped, pickedUp };
}

export function stepState(state, options = {}) {
  state.frame += 1;
  if (state.shipFlash > 0) state.shipFlash -= 1;
  if (state.shipCheer > 0) state.shipCheer -= 1;
  if (state.commanderDispatchTimer > 0) state.commanderDispatchTimer -= 1;
  if (Array.isArray(state.shelfFlash)) {
    for (let i = 0; i < state.shelfFlash.length; i += 1) {
      if (state.shelfFlash[i] > 0) state.shelfFlash[i] -= 1;
    }
  }

  for (const cl of state.clouds || []) {
    cl.x = (cl.x + cl.speed) % 140;
  }

  if (state.shootingStar.ttl > 0) {
    state.shootingStar.x += 4;
    state.shootingStar.y += 1.2;
    state.shootingStar.ttl -= 1;
  } else if (state.shootingStar.cooldown > 0) {
    state.shootingStar.cooldown -= 1;
  } else {
    state.shootingStar = { x: 8, y: 17, ttl: 10, cooldown: 96 };
  }

  const crateEvents = stepTransitCrates(state, options);

  const nextConfetti = [];
  for (const p of state.confetti) {
    p.x += p.vx;
    p.y += p.vy;
    p.vy += 0.28;
    p.life -= 1;
    if (p.life > 0 && p.y < 146) nextConfetti.push(p);
  }
  state.confetti = nextConfetti;
  return crateEvents;
}

// ---------------------------------------------------------------- Drawing Primitives

function px(ctx, x, y, w, h, color) {
  ctx.fillStyle = color;
  ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
}

function framedRect(ctx, x, y, w, h, fill, border) {
  px(ctx, x, y, w, h, border);
  if (w > 2 && h > 2) px(ctx, x + 1, y + 1, w - 2, h - 2, fill);
}

function ditherTrapezoid(ctx, topX, topW, botX, botW, y0, y1, color, step = 2) {
  ctx.fillStyle = color;
  const span = Math.max(1, y1 - y0);
  for (let y = y0; y <= y1; y += 1) {
    const t = (y - y0) / span;
    const xStart = Math.round(topX + (botX - topX) * t);
    const width = Math.round(topW + (botW - topW) * t);
    const parity = y % step;
    for (let x = xStart; x < xStart + width; x += 1) {
      if ((x + parity) % step === 0) {
        ctx.fillRect(x, y, 1, 1);
      }
    }
  }
}

function drawBitmapText(ctx, text, x, y, color, spacing = 1) {
  ctx.fillStyle = color;
  let cx = Math.round(x);
  const cy = Math.round(y);
  for (const ch of String(text)) {
    const g = GLYPHS[ch];
    if (!g) {
      cx += 2 + spacing;
      continue;
    }
    for (let r = 0; r < g.length; r += 1) {
      const row = g[r];
      for (let c = 0; c < row.length; c += 1) {
        if (row[c] === '1') ctx.fillRect(cx + c, cy + r, 1, 1);
      }
    }
    cx += g[0].length + spacing;
  }
}

function measureBitmapText(text, spacing = 1) {
  let w = 0;
  const s = String(text);
  for (let i = 0; i < s.length; i += 1) {
    const g = GLYPHS[s[i]];
    w += g ? g[0].length : 2;
    if (i < s.length - 1) w += spacing;
  }
  return w;
}

function getTaipeiClockParts(nowMs = Date.now()) {
  try {
    const fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Taipei',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    const parts = fmt.formatToParts(new Date(nowMs));
    const h = Number(parts.find(p => p.type === 'hour')?.value || 0);
    const m = Number(parts.find(p => p.type === 'minute')?.value || 0);
    const s = Number(parts.find(p => p.type === 'second')?.value || 0);
    return { h, m, s };
  } catch {
    const d = new Date(nowMs);
    return { h: d.getHours(), m: d.getMinutes(), s: d.getSeconds() };
  }
}

function withBayClip(ctx, bay, drawFn) {
  if (typeof ctx.save === 'function' && typeof ctx.clip === 'function') {
    ctx.save();
    ctx.beginPath();
    ctx.rect(bay.x, 6, bay.w, 126);
    ctx.clip();
    drawFn();
    ctx.restore();
  } else {
    drawFn();
  }
}

function bayInnerBounds(bay, stageCount) {
  const x0 = bay.x + (bay.index === 0 ? 2 : 1);
  const x1 = bay.x + bay.w - (bay.index === stageCount - 1 ? 2 : 1);
  return { x0, x1, iw: Math.max(16, x1 - x0) };
}

function palBayColor(pal, key, idx) {
  const arr = pal[key];
  return arr[idx % arr.length];
}

function drawWindow(ctx, x, y, w, h, pal, isDark, frame, state, hasMoon, opts = {}) {
  if (w < 12 || h < 12) return;
  const executiveBlinds = Boolean(opts.executiveBlinds);
  const frameBorder = executiveBlinds ? pal.mahoganyDark : pal.ink;
  framedRect(ctx, x, y, w, h, pal.skyTop, frameBorder);
  px(ctx, x + 1, y + 1, w - 2, h - 2, pal.skyTop);
  px(ctx, x + 1, y + Math.floor(h * 0.42), w - 2, Math.floor(h * 0.30), pal.skyMid);
  px(ctx, x + 1, y + Math.floor(h * 0.72), w - 2, h - 2 - Math.floor(h * 0.72), pal.skyLow);

  const canClip = typeof ctx.save === 'function' && typeof ctx.clip === 'function';
  if (canClip) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x + 1, y + 1, w - 2, h - 2);
    ctx.clip();
  }

  if (isDark) {
    for (let sx = x + 2; sx < x + w - 2; sx += 9) {
      const bh = 5 + ((sx * 7) % 6);
      px(ctx, sx, y + h - 1 - bh, 7, bh, pal.citySil);
      if ((sx + Math.floor(frame / 48)) % 3 !== 0) {
        px(ctx, sx + 2, y + h - bh + 1, 1, 1, pal.gold);
      }
      if (sx % 2 === 0) {
        px(ctx, sx + 4, y + h - bh + 3, 1, 1, pal.ledAmber);
      }
    }
    // Window-relative deterministic twinkling stars
    const starTop = executiveBlinds ? y + 11 : y + 4;
    const starSpanY = Math.max(4, h - (starTop - y) - 7);
    const stepX = w >= 60 ? 12 : 8;
    let sIdx = 0;
    for (let rx = 4; rx < w - 4; rx += stepX) {
      const sx = x + rx;
      const sy = starTop + ((rx * 7 + sIdx * 5) % starSpanY);
      const phase = (sIdx * 3 + Math.floor(x / 10)) % 10;
      const tick = (Math.floor(frame / 6) + phase) % 12;
      if (tick === 0 || tick === 1) {
        px(ctx, sx, sy, 1, 1, '#fff8cf');
        px(ctx, sx - 1, sy, 3, 1, '#a9ceff');
        px(ctx, sx, sy - 1, 1, 3, '#a9ceff');
      } else if (tick < 9) {
        px(ctx, sx, sy, 1, 1, tick % 2 === 0 ? '#fff4c4' : '#a9ceff');
      }
      sIdx += 1;
    }
    if (hasMoon && w >= 22) {
      const mx = executiveBlinds ? x + w - 10 : x + w - 12;
      const my = executiveBlinds ? y + 10 : y + 4;
      px(ctx, mx + 1, my, 4, 1, '#ffe58f');
      px(ctx, mx, my + 1, 3, 5, '#ffe58f');
      px(ctx, mx + 1, my + 6, 4, 1, '#ffe58f');
      px(ctx, mx + 2, my + 2, 2, 3, pal.skyMid);
    }
    if (state?.shootingStar && state.shootingStar.ttl > 0 && w >= 54) {
      const st = state.shootingStar;
      const ssx = x + (st.x % Math.max(20, w - 8));
      const ssy = y + Math.min(h - 6, Math.max(3, st.y - 12));
      px(ctx, ssx, ssy, 2, 1, '#fffdf7');
      px(ctx, ssx - 2, ssy - 1, 2, 1, '#a9ceff');
      px(ctx, ssx - 4, ssy - 2, 2, 1, '#5878b8');
    }
  } else {
    for (let sx = x + 2; sx < x + w - 2; sx += 11) {
      const bh = 4 + ((sx * 5) % 5);
      px(ctx, sx, y + h - 1 - bh, 9, bh, pal.citySil);
    }
    const clouds = state?.clouds || [];
    const spanW = w + 18;
    for (let ci = 0; ci < clouds.length; ci += 1) {
      if (w < 32 && ci > 1) break;
      const cl = clouds[ci];
      const cx = x - cl.w + Math.round((cl.x + ci * 19) % spanW);
      if (cx + cl.w < x || cx > x + w) continue;
      const cy = y + Math.min(h - 8, cl.y);
      px(ctx, cx + 2, cy, cl.w - 4, 2, pal.cloud);
      px(ctx, cx, cy + 2, cl.w, 3, pal.cloud);
      px(ctx, cx + 1, cy + 4, cl.w - 2, 1, pal.cloudShade);
    }
    if (!executiveBlinds) {
      px(ctx, x + 4, y + 4, 2, 1, pal.windowGlint);
      px(ctx, x + 3, y + 5, 2, 1, pal.windowGlint);
      px(ctx, x + 2, y + 6, 2, 1, pal.windowGlint);
    }
  }

  if (executiveBlinds) {
    px(ctx, x + 1, y + 1, w - 2, 2, pal.mahoganyFront);
    px(ctx, x + 1, y + 1, w - 2, 1, pal.brass);
    for (const sy of [y + 4, y + 6, y + 8]) {
      px(ctx, x + 1, sy, w - 2, 1, pal.blindWood);
      px(ctx, x + 1, sy + 1, w - 2, 1, pal.blindShade);
    }
    px(ctx, x + 6, y + 3, 1, 7, pal.brass);
    px(ctx, x + w - 7, y + 3, 1, 7, pal.brass);
    px(ctx, x + w - 3, y + 3, 1, 11, pal.brass);
    px(ctx, x + w - 3, y + 14, 1, 2, pal.brassHi);
  }
  if (canClip) ctx.restore();

  const midX = x + Math.floor(w / 2);
  if (executiveBlinds) {
    px(ctx, midX, y + 10, 1, h - 11, pal.mahoganyFront);
    px(ctx, x - 1, y + h, w + 2, 2, pal.ink);
    px(ctx, x, y + h, w, 1, pal.mahoganyHi);
  } else {
    px(ctx, midX, y + 1, 1, h - 2, pal.windowFrame);
    if (w >= 72) {
      px(ctx, x + Math.floor(w / 4), y + 1, 1, h - 2, pal.windowFrame);
      px(ctx, x + Math.floor((w * 3) / 4), y + 1, 1, h - 2, pal.windowFrame);
    }
    px(ctx, x + 1, y + Math.floor(h * 0.56), w - 2, 1, pal.windowFrame);
    px(ctx, x - 1, y + h, w + 2, 2, pal.ink);
    px(ctx, x, y + h, w, 1, pal.pillarHi);
  }

  if (!isDark) {
    ditherTrapezoid(ctx, x + 4, Math.max(4, w - 8), x + 10, Math.max(6, w - 4), y + h + 2, 78, pal.sunCone, 3);
  }
}

function drawPottedPlant(ctx, x, y, pal) {
  px(ctx, x + 2, y + 7, 6, 5, pal.ink);
  px(ctx, x + 3, y + 8, 4, 3, pal.plantPot);
  px(ctx, x + 3, y + 8, 1, 3, pal.coral);
  px(ctx, x + 1, y + 6, 8, 2, pal.ink);
  px(ctx, x + 2, y + 6, 6, 1, pal.plantPot);
  px(ctx, x + 4, y + 3, 2, 3, pal.ink);
  px(ctx, x + 1, y + 2, 3, 4, pal.plantLeaf);
  px(ctx, x + 6, y + 2, 3, 4, pal.plantLeaf);
  px(ctx, x + 3, y + 1, 4, 4, pal.plantLeaf);
  px(ctx, x + 2, y + 1, 2, 2, pal.plantHi);
  px(ctx, x + 5, y, 3, 2, pal.plantHi);
  px(ctx, x, y + 3, 2, 2, pal.plantHi);
  px(ctx, x + 8, y + 3, 2, 2, pal.plantLeaf);
}

function drawCoffeeMug(ctx, x, y, pal, frame, accentColor) {
  px(ctx, x, y, 5, 5, pal.ink);
  px(ctx, x + 1, y + 1, 3, 3, accentColor || pal.paper);
  px(ctx, x + 5, y + 1, 1, 3, pal.ink);
  const st = Math.floor(frame / 4) % 4;
  const s1x = x + 1 + (st % 2);
  const s2x = x + 3 - (st % 2);
  px(ctx, s1x, y - 2 - (st % 3), 1, 2, pal.paper);
  px(ctx, s2x, y - 4 - ((st + 1) % 3), 1, 1, pal.paperShade);
}

function drawDeskBase(ctx, x, y, w, h, pal, colors = null) {
  const top = colors?.top || pal.deskTop;
  const front = colors?.front || pal.deskFront;
  const dark = colors?.dark || pal.deskDark;
  framedRect(ctx, x, y, w, 4, top, pal.ink);
  if (colors?.hi) px(ctx, x + 1, y + 1, w - 2, 1, colors.hi);
  framedRect(ctx, x + 1, y + 4, w - 2, Math.max(2, h - 4), front, pal.ink);
  px(ctx, x + 2, y + h, 3, 5, pal.ink);
  px(ctx, x + 3, y + h, 1, 4, dark);
  px(ctx, x + w - 5, y + h, 3, 5, pal.ink);
  px(ctx, x + w - 4, y + h, 1, 4, dark);
  px(ctx, x + 2, y + h + 4, w - 4, 2, pal.shadow);
}

function drawCrtMonitor(ctx, x, y, pal, isDark, frame, mode = 'idle', seed = 0, accentColor = null) {
  framedRect(ctx, x, y, 14, 10, pal.crtFrame, pal.ink);
  px(ctx, x + 2, y + 2, 10, 6, pal.crtScreen);
  px(ctx, x + 5, y + 10, 4, 2, pal.ink);
  px(ctx, x + 4, y + 11, 6, 1, pal.crtFrame);
  const led = mode === 'active' ? pal.emeraldHi : (mode === 'away_test' ? pal.cyan : pal.gold);
  px(ctx, x + 11, y + 8, 1, 1, led);

  const codeColors = [pal.cyan, pal.gold, pal.coral, pal.emeraldHi, pal.paper];
  if (mode === 'active') {
    const scroll = Math.floor((frame + seed * 3) / 3);
    for (let row = 0; row < 3; row += 1) {
      const lineIdx = scroll + row + seed;
      const ly = y + 3 + row * 2;
      const indent = (lineIdx % 2) * 2;
      const len = 3 + ((lineIdx * 5) % 5);
      px(ctx, x + 3 + indent, ly, Math.min(len, 8 - indent), 1, codeColors[lineIdx % codeColors.length]);
    }
  } else if (mode === 'away_test') {
    px(ctx, x + 2, y + 2, 10, 6, '#0f261e');
    for (let wx = 0; wx < 8; wx += 1) {
      const wy = y + 5 + Math.round(Math.sin((wx + frame) * 0.7) * 1);
      px(ctx, x + 3 + wx, wy, 1, 1, pal.emeraldHi);
    }
  } else {
    const bx = Math.abs(((Math.floor(frame / 4) + seed * 3) % 12) - 6);
    px(ctx, x + 3 + bx, y + 4, 2, 2, accentColor || pal.bayHis[1]);
  }
  if (isDark && mode !== 'idle') {
    ditherTrapezoid(ctx, x + 2, 10, x, 14, y + 10, y + 14, pal.monGlow, 2);
  }
}

function drawPixelPizzaBox(ctx, x, y, pal) {
  framedRect(ctx, x, y + 2, 10, 4, pal.paperShade, pal.ink);
  framedRect(ctx, x, y, 10, 4, pal.paper, pal.ink);
  px(ctx, x + 4, y + 1, 2, 2, pal.alert);
  px(ctx, x + 2, y + 2, 1, 1, pal.gold);
  px(ctx, x + 7, y + 2, 1, 1, pal.emerald);
}

function drawEnergyCan(ctx, x, y, pal) {
  framedRect(ctx, x, y, 4, 6, pal.crtScreen, pal.ink);
  px(ctx, x + 1, y, 2, 1, pal.metal);
  px(ctx, x + 1, y + 2, 2, 2, pal.cyan);
  px(ctx, x + 2, y + 2, 1, 1, pal.emeraldHi);
}

function findClearDeskSpot(occupied, width, minX, maxX) {
  for (let x = minX; x <= maxX - width; x += 1) {
    const x1 = x + width;
    if (!occupied.some(([a, b]) => x < b && x1 > a)) {
      return x;
    }
  }
  return null;
}

function drawBugContainmentDome(ctx, x, y, pal, frame, isActive) {
  const cycle = frame % 28;
  const isZapping = cycle >= 20 && cycle <= 23;
  const isCheckPop = cycle >= 24 && cycle <= 27;

  px(ctx, x + 2, y + 2, 12, 9, pal.domeTint);
  px(ctx, x + 4, y + 1, 8, 1, pal.domeTint);

  const speed = isActive ? 1 : 0.5;
  const rawPos = Math.floor(frame * speed) % 14;
  const travel = rawPos <= 7 ? rawPos : 14 - rawPos;
  const bugX = x + 3 + Math.min(7, travel);
  const bugY = y + 8;
  if (isZapping) {
    px(ctx, bugX + 1, y + 2, 1, 8, pal.emeraldHi);
    px(ctx, bugX, y + 6, 3, 4, pal.cyan);
    px(ctx, bugX, bugY, 3, 2, pal.paper);
  } else {
    px(ctx, bugX, bugY, 3, 2, pal.alert);
    px(ctx, bugX + 1, bugY, 1, 1, pal.alertHi);
    const legShift = frame % 2;
    px(ctx, bugX + legShift, bugY + 2, 1, 1, pal.ink);
    px(ctx, bugX + 2 - legShift, bugY + 2, 1, 1, pal.ink);
  }

  px(ctx, x + 4, y, 8, 1, pal.ink);
  px(ctx, x + 2, y + 1, 2, 1, pal.ink);
  px(ctx, x + 12, y + 1, 2, 1, pal.ink);
  px(ctx, x + 1, y + 2, 1, 9, pal.ink);
  px(ctx, x + 14, y + 2, 1, 9, pal.ink);
  px(ctx, x + 4, y + 1, 8, 1, pal.domeRim);
  px(ctx, x + 2, y + 2, 1, 8, pal.domeRim);
  px(ctx, x + 13, y + 2, 1, 8, pal.domeRim);
  px(ctx, x + 3, y + 2, 2, 1, pal.domeHi);
  px(ctx, x + 3, y + 3, 1, 2, pal.domeHi);
  px(ctx, x + 7, y - 1, 2, 2, pal.ink);
  px(ctx, x + 7, y, 2, 1, isZapping ? pal.emeraldHi : pal.cyan);

  framedRect(ctx, x, y + 10, 16, 4, pal.steelFront, pal.ink);
  px(ctx, x + 1, y + 11, 14, 1, pal.steelHi);
  px(ctx, x + 12, y + 12, 2, 1, isZapping || isCheckPop ? pal.ledGreen : pal.cyan);

  if (isCheckPop) {
    const cy = y - 5;
    px(ctx, x + 5, cy + 2, 1, 1, pal.ledGreen);
    px(ctx, x + 6, cy + 3, 1, 1, pal.ledGreen);
    px(ctx, x + 7, cy + 2, 1, 1, pal.ledGreen);
    px(ctx, x + 8, cy + 1, 1, 1, pal.ledGreen);
    px(ctx, x + 9, cy, 1, 1, pal.emeraldHi);
  }
}

// Reusable multi-project elevated back bench & foreground workstation bench (for multi_desk or any per_project room)
function drawPerProjectBackDesk(ctx, pal, bay, frame, bayState, colors) {
  if (!bayState.isTwoRow) return;
  const backDesks = (bayState.desks || []).filter(d => d.row === 0);
  if (backDesks.length === 0) return;
  const benchX = bay.x + 6;
  const benchW = Math.max(40, bay.w - 14);
  const maxMonRight = bayState.hasServerRack ? bay.x + bay.w - 14 : benchX + benchW - 2;
  const accent = palBayColor(pal, 'bayAccents', bay.accentIndex);

  framedRect(ctx, benchX, 72, benchW, 3, colors.top, pal.ink);
  framedRect(ctx, benchX + 1, 75, benchW - 2, 4, colors.front, pal.ink);
  px(ctx, benchX + 2, 75, benchW - 4, 1, accent);
  px(ctx, benchX + 2, 79, benchW - 4, 1, pal.shadow);

  backDesks.forEach((d, idx) => {
    const mode = d.active ? 'active' : (d.awayTesting ? 'away_test' : 'idle');
    if (d.awayTesting) {
      framedRect(ctx, d.cx - 4, 63, 8, 9, pal.crtFrame, pal.ink);
      px(ctx, d.cx - 3, 64, 6, 2, d.helmet.fill);
    }
    const monX = Math.max(benchX + 2, Math.min(d.cx + 7, maxMonRight - 14));
    drawCrtMonitor(ctx, monX, 64, pal, bayState.isDark, frame, mode, idx + 1, d.helmet.hi);
    framedRect(ctx, d.cx - 5, 71, 10, 3, pal.metal, pal.ink);
    if (d.active && (frame + idx) % 4 < 2) {
      px(ctx, d.cx - 3 + ((frame + idx) % 5), 69, 1, 1, pal.cyan);
    }
    px(ctx, d.cx - 6, 76, 12, 2, d.helmet.fill);
  });
}

function drawPerProjectFrontDesk(ctx, pal, bay, frame, bayState, colors, showGeekProps = true) {
  const frontDesks = (bayState.desks || []).filter(d => d.row === 1);
  const deskX = bay.x + 10;
  const deskW = Math.max(40, bay.w - 20);
  const deskRight = deskX + deskW;
  const accent = palBayColor(pal, 'bayAccents', bay.accentIndex);

  drawDeskBase(ctx, deskX, 108, deskW, 11, pal, colors);
  px(ctx, deskX + 1, 109, deskW - 2, 1, accent);

  if (frontDesks.length === 0) {
    drawCrtMonitor(ctx, deskX + Math.min(20, Math.floor(deskW * 0.16)), 97, pal, bayState.isDark, frame, 'idle', 0);
    if (deskW >= 80) {
      drawCrtMonitor(ctx, deskRight - 14 - Math.min(20, Math.floor(deskW * 0.16)), 97, pal, bayState.isDark, frame, 'idle', 2);
    }
    if (showGeekProps && deskW >= 72) {
      drawPixelPizzaBox(ctx, bay.cx - 18, 103, pal);
      drawCoffeeMug(ctx, bay.cx - 2, 103, pal, frame, pal.alert);
      drawEnergyCan(ctx, bay.cx + 7, 102, pal);
    }
    return;
  }

  const occupied = [];
  frontDesks.forEach((d, idx) => {
    const mode = d.active ? 'active' : (d.awayTesting ? 'away_test' : 'idle');
    if (d.awayTesting) {
      framedRect(ctx, d.cx - 5, 96, 10, 12, pal.crtFrame, pal.ink);
      px(ctx, d.cx - 4, 97, 8, 2, d.helmet.fill);
    }
    const monX = Math.max(deskX + 1, Math.min(d.cx + 8, deskRight - 14));
    drawCrtMonitor(ctx, monX, 97, pal, bayState.isDark, frame, mode, idx + 4, d.helmet.hi);
    occupied.push([monX - 1, monX + 15]);

    const kbX = Math.max(deskX + 1, Math.min(d.cx - 7, deskRight - 15));
    framedRect(ctx, kbX, 105, 14, 4, pal.metal, pal.ink);
    occupied.push([kbX - 1, kbX + 15]);
    for (let kx = kbX + 2; kx < kbX + 12; kx += 2) {
      px(ctx, kx, 106, 1, 1, d.active && (kx + frame) % 4 === 0 ? pal.cyan : pal.ink);
    }
    px(ctx, kbX, 113, 14, 2, d.helmet.fill);
    px(ctx, kbX, 113, 5, 1, d.helmet.hi);

    if (d.active) {
      const sp = (frame + idx * 2) % 6;
      if (sp < 4) {
        px(ctx, d.cx - 4 + sp * 2, 101 - sp, 1, 1, pal.cyan);
        px(ctx, d.cx + 4 - sp, 100 - (sp % 3), 2, 1, pal.goldHi);
      }
    } else if (!d.awayTesting) {
      const mugX = d.cx - 13;
      const mugClear = mugX >= deskX + 1 && !occupied.some(([a, b]) => mugX < b && mugX + 6 > a);
      if (mugClear) {
        drawCoffeeMug(ctx, mugX, 103, pal, frame + idx * 3, d.helmet.fill);
        occupied.push([mugX - 1, mugX + 7]);
      }
    }
  });

  if (showGeekProps) {
    const midMin = Math.max(deskX + 1, bay.cx - 28);
    const midMax = Math.min(deskRight - 2, bay.cx + 50);
    const pizzaX = findClearDeskSpot(occupied, 10, midMin, midMax)
      ?? findClearDeskSpot(occupied, 10, deskX + 1, deskRight - 4);
    if (pizzaX != null) {
      drawPixelPizzaBox(ctx, pizzaX, 103, pal);
      occupied.push([pizzaX - 1, pizzaX + 11]);
    }
    const canX = findClearDeskSpot(occupied, 4, deskX + 2, deskRight - 3);
    if (canX != null) {
      drawEnergyCan(ctx, canX, 102, pal);
      occupied.push([canX - 1, canX + 5]);
    }
    const extraMugX = findClearDeskSpot(occupied, 6, deskX + 2, deskRight - 6);
    if (extraMugX != null) {
      drawCoffeeMug(ctx, extraMugX, 103, pal, frame + 5, pal.alert);
    }
  }
}

// ---------------------------------------------------------------- Parameterized Reusable Room Renderers (ROOM_RENDERERS)

export const ROOM_RENDERERS = Object.freeze({
  // 1) Executive Suite — walnut wood paneling, mahogany wainscot, Bauhaus rug, trophy bookshelf & executive desk
  exec_suite: Object.freeze({
    drawArchitecture(ctx, pal, bay, frame, bayState) {
      const { x0, x1, iw } = bayInnerBounds(bay, bayState.stageCount);
      const isDark = Boolean(bayState.isDark);
      withBayClip(ctx, bay, () => {
        // Vertical walnut wood paneling
        px(ctx, x0, 11, iw, 55, pal.woodWallA);
        for (let wx = x0 + 2; wx < x1; wx += 8) {
          px(ctx, wx, 11, 1, 55, pal.woodSeam);
          px(ctx, wx + 1, 11, 1, 55, pal.woodHi);
          if (Math.floor((wx - (x0 + 2)) / 8) % 2 === 1) {
            px(ctx, wx + 2, 11, Math.min(5, x1 - (wx + 2)), 55, pal.woodWallB);
          }
        }

        // Mahogany coffered crown cornice & brass trim
        px(ctx, x0, 6, iw, 4, pal.wainscotBg);
        px(ctx, x0, 9, iw, 1, pal.ink);
        px(ctx, x0, 10, iw, 1, pal.brass);
        px(ctx, x0, 11, iw, 1, pal.brassHi);
        for (let cx = x0 + 4; cx + 8 <= x1 - 2; cx += 12) {
          px(ctx, cx, 7, 8, 2, pal.wainscotPanel);
          px(ctx, cx + 1, 7, 6, 1, pal.wainscotHi);
        }

        // Mahogany wainscoting with gold chair rail & inset panels
        px(ctx, x0, 65, iw, 1, pal.brass);
        px(ctx, x0, 66, iw, 2, pal.wainscotHi);
        px(ctx, x0, 68, iw, 16, pal.wainscotBg);
        for (let px0 = x0 + 3; px0 + 16 <= x1 - 1; px0 += 20) {
          framedRect(ctx, px0, 70, 16, 11, pal.wainscotPanel, pal.mahoganyDark);
          px(ctx, px0 + 1, 71, 14, 1, pal.wainscotHi);
        }
        px(ctx, x0, 83, iw, 1, pal.mahoganyDark);
        px(ctx, x0, 84, iw, 1, pal.ink);

        // Oak parquet floor
        px(ctx, x0, 85, iw, 47, pal.parquetA);
        for (let row = 0; row < 8; row += 1) {
          const fy = 85 + row * 6;
          px(ctx, x0, fy, iw, 1, pal.parquetLine);
          const offset = (row % 2) * 7;
          for (let fx = x0 + offset; fx < x1; fx += 14) {
            px(ctx, fx, fy + 1, Math.min(7, x1 - fx), 5, pal.parquetB);
            px(ctx, fx, fy + 1, 1, 5, pal.parquetLine);
          }
        }

        // Woven Bauhaus executive rug centered cleanly in bay
        const rugMinLeft = bay.x + (bay.index === 0 ? 20 : 10);
        const rugMaxRight = bay.x + bay.w - (bayState.hasRightShelf ? 9 : 4);
        const rugW = Math.min(55, Math.max(30, rugMaxRight - rugMinLeft));
        const rugX = Math.max(rugMinLeft, Math.min(bay.cx - Math.floor(rugW / 2) + 5, rugMaxRight - rugW));
        for (let fy = 98; fy <= 128; fy += 3) {
          px(ctx, rugX - 1, fy, 1, 2, pal.brass);
          px(ctx, rugX + rugW, fy, 1, 2, pal.brass);
        }
        framedRect(ctx, rugX, 96, rugW, 34, pal.rugOuter, pal.ink);
        framedRect(ctx, rugX + 3, 99, rugW - 6, 28, pal.rugInner, pal.rugTrim);
        px(ctx, rugX + 5, 101, 4, 2, pal.rugOuter);
        px(ctx, rugX + rugW - 9, 101, 4, 2, pal.rugOuter);
        px(ctx, rugX + 5, 123, 4, 2, pal.rugTrim);
        px(ctx, rugX + rugW - 9, 123, 4, 2, pal.rugTrim);
        if (rugW >= 36) px(ctx, rugX + 12, 124, rugW - 25, 1, pal.rugTrim);

        // Framed executive crest & executive window with Venetian blinds
        if (iw >= 74) {
          const crestX = x0 + 2;
          framedRect(ctx, crestX, 16, 13, 19, pal.brass, pal.ink);
          px(ctx, crestX + 2, 18, 9, 15, pal.paper);
          px(ctx, crestX + 4, 20, 5, 1, pal.ink);
          px(ctx, crestX + 3, 22, 7, 1, pal.metalShade);
          px(ctx, crestX + 3, 24, 7, 1, pal.metalShade);
          px(ctx, crestX + 4, 26, 5, 1, pal.metalShade);
          px(ctx, crestX + 5, 28, 3, 3, pal.alert);
          px(ctx, crestX + 6, 29, 1, 1, pal.brassHi);
          px(ctx, crestX + 5, 31, 1, 2, pal.brass);
          px(ctx, crestX + 7, 31, 1, 2, pal.brass);

          const winW = Math.min(36, Math.max(27, iw - 53));
          drawWindow(ctx, crestX + 15, 16, winW, 25, pal, isDark, frame, bayState.state, true, { executiveBlinds: true });
        } else {
          const winW = Math.min(26, Math.max(20, iw - 28));
          drawWindow(ctx, x0 + 2, 16, winW, 25, pal, isDark, frame, bayState.state, true, { executiveBlinds: true });
        }

        // Warm brass executive ceiling fixture centered at bay.cx
        const lx = bay.cx;
        px(ctx, lx, 6, 1, 4, pal.ink);
        px(ctx, lx - 4, 10, 9, 2, pal.ink);
        px(ctx, lx - 3, 10, 7, 1, pal.brass);
        px(ctx, lx - 2, 12, 5, 2, pal.lampBulb);
        px(ctx, lx - 1, 12, 3, 1, pal.brassHi);
        if (isDark) {
          ditherTrapezoid(ctx, lx - 10, 21, lx - 20, 41, 42, 98, pal.warmGlow, 2);
        } else {
          ditherTrapezoid(ctx, lx - 7, 15, lx - 14, 29, 42, 72, pal.warmGlow, 3);
        }
      });
    },

    drawProps(ctx, pal, bay, frame, bayState) {
      const { x1, iw } = bayInnerBounds(bay, bayState.stageCount);
      const isActive = Boolean(bayState.isActive);
      const accent = palBayColor(pal, 'bayAccents', bay.accentIndex);
      const accentHi = palBayColor(pal, 'bayHis', bay.accentIndex);
      withBayClip(ctx, bay, () => {
        const shelfW = iw >= 74 ? 26 : 22;
        const sx = x1 - shelfW - (iw >= 74 ? 7 : 3);
        // Mahogany wall bookshelf & trophy credenza
        framedRect(ctx, sx, 14, shelfW, 29, pal.mahoganyFront, pal.ink);
        px(ctx, sx + 1, 15, shelfW - 2, 1, pal.brass);
        for (const sy of [16, 25, 34]) {
          px(ctx, sx + 2, sy, shelfW - 4, 8, pal.mahoganyDark);
          px(ctx, sx + 2, sy + 7, shelfW - 4, 1, pal.mahoganyHi);
        }
        // Golden trophy cup
        px(ctx, sx + 5, 22, 4, 1, pal.brass);
        px(ctx, sx + 6, 21, 2, 1, pal.brass);
        px(ctx, sx + 5, 18, 4, 3, pal.gold);
        px(ctx, sx + 4, 18, 1, 2, pal.brass);
        px(ctx, sx + 9, 18, 1, 2, pal.brass);
        px(ctx, sx + 6, 18, 1, 2, pal.goldHi);
        if ((bay.key !== 'dispatch' || isActive) && frame % 18 < 4) px(ctx, sx + 5 + (frame % 3), 17, 1, 1, pal.paper);
        // Volumes
        px(ctx, sx + 14, 18, 2, 5, pal.alert);
        px(ctx, sx + 16, 17, 2, 6, pal.bayAccents[1]);
        if (shelfW >= 26) {
          px(ctx, sx + 19, 18, 2, 5, pal.emerald);
          px(ctx, sx + 21, 19, 2, 4, pal.brass);
        }
        // Middle books
        const midBooks = [
          [3, 26, 2, 6, accent], [5, 27, 2, 5, pal.gold], [7, 26, 2, 6, pal.alert],
          [9, 28, 2, 4, pal.paper], [12, 26, 2, 6, pal.emerald], [14, 27, 2, 5, pal.bayAccents[1]],
          [16, 26, 2, 6, pal.coral],
        ];
        if (shelfW >= 26) midBooks.push([19, 27, 2, 5, pal.brass], [21, 26, 2, 6, accent]);
        for (const [dx, by, bw, bh, col] of midBooks) {
          px(ctx, sx + dx, by, bw, bh, col);
          px(ctx, sx + dx, by + 1, bw, 1, pal.paper);
        }
        // Bottom binders + globe
        px(ctx, sx + 3, 36, 3, 5, pal.rugOuter);
        px(ctx, sx + 6, 36, 3, 5, pal.rugInner);
        px(ctx, sx + 9, 37, 3, 4, pal.blotter);
        px(ctx, sx + 12, 36, 2, 5, pal.brass);
        const gx = sx + shelfW - 8;
        px(ctx, gx, 40, 3, 1, pal.brass);
        px(ctx, gx + 1, 39, 1, 1, pal.brass);
        px(ctx, gx, 35, 4, 4, pal.bayAccents[1]);
        px(ctx, gx + 1, 36, 2, 2, pal.emeraldHi);

        // Framed strategic roadmap chart below bookshelf
        framedRect(ctx, sx, 44, shelfW, 16, pal.brass, pal.ink);
        px(ctx, sx + 2, 46, shelfW - 4, 12, accent);
        px(ctx, sx + 4, 48, 5, 4, pal.paper);
        px(ctx, sx + 5, 49, 3, 2, accent);
        px(ctx, sx + 9, 50, 3, 1, pal.brassHi);
        px(ctx, sx + 12, 48, 5, 4, pal.paper);
        px(ctx, sx + 13, 49, 3, 2, accent);
        if (shelfW >= 26) {
          px(ctx, sx + 17, 50, 2, 1, pal.brassHi);
          px(ctx, sx + 19, 49, 3, 3, pal.gold);
        }
        px(ctx, sx + 6, 52, 1, 4, accentHi);
        px(ctx, sx + 6, 55, shelfW - 14, 1, accentHi);
        px(ctx, sx + shelfW - 11, 53, 6, 4, pal.paper);
        if (isActive) {
          const step = Math.floor(frame / 4) % 3;
          const hx = [sx + 5, sx + 13, sx + shelfW - 10][step];
          const hy = [49, 49, 54][step];
          px(ctx, hx, hy, 3, 2, pal.goldHi);
        }
      });
    },

    drawBehindBot(ctx, pal, bay, frame, bayState) {
      if (bay.staffing === 'per_project') return;
      const cx = bay.cx;
      withBayClip(ctx, bay, () => {
        px(ctx, cx - 8, 76, 16, 2, pal.ink);
        px(ctx, cx - 10, 78, 20, 4, pal.ink);
        px(ctx, cx - 11, 80, 22, 24, pal.ink);
        px(ctx, cx - 7, 77, 14, 2, pal.leatherBg);
        px(ctx, cx - 9, 79, 18, 3, pal.leatherBg);
        px(ctx, cx - 10, 81, 20, 22, pal.leatherBg);
        px(ctx, cx - 7, 78, 12, 1, pal.leatherHi);
        px(ctx, cx - 9, 80, 3, 12, pal.leatherHi);
        px(ctx, cx - 6, 80, 1, 1, pal.leatherShade);
        px(ctx, cx - 1, 80, 2, 1, pal.leatherShade);
        px(ctx, cx + 5, 80, 1, 1, pal.leatherShade);
        px(ctx, cx - 8, 86, 1, 1, pal.leatherShade);
        px(ctx, cx + 7, 86, 1, 1, pal.leatherShade);
        framedRect(ctx, cx - 13, 96, 5, 7, pal.leatherBg, pal.ink);
        px(ctx, cx - 12, 97, 3, 1, pal.leatherHi);
        px(ctx, cx - 12, 100, 1, 1, pal.brass);
        framedRect(ctx, cx + 8, 96, 5, 7, pal.leatherBg, pal.ink);
        px(ctx, cx + 9, 97, 3, 1, pal.leatherHi);
        px(ctx, cx + 11, 100, 1, 1, pal.brass);
      });
    },

    drawBackDesk(ctx, pal, bay, frame, bayState) {
      if (bay.staffing === 'per_project') {
        drawPerProjectBackDesk(ctx, pal, bay, frame, bayState, {
          top: pal.mahoganyTop,
          front: pal.mahoganyFront,
        });
      }
    },

    drawFrontDesk(ctx, pal, bay, frame, bayState) {
      if (bay.staffing === 'per_project') {
        drawPerProjectFrontDesk(ctx, pal, bay, frame, bayState, {
          top: pal.mahoganyTop,
          hi: pal.mahoganyHi,
          front: pal.mahoganyFront,
          dark: pal.mahoganyDark,
        }, false);
        return;
      }
      const isDark = Boolean(bayState.isDark);
      const isActive = Boolean(bayState.isActive);
      const queuedCount = bayState.queuedCount || 0;
      const accent = palBayColor(pal, 'bayAccents', bay.accentIndex);
      const accentSoft = palBayColor(pal, 'baySofts', bay.accentIndex);
      const accentHi = palBayColor(pal, 'bayHis', bay.accentIndex);

      withBayClip(ctx, bay, () => {
        const minLeft = bay.x + (bay.index === 0 ? 20 : 10);
        const maxRight = bay.x + bay.w - (bayState.hasRightShelf ? 9 : 4);
        const deskW = Math.min(54, Math.max(32, maxRight - minLeft));
        const deskX = Math.max(minLeft, Math.min(bay.cx - Math.floor(deskW / 2) + 6, maxRight - deskW));
        const cx = bay.cx;

        // Swivel chair brass pedestal base
        px(ctx, cx - 1, 118, 2, 4, pal.ink);
        px(ctx, cx - 5, 121, 10, 2, pal.ink);
        px(ctx, cx - 4, 121, 8, 1, pal.brass);

        // Heavy mahogany executive desk
        drawDeskBase(ctx, deskX, 106, deskW, 13, pal, {
          top: pal.mahoganyTop,
          hi: pal.mahoganyHi,
          front: pal.mahoganyFront,
          dark: pal.mahoganyDark,
        });
        px(ctx, deskX + 1, 109, deskW - 2, 1, pal.brass);

        const plaqueW = 21;
        const plaqueX = deskX + Math.floor((deskW - plaqueW) / 2);
        if (deskW >= 50) {
          framedRect(ctx, deskX + 3, 111, 11, 6, pal.mahoganyDark, pal.mahoganyHi);
          px(ctx, deskX + 4, 112, 1, 1, pal.brass);
          px(ctx, deskX + 12, 112, 1, 1, pal.brass);
          framedRect(ctx, deskX + deskW - 15, 111, 12, 6, pal.mahoganyDark, pal.mahoganyHi);
          px(ctx, deskX + deskW - 14, 112, 1, 1, pal.brass);
          px(ctx, deskX + deskW - 5, 112, 1, 1, pal.brass);
        }
        framedRect(ctx, plaqueX, 111, plaqueW, 7, pal.mahoganyDark, pal.brass);
        px(ctx, plaqueX + 1, 111, 8, 1, pal.brassHi);
        drawBitmapText(ctx, 'BOSS', plaqueX + 3, 112, pal.brassHi, 1);

        // Green leather blotter
        const blotW = Math.min(19, deskW - 18);
        const blotX = Math.max(deskX + 10, Math.min(cx - 9, deskX + deskW - blotW - 10));
        framedRect(ctx, blotX, 103, blotW, 6, pal.blotter, pal.ink);
        px(ctx, blotX + 1, 104, blotW - 2, 1, pal.blotterHi);
        px(ctx, blotX + 1, 104, 1, 1, pal.brass);
        px(ctx, blotX + blotW - 2, 104, 1, 1, pal.brass);
        px(ctx, blotX + 1, 107, 1, 1, pal.brass);
        px(ctx, blotX + blotW - 2, 107, 1, 1, pal.brass);

        const scrolls = Math.min(3, Math.max(0, Number(queuedCount) || 0));
        if (scrolls > 0) {
          for (let i = 0; i < scrolls; i += 1) {
            const sy = 104 - i * 3;
            framedRect(ctx, blotX + 3, sy, Math.min(13, blotW - 6), 4, i % 2 === 0 ? pal.paper : accentSoft, pal.ink);
            px(ctx, blotX + 5, sy + 1, Math.min(9, blotW - 10), 2, accent);
            px(ctx, blotX + 8, sy + 1, 2, 2, pal.gold);
          }
        } else {
          px(ctx, blotX + 3, 105, Math.min(11, blotW - 6), 3, pal.paper);
          px(ctx, blotX + 4, 106, Math.min(7, blotW - 10), 1, accent);
          if (blotW >= 18) px(ctx, blotX + 15, 105, 2, 1, pal.brassHi);
        }

        // Emerald-glass banker's lamp on left edge
        const lampX = deskX + 1;
        px(ctx, lampX + 2, 104, 6, 3, pal.ink);
        px(ctx, lampX + 3, 105, 4, 1, pal.brass);
        px(ctx, lampX + 4, 99, 2, 5, pal.ink);
        px(ctx, lampX + 4, 100, 1, 4, pal.brassHi);
        framedRect(ctx, lampX, 96, 9, 4, pal.bankerShade, pal.ink);
        px(ctx, lampX + 1, 97, 5, 1, pal.bankerHi);
        px(ctx, lampX + 2, 100, 5, 1, pal.lampBulb);
        ditherTrapezoid(ctx, lampX + 1, 8, lampX, 18, 101, 109, pal.warmGlow, isDark ? 2 : 3);

        // Command monitor + optional potted plant on right edge
        const hasPlant = deskW >= 52;
        const monX = hasPlant ? deskX + deskW - 22 : deskX + deskW - 12;
        framedRect(ctx, monX, 96, 11, 8, pal.crtFrame, pal.ink);
        px(ctx, monX + 1, 97, 9, 6, pal.crtScreen);
        px(ctx, monX + 4, 104, 3, 2, pal.ink);
        px(ctx, monX + 3, 105, 5, 1, pal.brass);
        const barPulse = isActive ? (Math.floor(frame / 4) % 3) : 0;
        px(ctx, monX + 2, 100 - barPulse, 2, 2 + barPulse, pal.emeraldHi);
        px(ctx, monX + 5, 99, 2, 3, pal.gold);
        px(ctx, monX + 8, 98 + (barPulse % 2), 1, 4 - (barPulse % 2), pal.cyan);
        if (isDark) ditherTrapezoid(ctx, monX + 1, 9, monX - 1, 13, 104, 108, pal.monGlow, 2);

        if (hasPlant) {
          drawPottedPlant(ctx, deskX + deskW - 11, 95, pal);
        }

        if (isActive) {
          const sp = Math.floor(frame / 4) % 4;
          px(ctx, cx - 6 + sp * 3, 94 - (sp % 2) * 2, 2, 2, pal.goldHi);
          px(ctx, cx + 7 - sp * 2, 92 + (sp % 2) * 2, 1, 1, accentHi);
        }
      });
    },
  }),

  // 2) Multi-Desk Studio — industrial brick/concrete loft, conduit pipe, sticky board, git poster, server rack & multi-project desks
  multi_desk: Object.freeze({
    drawArchitecture(ctx, pal, bay, frame, bayState) {
      const { x0, x1, iw } = bayInnerBounds(bay, bayState.stageCount);
      const isDark = Boolean(bayState.isDark);
      const accent = palBayColor(pal, 'bayAccents', bay.accentIndex);
      const accentSoft = palBayColor(pal, 'baySofts', bay.accentIndex);

      withBayClip(ctx, bay, () => {
        // Brick / charcoal concrete loft wall
        px(ctx, x0, 11, iw, 69, pal.loftWall);
        if (isDark) {
          for (let y = 12; y < 80; y += 14) px(ctx, x0, y, iw, 1, pal.loftJoint);
          for (let x = x0 + 11; x < x1; x += 20) {
            px(ctx, x, 11, 1, 69, pal.loftJoint);
            px(ctx, x + 3, 18, 1, 1, pal.loftBrickA);
            px(ctx, x + 3, 46, 1, 1, pal.loftBrickA);
            if (x + 15 < x1) px(ctx, x + 15, 60, 1, 1, pal.loftBrickA);
          }
        } else {
          for (let row = 0; row < 11; row += 1) {
            const by = 12 + row * 6;
            px(ctx, x0, by, iw, 1, pal.loftJoint);
            const shift = (row % 2) * 7;
            for (let bx = x0 + shift; bx < x1; bx += 14) {
              const bw = Math.min(13, x1 - bx);
              if (bw <= 1) continue;
              const hash = (bx * 7 + row * 13) % 5;
              if (hash === 0 || hash === 3) {
                px(ctx, bx + 1, by + 1, bw - 1, 5, hash === 0 ? pal.loftBrickA : pal.loftBrickB);
              }
              px(ctx, bx, by + 1, 1, 5, pal.loftJoint);
            }
          }
        }

        // Industrial truss + horizontal electrical conduit pipe
        px(ctx, x0, 10, iw, 1, pal.truss);
        for (let x = x0 + 1; x < x1; x += 12) {
          px(ctx, x, 6, 1, 4, pal.truss);
          px(ctx, x + 2, 7, 2, 1, pal.truss);
          px(ctx, x + 5, 8, 2, 1, pal.truss);
          px(ctx, x + 8, 9, 2, 1, pal.truss);
        }
        px(ctx, x0, 11, iw, 2, pal.conduit);
        px(ctx, x0, 11, iw, 1, pal.conduitHi);
        for (let cx = x0 + 9; cx < x1 - 4; cx += 24) {
          px(ctx, cx, 10, 2, 4, pal.ink);
          px(ctx, cx, 11, 1, 2, pal.conduitHi);
        }

        // Industrial slate dado rail
        px(ctx, x0, 80, iw, 1, accent);
        px(ctx, x0, 81, iw, 3, pal.devDeskFront);
        px(ctx, x0, 84, iw, 1, pal.ink);

        // Cool studio tile floor + zone floor strip
        px(ctx, x0, 85, iw, 47, pal.devFloorA);
        for (let row = 0; row < 5; row += 1) {
          const fy = 85 + row * 9;
          px(ctx, x0, fy, iw, 1, pal.devFloorLine);
          for (let fx = x0 + 1 + (row % 2) * 6; fx < x1; fx += 12) {
            const tw = Math.min(11, x1 - fx);
            if (((fx + row * 12) % 24) < 12) px(ctx, fx, fy + 1, tw, 8, pal.devFloorB);
            px(ctx, fx, fy + 1, 1, 8, pal.devFloorLine);
          }
        }
        px(ctx, bay.x + 10, 126, Math.max(20, bay.w - 20), 3, accentSoft);
        px(ctx, bay.x + 10, 126, Math.max(20, bay.w - 20), 1, accent);

        // Adaptive wall decor: sticky corkboard (left), wide loft window (center), git poster + headphones + server rack (right)
        let leftEdge = x0 + 2;
        let rightEdge = x1 - 1;

        if (iw >= 96) {
          const ckX = leftEdge;
          framedRect(ctx, ckX, 14, 14, 25, pal.cork, pal.ink);
          px(ctx, ckX + 1, 15, 12, 1, pal.corkShade);
          px(ctx, ckX + 5, 16, 1, 21, pal.corkShade);
          px(ctx, ckX + 9, 16, 1, 21, pal.corkShade);
          const notes = [
            [2, 17, pal.goldHi], [2, 21, pal.coral], [2, 25, pal.cyan], [2, 30, pal.gold],
            [6, 18, pal.cyan], [6, 22, pal.goldHi], [6, 27, pal.emeraldHi],
            [10, 17, pal.emeraldHi], [10, 21, pal.coral], [10, 26, pal.goldHi], [10, 32, pal.cyan],
          ];
          for (const [dx, ny, col] of notes) {
            px(ctx, ckX + dx, ny, 2, 2, col);
            px(ctx, ckX + dx, ny + 2, 2, 1, pal.corkShade);
          }
          leftEdge += 16;
        }

        const hasRack = iw >= 80;
        if (hasRack) {
          const rx = rightEdge - 12;
          px(ctx, rx + 4, 12, 4, 3, pal.ink);
          px(ctx, rx + 5, 12, 2, 2, pal.cyan);
          framedRect(ctx, rx, 14, 12, 56, pal.rackBody, pal.ink);
          px(ctx, rx + 1, 15, 10, 1, pal.rackHi);
          for (let u = 0; u < 6; u += 1) {
            const uy = 17 + u * 8;
            px(ctx, rx + 2, uy, 8, 6, pal.rackSlot);
            px(ctx, rx + 3, uy + 1, 3, 1, pal.rackHi);
            px(ctx, rx + 3, uy + 3, 3, 1, pal.rackHi);
            const blinkA = ((frame + u * 5) % 9) < 6;
            const blinkB = ((frame + u * 7 + 3) % 7) < 4;
            const ledA = u % 3 === 0 ? pal.cyan : (u % 3 === 1 ? pal.ledGreen : pal.ledAmber);
            const ledB = u % 2 === 0 ? pal.ledGreen : pal.cyan;
            px(ctx, rx + 7, uy + 1, 1, 1, blinkA ? ledA : pal.ledOff);
            px(ctx, rx + 9, uy + 1, 1, 1, blinkB ? ledB : pal.ledOff);
            if (u === 2 || u === 5) {
              px(ctx, rx + 7, uy + 3, 2, 1, ((frame + u * 3) % 12) < 3 ? pal.ledAmber : pal.ledOff);
            }
          }
          px(ctx, rx + 1, 66, 10, 3, pal.rackHi);
          px(ctx, rx + 2, 67, 8, 1, pal.ink);
          rightEdge = rx - 2;
        }

        if (iw >= 132) {
          // Pixel headphones on peg
          const hx = rightEdge - 7;
          px(ctx, hx + 3, 18, 2, 2, pal.ink);
          px(ctx, hx + 3, 18, 1, 1, pal.metal);
          px(ctx, hx + 1, 20, 6, 1, pal.ink);
          px(ctx, hx + 2, 20, 4, 1, accent);
          px(ctx, hx, 21, 1, 5, pal.ink);
          px(ctx, hx + 7, 21, 1, 5, pal.ink);
          framedRect(ctx, hx, 25, 3, 5, pal.alert, pal.ink);
          framedRect(ctx, hx + 5, 25, 3, 5, pal.alert, pal.ink);
          px(ctx, hx + 1, 26, 1, 3, pal.coral);
          px(ctx, hx + 6, 26, 1, 3, pal.coral);
          px(ctx, hx + 1, 30, 1, 3, pal.ink);
          px(ctx, hx + 2, 32, 1, 2, pal.ink);
          rightEdge = hx - 2;

          // Git branch-graph wall poster
          const gx = rightEdge - 21;
          framedRect(ctx, gx, 14, 21, 24, pal.crtScreen, pal.ink);
          px(ctx, gx + 1, 15, 19, 1, accent);
          px(ctx, gx + 5, 17, 1, 18, pal.cyan);
          px(ctx, gx + 6, 20, 4, 1, pal.emeraldHi);
          px(ctx, gx + 10, 20, 1, 9, pal.emeraldHi);
          px(ctx, gx + 6, 29, 4, 1, pal.emeraldHi);
          px(ctx, gx + 11, 23, 4, 1, pal.gold);
          px(ctx, gx + 15, 23, 1, 9, pal.gold);
          px(ctx, gx + 6, 32, 9, 1, pal.gold);
          const gitPulse = Math.floor(frame / 6) % 3;
          px(ctx, gx + 4, 18, 3, 2, pal.paper);
          px(ctx, gx + 4, 25, 3, 2, gitPulse === 0 ? pal.goldHi : pal.cyan);
          px(ctx, gx + 4, 33, 3, 2, pal.cyan);
          px(ctx, gx + 9, 22, 3, 2, gitPulse === 1 ? pal.paper : pal.emeraldHi);
          px(ctx, gx + 9, 27, 3, 2, pal.emeraldHi);
          px(ctx, gx + 14, 26, 3, 2, gitPulse === 2 ? pal.goldHi : pal.coral);
          rightEdge = gx - 2;
        }

        // Wide loft window spanning remaining center wall
        const availWin = rightEdge - leftEdge;
        if (availWin >= 26) {
          const winW = Math.min(110, availWin);
          const winX = leftEdge + Math.floor((availWin - winW) / 2);
          drawWindow(ctx, winX, 15, winW, 26, pal, isDark, frame, bayState.state, false);
        }

        // Adaptive industrial pendant lamps
        const lampXs = iw >= 180
          ? [bay.x + Math.round(bay.w * 0.24), bay.cx, bay.x + Math.round(bay.w * 0.76)]
          : (iw >= 100
            ? [bay.x + Math.round(bay.w * 0.28), bay.x + Math.round(bay.w * 0.63)]
            : [bay.cx]);
        for (const lx of lampXs) {
          px(ctx, lx, 6, 1, 6, pal.ink);
          px(ctx, lx - 4, 12, 9, 2, pal.ink);
          px(ctx, lx - 3, 12, 7, 1, pal.lampShade);
          px(ctx, lx - 2, 14, 5, 1, pal.lampBulb);
          if (isDark) {
            ditherTrapezoid(ctx, lx - 11, 23, lx - 21, 43, 42, 96, pal.lightCone, 2);
          } else {
            ditherTrapezoid(ctx, lx - 8, 17, lx - 15, 31, 42, 74, pal.lightCone, 3);
          }
        }
      });
    },

    drawProps() {},
    drawBehindBot() {},

    drawBackDesk(ctx, pal, bay, frame, bayState) {
      withBayClip(ctx, bay, () => {
        drawPerProjectBackDesk(ctx, pal, bay, frame, { ...bayState, hasServerRack: bay.w >= 82 }, {
          top: pal.devDeskTop,
          front: pal.devDeskFront,
        });
      });
    },

    drawFrontDesk(ctx, pal, bay, frame, bayState) {
      withBayClip(ctx, bay, () => {
        drawPerProjectFrontDesk(ctx, pal, bay, frame, bayState, {
          top: pal.devDeskTop,
          front: pal.devDeskFront,
          dark: pal.devDeskDark,
        }, true);
      });
    },
  }),

  // 3) Studio Lab — glazed mint/teal ceramic tiles, fume-hood fluorescent strip, diagnostic board, bug dome & stainless bench
  studio_lab: Object.freeze({
    drawArchitecture(ctx, pal, bay, frame, bayState) {
      const { x0, x1, iw } = bayInnerBounds(bay, bayState.stageCount);
      const isDark = Boolean(bayState.isDark);
      const accent = palBayColor(pal, 'bayAccents', bay.accentIndex);
      const accentSoft = palBayColor(pal, 'baySofts', bay.accentIndex);

      withBayClip(ctx, bay, () => {
        // 8x8 ceramic lab tile wall
        px(ctx, x0, 11, iw, 69, pal.labTileA);
        for (let ty = 12; ty < 80; ty += 8) {
          px(ctx, x0, ty, iw, 1, pal.labGrout);
          const row = Math.floor((ty - 12) / 8);
          for (let tx = x0 + 1; tx < x1; tx += 8) {
            const col = Math.floor((tx - (x0 + 1)) / 8);
            const tw = Math.min(7, x1 - tx);
            if ((row + col) % 2 === 1 && tw > 0) px(ctx, tx, ty + 1, tw, 7, pal.labTileB);
            px(ctx, tx, ty + 1, 1, 7, pal.labGrout);
            if ((row + col * 3) % 5 === 0 && tw >= 3) px(ctx, tx + 2, ty + 2, 1, 1, pal.labGlint);
          }
        }

        // Lab ceiling & centered overhead fluorescent strip light
        px(ctx, x0, 6, iw, 5, pal.steelFront);
        px(ctx, x0, 10, iw, 1, pal.steelDark);
        const stripW = Math.min(54, Math.max(30, iw - 24));
        const stripX = bay.cx - Math.floor(stripW / 2);
        framedRect(ctx, stripX, 9, stripW, 4, pal.steelTop, pal.ink);
        px(ctx, stripX + 2, 11, stripW - 4, 2, pal.labLight);
        px(ctx, stripX + 4, 11, Math.max(8, stripW - 8), 1, '#ffffff');
        ditherTrapezoid(ctx, stripX + 2, stripW - 4, Math.max(x0 + 2, stripX - 12), Math.min(iw - 4, stripW + 24), 42, isDark ? 100 : 78, pal.labCone, isDark ? 2 : 3);

        // Stainless backsplash dado
        px(ctx, x0, 80, iw, 1, accent);
        px(ctx, x0, 81, iw, 3, pal.steelFront);
        px(ctx, x0, 81, iw, 1, pal.steelHi);
        px(ctx, x0, 84, iw, 1, pal.ink);

        // Clinical epoxy floor + teal/yellow safety boundary strip
        px(ctx, x0, 85, iw, 47, pal.labFloor);
        const bandW = Math.max(24, iw - 10);
        px(ctx, x0 + 5, 92, bandW, 1, pal.labFloorHi);
        px(ctx, x0 + 5, 108, bandW, 1, pal.labFloorLine);
        px(ctx, x0 + 5, 121, bandW, 1, pal.labFloorHi);
        const hazX = x0 + 7;
        const hazW = Math.max(20, iw - 14);
        px(ctx, hazX, 125, hazW, 1, accent);
        for (let hx = hazX; hx < hazX + hazW; hx += 6) {
          px(ctx, hx, 126, Math.min(3, hazX + hazW - hx), 2, pal.gold);
          if (hx + 3 < hazX + hazW) px(ctx, hx + 3, 126, Math.min(3, hazX + hazW - (hx + 3)), 2, pal.ink);
        }
        px(ctx, hazX, 128, hazW, 1, accentSoft);

        // Observation window + safety beaker plaque
        const boardW = iw >= 82 ? 34 : 26;
        const winW = Math.min(54, Math.max(22, iw - boardW - 14));
        if (winW >= 22) {
          drawWindow(ctx, x0 + 5, 14, winW, 26, pal, isDark, frame, bayState.state, false);
        }
        framedRect(ctx, x0 + 5, 46, 12, 12, pal.gold, pal.ink);
        px(ctx, x0 + 7, 48, 8, 8, pal.ink);
        px(ctx, x0 + 8, 49, 6, 6, pal.gold);
        px(ctx, x0 + 10, 50, 2, 2, pal.ink);
        px(ctx, x0 + 9, 52, 4, 2, pal.ink);
        px(ctx, x0 + 10, 52, 2, 1, pal.emeraldHi);
      });
    },

    drawProps(ctx, pal, bay, frame, bayState) {
      const { x1, iw } = bayInnerBounds(bay, bayState.stageCount);
      const isActive = Boolean(bayState.isActive);
      withBayClip(ctx, bay, () => {
        // Wall-mounted 3-LED diagnostic board
        const boardW = iw >= 82 ? 34 : 26;
        const bx = x1 - boardW - 5;
        framedRect(ctx, bx, 14, boardW, 28, pal.steelFront, pal.ink);
        px(ctx, bx + 1, 15, boardW - 2, 1, pal.steelHi);
        px(ctx, bx + 2, 17, boardW - 4, 23, pal.ledBg);
        const seq = Math.floor(frame / 4) % 4;
        for (let i = 0; i < 3; i += 1) {
          const ly = 19 + i * 7;
          const lit = isActive ? (i <= seq || seq === 3) : (i === 0);
          px(ctx, bx + 4, ly, 4, 4, lit ? pal.ledGreen : '#1a382b');
          if (lit) px(ctx, bx + 5, ly + 1, 1, 1, pal.paper);
          const barMax = Math.max(4, boardW - 19);
          px(ctx, bx + 10, ly + 1, lit ? barMax : Math.floor(barMax * 0.55), 2, lit ? pal.emeraldHi : '#294038');
          px(ctx, bx + boardW - 6, ly + 1, 2, 2, lit ? pal.ledGreen : (i === 2 && !isActive ? pal.coral : '#294038'));
        }

        // Rear-right live green oscilloscope monitor (only in singleton mode so it doesn't collide with per_project bots)
        if (bay.staffing !== 'per_project' && iw >= 60) {
          const oscW = Math.min(22, iw - 36);
          const ox = x1 - oscW - (bayState.hasRightShelf ? 11 : 4);
          framedRect(ctx, ox, 90, oscW, 14, pal.steelFront, pal.ink);
          px(ctx, ox + 1, 91, oscW - 2, 1, pal.steelHi);
          px(ctx, ox + 2, 92, oscW - 4, 10, pal.ledBg);
          px(ctx, ox + 2, 97, oscW - 4, 1, '#183629');
          for (let wx = 0; wx < oscW - 6; wx += 1) {
            const phase = wx + frame * (isActive ? 2 : 1);
            const amp = isActive ? 3 : 1;
            const wy = 97 + Math.round(Math.sin(phase * 0.55) * amp);
            px(ctx, ox + 3 + wx, wy, 1, 1, pal.ledGreen);
          }
        }
      });
    },

    drawBehindBot() {},

    drawBackDesk(ctx, pal, bay, frame, bayState) {
      if (bay.staffing === 'per_project') {
        withBayClip(ctx, bay, () => {
          drawPerProjectBackDesk(ctx, pal, bay, frame, bayState, {
            top: pal.steelTop,
            front: pal.steelFront,
          });
        });
      }
    },

    drawFrontDesk(ctx, pal, bay, frame, bayState) {
      const isActive = Boolean(bayState.isActive);
      const accent = palBayColor(pal, 'bayAccents', bay.accentIndex);
      withBayClip(ctx, bay, () => {
        if (bay.staffing === 'per_project') {
          drawPerProjectFrontDesk(ctx, pal, bay, frame, bayState, {
            top: pal.steelTop,
            hi: pal.steelHi,
            front: pal.steelFront,
            dark: pal.steelDark,
          }, false);
          // Centered downward teal studio scanner under stainless bench
          const sx = bay.cx - 3;
          px(ctx, sx, 119, 6, 4, pal.ink);
          px(ctx, sx + 1, 120, 4, 2, accent);
          if (isActive || bayState.hasCrateUnderScanner) {
            px(ctx, sx + 2, 122, 2, 1, pal.emeraldHi);
            ditherTrapezoid(ctx, sx + 1, 4, sx - 5, 16, 123, 136, pal.scanGlow, 2);
          }
          return;
        }

        const minLeft = bay.x + (bayState.hasLeftShelf ? 10 : 4);
        const maxRight = bay.x + bay.w - (bayState.hasRightShelf ? 10 : 4);
        const deskW = Math.min(72, Math.max(40, maxRight - minLeft));
        const deskX = bay.cx - Math.floor(deskW / 2);

        drawDeskBase(ctx, deskX, 105, deskW, 13, pal, {
          top: pal.steelTop,
          hi: pal.steelHi,
          front: pal.steelFront,
          dark: pal.steelDark,
        });
        px(ctx, deskX + 1, 108, deskW - 2, 1, accent);
        const s1 = deskX + Math.floor(deskW * 0.28);
        const s2 = deskX + Math.floor(deskW * 0.71);
        px(ctx, s1, 110, 1, 7, pal.steelDark);
        px(ctx, s2, 110, 1, 7, pal.steelDark);
        px(ctx, deskX + 6, 112, 6, 1, pal.steelHi);
        px(ctx, bay.cx - 4, 112, 8, 1, pal.steelHi);
        px(ctx, deskX + deskW - 12, 112, 6, 1, pal.steelHi);

        // Bug containment dome on left of steel bench
        drawBugContainmentDome(ctx, deskX + 1, 92, pal, frame, isActive);

        // Test tube & bubbling Erlenmeyer flask
        if (deskW >= 46) {
          const fx = deskX + 18;
          framedRect(ctx, fx, 95, 4, 10, pal.paper, pal.ink);
          px(ctx, fx + 1, 98, 2, 6, pal.cyan);
          px(ctx, fx + 7, 95, 4, 4, pal.ink);
          px(ctx, fx + 8, 96, 2, 3, pal.paper);
          px(ctx, fx + 5, 99, 8, 7, pal.ink);
          px(ctx, fx + 6, 100, 6, 5, pal.emerald);
          px(ctx, fx + 6, 100, 6, 2, pal.emeraldHi);
          px(ctx, fx + 7, 101, 1, 2, pal.paper);
          const b1 = frame % 10;
          const b2 = (frame + 5) % 10;
          if (isActive || frame % 12 < 6) {
            px(ctx, fx + 8 + (b1 % 2), 93 - b1, 1, 1, pal.emeraldHi);
            px(ctx, fx + 1, 93 - b2, 2, 2, pal.cyan);
            px(ctx, fx + 1, 93 - b2, 1, 1, pal.paper);
          }
        }

        // Downward teal laser scanner centered under bench
        const scanX = bay.cx - 3;
        px(ctx, scanX, 118, 6, 4, pal.ink);
        px(ctx, scanX + 1, 119, 4, 2, accent);
        if (isActive || bayState.hasCrateUnderScanner) {
          px(ctx, scanX + 2, 121, 2, 1, pal.emeraldHi);
          ditherTrapezoid(ctx, scanX + 1, 4, scanX - 5, 16, 122, 136, pal.scanGlow, 2);
        }
      });
    },
  }),

  // 4) Review Gallery — museum plaster, brass track lighting, terrazzo floor, live clock/LED bar, Mondrian art & marble podium
  review_gallery: Object.freeze({
    drawArchitecture(ctx, pal, bay, frame, bayState) {
      const { x0, iw } = bayInnerBounds(bay, bayState.stageCount);
      const isDark = Boolean(bayState.isDark);
      const accentSoft = palBayColor(pal, 'baySofts', bay.accentIndex);

      withBayClip(ctx, bay, () => {
        px(ctx, x0, 11, iw, 73, pal.galleryWall);
        px(ctx, x0, 64, iw, 20, pal.galleryWallLow);
        px(ctx, x0, 12, iw, 1, pal.galleryTrim);
        px(ctx, x0, 80, iw, 1, pal.brass);
        px(ctx, x0, 81, iw, 3, pal.galleryTrim);
        px(ctx, x0, 84, iw, 1, pal.ink);

        // Brass track-lighting rail & adaptive angled spotlights
        px(ctx, x0, 6, iw, 5, pal.galleryWallLow);
        px(ctx, x0 + 3, 8, Math.max(20, iw - 6), 2, pal.ink);
        px(ctx, x0 + 4, 8, Math.max(18, iw - 8), 1, pal.brass);
        const spotXs = iw >= 76
          ? [bay.cx - 26, bay.cx, bay.cx + 26]
          : [bay.cx - 14, bay.cx + 14];
        for (const sx of spotXs) {
          px(ctx, sx, 9, 2, 2, pal.brass);
          framedRect(ctx, sx - 2, 10, 6, 3, pal.brass, pal.ink);
          px(ctx, sx - 1, 13, 4, 1, pal.lampBulb);
          if (isDark) {
            ditherTrapezoid(ctx, sx - 6, 13, sx - 14, 29, 38, 98, pal.warmGlow, 2);
          } else {
            ditherTrapezoid(ctx, sx - 5, 11, sx - 11, 23, 40, 74, pal.warmGlow, 3);
          }
        }

        // Architectural terrazzo floor + mineral flecks
        px(ctx, x0, 85, iw, 47, pal.terrazzoBg);
        px(ctx, x0, 100, iw, 1, pal.terrazzoLine);
        px(ctx, x0, 116, iw, 1, pal.terrazzoLine);
        px(ctx, x0 + Math.floor(iw / 3), 85, 1, 47, pal.terrazzoLine);
        px(ctx, x0 + Math.floor((iw * 2) / 3), 85, 1, 47, pal.terrazzoLine);
        for (let row = 0; row < 3; row += 1) {
          const baseY = 89 + row * 16;
          for (let dx = 5; dx < iw - 4; dx += 12) {
            const fy = baseY + ((dx * 3 + row * 5) % 8);
            const kind = (dx + row) % 2;
            px(ctx, x0 + dx, fy, 1, 1, kind === 0 ? pal.terrazzoFleckA : pal.terrazzoFleckB);
          }
        }
        px(ctx, bay.x + 10, 126, Math.max(20, bay.w - 16), 3, accentSoft);
        px(ctx, bay.x + 10, 126, Math.max(20, bay.w - 16), 1, pal.brass);
      });
    },

    drawProps(ctx, pal, bay, frame, bayState) {
      const { x0, x1, iw } = bayInnerBounds(bay, bayState.stageCount);
      const { h, m, s } = getTaipeiClockParts(bayState.nowMs);
      const layout = bayState.layout;

      withBayClip(ctx, bay, () => {
        const wide = iw >= 78;
        const clockSize = wide ? 24 : 18;
        const clkX = x0 + (wide ? 4 : 2);
        // Live analog Bauhaus wall clock
        framedRect(ctx, clkX, 15, clockSize, clockSize, pal.clockFace, pal.ink);
        px(ctx, clkX + 1, 16, clockSize - 2, 1, pal.brass);
        const mid = Math.floor(clockSize / 2);
        const cx = clkX + mid;
        const cy = 15 + mid;
        px(ctx, cx - 1, 18, 2, 2, pal.clockTick);
        px(ctx, cx - 1, 15 + clockSize - 4, 2, 2, pal.clockTick);
        px(ctx, clkX + 3, cy - 1, 2, 2, pal.clockTick);
        px(ctx, clkX + clockSize - 5, cy - 1, 2, 2, pal.clockTick);
        const hAngle = ((h % 12) + m / 60) * (Math.PI / 6) - Math.PI / 2;
        const mAngle = (m + s / 60) * (Math.PI / 30) - Math.PI / 2;
        const sAngle = s * (Math.PI / 30) - Math.PI / 2;
        const hLen = wide ? 4 : 3;
        const mLen = wide ? 6 : 4;
        const sLen = wide ? 7 : 5;
        for (let r = 1; r <= hLen; r += 1) {
          px(ctx, cx + Math.cos(hAngle) * r, cy + Math.sin(hAngle) * r, 1, 1, pal.clockHour);
        }
        for (let r = 1; r <= mLen; r += 1) {
          px(ctx, cx + Math.cos(mAngle) * r, cy + Math.sin(mAngle) * r, 1, 1, pal.bayAccents[1]);
        }
        px(ctx, cx + Math.cos(sAngle) * sLen, cy + Math.sin(sAngle) * sLen, 1, 1, pal.alert);
        px(ctx, cx, cy, 2, 2, pal.alert);

        // Digital Taipei HH:MM LED board + dynamic N-stage zone activity LED bar
        const boardX = clkX + clockSize + (wide ? 4 : 2);
        const boardW = Math.min(46, Math.max(34, x1 - boardX - 2));
        framedRect(ctx, boardX, 15, boardW, 14, pal.ledBg, pal.ink);
        const hh = String(h).padStart(2, '0');
        const mm = String(m).padStart(2, '0');
        const spacing = boardW >= 42 ? 2 : 1;
        const hhW = measureBitmapText(hh, spacing);
        const mmW = measureBitmapText(mm, spacing);
        const totalClockW = hhW + 5 + mmW;
        const tx = boardX + Math.floor((boardW - totalClockW) / 2);
        drawBitmapText(ctx, hh, tx, 19, pal.ledAmber, spacing);
        if (s % 2 === 0) drawBitmapText(ctx, ':', tx + hhW + 2, 19, pal.ledGreen, 1);
        drawBitmapText(ctx, mm, tx + hhW + 5, 19, pal.ledAmber, spacing);

        framedRect(ctx, boardX, 32, boardW, 8, pal.ledBg, pal.ink);
        const baysList = layout?.bays || [];
        const zoneCount = Math.max(1, baysList.length);
        const usableW = boardW - 6;
        const ledStep = Math.max(5, Math.floor(usableW / zoneCount));
        const ledW = Math.max(3, Math.min(5, ledStep - 2));
        const ledStartX = boardX + Math.floor((boardW - (ledStep * zoneCount - (ledStep - ledW))) / 2);
        for (let bi = 0; bi < zoneCount; bi += 1) {
          const lx = ledStartX + bi * ledStep;
          const bayInfo = baysList[bi];
          const isTerm = bayInfo?.staffing === 'terminal';
          const active = isTerm ? true : Boolean(bayInfo && ((bayInfo.total || 0) > 0 || (bayInfo.liveOnlyCount || 0) > 0));
          const col = bayInfo && bayInfo.hasAlert
            ? (frame % 4 < 2 ? pal.alert : pal.goldHi)
            : (active ? palBayColor(pal, 'bayAccents', bayInfo?.accentIndex ?? bi) : '#293040');
          px(ctx, lx, 34, ledW, 4, col);
          if (active) px(ctx, lx + 1, 35, 1, 1, pal.paper);
        }

        // Framed Bauhaus geometric gallery art piece
        const artX = x0 + (wide ? 6 : 3);
        const artW = wide ? 25 : 21;
        framedRect(ctx, artX, 43, artW, 19, pal.paper, pal.ink);
        px(ctx, artX + 1, 44, artW - 2, 1, pal.brass);
        px(ctx, artX + 9, 45, 1, 16, pal.ink);
        px(ctx, artX + 1, 52, artW - 2, 1, pal.ink);
        px(ctx, artX + 2, 45, 7, 7, pal.alert);
        px(ctx, artX + 4, 54, 3, 5, pal.gold);
        px(ctx, artX + 3, 55, 5, 3, pal.gold);
        px(ctx, artX + 14, 46, 2, 1, pal.bayAccents[1]);
        px(ctx, artX + 13, 47, 4, 2, pal.bayAccents[1]);
        px(ctx, artX + 12, 49, 6, 2, pal.bayAccents[1]);
        px(ctx, artX + 12, 56, Math.min(8, artW - 14), 1, pal.ink);
        px(ctx, artX + artW - 6, 54, 2, 5, pal.alert);

        // Rear-right review diff gallery easel
        if (bay.staffing !== 'per_project' && iw >= 64) {
          const easelW = 19;
          const ex = x1 - easelW - (bayState.hasRightShelf ? 4 : 3);
          const revActive = Boolean(bayState.isActive);
          px(ctx, ex + 3, 95, 1, 7, pal.brass);
          px(ctx, ex + 15, 95, 1, 7, pal.brass);
          framedRect(ctx, ex, 78, easelW, 17, pal.paper, pal.ink);
          px(ctx, ex + 2, 80, 9, 1, pal.ink);
          px(ctx, ex + 2, 83, 13, 1, pal.emerald);
          px(ctx, ex + 2, 85, 9, 1, pal.emerald);
          px(ctx, ex + 2, 88, 11, 1, pal.coral);
          px(ctx, ex + 2, 91, 13, 1, pal.metalShade);
          const sweep = revActive ? [0, 3, 5, 7, 4, 2][Math.floor(frame / 3) % 6] : 2;
          const mx = ex + 2 + sweep;
          const my = 82 + (sweep % 3);
          px(ctx, mx, my, 6, 1, pal.gold);
          px(ctx, mx, my + 5, 6, 1, pal.gold);
          px(ctx, mx, my, 1, 6, pal.gold);
          px(ctx, mx + 5, my, 1, 6, pal.gold);
          px(ctx, mx + 1, my + 1, 2, 1, pal.goldHi);
          px(ctx, mx - 2, my + 5, 2, 2, pal.ink);
        }
      });
    },

    drawBehindBot() {},

    drawBackDesk(ctx, pal, bay, frame, bayState) {
      if (bay.staffing === 'per_project') {
        withBayClip(ctx, bay, () => {
          drawPerProjectBackDesk(ctx, pal, bay, frame, bayState, {
            top: pal.marbleTop,
            front: pal.oakFront,
          });
        });
      }
    },

    drawFrontDesk(ctx, pal, bay, frame, bayState) {
      if (bay.staffing === 'per_project') {
        withBayClip(ctx, bay, () => {
          drawPerProjectFrontDesk(ctx, pal, bay, frame, bayState, {
            top: pal.marbleTop,
            front: pal.oakFront,
            dark: pal.oakDark,
          }, false);
        });
        return;
      }
      const isActive = Boolean(bayState.isActive);
      const hasAlert = Boolean(bayState.hasAlert);
      const queuedCount = bayState.queuedCount || 0;

      withBayClip(ctx, bay, () => {
        const minLeft = bay.x + (bayState.hasLeftShelf ? 10 : 4);
        const maxRight = bay.x + bay.w - (bayState.hasRightShelf ? 10 : 5);
        const deskW = Math.min(69, Math.max(44, maxRight - minLeft));
        const deskX = Math.max(minLeft, Math.min(bay.cx - Math.floor(deskW / 2) + 2, maxRight - deskW));

        drawDeskBase(ctx, deskX, 105, deskW, 13, pal, {
          top: pal.marbleTop,
          front: pal.oakFront,
          dark: pal.oakDark,
        });
        px(ctx, deskX + 6, 106, 5, 1, pal.marbleVein);
        px(ctx, deskX + 10, 107, 4, 1, pal.marbleVein);
        px(ctx, deskX + deskW - 22, 106, 6, 1, pal.marbleVein);
        px(ctx, deskX + deskW - 12, 107, 5, 1, pal.marbleVein);
        px(ctx, deskX + 1, 109, deskW - 2, 1, pal.brass);
        for (let rx = deskX + 5; rx < deskX + deskW - 3; rx += 4) {
          px(ctx, rx, 110, 1, 7, pal.oakRib);
        }

        // Illuminated glass blueprint light-table centered in podium
        const ltW = Math.min(24, Math.max(16, deskW - 34));
        const ltX = deskX + Math.floor((deskW - ltW) / 2);
        framedRect(ctx, ltX, 101, ltW, 6, pal.lightTableBg, pal.ink);
        px(ctx, ltX + 1, 102, ltW - 2, 1, pal.lightTableGlow);
        px(ctx, ltX + 3, 103, Math.min(9, ltW - 10), 1, pal.bayAccents[1]);
        px(ctx, ltX + 3, 105, Math.max(6, ltW - 9), 1, pal.bayAccents[0]);
        if (ltW >= 22) px(ctx, ltX + ltW - 9, 103, 6, 2, pal.paper);
        ditherTrapezoid(ctx, ltX + 2, ltW - 4, ltX - 1, ltW + 2, 96, 101, pal.lightTableCone, 2);

        // Stacked leather-bound review binders on left edge
        const dossiers = Math.min(5, Math.max(2, Number(queuedCount) || 0));
        const folderColors = [pal.rugOuter, pal.rugInner, pal.brass, pal.emerald, pal.bayAccents[0]];
        const dosW = Math.min(15, Math.max(10, ltX - deskX - 3));
        for (let i = 0; i < dossiers; i += 1) {
          const fy = 102 - i * 3;
          framedRect(ctx, deskX + 2, fy, dosW, 4, folderColors[i % folderColors.length], pal.ink);
          px(ctx, deskX + 4, fy + 1, Math.max(4, dosW - 7), 1, pal.paper);
          px(ctx, deskX + dosW - 1, fy + 1, 1, 2, pal.gold);
        }

        // Oversized crimson & gold approval rubber stamp block + ink pad on right edge
        const stampBaseX = deskX + deskW - 12;
        if (deskW >= 58) {
          const padX = stampBaseX - 10;
          framedRect(ctx, padX, 102, 9, 4, pal.alert, pal.ink);
          px(ctx, padX + 1, 103, 7, 1, pal.coral);
        }
        const stampBeat = isActive && !hasAlert && (frame % 24 >= 2 && frame % 24 < 7);
        const stampY = stampBeat ? 98 : 96;
        px(ctx, stampBaseX + 2, stampY, 5, 2, pal.ink);
        px(ctx, stampBaseX + 3, stampY, 3, 2, pal.alert);
        px(ctx, stampBaseX + 4, stampY, 1, 1, pal.goldHi);
        px(ctx, stampBaseX + 3, stampY + 2, 3, 2, pal.ink);
        px(ctx, stampBaseX + 4, stampY + 2, 1, 2, pal.brass);
        framedRect(ctx, stampBaseX, stampY + 4, 9, 4, pal.alert, pal.ink);
        px(ctx, stampBaseX + 1, stampY + 5, 7, 1, pal.gold);
        px(ctx, stampBaseX + 1, stampY + 7, 7, 1, pal.mahoganyDark);

        if (isActive && !hasAlert && frame % 24 < 8) {
          framedRect(ctx, Math.max(deskX + 2, stampBaseX - 11), 86, 17, 9, pal.gold, pal.ink);
          drawBitmapText(ctx, 'OK', Math.max(deskX + 7, stampBaseX - 6), 88, pal.ink, 1);
        }
      });
    },
  }),

  // 5) Publish Gate — corrugated steel ribs, telemetry oscilloscope, SHIP LED counter, hazard vault chute & pallets
  publish_gate: Object.freeze({
    drawArchitecture(ctx, pal, bay, frame, bayState) {
      const { x0, x1, iw } = bayInnerBounds(bay, bayState.stageCount);
      const isDark = Boolean(bayState.isDark);

      withBayClip(ctx, bay, () => {
        // Corrugated industrial steel ribbed wall
        px(ctx, x0, 11, iw, 73, pal.steelWallBase);
        for (let rx = x0 + 1; rx < x1 - 1; rx += 4) {
          px(ctx, rx, 11, 1, 73, pal.steelWallHi);
          px(ctx, rx + 2, 11, 1, 73, pal.steelWallShade);
          px(ctx, rx + 3, 11, 1, 73, pal.steelWallCrease);
        }
        px(ctx, x0, 42, iw, 3, pal.steelWallShade);
        px(ctx, x0, 42, iw, 1, pal.steelWallHi);
        px(ctx, x0, 44, iw, 1, pal.ink);
        px(ctx, x0, 80, iw, 4, pal.steelWallShade);
        px(ctx, x0, 80, iw, 1, pal.steelWallHi);
        px(ctx, x0, 84, iw, 1, pal.ink);
        for (let vx = x0 + 3; vx < x1 - 2; vx += 8) {
          px(ctx, vx, 43, 1, 1, pal.steelWallCrease);
          px(ctx, vx, 82, 1, 1, pal.steelWallCrease);
          px(ctx, vx + 1, 81, 1, 1, pal.steelWallHi);
        }

        // Steel I-beam ceiling & caged amber loading lamp at bay.cx
        px(ctx, x0, 6, iw, 5, pal.pillar);
        px(ctx, x0, 7, iw, 1, pal.pillarHi);
        px(ctx, x0, 10, iw, 1, pal.ink);
        for (let vx = x0 + 4; vx < x1 - 2; vx += 10) px(ctx, vx, 8, 1, 1, pal.ink);
        const lx = bay.cx;
        px(ctx, lx, 6, 1, 4, pal.ink);
        framedRect(ctx, lx - 4, 10, 9, 4, pal.pillar, pal.ink);
        px(ctx, lx - 2, 12, 5, 2, pal.ledAmber);
        px(ctx, lx, 12, 1, 2, pal.ink);
        if (isDark) ditherTrapezoid(ctx, lx - 10, 21, lx - 22, 45, 42, 92, pal.lightCone, 2);

        // Reinforced concrete slab floor + safety loading-bay stripe
        px(ctx, x0, 85, iw, 47, pal.concreteA);
        for (let fy = 95; fy < 126; fy += 12) px(ctx, x0, fy, iw, 1, pal.concreteJoint);
        px(ctx, x0 + 19, 85, 1, 47, pal.concreteJoint);
        px(ctx, x0 + 3, 98, 12, 6, pal.concreteB);
        px(ctx, x0 + 7, 111, 10, 5, pal.concreteB);

        const stripeW = Math.min(26, Math.max(16, iw - 38));
        px(ctx, x0 + 1, 125, stripeW, 6, pal.ink);
        for (let hx = x0 + 2; hx < x0 + stripeW; hx += 1) {
          for (let hy = 126; hy < 130; hy += 1) {
            px(ctx, hx, hy, 1, 1, ((hx + hy) % 8) < 4 ? pal.gold : pal.ink);
          }
        }
      });
    },

    drawProps(ctx, pal, bay, frame, bayState) {
      const { x0, x1, iw } = bayInnerBounds(bay, bayState.stageCount);
      const state = bayState.state || { shipFlash: 0 };
      const shippedCount = bayState.shippedCount || 0;
      const hasCrateEnteringShip = Boolean(bayState.hasCrateEnteringShip);

      withBayClip(ctx, bay, () => {
        if (iw >= 69) {
          // 1. Live wall telemetry oscilloscope on left
          const oscX = x0 + 3;
          framedRect(ctx, oscX, 15, 30, 24, pal.crtFrame, pal.ink);
          px(ctx, oscX + 2, 17, 26, 20, pal.ledBg);
          for (let gx = oscX + 7; gx < oscX + 26; gx += 6) px(ctx, gx, 17, 1, 20, '#14261f');
          px(ctx, oscX + 2, 27, 26, 1, '#14261f');
          const ecg = [0, 0, 0, -1, 0, 0, -5, 4, -2, 0, 0, 0, -1, -2, -1, 0, 0, 0];
          for (let i = 0; i < 24; i += 1) {
            const idx = (i + frame) % ecg.length;
            px(ctx, oscX + 3 + i, 27 + ecg[idx], 1, 2, pal.ledGreen);
          }
          // 2. 8-Bit LED SHIP counter board on right
          const cntX = x1 - 37;
          framedRect(ctx, cntX, 15, 35, 24, pal.crtFrame, pal.ink);
          px(ctx, cntX + 2, 17, 31, 20, pal.ledBg);
          drawBitmapText(ctx, 'SHIP', cntX + 9, 19, pal.gold, 1);
          const countStr = String(Math.min(9999, Math.max(0, Math.floor(Number(shippedCount) || 0))));
          const tw = measureBitmapText(countStr, 2);
          drawBitmapText(ctx, countStr, cntX + 2 + Math.floor((31 - tw) / 2), 28, state.shipFlash > 0 ? pal.goldHi : pal.ledGreen, 2);
        } else {
          // Compact centered SHIP counter board for narrow 64px terminal bays
          const cntW = Math.min(46, iw - 8);
          const cntX = bay.cx - Math.floor(cntW / 2);
          framedRect(ctx, cntX, 15, cntW, 24, pal.crtFrame, pal.ink);
          px(ctx, cntX + 2, 17, cntW - 4, 20, pal.ledBg);
          drawBitmapText(ctx, 'SHIP', cntX + Math.floor((cntW - measureBitmapText('SHIP', 1)) / 2), 19, pal.gold, 1);
          const countStr = String(Math.min(9999, Math.max(0, Math.floor(Number(shippedCount) || 0))));
          const tw = measureBitmapText(countStr, 2);
          drawBitmapText(ctx, countStr, cntX + 2 + Math.floor((cntW - 4 - tw) / 2), 28, state.shipFlash > 0 ? pal.goldHi : pal.ledGreen, 2);
        }

        // 3. Waving Bauhaus victory pennant flag
        const flagX = x0 + 4;
        px(ctx, flagX, 46, 2, 16, pal.ink);
        px(ctx, flagX, 45, 2, 2, pal.gold);
        const wave = Math.floor(frame / 4) % 2;
        px(ctx, flagX + 2, 47 + wave, 6, 4, pal.alert);
        px(ctx, flagX + 8, 48 - wave, 6, 4, pal.gold);
        px(ctx, flagX + 14, 49 + wave, 5, 3, pal.bayAccents[1]);

        // 4. Heavy yellow-black hazard-striped SHIP vault chute + optical barcode laser gantry
        const chuteW = Math.min(44, Math.max(32, iw - 28));
        const chuteX = x1 - 2 - chuteW;
        framedRect(ctx, chuteX, 82, chuteW, 50, pal.pillar, pal.ink);
        for (let ry = 95; ry < 128; ry += 10) {
          px(ctx, chuteX + 2, ry, 1, 1, pal.pillarHi);
          px(ctx, chuteX + chuteW - 3, ry, 1, 1, pal.pillarHi);
        }
        const gantryCx = chuteX + Math.floor(chuteW / 2);
        px(ctx, gantryCx - 6, 77, 12, 5, pal.ink);
        px(ctx, gantryCx - 5, 78, 10, 3, pal.pillarHi);
        const scanHot = Boolean(hasCrateEnteringShip || state.shipFlash > 0);
        px(ctx, gantryCx - 4, 79, 8, 2, scanHot ? pal.goldHi : pal.emeraldHi);
        for (let hx = chuteX + 3; hx < chuteX + chuteW - 3; hx += 1) {
          for (let hy = 86; hy < 92; hy += 1) {
            px(ctx, hx, hy, 1, 1, ((hx + hy) % 8) < 4 ? pal.gold : pal.ink);
          }
        }
        const cavX = chuteX + 6;
        const cavW = Math.max(16, chuteW - 12);
        framedRect(ctx, cavX, 93, cavW, 39, pal.ledBg, pal.ink);
        px(ctx, cavX + 1, 94, cavW - 2, 3, pal.steelFront);
        px(ctx, gantryCx - 6, 95, 12, 2, pal.ink);
        const scanSpan = Math.max(8, cavW - 8);
        const scanOffset = Math.abs(((frame * 2) % (scanSpan * 2)) - scanSpan);
        const laserX = cavX + 3 + scanOffset;
        if (scanHot) {
          px(ctx, gantryCx - 5, 96, 10, 1, pal.ledAmber);
          ditherTrapezoid(ctx, cavX + 4, Math.max(8, cavW - 8), cavX + 1, cavW - 2, 97, 130, pal.scanGlow, 2);
          px(ctx, laserX, 97, 2, 33, frame % 2 === 0 ? pal.ledGreen : pal.ledAmber);
          px(ctx, cavX + 2, 128, cavW - 4, 2, pal.goldHi);
        } else {
          px(ctx, gantryCx - 2, 96, 4, 1, frame % 16 < 10 ? pal.ledGreen : pal.ledOff);
          if (frame % 32 < 6) {
            px(ctx, cavX + 4 + (frame % 6) * Math.max(2, Math.floor((cavW - 8) / 6)), 97, 1, 32, pal.emeraldHi);
          }
        }
      });
    },

    drawBehindBot() {},
    drawBackDesk() {},

    drawFrontDesk(ctx, pal, bay, frame, bayState) {
      const { x0, iw } = bayInnerBounds(bay, bayState.stageCount);
      withBayClip(ctx, bay, () => {
        const px0 = x0 + 1;
        for (const py of [121, 118]) {
          px(ctx, px0, py, 13, 3, pal.ink);
          px(ctx, px0 + 1, py, 11, 2, pal.palletWood);
          px(ctx, px0 + 1, py + 1, 11, 1, pal.palletShade);
          px(ctx, px0 + 3, py + 2, 2, 1, pal.ink);
          px(ctx, px0 + 8, py + 2, 2, 1, pal.ink);
        }
        if (iw >= 66) {
          const bx = px0 + 17;
          px(ctx, bx, 121, 8, 3, pal.ink);
          px(ctx, bx + 1, 121, 6, 2, pal.palletWood);
          px(ctx, bx + 3, 122, 2, 1, pal.ink);
          framedRect(ctx, bx + 1, 115, 6, 6, pal.deskTop, pal.ink);
          px(ctx, bx + 3, 116, 2, 4, pal.gold);
        }
      });
    },
  }),
});

// Dedicated pixel-art SRE Ops / Deployment room renderer (used when bay.key === 'deploy'
// while keeping schema v1 room === 'studio_lab' 100% backwards-compatible).
const SRE_OPS_RENDERER = Object.freeze({
  drawArchitecture(ctx, pal, bay, frame, bayState) {
    const { x0, x1, iw } = bayInnerBounds(bay, bayState.stageCount);
    const isDark = Boolean(bayState.isDark);
    const accent = palBayColor(pal, 'bayAccents', bay.accentIndex);
    const accentSoft = palBayColor(pal, 'baySofts', bay.accentIndex);
    const accentHi = palBayColor(pal, 'bayHis', bay.accentIndex);

    withBayClip(ctx, bay, () => {
      // Modular NOC steel wall panels (vertical acoustic seams + brushed slate tone)
      px(ctx, x0, 11, iw, 69, pal.opsWallA);
      for (let tx = x0; tx < x1; tx += 12) {
        const pw = Math.min(6, x1 - tx);
        if (pw > 0) px(ctx, tx, 11, pw, 69, pal.opsWallB);
        px(ctx, tx, 11, 1, 69, pal.opsWallSeam);
      }
      // Upper overhead cable-tray conduit & glowing teal ops light bar
      px(ctx, x0, 6, iw, 5, pal.opsConsoleFront);
      px(ctx, x0, 7, iw, 1, pal.opsConsoleHi);
      px(ctx, x0, 10, iw, 1, pal.ink);
      px(ctx, x0 + 3, 8, Math.max(12, iw - 6), 1, accentHi);
      const stripW = Math.min(46, Math.max(26, iw - 24));
      const stripX = bay.cx - Math.floor(stripW / 2);
      framedRect(ctx, stripX, 9, stripW, 4, pal.opsConsoleTop, pal.ink);
      px(ctx, stripX + 2, 11, stripW - 4, 2, pal.opsLight);
      px(ctx, stripX + 4, 11, Math.max(8, stripW - 8), 1, '#ffffff');
      ditherTrapezoid(
        ctx,
        stripX + 2,
        stripW - 4,
        Math.max(x0 + 2, stripX - 10),
        Math.min(iw - 4, stripW + 20),
        42,
        isDark ? 98 : 76,
        pal.opsCone,
        isDark ? 2 : 3,
      );

      // Teal ops telemetry rail dado
      px(ctx, x0, 80, iw, 1, accent);
      px(ctx, x0, 81, iw, 3, pal.opsConsoleFront);
      px(ctx, x0, 81, iw, 1, accentHi);
      px(ctx, x0, 84, iw, 1, pal.ink);

      // Anti-static raised server-room tile floor + teal/amber ops boundary strip
      px(ctx, x0, 85, iw, 47, pal.opsFloorA);
      for (let fy = 85; fy < 132; fy += 8) {
        px(ctx, x0, fy, iw, 1, pal.opsFloorLine);
        const row = Math.floor((fy - 85) / 8);
        for (let fx = x0; fx < x1; fx += 8) {
          const col = Math.floor((fx - x0) / 8);
          if ((row + col) % 2 === 1) {
            px(ctx, fx + 1, fy + 1, Math.min(7, x1 - fx - 1), 7, pal.opsFloorB);
          }
          px(ctx, fx, fy + 1, 1, 7, pal.opsFloorLine);
        }
      }
      const stripLeft = x0 + (bayState.hasLeftShelf ? 10 : 5);
      const stripRight = x1 - (bayState.hasRightShelf ? 10 : 5);
      const laneW = Math.max(18, stripRight - stripLeft);
      px(ctx, stripLeft, 125, laneW, 1, accent);
      for (let hx = stripLeft; hx < stripLeft + laneW; hx += 6) {
        px(ctx, hx, 126, Math.min(3, stripLeft + laneW - hx), 2, accentHi);
        if (hx + 3 < stripLeft + laneW) {
          px(ctx, hx + 3, 126, Math.min(3, stripLeft + laneW - (hx + 3)), 2, pal.ledAmber);
        }
      }
      px(ctx, stripLeft, 128, laneW, 1, accentSoft);
    });
  },

  drawProps(ctx, pal, bay, frame, bayState) {
    const { x0, x1, iw } = bayInnerBounds(bay, bayState.stageCount);
    const isActive = Boolean(bayState.isActive);
    const hasAlert = Boolean(bayState.hasAlert);
    const accent = palBayColor(pal, 'bayAccents', bay.accentIndex);
    const accentHi = palBayColor(pal, 'bayHis', bay.accentIndex);

    withBayClip(ctx, bay, () => {
      const rackW = iw >= 66 ? 19 : 16;
      const drawServerRack = (rx, seed) => {
        framedRect(ctx, rx, 15, rackW, 63, pal.opsRack, pal.ink);
        px(ctx, rx + 1, 16, rackW - 2, 2, pal.opsRackHi);
        px(ctx, rx + 2, 16, rackW - 4, 1, accent);
        // 5 server blades with animated green/amber status LEDs
        for (let u = 0; u < 5; u += 1) {
          const uy = 20 + u * 11;
          px(ctx, rx + 2, uy, rackW - 4, 9, pal.opsRackSlot);
          px(ctx, rx + 3, uy + 1, rackW - 6, 1, pal.opsRackHi);
          // Ventilation slots on left of blade
          for (let vx = rx + 3; vx < rx + rackW - 9; vx += 2) {
            px(ctx, vx, uy + 4, 1, 3, pal.opsRack);
          }
          const phase = (Math.floor(frame / (isActive ? 2 : 6)) + u + seed) % 6;
          const led1 = hasAlert && u === 0
            ? (frame % 4 < 2 ? pal.alert : pal.goldHi)
            : (phase === 0 ? pal.ledAmber : pal.ledGreen);
          const led2 = isActive
            ? ((phase === 1 || phase === 4) ? pal.ledAmber : (phase === 2 ? pal.cyan : pal.ledGreen))
            : (u % 2 === 0 ? pal.ledGreen : pal.ledOff);
          px(ctx, rx + rackW - 7, uy + 4, 2, 2, led1);
          px(ctx, rx + rackW - 4, uy + 4, 2, 2, led2);
        }
      };

      // Left & Right 19-inch server racks (above y=80 so zero shelf/bot overlap)
      const leftRackX = x0 + 2;
      const rightRackX = x1 - rackW - 2;
      drawServerRack(leftRackX, 0);
      drawServerRack(rightRackX, 3);

      // Center Wall Deploy Status Board between racks
      const midX = leftRackX + rackW + 2;
      const midW = rightRackX - midX - 2;
      if (midW >= 18) {
        framedRect(ctx, midX, 15, midW, 30, pal.opsConsoleFront, pal.ink);
        px(ctx, midX + 1, 16, midW - 2, 1, pal.opsConsoleHi);
        px(ctx, midX + 2, 18, midW - 4, 25, pal.ledBg);

        // Crisp "SRE" header glyph centered on deploy board
        const txtW = measureBitmapText('SRE', 1);
        const tx = midX + Math.floor((midW - txtW) / 2);
        drawBitmapText(ctx, 'SRE', tx, 20, hasAlert ? pal.alertHi : accentHi, 1);

        // Rolling deploy progress bar (green/amber)
        const barX = midX + 3;
        const barW = Math.max(8, midW - 6);
        px(ctx, barX, 28, barW, 4, '#112126');
        const fillW = isActive
          ? Math.max(3, Math.min(barW, Math.round((((frame % 16) + 2) / 17) * barW)))
          : barW;
        px(ctx, barX, 28, fillW, 4, hasAlert ? pal.alert : (isActive ? pal.ledAmber : pal.ledGreen));
        px(ctx, barX, 28, Math.min(fillW, barW), 1, pal.paper);

        // 3 cluster health indicator dots + live telemetry pulse lines
        const dotStep = Math.max(4, Math.floor((barW - 2) / 3));
        for (let i = 0; i < 3; i += 1) {
          const dx = barX + 1 + i * dotStep;
          const lit = isActive ? ((Math.floor(frame / 3) + i) % 3 !== 0) : true;
          const dCol = hasAlert && i === 2
            ? pal.alert
            : (lit ? (i === 1 && isActive ? pal.ledAmber : pal.ledGreen) : pal.ledOff);
          px(ctx, dx, 35, 3, 3, dCol);
          px(ctx, dx, 40, Math.min(3, barW - i * dotStep), 1, accent);
        }

        // Compact fiber-optic patch panel below status board (y=48..66)
        framedRect(ctx, midX + 1, 48, midW - 2, 16, pal.opsRack, pal.ink);
        px(ctx, midX + 2, 49, midW - 4, 1, pal.opsRackHi);
        for (let pxOff = 3; pxOff < midW - 5; pxOff += 4) {
          const activeLink = ((Math.floor(frame / 4) + pxOff) % 3) !== 0;
          px(ctx, midX + pxOff, 52, 2, 2, activeLink ? pal.ledGreen : pal.ledAmber);
          px(ctx, midX + pxOff, 55, 2, 6, activeLink ? accentHi : pal.gold);
        }
      }
    });
  },

  drawBehindBot() {},
  drawBackDesk() {},

  drawFrontDesk(ctx, pal, bay, frame, bayState) {
    const isActive = Boolean(bayState.isActive);
    const hasAlert = Boolean(bayState.hasAlert);
    const accent = palBayColor(pal, 'bayAccents', bay.accentIndex);
    const accentHi = palBayColor(pal, 'bayHis', bay.accentIndex);

    withBayClip(ctx, bay, () => {
      const minLeft = bay.x + (bayState.hasLeftShelf ? 10 : 4);
      const maxRight = bay.x + bay.w - (bayState.hasRightShelf ? 10 : 4);
      const deskW = Math.min(58, Math.max(40, maxRight - minLeft));
      const deskX = Math.max(minLeft, Math.min(bay.cx - Math.floor(deskW / 2), maxRight - deskW));

      // SRE Ops Console Base
      drawDeskBase(ctx, deskX, 105, deskW, 13, pal, {
        top: pal.opsConsoleTop,
        hi: pal.opsConsoleHi,
        front: pal.opsConsoleFront,
        dark: pal.opsConsoleDark,
      });
      px(ctx, deskX + 1, 108, deskW - 2, 1, accent);
      px(ctx, deskX + 5, 112, 8, 1, accentHi);
      px(ctx, deskX + deskW - 14, 112, 9, 1, pal.ledAmber);

      // Left-center Ops Terminal Console Monitor
      const monW = Math.min(24, Math.max(18, deskW - 26));
      const monX = deskX + 3;
      framedRect(ctx, monX, 92, monW, 13, pal.opsConsoleFront, pal.ink);
      px(ctx, monX + 1, 93, monW - 2, 1, pal.opsConsoleHi);
      px(ctx, monX + 2, 94, monW - 4, 9, pal.ledBg);
      const tick = Math.floor(frame / (isActive ? 2 : 6)) % 4;
      for (let line = 0; line < 3; line += 1) {
        const ly = 96 + line * 2;
        const lw = Math.max(4, ((monW - 7) - ((line + tick) % 3) * 3));
        const col = line === 0
          ? accentHi
          : (line === 1 ? (isActive ? pal.ledAmber : pal.ledGreen) : pal.ledGreen);
        px(ctx, monX + 3, ly, lw, 1, col);
      }
      if (isActive) {
        px(ctx, monX + monW - 4, 101, 1, 1, frame % 2 === 0 ? pal.paper : pal.ledGreen);
      }

      // Keyboard deck in front of ops monitor
      px(ctx, monX + 2, 105, Math.min(18, monW - 2), 2, pal.opsRack);
      px(ctx, monX + 3, 105, Math.min(14, monW - 6), 1, pal.metal);

      // Right-side Physical Deploy Trigger & Health Beacon
      const swX = deskX + deskW - 15;
      framedRect(ctx, swX, 98, 12, 7, pal.opsRack, pal.ink);
      px(ctx, swX + 1, 99, 10, 1, pal.opsRackHi);
      const armedColor = hasAlert
        ? (frame % 4 < 2 ? pal.alert : pal.goldHi)
        : (isActive ? (frame % 6 < 3 ? pal.ledAmber : pal.ledGreen) : pal.ledGreen);
      px(ctx, swX + 2, 101, 4, 3, armedColor);
      px(ctx, swX + 7, 101, 3, 3, accentHi);
      if (isActive || hasAlert) {
        px(ctx, swX + 3, 96, 2, 2, armedColor);
      }

      // Under-console optical deploy telemetry strip
      const scanX = bay.cx - 4;
      px(ctx, scanX, 118, 8, 4, pal.ink);
      px(ctx, scanX + 1, 119, 6, 2, accent);
      if (isActive || bayState.hasCrateUnderScanner) {
        px(ctx, scanX + 2, 121, 4, 1, pal.ledAmber);
        ditherTrapezoid(ctx, scanX + 1, 6, scanX - 6, 20, 122, 136, pal.opsCone, 2);
      }
    });
  },
});

function roomRendererFor(roomName, stageKey = '') {
  if (stageKey === 'deploy') return SRE_OPS_RENDERER;
  return ROOM_RENDERERS[roomName] || ROOM_RENDERERS.multi_desk;
}

// ---------------------------------------------------------------- Live Pixel Bots, Shelves, Conveyor & Compositor

function drawSirenBeacon(ctx, rect, pal, frame) {
  const sx = rect.cx - 5;
  const flashA = Math.floor(frame / 2) % 2 === 0;
  px(ctx, sx, 5, 10, 2, pal.ink);
  framedRect(ctx, sx + 1, 7, 8, 6, flashA ? pal.alert : pal.alertHi, pal.ink);
  px(ctx, flashA ? sx + 2 : sx + 5, 8, 2, 3, pal.goldHi);
  if (flashA) {
    px(ctx, sx - 4, 8, 3, 2, pal.alertHi);
    px(ctx, sx + 11, 8, 3, 2, pal.goldHi);
    ditherTrapezoid(ctx, sx - 2, 14, rect.x + 8, Math.max(16, rect.w - 16), 13, 78, pal.sirenGlow, 2);
  } else {
    px(ctx, sx - 6, 9, 4, 2, pal.alert);
    px(ctx, sx + 12, 9, 4, 2, pal.alert);
    px(ctx, sx + 4, 13, 2, 2, pal.goldHi);
  }
}

function resolveBotPose(agent, state) {
  const crates = state.transitCrates || [];
  for (const c of crates) {
    if ((c.delayFrames || 0) > 0) continue;
    const isReceiver = (c.receiverAgentId && c.receiverAgentId === agent.id)
      || (agent.role === 'shipper' && (c.isTerminal || c.toBay === agent.bayIndex))
      || (agent.role !== 'project_bot' && agent.role !== 'shipper' && c.toBay === agent.bayIndex)
      || (agent.role === 'project_bot' && c.toBay === agent.bayIndex && c.project === agent.project);
    if (isReceiver) {
      if (c.phase === 'picking_up') return { pose: 'picking_up', lookDir: c.dir > 0 ? -1 : 1, phaseFrame: c.phaseFrame };
      if (c.phase === 'rolling') return { pose: 'waiting_pickup', lookDir: c.dir > 0 ? -1 : 1, phaseFrame: c.phaseFrame };
    }
    const isSender = c.phase === 'dropping' && c.fromBay === agent.bayIndex
      && (agent.role !== 'project_bot' || agent.project === c.project);
    if (isSender) return { pose: 'dropping', lookDir: c.dir, phaseFrame: c.phaseFrame };
  }
  if (agent.role === 'commander' && (state.commanderDispatchTimer || 0) > 0) {
    return { pose: 'dispatching', lookDir: 1, phaseFrame: state.commanderDispatchTimer };
  }
  if (agent.role === 'shipper' && state.shipCheer > 0) {
    return { pose: 'cheering', lookDir: 0, phaseFrame: state.shipCheer };
  }
  return { pose: 'normal', lookDir: 0, phaseFrame: 0 };
}

function drawHoverReticle(ctx, agent, pal, frame) {
  const pad = frame % 6 < 3 ? 2 : 3;
  const rx0 = agent.x - pad;
  const ry0 = agent.y - 2 - pad;
  const rx1 = agent.x + agent.w + pad - 1;
  const ry1 = agent.y + agent.h + pad - 1;
  const rc = pal.goldHi;
  const ro = pal.ink;
  px(ctx, rx0 - 1, ry0 - 1, 6, 3, ro);
  px(ctx, rx0 - 1, ry0 - 1, 3, 6, ro);
  px(ctx, rx0, ry0, 4, 2, rc);
  px(ctx, rx0, ry0, 2, 4, rc);
  px(ctx, rx1 - 4, ry0 - 1, 6, 3, ro);
  px(ctx, rx1 - 1, ry0 - 1, 3, 6, ro);
  px(ctx, rx1 - 3, ry0, 4, 2, rc);
  px(ctx, rx1, ry0, 2, 4, rc);
  px(ctx, rx0 - 1, ry1 - 1, 6, 3, ro);
  px(ctx, rx0 - 1, ry1 - 4, 3, 6, ro);
  px(ctx, rx0, ry1, 4, 2, rc);
  px(ctx, rx0, ry1 - 3, 2, 4, rc);
  px(ctx, rx1 - 4, ry1 - 1, 6, 3, ro);
  px(ctx, rx1 - 1, ry1 - 4, 3, 6, ro);
  px(ctx, rx1 - 3, ry1, 4, 2, rc);
  px(ctx, rx1, ry1 - 3, 2, 4, rc);
}

function drawAgentBot(ctx, agent, pal, frame, state, isHovered) {
  const { role, status, stage, helmet, isAlert } = agent;
  const accentIdx = agent.accentIndex ?? (agent.bayIndex % pal.bayAccents.length);
  const bayAccent = palBayColor(pal, 'bayAccents', accentIdx);
  const bayHi = palBayColor(pal, 'bayHis', accentIdx);
  const isPaused = status === 'paused' || Boolean(agent.isPaused);
  const compact = agent.w <= 14;
  const { pose, lookDir, phaseFrame } = resolveBotPose(agent, state);

  const isWorking = !isPaused && (status === 'working' || status === 'alert');
  let hop = 0;
  if (isPaused) hop = 2;
  else if (pose === 'cheering') hop = frame % 2 === 0 ? -2 : 0;
  else if (pose === 'dispatching') hop = frame % 4 < 2 ? -1 : 0;
  else if (pose === 'picking_up') hop = phaseFrame < 5 ? 2 : -1;
  else if (pose === 'dropping') hop = 1;
  else if (pose === 'waiting_pickup') hop = 0;
  else if (isAlert) hop = frame % 4 < 2 ? -2 : 0;
  else if (isWorking && (stage === 'dev' || agent.room === 'multi_desk')) hop = frame % 6 < 3 ? 0 : -1;
  else if (isWorking) hop = frame % 12 < 6 ? 0 : -1;

  const x = agent.x;
  const y = agent.y + hop;
  const blink = isPaused || ((frame + agent.slotIndex * 11 + agent.bayIndex * 7) % 44) >= 42;
  const step2 = Math.floor((frame + agent.slotIndex) / 2) % 2;

  ctx.save();
  if (isPaused) ctx.globalAlpha = 0.62;

  px(ctx, agent.x + 2, agent.y + agent.h - 1, agent.w - 4, 2, pal.shadow);

  // Signature headgear by role
  if (role === 'dispatcher') {
    px(ctx, x + 5, y - 2, 1, 4, pal.ink);
    px(ctx, x + 10, y - 2, 1, 4, pal.ink);
    px(ctx, x + 5, y - 3, 2, 2, isWorking ? pal.goldHi : pal.brass);
    px(ctx, x + 9, y - 3, 2, 2, isWorking ? pal.goldHi : pal.brass);
    framedRect(ctx, x + 1, y + 1, 14, 4, helmet.fill, pal.ink);
    px(ctx, x + 2, y + 2, 12, 1, pal.goldHi);
    px(ctx, x + 6, y + 1, 4, 2, isWorking ? pal.ledGreen : pal.brass);
    if (isWorking && Math.floor(frame / 4) % 2 === 0) {
      px(ctx, x + 7, y - 6, 2, 2, pal.ledGreen);
    }
  } else if (role === 'commander') {
    px(ctx, x + 4, y - 2, 1, 4, pal.ink);
    px(ctx, x + 11, y - 2, 1, 4, pal.ink);
    px(ctx, x + 4, y - 3, 2, 2, pal.goldHi);
    px(ctx, x + 10, y - 3, 2, 2, pal.goldHi);
    framedRect(ctx, x + 1, y + 1, 14, 4, helmet.fill, pal.ink);
    px(ctx, x + 2, y + 2, 12, 1, pal.gold);
    px(ctx, x + 7, y + 1, 2, 2, pal.goldHi);
    if (isWorking && Math.floor(frame / 5) % 2 === 0) {
      px(ctx, x + 6, y - 7, 4, 3, pal.goldHi);
      px(ctx, x + 7, y - 6, 2, 1, pal.paper);
    }
  } else if (role === 'architect') {
    px(ctx, x + 3, y - 2, 2, 4, pal.ink);
    px(ctx, x + 7, y - 3, 2, 5, pal.ink);
    px(ctx, x + 11, y - 2, 2, 4, pal.ink);
    px(ctx, x + 3, y - 1, 10, 3, pal.gold);
    px(ctx, x + 3, y - 2, 2, 2, pal.goldHi);
    px(ctx, x + 7, y - 3, 2, 3, pal.goldHi);
    px(ctx, x + 11, y - 2, 2, 2, pal.goldHi);
    px(ctx, x + 7, y, 2, 1, pal.alert);
  } else if (role === 'sre') {
    // SRE specialist dual comms headset earcups + blinking teal/amber ops crest
    px(ctx, x + 1, y + 4, 2, 5, pal.ink);
    px(ctx, x + 1, y + 5, 1, 3, pal.gold);
    px(ctx, x + 13, y + 4, 2, 5, pal.ink);
    px(ctx, x + 14, y + 5, 1, 3, pal.gold);
    px(ctx, x + 5, y, 6, 3, pal.ink);
    px(ctx, x + 6, y, 4, 2, isWorking && step2 === 0 ? pal.ledAmber : pal.ledGreen);
    px(ctx, x + 7, y - 1, 2, 2, isAlert ? pal.alertHi : pal.goldHi);
  } else if (role === 'shipper') {
    px(ctx, x + 6, y, 4, 2, pal.ink);
    px(ctx, x + 7, y, 2, 1, pal.gold);
  } else {
    const ax = compact ? x + 6 : x + 7;
    px(ctx, ax, y, 2, 3, pal.ink);
    const tipColor = isAlert
      ? (step2 === 0 ? pal.alertHi : pal.goldHi)
      : (isWorking ? bayHi : helmet.hi);
    px(ctx, ax, y - 1, 2, 2, tipColor);
  }

  // Helmet & expressive visor
  const headW = compact ? 10 : 12;
  const headH = compact ? 8 : 9;
  const headX = x + 2;
  const headY = y + 3;
  framedRect(ctx, headX, headY, headW, headH, helmet.fill, pal.ink);
  px(ctx, headX + 1, headY + 1, headW - 5, 1, helmet.hi);
  px(ctx, headX + headW - 2, headY + 1, 1, headH - 2, helmet.shade);

  const visorW = compact ? 6 : 8;
  const visorX = headX + 2;
  const visorY = headY + 3;
  px(ctx, visorX, visorY, visorW, 4, helmet.visor);

  const eyeShift = pose === 'waiting_pickup' ? (lookDir < 0 ? -1 : 1) : 0;
  const eyeColor = isAlert
    ? pal.goldHi
    : role === 'architect'
      ? pal.goldHi
      : role === 'sre'
        ? (isWorking ? pal.ledGreen : pal.cyan)
        : role === 'dispatcher'
          ? (isWorking ? pal.goldHi : pal.cyan)
          : role === 'commander'
            ? pal.cyan
            : (isWorking ? bayHi : pal.cyan);

  if (compact) {
    const e1 = Math.max(visorX, Math.min(visorX + 2, visorX + 1 + eyeShift));
    const e2 = Math.max(visorX + 3, Math.min(visorX + 4, visorX + 4 + eyeShift));
    if (!blink) {
      px(ctx, e1, visorY + 1, 1, 2, eyeColor);
      px(ctx, e2, visorY + 1, 1, 2, eyeColor);
    } else {
      px(ctx, e1, visorY + 2, 1, 1, eyeColor);
      px(ctx, e2, visorY + 2, 1, 1, eyeColor);
    }
  } else {
    const e1 = Math.max(visorX, Math.min(visorX + 2, visorX + 1 + eyeShift));
    const e2 = Math.max(visorX + 4, Math.min(visorX + 6, visorX + 5 + eyeShift));
    if (!blink) {
      px(ctx, e1, visorY + 1, 2, 2, eyeColor);
      px(ctx, e2, visorY + 1, 2, 2, eyeColor);
      px(ctx, e1, visorY + 1, 1, 1, pal.paper);
      px(ctx, e2, visorY + 1, 1, 1, pal.paper);
    } else {
      px(ctx, e1, visorY + 2, 2, 1, eyeColor);
      px(ctx, e2, visorY + 2, 2, 1, eyeColor);
    }
  }

  // Torso chassis
  const torsoW = compact ? 8 : 10;
  const torsoH = compact ? 6 : 7;
  const torsoX = x + 3;
  const torsoY = headY + headH;
  framedRect(ctx, torsoX, torsoY, torsoW, torsoH, pal.botBody, pal.ink);
  px(ctx, torsoX + torsoW - 2, torsoY + 1, 1, torsoH - 2, pal.botShade);

  const chestColor = isAlert
    ? pal.alert
    : role === 'dispatcher'
      ? (agent.projectHelmet ? agent.projectHelmet.fill : bayAccent)
      : role === 'commander'
        ? (agent.projectHelmet ? agent.projectHelmet.fill : bayAccent)
      : role === 'architect'
        ? (agent.projectHelmet ? agent.projectHelmet.fill : pal.gold)
        : role === 'sre'
          ? (agent.projectHelmet ? agent.projectHelmet.fill : bayAccent)
          : role === 'shipper'
            ? pal.gold
            : (isWorking ? bayAccent : helmet.fill);
  px(ctx, torsoX + 2, torsoY + 2, torsoW - 4, 2, chestColor);
  if (role === 'sre') {
    px(ctx, torsoX + 1, torsoY + 1, 2, 1, pal.ledAmber);
    px(ctx, torsoX + torsoW - 3, torsoY + 1, 2, 1, pal.ledGreen);
  } else if (role === 'dispatcher' || role === 'commander' || role === 'architect' || role === 'specialist') {
    px(ctx, torsoX + 1, torsoY + 1, 2, 1, pal.goldHi);
    px(ctx, torsoX + torsoW - 3, torsoY + 1, 2, 1, pal.goldHi);
  } else if (!compact) {
    px(ctx, torsoX + 4, torsoY + 2, 2, 1, pal.gold);
  }

  // Animated arms & pose
  const armW = compact ? 2 : 3;
  const leftArmX = x + (compact ? 1 : 0);
  const rightArmX = x + agent.w - armW - (compact ? 1 : 0);

  if (pose === 'cheering') {
    framedRect(ctx, leftArmX, torsoY - 5, armW, 5, pal.botBody, pal.ink);
    framedRect(ctx, rightArmX, torsoY - 5, armW, 5, pal.botBody, pal.ink);
  } else if (pose === 'dispatching') {
    const waveY = frame % 4 < 2 ? torsoY - 4 : torsoY - 1;
    framedRect(ctx, leftArmX, torsoY + 1, armW, 4, pal.botBody, pal.ink);
    framedRect(ctx, rightArmX, waveY, armW, 5, pal.botBody, pal.ink);
    px(ctx, rightArmX + armW, waveY - 1, 3, 2, pal.goldHi);
    px(ctx, rightArmX + armW + 1, waveY - 2, 2, 1, pal.gold);
  } else if (pose === 'picking_up') {
    const ay = phaseFrame < 5 ? torsoY + 3 : torsoY - 2;
    framedRect(ctx, leftArmX, ay, armW, 5, pal.botBody, pal.ink);
    framedRect(ctx, rightArmX, ay, armW, 5, pal.botBody, pal.ink);
  } else if (pose === 'dropping') {
    framedRect(ctx, leftArmX, torsoY + 2, armW, 5, pal.botBody, pal.ink);
    framedRect(ctx, rightArmX, torsoY + 2, armW, 5, pal.botBody, pal.ink);
  } else if (pose === 'waiting_pickup') {
    const readyY = torsoY + (frame % 4 < 2 ? 0 : 1);
    framedRect(ctx, leftArmX, readyY, armW, 5, pal.botBody, pal.ink);
    framedRect(ctx, rightArmX, readyY, armW, 5, pal.botBody, pal.ink);
  } else if (isAlert) {
    framedRect(ctx, leftArmX, torsoY - 2, armW, 5, pal.botBody, pal.ink);
    framedRect(ctx, rightArmX, torsoY, armW, 5, pal.botBody, pal.ink);
    const fx = rightArmX + armW - 1;
    const fy = y + 1 + step2;
    px(ctx, fx, fy, 1, 13, pal.ink);
    framedRect(ctx, fx + 1, fy, 7, 7, step2 === 0 ? pal.alert : pal.gold, pal.ink);
    drawBitmapText(ctx, '!', fx + 4, fy + 1, pal.paper, 1);
  } else if (isWorking && (stage === 'dev' || agent.room === 'multi_desk')) {
    const ly = step2 === 0 ? torsoY : torsoY + 2;
    const ry = step2 === 0 ? torsoY + 2 : torsoY;
    framedRect(ctx, leftArmX, ly, armW, 5, pal.botBody, pal.ink);
    framedRect(ctx, rightArmX, ry, armW, 5, pal.botBody, pal.ink);
  } else if (isWorking && (stage === 'deploy' || role === 'sre')) {
    const ly = step2 === 0 ? torsoY : torsoY + 2;
    const ry = step2 === 0 ? torsoY + 2 : torsoY;
    framedRect(ctx, leftArmX, ly, armW, 5, pal.botBody, pal.ink);
    framedRect(ctx, rightArmX, ry, armW, 5, pal.botBody, pal.ink);
    px(ctx, rightArmX + 2, torsoY - 3 + step2, 3, 3, frame % 4 < 2 ? pal.ledGreen : pal.ledAmber);
    px(ctx, rightArmX + 3, torsoY - 2 + step2, 1, 1, pal.paper);
  } else if (isWorking && (stage === 'test' || agent.room === 'studio_lab')) {
    framedRect(ctx, leftArmX, torsoY + step2, armW, 5, pal.botBody, pal.ink);
    framedRect(ctx, rightArmX, torsoY + 1, armW, 5, pal.botBody, pal.ink);
    px(ctx, leftArmX - 2, torsoY - 2 + step2, 3, 3, pal.emeraldHi);
    if (frame % 8 < 4) px(ctx, leftArmX - 1, torsoY - 5 - (frame % 4), 1, 1, pal.emeraldHi);
  } else if (isWorking && (stage === 'review' || role === 'architect' || agent.room === 'review_gallery')) {
    framedRect(ctx, leftArmX, torsoY + 1, armW, 5, pal.botBody, pal.ink);
    framedRect(ctx, rightArmX, torsoY - 1 + step2, armW, 5, pal.botBody, pal.ink);
    px(ctx, rightArmX + 2, torsoY - 4 + step2, 4, 4, pal.gold);
    px(ctx, rightArmX + 3, torsoY - 3 + step2, 2, 2, pal.goldHi);
  } else if (isWorking && (stage === 'dispatch' || stage === 'spec' || role === 'dispatcher' || role === 'commander' || agent.room === 'exec_suite')) {
    framedRect(ctx, leftArmX, torsoY + 1, armW, 5, pal.botBody, pal.ink);
    framedRect(ctx, rightArmX, torsoY + step2, armW, 5, pal.botBody, pal.ink);
    px(ctx, rightArmX + 2, torsoY - 1 + step2, 3, 1, pal.gold);
  } else {
    framedRect(ctx, leftArmX, torsoY + 1, armW, 4, pal.botBody, pal.ink);
    framedRect(ctx, rightArmX, torsoY + 1, armW, 4, pal.botBody, pal.ink);
  }

  const bootY = torsoY + torsoH;
  px(ctx, x + 4, bootY, compact ? 2 : 3, 3, pal.ink);
  px(ctx, x + (compact ? 8 : 9), bootY, compact ? 2 : 3, 3, pal.ink);

  ctx.restore();

  if (isPaused) {
    const bx = x + Math.floor(agent.w / 2) - 4;
    const by = y - 6;
    framedRect(ctx, bx, by, 9, 7, pal.gold, pal.ink);
    px(ctx, bx + 2, by + 2, 2, 3, pal.ink);
    px(ctx, bx + 5, by + 2, 2, 3, pal.ink);
  }

  if (isHovered) drawHoverReticle(ctx, agent, pal, frame);
}

function drawShelfReticle(ctx, shelf, pal, frame, isSelected) {
  const pad = isSelected ? 1 : (frame % 6 < 3 ? 1 : 2);
  const rc = isSelected ? pal.goldHi : pal.gold;
  const rx0 = Math.max(0, shelf.x - pad);
  const ry0 = shelf.y - pad;
  const rx1 = Math.min(STAGE_W - 2, shelf.x + shelf.w + pad - 1);
  const ry1 = Math.min(131, shelf.y + shelf.h + pad - 1);
  px(ctx, rx0, ry0, 5, 2, rc);
  px(ctx, rx0, ry0, 2, 5, rc);
  px(ctx, rx1 - 4, ry0, 5, 2, rc);
  px(ctx, rx1 - 1, ry0, 2, 5, rc);
  px(ctx, rx0, ry1 - 1, 5, 2, rc);
  px(ctx, rx0, ry1 - 4, 2, 5, rc);
  px(ctx, rx1 - 4, ry1 - 1, 5, 2, rc);
  px(ctx, rx1 - 1, ry1 - 4, 2, 5, rc);
}

function drawStagingShelves(ctx, shelves, pal, frame, hoveredShelfIndex, selectedShelfIndex, shelfFlash = null) {
  if (!Array.isArray(shelves)) return;
  for (const shelf of shelves) {
    const { x, y, w, h, index } = shelf;
    const accentIdx = shelf.accentIndex ?? (shelf.targetBay % pal.bayAccents.length);
    const accent = palBayColor(pal, 'bayAccents', accentIdx);
    const accentHi = palBayColor(pal, 'bayHis', accentIdx);
    const accentSoft = palBayColor(pal, 'baySofts', accentIdx);
    const flashTtl = Array.isArray(shelfFlash) ? (shelfFlash[index] || 0) : 0;
    const isFlashing = flashTtl > 0 && flashTtl % 2 === 0;

    px(ctx, x + 2, y + 3, w - 4, h - 7, isFlashing ? accentSoft : pal.shelfBack);
    px(ctx, x + 1, y + h - 1, w - 2, 2, pal.shadow);
    px(ctx, x, y + 2, 2, h - 2, pal.ink);
    px(ctx, x + 1, y + 3, 1, h - 4, isFlashing ? pal.goldHi : pal.shelfFrameHi);
    px(ctx, x + w - 2, y + 2, 2, h - 2, pal.ink);
    px(ctx, x + w - 2, y + 3, 1, h - 4, isFlashing ? pal.goldHi : pal.shelfFrame);

    framedRect(ctx, x, y, w, 4, isFlashing ? pal.goldHi : accent, pal.ink);
    px(ctx, x + 1, y + 1, 5, 1, isFlashing ? pal.paper : accentHi);
    if (flashTtl > 0) px(ctx, x + 1, y - 2, w - 2, 1, flashTtl % 2 === 0 ? pal.goldHi : pal.emeraldHi);
    if (shelf.overflow > 0) {
      px(ctx, x + w - 4, y + 1, 2, 2, pal.goldHi);
    } else if (shelf.readyCount > 0 && frame % 8 < 5) {
      px(ctx, x + w - 3, y + 1, 1, 1, pal.emeraldHi);
    }

    for (const py of [13, 25, 37]) {
      px(ctx, x + 1, y + py, w - 2, 3, pal.ink);
      px(ctx, x + 2, y + py, w - 4, 2, pal.shelfWood);
      px(ctx, x + 2, y + py + 1, w - 4, 1, pal.shelfWoodShade);
    }

    for (const crate of shelf.crates || []) {
      const cx = crate.x;
      const cy = crate.y;
      const fill = crate.paused ? pal.metalShade : crate.helmet.fill;
      const hi = crate.paused ? pal.metal : crate.helmet.hi;
      framedRect(ctx, cx, cy, crate.w, crate.h, fill, pal.ink);
      px(ctx, cx + 1, cy + 1, 3, 1, hi);
      if (crate.locked) {
        px(ctx, cx + 2, cy, 2, 1, pal.lockSteel);
        px(ctx, cx + 1, cy + 1, 4, 3, pal.ink);
        px(ctx, cx + 2, cy + 2, 2, 2, pal.lockGold);
      } else if (crate.ready && (frame + index * 3 + crate.tier) % 10 < 7) {
        px(ctx, cx + 4, cy + 1, 1, 1, pal.emeraldHi);
      }
    }

    const isSelected = selectedShelfIndex === index;
    const isHovered = hoveredShelfIndex === index;
    if (isSelected || isHovered) drawShelfReticle(ctx, shelf, pal, frame, isSelected);
  }
}

function drawGear(ctx, cx, cy, pal, step) {
  const phase = step % 2;
  px(ctx, cx - 4, cy - 4, 9, 9, pal.ink);
  px(ctx, cx - 3, cy - 3, 7, 7, pal.gear);
  px(ctx, cx - 2, cy - 2, 5, 5, pal.gearHi);
  if (phase === 0) {
    px(ctx, cx - 1, cy - 6, 3, 2, pal.ink);
    px(ctx, cx - 1, cy + 5, 3, 2, pal.ink);
    px(ctx, cx - 6, cy - 1, 2, 3, pal.ink);
    px(ctx, cx + 5, cy - 1, 2, 3, pal.ink);
    px(ctx, cx, cy - 5, 1, 1, pal.gearHi);
    px(ctx, cx, cy + 5, 1, 1, pal.gearHi);
    px(ctx, cx - 5, cy, 1, 1, pal.gearHi);
    px(ctx, cx + 5, cy, 1, 1, pal.gearHi);
  } else {
    px(ctx, cx - 5, cy - 5, 2, 2, pal.ink);
    px(ctx, cx + 4, cy - 5, 2, 2, pal.ink);
    px(ctx, cx - 5, cy + 4, 2, 2, pal.ink);
    px(ctx, cx + 4, cy + 4, 2, 2, pal.ink);
    px(ctx, cx - 4, cy - 4, 1, 1, pal.gearHi);
    px(ctx, cx + 4, cy - 4, 1, 1, pal.gearHi);
    px(ctx, cx - 4, cy + 4, 1, 1, pal.gearHi);
    px(ctx, cx + 4, cy + 4, 1, 1, pal.gearHi);
  }
  px(ctx, cx - 1, cy - 1, 3, 3, pal.ink);
  px(ctx, cx, cy, 1, 1, pal.gearHub);
}

function drawTransitCrate(ctx, crate, pal, frame, geom) {
  if ((crate.delayFrames || 0) > 0) return;
  const x = Math.round(crate.x - 8);
  const y = Math.round(crate.y);
  if (x < 0 || x > 464) return;

  if (y >= 118) px(ctx, x + 1, CRATE_BELT_Y + 12, 14, 2, pal.shadow);

  const helmet = crate.helmet || HELMET_SWATCHES_LIGHT[0];
  const terminalBay = geom ? geom.terminalBayIndex : (BAY_COUNT - 1);
  const isTerminal = crate.isTerminal != null ? Boolean(crate.isTerminal) : crate.toBay === terminalBay;
  const targetRoom = crate.toRoom || (geom && crate.toBay >= 0 ? geom.stages[crate.toBay]?.room : null);

  if (crate.rework) {
    framedRect(ctx, x, y, 16, 12, pal.reworkSoft, pal.ink);
    px(ctx, x + 1, y + 1, 14, 3, helmet.fill);
    px(ctx, x + 2, y + 1, 5, 1, helmet.hi);
    px(ctx, x + 5, y + 6, 6, 1, pal.rework);
    px(ctx, x + 4, y + 7, 2, 1, pal.rework);
    px(ctx, x + 5, y + 8, 2, 1, pal.rework);
    px(ctx, x + 10, y + 7, 2, 3, pal.rework);
    px(ctx, x + 6, y + 9, 5, 1, pal.rework);
    return;
  }

  if (crate.toBay === -1 && crate.toShelf != null) {
    framedRect(ctx, x, y, 16, 12, pal.shelfWood, pal.ink);
    px(ctx, x + 1, y + 1, 14, 3, helmet.fill);
    px(ctx, x + 2, y + 1, 6, 1, helmet.hi);
    px(ctx, x + 1, y + 9, 14, 2, pal.shelfWoodShade);
    px(ctx, x + 6, y + 5, 4, 3, pal.gold);
    px(ctx, x + 7, y + 6, 2, 1, pal.goldHi);
    return;
  }

  if (isTerminal) {
    framedRect(ctx, x, y, 16, 12, pal.baySofts[4], pal.ink);
    px(ctx, x + 1, y + 1, 14, 3, helmet.fill);
    px(ctx, x + 2, y + 1, 6, 1, helmet.hi);
    px(ctx, x + 7, y + 4, 2, 7, pal.gold);
    px(ctx, x + 6, y + 6, 4, 4, frame % 4 < 2 ? pal.goldHi : pal.emeraldHi);
    return;
  }

  if (crate.toStage === 'spec' || targetRoom === 'exec_suite') {
    framedRect(ctx, x, y, 16, 12, pal.baySofts[0], pal.ink);
    px(ctx, x + 1, y + 1, 14, 3, helmet.fill);
    px(ctx, x + 2, y + 1, 5, 1, helmet.hi);
    px(ctx, x + 4, y + 6, 8, 1, pal.bayAccents[0]);
    px(ctx, x + 4, y + 8, 6, 1, pal.bayHis[0]);
    return;
  }

  if (crate.toStage === 'dev' || targetRoom === 'multi_desk') {
    framedRect(ctx, x, y, 16, 12, pal.crtScreen, pal.ink);
    px(ctx, x + 1, y + 1, 14, 3, helmet.fill);
    px(ctx, x + 2, y + 1, 5, 1, helmet.hi);
    px(ctx, x + 3, y + 6, 5, 1, pal.cyan);
    px(ctx, x + 3, y + 8, 8, 1, pal.gold);
    px(ctx, x + 3, y + 10, 5, 1, pal.emeraldHi);
    return;
  }

  if (crate.toStage === 'deploy') {
    framedRect(ctx, x, y, 16, 12, pal.baySofts[6] || pal.baySofts[2], pal.ink);
    px(ctx, x + 1, y + 1, 14, 3, helmet.fill);
    px(ctx, x + 2, y + 1, 5, 1, helmet.hi);
    px(ctx, x + 7, y + 5, 2, 5, pal.bayAccents[6] || pal.cyan);
    px(ctx, x + 5, y + 6, 6, 1, pal.ledAmber);
    px(ctx, x + 6, y + 5, 4, 1, pal.goldHi);
    return;
  }

  if (crate.toStage === 'test' || targetRoom === 'studio_lab') {
    framedRect(ctx, x, y, 16, 12, pal.baySofts[2], pal.ink);
    px(ctx, x + 1, y + 1, 14, 3, helmet.fill);
    px(ctx, x + 2, y + 1, 5, 1, helmet.hi);
    px(ctx, x + 4, y + 7, 1, 1, pal.emerald);
    px(ctx, x + 5, y + 8, 1, 1, pal.emerald);
    px(ctx, x + 6, y + 9, 1, 1, pal.emerald);
    px(ctx, x + 7, y + 8, 1, 1, pal.emerald);
    px(ctx, x + 8, y + 7, 1, 1, pal.emerald);
    px(ctx, x + 9, y + 6, 1, 1, pal.emerald);
    return;
  }

  framedRect(ctx, x, y, 16, 12, pal.baySofts[3], pal.ink);
  px(ctx, x + 1, y + 1, 14, 3, helmet.fill);
  px(ctx, x + 2, y + 1, 5, 1, helmet.hi);
  px(ctx, x + 7, y + 4, 2, 7, pal.bayAccents[3]);
  px(ctx, x + 6, y + 6, 4, 3, pal.gold);
  px(ctx, x + 7, y + 7, 2, 1, pal.goldHi);
}

function drawSparkGlints(ctx, list, pal) {
  for (const g of list || []) {
    const spread = Math.max(1, 5 - Math.floor(g.ttl / 2));
    px(ctx, g.x - spread, g.y - 2, 2, 2, g.color || pal.goldHi);
    px(ctx, g.x + spread, g.y - 2, 2, 2, pal.paper);
    px(ctx, g.x, g.y - spread - 2, 2, 2, pal.goldHi);
  }
}

function drawConveyorAndApron(ctx, pal, frame, state, geom) {
  const bayRects = geom.bayRects;
  const stages = geom.stages;

  px(ctx, 0, 152, STAGE_W, 24, pal.apron);
  for (let gx = 0; gx < STAGE_W; gx += 24) px(ctx, gx, 152, 1, 24, pal.apronLine);
  px(ctx, 0, 171, STAGE_W, 5, pal.floorB);
  px(ctx, 0, 171, STAGE_W, 1, pal.ink);

  for (let bi = 1; bi < bayRects.length; bi += 1) {
    const sx = bayRects[bi].x - 2;
    px(ctx, sx, 151, 5, 20, pal.ink);
    px(ctx, sx + 1, 152, 3, 18, pal.pillar);
    px(ctx, sx + 1, 152, 1, 18, pal.pillarHi);
  }

  px(ctx, 0, 132, STAGE_W, 2, pal.ink);
  px(ctx, 0, 133, STAGE_W, 1, pal.beltRail);
  px(ctx, 0, 134, STAGE_W, 14, pal.beltBody);

  const treadShift = ((state.beltOffset % 12) + 12) % 12;
  for (let tx = -12 + treadShift; tx < STAGE_W; tx += 12) {
    px(ctx, tx, 135, 3, 12, pal.beltTread);
    px(ctx, tx + 1, 136, 1, 10, pal.beltRail);
  }

  px(ctx, 0, 148, STAGE_W, 4, pal.ink);
  px(ctx, 0, 149, STAGE_W, 2, pal.beltRail);
  for (let rx = 14; rx < STAGE_W - 10; rx += 16) px(ctx, rx, 149, 1, 1, pal.metal);
  const motorColor = state.beltDir > 0
    ? pal.ledGreen
    : state.beltDir < 0
      ? (frame % 4 < 2 ? pal.rework : pal.goldHi)
      : pal.ledOff;
  px(ctx, 4, 149, 5, 2, motorColor);
  px(ctx, STAGE_W - 9, 149, 5, 2, motorColor);

  for (let i = 0; i < bayRects.length; i += 1) {
    const rect = bayRects[i];
    const accent = palBayColor(pal, 'bayAccents', stages[i]?.accentIndex ?? i);
    px(ctx, rect.x + 10, 173, Math.max(12, rect.w - 20), 2, accent);
  }

  const shaftX0 = Math.max(16, bayRects[0].cx - 10);
  const shaftX1 = Math.min(STAGE_W - 16, bayRects[bayRects.length - 1].cx + 8);
  px(ctx, shaftX0, 159, shaftX1 - shaftX0, 3, pal.ink);
  px(ctx, shaftX0, 160, shaftX1 - shaftX0, 1, pal.gearHi);

  const gearXs = [];
  for (const rect of bayRects) {
    if (rect.w >= 120) {
      gearXs.push(rect.x + Math.round(rect.w * 0.25));
      gearXs.push(rect.x + Math.round(rect.w * 0.75));
    } else {
      gearXs.push(rect.cx);
    }
  }
  gearXs.forEach((gx, idx) => {
    drawGear(ctx, gx, 160, pal, (state.gearStep + (idx % 2)) % 2);
  });

  for (const crate of state.transitCrates || []) {
    drawTransitCrate(ctx, crate, pal, frame, geom);
  }

  drawSparkGlints(ctx, state.finisherGhosts, pal);
  drawSparkGlints(ctx, state.pickupGlints, pal);

  for (const p of state.confetti) {
    px(ctx, p.x, p.y, p.size, p.size, p.color);
  }
}

function drawFactoryScene(ctx, data, layout, shelves, state, hoveredId, hoveredShelfIndex, selectedShelfIndex, isDark, nowMs, selectedProject = null) {
  const pal = isDark ? PALETTES.dark : PALETTES.light;
  const frame = state.frame;
  const geom = layout?.geometry || DEFAULT_GEOMETRY;
  const stageCount = geom.stageCount;
  const terminalBay = geom.terminalBayIndex;
  const shelfBays = new Set((shelves || []).map(s => s.targetBay));

  const bayHasActive = bi => Boolean(layout.bays[bi] && ((layout.bays[bi].total || 0) > 0 || (layout.bays[bi].liveOnlyCount || 0) > 0));
  const bayDescriptors = geom.stages.map((st, bi) => {
    const rect = geom.bayRects[bi];
    const bay = {
      index: bi,
      x: rect.x,
      w: rect.w,
      cx: rect.cx,
      key: st.key,
      label: st.label,
      room: st.room,
      staffing: st.staffing,
      accentIndex: st.accentIndex,
    };
    const bayAgent = layout.agents.find(a => a.bayIndex === bi && a.role !== 'project_bot');
    const hasCrateUnderScanner = (state.transitCrates || []).some(
      c => c.phase === 'rolling' && c.x >= rect.cx - 20 && c.x <= rect.cx + 20,
    );
    const hasCrateEnteringShip = (state.transitCrates || []).some(
      c => (c.isTerminal || c.toBay === terminalBay) && c.x >= rect.x + 18,
    );
    const bayState = {
      isDark,
      state,
      layout,
      nowMs,
      stageCount,
      isActive: bayHasActive(bi),
      hasAlert: Boolean(layout.bays[bi]?.hasAlert),
      queuedCount: bayAgent?.queuedCount || 0,
      shippedCount: data.shippedCount,
      desks: layout.desksByBay?.[bi] || (bi === 1 ? layout.bay1Desks : []),
      isTwoRow: Boolean(layout.twoRowByBay?.[bi]),
      hasCrateUnderScanner,
      hasCrateEnteringShip,
      hasLeftShelf: shelfBays.has(bi),
      hasRightShelf: bi + 1 < stageCount && shelfBays.has(bi + 1),
    };
    return { bay, bayState, renderer: roomRendererFor(st.room, st.key) };
  });

  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, STAGE_W, STAGE_H);

  // 1. Differentiated room interiors
  for (const { bay, bayState, renderer } of bayDescriptors) {
    renderer.drawArchitecture(ctx, pal, bay, frame, bayState);
  }

  // Ceiling girder, Bauhaus bay color stripes & structural columns
  px(ctx, 0, 0, STAGE_W, 3, pal.ceiling);
  px(ctx, 0, 2, STAGE_W, 1, pal.ink);
  for (let x = 6; x < STAGE_W; x += 16) px(ctx, x, 1, 1, 1, pal.ceilingHi);
  for (const { bay } of bayDescriptors) {
    px(ctx, bay.x + 1, 3, bay.w - 2, 2, palBayColor(pal, 'bayAccents', bay.accentIndex));
    px(ctx, bay.x + 1, 5, bay.w - 2, 1, pal.ink);
  }
  for (let bi = 1; bi < stageCount; bi += 1) {
    const cx = geom.bayRects[bi].x - 1;
    px(ctx, cx - 1, 0, 4, 132, pal.ink);
    px(ctx, cx, 1, 2, 130, pal.pillar);
    px(ctx, cx, 1, 1, 130, pal.pillarHi);
    for (let ry = 12; ry < 126; ry += 22) px(ctx, cx, ry, 2, 1, pal.ink);
  }
  px(ctx, 0, 0, 2, 132, pal.pillar);
  px(ctx, STAGE_W - 2, 0, 2, 132, pal.pillar);

  // 2. Back wall & rear workstation props
  for (const { bay, bayState, renderer } of bayDescriptors) {
    renderer.drawProps(ctx, pal, bay, frame, bayState);
  }

  // 3. Ceiling alert sirens
  for (const { bay, bayState } of bayDescriptors) {
    if (bayState.hasAlert) drawSirenBeacon(ctx, bay, pal, frame);
  }

  // 4. Back-row project bots + back-row elevated desks
  const backRowBots = layout.agents.filter(a => a.row === 0);
  for (const bot of backRowBots) {
    drawAgentBot(ctx, bot, pal, frame, state, hoveredId && bot.id === hoveredId);
  }
  for (const { bay, bayState, renderer } of bayDescriptors) {
    renderer.drawBackDesk(ctx, pal, bay, frame, bayState);
  }

  // 4b. Behind-bot furniture (e.g. Executive Chair)
  for (const { bay, bayState, renderer } of bayDescriptors) {
    renderer.drawBehindBot(ctx, pal, bay, frame, bayState);
  }

  // 5. Foreground-row bots
  const frontBots = layout.agents.filter(a => a.row !== 0);
  for (const bot of frontBots) {
    drawAgentBot(ctx, bot, pal, frame, state, hoveredId && bot.id === hoveredId);
  }

  // 6. Foreground desks & loading pallets
  for (const { bay, bayState, renderer } of bayDescriptors) {
    renderer.drawFrontDesk(ctx, pal, bay, frame, bayState);
  }

  // 6b. Physical 3-tier industrial staging shelves
  drawStagingShelves(ctx, shelves, pal, frame, hoveredShelfIndex, selectedShelfIndex, state.shelfFlash);

  // Selected/hovered reticles on top of desks
  const selectedAgent = selectedProject
    ? layout.agents.find(a => a.role === 'project_bot' && a.project === selectedProject)
    : null;
  if (selectedAgent) drawHoverReticle(ctx, selectedAgent, pal, frame);
  if (hoveredId) {
    const hoveredAgent = layout.agents.find(a => a.id === hoveredId);
    if (hoveredAgent && hoveredAgent !== selectedAgent) drawHoverReticle(ctx, hoveredAgent, pal, frame);
  }

  // 7. Conveyor belt, transit crates, glints, sprockets & confetti
  drawConveyorAndApron(ctx, pal, frame, state, geom);
}

// ---------------------------------------------------------------- Browser Stage Controller

function blueprintSignature(bp) {
  const geom = resolveGeometry(bp);
  return `${geom.id}:${geom.stages.map(s => `${s.key}/${s.room}/${s.staffing}/${s.weight ?? ''}`).join(',')}`;
}

export function createFactoryStage(canvas, options = {}) {
  const win = options.win || (typeof window !== 'undefined' ? window : null);
  const doc = options.doc || canvas?.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const ctx = canvas && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
  let activeBlueprint = options.blueprint || DEFAULT_SOFTWARE_BLUEPRINT;
  let activeBpSig = blueprintSignature(activeBlueprint);
  const state = options.initialState || createInitialState(activeBlueprint);

  let data = {
    activeItems: [],
    allTasks: [],
    projects: [],
    allProjects: null,
    activeWorkers: [],
    excludeProjects: null,
    strictProjects: false,
    queueCount: 0,
    shippedCount: 0,
    blueprint: activeBlueprint,
    dispatcherActive: false,
    dispatcherLabel: t('studio.dispatcher_default'),
    dispatcherStatus: null,
    senseData: null,
  };
  let hoveredId = null;
  let hoveredShelfIndex = null;
  let selectedShelfIndex = options.selectedShelfIndex ?? null;
  let selectedProject = options.selectedProject ?? null;
  let rafId = null;
  let lastStepMs = 0;
  let destroyed = false;
  let lastTransitSignature = '';

  const isDarkTheme = () => Boolean(doc?.documentElement?.dataset?.theme === 'bauhaus-dark');
  const isReducedMotion = () => {
    try {
      return Boolean(win && typeof win.matchMedia === 'function' && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch {
      return false;
    }
  };

  let layout = computeStageLayout([], { isDark: isDarkTheme(), blueprint: activeBlueprint });
  let shelves = computeShelfLayout([], [], { isDark: isDarkTheme(), layout, blueprint: activeBlueprint });

  function notifyTransitOverlay() {
    if (typeof options.onTransitUpdate !== 'function') return;
    const crates = (state.transitCrates || []).filter(c => !(c.delayFrames > 0));
    const sig = crates.length === 0
      ? `0:${state.beltDir}`
      : `${state.beltDir}|` + crates.map(c => `${c.id}:${c.phase}:${Math.round(c.x)}:${Math.round(c.y)}`).join(',');
    if (sig === lastTransitSignature) return;
    lastTransitSignature = sig;
    options.onTransitUpdate(crates, state.beltDir);
  }

  function renderFrame(nowMs = Date.now()) {
    if (destroyed) return;
    if (ctx) {
      if (canvas.width !== STAGE_W) canvas.width = STAGE_W;
      if (canvas.height !== STAGE_H) canvas.height = STAGE_H;
      drawFactoryScene(ctx, data, layout, shelves, state, hoveredId, hoveredShelfIndex, selectedShelfIndex, isDarkTheme(), nowMs, selectedProject);
    }
    notifyTransitOverlay();
  }

  function loop(ts) {
    if (destroyed) return;
    if (doc?.hidden || isReducedMotion()) {
      rafId = null;
      return;
    }
    if (!lastStepMs || ts - lastStepMs >= FPS_INTERVAL_MS) {
      lastStepMs = ts;
      const ev = stepState(state, { geometry: layout.geometry });
      if (typeof options.onSoundEvent === 'function' && ev) {
        if (ev.shipped && ev.shipped.length > 0) options.onSoundEvent('ship');
        else if (ev.pickedUp && ev.pickedUp.length > 0) options.onSoundEvent('pickup');
      }
      renderFrame(Date.now());
    }
    if (win && typeof win.requestAnimationFrame === 'function') {
      rafId = win.requestAnimationFrame(loop);
    }
  }

  function startLoop() {
    if (destroyed || !ctx || rafId != null) return;
    if (isReducedMotion() || doc?.hidden) {
      renderFrame(Date.now());
      return;
    }
    if (win && typeof win.requestAnimationFrame === 'function') {
      lastStepMs = 0;
      rafId = win.requestAnimationFrame(loop);
    }
  }

  function stopLoop() {
    if (rafId != null && win && typeof win.cancelAnimationFrame === 'function') {
      win.cancelAnimationFrame(rafId);
    }
    rafId = null;
  }

  function toLogicalCoords(event) {
    if (!canvas || typeof canvas.getBoundingClientRect !== 'function') return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      x: ((event.clientX - rect.left) / rect.width) * STAGE_W,
      y: ((event.clientY - rect.top) / rect.height) * STAGE_H,
    };
  }

  function handleMouseMove(e) {
    const pt = toLogicalCoords(e);
    if (!pt) return;
    const shelfHit = hitTestShelves(shelves, pt.x, pt.y);
    const agentHit = shelfHit ? null : hitTestAgents(layout, pt.x, pt.y);
    const nextShelf = shelfHit ? shelfHit.index : null;
    const nextId = agentHit ? agentHit.id : null;
    if (canvas) canvas.style.cursor = (shelfHit || agentHit) ? 'pointer' : 'default';
    let changed = false;
    if (nextShelf !== hoveredShelfIndex) {
      hoveredShelfIndex = nextShelf;
      changed = true;
      if (options.onHoverShelf) options.onHoverShelf(shelfHit);
    }
    if (nextId !== hoveredId) {
      hoveredId = nextId;
      changed = true;
      if (options.onHoverAgent) options.onHoverAgent(agentHit);
    }
    if (changed) renderFrame(Date.now());
  }

  function handleMouseLeave() {
    if (canvas) canvas.style.cursor = 'default';
    let changed = false;
    if (hoveredShelfIndex !== null) {
      hoveredShelfIndex = null;
      changed = true;
      if (options.onHoverShelf) options.onHoverShelf(null);
    }
    if (hoveredId !== null) {
      hoveredId = null;
      changed = true;
      if (options.onHoverAgent) options.onHoverAgent(null);
    }
    if (changed) renderFrame(Date.now());
  }

  function handleClick(e) {
    const pt = toLogicalCoords(e);
    if (!pt) return;
    const shelfHit = hitTestShelves(shelves, pt.x, pt.y);
    if (shelfHit) {
      if (options.onClickShelf) options.onClickShelf(shelfHit);
      return;
    }
    const hit = hitTestAgents(layout, pt.x, pt.y);
    if (hit && options.onClickAgent) {
      options.onClickAgent(hit);
    } else if (!hit && options.onClickEmpty) {
      options.onClickEmpty();
    }
  }

  function handleVisibilityChange() {
    if (destroyed) return;
    if (doc?.hidden) stopLoop();
    else startLoop();
  }

  let themeObserver = null;
  if (canvas && typeof canvas.addEventListener === 'function') {
    canvas.addEventListener('mousemove', handleMouseMove);
    canvas.addEventListener('mouseleave', handleMouseLeave);
    canvas.addEventListener('click', handleClick);
  }
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', handleVisibilityChange);
  }
  if (doc?.documentElement && typeof MutationObserver !== 'undefined') {
    themeObserver = new MutationObserver(() => {
      if (destroyed) return;
      const dark = isDarkTheme();
      layout = computeStageLayout(data.activeItems, {
        isDark: dark,
        projects: data.projects,
        allTasks: data.allTasks,
        activeWorkers: data.activeWorkers,
        excludeProjects: data.excludeProjects,
        strictProjects: data.strictProjects,
        blueprint: activeBlueprint,
        dispatcherActive: data.dispatcherActive,
        dispatcherLabel: data.dispatcherLabel,
        dispatcherStatus: data.dispatcherStatus,
        senseData: data.senseData,
      });
      shelves = computeShelfLayout(data.allTasks, data.activeItems, {
        isDark: dark,
        projects: data.projects,
        allProjects: data.allProjects,
        layout,
        blueprint: activeBlueprint,
        splitEpicMap: data.splitEpicMap,
      });
      renderFrame(Date.now());
    });
    themeObserver.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  function resetHistory() {
    const geom = resolveGeometry(activeBlueprint);
    state.hydrated = false;
    state.prevTaskMap = new Map();
    state.transitCrates = [];
    state.finisherGhosts = [];
    state.pickupGlints = [];
    state.confetti = [];
    state.beltDir = 0;
    state.shipFlash = 0;
    state.shipCheer = 0;
    state.commanderDispatchTimer = 0;
    state.shelfFlash = Array.from({ length: geom.shelves.length }, () => 0);
    lastTransitSignature = '';
    notifyTransitOverlay();
  }

  function update(nextData = {}) {
    const dark = isDarkTheme();
    const hadAlert = layout.bays.some(b => b.hasAlert);
    const nextBp = nextData.blueprint || activeBlueprint;
    const nextSig = blueprintSignature(nextBp);
    if (nextSig !== activeBpSig) {
      activeBlueprint = nextBp;
      activeBpSig = nextSig;
      resetHistory();
    }
    const wasHydrated = state.hydrated;
    data = {
      activeItems: Array.isArray(nextData.activeItems) ? nextData.activeItems : [],
      allTasks: Array.isArray(nextData.allTasks) ? nextData.allTasks : [],
      projects: Array.isArray(nextData.projects) ? nextData.projects : [],
      allProjects: Array.isArray(nextData.allProjects) ? nextData.allProjects : null,
      activeWorkers: Array.isArray(nextData.activeWorkers) ? nextData.activeWorkers : [],
      excludeProjects: nextData.excludeProjects || null,
      strictProjects: Boolean(nextData.strictProjects),
      queueCount: Number(nextData.queueCount) || 0,
      shippedCount: Number(nextData.shippedCount) || 0,
      blueprint: activeBlueprint,
      splitEpicMap: nextData.splitEpicMap || null,
      dispatcherActive: Boolean(nextData.dispatcherActive),
      dispatcherLabel: (nextData.dispatcherLabel && !(getLang() === 'en' && nextData.dispatcherLabel === '總指揮'))
        ? nextData.dispatcherLabel
        : t('studio.dispatcher_default'),
      dispatcherStatus: nextData.dispatcherStatus || null,
      senseData: nextData.senseData || null,
    };
    layout = computeStageLayout(data.activeItems, {
      isDark: dark,
      projects: data.projects,
      allTasks: data.allTasks,
      activeWorkers: data.activeWorkers,
      excludeProjects: data.excludeProjects,
      strictProjects: data.strictProjects,
      blueprint: activeBlueprint,
      dispatcherActive: data.dispatcherActive,
      dispatcherLabel: data.dispatcherLabel,
      dispatcherStatus: data.dispatcherStatus,
      senseData: data.senseData,
    });
    shelves = computeShelfLayout(data.allTasks, data.activeItems, {
      isDark: dark,
      projects: data.projects,
      allProjects: data.allProjects,
      layout,
      blueprint: activeBlueprint,
      splitEpicMap: data.splitEpicMap,
    });

    const diff = diffTaskTransitions(
      state.prevTaskMap,
      data.activeItems,
      data.allTasks,
      layout,
      { isDark: dark, hydrated: state.hydrated, nextCrateSeq: state.nextCrateSeq, shelves, blueprint: activeBlueprint, splitEpicMap: data.splitEpicMap },
    );
    state.prevTaskMap = diff.nextMap;
    state.nextCrateSeq = diff.nextCrateSeq;
    state.hydrated = true;

    let pendingTransitions = diff.transitions;
    let dispatchCount = diff.commanderDispatchCount || 0;

    if (!wasHydrated && !isReducedMotion() && Array.isArray(nextData.events) && nextData.events.length > 0) {
      const catchup = computeRecentCatchupTransitions(nextData.events, data.allTasks, layout, {
        isDark: dark,
        nowSec: nextData.nowSec,
        shelves,
        storage: nextData.catchupStorage,
        nextCrateSeq: state.nextCrateSeq,
        blueprint: activeBlueprint,
      });
      state.nextCrateSeq = catchup.nextCrateSeq;
      if (catchup.transitions.length > 0) {
        pendingTransitions = catchup.transitions;
        dispatchCount += catchup.commanderDispatchCount || 0;
      }
    }

    if (pendingTransitions.length > 0 && !isReducedMotion()) {
      for (const tr of pendingTransitions) {
        state.transitCrates = state.transitCrates.filter(c => c.taskId !== tr.taskId);
        state.transitCrates.push(tr);
      }
      state.finisherGhosts.push(...diff.finisherGhosts);
      if (dispatchCount > 0) {
        const waveFrames = 18 + Math.max(0, dispatchCount - 1) * COMMANDER_STAGGER_FRAMES;
        state.commanderDispatchTimer = Math.max(state.commanderDispatchTimer || 0, waveFrames);
      }
      if (typeof options.onSoundEvent === 'function') options.onSoundEvent('drop');
    }

    const nowAlert = layout.bays.some(b => b.hasAlert);
    if (wasHydrated && !hadAlert && nowAlert && typeof options.onSoundEvent === 'function') {
      options.onSoundEvent('alert');
    }

    if (hoveredId && !layout.agents.some(a => a.id === hoveredId)) hoveredId = null;
    renderFrame(Date.now());
    startLoop();
    return layout;
  }

  function setHoveredId(id) {
    const next = id ? String(id) : null;
    if (next === hoveredId) return;
    hoveredId = next;
    renderFrame(Date.now());
  }

  function setHoveredShelf(idx) {
    const next = idx == null ? null : Number(idx);
    if (next === hoveredShelfIndex) return;
    hoveredShelfIndex = next;
    renderFrame(Date.now());
  }

  function setSelectedShelf(idx) {
    const next = idx == null ? null : Number(idx);
    if (next === selectedShelfIndex) return;
    selectedShelfIndex = next;
    renderFrame(Date.now());
  }

  function setSelectedProject(proj) {
    const next = proj ? String(proj) : null;
    if (next === selectedProject) return;
    selectedProject = next;
    renderFrame(Date.now());
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    stopLoop();
    if (canvas && typeof canvas.removeEventListener === 'function') {
      canvas.removeEventListener('mousemove', handleMouseMove);
      canvas.removeEventListener('mouseleave', handleMouseLeave);
      canvas.removeEventListener('click', handleClick);
    }
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('visibilitychange', handleVisibilityChange);
    }
    if (themeObserver) {
      themeObserver.disconnect();
      themeObserver = null;
    }
  }

  return {
    update,
    resetHistory,
    setHoveredId,
    setHoveredShelf,
    setSelectedShelf,
    setSelectedProject,
    renderFrame,
    destroy,
    getLayout: () => layout,
    getShelves: () => shelves,
    getState: () => state,
    getGeometry: () => layout.geometry,
    getAgentHotspots: () => layout.agents.map(a => ({ ...a })),
  };
}
