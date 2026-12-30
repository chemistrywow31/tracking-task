// 8-Bit Live Studio View (Bauhaus Pixel Factory Floor): panoramic 480x176 pixel-art diorama,
// org-true staffing (1 Commander, N per-project resident bots, 1 Chief Architect, 1 Shipper),
// real event-driven conveyor handoffs, crisp Retina CJK overlays, and live scripted demo cycle.
// Built strictly with DOM nodes and textContent; zero external URLs, zero Unicode So symbols.

import { formatDurationZh, formatRelativeZh } from './dashboard.js';
import {
  formatDuration,
  formatRelative,
  getLang,
  localizeBuiltinPipeline,
  onLangChange,
  prCiLabel,
  priorityLabel,
  stageLabel as i18nStageLabel,
  stallReasonLabel,
  t as tr,
} from './i18n.js';
import {
  BAYS,
  SHELVES,
  STAGE_W,
  STAGE_H,
  DEV_FLOOR_SIZE,
  CATCHUP_STORAGE_KEY,
  DEFAULT_SOFTWARE_BLUEPRINT,
  STUDIO_DEFAULT_SOFTWARE_BLUEPRINT,
  BUILTIN_BLUEPRINTS,
  computePipelineGeometry,
  isDispatcherSignalActive,
  bayIndexForStage,
  classifyShelfForTask,
  inferWorkerStage,
  computeStageLayout,
  computeShelfLayout,
  buildSplitEpicMap,
  isSplitEpicContainer,
  computeRecentCatchupTransitions,
  groupActiveWorkersByProject,
  findLentWorkers,
  projectHelmetColor,
  createFactoryStage,
} from './studio-scene.js';

export {
  DEV_FLOOR_SIZE,
  CATCHUP_STORAGE_KEY,
  STUDIO_DEFAULT_SOFTWARE_BLUEPRINT,
  isDispatcherSignalActive,
  inferWorkerStage,
  computeRecentCatchupTransitions,
  buildSplitEpicMap,
};

const ROOM_SCENE_KIND = Object.freeze({
  exec_suite: 'spec',
  multi_desk: 'dev',
  studio_lab: 'test',
  review_gallery: 'review',
  publish_gate: 'idle',
});
const VALID_PIPE_ROOMS = Object.freeze(['exec_suite', 'multi_desk', 'studio_lab', 'review_gallery', 'publish_gate']);
const VALID_PIPE_STAFFING = Object.freeze(['singleton', 'per_project', 'terminal']);
const VALID_PIPE_STATE_HINTS = Object.freeze(['running', 'review', 'closed']);
const PIPE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const PIPE_STAGE_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,24}$/;
const PIPE_RESERVED_IDS = new Set([
  'all', 'none', 'null', 'new', 'api', 'static', 'undefined',
  'default', 'custom', 'builtin', 'system',
]);
const ROOM_LABELS_ZH = Object.freeze({
  exec_suite: '總控室',
  multi_desk: '多專案工位',
  studio_lab: '製作測試站',
  review_gallery: '評審檢閱館',
  publish_gate: '交付發布口',
});
const STAFFING_LABELS_ZH = Object.freeze({
  singleton: '單例專責',
  per_project: '多專案員工',
  terminal: '終點交付',
});
const STATE_HINT_LABELS_ZH = Object.freeze({
  running: '進行中',
  review: '待審查',
  closed: '已結案',
});

const SVG_NS = 'http://www.w3.org/2000/svg';
const DEMO_STEP_INTERVAL_MS = 4500;
export const DEMO_STEP_COUNT = 8;
export const SFX_STORAGE_KEY = 'tt.studio.sfx.v1';
export const NON_DEV_LINE_PROJECTS = new Set(['ops', 'sre']);
export const RECENT_CLOSED_WINDOW_SEC = 30 * 86400;

// ---------------------------------------------------------------- Opt-In Pure WebAudio 8-Bit SFX (DEFAULT OFF)

let sharedAudioCtx = null;

export function loadSfxPref(storage) {
  try {
    const store = storage || (typeof window !== 'undefined' ? window.localStorage : null);
    return store?.getItem?.(SFX_STORAGE_KEY) === 'on';
  } catch {
    return false;
  }
}

export function saveSfxPref(enabled, storage) {
  try {
    const store = storage || (typeof window !== 'undefined' ? window.localStorage : null);
    store?.setItem?.(SFX_STORAGE_KEY, enabled ? 'on' : 'off');
  } catch {
    // ignore storage errors in private/headless contexts
  }
}

export function playStudioSfx(kind, enabled = false, win = null) {
  if (!enabled) return false;
  try {
    const host = win || (typeof window !== 'undefined' ? window : null);
    const Ctor = host && (host.AudioContext || host.webkitAudioContext);
    if (!Ctor) return false;
    if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
      sharedAudioCtx = new Ctor();
    }
    if (sharedAudioCtx.state === 'suspended' && typeof sharedAudioCtx.resume === 'function') {
      sharedAudioCtx.resume().catch(() => {});
    }
    const seqs = {
      drop: [[440, 0.045, 0.035], [330, 0.055, 0.035]],
      pickup: [[523.25, 0.045, 0.035], [659.25, 0.055, 0.04]],
      ship: [[523.25, 0.06, 0.045], [659.25, 0.06, 0.045], [783.99, 0.11, 0.05]],
      alert: [[392, 0.08, 0.04], [311.13, 0.10, 0.04]],
    };
    const notes = seqs[kind] || seqs.pickup;
    let t = sharedAudioCtx.currentTime;
    for (const [freq, dur, vol] of notes) {
      const osc = sharedAudioCtx.createOscillator();
      const gain = sharedAudioCtx.createGain();
      osc.type = 'square';
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(vol, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + dur);
      osc.connect(gain);
      gain.connect(sharedAudioCtx.destination);
      osc.start(t);
      osc.stop(t + dur + 0.01);
      t += dur + 0.012;
    }
    return true;
  } catch {
    return false;
  }
}

const REVIEW_RE = /審查|審核|架構審|獨立審|code\s*review|\breview\b|終審/i;
const DEPLOY_RE = /部署|上線|發布|維運|重啟|巡檢|事故|憑證|\bsre\b|\bdeploy\b|\brelease\b|\brollout\b|\bops\b/i;
const TEST_RE = /測試|實測|驗證(?!策略|計畫|條件|標準|邊界)|驗收(?!條件|標準|邊界)|煙霧|截圖|回歸|\bci\b|pytest|vitest|unittest|smoke|\be2e\b/i;
const SPEC_RE = /規劃|規格|調研|設計|拆刀|盤點|藍圖|\bspec\b|\bplan\b/i;
const DEV_RE = /開發|實作|修復|重構|編碼|切版|實裝|\bimplement\b|\bbuild\b|\bcode\b|\bfix\b/i;

export const STALL_REASON_ZH = Object.freeze({
  no_active_worker: '無活躍 Worker',
  ci_failed: 'CI 失敗',
  merge_conflict: '合併衝突',
  starved_project_idle: '專案閒置待開工',
  backlog_aging: '排隊已久',
});

export const STAGE_META = Object.freeze({
  dispatch: { key: 'dispatch', filter: 'dispatch', label: '派工中', short: '派工', stepIndex: 0, active: true },
  dev: { key: 'dev', filter: 'dev', label: '開發中', short: '開發', stepIndex: 1, active: true },
  test: { key: 'test', filter: 'test', label: '測試中', short: '測試', stepIndex: 2, active: true },
  review: { key: 'review', filter: 'review', label: '審查中', short: '審查', stepIndex: 3, active: true },
  deploy: { key: 'deploy', filter: 'deploy', label: 'SRE 部署中', short: '部署', stepIndex: 4, active: true },
  spec: { key: 'spec', filter: 'spec', label: '規劃中', short: '規劃', stepIndex: 0, active: true },
  alert: { key: 'alert', filter: 'alert', label: '警示', short: '警示', stepIndex: 1, active: true, alert: true },
  decision: { key: 'decision', filter: 'alert', label: '待決定', short: '待決定', stepIndex: 1, active: true, alert: true },
  blocked: { key: 'blocked', filter: 'alert', label: '受阻', short: '受阻', stepIndex: 1, active: true, alert: true },
  paused: { key: 'paused', filter: 'queue', label: '已暫停', short: '暫停', stepIndex: 1, active: false },
  queue: { key: 'queue', filter: 'queue', label: '待命中', short: '待命', stepIndex: 0, active: false },
  done: { key: 'done', filter: 'done', label: '已交付', short: '交付', stepIndex: 5, active: false },
});

export const SUMMARY_STAGES = Object.freeze([
  { id: 'dev', label: '開發中', sub: '編碼與實作' },
  { id: 'test', label: '測試中', sub: '驗證與實測' },
  { id: 'review', label: '審查中', sub: '審核與把關' },
  { id: 'deploy', label: '部署中', sub: 'SRE 部署與上線' },
  { id: 'spec', label: '規劃中', sub: '規格與拆刀' },
  { id: 'alert', label: '警示／受阻', sub: '卡住與需介入' },
]);

export const SUMMARY_STAGES_7 = Object.freeze([
  { id: 'dispatch', label: '派工中', sub: '總指揮分流派工', accentIndex: 7 },
  ...SUMMARY_STAGES,
]);

const PIPE_STEPS = Object.freeze(['規劃', '開發', '測試', '審查', '部署', '交付']);
const PIPE_STEPS_FAST = Object.freeze(['規劃', '開發', '測試', '交付']);
const PIPE_STEPS_7 = Object.freeze(['派工', '規劃', '開發', '測試', '審查', '部署', '交付']);
const PIPE_STEPS_FAST_7 = Object.freeze(['派工', '規劃', '開發', '測試', '交付']);
const VALID_COMPLEXITIES = new Set(['C0', 'C1', 'C2', 'C3']);
const COMPLEXITY_TITLES = Object.freeze({
  C0: 'C0 微小改動（精簡直出，過 CI 免獨立審）',
  C1: 'C1 小型改動（精簡流程，過 CI 可直出）',
  C2: 'C2 中型任務（標準流程，需獨立審查）',
  C3: 'C3 高危核心（嚴格流程，需獨立審＋架構師終審）',
});
const QUEUE_STATE_LABELS = Object.freeze({
  ready: '可派工',
  waiting: '等待前置',
  draft: '草稿',
});

const DEMO_STEP_CAPTIONS = Object.freeze([
  '全廠六區編制就位（1 總指揮 · 5 專案機器人 · 1 總架構師 · 1 SRE 部署 · 1 交付員）',
  'alpha 完成編碼 → 放上輸送帶交由測試台接手',
  'tt 通過審查 → 交棒 05 SRE 部署上線，同時 gamma 送審、sre 巡檢交付',
  'tt 完成 SRE 部署與健康檢查 → 封箱送入 06 出貨口並觸發交付慶祝',
  '總指揮完成 delta 拆刀 → 派送藍圖箱給 delta 專案機器人',
  '總架構師退回 gamma（輸送帶反轉重做），同時待部署貨架派單進入 05 SRE 部署',
  '待命佇列派工 tt 至規劃室，同時 alpha 完成測試送審',
  'alpha 通過審查直出交付、SRE 任務完成上線 → 本輪六站產線全數交付',
]);

const CONTENT_DEMO_CAPTIONS = Object.freeze([
  '影音工作坊全員就位（選題調研 · 腳本撰寫 · 剪輯後製 · 校稿終審 · 上架發布）',
  'vlog 完成選題調研 → 放上輸送帶交由腳本撰寫線開稿',
  'podcast 初稿定案送入剪輯後製，同時 docs 通過終審上架發布！',
  'shorts 完成剪輯配音 → 送往校稿終審把關',
  'vlog 腳本撰寫完成 → 輸送帶送往剪輯後製工作台',
  'podcast 後製調整退回腳本微調（輸送帶反轉），同時待選題貨架啟動 docs 新企劃',
  'shorts 通過終審上架發布，同時 vlog 後製完成送交校稿終審',
  'vlog 通過終審 → 封箱送入上架發布口完成本輪內容交付！',
]);

const OPS_DEMO_CAPTIONS = Object.freeze([
  '輕量營運作業流就位（收件分派 · 專案執行 · 完成歸檔）',
  'support 完成收件分派 → 送往專案執行工位處理',
  'billing 完成月結對帳作業 → 送入完成歸檔口並觸發慶祝',
  '待收件貨架派單 vendor 進收件分派台評估',
  'support 處理完成 → 送入完成歸檔口結案',
  'vendor 送往專案執行，同時 admin 需補充資訊退回收件台（輸送帶反轉）',
  'admin 補件完成重回執行工位，同時待執行貨架啟動 support 新工單',
  'vendor 執行完畢 → 送入完成歸檔口完成本輪作業流！',
]);

const roomLabel = (rk) => {
  const key = `studio.room.${rk}`;
  return ROOM_LABELS_ZH[rk] ? tr(key) : rk;
};
const staffingLabel = (sk) => {
  const key = `studio.staffing.${sk}`;
  return STAFFING_LABELS_ZH[sk] ? tr(key) : sk;
};
const stateHintLabel = (hk) => {
  const key = `studio.hint.${hk}`;
  return STATE_HINT_LABELS_ZH[hk] ? tr(key) : hk;
};
const studioStageMeta = (key) => {
  const base = STAGE_META[key] || STAGE_META.dev;
  const k = base.key;
  return {
    ...base,
    label: tr(`studio.stage_meta.${k}.label`),
    short: tr(`studio.stage_meta.${k}.short`),
  };
};
const studioSummaryStages = (isSeven) => {
  const base = isSeven ? SUMMARY_STAGES_7 : SUMMARY_STAGES;
  return base.map((s) => ({
    ...s,
    label: s.id === 'alert' ? tr('studio.stage_meta.alert_filter') : tr(`studio.stage_meta.${s.id}.label`),
    sub: tr(`studio.stage_meta.${s.id}.sub`),
  }));
};
const studioPipeSteps = (fastTrack, isSeven) => {
  const keys = fastTrack
    ? (isSeven ? ['dispatch', 'spec', 'dev', 'test', 'done'] : ['spec', 'dev', 'test', 'done'])
    : (isSeven ? ['dispatch', 'spec', 'dev', 'test', 'review', 'deploy', 'done'] : ['spec', 'dev', 'test', 'review', 'deploy', 'done']);
  return keys.map((k) => i18nStageLabel(k));
};
const studioComplexityTitle = (tier) => (VALID_COMPLEXITIES.has(tier) ? tr(`studio.cx.${tier}`) : tier);
const studioQueueStateLabel = (st) => (
  Object.prototype.hasOwnProperty.call(QUEUE_STATE_LABELS, st)
    ? tr(`studio.queue_state.${st}`)
    : tr('studio.stage_meta.queue.short')
);
const studioCapsuleLabel = (st) => (
  Object.prototype.hasOwnProperty.call(TASK_STATE_CAPSULE_ZH, st)
    ? tr(`studio.capsule.${st}`)
    : st
);
const studioEventKindLabel = (kind) => {
  if (!kind) return '';
  if (kind === 'set-state') return tr('studio.ev.set_state');
  return Object.prototype.hasOwnProperty.call(EVENT_KIND_ZH, kind) ? tr(`studio.ev.${kind}`) : '';
};
const studioFormatDur = (sec) => (getLang() === 'en' ? formatDuration(sec) : formatDurationZh(sec));
const studioFormatRel = (ts, nowSec) => (getLang() === 'en' ? formatRelative(ts, nowSec) : formatRelativeZh(ts, nowSec));
const studioListJoin = (arr) => (arr || []).join(getLang() === 'en' ? ', ' : '、');

function getFallbackBlueprints() {
  return [
    BUILTIN_BLUEPRINTS['software-factory'],
    BUILTIN_BLUEPRINTS['content-studio'],
    BUILTIN_BLUEPRINTS['ops-desk'],
  ].map(localizeBuiltinPipeline);
}

function getAvailableBlueprints(uiState = {}) {
  const list = Array.isArray(uiState?.pipelines) && uiState.pipelines.length > 0
    ? uiState.pipelines
    : getFallbackBlueprints();
  return list
    .filter(bp => bp && bp.id && Array.isArray(bp.stages) && bp.stages.length >= 3)
    .map(localizeBuiltinPipeline);
}

function resolveActiveBlueprint(uiState = {}) {
  const list = getAvailableBlueprints(uiState);
  const wantId = String(uiState?.pipelineId || uiState?.defaultPipeline || 'software-factory').trim();
  return list.find(bp => bp.id === wantId) || list[0] || localizeBuiltinPipeline(BUILTIN_BLUEPRINTS['software-factory']);
}

export function resolveProjectPipelineId(project, projectBindings = {}, defaultId = 'software-factory', validIds = null) {
  const proj = String(project || '').trim();
  const fallback = String(defaultId || 'software-factory').trim() || 'software-factory';
  if (!proj || !projectBindings || typeof projectBindings !== 'object') return fallback;
  const bound = String(projectBindings[proj] || '').trim();
  if (!bound) return fallback;
  if (validIds instanceof Set && !validIds.has(bound)) return fallback;
  if (Array.isArray(validIds) && !validIds.includes(bound)) return fallback;
  return bound;
}

export function filterTasksForPipeline(tasks = [], pipelineId = 'software-factory', projectBindings = {}, validIds = null, defaultId = 'software-factory') {
  const targetId = String(pipelineId || defaultId || 'software-factory').trim() || 'software-factory';
  return (Array.isArray(tasks) ? tasks : []).filter(
    t => t && resolveProjectPipelineId(t.project, projectBindings, defaultId, validIds) === targetId,
  );
}

export function buildDemoTasksForBlueprint(blueprint = DEFAULT_SOFTWARE_BLUEPRINT, nowSec = Date.now() / 1000, stepIndex = 0) {
  const bp = (blueprint && Array.isArray(blueprint.stages) && blueprint.stages.length >= 3)
    ? blueprint
    : DEFAULT_SOFTWARE_BLUEPRINT;
  if (bp.id === 'software-factory') {
    return buildDemoTasks(nowSec, stepIndex);
  }
  const now = Math.floor(Number(nowSec) || Date.now() / 1000);
  const step = ((Math.floor(Number(stepIndex) || 0) % DEMO_STEP_COUNT) + DEMO_STEP_COUNT) % DEMO_STEP_COUNT;

  if (bp.id === 'content-studio') {
    const vlogStage = step >= 7 ? 'publish' : (step >= 6 ? 'approve' : (step >= 4 ? 'produce' : (step >= 1 ? 'draft' : 'research')));
    const vlogState = step >= 7 ? 'closed' : (step >= 6 ? 'review' : 'running');
    const podStage = step >= 5 ? 'draft' : (step >= 2 ? 'produce' : 'draft');
    const shortsStage = step >= 6 ? 'publish' : (step >= 3 ? 'approve' : 'produce');
    const shortsState = step >= 6 ? 'closed' : (step >= 3 ? 'review' : 'running');
    const docsStage = step >= 2 ? 'publish' : 'approve';
    const docsState = step >= 2 ? 'closed' : 'review';

    return [
      {
        id: 'demo-cs-1',
        project: 'vlog',
        title: '秋季京都咖啡館巡禮專題影片',
        state: vlogState,
        stage: vlogStage,
        priority: 0,
        segment: vlogStage === 'research' ? 'spec' : (vlogStage === 'approve' ? 'ship' : 'dev'),
        last_at: now - (step >= 1 ? 50 : 280),
        next_action: vlogState === 'closed'
          ? ''
          : vlogStage === 'approve'
            ? '校稿終審成片節奏與片尾字幕'
            : vlogStage === 'produce'
              ? '剪輯後製調色、配樂與封面縮圖'
              : vlogStage === 'draft'
                ? '腳本撰寫分鏡與旁白大綱'
                : '選題調研熱門路線與探店清單',
        last_action: vlogState === 'closed' ? '已通過終審並上架發布' : '產線順暢推進中',
        _demo: true,
      },
      {
        id: 'demo-cs-2',
        project: 'podcast',
        title: '第 42 集獨立創作者工具鏈深度對談',
        state: 'running',
        stage: podStage,
        priority: 1,
        segment: 'dev',
        last_at: now - (step >= 2 ? 95 : 220),
        next_action: step >= 5
          ? '依終審回饋補寫開場腳本轉場段'
          : step >= 2
            ? '剪輯後製降噪與章節時間軸標記'
            : '腳本撰寫訪綱與來賓提問順序',
        last_action: step >= 5 ? '後製節奏需微調，輸送帶已反轉送回腳本撰寫' : '已完成訪談錄音',
        _demo: true,
      },
      {
        id: 'demo-cs-3',
        project: 'shorts',
        title: '60 秒快剪開箱：桌面效率小物 TOP 3',
        state: shortsState,
        stage: shortsStage,
        priority: 1,
        segment: shortsStage === 'approve' || shortsStage === 'publish' ? 'ship' : 'dev',
        last_at: now - (step >= 3 ? 60 : 180),
        next_action: shortsState === 'closed'
          ? ''
          : shortsStage === 'approve'
            ? '校稿終審字幕排版與音量響度'
            : '剪輯後製節奏卡點與動態字幕',
        last_action: shortsState === 'closed' ? '已完成上架發布並同步多平台' : '素材整理完畢',
        _demo: true,
      },
      {
        id: 'demo-cs-4',
        project: 'docs',
        title: '新手入門 5 分鐘圖文教學特輯',
        state: docsState,
        stage: docsStage,
        priority: 1,
        segment: 'ship',
        last_at: now - (step >= 2 ? 35 : 410),
        next_action: docsState === 'closed' ? '' : '校稿終審截圖標註與步驟說明',
        last_action: docsState === 'closed' ? '已核准上架發布' : '後製截圖已完成',
        _demo: true,
      },
      {
        id: 'demo-cs-5',
        project: 'docs',
        title: '進階工作流模板實戰解析企劃',
        state: step >= 5 ? 'running' : 'ready',
        stage: 'research',
        priority: 2,
        segment: 'spec',
        last_at: now - (step >= 5 ? 30 : 1200),
        next_action: step >= 5 ? '選題調研讀者痛點與案例清單' : '待選題調研排程啟動',
        last_action: step >= 5 ? '已從待選題貨架領取開工' : '',
        _demo: true,
      },
      {
        id: 'demo-cs-q1',
        project: 'vlog',
        title: '冬季裝備打包清單腳本備案',
        state: 'ready',
        stage: 'draft',
        priority: 2,
        segment: 'dev',
        last_at: now - 1600,
        next_action: '腳本撰寫初稿待開工',
        last_action: '',
        _demo: true,
      },
      {
        id: 'demo-cs-q2',
        project: 'shorts',
        title: '幕後花絮直式短片粗剪素材包',
        state: 'ready',
        stage: 'produce',
        priority: 2,
        segment: 'dev',
        last_at: now - 1900,
        next_action: '剪輯後製與字幕製作',
        last_action: '',
        _demo: true,
      },
      {
        id: 'demo-cs-q3',
        project: 'podcast',
        title: '第 41 集精華剪輯終審備審檔',
        state: 'ready',
        stage: 'approve',
        priority: 1,
        segment: 'ship',
        last_at: now - 900,
        next_action: '校稿終審成片音軌',
        last_action: '',
        _demo: true,
      },
      {
        id: 'demo-cs-done-1',
        project: 'vlog',
        title: '工作室桌面改造全紀錄',
        state: 'closed',
        stage: 'publish',
        priority: 1,
        segment: 'ship',
        last_at: now - 320,
        next_action: '',
        last_action: '已上架發布',
        _demo: true,
      },
      {
        id: 'demo-cs-done-2',
        project: 'podcast',
        title: '第 40 集：打造個人知識庫實戰',
        state: 'closed',
        stage: 'publish',
        priority: 2,
        segment: 'ship',
        last_at: now - 1400,
        next_action: '',
        last_action: '已上架發布',
        _demo: true,
      },
    ];
  }

  if (bp.id === 'ops-desk') {
    const supStage = step >= 4 ? 'done' : (step >= 1 ? 'execute' : 'intake');
    const supState = step >= 4 ? 'closed' : 'running';
    const bilStage = step >= 2 ? 'done' : 'execute';
    const bilState = step >= 2 ? 'closed' : 'running';
    const venStage = step >= 7 ? 'done' : (step >= 5 ? 'execute' : 'intake');
    const venState = step >= 7 ? 'closed' : (step >= 3 ? 'running' : 'ready');
    const admStage = step === 5 ? 'intake' : 'execute';
    const sup2State = step >= 6 ? 'running' : 'ready';

    return [
      {
        id: 'demo-op-1',
        project: 'support',
        title: '企業客戶年度續約權限開通工單',
        state: supState,
        stage: supStage,
        priority: 0,
        segment: supStage === 'intake' ? 'spec' : 'dev',
        last_at: now - (step >= 1 ? 45 : 320),
        next_action: supState === 'closed'
          ? ''
          : supStage === 'execute'
            ? '專案執行核對帳號權限並通知承辦窗口'
            : '收件分派核對合約方案與生效日',
        last_action: supState === 'closed' ? '已完成歸檔結案' : '受理中',
        _demo: true,
      },
      {
        id: 'demo-op-2',
        project: 'billing',
        title: '本月雲端費用分攤表與發票對帳',
        state: bilState,
        stage: bilStage,
        priority: 1,
        segment: 'dev',
        last_at: now - (step >= 2 ? 30 : 210),
        next_action: bilState === 'closed' ? '' : '專案執行產出對帳明細表',
        last_action: bilState === 'closed' ? '已完成對帳與歸檔' : '憑證已齊全',
        _demo: true,
      },
      {
        id: 'demo-op-3',
        project: 'vendor',
        title: '新合作供應商資安問卷初審與建檔',
        state: venState,
        stage: venStage,
        priority: 1,
        segment: venStage === 'intake' ? 'spec' : 'dev',
        last_at: now - (step >= 3 ? 60 : 1100),
        next_action: venState === 'closed'
          ? ''
          : venStage === 'execute'
            ? '專案執行建檔並設定對帳帳號'
            : '收件分派檢核供應商申請文件',
        last_action: venState === 'closed' ? '已建檔完成歸檔' : '排程處理中',
        _demo: true,
      },
      {
        id: 'demo-op-4',
        project: 'admin',
        title: '季度軟體授權盤點與閒置席次回收',
        state: 'running',
        stage: admStage,
        priority: 1,
        segment: admStage === 'intake' ? 'spec' : 'dev',
        last_at: now - (step >= 5 ? 40 : 410),
        next_action: admStage === 'intake'
          ? '收件分派補齊部門主管確認名單'
          : '專案執行回收未啟用席次',
        last_action: admStage === 'intake' ? '資訊待補，退回收件分派台' : '清單核對中',
        _demo: true,
      },
      {
        id: 'demo-op-5',
        project: 'support',
        title: '批次匯入常見問題回覆範本更新',
        state: sup2State,
        stage: 'execute',
        priority: 2,
        segment: 'dev',
        last_at: now - (step >= 6 ? 25 : 1500),
        next_action: '專案執行更新回覆範本與驗證',
        last_action: sup2State === 'running' ? '已從待執行貨架啟動' : '',
        _demo: true,
      },
      {
        id: 'demo-op-q1',
        project: 'billing',
        title: '下季預算採購請購單初檢',
        state: 'ready',
        stage: 'intake',
        priority: 2,
        segment: 'spec',
        last_at: now - 1800,
        next_action: '待收件分派確認預算科目',
        last_action: '',
        _demo: true,
      },
      {
        id: 'demo-op-done-1',
        project: 'admin',
        title: '辦公設備資產清冊年度盤點',
        state: 'closed',
        stage: 'done',
        priority: 2,
        segment: 'ship',
        last_at: now - 480,
        next_action: '',
        last_action: '已完成歸檔',
        _demo: true,
      },
      {
        id: 'demo-op-done-2',
        project: 'vendor',
        title: '設計外包合約續簽用印歸檔',
        state: 'closed',
        stage: 'done',
        priority: 2,
        segment: 'ship',
        last_at: now - 1650,
        next_action: '',
        last_action: '已完成歸檔',
        _demo: true,
      },
    ];
  }

  // Generic dynamic demo cycle for any custom 3..6 stage blueprint
  const geom = computePipelineGeometry(bp);
  const workStages = geom.stages.filter(s => s.staffing !== 'terminal');
  const terminal = geom.stages[geom.terminalBayIndex];
  const W = workStages.length;
  const demoProjs = ['proj-a', 'proj-b', 'proj-c', 'proj-d'];
  const out = [];

  // Runner A: walks stage 0 -> 1 -> ... -> W-1 -> terminal cleanly across steps
  const idxA = Math.min(step, W);
  const closedA = idxA >= W;
  const stA = closedA ? terminal : workStages[idxA];
  out.push({
    id: `demo-${bp.id}-a`,
    project: demoProjs[0],
    title: `${bp.name}主力項目 A`,
    state: closedA ? 'closed' : (stA.state_hint === 'review' ? 'review' : 'running'),
    stage: stA.key,
    priority: 0,
    segment: closedA || stA.state_hint === 'review' ? 'ship' : (idxA === 0 ? 'spec' : 'dev'),
    last_at: now - 45,
    next_action: closedA ? '' : `${stA.label}處理中`,
    last_action: closedA ? `已完成${terminal.label}` : `推進至${stA.label}`,
    _demo: true,
  });

  // Runner B: advances from mid-stage to terminal, then performs a rework bounce back to stage 0!
  const bPath = [];
  const bStart = Math.min(1, W - 1);
  for (let i = bStart; i < W; i += 1) bPath.push(i);
  bPath.push(0); // rework jump from last workstation -> bay 0!
  for (let i = 1; i <= W; i += 1) bPath.push(i);
  const idxB = bPath[step % bPath.length];
  const closedB = idxB >= W;
  const stB = closedB ? terminal : workStages[idxB];
  out.push({
    id: `demo-${bp.id}-b`,
    project: demoProjs[1],
    title: `${bp.name}重點項目 B`,
    state: closedB ? 'closed' : (stB.state_hint === 'review' ? 'review' : 'running'),
    stage: stB.key,
    priority: 1,
    segment: closedB || stB.state_hint === 'review' ? 'ship' : (idxB === 0 ? 'spec' : 'dev'),
    last_at: now - 90,
    next_action: closedB ? '' : `${stB.label}推進中`,
    last_action: idxB === 0 && step > 0 ? `退回${workStages[0].label}修正` : `${stB.label}進行中`,
    _demo: true,
  });

  // Runner C: starts on shelf 0 for steps 0..1, picks up onto stage 0 at step 2, then advances!
  const cActive = step >= 2;
  const idxC = cActive ? Math.min(step - 2, W) : 0;
  const closedC = cActive && idxC >= W;
  const stC = closedC ? terminal : workStages[idxC];
  out.push({
    id: `demo-${bp.id}-c`,
    project: demoProjs[2],
    title: `${bp.name}佇列啟動項 C`,
    state: !cActive ? 'ready' : (closedC ? 'closed' : (stC.state_hint === 'review' ? 'review' : 'running')),
    stage: stC.key,
    priority: 1,
    segment: closedC || stC.state_hint === 'review' ? 'ship' : (idxC === 0 ? 'spec' : 'dev'),
    last_at: now - (cActive ? 60 : 900),
    next_action: closedC ? '' : (cActive ? `${stC.label}處理中` : `排入${stC.shelf_label || stC.label}`),
    last_action: cActive ? `已從貨架啟動進入${stC.label}` : '',
    _demo: true,
  });

  // Populate every workstation that isn't already busy on step 0, plus one shelf item per workstation!
  const occupiedIndices = new Set(out.filter(t => t.state !== 'closed' && t.state !== 'ready').map(t => geom.stageIndexByKey.get(t.stage)));
  for (let i = 0; i < W; i += 1) {
    const st = workStages[i];
    const proj = demoProjs[(i + 3) % demoProjs.length];
    if (!occupiedIndices.has(i)) {
      out.push({
        id: `demo-${bp.id}-bay-${i}`,
        project: proj,
        title: `${st.label}常駐項目`,
        state: st.state_hint === 'review' ? 'review' : 'running',
        stage: st.key,
        priority: 2,
        segment: st.state_hint === 'review' ? 'ship' : (i === 0 ? 'spec' : 'dev'),
        last_at: now - 160 - i * 35,
        next_action: `${st.label}進行中`,
        last_action: `已進入${st.label}`,
        _demo: true,
      });
    }
    out.push({
      id: `demo-${bp.id}-q-${i}`,
      project: demoProjs[(i + 1) % demoProjs.length],
      title: `${st.shelf_label || '待' + st.short_label}排隊項`,
      state: 'ready',
      stage: st.key,
      priority: 2,
      segment: st.state_hint === 'review' ? 'ship' : (i === 0 ? 'spec' : 'dev'),
      last_at: now - 1200 - i * 240,
      next_action: `待進入${st.label}`,
      last_action: '',
      _demo: true,
    });
  }

  out.push(
    {
      id: `demo-${bp.id}-done-1`,
      project: demoProjs[0],
      title: `${bp.name}已完成範例一`,
      state: 'closed',
      stage: terminal.key,
      priority: 1,
      segment: 'ship',
      last_at: now - 360,
      next_action: '',
      last_action: `已完成${terminal.label}`,
      _demo: true,
    },
    {
      id: `demo-${bp.id}-done-2`,
      project: demoProjs[1],
      title: `${bp.name}已完成範例二`,
      state: 'closed',
      stage: terminal.key,
      priority: 2,
      segment: 'ship',
      last_at: now - 1400,
      next_action: '',
      last_action: `已完成${terminal.label}`,
      _demo: true,
    },
  );
  return out;
}

export function getDemoCaptionForBlueprint(blueprint = DEFAULT_SOFTWARE_BLUEPRINT, stepIndex = 0) {
  const step = ((Math.floor(Number(stepIndex) || 0) % DEMO_STEP_COUNT) + DEMO_STEP_COUNT) % DEMO_STEP_COUNT;
  if (!blueprint || blueprint.id === 'software-factory') {
    return tr(`studio.demo.sw.${step}`);
  }
  if (blueprint.id === 'content-studio') {
    return tr(`studio.demo.content.${step}`);
  }
  if (blueprint.id === 'ops-desk') {
    return tr(`studio.demo.ops.${step}`);
  }
  const stages = Array.isArray(blueprint.stages) ? blueprint.stages : [];
  const flow = stages.map(s => s.label || s.key).join(' → ');
  if (step === 0) return tr('studio.demo.custom_0', { name: blueprint.name, flow });
  const terminal = stages[stages.length - 1];
  const st = stages[Math.min(step, stages.length - 1)];
  return tr('studio.demo.custom_step', { name: blueprint.name, stage: (st || terminal)?.label || tr('studio.demo.next_stage') });
}

// Active stage controller registry keyed by container so SSE refreshes & demo steps keep
// continuous motion and leaving the Studio tab cleanly stops rAF and demo timers.
const stageControllers = new WeakMap();

// ---------------------------------------------------------------- Animation gate
// The pixel miniatures loop stepped animations on SVG <g> nodes: every running instance costs a style recalc (and,
// for the transform ones, a layout) on every frame whether or not anyone can see it. Only what is on screen has to
// move. Each animated element is tied to a host - its workstation card / idle bench, or its own parent for loose
// chrome dots - and a host outside the viewport holds its animations (CSS: .st-anim-hold pauses the subtree). The
// whole studio holds while the tab is hidden or the visitor asked for reduced motion.
export const STUDIO_ANIM_HOLD_CLASS = 'st-anim-hold';
const ANIM_HOST_RE = /(?:^|\s)(?:st-station|st-live-station|st-idle-bench)(?:\s|$)/;
const ANIM_LEAF_RE = /(?:^|\s)(?:st-anim-[a-z0-9-]+|st-beacon-rays|st-blink-sq|st-bay-alert-dot|st-floor-other-dot|st-live-sq|st-pipe-chev)(?:\s|$)/;

// HTML elements expose className as a string; SVG elements only through the class attribute
function nodeClassText(node) {
  if (typeof node.className === 'string' && node.className) return node.className;
  return (typeof node.getAttribute === 'function' && node.getAttribute('class')) || '';
}

function setNodeClass(node, cls, on) {
  if (node.classList && typeof node.classList.toggle === 'function') {
    node.classList.toggle(cls, on);
    return;
  }
  const current = nodeClassText(node).split(/\s+/).filter(Boolean);
  if (current.includes(cls) === Boolean(on)) return;
  const parts = current.filter(c => c !== cls);
  if (on) parts.push(cls);
  if (typeof node.getAttribute === 'function' && node.getAttribute('class') && !(typeof node.className === 'string' && node.className)) {
    node.setAttribute('class', parts.join(' '));
  } else {
    node.className = parts.join(' ');
  }
}

// Hosts of every looping element under root, each listed once, in document order.
export function collectStudioAnimHosts(root) {
  const hosts = [];
  const seen = new Set();
  const add = node => {
    if (node && !seen.has(node)) {
      seen.add(node);
      hosts.push(node);
    }
  };
  const walk = (node, host, parent) => {
    const cls = nodeClassText(node);
    const nextHost = ANIM_HOST_RE.test(cls) ? node : host;
    if (ANIM_LEAF_RE.test(cls)) add(nextHost || parent || node);
    const kids = node.children;
    if (kids) for (let i = 0; i < kids.length; i += 1) walk(kids[i], nextHost, node);
  };
  if (root) walk(root, null, null);
  return hosts;
}

export function createStudioAnimGate(root, { doc = null, win = null } = {}) {
  const hosts = collectStudioAnimHosts(root);
  const Observer = win && typeof win.IntersectionObserver === 'function' ? win.IntersectionObserver : null;
  let observer = null;
  let visHandler = null;
  let destroyed = false;

  const reducedMotion = () => {
    try {
      return Boolean(win && typeof win.matchMedia === 'function' && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch {
      return false;
    }
  };
  // Tab in the background or reduced motion: everything under the studio root holds, whatever its hosts say
  const syncRootHold = () => {
    if (!destroyed && root) setNodeClass(root, STUDIO_ANIM_HOLD_CLASS, Boolean(doc && doc.hidden) || reducedMotion());
  };
  syncRootHold();

  if (Observer && hosts.length > 0) {
    // Held until the observer reports them on screen (its first report lands within a frame of mounting).
    for (const host of hosts) setNodeClass(host, STUDIO_ANIM_HOLD_CLASS, true);
    observer = new Observer(entries => {
      if (destroyed) return;
      for (const entry of entries) setNodeClass(entry.target, STUDIO_ANIM_HOLD_CLASS, !entry.isIntersecting);
    }, { rootMargin: '48px' });
    for (const host of hosts) observer.observe(host);
  }
  // Without IntersectionObserver nothing is held per host: the miniatures simply keep animating as before.

  if (doc && typeof doc.addEventListener === 'function') {
    visHandler = () => syncRootHold();
    doc.addEventListener('visibilitychange', visHandler);
  }

  return {
    hosts,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      if (visHandler && doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('visibilitychange', visHandler);
        visHandler = null;
      }
    },
  };
}

export function destroyStudio(container) {
  if (!container) return;
  const ctrl = stageControllers.get(container);
  if (ctrl) {
    ctrl.destroy();
    stageControllers.delete(container);
  }
  const doc = container.ownerDocument || globalThis.document;
  if (doc?.body?.classList) doc.body.classList.remove('st-theater');
}

// Curated 6-project full-factory live demo cycle (never mutates live tasks).
// Step 0..7 progressively moves real tasks through spec -> dev -> test -> review -> ship + rework!
export function buildDemoTasks(nowSec = Date.now() / 1000, stepIndex = 0) {
  const now = Math.floor(Number(nowSec) || Date.now() / 1000);
  const step = ((Math.floor(Number(stepIndex) || 0) % DEMO_STEP_COUNT) + DEMO_STEP_COUNT) % DEMO_STEP_COUNT;

  const delta = {
    id: 'demo-spec-1',
    project: 'delta',
    title: '規劃多工位流水線契約與模組拆刀藍圖',
    state: 'running',
    priority: 1,
    segment: step >= 4 ? 'dev' : 'spec',
    driver: 'claude',
    term: step >= 4 ? '開發工位' : '總指揮台',
    last_at: now - (step >= 4 ? 45 : 420),
    next_action: step >= 4
      ? '實作多工位流水線契約與核心模組 → 單元測試'
      : '規劃與設計前置介面邊界 → 派發實作',
    last_action: step >= 4 ? '總指揮已完成藍圖拆刀並派送至開發線' : '完成需求拆解與風險盤點',
    _demo: true,
  };

  const alpha = {
    id: 'demo-dev-1',
    project: 'alpha',
    title: '實作核心即時同步通道與重試機制',
    state: step >= 7 ? 'closed' : (step === 6 ? 'review' : 'running'),
    priority: 0,
    segment: step >= 6 ? 'ship' : 'dev',
    driver: step === 6 ? 'codex' : 'claude',
    term: step >= 7 ? '出貨口' : (step === 6 ? '審查台' : (step >= 1 ? '測試台' : '開發工位')),
    last_at: now - (step >= 1 ? 65 : 195),
    next_action: step >= 7
      ? ''
      : step === 6
        ? '獨立審查即時同步通道與錯誤邊界'
        : step >= 1
          ? '回歸測試即時同步通道與重連煙霧驗證 → 獨立審查'
          : '實作重連退避與狀態快取 → 煙霧測試',
    last_action: step >= 7
      ? '已通過總架構師審查並完成交付合併'
      : step === 6
        ? '回歸實測全數綠燈，送審中'
        : step >= 1
          ? '完成開發編碼，已交接至測試台'
          : '完成連線狀態機重構',
    _demo: true,
  };

  const beta = {
    id: 'demo-dev-2',
    project: 'beta',
    title: '建置雙主題工坊介面與像素動畫元件',
    state: 'running',
    priority: 1,
    segment: 'dev',
    driver: 'codex',
    term: '開發工位',
    last_at: now - 310,
    next_action: '編碼畫布舞台與懸停名牌同步',
    last_action: '完成日間與夜間色盤對齊',
    _demo: true,
  };

  const gamma = {
    id: 'demo-test-1',
    project: 'gamma',
    title: '執行跨瀏覽器回歸實測與版面溢位驗證',
    state: (step >= 2 && step < 5) ? 'review' : 'running',
    priority: 1,
    segment: (step >= 2 && step < 5) ? 'ship' : 'dev',
    driver: (step >= 2 && step < 5) ? 'codex' : 'agy',
    term: step >= 5 ? '開發工位' : (step >= 2 ? '審查台' : '測試台'),
    last_at: now - (step >= 2 ? 80 : 140),
    next_action: step >= 5
      ? '修復行動版斷點邊界條件與版面間距 → 重跑回歸'
      : step >= 2
        ? '獨立審查跨瀏覽器版面相容與響應式斷點'
        : '回歸測試與雙主題截圖實測中 → 獨立審查',
    last_action: step >= 5
      ? '總架構師退回重做，輸送帶已反轉送回開發線'
      : step >= 2
        ? '跨瀏覽器測試通過，送交總架構師審查'
        : '隔離單元測試全數通過',
    _demo: true,
  };

  const tt = {
    id: 'demo-rev-1',
    project: 'tt',
    title: '獨立審查權限收斂與公開審計規則',
    state: step >= 3 ? 'closed' : (step === 2 ? 'running' : 'review'),
    stage: step === 2 ? 'deploy' : (step < 2 ? 'review' : 'done'),
    priority: 1,
    segment: 'ship',
    driver: step === 2 ? 'sre' : 'codex',
    term: step >= 3 ? '出貨口' : (step === 2 ? 'SRE 部署台' : '審查台'),
    live_state: step === 2 ? 'live' : 'idle',
    live_worker: step === 2 ? 'remote-sre' : null,
    last_at: now - (step >= 3 ? 30 : (step === 2 ? 45 : 520)),
    next_action: step >= 3
      ? ''
      : step === 2
        ? '執行 SRE 滾動部署與上線健康檢查'
        : '獨立審查中，核對安全紅線與回歸覆蓋',
    last_action: step >= 3
      ? '已完成 SRE 上線驗證並封箱交付'
      : step === 2
        ? '總架構師審查放行，已交棒 05 SRE 部署'
        : '自動化審計零異常',
    _demo: true,
  };

  const sreLive = {
    id: 'demo-deploy-1',
    project: 'sre',
    title: '執行正式節點滾動部署與健康檢查',
    state: step >= 2 ? 'closed' : 'running',
    stage: step >= 2 ? 'done' : 'deploy',
    priority: 1,
    segment: 'ship',
    driver: 'sre',
    term: step >= 2 ? '出貨口' : 'SRE 部署台',
    live_state: step >= 2 ? 'idle' : 'live',
    live_worker: step >= 2 ? null : 'remote-sre',
    last_at: now - (step >= 2 ? 40 : 120),
    next_action: step >= 2 ? '' : '執行 SRE 滾動部署與健康檢查',
    last_action: step >= 2 ? '正式節點滾動部署完成並交付歸檔' : '已完成灰度節點探測',
    _demo: true,
  };

  const qDeploy = {
    id: 'demo-q-deploy-1',
    project: 'sre',
    title: '驗證邊緣服務設定與憑證自動續期',
    state: step >= 7 ? 'closed' : (step >= 5 ? 'running' : 'ready'),
    stage: step >= 7 ? 'done' : 'deploy',
    priority: 1,
    segment: 'ship',
    driver: step >= 5 && step < 7 ? 'sre' : '',
    term: step >= 7 ? '出貨口' : (step >= 5 ? 'SRE 部署台' : ''),
    live_state: step >= 5 && step < 7 ? 'live' : 'idle',
    live_worker: step >= 5 && step < 7 ? 'remote-sre' : null,
    last_at: now - (step >= 5 ? 35 : 840),
    next_action: step >= 7
      ? ''
      : step >= 5
        ? '部署邊緣節點憑證續期設定並巡檢'
        : '待 SRE 接手部署與憑證巡檢',
    last_action: step >= 7
      ? '邊緣服務設定已上線交付'
      : step >= 5
        ? '已從待部署貨架進入 05 SRE 部署台'
        : '',
    _demo: true,
  };

  const ops = {
    id: 'demo-alert-1',
    project: 'ops',
    title: '確認正式環境切換時段與回滾檢查清單',
    state: 'decision',
    priority: 0,
    segment: 'ship',
    driver: 'orca',
    term: '決策閘口',
    last_at: now - 860,
    next_action: '等待確認發布視窗後放行交付',
    last_action: '已完成預檢報告',
    _demo: true,
  };

  const qTt = {
    id: 'demo-q-2',
    project: 'tt',
    title: '整理舊版相容介面退場清單與拆刀規劃',
    state: step >= 6 ? 'running' : 'ready',
    priority: 2,
    segment: 'spec',
    driver: step >= 6 ? 'claude' : '',
    term: step >= 6 ? '總指揮台' : '',
    last_at: now - (step >= 6 ? 25 : 2400),
    next_action: step >= 6 ? '規劃舊版相容介面退場切分藍圖 → 派發實作' : '待命排入下輪規劃',
    last_action: step >= 6 ? '已從待命佇列派入總指揮台' : '',
    _demo: true,
  };

  return [
    delta,
    alpha,
    beta,
    gamma,
    tt,
    sreLive,
    ops,
    {
      id: 'demo-q-1',
      project: 'alpha',
      title: '補齊高併發佇列壓測腳本',
      state: 'ready',
      priority: 1,
      segment: 'dev',
      last_at: now - 1800,
      next_action: '可隨時派工執行',
      last_action: '',
      _demo: true,
    },
    qTt,
    qDeploy,
    {
      id: 'demo-q-spec-draft',
      project: 'delta',
      title: '擬定事件總線壓縮與快照規格草稿',
      state: 'draft',
      priority: 2,
      segment: 'spec',
      last_at: now - 2100,
      next_action: '等待總指揮拆解規格邊界',
      last_action: '',
      _demo: true,
    },
    {
      id: 'demo-q-3',
      project: 'gamma',
      title: '優化離線字型載入快取策略',
      state: 'waiting',
      priority: 2,
      segment: 'dev',
      wait_for: 'demo-test-1',
      unmet_deps: ['demo-test-1'],
      last_at: now - 3100,
      next_action: '等待前置回歸實測完成',
      last_action: '',
      _demo: true,
    },
    {
      id: 'demo-q-4',
      project: 'beta',
      title: '建立行動版手勢切換提示',
      state: 'ready',
      priority: 3,
      segment: 'dev',
      last_at: now - 4200,
      next_action: '可隨時派工',
      last_action: '',
      _demo: true,
    },
    {
      id: 'demo-q-test-1',
      project: 'alpha',
      title: '驗證多執行緒事件串流壓測腳本',
      state: 'ready',
      priority: 1,
      segment: 'dev',
      last_at: now - 960,
      next_action: '回歸測試與壓測煙霧驗證',
      last_action: '',
      _demo: true,
    },
    {
      id: 'demo-q-test-2',
      project: 'beta',
      title: '雙主題像素元件跨視口回歸實測',
      state: 'waiting',
      priority: 2,
      segment: 'dev',
      wait_for: 'demo-dev-2',
      unmet_deps: ['demo-dev-2'],
      last_at: now - 1440,
      next_action: '回歸測試雙主題畫布與響應式斷點',
      last_action: '',
      _demo: true,
    },
    {
      id: 'demo-q-rev-1',
      project: 'delta',
      title: '審核核心狀態機不變量收斂 PR',
      state: 'ready',
      priority: 1,
      segment: 'ship',
      last_at: now - 720,
      next_action: '獨立審查核心狀態機 PR',
      last_action: '',
      _demo: true,
    },
    {
      id: 'demo-done-1',
      project: 'tt',
      title: '自託管像素字型與包浩斯主題基線',
      state: 'closed',
      priority: 1,
      segment: 'ship',
      last_at: now - 260,
      next_action: '',
      last_action: '已驗證合併至主線',
      _demo: true,
    },
    {
      id: 'demo-done-2',
      project: 'alpha',
      title: '修復批次事件去重與排程收斂',
      state: 'closed',
      priority: 1,
      segment: 'ship',
      last_at: now - 1100,
      next_action: '',
      last_action: '已完成收據校對與交付',
      _demo: true,
    },
  ];
}

export function extractCurrentStep(text) {
  const raw = String(text || '');
  const head = raw.split(/→|->|；|;|\n/)[0] || '';
  return head.trim();
}

const WORK_STAGE_SET = new Set(['dispatch', 'spec', 'dev', 'test', 'review', 'deploy']);
const LIVE_STAGE_RANK = Object.freeze({ dispatch: 1, spec: 2, dev: 3, test: 4, review: 5, deploy: 6 });
const GENERIC_NEXT_RE = /^(?:待派工|推進中|可隨時派工|可立即派工|可派工|待領取|待處理|進行中)$/;
const PR_NUM_RE = /(?:^|[^a-z0-9])pr[-_#\s]*(\d+)(?:$|[^0-9])/i;

function normalizeWorkStage(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (s === 'triage' || s === 'assign') s = 'dispatch';
  if (s === 'sre' || s === 'ship') s = 'deploy';
  return WORK_STAGE_SET.has(s) ? s : '';
}

function extractPrNum(text) {
  const m = PR_NUM_RE.exec(String(text || ''));
  return m ? m[1] : '';
}

function workerNameOf(w) {
  if (!w) return '';
  if (typeof w === 'string') return w.trim();
  return String(w.worktree || w.worker || w.name || w.handle || w.label || '').trim();
}

// One worker is one (project, worktree) pair: two projects may each run a worktree of the same name.
function workerKeyOf(w) {
  const project = w && typeof w === 'object' && w.project ? String(w.project).trim() : '';
  return `${project}::${workerNameOf(w)}`;
}

function workerStageOf(w) {
  if (!w) return '';
  if (typeof w === 'object') {
    const explicit = normalizeWorkStage(w.stage);
    if (explicit) return explicit;
  }
  return inferWorkerStage(workerNameOf(w));
}

function matchWorkersForTask(task, activeWorkers) {
  const workers = Array.isArray(activeWorkers) ? activeWorkers : [];
  if (workers.length === 0) return [];

  const tid = String(task?.id || '').trim();
  const proj = String(task?.project || '').trim();
  const liveWorker = String(task?.live_worker || '').trim();
  const taskPr = task?.pr_num != null && String(task.pr_num).trim()
    ? String(task.pr_num).trim()
    : extractPrNum(`${tid} ${task?.title || ''} ${liveWorker} ${task?.next_action || ''}`);

  const exactMatches = [];
  const namedMatches = [];
  const prMatches = [];
  const projMatches = [];

  for (const w of workers) {
    if (!w) continue;
    const isObj = typeof w === 'object';
    const wProj = isObj && w.project ? String(w.project).trim() : '';
    const wTid = isObj && w.task_id ? String(w.task_id).trim() : '';
    const wName = workerNameOf(w);
    const wRunner = isObj && w.runner ? String(w.runner).trim() : '';
    const sameTask = Boolean(tid && wTid && wTid === tid);
    const sameWorker = Boolean(liveWorker && ((wName && wName === liveWorker) || (wRunner && wRunner === liveWorker)));
    if (sameTask) {
      exactMatches.push(w);
      continue;
    }
    if (sameWorker) {
      namedMatches.push({ w, own: Boolean(proj && wProj === proj) });
      continue;
    }
    if (!proj || (wProj && wProj !== proj)) continue;
    if (!wProj && !wName) continue;
    const wPr = isObj && w.pr_num != null && String(w.pr_num).trim()
      ? String(w.pr_num).trim()
      : extractPrNum(wName);
    if (taskPr && wPr && wPr !== taskPr) continue;
    if (taskPr && wPr && wPr === taskPr) {
      prMatches.push(w);
    }
    if (wProj === proj) {
      if (workerStageOf(w) === 'deploy') {
        const expSt = normalizeWorkStage(task?.stage);
        const curStep = extractCurrentStep(task?.next_action);
        const isGenericStep = !curStep || GENERIC_NEXT_RE.test(curStep);
        const deployCompatible = expSt === 'deploy'
          || (!expSt && (String(task?.segment || '') === 'ship' || DEPLOY_RE.test(curStep) || isGenericStep));
        if (!deployCompatible) continue;
      }
      projMatches.push(w);
    }
  }

  // The task's worker name in the task's own project is that worker; a worker by the same name in another
  // project is somebody else, and counts only when the task's project has none by that name.
  const ownNamed = namedMatches.filter(m => m.own);
  for (const m of (ownNamed.length > 0 ? ownNamed : namedMatches)) exactMatches.push(m.w);

  const targeted = [...exactMatches, ...prMatches];
  return targeted.length > 0 ? targeted : projMatches;
}

// Platform-agnostic projection for live external workers that have no matching open active task yet.
// Produces read-only live station items so the 8-bit stage & telemetry floor always reflect real execution.
// matchedWorkerNames holds worker keys (project::worktree, see workerKeyOf); a bare name in it still hides every
// worker by that name.
export function projectUntrackedLiveWorkers(
  activeWorkers = [],
  matchedWorkerNames = new Set(),
  workspaceProjects = null,
  blueprint = DEFAULT_SOFTWARE_BLUEPRINT,
) {
  const workers = Array.isArray(activeWorkers) ? activeWorkers : [];
  if (workers.length === 0) return [];
  const bp = (blueprint && Array.isArray(blueprint.stages) && blueprint.stages.length >= 3)
    ? blueprint
    : DEFAULT_SOFTWARE_BLUEPRINT;
  if (bp.sensing && bp.sensing.worktree_roles === false) return [];

  const geom = computePipelineGeometry(bp);
  const workStages = geom.stages.filter(s => s.staffing !== 'terminal');
  if (workStages.length === 0) return [];
  const workKeySet = new Set(workStages.map(s => s.key));
  const reviewStage = workStages.find(s => s.state_hint === 'review') || workStages[workStages.length - 1];
  const primaryDevStage = (geom.perProjectBayIndices.length > 0 ? geom.stages[geom.perProjectBayIndices[0]] : null) || workStages[0];
  const isDefaultBlueprint = !blueprint || bp.id === 'software-factory';

  const matchedSet = new Set();
  if (matchedWorkerNames instanceof Set || Array.isArray(matchedWorkerNames)) {
    for (const name of matchedWorkerNames) {
      const s = String(name || '').trim();
      if (s) matchedSet.add(s);
    }
  }

  let wsProjSet = null;
  if (workspaceProjects instanceof Set) {
    wsProjSet = new Set([...workspaceProjects].map(p => String(p || '').trim()).filter(Boolean));
  } else if (Array.isArray(workspaceProjects)) {
    wsProjSet = new Set(workspaceProjects.map(p => String(p || '').trim()).filter(Boolean));
  }

  const keysByName = new Map();
  for (const raw of workers) {
    const name = workerNameOf(raw);
    if (!name) continue;
    if (!keysByName.has(name)) keysByName.set(name, new Set());
    keysByName.get(name).add(workerKeyOf(raw));
  }
  const seenWorkers = new Set();
  const projected = [];
  for (const raw of workers) {
    if (!raw) continue;
    const isObj = typeof raw === 'object';
    if (isObj && String(raw.role || '').trim().toLowerCase() === 'collab_bot') continue;
    const worktree = workerNameOf(raw);
    const workerKey = workerKeyOf(raw);
    if (!worktree || seenWorkers.has(workerKey)) continue;

    const aliases = isObj
      ? [worktree, raw.worktree, raw.worker, raw.name, raw.handle, raw.label].map(v => String(v || '').trim()).filter(Boolean)
      : [worktree];
    if (matchedSet.has(workerKey) || aliases.some(a => matchedSet.has(a))) continue;

    const project = isObj && raw.project ? String(raw.project).trim() : '';
    if (!project) {
      if (!isDefaultBlueprint) continue;
    } else if (wsProjSet !== null) {
      if (wsProjSet.size === 0) {
        if (!isDefaultBlueprint) continue;
      } else if (!wsProjSet.has(project)) {
        continue;
      }
    }

    const rawStage = isObj && typeof raw.stage === 'string' ? raw.stage.trim().toLowerCase() : '';
    const normRawStage = (rawStage === 'triage' || rawStage === 'assign')
      ? 'dispatch'
      : (rawStage === 'sre' || rawStage === 'ship')
        ? 'deploy'
        : rawStage;
    const explicitCandidate = (normRawStage && normRawStage !== 'none' && normRawStage !== 'null')
      ? normRawStage
      : inferWorkerStage(worktree, { fallback: '' });
    const hasExplicitStage = Boolean(explicitCandidate);
    const candidateStage = explicitCandidate || primaryDevStage.key;
    let stage = workKeySet.has(candidateStage) ? candidateStage : '';
    if (!stage) {
      if (candidateStage === 'review' || candidateStage === 'deploy') stage = reviewStage.key;
      else if (candidateStage === 'dispatch' || candidateStage === 'spec') stage = workStages[0].key;
      else stage = primaryDevStage.key;
    }

    seenWorkers.add(workerKey);
    const segment = (stage === 'dispatch' || stage === 'spec') ? 'spec' : ((stage === 'review' || stage === 'deploy') ? 'ship' : 'dev');
    const item = {
      // A name only one worker carries keeps its plain id; a shared one is told apart by its project
      id: '__live__:' + (keysByName.get(worktree).size > 1 ? workerKey : worktree),
      project,
      title: worktree,
      state: 'running',
      stage,
      segment,
      live_state: 'live',
      live_worker: worktree,
      _untrackedLive: true,
      _hasExplicitStage: hasExplicitStage,
    };
    if (isObj && raw.session_key) item.session_key = String(raw.session_key).trim();
    if (isObj && raw.agent) item.agent = String(raw.agent).trim();
    if (isObj && raw.runner) item.runner = String(raw.runner).trim();
    if (isObj && raw.host) item.host = String(raw.host).trim();
    if (isObj && raw.age_text) item.age_text = String(raw.age_text).trim();
    if (isObj && raw.pr_num != null && String(raw.pr_num).trim()) item.pr_num = raw.pr_num;
    projected.push(item);
  }
  return projected;
}

function resolveLiveWorkerStage(task, options) {
  const direct = normalizeWorkStage(task?.live_stage);
  if (direct) return direct;
  const pool = matchWorkersForTask(task, options?.activeWorkers);
  if (pool.length === 0) return '';

  let best = '';
  let bestRank = 0;
  for (const w of pool) {
    const st = workerStageOf(w);
    const rank = LIVE_STAGE_RANK[st] || 0;
    if (rank > bestRank) {
      bestRank = rank;
      best = st;
    }
  }
  return best;
}

function hasDedicatedQaWorker(task, liveWorkers = []) {
  if (!task || typeof task !== 'object') return false;
  if (normalizeWorkStage(task.live_stage) === 'test') return true;
  if (task.live_state === 'live' && task.live_worker && inferWorkerStage(task.live_worker) === 'test') {
    return true;
  }
  const pool = matchWorkersForTask(task, liveWorkers);
  return pool.some(w => workerStageOf(w) === 'test');
}

export function isCiTestingTask(task, stage, liveWorkers = []) {
  return stage === 'test' && String(task?.pr_ci || '') === 'pending' && !hasDedicatedQaWorker(task, liveWorkers);
}

export function normalizeComplexity(raw) {
  const s = String(raw || '').trim().toUpperCase();
  return VALID_COMPLEXITIES.has(s) ? s : '';
}

export function isFastTrackComplexity(raw) {
  const c = normalizeComplexity(raw);
  return c === 'C0' || c === 'C1';
}

function classifyWorkStage(task, options) {
  const liveStage = resolveLiveWorkerStage(task, options);
  if (liveStage === 'deploy' || liveStage === 'review' || liveStage === 'test' || liveStage === 'spec' || liveStage === 'dispatch') {
    return liveStage;
  }
  const explicitStage = normalizeWorkStage(task.stage);
  if (explicitStage) return explicitStage;

  const currentStep = extractCurrentStep(task.next_action);
  const hasSpecificNext = Boolean(currentStep) && !GENERIC_NEXT_RE.test(currentStep);
  const lastStep = extractCurrentStep(task.last_action);
  const seg = String(task.segment || '');

  if (hasSpecificNext) {
    if (REVIEW_RE.test(currentStep)) return 'review';
    if (DEPLOY_RE.test(currentStep)) return 'deploy';
    if (TEST_RE.test(currentStep)) return 'test';
    if (SPEC_RE.test(currentStep)) return 'spec';
    if (DEV_RE.test(currentStep)) return 'dev';
  }
  if (seg === 'ship') return 'review';
  if (seg === 'spec') return 'spec';
  if (REVIEW_RE.test(lastStep)) return 'review';
  if (DEPLOY_RE.test(lastStep)) return 'deploy';
  if (TEST_RE.test(lastStep)) return 'test';
  if (SPEC_RE.test(lastStep)) return 'spec';
  if (DEV_RE.test(lastStep)) return 'dev';
  return 'dev';
}

// Deterministic stage classifier: keeps 'alert' strictly for real active/blocked emergencies
// (decision, blocked, stalled running/review, CI fail/conflict). Idle ready+starved stays 'queue' on Shelf 1.
// Optional second parameter `options` ({ activeWorkers }) advances running tasks to their live worker's stage.
export function classifyStage(task, options = {}) {
  if (!task || typeof task !== 'object') return 'queue';
  const state = String(task.state || '');
  if (state === 'closed') return 'done';
  if (state === 'decision') return 'decision';
  if (state === 'blocked') return 'blocked';
  if (task.paused) return 'paused';
  const liveState = String(task.live_state || '');
  const prCi = String(task.pr_ci || '');
  if (liveState === 'stalled' || prCi === 'fail' || prCi === 'conflict') {
    return 'alert';
  }
  if (state === 'ready' || state === 'waiting' || state === 'draft') {
    return 'queue';
  }
  if (liveState === 'queued') return 'queue';
  if (state === 'review') {
    if (prCi === 'pending' && resolveLiveWorkerStage(task, options) !== 'review') {
      return 'test';
    }
    return 'review';
  }
  if (liveState === 'live' || state === 'running' || state === 'claiming' || state === 'saved') {
    if (prCi === 'pending') {
      const liveSt = resolveLiveWorkerStage(task, options);
      if (liveSt === 'deploy' || normalizeWorkStage(task.stage) === 'deploy') return 'deploy';
      return liveSt === 'review' ? 'review' : 'test';
    }
    return classifyWorkStage(task, options);
  }
  return 'queue';
}

export function resolveStageForBlueprint(task, blueprint = DEFAULT_SOFTWARE_BLUEPRINT, options = {}) {
  const bp = (blueprint && Array.isArray(blueprint.stages) && blueprint.stages.length >= 3)
    ? blueprint
    : DEFAULT_SOFTWARE_BLUEPRINT;
  if (bp.id === 'software-factory' || Boolean(bp.sensing?.worktree_roles) || Boolean(bp.sensing?.pr_ci)) {
    return classifyStage(task, options);
  }
  if (!task || typeof task !== 'object') return 'queue';
  const geom = computePipelineGeometry(bp);
  const workStages = geom.stages.filter(s => s.staffing !== 'terminal');
  const terminal = geom.stages[geom.terminalBayIndex];
  const workKeySet = new Set(workStages.map(s => s.key));

  const state = String(task.state || '');
  if (state === 'closed') return terminal.key;
  if (state === 'decision') return 'decision';
  if (state === 'blocked') return 'blocked';
  if (task.paused) return 'paused';
  const liveState = String(task.live_state || '');
  if (liveState === 'stalled') return 'alert';
  if (state === 'ready' || state === 'waiting' || state === 'draft' || liveState === 'queued') {
    return 'queue';
  }

  if (liveState === 'live' || state === 'running' || state === 'claiming' || state === 'saved' || state === 'review') {
    // 0) Live sensing stage matching a valid workstation (aligned with office-sim.js)
    const liveStage = String(task.live_stage || '').trim().toLowerCase();
    if (liveState === 'live' && liveStage && workKeySet.has(liveStage)) {
      return liveStage;
    }

    // 1) Explicit task.stage matching a valid workstation
    const explicitStage = String(task.stage || '').trim().toLowerCase();
    if (explicitStage && workKeySet.has(explicitStage)) {
      return explicitStage;
    }

    // 2) Keyword match against next_action (non-generic current step), then last_action
    const matchByKeywords = text => {
      const step = extractCurrentStep(text);
      if (!step || GENERIC_NEXT_RE.test(step)) return '';
      const lower = step.toLowerCase();
      for (let i = workStages.length - 1; i >= 0; i -= 1) {
        const kws = Array.isArray(workStages[i].keywords) ? workStages[i].keywords : [];
        if (kws.some(kw => kw && lower.includes(String(kw).toLowerCase()))) {
          return workStages[i].key;
        }
      }
      return '';
    };
    const kwNext = matchByKeywords(task.next_action);
    if (kwNext) return kwNext;
    const kwLast = matchByKeywords(task.last_action);
    if (kwLast) return kwLast;

    // 3) Review state -> first workstation with state_hint === 'review'
    if (state === 'review') {
      const revStage = workStages.find(s => s.state_hint === 'review');
      if (revStage) return revStage.key;
    }

    // 4) Safe fallback to first workstation (never returns an invalid stage)
    return workStages[0].key;
  }

  return 'queue';
}

function isStageAlert(stage) {
  return stage === 'alert' || stage === 'decision' || stage === 'blocked';
}

function isStageActiveInGeom(stage, geom) {
  if (!stage) return false;
  if (isStageAlert(stage)) return true;
  if (stage === 'queue' || stage === 'paused' || stage === 'done') return false;
  if (!geom) return Boolean(STAGE_META[stage]?.active);
  if (geom.isGoldenSoftware) return Boolean(STAGE_META[stage]?.active);
  const idx = geom.stageIndexByKey.get(stage);
  return idx != null && idx < geom.terminalBayIndex;
}

function getStageVisualMeta(stage, geom = null) {
  if (!geom || geom.isGoldenSoftware) {
    const base = studioStageMeta(stage);
    const idx = geom && geom.stageIndexByKey.has(stage) ? geom.stageIndexByKey.get(stage) : (base.stepIndex ?? 1);
    const st = geom && geom.stages[idx] ? geom.stages[idx] : null;
    return {
      ...base,
      accentIndex: isStageAlert(stage) ? -1 : (st ? st.accentIndex : 1),
      sceneKind: isStageAlert(stage) ? 'alert' : (STAGE_META[stage] ? stage : 'dev'),
    };
  }
  if (stage === 'alert' || stage === 'decision' || stage === 'blocked' || stage === 'paused' || stage === 'queue') {
    const base = studioStageMeta(stage);
    return {
      ...base,
      accentIndex: -1,
      sceneKind: isStageAlert(stage) ? 'alert' : 'idle',
    };
  }
  const idx = geom.stageIndexByKey.get(stage);
  const st = idx != null ? geom.stages[idx] : geom.stages[0];
  const isTerminal = st.staffing === 'terminal';
  const short = st.short_label || st.label;
  const label = getLang() === 'en'
    ? (isTerminal ? tr('studio.stage_meta.done_prefix', { short }) : tr('studio.stage_meta.working_suffix', { short }))
    : (isTerminal
      ? (short.startsWith('已') ? short : `已${short}`)
      : (short.endsWith('中') ? short : `${short}中`));
  return {
    key: st.key,
    filter: isTerminal ? 'done' : st.key,
    label,
    short,
    stepIndex: st.index,
    active: !isTerminal,
    alert: false,
    accentIndex: st.accentIndex,
    sceneKind: ROOM_SCENE_KIND[st.room] || 'dev',
  };
}

function getTaskStageVisualMeta(task, stage, geom = null) {
  const meta = getStageVisualMeta(stage, geom);
  if (
    task
    && task._untrackedLive
    && task._hasExplicitStage === false
    && (!geom || geom.isGoldenSoftware || stage === 'dev')
  ) {
    const lbl = tr('studio.stage_meta.in_progress');
    return { ...meta, label: lbl, short: lbl };
  }
  return meta;
}

const getUntrackedInfoTooltip = () => tr('studio.untracked.tooltip');

function isGenericUntrackedWorker(w) {
  if (!w || typeof w !== 'object') return false;
  if (w.task_id) return false;
  if (w.hasExplicitStage === true) return false;
  const rawSt = typeof w.stage === 'string' ? w.stage.trim().toLowerCase() : '';
  if (rawSt && rawSt !== 'none' && rawSt !== 'null') return false;
  return !inferWorkerStage(workerNameOf(w), { fallback: '' });
}

function isGenericUntrackedWorkerList(workers = []) {
  const list = Array.isArray(workers) ? workers.filter(Boolean) : [];
  if (list.length === 0) return false;
  return list.every(isGenericUntrackedWorker);
}

export function getBlueprintStageActions(task, stage, blueprint = DEFAULT_SOFTWARE_BLUEPRINT, options = {}) {
  const geom = (blueprint && Array.isArray(blueprint.bayRects) && Number.isInteger(blueprint.terminalBayIndex))
    ? blueprint
    : computePipelineGeometry(blueprint);
  const workStages = geom.stages.filter(s => s.staffing !== 'terminal');
  const terminal = geom.stages[geom.terminalBayIndex];
  const primaryWork = geom.stages[geom.perProjectBayIndices[0] ?? Math.min(1, workStages.length - 1)] || workStages[0];

  let curIdx = 0;
  const shelfStageKey = options.shelfStage ? String(options.shelfStage).trim().toLowerCase() : '';
  if (shelfStageKey && geom.stageIndexByKey.has(shelfStageKey)) {
    curIdx = geom.stageIndexByKey.get(shelfStageKey);
  } else if (stage === 'queue' || stage === 'paused') {
    const si = classifyShelfForTask(task, stage, geom);
    curIdx = (si != null && geom.shelves[si]) ? geom.shelves[si].targetBay : primaryWork.index;
  } else {
    curIdx = bayIndexForStage(task, stage, geom);
  }
  const curStage = geom.stages[Math.min(Math.max(0, curIdx), geom.terminalBayIndex)] || workStages[0];
  const nextStage = curIdx + 1 < geom.terminalBayIndex ? geom.stages[curIdx + 1] : null;
  const curKey = curStage?.key || '';

  const isDeployStage = geom.isGoldenSoftware && (stage === 'deploy' || curKey === 'deploy');
  const isReviewStage = geom.isGoldenSoftware && (stage === 'review' || task?.state === 'review');

  const terminalAction = {
    label: geom.isGoldenSoftware
      ? (isDeployStage ? tr('studio.act.ship_deploy') : (isReviewStage ? tr('studio.act.ship_short') : tr('studio.act.ship_mark')))
      : terminal.label,
    compactLabel: geom.isGoldenSoftware
      ? (isDeployStage ? tr('studio.act.ship_deploy') : tr('studio.act.ship_short'))
      : terminal.label,
    state: 'closed',
    stage: terminal.key,
    fromStage: curKey,
    toastText: geom.isGoldenSoftware
      ? (isDeployStage ? tr('studio.act.toast_ship_deploy') : tr('studio.act.toast_ship_mark'))
      : tr('studio.act.toast_terminal', { label: terminal.label }),
  };

  let nextAction = null;
  if (geom.isGoldenSoftware) {
    if (stage === 'deploy') {
      nextAction = null;
    } else if (stage === 'review' || task?.state === 'review') {
      nextAction = {
        label: tr('studio.act.send_deploy'),
        state: 'running',
        stage: 'deploy',
        fromStage: 'review',
        toastText: tr('studio.act.toast_send_deploy'),
        isReview: false,
        isDeploy: true,
      };
    } else if ((stage === 'dev' || stage === 'test') && task?.state !== 'review') {
      nextAction = {
        label: tr('studio.act.send_review'),
        state: 'review',
        stage: 'review',
        fromStage: curKey || 'dev',
        toastText: tr('studio.act.toast_send_review'),
        isReview: true,
        isDeploy: false,
      };
    } else if (stage === 'spec') {
      nextAction = {
        label: tr('studio.act.send_dev'),
        state: 'running',
        stage: 'dev',
        fromStage: 'spec',
        toastText: tr('studio.act.toast_send_dev'),
        isReview: false,
        isDeploy: false,
      };
    } else if (stage === 'dispatch') {
      nextAction = {
        label: tr('studio.act.send_spec'),
        state: 'running',
        stage: 'spec',
        fromStage: 'dispatch',
        toastText: tr('studio.act.toast_send_spec'),
        isReview: false,
        isDeploy: false,
      };
    }
  } else if (nextStage) {
    nextAction = {
      label: tr('studio.act.send_stage', { label: nextStage.label }),
      state: nextStage.state_hint || 'running',
      stage: nextStage.key,
      fromStage: curKey,
      toastText: tr('studio.act.toast_send_stage', { label: nextStage.label }),
      isReview: nextStage.state_hint === 'review',
      isDeploy: nextStage.key === 'deploy',
    };
  }

  const startAction = curStage && curStage.staffing !== 'terminal'
    ? {
      label: tr('studio.act.start_stage', { label: curStage.short_label }),
      state: curStage.state_hint || 'running',
      stage: curStage.key,
      fromStage: curKey,
      toastText: tr('studio.act.toast_send_stage', { label: curStage.label }),
    }
    : null;

  const reworkTarget = primaryWork || workStages[0];
  const reworkToShelfAction = {
    label: isDeployStage ? tr('studio.act.rework_dev') : tr('studio.act.rework_shelf'),
    state: 'ready',
    stage: reworkTarget.key,
    fromStage: curKey,
    toastText: isDeployStage
      ? tr('studio.act.toast_rework_dev')
      : tr('studio.act.toast_rework_shelf', { shelf: reworkTarget.shelf_label || tr('studio.act.shelf_word') }),
  };

  return {
    currentStage: curStage,
    nextStage,
    terminalStage: terminal,
    nextAction,
    startAction,
    terminalAction,
    reworkToShelfAction,
  };
}

export function buildBlueprintPayload(draft = {}) {
  const errors = [];
  if (!draft || typeof draft !== 'object') {
    return { ok: false, errors: [tr('studio.pmod.val.obj')], payload: null };
  }
  const id = String(draft.id || '').trim().toLowerCase();
  if (!PIPE_ID_RE.test(id)) {
    errors.push(tr('studio.pmod.val.id_fmt'));
  } else if (PIPE_RESERVED_IDS.has(id)) {
    errors.push(tr('studio.pmod.val.id_reserved', { id }));
  } else if (id === 'software-factory') {
    errors.push(tr('studio.pmod.val.sw_protected'));
  }

  const name = String(draft.name || '').trim();
  if (!name || name.length > 40) {
    errors.push(tr('studio.pmod.val.name_len'));
  }

  const description = String(draft.description || '').trim();
  if (description.length > 160) {
    errors.push(tr('studio.pmod.val.desc_len'));
  }

  const rawTheme = String(draft.theme || 'factory').trim().toLowerCase();
  const theme = (rawTheme === 'factory' || rawTheme === 'office') ? rawTheme : '';
  if (!theme) {
    errors.push(tr('studio.pmod.val.theme'));
  }

  const sensing = {
    worktree_roles: Boolean(draft.sensing?.worktree_roles),
    pr_ci: Boolean(draft.sensing?.pr_ci),
  };

  const rawFt = Array.isArray(draft.fast_tracks)
    ? draft.fast_tracks
    : String(draft.fast_tracks || '').split(/[,、，\s]+/).filter(Boolean);
  const fast_tracks = [];
  const seenFt = new Set();
  for (const tok of rawFt) {
    const clean = String(tok || '').trim();
    if (!clean) continue;
    if (clean.length > 16) {
      errors.push(tr('studio.pmod.val.ft_item', { tag: clean }));
      continue;
    }
    if (!seenFt.has(clean)) {
      seenFt.add(clean);
      fast_tracks.push(clean);
    }
  }
  if (fast_tracks.length > 8) {
    errors.push(tr('studio.pmod.val.ft_max'));
  }

  const rawStages = Array.isArray(draft.stages) ? draft.stages : [];
  if (rawStages.length < 3 || rawStages.length > 8) {
    errors.push(tr('studio.pmod.val.stage_cnt', { count: rawStages.length }));
  }

  const stages = [];
  const seenKeys = new Set();
  const lastIdx = rawStages.length - 1;
  let nonTerminalCount = 0;

  rawStages.forEach((raw, idx) => {
    const num = idx + 1;
    const key = String(raw?.key || '').trim().toLowerCase();
    if (!PIPE_STAGE_KEY_RE.test(key)) {
      errors.push(tr('studio.pmod.val.stage_key', { num }));
    } else if (seenKeys.has(key)) {
      errors.push(tr('studio.pmod.val.stage_dup', { num, key }));
    } else {
      seenKeys.add(key);
    }

    const label = String(raw?.label || '').trim();
    if (!label || label.length > 16) {
      errors.push(tr('studio.pmod.val.stage_lbl', { num }));
    }
    const short_label = String(raw?.short_label || label.slice(0, 4)).trim();
    if (!short_label || short_label.length > 6) {
      errors.push(tr('studio.pmod.val.stage_short', { num }));
    }

    const room = String(raw?.room || (idx === lastIdx ? 'publish_gate' : 'multi_desk')).trim();
    if (!VALID_PIPE_ROOMS.includes(room)) {
      errors.push(tr('studio.pmod.val.stage_room', { num }));
    }

    const staffing = String(raw?.staffing || (idx === lastIdx ? 'terminal' : 'singleton')).trim();
    if (!VALID_PIPE_STAFFING.includes(staffing)) {
      errors.push(tr('studio.pmod.val.stage_staff', { num }));
    } else {
      if (staffing !== 'terminal') nonTerminalCount += 1;
      if (idx === lastIdx && staffing !== 'terminal') {
        errors.push(tr('studio.pmod.val.last_term'));
      } else if (idx !== lastIdx && staffing === 'terminal') {
        errors.push(tr('studio.pmod.val.nonlast_term', { num }));
      }
    }

    const state_hint = String(raw?.state_hint || (staffing === 'terminal' ? 'closed' : 'running')).trim();
    if (!VALID_PIPE_STATE_HINTS.includes(state_hint)) {
      errors.push(tr('studio.pmod.val.stage_hint', { num }));
    }

    const isTerm = staffing === 'terminal';
    const rawShelf = isTerm ? '' : String(raw?.shelf_label || '').trim();
    const rawShortShelf = isTerm
      ? ''
      : String(raw?.short_shelf_label || (rawShelf ? rawShelf.replace(/貨架$/, '') : (short_label ? `待${short_label}` : ''))).trim().slice(0, 6);
    const shelf_label = isTerm
      ? ''
      : (rawShelf || (rawShortShelf ? `${rawShortShelf}貨架` : '')).slice(0, 16);

    const rawKw = Array.isArray(raw?.keywords)
      ? raw.keywords
      : String(raw?.keywords || '').split(/[,、，\n]+/).filter(Boolean);
    const keywords = [];
    const seenKw = new Set();
    for (const kw of rawKw) {
      const clean = String(kw || '').trim();
      if (clean && clean.length <= 32 && !seenKw.has(clean)) {
        seenKw.add(clean);
        keywords.push(clean);
      }
    }

    const stageObj = {
      key,
      label,
      short_label,
      room,
      staffing,
      state_hint,
      shelf_label,
      short_shelf_label: rawShortShelf,
      keywords: keywords.slice(0, 32),
    };
    if (raw?.weight != null && raw.weight !== '') {
      const w = Number(raw.weight);
      if (!Number.isFinite(w) || w < 0.7 || w > 2.2) {
        errors.push(tr('studio.pmod.val.stage_weight', { num }));
      } else {
        stageObj.weight = Math.round(w * 1000) / 1000;
      }
    }
    stages.push(stageObj);
  });

  if (rawStages.length >= 3 && nonTerminalCount < 1) {
    errors.push(tr('studio.pmod.val.need_work'));
  }

  const payload = {
    id,
    name,
    theme: theme || 'factory',
    sensing,
    fast_tracks,
    stages,
  };
  if (description) payload.description = description;
  return { ok: errors.length === 0, errors, payload: errors.length === 0 ? payload : null };
}

const STUDIO_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const STUDIO_RESERVED_SLUGS = new Set(['all', 'none', 'null', 'new', 'api', 'static', 'undefined']);

const TASK_STATE_CAPSULE_ZH = Object.freeze({
  draft: '草稿',
  waiting: '待命',
  ready: '貨架',
  claiming: '接單中',
  running: '開發中',
  saved: '交接中',
  review: '審查中',
  decision: '待決定',
  blocked: '受阻',
  closed: '已交付',
});

export function projectDisplayName(projectId, projectMeta = null) {
  const pid = String(projectId || '').trim();
  if (!pid) return '';
  const meta = projectMeta && typeof projectMeta === 'object' ? projectMeta[pid] : null;
  const lbl = meta && typeof meta.label === 'string' ? meta.label.trim() : '';
  return lbl || pid;
}

// Curate clean dev-line resident desks (Bay 1) & Studio filter chips:
// - Excludes archived projects (immediately from Bay 1 when projectMeta marks archived; legacy fallback keeps open tasks)
// - Excludes generic infra/ops projects (NON_DEV_LINE_PROJECTS) from Bay 1 resident desks
// - Keeps projects with open tasks, live external workers, recent closed tasks, or active projectMeta registration
// - Sorts active running/live work FIRST, then queued open tasks, then idle recent / registered (alphabetical tie-breaker)
export function buildStudioProjectRosters(sourceTasks = [], options = {}) {
  const nowSec = Number.isFinite(Number(options.nowSec)) ? Number(options.nowSec) : Date.now() / 1000;
  const recentCutoff = nowSec - RECENT_CLOSED_WINDOW_SEC;
  const blueprint = options.blueprint || null;
  const geom = blueprint ? computePipelineGeometry(blueprint) : null;
  const hasProjectMeta = Boolean(options.projectMeta && typeof options.projectMeta === 'object');
  const projectMeta = hasProjectMeta ? options.projectMeta : null;
  const archivedSet = options.archivedProjects instanceof Set
    ? new Set(options.archivedProjects)
    : new Set((Array.isArray(options.archivedProjects) ? options.archivedProjects : []).map(p => String(p || '').trim()).filter(Boolean));
  const explicitArchivedSet = new Set();
  const defaultNonDev = geom && !geom.isGoldenSoftware ? new Set() : NON_DEV_LINE_PROJECTS;
  const nonDevSet = options.nonDevLineProjects instanceof Set
    ? options.nonDevLineProjects
    : new Set(Array.isArray(options.nonDevLineProjects) ? options.nonDevLineProjects : defaultNonDev);
  const workersByProject = groupActiveWorkersByProject(options.activeWorkers, sourceTasks);

  const stats = new Map();
  const ensure = proj => {
    const k = String(proj || '').trim();
    if (!k) return null;
    if (!stats.has(k)) {
      stats.set(k, {
        openCount: 0,
        activeTaskCount: 0,
        alertTaskCount: 0,
        hasRecentClosed: false,
        liveWorkerCount: 0,
        isRegisteredActive: false,
        latestActivity: 0,
      });
    }
    return stats.get(k);
  };

  if (projectMeta) {
    for (const [rawId, meta] of Object.entries(projectMeta)) {
      const k = String((meta && meta.id) || rawId || '').trim();
      if (!k) continue;
      const st = ensure(k);
      if (meta && meta.archived) {
        archivedSet.add(k);
        explicitArchivedSet.add(k);
      } else if (st) {
        st.isRegisteredActive = true;
        const upd = Number(meta?.updated_at || 0);
        if (upd > st.latestActivity) st.latestActivity = upd;
      }
    }
  }

  for (const t of Array.isArray(sourceTasks) ? sourceTasks : []) {
    if (!t || !t.project) continue;
    const st = ensure(t.project);
    if (!st) continue;
    const ts = Number(t.last_at || 0);
    if (ts > st.latestActivity) st.latestActivity = ts;
    if (t.state !== 'closed') {
      st.openCount += 1;
      const stage = blueprint
        ? resolveStageForBlueprint(t, blueprint, { activeWorkers: options.activeWorkers })
        : classifyStage(t, { activeWorkers: options.activeWorkers });
      if (isStageActiveInGeom(stage, geom)) st.activeTaskCount += 1;
      if (isStageAlert(stage)) st.alertTaskCount += 1;
    } else if (ts >= recentCutoff) {
      st.hasRecentClosed = true;
    }
  }
  for (const [proj, list] of workersByProject) {
    const st = ensure(proj);
    if (st) st.liveWorkerCount = list.length;
  }

  const tierOf = proj => {
    const st = stats.get(proj);
    if (!st) return 3;
    if (st.liveWorkerCount > 0) return 0;
    if (st.activeTaskCount > 0) return 1;
    if (st.openCount > 0) return 2;
    return 3;
  };
  const cmpProjects = (a, b) => {
    const ta = tierOf(a);
    const tb = tierOf(b);
    if (ta !== tb) return ta - tb;
    const la = stats.get(a)?.latestActivity || 0;
    const lb = stats.get(b)?.latestActivity || 0;
    if (la !== lb) return lb - la;
    return a.localeCompare(b);
  };

  const allProjs = [...stats.keys()];
  const filterProjects = allProjs
    .filter(p => {
      const st = stats.get(p);
      if (archivedSet.has(p) && st.openCount === 0 && st.liveWorkerCount === 0) return false;
      return true;
    })
    .sort(cmpProjects);

  const devLineProjects = allProjs
    .filter(p => {
      if (nonDevSet.has(p)) return false;
      const st = stats.get(p);
      if (explicitArchivedSet.has(p)) return false;
      if (archivedSet.has(p) && st.openCount === 0 && st.liveWorkerCount === 0) return false;
      return st.openCount > 0 || st.liveWorkerCount > 0 || st.hasRecentClosed || st.isRegisteredActive;
    })
    .sort(cmpProjects);

  return { devLineProjects, filterProjects, workersByProject, projectStats: stats };
}

function isFloorItemLive(item, projectStats) {
  if (item && typeof item === 'object') {
    if (item.live != null) return Boolean(item.live);
    if (item.active != null) return Boolean(item.active);
    if ((Number(item.liveWorkerCount) || 0) > 0 || (Number(item.activeTaskCount) || 0) > 0) return true;
  }
  const id = typeof item === 'string' ? item : String(item?.id || item?.project || '');
  const st = projectStats instanceof Map
    ? projectStats.get(id)
    : (projectStats && typeof projectStats === 'object' ? projectStats[id] : null);
  if (!st) return false;
  return (Number(st.liveWorkerCount) || 0) > 0
    || (Number(st.activeTaskCount) || 0) > 0
    || Boolean(st.live)
    || Boolean(st.active);
}

function isFloorItemAlert(item, projectStats) {
  if (item && typeof item === 'object') {
    if (item.alert != null) return Boolean(item.alert);
    if (item.hasAlert != null) return Boolean(item.hasAlert);
    if ((Number(item.alertTaskCount) || 0) > 0 || (Number(item.alertCount) || 0) > 0) return true;
  }
  const id = typeof item === 'string' ? item : String(item?.id || item?.project || '');
  const st = projectStats instanceof Map
    ? projectStats.get(id)
    : (projectStats && typeof projectStats === 'object' ? projectStats[id] : null);
  if (!st) return false;
  return (Number(st.alertTaskCount) || 0) > 0
    || (Number(st.alertCount) || 0) > 0
    || Boolean(st.alert)
    || Boolean(st.hasAlert);
}

// Pure multi-floor pagination for Bay 1 dev-line projects (8 desks per floor).
// Automatically clamps out-of-range floorIndex and summarizes per-floor live & alert counts.
export function paginateDevProjects(projects = [], floorIndex = 0, floorSize = DEV_FLOOR_SIZE, projectStats = null) {
  const list = Array.isArray(projects) ? projects : [];
  const size = Math.max(1, Math.floor(Number(floorSize) || DEV_FLOOR_SIZE));
  const totalFloors = Math.max(1, Math.ceil(list.length / size));
  const rawFloor = Number.isFinite(Number(floorIndex)) ? Math.floor(Number(floorIndex)) : 0;
  const floor = Math.min(totalFloors - 1, Math.max(0, rawFloor));

  const floorMeta = [];
  for (let f = 0; f < totalFloors; f += 1) {
    const slice = list.slice(f * size, (f + 1) * size);
    let liveCount = 0;
    let alertCount = 0;
    for (const item of slice) {
      if (isFloorItemLive(item, projectStats)) liveCount += 1;
      if (isFloorItemAlert(item, projectStats)) alertCount += 1;
    }
    floorMeta.push({
      index: f,
      label: `${f + 1}F`,
      count: slice.length,
      liveCount,
      alertCount,
    });
  }

  const pageItems = list.slice(floor * size, (floor + 1) * size);
  let otherFloorActiveCount = 0;
  let otherFloorAlertCount = 0;
  for (const fm of floorMeta) {
    if (fm.index !== floor) {
      otherFloorActiveCount += fm.liveCount;
      otherFloorAlertCount += fm.alertCount;
    }
  }

  return {
    floor,
    totalFloors,
    pageItems,
    otherFloorActiveCount,
    otherFloorAlertCount,
    floorMeta,
  };
}

export function filterRosterEntries(entries = [], query = '') {
  const list = Array.isArray(entries) ? entries : [];
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return list.slice();
  return list.filter(item => {
    if (!item || typeof item !== 'object') return false;
    const id = String(item.id || '').toLowerCase();
    const label = String(item.label || '').toLowerCase();
    const desc = String(item.description || '').toLowerCase();
    return id.includes(needle) || label.includes(needle) || desc.includes(needle);
  });
}

function stepIndexFor(task, stage, isSeven = false) {
  const off = isSeven ? 1 : 0;
  if (stage === 'dispatch') return 0;
  if (stage === 'decision' || stage === 'blocked' || stage === 'alert') {
    const taskSt = normalizeWorkStage(task?.live_stage || task?.stage);
    if (taskSt === 'dispatch') return 0;
    if (taskSt === 'deploy') return 4 + off;
    const seg = String(task?.segment || '');
    if (seg === 'spec') return off;
    if (seg === 'ship') return 3 + off;
    return 1 + off;
  }
  const base = (STAGE_META[stage] && STAGE_META[stage].stepIndex) ?? 1;
  return base + off;
}

function stepIndexForFast(task, stage, isSeven = false) {
  const off = isSeven ? 1 : 0;
  if (stage === 'dispatch') return 0;
  if (stage === 'spec') return off;
  if (stage === 'dev') return 1 + off;
  if (stage === 'test') return 2 + off;
  if (stage === 'review' || stage === 'deploy' || stage === 'done') return 3 + off;
  if (stage === 'decision' || stage === 'blocked' || stage === 'alert') {
    const taskSt = normalizeWorkStage(task?.live_stage || task?.stage);
    if (taskSt === 'dispatch') return 0;
    const seg = String(task?.segment || '');
    if (seg === 'spec') return off;
    if (task?.pr_ci === 'fail' || task?.pr_ci === 'conflict') return 2 + off;
    if (seg === 'ship') return 3 + off;
    return 1 + off;
  }
  return 1 + off;
}

// ---------------------------------------------------------------- DOM & SVG helpers

const PALETTE = Object.freeze({
  K: 'var(--st-ink)',
  M: 'var(--st-bot-metal)',
  S: 'var(--st-bot-shade)',
  D: 'var(--st-desk)',
  T: 'var(--st-desk-top)',
  C: 'var(--st-crt)',
  F: 'var(--st-crt-frame)',
  P: 'var(--st-paper)',
  A: 'var(--st-stage)',
  H: 'var(--st-stage-hi)',
  G: 'var(--gold)',
  R: 'var(--danger)',
  B: 'var(--accent)',
  O: 'var(--ok)',
});

function el(doc, tag, cls, text) {
  const n = doc.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function svgEl(doc, tag, attrs) {
  const n = doc.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
}

function addPixels(doc, parent, rects) {
  for (const [x, y, w, h, c] of rects) {
    parent.append(svgEl(doc, 'rect', { x, y, width: w, height: h, fill: PALETTE[c] || c }));
  }
}

function pixelGroup(doc, cls, rects) {
  const g = svgEl(doc, 'g', cls ? { class: cls } : {});
  addPixels(doc, g, rects);
  return g;
}

// 24x24 8-bit pixel miniatures for workstation cards & idle bench.
function buildSceneSvg(doc, kind, size = 60) {
  const svg = svgEl(doc, 'svg', {
    class: 'st-scene st-scene-' + kind,
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    'aria-hidden': 'true',
    'shape-rendering': 'crispEdges',
  });

  if (kind === 'dev') {
    svg.append(
      pixelGroup(doc, null, [
        [0, 18, 24, 1, 'K'], [0, 19, 24, 2, 'T'], [1, 21, 2, 3, 'D'], [21, 21, 2, 3, 'D'], [3, 21, 18, 1, 'K'],
        [12, 7, 11, 9, 'K'], [13, 8, 9, 7, 'F'], [14, 9, 7, 5, 'C'],
        [16, 16, 3, 2, 'K'], [15, 17, 5, 1, 'F'], [11, 17, 8, 1, 'M'],
      ]),
      pixelGroup(doc, 'st-anim-code-1', [[15, 10, 4, 1, 'H'], [15, 12, 5, 1, 'G']]),
      pixelGroup(doc, 'st-anim-code-2', [[15, 11, 3, 1, 'P'], [16, 13, 4, 1, 'H']]),
      pixelGroup(doc, null, [
        [5, 4, 1, 2, 'K'], [2, 6, 7, 6, 'K'], [3, 7, 5, 4, 'M'], [4, 8, 4, 2, 'C'],
        [3, 12, 5, 6, 'K'], [4, 13, 3, 4, 'A'], [4, 15, 3, 1, 'G'],
      ]),
      pixelGroup(doc, 'st-anim-blink', [[5, 8, 1, 1, 'H'], [7, 8, 1, 1, 'H'], [5, 3, 1, 1, 'H']]),
      pixelGroup(doc, 'st-anim-hand-l', [[8, 15, 3, 2, 'M'], [10, 16, 2, 1, 'K']]),
      pixelGroup(doc, 'st-anim-hand-r', [[8, 13, 3, 2, 'S'], [10, 14, 2, 1, 'K']]),
      pixelGroup(doc, 'st-anim-spark', [[17, 2, 1, 3, 'G'], [16, 3, 3, 1, 'G'], [17, 3, 1, 1, 'P']]),
    );
    return svg;
  }

  if (kind === 'test') {
    svg.append(
      pixelGroup(doc, null, [
        [0, 18, 24, 1, 'K'], [0, 19, 24, 2, 'T'], [1, 21, 2, 3, 'D'], [21, 21, 2, 3, 'D'],
        [1, 7, 7, 6, 'K'], [2, 8, 5, 4, 'M'], [1, 9, 7, 2, 'A'], [2, 9, 2, 2, 'C'], [5, 9, 2, 2, 'C'],
        [2, 13, 5, 5, 'K'], [3, 14, 3, 3, 'A'], [7, 15, 2, 2, 'M'],
        [12, 10, 2, 3, 'K'], [12, 11, 2, 2, 'P'], [11, 13, 4, 1, 'K'], [10, 14, 6, 4, 'K'],
        [11, 14, 4, 3, 'A'], [11, 14, 4, 1, 'H'], [11, 15, 1, 1, 'P'],
        [17, 5, 6, 11, 'K'], [18, 6, 4, 9, 'F'], [19, 16, 2, 2, 'K'],
      ]),
      pixelGroup(doc, 'st-anim-blink', [[2, 9, 1, 1, 'H'], [5, 9, 1, 1, 'H']]),
      pixelGroup(doc, 'st-anim-bub-1', [[12, 12, 1, 1, 'H']]),
      pixelGroup(doc, 'st-anim-bub-2', [[13, 9, 1, 1, 'H']]),
      pixelGroup(doc, 'st-anim-bub-3', [[11, 7, 2, 2, 'H']]),
      pixelGroup(doc, 'st-anim-led-1', [[19, 7, 2, 2, 'H']]),
      pixelGroup(doc, 'st-anim-led-2', [[19, 10, 2, 2, 'H']]),
      pixelGroup(doc, 'st-anim-led-3', [[19, 13, 2, 2, 'H']]),
    );
    return svg;
  }

  if (kind === 'review') {
    svg.append(
      pixelGroup(doc, null, [
        [0, 18, 24, 1, 'K'], [0, 19, 24, 2, 'T'], [1, 21, 2, 3, 'D'], [21, 21, 2, 3, 'D'],
        [2, 5, 7, 2, 'K'], [3, 5, 5, 1, 'A'], [2, 6, 7, 1, 'H'],
        [2, 7, 7, 5, 'K'], [3, 8, 5, 3, 'M'], [4, 9, 4, 2, 'C'],
        [3, 12, 5, 6, 'K'], [4, 13, 3, 4, 'A'], [4, 13, 3, 1, 'P'],
        [11, 5, 11, 13, 'K'], [12, 6, 9, 11, 'P'],
        [13, 8, 7, 1, 'S'], [13, 10, 5, 1, 'S'], [13, 12, 6, 1, 'S'], [13, 14, 4, 1, 'S'],
        [18, 14, 2, 2, 'A'],
      ]),
      pixelGroup(doc, 'st-anim-blink', [[5, 9, 1, 1, 'H'], [7, 9, 1, 1, 'H']]),
      pixelGroup(doc, 'st-anim-scan', [[12, 7, 9, 1, 'H']]),
      pixelGroup(doc, 'st-anim-lens', [
        [12, 8, 5, 1, 'A'], [12, 12, 5, 1, 'A'], [12, 8, 1, 5, 'A'], [16, 8, 1, 5, 'A'],
        [13, 9, 1, 1, 'H'], [14, 9, 1, 1, 'P'],
        [10, 13, 2, 1, 'K'], [9, 14, 2, 1, 'K'], [8, 15, 2, 1, 'A'],
      ]),
    );
    return svg;
  }

  if (kind === 'deploy') {
    svg.append(
      pixelGroup(doc, null, [
        [0, 18, 24, 1, 'K'], [0, 19, 24, 2, 'T'], [1, 21, 2, 3, 'D'], [21, 21, 2, 3, 'D'],
        [1, 7, 7, 6, 'K'], [2, 8, 5, 4, 'M'], [2, 8, 5, 1, 'A'], [3, 9, 4, 2, 'C'],
        [1, 9, 1, 2, 'G'], [7, 9, 1, 2, 'G'],
        [2, 13, 5, 5, 'K'], [3, 14, 3, 3, 'A'], [7, 15, 3, 2, 'M'],
        [11, 13, 4, 5, 'K'], [12, 14, 2, 3, 'C'],
        [16, 4, 7, 14, 'K'], [17, 5, 5, 12, 'F'],
        [18, 6, 3, 2, 'C'], [18, 9, 3, 2, 'C'], [18, 12, 3, 2, 'C'], [18, 15, 3, 1, 'C'],
      ]),
      pixelGroup(doc, 'st-anim-blink', [[4, 9, 1, 1, 'H'], [6, 9, 1, 1, 'H'], [4, 6, 2, 1, 'O']]),
      pixelGroup(doc, 'st-anim-led-1', [[20, 6, 1, 2, 'O'], [12, 15, 2, 1, 'H']]),
      pixelGroup(doc, 'st-anim-led-2', [[20, 9, 1, 2, 'G']]),
      pixelGroup(doc, 'st-anim-led-3', [[20, 12, 1, 2, 'O']]),
    );
    return svg;
  }

  if (kind === 'dispatch' || kind === 'spec') {
    svg.append(
      pixelGroup(doc, null, [
        [12, 17, 1, 5, 'K'], [20, 17, 1, 5, 'K'], [16, 17, 1, 4, 'D'],
        [10, 16, 13, 1, 'K'], [11, 16, 11, 1, 'T'],
        [10, 4, 13, 12, 'K'], [11, 5, 11, 10, 'A'],
        [12, 6, 3, 2, 'P'], [18, 6, 3, 2, 'P'], [15, 7, 3, 1, 'H'],
        [15, 10, 4, 3, 'P'], [13, 8, 1, 3, 'H'], [13, 11, 2, 1, 'H'],
        [1, 6, 7, 6, 'K'], [2, 7, 5, 4, 'M'], [2, 7, 5, 1, 'A'], [3, 8, 4, 2, 'C'],
        [2, 12, 5, 6, 'K'], [3, 13, 3, 4, 'A'], [3, 18, 1, 3, 'K'], [5, 18, 1, 3, 'K'],
      ]),
      pixelGroup(doc, 'st-anim-blink', [[4, 9, 1, 1, 'H'], [6, 9, 1, 1, 'H']]),
      pixelGroup(doc, 'st-anim-draw-arm', [[7, 12, 3, 2, 'M'], [9, 11, 2, 1, 'G']]),
      pixelGroup(doc, 'st-anim-cursor', [[16, 10, 2, 2, 'G']]),
    );
    return svg;
  }

  if (kind === 'decision' || kind === 'blocked' || kind === 'alert') {
    svg.append(
      pixelGroup(doc, null, [
        [1, 20, 22, 2, 'K'], [2, 21, 20, 1, 'S'],
        [2, 7, 5, 1, 'K'], [3, 4, 3, 3, 'R'], [4, 5, 1, 1, 'P'],
        [3, 9, 7, 5, 'K'], [4, 10, 5, 3, 'M'], [5, 11, 4, 2, 'C'], [5, 11, 1, 1, 'G'], [8, 11, 1, 1, 'G'],
        [4, 14, 5, 5, 'K'], [5, 15, 3, 3, 'R'], [5, 19, 1, 2, 'K'], [7, 19, 1, 2, 'K'],
        [9, 15, 3, 2, 'M'],
      ]),
      pixelGroup(doc, 'st-anim-beacon', [
        [4, 2, 1, 1, 'G'], [1, 4, 1, 1, 'G'], [7, 4, 1, 1, 'G'], [2, 3, 1, 1, 'R'], [6, 3, 1, 1, 'R'],
      ]),
      pixelGroup(doc, 'st-anim-flag', [
        [12, 5, 1, 15, 'K'], [13, 5, 9, 7, 'K'], [14, 6, 7, 5, 'R'],
        [17, 7, 1, 2, 'P'], [17, 10, 1, 1, 'P'], [14, 6, 1, 1, 'G'], [20, 6, 1, 1, 'G'],
      ]),
    );
    return svg;
  }

  svg.append(
    pixelGroup(doc, null, [
      [1, 16, 22, 1, 'K'], [1, 17, 22, 2, 'T'], [2, 19, 2, 4, 'D'], [20, 19, 2, 4, 'D'],
      [14, 8, 8, 8, 'K'], [15, 9, 6, 6, 'F'], [16, 10, 4, 4, 'C'],
      [10, 13, 3, 3, 'K'], [11, 14, 1, 1, 'P'], [13, 14, 1, 1, 'K'],
      [2, 10, 7, 6, 'K'], [3, 11, 5, 4, 'M'], [4, 13, 2, 1, 'C'], [7, 13, 1, 1, 'C'],
      [3, 15, 6, 1, 'B'],
    ]),
    pixelGroup(doc, 'st-anim-standby', [[19, 14, 1, 1, 'G']]),
    pixelGroup(doc, 'st-anim-zzz-1', [[9, 7, 3, 1, 'B'], [10, 8, 1, 1, 'B'], [9, 9, 3, 1, 'B']]),
    pixelGroup(doc, 'st-anim-zzz-2', [[12, 3, 4, 1, 'H'], [14, 4, 1, 1, 'H'], [13, 5, 1, 1, 'H'], [12, 6, 4, 1, 'H']]),
  );
  return svg;
}

function buildBeaconSvg(doc, isActive) {
  const svg = svgEl(doc, 'svg', {
    class: 'st-beacon' + (isActive ? ' is-active' : ' is-idle'),
    width: 24,
    height: 24,
    viewBox: '0 0 16 16',
    'aria-hidden': 'true',
    'shape-rendering': 'crispEdges',
  });
  svg.append(
    pixelGroup(doc, null, [
      [3, 13, 10, 2, 'K'], [4, 11, 8, 2, 'F'], [5, 7, 6, 4, 'K'], [6, 8, 4, 2, isActive ? 'B' : 'S'],
      [6, 4, 4, 3, 'K'], [7, 5, 2, 2, isActive ? 'G' : 'M'],
    ]),
    pixelGroup(doc, 'st-beacon-rays', [
      [7, 1, 2, 2, isActive ? 'R' : 'S'],
      [3, 4, 2, 1, isActive ? 'G' : 'S'],
      [11, 4, 2, 1, isActive ? 'G' : 'S'],
      [4, 2, 1, 1, isActive ? 'B' : 'S'],
      [11, 2, 1, 1, isActive ? 'B' : 'S'],
    ]),
  );
  return svg;
}

function buildMiniBotSvg(doc, paused) {
  const svg = svgEl(doc, 'svg', {
    class: 'st-mini-bot',
    width: 18,
    height: 18,
    viewBox: '0 0 12 12',
    'aria-hidden': 'true',
    'shape-rendering': 'crispEdges',
  });
  addPixels(doc, svg, [
    [5, 1, 2, 1, 'K'],
    [2, 2, 8, 6, 'K'], [3, 3, 6, 4, 'M'],
    [4, 4, 1, 2, paused ? 'G' : 'C'], [7, 4, 1, 2, paused ? 'G' : 'C'],
    [3, 8, 6, 3, 'K'], [4, 9, 4, 1, paused ? 'G' : 'B'],
  ]);
  return svg;
}

function buildCheckSvg(doc) {
  const svg = svgEl(doc, 'svg', {
    class: 'st-pipe-ic',
    width: 10,
    height: 10,
    viewBox: '0 0 8 8',
    'aria-hidden': 'true',
    'shape-rendering': 'crispEdges',
  });
  addPixels(doc, svg, [
    [1, 4, 1, 1, 'currentColor'], [2, 5, 1, 1, 'currentColor'],
    [3, 6, 1, 1, 'currentColor'], [4, 5, 1, 1, 'currentColor'],
    [5, 4, 1, 1, 'currentColor'], [6, 3, 1, 1, 'currentColor'],
    [7, 2, 1, 1, 'currentColor'],
  ]);
  return svg;
}

function buildChevronSvg(doc) {
  const svg = svgEl(doc, 'svg', {
    class: 'st-pipe-chev',
    width: 10,
    height: 10,
    viewBox: '0 0 8 8',
    'aria-hidden': 'true',
    'shape-rendering': 'crispEdges',
  });
  addPixels(doc, svg, [
    [1, 1, 2, 1, 'currentColor'], [2, 2, 2, 1, 'currentColor'],
    [3, 3, 2, 2, 'currentColor'], [2, 5, 2, 1, 'currentColor'],
    [1, 6, 2, 1, 'currentColor'],
  ]);
  return svg;
}

function buildFloorArrowSvg(doc, dir = 'next') {
  const svg = svgEl(doc, 'svg', {
    class: 'st-floor-arrow',
    width: 7,
    height: 9,
    viewBox: '0 0 6 8',
    'aria-hidden': 'true',
    'shape-rendering': 'crispEdges',
  });
  const rects = dir === 'prev'
    ? [[4, 1, 1, 6, 'currentColor'], [3, 2, 1, 4, 'currentColor'], [2, 3, 1, 2, 'currentColor'], [1, 3, 1, 2, 'currentColor']]
    : [[1, 1, 1, 6, 'currentColor'], [2, 2, 1, 4, 'currentColor'], [3, 3, 1, 2, 'currentColor'], [4, 3, 1, 2, 'currentColor']];
  addPixels(doc, svg, rects);
  return svg;
}

function buildCaretDownSvg(doc) {
  const svg = svgEl(doc, 'svg', {
    class: 'st-proj-caret',
    width: 9,
    height: 6,
    viewBox: '0 0 9 6',
    'aria-hidden': 'true',
    'shape-rendering': 'crispEdges',
  });
  addPixels(doc, svg, [
    [1, 1, 7, 1, 'currentColor'],
    [2, 2, 5, 1, 'currentColor'],
    [3, 3, 3, 1, 'currentColor'],
    [4, 4, 1, 1, 'currentColor'],
  ]);
  return svg;
}

function buildSpeakerSvg(doc, isOn) {
  const svg = svgEl(doc, 'svg', {
    class: 'st-sfx-ic',
    width: 13,
    height: 13,
    viewBox: '0 0 12 12',
    'aria-hidden': 'true',
    'shape-rendering': 'crispEdges',
  });
  const base = [
    [1, 4, 2, 4, 'currentColor'],
    [3, 3, 2, 6, 'currentColor'],
    [5, 2, 1, 8, 'currentColor'],
  ];
  const wave = isOn
    ? [[7, 4, 1, 4, 'currentColor'], [9, 3, 1, 6, 'currentColor'], [11, 2, 1, 8, 'currentColor']]
    : [[7, 4, 1, 1, 'currentColor'], [8, 5, 2, 2, 'currentColor'], [10, 4, 1, 1, 'currentColor'], [7, 7, 1, 1, 'currentColor'], [10, 7, 1, 1, 'currentColor']];
  addPixels(doc, svg, [...base, ...wave]);
  return svg;
}

function buildLockTinySvg(doc) {
  const svg = svgEl(doc, 'svg', {
    class: 'st-tiny-ic st-ic-lock',
    width: 11,
    height: 11,
    viewBox: '0 0 10 10',
    'aria-hidden': 'true',
    'shape-rendering': 'crispEdges',
  });
  addPixels(doc, svg, [
    [3, 1, 4, 1, 'currentColor'],
    [3, 2, 1, 2, 'currentColor'],
    [6, 2, 1, 2, 'currentColor'],
    [2, 4, 6, 5, 'currentColor'],
    [4, 6, 2, 2, 'var(--bg-surface)'],
  ]);
  return svg;
}

function buildHelmetSwatchSvg(doc, helmet, size = 16) {
  const h = helmet || { fill: '#1851a8', hi: '#4b86e3', shade: '#0f3470', visor: '#182438' };
  const svg = svgEl(doc, 'svg', {
    class: 'st-emp-helmet',
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    'aria-hidden': 'true',
    'shape-rendering': 'crispEdges',
  });
  addPixels(doc, svg, [
    [4, 1, 8, 1, 'K'],
    [2, 2, 2, 1, 'K'], [4, 2, 8, 1, h.hi], [12, 2, 2, 1, 'K'],
    [1, 3, 1, 5, 'K'], [2, 3, 2, 2, h.hi], [4, 3, 10, 4, h.fill], [14, 3, 1, 5, 'K'],
    [2, 5, 2, 2, h.fill], [12, 5, 2, 2, h.shade],
    [1, 7, 14, 1, h.shade],
    [1, 8, 14, 1, 'K'],
    [2, 9, 1, 5, 'K'], [3, 9, 10, 5, 'M'], [13, 9, 1, 5, 'K'],
    [4, 10, 8, 3, h.visor],
    [5, 11, 2, 1, h.hi], [9, 11, 2, 1, h.hi],
    [3, 14, 10, 1, 'K'],
  ]);
  return svg;
}

// ---------------------------------------------------------------- Live elapsed formatting

export function formatLiveElapsedZh(ts, mode, nowSec = Date.now() / 1000) {
  if (!Number.isFinite(Number(ts))) return '—';
  const diff = Math.max(0, Math.floor(nowSec - Number(ts)));
  if (mode === 'active') {
    if (diff < 10) return tr('studio.elapsed.just_now');
    return tr('studio.elapsed.running', { dur: studioFormatDur(diff) });
  }
  return studioFormatRel(Number(ts), nowSec);
}

// Lightweight DOM-only timer ticker: updates elapsed text nodes without restarting canvas/SVG motion.
export function tickStudioTimers(container, nowSec = Date.now() / 1000) {
  if (!container || typeof container.querySelectorAll !== 'function') return;
  for (const node of container.querySelectorAll('.st-elapsed[data-ts]')) {
    const ts = Number(node.dataset.ts);
    const mode = node.dataset.liveMode || 'relative';
    node.textContent = formatLiveElapsedZh(ts, mode, nowSec);
  }
}

// ---------------------------------------------------------------- Cards & sections

// 10x10 crisp 8-bit status icons (alert / hourglass / clock) — zero Unicode So symbols.
function buildTinyIconSvg(doc, kind) {
  const svg = svgEl(doc, 'svg', {
    class: 'st-tiny-ic st-ic-' + kind,
    width: 11,
    height: 11,
    viewBox: '0 0 10 10',
    'aria-hidden': 'true',
    'shape-rendering': 'crispEdges',
  });
  if (kind === 'alert') {
    addPixels(doc, svg, [
      [4, 1, 2, 1, 'currentColor'],
      [3, 2, 4, 1, 'currentColor'],
      [2, 3, 2, 2, 'currentColor'], [6, 3, 2, 2, 'currentColor'],
      [1, 5, 2, 3, 'currentColor'], [7, 5, 2, 3, 'currentColor'],
      [1, 8, 8, 1, 'currentColor'],
      [4, 4, 2, 2, 'currentColor'], [4, 7, 2, 1, 'currentColor'],
    ]);
  } else if (kind === 'hourglass') {
    addPixels(doc, svg, [
      [2, 1, 6, 1, 'currentColor'],
      [3, 2, 4, 1, 'currentColor'],
      [4, 3, 2, 4, 'currentColor'],
      [3, 7, 4, 1, 'currentColor'],
      [2, 8, 6, 1, 'currentColor'],
    ]);
  } else {
    addPixels(doc, svg, [
      [3, 1, 4, 1, 'currentColor'],
      [2, 2, 1, 1, 'currentColor'], [7, 2, 1, 1, 'currentColor'],
      [1, 3, 1, 4, 'currentColor'], [8, 3, 1, 4, 'currentColor'],
      [2, 7, 1, 1, 'currentColor'], [7, 7, 1, 1, 'currentColor'],
      [3, 8, 4, 1, 'currentColor'],
      [4, 3, 1, 3, 'currentColor'], [5, 5, 2, 1, 'currentColor'],
    ]);
  }
  return svg;
}

function stallLabelFor(task) {
  const r = String(task?.stall_reason || '');
  if (r && STALL_REASON_ZH[r]) return stallReasonLabel(r);
  if (task?.pr_ci === 'fail') return prCiLabel('fail');
  if (task?.pr_ci === 'conflict') return prCiLabel('conflict');
  if (task?.live_state === 'starved') return stallReasonLabel('starved_project_idle');
  return tr('stall.fallback');
}

function buildComplexityBadge(doc, raw) {
  const tier = normalizeComplexity(raw);
  if (!tier) return null;
  const badge = el(doc, 'span', 'st-tier st-tier-' + tier.toLowerCase(), tier);
  badge.dataset.complexity = tier;
  badge.title = studioComplexityTitle(tier);
  return badge;
}

function buildEpicProgressBadge(doc, task, splitEpicMap, compact = false) {
  if (!task || !task.parent || !(splitEpicMap instanceof Map)) return null;
  const parentId = String(task.parent).trim();
  if (!parentId) return null;
  const info = splitEpicMap.get(parentId);
  if (!info) return null;
  const rawTitle = String(info.parentTask?.title || info.parentTask?.id || parentId).trim();
  const maxLen = compact ? 18 : 24;
  const shortTitle = rawTitle.length > maxLen ? rawTitle.slice(0, maxLen) + '…' : rawTitle;
  const row = el(doc, 'div', 'st-epic-badge' + (compact ? ' is-compact' : ''));
  row.dataset.parentId = String(info.parentTask?.id || parentId);
  row.dataset.epicProgress = `${info.done}/${info.total}`;
  row.title = tr('studio.epic.title', { title: rawTitle, done: info.done, total: info.total });
  row.append(
    el(doc, 'span', 'st-epic-count', tr('studio.epic.count', { done: info.done, total: info.total })),
    el(doc, 'span', 'st-epic-sep', ' · '),
    el(doc, 'span', 'st-epic-title', shortTitle),
  );
  return row;
}

function renderPipeline(doc, task, stage, geom = null) {
  const isGolden = !geom || geom.isGoldenSoftware;
  const complexity = normalizeComplexity(task?.complexity);
  const fastList = Array.isArray(geom?.blueprint?.fast_tracks) ? geom.blueprint.fast_tracks : ['C0', 'C1'];
  const matchesFast = Boolean(complexity) && (isGolden ? isFastTrackComplexity(complexity) : fastList.includes(complexity));

  let steps;
  let idx;
  let fastTrack = false;
  if (isGolden) {
    const isSeven = Boolean(geom?.isGoldenSoftware7);
    fastTrack = matchesFast && stage !== 'deploy';
    steps = studioPipeSteps(fastTrack, isSeven);
    idx = fastTrack ? stepIndexForFast(task, stage, isSeven) : stepIndexFor(task, stage, isSeven);
  } else {
    const reviewIdx = geom.stages.findIndex(s => s.staffing !== 'terminal' && s.state_hint === 'review');
    const canSkipReview = matchesFast && reviewIdx >= 0 && geom.stages.length > 3;
    fastTrack = canSkipReview;
    const shownStages = canSkipReview ? geom.stages.filter((_, i) => i !== reviewIdx) : geom.stages;
    steps = shownStages.map(s => s.short_label || s.label);
    const rawBay = bayIndexForStage(task, stage, geom);
    const mapped = shownStages.findIndex(s => s.index === rawBay);
    idx = mapped >= 0 ? mapped : Math.min(shownStages.length - 1, Math.max(0, rawBay > reviewIdx && canSkipReview ? rawBay - 1 : rawBay));
  }

  const bar = el(doc, 'div', 'st-pipe' + (fastTrack ? ' is-fast-track' : ''));
  bar.dataset.pipelineMode = fastTrack ? 'fast' : 'full';
  bar.setAttribute('aria-label', fastTrack ? tr('studio.pipe.aria_fast') : tr('studio.pipe.aria'));
  const isAlert = isStageAlert(stage);
  steps.forEach((label, i) => {
    if (i > 0) bar.append(el(doc, 'span', 'st-pipe-link' + (i <= idx ? ' is-done' : '')));
    const cls = i < idx ? 'st-step is-past' : i === idx ? ('st-step is-now' + (isAlert ? ' is-alert' : '')) : 'st-step is-next';
    const step = el(doc, 'span', cls);
    if (i === idx) step.setAttribute('aria-current', 'step');
    const box = el(doc, 'span', 'st-step-box');
    if (i < idx) box.append(buildCheckSvg(doc));
    else if (i === idx) box.append(buildChevronSvg(doc));
    step.append(box, el(doc, 'span', 'st-step-lbl', label));
    bar.append(step);
  });
  if (fastTrack) {
    const fastTag = el(doc, 'span', 'st-pipe-fast-tag', tr('studio.pipe.fast_tag'));
    fastTag.title = tr('studio.pipe.fast_title');
    bar.append(fastTag);
  }
  return bar;
}

function openTaskSafe(task, handlers) {
  if (!task) return;
  if (task._untrackedLive) {
    if (handlers.onUntrackedLiveClick) handlers.onUntrackedLiveClick(task);
    else if (handlers.onNotice) handlers.onNotice(tr('studio.untracked.notice'));
    return;
  }
  if (task._demo) {
    if (handlers.onDemoTaskClick) handlers.onDemoTaskClick(task);
    else if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_item'));
    return;
  }
  if (handlers.onOpenTask) handlers.onOpenTask(task.id);
}

function attachCardActivate(node, task, handlers) {
  node.tabIndex = 0;
  node.setAttribute('role', 'button');
  node.dataset.id = task.id;
  node.addEventListener('click', () => openTaskSafe(task, handlers));
  node.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openTaskSafe(task, handlers);
    }
  });
}

function filterMatchedTaskWorkers(workers, task) {
  if (!Array.isArray(workers) || !workers.length || !task) return [];
  const tid = task.id ? String(task.id).trim() : '';
  const liveWt = task.live_worker ? String(task.live_worker).trim() : '';
  const byTid = tid
    ? workers.filter(w => w && typeof w === 'object' && String(w.task_id || '').trim() === tid)
    : [];
  if (byTid.length > 0) return byTid;
  if (task.live_state === 'live' && liveWt) {
    return workers.filter(w => {
      if (!w) return false;
      if (typeof w === 'object' && String(w.task_id || '').trim()) return false;
      const label = typeof w === 'string'
        ? w.trim()
        : String(w.worktree || w.worker || w.name || w.handle || w.label || '').trim();
      return label === liveWt;
    });
  }
  return [];
}

function collectLiveWorkerLabels(liveWorkers = [], fallbackWorker = null) {
  const out = [];
  const add = raw => {
    const s = String(raw || '').trim();
    if (s && !out.includes(s)) out.push(s);
  };
  for (const w of Array.isArray(liveWorkers) ? liveWorkers : []) {
    if (!w) continue;
    add(typeof w === 'string' ? w : (w.worktree || w.worker || w.name || w.handle || w.label || w.task_id));
  }
  if (fallbackWorker) add(fallbackWorker);
  return out;
}

const GOLDEN_WORKER_STAGE_SHORT = Object.freeze({
  spec: '規劃',
  dev: '開發',
  test: '測試',
  review: '審查',
  deploy: '部署',
});

function findStageInGeom(geom, key) {
  if (!key || !geom) return null;
  if (geom.stageIndexByKey instanceof Map && geom.stageIndexByKey.has(key)) {
    return geom.stages?.[geom.stageIndexByKey.get(key)] || null;
  }
  return Array.isArray(geom.stages) ? (geom.stages.find(s => s && s.key === key) || null) : null;
}

export function collectLiveWorkerEntries(liveWorkers = [], fallbackWorker = null, activeGeom = null, sensingRoles = true) {
  if (sensingRoles === false) return [];
  const geom = activeGeom || computePipelineGeometry(DEFAULT_SOFTWARE_BLUEPRINT);
  const out = [];
  const seen = new Set();

  const add = w => {
    if (!w) return;
    const isObj = typeof w === 'object';
    const label = isObj
      ? String(w.label || w.worktree || w.worker || w.name || w.handle || w.task_id || '').trim()
      : String(w).trim();
    if (!label || seen.has(label)) return;
    seen.add(label);

    let stage = '';
    let stageShort = '';
    if (geom.isGoldenSoftware) {
      stage = workerStageOf(isObj && (workerNameOf(w) || w.stage) ? w : label) || 'dev';
      stageShort = GOLDEN_WORKER_STAGE_SHORT[stage] || '';
    } else {
      const rawStage = isObj && typeof w.stage === 'string' ? w.stage.trim().toLowerCase() : '';
      const matchedCustom = findStageInGeom(geom, rawStage);
      if (matchedCustom) {
        stage = matchedCustom.key;
        stageShort = matchedCustom.short_label || matchedCustom.label || '';
      } else {
        const inferred = workerStageOf(isObj && (workerNameOf(w) || w.stage) ? w : label);
        const stObj = findStageInGeom(geom, inferred);
        stage = inferred;
        stageShort = stObj ? (stObj.short_label || stObj.label || '') : '';
      }
    }
    const entry = { label, stage, stageShort };
    if (isObj && w.runner && String(w.runner).trim()) entry.runner = String(w.runner).trim();
    if (isObj && w.host && String(w.host).trim()) entry.host = String(w.host).trim();
    out.push(entry);
  };

  for (const w of Array.isArray(liveWorkers) ? liveWorkers : []) add(w);
  if (fallbackWorker) add(fallbackWorker);
  return out;
}

export function resolveEmployeeHeaderStatus(
  openTasks = [],
  projectWorkers = [],
  agent = null,
  activeGeom = null,
  sensingRoles = null,
) {
  const geom = activeGeom || computePipelineGeometry(DEFAULT_SOFTWARE_BLUEPRINT);
  const useSensing = sensingRoles == null
    ? (geom.isGoldenSoftware || Boolean(geom.blueprint?.sensing?.worktree_roles))
    : Boolean(sensingRoles);
  const ownIdx = Number.isInteger(agent?.bayIndex) ? agent.bayIndex : (geom.perProjectBayIndices?.[0] ?? 1);
  const ownStageObj = geom.stages?.[ownIdx] && geom.stages[ownIdx].staffing !== 'terminal' ? geom.stages[ownIdx] : null;
  const ownStageKey = geom.isGoldenSoftware ? 'dev' : (ownStageObj?.key || geom.stages?.[ownIdx]?.key || 'dev');

  const tasks = (Array.isArray(openTasks) ? openTasks : []).filter(t => t && t.state !== 'closed');
  const workers = Array.isArray(projectWorkers) && projectWorkers.length > 0
    ? projectWorkers
    : (Array.isArray(agent?.liveWorkers) ? agent.liveWorkers : []);
  const fallbackWorker = agent?.task?.live_state === 'live' ? agent.task.live_worker : null;
  const liveEntries = useSensing
    ? collectLiveWorkerEntries(workers, fallbackWorker, geom, true)
    : [];
  const ownLiveEntries = liveEntries.filter(entry => entry.stage === ownStageKey);

  let hasActiveLocalTask = false;
  let hasUnlockedReady = false;
  let hasLockedReady = false;
  let hasWaiting = false;

  for (const t of tasks) {
    const st = resolveStageForBlueprint(t, geom.blueprint, { activeWorkers: useSensing ? workers : [] });
    if (st === ownStageKey || (isStageAlert(st) && bayIndexForStage(t, st, geom) === ownIdx)) {
      hasActiveLocalTask = true;
    }
    if (t.state === 'ready') {
      const unmet = Array.isArray(t.unmet_deps) ? t.unmet_deps : [];
      if (unmet.length > 0) hasLockedReady = true;
      else hasUnlockedReady = true;
    } else if (t.state === 'waiting') {
      hasWaiting = true;
    }
  }

  const stageVerb = st => {
    const raw = String(st?.short_label || st?.label || tr('studio.stage_meta.in_progress')).trim() || tr('studio.stage_meta.in_progress');
    if (getLang() === 'en') return raw;
    return raw.endsWith('中') ? raw : `${raw}中`;
  };
  const hasOnlyGenericUntracked = !hasActiveLocalTask && ownLiveEntries.length > 0 && isGenericUntrackedWorkerList(workers);
  const ownVerb = hasOnlyGenericUntracked
    ? tr('studio.stage_meta.in_progress')
    : (geom.isGoldenSoftware ? tr('studio.stage_meta.dev.label') : stageVerb(ownStageObj));

  if (hasActiveLocalTask || ownLiveEntries.length > 0) {
    return {
      statusText: ownLiveEntries.length >= 2 ? `${ownVerb} ×${ownLiveEntries.length}` : ownVerb,
      statusCls: 'is-live',
    };
  }
  if (hasUnlockedReady) {
    return { statusText: tr('studio.emp.status_ready'), statusCls: 'is-ready' };
  }
  if (hasLockedReady) {
    return { statusText: tr('studio.emp.status_dep'), statusCls: 'is-waiting' };
  }
  if (hasWaiting) {
    return { statusText: tr('studio.emp.status_waiting'), statusCls: 'is-waiting' };
  }
  return { statusText: tr('studio.emp.status_standby'), statusCls: 'is-standby' };
}

export function partitionEmployeeTasks(
  openTasks = [],
  activeGeom = null,
  ownStageKey = null,
  rawWorkers = [],
) {
  const geom = activeGeom || computePipelineGeometry(DEFAULT_SOFTWARE_BLUEPRINT);
  const sensingRoles = geom.isGoldenSoftware || Boolean(geom.blueprint?.sensing?.worktree_roles);
  const defaultOwnIdx = geom.perProjectBayIndices?.[0] ?? 1;
  const effOwnStageKey = String(
    ownStageKey || (geom.isGoldenSoftware ? 'dev' : (geom.stages?.[defaultOwnIdx]?.key || 'dev')),
  ).trim();
  const ownIdx = geom.stageIndexByKey instanceof Map && geom.stageIndexByKey.has(effOwnStageKey)
    ? geom.stageIndexByKey.get(effOwnStageKey)
    : defaultOwnIdx;
  const workers = Array.isArray(rawWorkers) ? rawWorkers : [];
  const opts = { activeWorkers: sensingRoles ? workers : [] };

  const localTasks = [];
  const awayTasks = [];
  for (const t of Array.isArray(openTasks) ? openTasks : []) {
    if (!t || t.state === 'closed') continue;
    const tStage = resolveStageForBlueprint(t, geom.blueprint, opts);
    if (tStage === effOwnStageKey) {
      localTasks.push(t);
    } else if (isStageAlert(tStage)) {
      if (bayIndexForStage(t, tStage, geom) === ownIdx) {
        localTasks.push(t);
      } else {
        awayTasks.push(t);
      }
    } else if (!isStageActiveInGeom(tStage, geom)) {
      localTasks.push(t);
    } else {
      awayTasks.push(t);
    }
  }
  return { localTasks, awayTasks };
}

function buildWorkersRowNode(doc, liveLabels, seenAt, nowSec) {
  const row = el(doc, 'div', 'st-workers-row');
  const head = el(doc, 'span', 'st-live-chip st-live-multi');
  head.append(
    el(doc, 'span', 'st-live-sq'),
    el(doc, 'span', null, `LIVE ×${liveLabels.length}`),
  );
  if (seenAt) head.title = tr('sense.last_seen', { time: studioFormatRel(seenAt, nowSec) });
  row.append(head);
  for (const lbl of liveLabels) {
    row.append(el(doc, 'span', 'st-worker-pill mono', lbl));
  }
  return row;
}

function renderStationCard(doc, task, stage, nowSec, handlers, uiState, onHoverSync, projectWorkers = [], geom = null, splitEpicMap = null) {
  const activeGeom = geom || computePipelineGeometry(DEFAULT_SOFTWARE_BLUEPRINT);
  const meta = getStageVisualMeta(stage, activeGeom);
  const isWorkStage = isStageActiveInGeom(stage, activeGeom) && !isStageAlert(stage);
  const sensingCi = activeGeom.isGoldenSoftware || Boolean(activeGeom.blueprint?.sensing?.pr_ci);
  const sensingRoles = activeGeom.isGoldenSoftware || Boolean(activeGeom.blueprint?.sensing?.worktree_roles);
  const isCiTest = sensingCi && isCiTestingTask(task, stage, isWorkStage ? projectWorkers : []);
  const stageBadgeLabel = isCiTest ? tr('studio.card.ci_testing') : meta.label;
  const accCls = meta.accentIndex >= 0 ? ` st-acc-${meta.accentIndex}` : '';
  const card = el(doc, 'article', `st-station${accCls} st-stage-${stage}` + (isCiTest ? ' is-ci-testing' : ''));
  card.dataset.stage = stage;
  attachCardActivate(card, task, handlers);
  card.setAttribute('aria-label', `${stageBadgeLabel} · ${task.project} · ${task.title}`);

  if (onHoverSync) {
    card.addEventListener('mouseenter', () => onHoverSync(task.id, false));
    card.addEventListener('mouseleave', () => onHoverSync(null, false));
    card.addEventListener('focus', () => onHoverSync(task.id, false));
    card.addEventListener('blur', () => onHoverSync(null, false));
  }

  const head = el(doc, 'div', 'st-station-head');
  const badge = el(doc, 'span', 'st-stage-badge' + (isCiTest ? ' is-ci-testing' : ''));
  badge.append(el(doc, 'span', 'st-blink-sq'), el(doc, 'span', null, stageBadgeLabel));
  const proj = el(doc, 'span', 'st-proj', task.project);
  const prio = el(doc, 'span', 'st-prio p' + task.priority, 'P' + task.priority);
  const tierBadge = buildComplexityBadge(doc, task.complexity);
  const elapsed = el(doc, 'span', 'st-elapsed', formatLiveElapsedZh(task.last_at, 'active', nowSec));
  elapsed.dataset.ts = String(task.last_at ?? '');
  elapsed.dataset.liveMode = 'active';
  head.append(badge, proj, prio);
  if (tierBadge) head.append(tierBadge);
  head.append(el(doc, 'span', 'st-spacer'), elapsed);

  const body = el(doc, 'div', 'st-station-body');
  const stageBox = el(doc, 'div', 'st-pixel-stage');
  stageBox.append(buildSceneSvg(doc, meta.sceneKind || stage, 60));

  const focus = el(doc, 'div', 'st-focus');
  const title = el(doc, 'h3', 'st-title', task.title);
  title.title = task.title;

  const stageWorkers = stage === 'deploy'
    ? (Array.isArray(projectWorkers)
      ? projectWorkers.filter(w => workerStageOf(w) === 'deploy' || (task.id && w && typeof w === 'object' && String(w.task_id || '') === String(task.id)))
      : [])
    : projectWorkers;
  const matchedCardWorkers = isWorkStage && !isCiTest
    ? (sensingRoles ? stageWorkers : filterMatchedTaskWorkers(stageWorkers, task))
    : [];
  const showCardLive = sensingRoles || task.live_state === 'live' || matchedCardWorkers.length > 0;
  const liveLabels = showCardLive
    ? collectLiveWorkerLabels(
      matchedCardWorkers,
      (task.live_state === 'live' || (stage === 'deploy' && task.live_worker)) ? task.live_worker : null,
    )
    : [];
  const runnerHint = (() => {
    for (const w of stageWorkers) {
      if (w && typeof w === 'object' && w.runner) return String(w.runner).trim();
    }
    if (task.runner && !['unknown', 'active', 'idle'].includes(String(task.runner))) {
      return String(task.runner).trim();
    }
    return '';
  })();

  const sub = el(doc, 'div', 'st-sub');
  sub.append(el(doc, 'span', 'st-task-id mono', task.id));
  if (liveLabels.length >= 2) {
    const multiBadge = el(doc, 'span', 'st-live-chip st-live-multi' + (stage === 'deploy' ? ' is-stage-deploy' : ''));
    multiBadge.append(el(doc, 'span', 'st-live-sq'), el(doc, 'span', null, `LIVE ×${liveLabels.length}`));
    if (task.live_seen_at) multiBadge.title = tr('sense.last_seen', { time: studioFormatRel(task.live_seen_at, nowSec) });
    sub.append(multiBadge);
  } else if (showCardLive && (task.live_state === 'live' || liveLabels.length === 1)) {
    const workerText = liveLabels[0] || task.live_worker || '';
    const liveChip = el(doc, 'span', 'st-live-chip' + (stage === 'deploy' ? ' is-stage-deploy' : ''));
    const showSeparateDeployPill = stage === 'deploy' && Boolean(workerText || runnerHint);
    liveChip.append(
      el(doc, 'span', 'st-live-sq'),
      el(doc, 'span', null, showSeparateDeployPill ? 'LIVE' : (workerText ? `LIVE · ${workerText}` : 'LIVE')),
    );
    if (task.live_seen_at) liveChip.title = tr('sense.last_seen', { time: studioFormatRel(task.live_seen_at, nowSec) });
    sub.append(liveChip);
    if (showSeparateDeployPill) {
      if (workerText) {
        sub.append(el(doc, 'span', 'st-worker-pill mono is-stage-deploy', workerText));
      }
      if (runnerHint && runnerHint !== workerText) {
        sub.append(el(doc, 'span', 'st-worker-pill mono is-stage-deploy', runnerHint));
      }
    }
  } else if (task.driver || task.term) {
    const actorText = task.driver && task.term ? `${task.driver} / ${task.term}` : (task.driver || task.term);
    sub.append(el(doc, 'span', 'st-actor mono', actorText));
    if (stage === 'deploy' && runnerHint) {
      sub.append(el(doc, 'span', 'st-worker-pill mono is-stage-deploy', runnerHint));
    }
  }
  if (sensingCi && (task.pr_ci === 'fail' || task.pr_ci === 'conflict')) {
    sub.append(el(doc, 'span', 'st-ci-chip', prCiLabel(task.pr_ci)));
  } else if (isCiTest) {
    sub.append(el(doc, 'span', 'st-ci-chip is-pending', tr('studio.card.ci_auto')));
  }

  focus.append(title, sub);
  const epicBadge = buildEpicProgressBadge(doc, task, splitEpicMap, false);
  if (epicBadge) focus.append(epicBadge);

  if (liveLabels.length >= 2) {
    const workersList = el(doc, 'div', 'st-workers-list');
    for (const lbl of liveLabels) {
      workersList.append(el(doc, 'span', 'st-worker-pill mono', lbl));
    }
    focus.append(workersList);
  }

  const needsAlertStrip = stage === 'alert'
    || task.live_state === 'stalled'
    || (sensingCi && (task.pr_ci === 'fail' || task.pr_ci === 'conflict'));
  if (needsAlertStrip) {
    const strip = el(doc, 'div', 'st-sense-alert');
    const info = el(doc, 'span', 'st-sense-alert-text');
    info.append(buildTinyIconSvg(doc, 'alert'));
    const reasonText = stallLabelFor(task);
    const idleMins = Number.isFinite(Number(task.idle_mins)) ? Number(task.idle_mins) : 0;
    const summary = task.live_state === 'stalled' && idleMins > 0
      ? tr('sense.badge_stuck_dur', { dur: studioFormatDur(idleMins * 60), reason: reasonText })
      : reasonText;
    info.append(doc.createTextNode(' ' + summary));
    strip.append(info);
    if (!task._demo && task.state !== 'closed' && handlers.onNudgeTask) {
      const nudged = Boolean(uiState && uiState.nudgedIds && uiState.nudgedIds.has(task.id));
      const nudgeBtn = el(doc, 'button', 'st-nudge-btn' + (nudged ? ' is-nudged' : ''), nudged ? tr('nudge.done') : tr('nudge.btn'));
      nudgeBtn.type = 'button';
      nudgeBtn.dataset.nudgeTask = task.id;
      nudgeBtn.disabled = nudged;
      nudgeBtn.addEventListener('click', e => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        handlers.onNudgeTask(task, nudgeBtn);
      });
      strip.append(nudgeBtn);
    }
    focus.append(strip);
  }

  const nowBox = el(doc, 'div', 'st-now-box');
  const liveText = String(task.next_action || task.last_action || '').trim() || tr('studio.card.now_empty');
  nowBox.append(el(doc, 'span', 'st-now-tag', tr('studio.card.now_tag')), el(doc, 'p', 'st-now-text', liveText));

  focus.append(nowBox);
  body.append(stageBox, focus);

  const stageActions = getBlueprintStageActions(task, stage, activeGeom);
  const cardActions = el(doc, 'div', 'st-card-actions');
  if (task.state !== 'closed') {
    const nudged = Boolean(uiState && uiState.nudgedIds && uiState.nudgedIds.has(task.id));
    const nudgeQuick = el(doc, 'button', 'st-qact-btn' + (nudged ? ' is-done' : ''), nudged ? tr('nudge.done') : tr('nudge.btn'));
    nudgeQuick.type = 'button';
    nudgeQuick.dataset.cardNudge = task.id;
    nudgeQuick.disabled = nudged;
    nudgeQuick.addEventListener('click', e => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      if (task._demo) {
        if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_nudge'));
        return;
      }
      if (handlers.onNudgeTask) handlers.onNudgeTask(task, nudgeQuick);
    });
    cardActions.append(nudgeQuick);

    const pauseQuick = el(doc, 'button', 'st-qact-btn' + (task.paused ? ' is-warn' : ''), task.paused ? tr('status.resume') : tr('status.pause'));
    pauseQuick.type = 'button';
    pauseQuick.dataset.cardPause = task.id;
    pauseQuick.addEventListener('click', e => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      if (task._demo) {
        if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_pause'));
        return;
      }
      if (handlers.onTogglePause) handlers.onTogglePause(task, pauseQuick);
    });
    cardActions.append(pauseQuick);

    if (stageActions.nextAction) {
      const na = stageActions.nextAction;
      const nextCls = na.isDeploy ? 'is-deploy' : (na.isReview ? 'is-review' : 'is-next');
      const nextQuick = el(doc, 'button', 'st-qact-btn ' + nextCls, na.label);
      nextQuick.type = 'button';
      if (activeGeom.isGoldenSoftware && na.state === 'review') {
        nextQuick.dataset.cardReview = task.id;
      }
      if (activeGeom.isGoldenSoftware && na.stage === 'deploy') {
        nextQuick.dataset.cardDeploy = task.id;
      }
      nextQuick.dataset.cardNext = task.id;
      nextQuick.dataset.nextStage = na.stage;
      nextQuick.dataset.nextState = na.state;
      nextQuick.addEventListener('click', e => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        if (task._demo) {
          if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_action', { action: na.label }));
          return;
        }
        if (handlers.onTaskState) {
          handlers.onTaskState(task, na.state, {
            btn: nextQuick,
            stage: na.stage,
            fromStage: na.fromStage,
            toastText: na.toastText,
          });
        }
      });
      cardActions.append(nextQuick);
    }

    if ((task.state === 'review' || stage === 'deploy') && stageActions.reworkToShelfAction) {
      const rw = stageActions.reworkToShelfAction;
      const rwQuick = el(doc, 'button', 'st-qact-btn is-ready', rw.label);
      rwQuick.type = 'button';
      rwQuick.dataset.cardRework = task.id;
      rwQuick.dataset.nextStage = rw.stage;
      rwQuick.addEventListener('click', e => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        if (task._demo) {
          if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_rework', { action: rw.label }));
          return;
        }
        if (handlers.onTaskState) {
          handlers.onTaskState(task, rw.state, {
            btn: rwQuick,
            stage: rw.stage,
            fromStage: rw.fromStage,
            toastText: rw.toastText,
          });
        }
      });
      cardActions.append(rwQuick);
    }

    const ta = stageActions.terminalAction;
    const closeQuick = el(doc, 'button', 'st-qact-btn is-ship', ta.label);
    closeQuick.type = 'button';
    closeQuick.dataset.cardClose = task.id;
    closeQuick.dataset.nextStage = ta.stage;
    closeQuick.addEventListener('click', e => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      if (task._demo) {
        if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_action', { action: ta.label }));
        return;
      }
      if (handlers.onTaskState) {
        handlers.onTaskState(task, ta.state, {
          btn: closeQuick,
          stage: ta.stage,
          fromStage: ta.fromStage,
          toastText: ta.toastText,
        });
      }
    });
    cardActions.append(closeQuick);
  }
  const detailQuick = el(doc, 'button', 'st-qact-btn is-detail', tr('studio.card.detail'));
  detailQuick.type = 'button';
  detailQuick.dataset.cardDetail = task.id;
  detailQuick.addEventListener('click', e => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    openTaskSafe(task, handlers);
  });
  cardActions.append(detailQuick);

  card.append(head, body, renderPipeline(doc, task, stage, activeGeom), cardActions);
  return card;
}

function renderUntrackedLiveCard(doc, task, stage, onHoverSync, onQuickCreate, geom = null, projectMeta = null, hoverKey = null) {
  const activeGeom = geom || computePipelineGeometry(DEFAULT_SOFTWARE_BLUEPRINT);
  const meta = getTaskStageVisualMeta(task, stage, activeGeom);
  const accCls = meta.accentIndex >= 0 ? ` st-acc-${meta.accentIndex}` : '';
  const card = el(doc, 'article', `st-live-station${accCls} st-stage-${stage} is-untracked-live`);
  card.dataset.id = String(task.id);
  card.dataset.stage = stage;
  card.dataset.untrackedLive = '1';
  if (task.project) card.dataset.project = String(task.project);
  const projDisplay = task.project ? projectDisplayName(task.project, projectMeta) : tr('studio.unclassified');
  card.setAttribute('aria-label', `${meta.label} · ${tr('studio.untracked.badge')} · ${projDisplay} · ${task.title}`);

  const syncId = hoverKey || String(task.id);
  if (onHoverSync) {
    card.addEventListener('mouseenter', () => onHoverSync(syncId, false));
    card.addEventListener('mouseleave', () => onHoverSync(null, false));
    card.addEventListener('focus', () => onHoverSync(syncId, false));
    card.addEventListener('blur', () => onHoverSync(null, false));
  }

  const head = el(doc, 'div', 'st-station-head');
  const badge = el(doc, 'span', 'st-stage-badge');
  badge.append(el(doc, 'span', 'st-blink-sq'), el(doc, 'span', null, meta.label));
  const proj = el(doc, 'span', 'st-proj', projDisplay);
  const untrackedTag = el(doc, 'span', 'st-untracked-badge', tr('studio.untracked.badge'));
  untrackedTag.title = getUntrackedInfoTooltip();
  const ageText = task.age_text ? tr('studio.card.active_age', { age: task.age_text }) : 'LIVE';
  head.append(badge, proj, untrackedTag, el(doc, 'span', 'st-spacer'), el(doc, 'span', 'st-elapsed', ageText));

  const body = el(doc, 'div', 'st-live-body');
  const stageBox = el(doc, 'div', 'st-pixel-stage is-compact');
  stageBox.append(buildSceneSvg(doc, meta.sceneKind || stage, 44));

  const focus = el(doc, 'div', 'st-focus');
  const title = el(doc, 'h3', 'st-title mono', task.title);
  title.title = task.title;
  const sub = el(doc, 'div', 'st-sub');
  const liveChip = el(doc, 'span', 'st-live-chip' + (stage === 'deploy' ? ' is-stage-deploy' : ''));
  liveChip.append(el(doc, 'span', 'st-live-sq'), el(doc, 'span', null, `LIVE · ${task.live_worker || task.title}`));
  sub.append(liveChip);
  if (task.runner) sub.append(el(doc, 'span', 'st-worker-pill mono' + (stage === 'deploy' ? ' is-stage-deploy' : ''), task.runner));
  if (task.host) sub.append(el(doc, 'span', 'st-actor mono', task.host));
  if (task.agent) sub.append(el(doc, 'span', 'st-actor mono', task.agent));
  if (task.pr_num != null && String(task.pr_num).trim()) sub.append(el(doc, 'span', 'st-actor mono', `PR #${task.pr_num}`));
  const note = el(
    doc,
    'p',
    'st-live-note',
    tr('studio.untracked.card_hint'),
  );
  focus.append(title, sub, note);
  body.append(stageBox, focus);

  const cardActions = el(doc, 'div', 'st-card-actions');
  const createBtn = el(doc, 'button', 'st-qact-btn is-create-track', tr('studio.untracked.create_btn'));
  createBtn.type = 'button';
  createBtn.title = task.session_key
    ? tr('studio.untracked.create_title_bound')
    : tr('studio.untracked.create_title_plain');
  createBtn.dataset.untrackedCreate = String(task.live_worker || task.title);
  createBtn.dataset.project = String(task.project || '');
  createBtn.dataset.stage = String(task._hasExplicitStage ? (stage || '') : '');
  if (task.session_key) createBtn.dataset.sessionKey = String(task.session_key);
  createBtn.addEventListener('click', e => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    if (onQuickCreate) onQuickCreate(task, stage, createBtn);
  });
  cardActions.append(createBtn);

  card.append(head, body, cardActions);
  return card;
}

function renderIdleBench(doc, { hasFilter, queueCount, onClearFilters, onNewDraft, onJumpQueue, onToggleDemo }) {
  const box = el(doc, 'div', 'st-idle-bench');
  const frame = el(doc, 'div', 'st-idle-stage');
  frame.append(buildSceneSvg(doc, 'idle', 84));

  const copy = el(doc, 'div', 'st-idle-copy');
  copy.append(
    el(doc, 'h3', 'st-idle-title', hasFilter ? tr('studio.idle.title_filtered') : tr('studio.idle.title_empty')),
    el(doc, 'p', 'st-idle-desc', hasFilter
      ? tr('studio.idle.desc_filtered')
      : queueCount > 0
        ? tr('studio.idle.desc_queue', { count: queueCount })
        : tr('studio.idle.desc_empty')),
  );
  const actions = el(doc, 'div', 'st-idle-actions');
  if (hasFilter && onClearFilters) {
    const clr = el(doc, 'button', 'st-btn primary', tr('studio.idle.show_all'));
    clr.type = 'button';
    clr.addEventListener('click', () => onClearFilters());
    actions.append(clr);
  } else {
    if (queueCount > 0 && onJumpQueue) {
      const qBtn = el(doc, 'button', 'st-btn', tr('studio.idle.view_queue'));
      qBtn.type = 'button';
      qBtn.addEventListener('click', () => onJumpQueue());
      actions.append(qBtn);
    }
    if (onToggleDemo) {
      const demoBtn = el(doc, 'button', 'st-btn', tr('studio.demo.preview_btn'));
      demoBtn.type = 'button';
      demoBtn.addEventListener('click', () => onToggleDemo(true));
      actions.append(demoBtn);
    }
    if (onNewDraft) {
      const dBtn = el(doc, 'button', 'st-btn primary', tr('topbar.new_draft'));
      dBtn.type = 'button';
      dBtn.addEventListener('click', () => onNewDraft());
      actions.append(dBtn);
    }
  }
  copy.append(actions);
  box.append(frame, copy);
  return box;
}

function renderQueueRow(doc, task, stage, handlers, uiState = null, splitEpicMap = null) {
  const isStarved = stage !== 'paused' && task.live_state === 'starved';
  const row = el(
    doc,
    'div',
    'st-q-row' + (stage === 'paused' ? ' is-paused' : '') + (task.live_state === 'queued' ? ' is-queued' : '') + (isStarved ? ' is-starved' : ''),
  );
  attachCardActivate(row, task, handlers);
  const unmet = Array.isArray(task.unmet_deps) ? task.unmet_deps : [];
  const stateLabel = stage === 'paused'
    ? tr('status.paused')
    : task.live_state === 'queued'
      ? tr('studio.queue_state.dep_queue')
      : studioQueueStateLabel(task.state);
  const preview = String(task.next_action || (task.wait_for ? tr('board.waiting_prefix', { text: task.wait_for }) : '') || '').trim();

  const main = el(doc, 'div', 'st-q-main');
  const top = el(doc, 'div', 'st-q-top');
  top.append(
    el(doc, 'span', 'st-q-state' + (stage === 'paused' ? ' is-paused' : ' is-' + task.state), stateLabel),
    el(doc, 'span', 'st-prio p' + task.priority, 'P' + task.priority),
  );
  // The complexity tier, as on the station cards: which waiting task to pick up next depends on it
  const tierBadge = buildComplexityBadge(doc, task.complexity);
  if (tierBadge) top.append(tierBadge);
  top.append(
    el(doc, 'span', 'st-proj', task.project),
    el(doc, 'span', 'st-task-id mono', task.id),
  );
  if (isStarved) {
    const stTag = el(doc, 'span', 'st-q-starved', tr('studio.queue.starved_badge'));
    stTag.title = tr('studio.queue.starved_title');
    top.append(stTag);
  } else if (task.live_state === 'queued' && unmet.length > 0) {
    const depTag = el(doc, 'span', 'st-q-dep');
    const suffix = unmet.length > 1 ? ` +${unmet.length - 1}` : '';
    depTag.append(buildTinyIconSvg(doc, 'hourglass'), doc.createTextNode(' ' + tr('sense.badge_queued', { dep: `${unmet[0]}${suffix}` })));
    depTag.title = tr('sense.badge_queued_title', { list: studioListJoin(unmet) });
    top.append(depTag);
  } else if (task.stall_reason === 'backlog_aging') {
    const ageTag = el(doc, 'span', 'st-q-aging');
    const ageSec = Math.max(3600, (Number(task.idle_mins) || 60) * 60);
    ageTag.append(buildTinyIconSvg(doc, 'clock'), doc.createTextNode(' ' + tr('sense.badge_aging_dur', { dur: studioFormatDur(ageSec) })));
    top.append(ageTag);
  }
  main.append(top, el(doc, 'div', 'st-q-title', task.title));
  const epicBadge = buildEpicProgressBadge(doc, task, splitEpicMap, true);
  if (epicBadge) main.append(epicBadge);
  if (preview) main.append(el(doc, 'div', 'st-q-sub', preview));
  row.append(buildMiniBotSvg(doc, stage === 'paused'), main);
  if (stage === 'paused' && !task._demo && handlers.onTogglePause) {
    const resBtn = el(doc, 'button', 'st-qact-btn is-warn', tr('status.resume'));
    resBtn.type = 'button';
    resBtn.addEventListener('click', e => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      handlers.onTogglePause(task, resBtn);
    });
    row.append(resBtn);
  } else if (isStarved && !task._demo && handlers.onNudgeTask) {
    const nudged = Boolean(uiState && uiState.nudgedIds && uiState.nudgedIds.has(task.id));
    const wakeBtn = el(doc, 'button', 'st-qact-btn ' + (nudged ? 'is-done' : 'is-warn'), nudged ? tr('studio.queue.wake_done') : tr('studio.queue.wake_btn'));
    wakeBtn.type = 'button';
    wakeBtn.disabled = nudged;
    wakeBtn.dataset.queueWake = String(task.id);
    wakeBtn.addEventListener('click', e => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      handlers.onNudgeTask(task, wakeBtn);
    });
    row.append(wakeBtn);
  }
  return row;
}

function renderPulseRow(doc, task, stage, nowSec, handlers, geom = null) {
  const activeGeom = geom || computePipelineGeometry(DEFAULT_SOFTWARE_BLUEPRINT);
  const meta = getStageVisualMeta(stage, activeGeom);
  const sensingCi = activeGeom.isGoldenSoftware || Boolean(activeGeom.blueprint?.sensing?.pr_ci);
  const isCiTest = sensingCi && isCiTestingTask(task, stage);
  const accCls = meta.accentIndex >= 0 ? ` st-acc-${meta.accentIndex}` : '';
  const row = el(doc, 'div', `st-pulse-row${accCls} st-pulse-${stage}`);
  attachCardActivate(row, task, handlers);

  const badge = el(doc, 'span', 'st-pulse-badge', isCiTest ? tr('studio.card.ci_testing') : meta.label);
  const body = el(doc, 'div', 'st-pulse-body');
  const top = el(doc, 'div', 'st-pulse-top');
  top.append(el(doc, 'span', 'st-proj', task.project), el(doc, 'span', 'st-pulse-title', task.title));
  const detail = String(task.last_action || task.next_action || '').trim();
  body.append(top);
  if (detail) body.append(el(doc, 'div', 'st-pulse-sub', detail));

  const ts = el(doc, 'span', 'st-elapsed st-pulse-time', formatLiveElapsedZh(task.last_at, 'relative', nowSec));
  ts.dataset.ts = String(task.last_at ?? '');
  ts.dataset.liveMode = 'relative';

  row.append(badge, body, ts);
  return row;
}

// ---------------------------------------------------------------- Hover Card & Retina Pin Builders

function positionHoverCard(cardEl, cx) {
  const anchorRight = cx > STAGE_W * 0.54;
  if (anchorRight) {
    const rightPct = Math.min(82, Math.max(3, ((STAGE_W - cx + 18) / STAGE_W) * 100));
    cardEl.style.left = 'auto';
    cardEl.style.right = rightPct.toFixed(2) + '%';
  } else {
    const leftPct = Math.min(62, Math.max(2, ((cx + 18) / STAGE_W) * 100));
    cardEl.style.right = 'auto';
    cardEl.style.left = leftPct.toFixed(2) + '%';
  }
  cardEl.style.top = '10px';
}

function updateHoverCard(doc, cardEl, agent, nowSec, projectMeta = null, geom = null) {
  if (!cardEl) return;
  if (!agent) {
    cardEl.hidden = true;
    cardEl.replaceChildren();
    return;
  }
  const activeGeom = geom || computePipelineGeometry(DEFAULT_SOFTWARE_BLUEPRINT);
  const bayStage = activeGeom.stages[agent.bayIndex] || activeGeom.stages[0];
  const perProjSet = new Set(activeGeom.perProjectBayIndices);
  const projLabel = agent.project ? projectDisplayName(agent.project, projectMeta) : '';
  const isPerProjEmp = perProjSet.has(agent.bayIndex) && agent.role === 'project_bot' && Boolean(agent.project);
  const sensingRoles = activeGeom.isGoldenSoftware || Boolean(activeGeom.blueprint?.sensing?.worktree_roles);
  const sensingCi = activeGeom.isGoldenSoftware || Boolean(activeGeom.blueprint?.sensing?.pr_ci);

  if (agent.task) {
    const { task, stage } = agent;
    const meta = getTaskStageVisualMeta(task, stage, activeGeom);
    const isUntracked = Boolean(task._untrackedLive);
    const isCiTest = !isUntracked && sensingCi && isCiTestingTask(task, stage, agent.liveWorkers);
    const stageLabel = isCiTest ? tr('studio.card.ci_testing') : meta.label;
    const roleTag = activeGeom.isGoldenSoftware
      ? (agent.role === 'dispatcher'
        ? (agent.dispatcherLabel || tr('studio.dispatcher_default'))
        : agent.role === 'commander'
          ? (activeGeom.isGoldenSoftware7 ? tr('studio.commander_short') : tr('studio.dispatcher_default'))
          : agent.role === 'architect'
            ? tr('studio.architect_full')
            : agent.role === 'sre'
              ? tr('studio.sre_full')
              : tr('studio.project_station'))
      : (bayStage?.label || tr('studio.station_fallback'));
    const accCls = meta.accentIndex >= 0 ? ` st-acc-${meta.accentIndex}` : '';
    const head = el(doc, 'div', 'st-hc-head');
    head.append(
      el(doc, 'span', `st-hc-badge${accCls} st-stage-${stage}`, `${roleTag} · ${stageLabel}`),
      el(doc, 'span', 'st-proj', task.project ? projectDisplayName(task.project, projectMeta) : tr('studio.unclassified')),
    );
    if (isUntracked) {
      const uBadge = el(doc, 'span', 'st-untracked-badge', tr('studio.untracked.badge'));
      uBadge.title = getUntrackedInfoTooltip();
      head.append(uBadge);
    } else {
      head.append(el(doc, 'span', 'st-prio p' + task.priority, 'P' + task.priority));
      const tierBadge = buildComplexityBadge(doc, task.complexity);
      if (tierBadge) head.append(tierBadge);
    }
    head.append(
      el(doc, 'span', 'st-spacer'),
      el(doc, 'span', 'st-hc-time', isUntracked ? (task.age_text || 'LIVE') : formatLiveElapsedZh(task.last_at, 'active', nowSec)),
    );
    const title = el(doc, 'div', 'st-hc-title', task.title);
    const children = [head, title];
    const roleCanShowWorkers = !isCiTest && (
      agent.role === 'project_bot'
      || agent.role === 'architect'
      || agent.role === 'commander'
      || agent.role === 'sre'
      || agent.role === 'specialist'
    );
    const matchedHoverWorkers = roleCanShowWorkers
      ? (sensingRoles ? agent.liveWorkers : filterMatchedTaskWorkers(agent.liveWorkers, task))
      : [];
    const showHoverLive = sensingRoles || task.live_state === 'live' || matchedHoverWorkers.length > 0;
    const liveLabels = showHoverLive
      ? collectLiveWorkerLabels(
        matchedHoverWorkers,
        (task.live_state === 'live' || (agent.role === 'sre' && task.live_worker)) ? task.live_worker : null,
      )
      : [];
    if (liveLabels.length >= 2) {
      children.push(buildWorkersRowNode(doc, liveLabels, task.live_seen_at, nowSec));
    } else if (showHoverLive && (task.live_state === 'live' || liveLabels.length === 1)) {
      const workerText = liveLabels[0] || task.live_worker || '';
      const liveChip = el(doc, 'span', 'st-live-chip' + (stage === 'deploy' ? ' is-stage-deploy' : ''));
      liveChip.append(
        el(doc, 'span', 'st-live-sq'),
        el(doc, 'span', null, workerText ? `LIVE · ${workerText}` : 'LIVE'),
      );
      children.push(liveChip);
    } else if (isCiTest) {
      children.push(el(doc, 'span', 'st-ci-chip is-pending', tr('studio.card.ci_auto')));
    } else if (stage === 'alert' || task.live_state === 'stalled' || (sensingCi && (task.pr_ci === 'fail' || task.pr_ci === 'conflict'))) {
      const reasonText = stallLabelFor(task);
      const idleMins = Number.isFinite(Number(task.idle_mins)) ? Number(task.idle_mins) : 0;
      const msg = task.live_state === 'stalled' && idleMins > 0
        ? tr('sense.badge_stuck_dur', { dur: studioFormatDur(idleMins * 60), reason: reasonText })
        : reasonText;
      const alertLine = el(doc, 'div', 'st-sense-alert');
      const txt = el(doc, 'span', 'st-sense-alert-text');
      txt.append(buildTinyIconSvg(doc, 'alert'), doc.createTextNode(' ' + msg));
      alertLine.append(txt);
      children.push(alertLine);
    }
    const liveText = isUntracked
      ? tr('studio.untracked.hover_hint')
      : (String(task.next_action || task.last_action || '').trim() || tr('studio.card.now_empty'));
    const action = el(doc, 'div', 'st-hc-action', tr('studio.hover.now_prefix', { text: liveText }));
    children.push(action);
    if (agent.queuedCount > 0) {
      const qLabel = activeGeom.isGoldenSoftware
        ? (agent.role === 'dispatcher'
          ? tr('studio.hover.queue_dispatch', { count: agent.queuedCount })
          : agent.role === 'commander'
            ? tr('studio.hover.queue_spec', { count: agent.queuedCount })
            : agent.role === 'architect'
              ? tr('studio.hover.queue_review', { count: agent.queuedCount })
              : agent.role === 'sre'
                ? tr('studio.hover.queue_deploy', { count: agent.queuedCount })
                : tr('studio.hover.queue_dev', { count: agent.queuedCount }))
        : tr('studio.hover.queue_stage', { count: agent.queuedCount, label: bayStage?.label || '' });
      children.push(el(doc, 'div', 'st-hc-queue', qLabel));
    }
    const foot = el(
      doc,
      'div',
      'st-hc-foot',
      isPerProjEmp
        ? tr('studio.hover.foot_emp')
        : isUntracked
          ? (task.session_key
            ? tr('studio.hover.foot_reg_bound')
            : tr('studio.hover.foot_reg_plain'))
          : task._demo
            ? tr('studio.hover.foot_demo')
            : tr('studio.hover.foot_detail'),
    );
    children.push(foot);

    cardEl.className = `st-hover-card${accCls} st-stage-${stage}`;
    cardEl.replaceChildren(...children);
    cardEl.hidden = false;
    positionHoverCard(cardEl, agent.cx);
    return;
  }

  // Live external worker active on a project before any running task exists in tt
  if (sensingRoles && agent.role === 'project_bot' && agent.status === 'working' && (agent.workerCount || 0) > 0) {
    const liveEntries = collectLiveWorkerEntries(agent.liveWorkers, null, activeGeom, sensingRoles);
    const liveLabels = liveEntries.map(e => e.label);
    const genericUntracked = isGenericUntrackedWorkerList(agent.liveWorkers);
    const distinctStages = [...new Set(liveEntries.map(e => e.stage).filter(Boolean))];
    const singleStage = distinctStages.length === 1 ? distinctStages[0] : '';
    const nonDevHoverVerbs = {
      review: tr('studio.stage_meta.review.label'),
      test: tr('studio.stage_meta.test.label'),
      spec: tr('studio.stage_meta.spec.label'),
      deploy: tr('studio.stage_meta.deploy.label'),
    };
    const dominantStage = nonDevHoverVerbs[singleStage] ? singleStage : 'dev';
    const stageVerb = nonDevHoverVerbs[singleStage] || (genericUntracked ? tr('studio.stage_meta.in_progress') : tr('studio.stage_meta.dev.label'));
    const head = el(doc, 'div', 'st-hc-head');
    head.append(
      el(doc, 'span', `st-hc-badge st-stage-${dominantStage}`, tr('studio.hover.multi_badge', { verb: stageVerb })),
      el(doc, 'span', 'st-proj', projLabel || agent.project || 'tt'),
      el(doc, 'span', 'st-hc-time', liveLabels.length >= 2 ? tr('studio.hover.multi_conc', { count: liveLabels.length }) : 'LIVE'),
    );
    const children = [
      head,
      el(doc, 'div', 'st-hc-title', tr('studio.hover.multi_title', { proj: projLabel || agent.project, count: liveLabels.length })),
    ];
    if (liveLabels.length >= 2) {
      children.push(buildWorkersRowNode(doc, liveLabels, null, nowSec));
    } else if (liveEntries.length === 1) {
      const only = liveEntries[0];
      const chipCls = 'st-live-chip' + (only.stage && only.stage !== 'dev' ? ' is-stage-' + only.stage : '');
      const chipStageShort = genericUntracked ? tr('studio.stage_meta.in_progress') : only.stageShort;
      const chipText = chipStageShort ? `LIVE · ${chipStageShort} · ${only.label}` : `LIVE · ${only.label}`;
      const chip = el(doc, 'span', chipCls);
      chip.append(el(doc, 'span', 'st-live-sq'), el(doc, 'span', null, chipText));
      children.push(chip);
    }
    children.push(
      el(doc, 'div', 'st-hc-action', genericUntracked
        ? tr('studio.hover.multi_untracked')
        : tr('studio.hover.multi_live')),
      el(doc, 'div', 'st-hc-foot', isPerProjEmp ? tr('studio.hover.foot_emp') : tr('studio.hover.foot_filter_proj', { proj: agent.project })),
    );
    cardEl.className = 'st-hover-card st-stage-' + dominantStage;
    cardEl.replaceChildren(...children);
    cardEl.hidden = false;
    positionHoverCard(cardEl, agent.cx);
    return;
  }

  // Active dispatcher driven by real dispatcher_status / active_bots signal without a tracked task yet
  if (agent.role === 'dispatcher' && agent.status === 'working' && !agent.task) {
    const dispLbl = String(agent.dispatcherLabel || tr('studio.dispatcher_default')).trim() || tr('studio.dispatcher_default');
    const ds = agent.dispatcherStatus || {};
    const recentCount = Array.isArray(ds.recent_dispatches) ? ds.recent_dispatches.length : 0;
    const activeDispCount = Array.isArray(ds.active_dispatch_tasks) ? ds.active_dispatch_tasks.length : 0;
    const head = el(doc, 'div', 'st-hc-head');
    head.append(
      el(doc, 'span', 'st-hc-badge st-acc-7 st-stage-dispatch', tr('studio.hover.disp_working_badge', { label: dispLbl })),
      el(doc, 'span', 'st-hc-time', 'LIVE'),
    );
    const metaParts = [];
    if (ds.bot_working) metaParts.push(tr('studio.hover.disp_bot_working'));
    if (activeDispCount > 0) metaParts.push(tr('studio.hover.disp_active_cnt', { count: activeDispCount }));
    if (recentCount > 0) metaParts.push(tr('studio.hover.disp_recent_cnt', { count: recentCount }));
    const desc = metaParts.length > 0
      ? tr('studio.hover.disp_signal', { parts: metaParts.join(' · ') })
      : tr('studio.hover.disp_detect');
    cardEl.className = 'st-hover-card st-acc-7 st-stage-dispatch';
    cardEl.replaceChildren(
      head,
      el(doc, 'div', 'st-hc-title', tr('studio.hover.disp_working_title', { label: dispLbl })),
      el(doc, 'div', 'st-hc-action', desc),
      el(doc, 'div', 'st-hc-foot', tr('studio.hover.disp_foot')),
    );
    cardEl.hidden = false;
    positionHoverCard(cardEl, agent.cx);
    return;
  }

  // Standby singleton role or resident project bot card
  const head = el(doc, 'div', 'st-hc-head');
  let titleText = '';
  let descText = '';
  let footText = '';
  let stageCls = bayStage ? `st-acc-${bayStage.accentIndex}` : 'st-stage-dev';

  if (agent.role === 'dispatcher') {
    const dispLbl = String(agent.dispatcherLabel || tr('studio.dispatcher_default')).trim() || tr('studio.dispatcher_default');
    stageCls = 'st-acc-7 st-stage-dispatch';
    head.append(el(doc, 'span', 'st-hc-badge st-acc-7 st-stage-dispatch', tr('studio.hover.singleton_badge', { label: dispLbl })));
    titleText = tr('studio.hover.idle_title', { label: dispLbl });
    descText = tr('studio.hover.disp_desc');
    footText = tr('studio.hover.disp_foot');
  } else if (activeGeom.isGoldenSoftware && agent.role === 'commander') {
    stageCls = 'st-stage-spec';
    const cmdTitle = tr('studio.hover.singleton_badge', { label: activeGeom.isGoldenSoftware7 ? tr('studio.commander_short') : tr('studio.dispatcher_default') });
    head.append(el(doc, 'span', 'st-hc-badge st-stage-spec', cmdTitle));
    titleText = tr('studio.hover.cmd_title');
    descText = activeGeom.isGoldenSoftware7 ? tr('studio.hover.cmd_desc7') : tr('studio.hover.cmd_desc6');
    footText = tr('studio.hover.cmd_foot');
  } else if (activeGeom.isGoldenSoftware && agent.role === 'architect') {
    stageCls = 'st-stage-review';
    head.append(el(doc, 'span', 'st-hc-badge st-stage-review', tr('studio.hover.singleton_badge', { label: tr('studio.architect_full') })));
    titleText = tr('studio.hover.arch_title');
    descText = tr('studio.hover.arch_desc');
    footText = tr('studio.hover.arch_foot');
  } else if (activeGeom.isGoldenSoftware && agent.role === 'sre') {
    stageCls = 'st-stage-deploy';
    head.append(el(doc, 'span', 'st-hc-badge st-stage-deploy', tr('studio.hover.singleton_badge', { label: tr('studio.sre_full') })));
    titleText = tr('studio.hover.sre_title');
    descText = tr('studio.hover.sre_desc');
    footText = tr('studio.hover.sre_foot');
  } else if (agent.role === 'shipper') {
    stageCls = activeGeom.isGoldenSoftware ? 'st-stage-test' : `st-acc-${bayStage?.accentIndex ?? 4}`;
    const termLbl = activeGeom.isGoldenSoftware
      ? tr('studio.hover.term_badge_sw')
      : tr('studio.hover.term_badge_custom', { label: bayStage?.label || tr('studio.terminal_fallback') });
    head.append(el(doc, 'span', `st-hc-badge ${stageCls}`, termLbl));
    titleText = activeGeom.isGoldenSoftware
      ? tr('studio.hover.term_title_sw')
      : tr('studio.hover.term_title_custom', { label: bayStage?.label || tr('stage.done') });
    descText = activeGeom.isGoldenSoftware
      ? tr('studio.hover.term_desc_sw')
      : tr('studio.hover.term_desc_custom', { label: bayStage?.label || tr('studio.terminal_fallback') });
    footText = tr('studio.hover.term_foot');
  } else if (agent.role !== 'project_bot') {
    head.append(el(doc, 'span', `st-hc-badge ${stageCls}`, tr('studio.hover.singleton_badge', { label: bayStage?.label || tr('studio.station_fallback') })));
    titleText = tr('studio.hover.idle_title', { label: bayStage?.label || tr('studio.station_fallback') });
    descText = tr('studio.hover.custom_single_desc', { label: bayStage?.label || '' });
    footText = tr('studio.hover.custom_single_foot', { label: bayStage?.label || '' });
  } else {
    const stKey = ['waiting_deploy', 'waiting_review', 'waiting_spec', 'standby'].includes(agent.status) ? agent.status : 'standby';
    const badgeLbl = tr(`studio.hover.proj_status.${stKey}.lbl`);
    const desc = tr(`studio.hover.proj_status.${stKey}.desc`);
    head.append(
      el(doc, 'span', `st-hc-badge ${stageCls}`, activeGeom.isGoldenSoftware ? tr('studio.hover.proj_bot_badge') : `${bayStage?.label || tr('studio.project_station')}`),
      el(doc, 'span', 'st-proj', projLabel || agent.project || 'tt'),
      el(doc, 'span', 'st-hc-time', badgeLbl),
    );
    titleText = tr('studio.hover.proj_idle_title', { proj: projLabel || agent.project, status: badgeLbl });
    descText = desc;
    footText = isPerProjEmp ? tr('studio.hover.foot_emp') : tr('studio.hover.foot_filter_proj', { proj: agent.project });
  }

  cardEl.className = 'st-hover-card ' + stageCls;
  cardEl.replaceChildren(
    head,
    el(doc, 'div', 'st-hc-title', titleText),
    el(doc, 'div', 'st-hc-action', descText),
    el(doc, 'div', 'st-hc-foot', footText),
  );
  cardEl.hidden = false;
  positionHoverCard(cardEl, agent.cx);
}

function buildAgentPinNode(doc, agent, pinOpts = false) {
  const isCompact = typeof pinOpts === 'object' ? Boolean(pinOpts.compact) : Boolean(pinOpts);
  const isDense = typeof pinOpts === 'object' ? Boolean(pinOpts.dense) : false;
  const isSelected = typeof pinOpts === 'object' ? Boolean(pinOpts.selected) : false;
  const isTargeted = typeof pinOpts === 'object' ? Boolean(pinOpts.targeted) : false;
  const projectMeta = typeof pinOpts === 'object' ? (pinOpts.projectMeta || null) : null;
  const geom = (typeof pinOpts === 'object' && pinOpts.geometry) ? pinOpts.geometry : computePipelineGeometry(DEFAULT_SOFTWARE_BLUEPRINT);
  const bayStage = geom.stages[agent.bayIndex] || geom.stages[0];
  const perProjSet = new Set(geom.perProjectBayIndices);
  const isPerProjBay = perProjSet.has(agent.bayIndex) && agent.role === 'project_bot';
  const sensingRoles = geom.isGoldenSoftware || Boolean(geom.blueprint?.sensing?.worktree_roles);
  const sensingCi = geom.isGoldenSoftware || Boolean(geom.blueprint?.sensing?.pr_ci);

  const projDisplay = agent.project ? projectDisplayName(agent.project, projectMeta) : '';
  const testBayIdx = geom.isGoldenSoftware && geom.stageIndexByKey.has('test') ? geom.stageIndexByKey.get('test') : -1;
  const isDispLiveOnly = agent.role === 'dispatcher' && !agent.task && agent.status === 'working';
  const isLiveOnly = isDispLiveOnly || (sensingRoles && !agent.task && agent.status === 'working' && (agent.workerCount || 0) > 0);
  const isStandby = !agent.task && !isLiveOnly;
  const isCiTest = Boolean(sensingCi && agent.task && geom.isGoldenSoftware && agent.bayIndex === testBayIdx && isCiTestingTask(agent.task, agent.stage, agent.liveWorkers));
  const accCls = (!isStageAlert(agent.stage) && bayStage) ? ` st-acc-${bayStage.accentIndex}` : '';
  const stageClass = isStandby
    ? (agent.role === 'dispatcher'
      ? 'st-pin-dispatch'
      : agent.role === 'commander'
        ? 'st-pin-spec'
        : agent.role === 'architect'
          ? 'st-pin-review'
          : agent.role === 'sre'
            ? 'st-pin-deploy'
            : agent.role === 'shipper'
              ? 'st-pin-done'
              : 'st-pin-dev')
    : ('st-pin-' + (agent.stage || 'dev'));
  const pin = el(
    doc,
    'button',
    `st-pin${accCls} ${stageClass}`
      + (isStandby ? ' is-standby' : '')
      + (isDispLiveOnly ? ' is-working' : '')
      + (isCiTest ? ' is-ci-testing' : '')
      + (isPerProjBay ? ' is-bay1' : '')
      + (isSelected ? ' is-open' : '')
      + (isTargeted ? ' is-targeted' : '')
      + (isCompact ? ' is-compact' : '')
      + (isDense ? ' is-dense' : '')
      + (agent.role === 'shipper' ? ' is-shipper' : ''),
  );
  pin.type = 'button';
  pin.dataset.agentId = agent.id;
  pin.dataset.role = agent.role;
  if (agent.project) pin.dataset.project = agent.project;
  if (isPerProjBay) {
    pin.setAttribute('aria-expanded', String(isSelected));
  }
  pin.style.left = ((agent.pinX / STAGE_W) * 100).toFixed(3) + '%';
  pin.style.top = ((agent.pinY / STAGE_H) * 100).toFixed(3) + '%';

  const dot = el(doc, 'span', 'st-pin-dot');
  dot.style.backgroundColor = (agent.projectHelmet || agent.helmet).fill;
  pin.append(dot);

  if (agent.role === 'dispatcher' || agent.role === 'commander' || agent.role === 'architect' || agent.role === 'sre' || agent.role === 'specialist') {
    const dispLbl = String(agent.dispatcherLabel || (typeof pinOpts === 'object' ? pinOpts.dispatcherLabel : '') || tr('studio.dispatcher_default')).trim() || tr('studio.dispatcher_default');
    const roleShort = agent.role === 'dispatcher'
      ? dispLbl
      : geom.isGoldenSoftware
        ? (agent.role === 'commander' ? tr('studio.commander_short') : agent.role === 'architect' ? tr('studio.architect_short') : agent.role === 'sre' ? tr('studio.sre_short') : (bayStage?.short_label || tr('studio.specialist')))
        : (bayStage?.short_label || tr('studio.specialist'));
    const roleFull = agent.role === 'dispatcher'
      ? tr('studio.pin.working_aria', { label: dispLbl })
      : geom.isGoldenSoftware
        ? (agent.role === 'commander'
          ? tr('studio.pin.working_aria', { label: geom.isGoldenSoftware7 ? tr('studio.commander_short') : tr('studio.dispatcher_default') })
          : agent.role === 'architect'
            ? tr('studio.pin.working_aria', { label: tr('studio.architect_full') })
            : agent.role === 'sre'
              ? tr('studio.pin.working_aria', { label: tr('studio.sre_full') })
              : tr('studio.pin.working_aria', { label: bayStage?.label || tr('studio.specialist') }))
        : tr('studio.pin.working_aria', { label: bayStage?.label || roleShort });
    const roleIdle = agent.role === 'dispatcher'
      ? tr('studio.pin.idle_aria', { label: dispLbl })
      : geom.isGoldenSoftware
        ? (agent.role === 'commander'
          ? tr('studio.pin.idle_aria', { label: geom.isGoldenSoftware7 ? tr('studio.commander_short') : tr('studio.dispatcher_default') })
          : agent.role === 'architect'
            ? tr('studio.pin.idle_aria', { label: tr('studio.architect_full') })
            : agent.role === 'sre'
              ? tr('studio.pin.idle_aria', { label: tr('studio.sre_full') })
              : tr('studio.pin.idle_aria', { label: bayStage?.label || tr('studio.specialist') }))
        : tr('studio.pin.idle_aria', { label: bayStage?.label || roleShort });
    const qSuffix = agent.role === 'dispatcher'
      ? tr('studio.pin.q_dispatch')
      : geom.isGoldenSoftware
        ? (agent.role === 'commander' ? tr('studio.pin.q_spec') : agent.role === 'sre' ? tr('studio.pin.q_deploy') : tr('studio.pin.q_review'))
        : tr('studio.pin.q_queue');
    if (agent.task) {
      const matchedPinWorkers = sensingRoles
        ? []
        : filterMatchedTaskWorkers(agent.liveWorkers, agent.task);
      const workerCount = sensingRoles ? (Number(agent.workerCount) || 0) : matchedPinWorkers.length;
      const pinLive = workerCount === 1 || (!sensingRoles && agent.task.live_state === 'live') || (agent.role === 'sre' && agent.task.live_state === 'live');
      const sreRunner = agent.role === 'sre'
        ? String(
          agent.liveWorkers?.[0]?.runner
          || (agent.task.runner && !['unknown', 'active', 'idle'].includes(String(agent.task.runner)) ? agent.task.runner : '')
          || agent.task.live_worker
          || '',
        ).trim()
        : '';
      pin.append(
        el(doc, 'span', 'st-pin-stage', roleShort),
        el(doc, 'span', 'st-pin-proj', projDisplay),
      );
      if (workerCount >= 2) {
        pin.append(el(doc, 'span', 'st-pin-multi', `LIVE ×${workerCount}`));
      } else if (pinLive) {
        pin.append(el(doc, 'span', 'st-pin-multi', 'LIVE'));
      }
      if (sreRunner) {
        const runnerEl = el(doc, 'span', 'st-pin-runner mono', sreRunner);
        runnerEl.title = tr('studio.pin.runner_title', { runner: sreRunner });
        pin.append(runnerEl);
      }
      if (agent.queuedCount > 0) pin.append(el(doc, 'span', 'st-pin-q', `+${agent.queuedCount} ${qSuffix}`));
      const multiAria = workerCount >= 2 ? ` · LIVE ×${workerCount}` : (pinLive ? ' · LIVE' : '');
      const runnerAria = sreRunner ? ` · ${sreRunner}` : '';
      pin.setAttribute('aria-label', `${roleFull} · ${projDisplay}${multiAria}${runnerAria} · ${agent.task.title}`);
    } else if (isDispLiveOnly) {
      pin.append(
        el(doc, 'span', 'st-pin-stage', roleShort),
        el(doc, 'span', 'st-pin-proj', tr('studio.stage_meta.dispatch.label')),
        el(doc, 'span', 'st-pin-multi', 'LIVE'),
      );
      pin.setAttribute('aria-label', `${roleFull} · LIVE`);
    } else {
      pin.append(el(doc, 'span', 'st-pin-stage', roleShort), el(doc, 'span', 'st-pin-proj', tr('studio.emp.status_standby')));
      pin.setAttribute('aria-label', roleIdle);
    }
    return pin;
  }

  if (agent.role === 'shipper') {
    const termLbl = geom.isGoldenSoftware ? tr('studio.courier_title') : (bayStage?.short_label || tr('stage.done'));
    pin.append(el(doc, 'span', 'st-pin-stage', termLbl));
    pin.setAttribute('aria-label', geom.isGoldenSoftware ? tr('studio.pin.term_aria_sw') : tr('studio.pin.term_aria_custom', { label: bayStage?.label || tr('studio.terminal_fallback') }));
    return pin;
  }

  // Resident Project Bot (per_project bay or golden Bay 2 test)
  if (agent.isPaused || agent.status === 'paused') {
    pin.classList.add('is-paused');
    pin.append(
      el(doc, 'span', 'st-pin-proj', projDisplay),
      el(doc, 'span', 'st-pin-stage', tr('studio.stage_meta.paused.short')),
    );
    pin.setAttribute('aria-label', tr('studio.pin.paused_aria', { proj: projDisplay }));
    return pin;
  }
  const matchedProjWorkers = sensingRoles
    ? []
    : filterMatchedTaskWorkers(agent.liveWorkers, agent.task);
  const workerCount = sensingRoles ? (Number(agent.workerCount) || 0) : matchedProjWorkers.length;
  if (agent.task) {
    const meta = getTaskStageVisualMeta(agent.task, agent.stage, geom);
    pin.append(
      el(doc, 'span', 'st-pin-proj', projDisplay),
      el(doc, 'span', 'st-pin-stage' + (isCiTest ? ' is-ci-testing' : ''), isCiTest ? tr('studio.card.ci_testing') : meta.short),
    );
    if (!isCiTest && workerCount >= 2) {
      pin.append(el(doc, 'span', 'st-pin-multi', (geom.isGoldenSoftware && agent.bayIndex === testBayIdx) ? `LIVE ×${workerCount}` : `×${workerCount}`));
    } else if (!isCiTest && ((geom.isGoldenSoftware && agent.bayIndex === testBayIdx && workerCount === 1) || (!sensingRoles && (workerCount === 1 || agent.task.live_state === 'live')))) {
      pin.append(el(doc, 'span', 'st-pin-multi', 'LIVE'));
    } else if (agent.queuedCount > 0) {
      pin.append(el(doc, 'span', 'st-pin-q', `+${agent.queuedCount}`));
    }
    const multiAria = !isCiTest && workerCount >= 2 ? ` · ${tr('studio.hover.multi_conc', { count: workerCount })}` : '';
    pin.setAttribute('aria-label', tr('studio.pin.active_aria', { stage: isCiTest ? tr('studio.card.ci_testing') : meta.label, proj: projDisplay, multi: multiAria, title: agent.task.title }));
  } else if (isLiveOnly) {
    const genericLive = isGenericUntrackedWorkerList(agent.liveWorkers);
    const liveShort = genericLive ? tr('studio.stage_meta.in_progress') : (bayStage?.short_label || tr('stage.dev'));
    const liveAriaVerb = genericLive ? tr('studio.stage_meta.in_progress') : tr('studio.stage_meta.dev.label');
    pin.append(
      el(doc, 'span', 'st-pin-proj', projDisplay),
      el(doc, 'span', 'st-pin-stage', liveShort),
    );
    if (workerCount >= 2) {
      pin.append(el(doc, 'span', 'st-pin-multi', `×${workerCount}`));
    }
    pin.setAttribute('aria-label', tr('studio.pin.live_aria', { proj: projDisplay, verb: liveAriaVerb, count: workerCount }));
  } else {
    const sub = agent.status === 'waiting_deploy'
      ? tr('studio.pin.sub_deploy')
      : agent.status === 'waiting_review'
        ? tr('studio.pin.sub_review')
        : agent.status === 'waiting_spec'
          ? (geom.isGoldenSoftware ? tr('studio.pin.sub_spec') : (geom.stages[0]?.short_label || tr('studio.pin.sub_upstream')))
          : tr('studio.pin.sub_standby');
    pin.append(
      el(doc, 'span', 'st-pin-proj', projDisplay),
      el(doc, 'span', 'st-pin-stage', sub),
    );
    pin.setAttribute('aria-label', tr('studio.pin.idle_proj_aria', { proj: projDisplay, sub }));
  }
  return pin;
}

// ---------------------------------------------------------------- Shelf Pins, Interactive Popover & Live Event Ticker

const EVENT_KIND_ZH = Object.freeze({
  task_add: '上架派單',
  register_track: '補建登記',
  add: '新增任務',
  dispatch: '進入開發',
  launch: '啟動執行',
  ai_claim: '接手開工',
  merged: '交付合併',
  DONE: '完成交付',
  reviewed: '審查完成',
  nudge: '催辦喚醒',
  ui_priority: '調整優先度',
  ui_move: '調整順位',
  ui_pause: '暫停任務',
  ui_resume: '恢復執行',
  ui_draft_create: '建立草稿',
  ui_draft_ready: '草稿交稿',
  ui_draft_register: '草稿轉正',
  'set-state': '狀態流轉',
  auto_close_parent: '母單自動結案',
  ui_project_create: '新增員工',
  ui_project_update: '更新名冊',
  BLOCKED: '標記受阻',
});

function formatTaipeiHHMM(sec) {
  if (!Number.isFinite(Number(sec)) || Number(sec) <= 0) return '--:--';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Taipei',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(Number(sec) * 1000));
  } catch {
    const d = new Date(Number(sec) * 1000);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }
}

function buildShelfPinNode(doc, shelf, isSelected) {
  const alignCls = shelf.align === 'left' ? ' is-left' : '';
  const accCls = shelf.accentIndex != null ? ` st-acc-${shelf.accentIndex}` : '';
  const btn = el(
    doc,
    'button',
    `st-shelf-pin${accCls} st-shelf-${shelf.stage}${alignCls}` + (isSelected ? ' is-open' : ''),
  );
  btn.type = 'button';
  btn.dataset.shelfIndex = String(shelf.index);
  btn.setAttribute('aria-expanded', String(Boolean(isSelected)));
  btn.setAttribute('aria-label', tr('studio.shelf.aria', { label: shelf.label, count: shelf.count }));
  if (shelf.align === 'left') {
    btn.style.left = '0.6%';
  } else {
    btn.style.left = ((shelf.pinX / STAGE_W) * 100).toFixed(3) + '%';
  }
  btn.style.top = ((shelf.pinY / STAGE_H) * 100).toFixed(3) + '%';
  btn.append(
    el(doc, 'span', 'st-shelf-pin-dot'),
    el(doc, 'span', 'st-shelf-pin-lbl', shelf.shortLabel),
    el(doc, 'strong', 'st-shelf-pin-num', String(shelf.count)),
  );
  return btn;
}

function shelfItemHint(task, nowSec) {
  const unmet = Array.isArray(task.unmet_deps) ? task.unmet_deps : [];
  if (unmet.length > 0) return { locked: true, starved: false, text: tr('studio.shelf.hint_dep', { list: studioListJoin(unmet) }) };
  if (task.state === 'waiting' && task.wait_for) return { locked: true, starved: false, text: tr('studio.shelf.hint_dep', { list: task.wait_for }) };
  if (task.paused) return { locked: false, starved: false, text: tr('studio.shelf.hint_paused') };
  if (task.state === 'draft') return { locked: false, starved: false, text: tr('studio.shelf.hint_draft') };
  const waitSec = task.last_at ? Math.max(0, Math.floor(nowSec - Number(task.last_at))) : 0;
  const age = waitSec >= 120 ? tr('studio.shelf.hint_age', { dur: studioFormatDur(waitSec) }) : '';
  if (task.live_state === 'starved') return { locked: false, starved: true, text: tr('studio.shelf.hint_starved', { age }) };
  if (task.state === 'review') return { locked: false, starved: false, text: tr('studio.shelf.hint_review', { age }) };
  if (normalizeWorkStage(task.stage) === 'deploy') return { locked: false, starved: false, text: tr('studio.shelf.hint_deploy', { age }) };
  return { locked: false, starved: false, text: tr('studio.shelf.hint_ready', { age }) };
}

function renderShelfPopover(doc, popoverEl, shelf, { isDark, nowSec, isDemo, uiState, handlers, onClose, onOpenDispatchForShelf, geometry = null, splitEpicMap = null }) {
  if (!popoverEl) return;
  if (!shelf) {
    popoverEl.hidden = true;
    popoverEl.replaceChildren();
    return;
  }
  const activeGeom = geometry || computePipelineGeometry(DEFAULT_SOFTWARE_BLUEPRINT);
  const accCls = shelf.accentIndex != null ? ` st-acc-${shelf.accentIndex}` : '';
  popoverEl.className = `st-shelf-popover${accCls} st-stage-${shelf.stage}`;
  popoverEl.dataset.shelfIndex = String(shelf.index);
  popoverEl.setAttribute('role', 'dialog');
  popoverEl.setAttribute('aria-label', shelf.label);

  // Anchor cleanly without colliding with left/right viewport edges
  if (shelf.cx <= STAGE_W * 0.45) {
    const leftPct = Math.min(48, Math.max(2, ((shelf.x + shelf.w + 6) / STAGE_W) * 100));
    popoverEl.style.left = leftPct.toFixed(2) + '%';
    popoverEl.style.right = 'auto';
  } else {
    const rightPct = Math.min(48, Math.max(2, ((STAGE_W - shelf.x + 6) / STAGE_W) * 100));
    popoverEl.style.left = 'auto';
    popoverEl.style.right = rightPct.toFixed(2) + '%';
  }

  const head = el(doc, 'div', 'st-spop-head');
  const titleBox = el(doc, 'div', 'st-spop-title-wrap');
  titleBox.append(
    el(doc, 'span', 'st-spop-badge', shelf.label),
    el(doc, 'span', 'st-spop-count', tr('studio.shelf.count', { count: shelf.count })),
  );
  const closeBtn = el(doc, 'button', 'st-spop-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', tr('studio.shelf.close_aria'));
  closeBtn.addEventListener('click', e => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    onClose();
  });
  head.append(titleBox, closeBtn);

  const body = el(doc, 'div', 'st-spop-body');
  if (shelf.tasks.length === 0) {
    const empty = el(doc, 'div', 'st-spop-empty');
    empty.append(el(doc, 'p', 'st-spop-empty-msg', tr('studio.shelf.empty')));
    const addBtn = el(doc, 'button', 'st-btn primary st-spop-quick-add', tr('studio.shelf.quick_add'));
    addBtn.type = 'button';
    addBtn.addEventListener('click', e => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      onOpenDispatchForShelf(shelf);
    });
    empty.append(addBtn);
    body.append(empty);
  } else {
    const list = el(doc, 'div', 'st-spop-list');
    for (const t of shelf.tasks) {
      const stageActions = getBlueprintStageActions(t, 'queue', activeGeom, { shelfStage: shelf.stage });
      const isStarved = t.live_state === 'starved' && !t.paused && t.state !== 'draft';
      const item = el(doc, 'div', 'st-spop-item' + (isStarved ? ' is-starved' : ''));
      item.dataset.taskId = String(t.id);
      const top = el(doc, 'div', 'st-spop-item-top');
      const sw = el(doc, 'span', 'st-spop-swatch');
      sw.style.backgroundColor = projectHelmetColor(t.project, isDark).fill;
      top.append(
        sw,
        el(doc, 'span', 'st-proj', t.project),
        el(doc, 'span', 'st-prio p' + (t.priority ?? 2), 'P' + (t.priority ?? 2)),
        el(doc, 'span', 'st-task-id mono', String(t.id)),
      );
      if (isStarved) {
        top.append(el(doc, 'span', 'st-starved-badge', tr('studio.queue.starved_badge')));
      }
      const hint = shelfItemHint(t, nowSec);
      const hintEl = el(doc, 'div', 'st-spop-hint' + (hint.locked ? ' is-locked' : '') + (hint.starved ? ' is-starved' : ''));
      if (hint.locked) hintEl.append(buildLockTinySvg(doc), doc.createTextNode(' ' + hint.text));
      else hintEl.textContent = hint.text;

      const acts = el(doc, 'div', 'st-spop-actions');
      if (Number(t.priority ?? 2) > 0) {
        const p0Btn = el(doc, 'button', 'st-spop-btn is-p0', tr('studio.shelf.promote_p0'));
        p0Btn.type = 'button';
        p0Btn.dataset.shelfPromote = String(t.id);
        p0Btn.addEventListener('click', e => {
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          if (isDemo || t._demo) {
            if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_p0'));
            return;
          }
          if (handlers.onPromoteP0) handlers.onPromoteP0(t, p0Btn);
        });
        acts.append(p0Btn);
      }

      const nudged = Boolean(uiState && uiState.nudgedIds && uiState.nudgedIds.has(t.id));
      const wakeBtn = el(doc, 'button', 'st-spop-btn is-wake' + (nudged ? ' is-done' : ''), nudged ? tr('studio.queue.wake_done') : tr('studio.queue.wake_btn'));
      wakeBtn.type = 'button';
      wakeBtn.disabled = nudged;
      wakeBtn.dataset.shelfWake = String(t.id);
      wakeBtn.addEventListener('click', e => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        if (isDemo || t._demo) {
          if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_wake'));
          return;
        }
        if (handlers.onNudgeTask) handlers.onNudgeTask(t, wakeBtn);
      });
      acts.append(wakeBtn);

      if (t.state === 'ready') {
        if ((!activeGeom.isGoldenSoftware || shelf.stage === 'deploy' || shelf.stage === 'dispatch') && stageActions.startAction) {
          const sa = stageActions.startAction;
          const startBtn = el(doc, 'button', 'st-spop-btn ' + (shelf.stage === 'deploy' ? 'is-deploy' : 'is-next'), sa.label);
          startBtn.type = 'button';
          startBtn.dataset.shelfNext = String(t.id);
          startBtn.dataset.nextStage = sa.stage;
          startBtn.dataset.nextState = sa.state;
          startBtn.addEventListener('click', e => {
            if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
            if (isDemo || t._demo) {
              if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_rework', { action: sa.label }));
              return;
            }
            if (handlers.onTaskState) {
              handlers.onTaskState(t, sa.state, { btn: startBtn, stage: sa.stage, fromStage: sa.fromStage, toastText: sa.toastText });
            }
          });
          acts.append(startBtn);
        }
        const waitBtn = el(doc, 'button', 'st-spop-btn is-wait', tr('studio.shelf.to_wait'));
        waitBtn.type = 'button';
        waitBtn.dataset.shelfState = 'waiting';
        waitBtn.dataset.taskId = String(t.id);
        waitBtn.addEventListener('click', e => {
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          if (isDemo || t._demo) {
            if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_state'));
            return;
          }
          if (handlers.onTaskState) handlers.onTaskState(t, 'waiting', { btn: waitBtn });
        });
        acts.append(waitBtn);
      } else if (t.state === 'waiting' || t.state === 'draft') {
        const readyBtn = el(doc, 'button', 'st-spop-btn is-ready', tr('studio.shelf.to_ready'));
        readyBtn.type = 'button';
        readyBtn.dataset.shelfState = 'ready';
        readyBtn.dataset.taskId = String(t.id);
        readyBtn.addEventListener('click', e => {
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          if (isDemo || t._demo) {
            if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_state'));
            return;
          }
          if (handlers.onTaskState) {
            handlers.onTaskState(t, 'ready', { btn: readyBtn, stage: activeGeom.isGoldenSoftware ? undefined : shelf.stage });
          }
        });
        acts.append(readyBtn);
      } else if (t.state === 'review') {
        const rw = stageActions.reworkToShelfAction;
        const backBtn = el(doc, 'button', 'st-spop-btn is-ready', rw.label);
        backBtn.type = 'button';
        backBtn.dataset.shelfState = 'ready';
        backBtn.dataset.taskId = String(t.id);
        backBtn.addEventListener('click', e => {
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          if (isDemo || t._demo) {
            if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_state'));
            return;
          }
          if (handlers.onTaskState) {
            handlers.onTaskState(t, 'ready', { btn: backBtn, stage: rw.stage, fromStage: rw.fromStage, toastText: rw.toastText });
          }
        });
        acts.append(backBtn);
      }

      if (t.state !== 'closed') {
        const ta = stageActions.terminalAction;
        const shipBtn = el(doc, 'button', 'st-spop-btn is-ship', ta.compactLabel);
        shipBtn.type = 'button';
        shipBtn.dataset.shelfState = 'closed';
        shipBtn.dataset.nextStage = ta.stage;
        shipBtn.dataset.taskId = String(t.id);
        shipBtn.addEventListener('click', e => {
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          if (isDemo || t._demo) {
            if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_rework', { action: ta.label }));
            return;
          }
          if (handlers.onTaskState) {
            handlers.onTaskState(t, ta.state, { btn: shipBtn, stage: ta.stage, fromStage: ta.fromStage, toastText: ta.toastText });
          }
        });
        acts.append(shipBtn);
      }

      const detBtn = el(doc, 'button', 'st-spop-btn is-detail', tr('studio.card.detail'));
      detBtn.type = 'button';
      detBtn.dataset.shelfDetail = String(t.id);
      detBtn.addEventListener('click', e => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        onClose();
        openTaskSafe(t, handlers);
      });
      acts.append(detBtn);

      const epicBadge = buildEpicProgressBadge(doc, t, splitEpicMap, true);
      if (epicBadge) item.append(top, el(doc, 'div', 'st-spop-item-title', t.title), epicBadge, hintEl, acts);
      else item.append(top, el(doc, 'div', 'st-spop-item-title', t.title), hintEl, acts);
      list.append(item);
    }
    body.append(list);
  }

  popoverEl.replaceChildren(head, body);
  popoverEl.hidden = false;
}

const EMP_STATE_ORDER = Object.freeze({
  running: 0,
  claiming: 1,
  saved: 2,
  decision: 3,
  blocked: 4,
  review: 5,
  ready: 6,
  waiting: 7,
  draft: 8,
});

function sortEmployeeTasks(a, b) {
  const ra = EMP_STATE_ORDER[a.state] ?? 9;
  const rb = EMP_STATE_ORDER[b.state] ?? 9;
  if (ra !== rb) return ra - rb;
  const pa = a.priority ?? 2;
  const pb = b.priority ?? 2;
  if (pa !== pb) return pa - pb;
  const sa = a.sort_key ?? 0;
  const sb = b.sort_key ?? 0;
  if (sa !== sb) return sa - sb;
  return (b.last_at || 0) - (a.last_at || 0);
}

function buildEmpTaskActions(doc, task, { isDemo, uiState, handlers, onClose, geometry = null, projectWorkers = [] }) {
  const activeGeom = geometry || computePipelineGeometry(DEFAULT_SOFTWARE_BLUEPRINT);
  const taskStage = resolveStageForBlueprint(task, activeGeom.blueprint, { activeWorkers: projectWorkers });
  const stageActions = getBlueprintStageActions(task, taskStage, activeGeom);
  const acts = el(doc, 'div', 'st-emp-task-actions');
  const mkStateBtn = (label, nextState, cls, toastText = null, extraOpts = {}) => {
    const b = el(doc, 'button', 'st-emp-btn ' + cls, label);
    b.type = 'button';
    b.dataset.empState = nextState;
    b.dataset.taskId = String(task.id);
    if (extraOpts.stage) b.dataset.nextStage = extraOpts.stage;
    b.addEventListener('click', e => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      if (isDemo || task._demo) {
        if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_state'));
        return;
      }
      if (handlers.onTaskState) {
        const callOpts = { btn: b, toastText };
        if (extraOpts.stage) callOpts.stage = extraOpts.stage;
        if (extraOpts.fromStage) callOpts.fromStage = extraOpts.fromStage;
        handlers.onTaskState(task, nextState, callOpts);
      }
    });
    return b;
  };
  const mkNudgeBtn = label => {
    const nudged = Boolean(uiState && uiState.nudgedIds && uiState.nudgedIds.has(task.id));
    const b = el(doc, 'button', 'st-emp-btn is-wake' + (nudged ? ' is-done' : ''), nudged ? tr('studio.emp_pop.dispatched') : label);
    b.type = 'button';
    b.disabled = nudged;
    b.dataset.empNudge = String(task.id);
    b.addEventListener('click', e => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      if (isDemo || task._demo) {
        if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_wake'));
        return;
      }
      if (handlers.onNudgeTask) handlers.onNudgeTask(task, b);
    });
    return b;
  };
  const mkDetailBtn = () => {
    const b = el(doc, 'button', 'st-emp-btn is-detail', tr('studio.card.detail'));
    b.type = 'button';
    b.dataset.empDetail = String(task.id);
    b.addEventListener('click', e => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      onClose();
      openTaskSafe(task, handlers);
    });
    return b;
  };

  const st = String(task.state || '');
  const ta = stageActions.terminalAction;
  const rw = stageActions.reworkToShelfAction;
  if (st === 'ready') {
    if (!activeGeom.isGoldenSoftware && stageActions.startAction) {
      const sa = stageActions.startAction;
      acts.append(
        mkStateBtn(sa.label, sa.state, 'is-next', sa.toastText, { stage: sa.stage, fromStage: sa.fromStage }),
        mkStateBtn(tr('studio.shelf.to_wait'), 'waiting', 'is-wait'),
        mkStateBtn(ta.compactLabel, ta.state, 'is-ship', ta.toastText, { stage: ta.stage, fromStage: ta.fromStage }),
        mkDetailBtn(),
      );
    } else {
      acts.append(
        mkStateBtn(tr('studio.shelf.to_wait'), 'waiting', 'is-wait'),
        mkNudgeBtn(tr('studio.emp_pop.dispatch')),
        mkStateBtn(ta.compactLabel, ta.state, 'is-ship', ta.toastText, { stage: ta.stage, fromStage: ta.fromStage }),
        mkDetailBtn(),
      );
    }
  } else if (st === 'waiting') {
    acts.append(
      mkStateBtn(tr('studio.shelf.to_ready'), 'ready', 'is-ready', null, activeGeom.isGoldenSoftware ? {} : { stage: stageActions.currentStage?.key }),
      mkStateBtn(ta.compactLabel, ta.state, 'is-ship', ta.toastText, { stage: ta.stage, fromStage: ta.fromStage }),
      mkDetailBtn(),
    );
  } else if (st === 'review') {
    if (stageActions.nextAction) {
      const na = stageActions.nextAction;
      acts.append(mkStateBtn(na.label, na.state, na.isDeploy ? 'is-deploy' : 'is-next', na.toastText, { stage: na.stage, fromStage: na.fromStage }));
    }
    acts.append(
      mkStateBtn(ta.compactLabel, ta.state, 'is-ship', ta.toastText, { stage: ta.stage, fromStage: ta.fromStage }),
      mkStateBtn(rw.label, rw.state, 'is-ready', rw.toastText, { stage: rw.stage, fromStage: rw.fromStage }),
      mkDetailBtn(),
    );
  } else if (st === 'draft') {
    acts.append(
      mkStateBtn(tr('studio.shelf.to_ready'), 'ready', 'is-ready', null, activeGeom.isGoldenSoftware ? {} : { stage: stageActions.currentStage?.key }),
      mkDetailBtn(),
    );
  } else {
    // running / claiming / saved / blocked / decision
    if (stageActions.nextAction) {
      const na = stageActions.nextAction;
      acts.append(mkStateBtn(na.label, na.state, na.isReview ? 'is-review' : 'is-next', na.toastText, { stage: na.stage, fromStage: na.fromStage }));
    } else if (activeGeom.isGoldenSoftware) {
      acts.append(mkStateBtn(tr('studio.act.send_review'), 'review', 'is-review', null, { stage: 'review', fromStage: taskStage }));
    }
    acts.append(
      mkStateBtn(tr('studio.shelf.to_wait'), 'waiting', 'is-wait'),
      mkStateBtn(ta.compactLabel, ta.state, 'is-ship', ta.toastText, { stage: ta.stage, fromStage: ta.fromStage }),
      mkDetailBtn(),
    );
  }
  return acts;
}

function renderEmployeePopover(doc, popoverEl, ctx) {
  if (!popoverEl) return;
  if (!ctx || !ctx.project) {
    popoverEl.hidden = true;
    popoverEl.replaceChildren();
    return;
  }
  const {
    project,
    agent,
    projectMeta,
    allTasks,
    projectWorkers,
    isDark,
    isDemo,
    uiState,
    handlers,
    onClose,
    onDispatchForProject,
    geometry = null,
    splitEpicMap = null,
  } = ctx;

  const activeGeom = geometry || computePipelineGeometry(DEFAULT_SOFTWARE_BLUEPRINT);
  const sensingRoles = activeGeom.isGoldenSoftware || Boolean(activeGeom.blueprint?.sensing?.worktree_roles);
  const ownIdx = Number.isInteger(agent?.bayIndex) ? agent.bayIndex : (activeGeom.perProjectBayIndices?.[0] ?? 1);
  const ownStageKey = activeGeom.isGoldenSoftware ? 'dev' : (activeGeom.stages?.[ownIdx]?.key || 'dev');
  const displayName = projectDisplayName(project, projectMeta);
  const helmet = projectHelmetColor(project, isDark);
  const openTasks = (Array.isArray(allTasks) ? allTasks : [])
    .filter(t => t && t.project === project && t.state !== 'closed')
    .sort(sortEmployeeTasks);
  const rawWorkers = Array.isArray(projectWorkers) && projectWorkers.length > 0
    ? projectWorkers
    : (Array.isArray(agent?.liveWorkers) ? agent.liveWorkers : []);
  const fallbackWorker = agent?.task?.live_state === 'live' ? agent.task.live_worker : null;
  const liveEntries = collectLiveWorkerEntries(rawWorkers, fallbackWorker, activeGeom, sensingRoles);
  const ownLiveEntries = liveEntries.filter(entry => entry.stage === ownStageKey);
  const { statusText, statusCls } = resolveEmployeeHeaderStatus(openTasks, rawWorkers, agent, activeGeom, sensingRoles);
  const { localTasks, awayTasks } = partitionEmployeeTasks(openTasks, activeGeom, ownStageKey, rawWorkers);

  popoverEl.className = 'st-emp-popover';
  popoverEl.dataset.project = project;
  popoverEl.setAttribute('role', 'dialog');
  popoverEl.setAttribute('aria-label', tr('studio.emp_pop.aria', { name: displayName }));

  const cx = agent && Number.isFinite(Number(agent.cx)) ? Number(agent.cx) : 156;
  if (cx <= STAGE_W * 0.56) {
    const leftPct = Math.min(58, Math.max(2, ((cx + 28) / STAGE_W) * 100));
    popoverEl.style.left = leftPct.toFixed(2) + '%';
    popoverEl.style.right = 'auto';
  } else {
    const rightPct = Math.min(58, Math.max(2, ((STAGE_W - cx + 28) / STAGE_W) * 100));
    popoverEl.style.left = 'auto';
    popoverEl.style.right = rightPct.toFixed(2) + '%';
  }
  popoverEl.style.top = '8px';
  popoverEl.style.borderTopColor = helmet.fill;

  const head = el(doc, 'div', 'st-emp-head');
  const ident = el(doc, 'div', 'st-emp-ident');
  ident.append(
    buildHelmetSwatchSvg(doc, helmet, 16),
    el(doc, 'span', 'st-emp-name', displayName),
  );
  if (displayName !== project) {
    ident.append(el(doc, 'span', 'st-emp-slug mono', project));
  }
  ident.append(el(doc, 'span', 'st-emp-status ' + statusCls, statusText));

  const closeBtn = el(doc, 'button', 'st-emp-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', tr('studio.emp_pop.close_aria'));
  closeBtn.addEventListener('click', e => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    onClose();
  });
  head.append(ident, closeBtn);

  const children = [head];

  if (ownLiveEntries.length > 0) {
    const genericLabels = new Set();
    for (const w of rawWorkers) {
      if (isGenericUntrackedWorker(w)) {
        const lbl = workerNameOf(w);
        if (lbl) genericLabels.add(lbl);
      }
    }
    const labelForEntry = entry => (genericLabels.has(entry.label) ? tr('studio.stage_meta.in_progress') : entry.stageShort);
    const workersStrip = el(doc, 'div', 'st-emp-workers');
    let badgeCls = 'st-live-chip';
    let badgeText = 'LIVE';
    if (ownLiveEntries.length >= 2) {
      badgeCls += ' st-live-multi';
      badgeText = tr('studio.emp_pop.parallel', { count: ownLiveEntries.length });
    } else {
      const only = ownLiveEntries[0];
      const onlyShort = labelForEntry(only);
      badgeText = onlyShort ? `LIVE · ${onlyShort}` : 'LIVE';
      if (only.stage && only.stage !== 'dev') {
        badgeCls += ' is-stage-' + only.stage;
      }
    }
    const badge = el(doc, 'span', badgeCls);
    badge.append(
      el(doc, 'span', 'st-live-sq'),
      el(doc, 'span', null, badgeText),
    );
    workersStrip.append(badge);
    for (const entry of ownLiveEntries) {
      const entryShort = labelForEntry(entry);
      const pillCls = 'st-worker-pill mono' + (entry.stage ? ' is-stage-' + entry.stage : '');
      const pillText = entryShort ? `${entryShort} · ${entry.label}` : entry.label;
      workersStrip.append(el(doc, 'span', pillCls, pillText));
    }
    children.push(workersStrip);
  }

  const body = el(doc, 'div', 'st-emp-body');
  if (localTasks.length === 0 && awayTasks.length === 0) {
    body.append(el(doc, 'p', 'st-emp-empty', tr('studio.emp_pop.empty')));
  } else {
    if (localTasks.length === 0) {
      body.append(el(doc, 'p', 'st-emp-empty', tr('studio.emp_pop.away_only')));
    } else {
      const list = el(doc, 'div', 'st-emp-list');
      for (const t of localTasks) {
        const tStage = resolveStageForBlueprint(t, activeGeom.blueprint, { activeWorkers: sensingRoles ? rawWorkers : [] });
        const tMeta = getStageVisualMeta(tStage, activeGeom);
        const unmet = Array.isArray(t.unmet_deps) ? t.unmet_deps.map(d => String(d || '').trim()).filter(Boolean) : [];
        const isLockedReady = t.state === 'ready' && unmet.length > 0;
        const isActiveCustom = !activeGeom.isGoldenSoftware && isStageActiveInGeom(tStage, activeGeom);
        const stateCapsuleText = isActiveCustom
          ? tMeta.label
          : (isLockedReady ? tr('studio.emp.status_dep') : studioCapsuleLabel(t.state));
        const stateCapsuleCls = !isActiveCustom && isLockedReady
          ? 'st-emp-state is-waiting'
          : ('st-emp-state is-' + String(t.state || 'ready'));
        const row = el(doc, 'div', 'st-emp-task st-et-' + String(t.state || 'ready'));
        row.dataset.taskId = String(t.id);
        const top = el(doc, 'div', 'st-emp-task-top');
        top.append(
          el(doc, 'span', 'st-prio p' + (t.priority ?? 2), 'P' + (t.priority ?? 2)),
          el(doc, 'span', stateCapsuleCls, stateCapsuleText),
          el(doc, 'span', 'st-task-id mono', String(t.id)),
        );
        const titleNode = el(doc, 'div', 'st-emp-task-title', t.title);
        let lockNode = null;
        const waitForText = typeof t.wait_for === 'string' ? t.wait_for.trim() : '';
        if (unmet.length > 0 || (t.state === 'waiting' && waitForText)) {
          lockNode = el(doc, 'div', 'st-emp-lock');
          lockNode.title = tr('studio.emp_pop.dep_unlock_title');
          lockNode.append(buildLockTinySvg(doc), doc.createTextNode(' ' + tr('studio.shelf.hint_dep', { list: unmet.length > 0 ? studioListJoin(unmet) : waitForText })));
        }
        const epicBadge = buildEpicProgressBadge(doc, t, splitEpicMap, true);
        const acts = buildEmpTaskActions(doc, t, { isDemo, uiState, handlers, onClose, geometry: activeGeom, projectWorkers: rawWorkers });
        row.append(top, titleNode);
        if (lockNode) row.append(lockNode);
        if (epicBadge) row.append(epicBadge);
        row.append(acts);
        list.append(row);
      }
      body.append(list);
    }

    if (awayTasks.length > 0) {
      const handoff = el(doc, 'div', 'st-emp-handoff');
      handoff.append(el(doc, 'div', 'st-emp-handoff-label', tr('studio.emp_pop.handoff_label', { count: awayTasks.length })));
      const hList = el(doc, 'div', 'st-emp-handoff-list');
      for (const t of awayTasks) {
        const tStage = resolveStageForBlueprint(t, activeGeom.blueprint, { activeWorkers: sensingRoles ? rawWorkers : [] });
        const bayIdx = bayIndexForStage(t, tStage, activeGeom);
        const bayStage = activeGeom.stages?.[bayIdx] || null;
        const bayText = bayStage
          ? `${bayStage.code || String(bayIdx + 1).padStart(2, '0')} ${bayStage.label || bayStage.key}`
          : (getStageVisualMeta(tStage, activeGeom).label || tStage);
        const hRow = el(doc, 'div', 'st-emp-handoff-row');
        hRow.dataset.taskId = String(t.id);
        hRow.dataset.stage = String(tStage);
        const bayBadgeCls = 'st-emp-handoff-bay'
          + (isStageAlert(tStage) ? ' is-alert' : (bayStage ? ` st-acc-${bayStage.accentIndex}` : ''));
        const bayBadge = el(doc, 'span', bayBadgeCls, bayText);
        const info = el(doc, 'span', 'st-emp-handoff-info');
        info.append(
          el(doc, 'span', 'st-emp-handoff-id mono', String(t.id)),
          el(doc, 'span', 'st-emp-handoff-title', String(t.title || '')),
        );
        info.title = `${t.id} ${t.title || ''}`.trim();
        const viewBtn = el(doc, 'button', 'st-emp-handoff-view', tr('studio.emp_pop.view_btn'));
        viewBtn.type = 'button';
        viewBtn.dataset.empHandoffView = String(t.id);
        viewBtn.addEventListener('click', e => {
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          if (typeof onClose === 'function') onClose();
          openTaskSafe(t, handlers);
        });
        hRow.append(bayBadge, info, viewBtn);
        hList.append(hRow);
      }
      handoff.append(hList);
      body.append(handoff);
    }
  }
  children.push(body);

  const foot = el(doc, 'div', 'st-emp-foot');
  const dispatchBtn = el(doc, 'button', 'st-btn primary st-emp-dispatch-btn', tr('studio.emp_pop.dispatch_btn'));
  dispatchBtn.type = 'button';
  dispatchBtn.dataset.empDispatch = project;
  dispatchBtn.addEventListener('click', e => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    onDispatchForProject(project);
  });

  const archiveBtn = el(doc, 'button', 'st-btn st-emp-archive-btn', tr('studio.emp_pop.archive_btn'));
  archiveBtn.type = 'button';
  archiveBtn.dataset.empArchive = project;
  archiveBtn.addEventListener('click', async e => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    if (isDemo) {
      if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_archive'));
      return;
    }
    onClose();
    if (handlers.onUpdateProject) {
      try {
        await handlers.onUpdateProject({ id: project, archived: true }, { action: 'archive', btn: archiveBtn });
      } catch (err) {
        if (handlers.onNotice) handlers.onNotice((err && err.message) || tr('studio.emp_pop.archive_err'));
      }
    }
  });
  foot.append(dispatchBtn, archiveBtn);
  children.push(foot);

  popoverEl.replaceChildren(...children);
  popoverEl.hidden = false;
}

function buildRosterEntries(sourceTasks, projectMeta, archivedProjects) {
  const archivedSet = new Set(Array.isArray(archivedProjects) ? archivedProjects : []);
  const map = new Map();
  const ensure = pid => {
    const k = String(pid || '').trim();
    if (!k) return null;
    if (!map.has(k)) {
      map.set(k, {
        id: k,
        label: k,
        description: '',
        archived: archivedSet.has(k),
        openCount: 0,
      });
    }
    return map.get(k);
  };
  if (projectMeta && typeof projectMeta === 'object') {
    for (const [rawId, m] of Object.entries(projectMeta)) {
      const k = String((m && m.id) || rawId || '').trim();
      if (!k) continue;
      const entry = ensure(k);
      if (entry && m) {
        entry.label = String(m.label || '').trim() || k;
        entry.description = String(m.description || '');
        entry.archived = Boolean(m.archived);
      }
    }
  }
  for (const t of Array.isArray(sourceTasks) ? sourceTasks : []) {
    if (!t || !t.project) continue;
    const entry = ensure(t.project);
    if (entry && t.state !== 'closed') entry.openCount += 1;
  }
  const active = [];
  const archived = [];
  for (const k of [...map.keys()].sort()) {
    const entry = map.get(k);
    if (entry.archived) archived.push(entry);
    else active.push(entry);
  }
  return { active, archived };
}

let suppressRosterBlur = false;

function renderRosterModal(doc, backdropEl, ctx) {
  if (!backdropEl) return;
  if (!ctx || !ctx.open) {
    backdropEl.hidden = true;
    suppressRosterBlur = true;
    try { backdropEl.replaceChildren(); } finally { suppressRosterBlur = false; }
    return;
  }
  const {
    sourceTasks,
    projectMeta,
    archivedProjects,
    devLineProjects = [],
    availableBlueprints = [],
    projectBindings = {},
    defaultPipelineId = 'software-factory',
    initialQuery = '',
    preservedState = null,
    onStateChange = null,
    isDark,
    isDemo,
    handlers,
    onClose,
    onLocate,
    onQueryChange,
  } = ctx;
  const { active, archived } = buildRosterEntries(sourceTasks, projectMeta, archivedProjects);
  const totalDevFloors = Math.max(1, Math.ceil(devLineProjects.length / DEV_FLOOR_SIZE));
  const devIndexMap = new Map(devLineProjects.map((pid, idx) => [pid, idx]));
  const blueprintList = Array.isArray(availableBlueprints) && availableBlueprints.length > 0
    ? availableBlueprints
    : getFallbackBlueprints();
  const validPipeIds = new Set(blueprintList.map(bp => bp.id));
  let searchQuery = String(preservedState?.searchQuery ?? initialQuery ?? '');
  const rosterDraft = {
    addId: String(preservedState?.addId || ''),
    addLabel: String(preservedState?.addLabel || ''),
    searchQuery,
    editingLabels: preservedState?.editingLabels ? { ...preservedState.editingLabels } : {},
    errKey: String(preservedState?.errKey || ''),
    errRaw: String(preservedState?.errRaw || ''),
  };
  const syncRosterDraft = () => {
    if (onStateChange) {
      onStateChange({
        addId: rosterDraft.addId,
        addLabel: rosterDraft.addLabel,
        searchQuery,
        editingLabels: { ...rosterDraft.editingLabels },
        errKey: rosterDraft.errKey,
        errRaw: rosterDraft.errRaw,
      });
    }
  };

  const modal = el(doc, 'div', 'st-roster-modal');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', tr('studio.roster.title'));
  modal.addEventListener('click', e => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
  });

  const tri = el(doc, 'div', 'st-tri-bar');
  tri.append(el(doc, 'span', 'st-tri-r'), el(doc, 'span', 'st-tri-y'), el(doc, 'span', 'st-tri-b'));

  const head = el(doc, 'div', 'st-rmod-head');
  const titleBox = el(doc, 'div', 'st-rmod-title-wrap');
  titleBox.append(
    el(doc, 'h3', 'st-rmod-title', tr('studio.roster.title')),
    el(doc, 'span', 'st-rmod-summary', tr('studio.roster.summary', { active: active.length, archived: archived.length })),
  );
  const closeBtn = el(doc, 'button', 'st-rmod-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', tr('studio.roster.close_aria'));
  closeBtn.addEventListener('click', () => onClose());
  head.append(titleBox, closeBtn);

  const errBox = el(doc, 'div', 'st-rmod-err');
  errBox.setAttribute('role', 'alert');
  errBox.hidden = true;
  const showErr = (msg, errKey = '') => {
    rosterDraft.errKey = errKey || '';
    rosterDraft.errRaw = errKey ? '' : (msg || '');
    errBox.textContent = msg || '';
    errBox.hidden = !msg;
    syncRosterDraft();
  };
  if (rosterDraft.errKey) {
    errBox.textContent = tr(rosterDraft.errKey);
    errBox.hidden = false;
  } else if (rosterDraft.errRaw) {
    errBox.textContent = rosterDraft.errRaw;
    errBox.hidden = false;
  }

  const addForm = el(doc, 'form', 'st-rmod-add');
  addForm.noValidate = true;
  const idInput = el(doc, 'input', 'st-rmod-id-input');
  idInput.name = 'id';
  idInput.maxLength = 40;
  idInput.value = rosterDraft.addId;
  idInput.placeholder = tr('studio.roster.id_ph');
  idInput.setAttribute('aria-label', tr('studio.roster.id_aria'));
  idInput.autocomplete = 'off';
  idInput.addEventListener('input', () => { rosterDraft.addId = idInput.value; syncRosterDraft(); });

  const lblInput = el(doc, 'input', 'st-rmod-new-label');
  lblInput.name = 'label';
  lblInput.maxLength = 40;
  lblInput.value = rosterDraft.addLabel;
  lblInput.placeholder = tr('studio.roster.lbl_ph');
  lblInput.setAttribute('aria-label', tr('studio.roster.lbl_aria'));
  lblInput.autocomplete = 'off';
  lblInput.addEventListener('input', () => { rosterDraft.addLabel = lblInput.value; syncRosterDraft(); });

  const addBtn = el(doc, 'button', 'st-btn primary st-rmod-add-btn', tr('studio.roster.add_btn'));
  addBtn.type = 'submit';

  addForm.addEventListener('submit', async e => {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    showErr('');
    const pid = String(idInput.value || '').trim();
    const label = String(lblInput.value || '').trim();
    if (!STUDIO_SLUG_RE.test(pid)) {
      showErr(tr('studio.roster.err_id_fmt'), 'studio.roster.err_id_fmt');
      if (typeof idInput.focus === 'function') idInput.focus();
      return;
    }
    if (STUDIO_RESERVED_SLUGS.has(pid)) {
      showErr(tr('studio.roster.err_id_reserved'), 'studio.roster.err_id_reserved');
      if (typeof idInput.focus === 'function') idInput.focus();
      return;
    }
    if (label.length > 40) {
      showErr(tr('studio.roster.err_lbl_len'), 'studio.roster.err_lbl_len');
      return;
    }
    if (isDemo) {
      if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_add_emp'));
      return;
    }
    if (!handlers.onUpdateProject) return;
    addBtn.disabled = true;
    addBtn.textContent = tr('studio.roster.adding');
    try {
      await handlers.onUpdateProject({ id: pid, label, create: true }, { action: 'create' });
      idInput.value = '';
      lblInput.value = '';
      rosterDraft.addId = '';
      rosterDraft.addLabel = '';
      syncRosterDraft();
    } catch (err) {
      showErr((err && err.message) || tr('studio.roster.err_add'), err && err.message ? '' : 'studio.roster.err_add');
    } finally {
      if (addBtn.isConnected) {
        addBtn.disabled = false;
        addBtn.textContent = tr('studio.roster.add_btn');
      }
    }
  });
  addForm.append(idInput, lblInput, addBtn);

  // Instant search bar below the add form
  const searchBar = el(doc, 'div', 'st-rmod-search');
  const searchInput = el(doc, 'input', 'st-rmod-search-input');
  searchInput.type = 'search';
  searchInput.value = searchQuery;
  searchInput.placeholder = tr('studio.roster.search_ph');
  searchInput.setAttribute('aria-label', tr('studio.roster.search_aria'));
  searchInput.autocomplete = 'off';
  searchInput.dataset.rosterSearch = '1';

  const searchMeta = el(doc, 'span', 'st-rmod-search-meta');
  const clearSearchBtn = el(doc, 'button', 'st-rmod-search-clear', tr('studio.roster.clear'));
  clearSearchBtn.type = 'button';
  clearSearchBtn.hidden = !searchQuery.trim();
  searchBar.append(searchInput, searchMeta, clearSearchBtn);

  const buildSection = (title, items, totalCount, isArchivedSection, trimmedQuery) => {
    const sec = el(doc, 'section', 'st-rmod-sec');
    sec.dataset.rosterSection = isArchivedSection ? 'archived' : 'active';
    const countText = trimmedQuery ? `${items.length}/${totalCount}` : `${items.length}`;
    sec.append(el(doc, 'h4', 'st-rmod-sec-title', getLang() === 'en' ? `${title} (${countText})` : `${title}（${countText}）`));
    if (items.length === 0) {
      const emptyMsg = trimmedQuery
        ? (isArchivedSection ? tr('studio.roster.empty_archived_q', { q: trimmedQuery }) : tr('studio.roster.empty_active_q', { q: trimmedQuery }))
        : (isArchivedSection ? tr('studio.roster.empty_archived') : tr('studio.roster.empty_active'));
      sec.append(el(doc, 'p', 'st-rmod-empty', emptyMsg));
      return sec;
    }
    const list = el(doc, 'div', 'st-rmod-list');
    for (const item of items) {
      const row = el(doc, 'div', 'st-rmod-row' + (isArchivedSection ? ' is-archived' : ''));
      row.dataset.projectId = item.id;
      const helmet = projectHelmetColor(item.id, isDark);
      const devIdx = devIndexMap.has(item.id) ? devIndexMap.get(item.id) : -1;
      const floorNum = devIdx >= 0 ? Math.floor(devIdx / DEV_FLOOR_SIZE) + 1 : null;
      const idWrap = el(doc, 'div', 'st-rmod-id-wrap');
      idWrap.append(
        buildHelmetSwatchSvg(doc, helmet, 14),
        el(doc, 'span', 'st-rmod-slug mono', item.id),
      );
      if (!isArchivedSection && totalDevFloors > 1 && floorNum != null) {
        idWrap.append(el(doc, 'span', 'st-rmod-floor', `${floorNum}F`));
      }

      const initVal = item.label && item.label !== item.id ? item.label : '';
      let savedVal = initVal;
      let saving = false;

      const editWrap = el(doc, 'div', 'st-rmod-edit');
      const nameInput = el(doc, 'input', 'st-rmod-label-input');
      nameInput.type = 'text';
      nameInput.maxLength = 40;
      nameInput.value = Object.prototype.hasOwnProperty.call(rosterDraft.editingLabels, item.id)
        ? rosterDraft.editingLabels[item.id]
        : initVal;
      nameInput.placeholder = item.id;
      nameInput.setAttribute('aria-label', tr('studio.roster.name_aria', { id: item.id }));
      nameInput.dataset.rosterLabelInput = item.id;
      nameInput.addEventListener('input', () => {
        if (nameInput.value === savedVal) delete rosterDraft.editingLabels[item.id];
        else rosterDraft.editingLabels[item.id] = nameInput.value;
        syncRosterDraft();
      });

      const saveBtn = el(doc, 'button', 'st-rmod-btn is-save', tr('studio.roster.save'));
      saveBtn.type = 'button';
      saveBtn.dataset.rosterSave = item.id;

      const doSave = async () => {
        showErr('');
        const nextVal = String(nameInput.value || '').trim();
        if (saving || nextVal === savedVal) return;
        if (nextVal.length > 40) {
          showErr(tr('studio.roster.err_lbl_len'), 'studio.roster.err_lbl_len');
          return;
        }
        if (isDemo) {
          if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_rename_emp'));
          return;
        }
        if (!handlers.onUpdateProject) return;
        saving = true;
        saveBtn.disabled = true;
        try {
          await handlers.onUpdateProject({ id: item.id, label: nextVal }, { action: 'rename' });
          savedVal = nextVal;
          delete rosterDraft.editingLabels[item.id];
          syncRosterDraft();
        } catch (err) {
          showErr((err && err.message) || tr('studio.roster.err_rename'), err && err.message ? '' : 'studio.roster.err_rename');
        } finally {
          saving = false;
          if (saveBtn.isConnected) saveBtn.disabled = false;
        }
      };

      saveBtn.addEventListener('click', e => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        doSave();
      });
      nameInput.addEventListener('keydown', e => {
        if (e && e.key === 'Enter') {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          doSave();
        }
      });
      nameInput.addEventListener('blur', e => {
        if (suppressRosterBlur || nameInput.isConnected === false) return;
        if (doc?.documentElement?.dataset?.ttPaletteOpening === '1' || doc?.getElementById?.('palette')?.open) return;
        const rel = e?.relatedTarget;
        if (rel && typeof rel.closest === 'function' && rel.closest('#palette, #langToggle, [data-control="site-lang"]')) return;
        const cur = String(nameInput.value || '').trim();
        if (cur !== savedVal) doSave();
      });

      editWrap.append(nameInput, saveBtn);

      const metaWrap = el(doc, 'div', 'st-rmod-row-actions');
      const cnt = el(doc, 'span', 'st-rmod-count' + (item.openCount > 0 ? ' has-open' : ''), item.openCount > 0 ? tr('studio.roster.open_cnt', { count: item.openCount }) : tr('studio.roster.idle'));
      metaWrap.append(cnt);

      if (!isArchivedSection) {
        if (blueprintList.length > 1) {
          const pipeSel = el(doc, 'select', 'st-rmod-pipe-sel');
          pipeSel.dataset.rosterPipeline = item.id;
          pipeSel.setAttribute('aria-label', tr('studio.roster.pipe_aria', { id: item.id }));
          pipeSel.title = tr('studio.roster.pipe_title');
          let boundId = resolveProjectPipelineId(item.id, projectBindings, defaultPipelineId, validPipeIds);
          for (const bp of blueprintList) {
            const opt = el(doc, 'option', null, bp.name);
            opt.value = bp.id;
            if (bp.id === boundId) opt.selected = true;
            pipeSel.append(opt);
          }
          pipeSel.value = boundId;
          pipeSel.addEventListener('change', async e => {
            if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
            showErr('');
            const nextPid = String(pipeSel.value || defaultPipelineId);
            if (nextPid === boundId) return;
            if (isDemo) {
              pipeSel.value = boundId;
              if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_bind'));
              return;
            }
            if (!handlers.onMutatePipelines) return;
            const targetBp = blueprintList.find(b => b.id === nextPid);
            pipeSel.disabled = true;
            try {
              await handlers.onMutatePipelines(
                { action: 'bind_project', project: item.id, pipeline_id: nextPid },
                tr('studio.roster.bound_notice', { id: item.id, name: targetBp?.name || nextPid }),
              );
              boundId = nextPid;
            } catch (err) {
              pipeSel.value = boundId;
              showErr((err && err.message) || tr('studio.roster.err_bind'));
            } finally {
              if (pipeSel.isConnected) pipeSel.disabled = false;
            }
          });
          metaWrap.append(pipeSel);
        }

        const locateBtn = el(doc, 'button', 'st-rmod-btn is-locate', tr('studio.roster.locate'));
        locateBtn.type = 'button';
        locateBtn.dataset.rosterLocate = item.id;
        locateBtn.title = floorNum != null
          ? (totalDevFloors > 1 ? tr('studio.roster.locate_floor', { floor: floorNum }) : tr('studio.roster.locate_here'))
          : tr('studio.roster.locate_filter', { id: item.id });
        locateBtn.addEventListener('click', e => {
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          if (onLocate) onLocate(item.id);
        });
        metaWrap.append(locateBtn);
      }

      const toggleBtn = el(
        doc,
        'button',
        'st-rmod-btn ' + (isArchivedSection ? 'is-restore' : 'is-archive'),
        isArchivedSection ? tr('studio.roster.restore') : tr('studio.emp_pop.archive_btn'),
      );
      toggleBtn.type = 'button';
      toggleBtn.dataset.rosterToggle = item.id;
      toggleBtn.dataset.nextArchived = String(!isArchivedSection);
      toggleBtn.addEventListener('click', async e => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        showErr('');
        if (isDemo) {
          if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_emp_state'));
          return;
        }
        if (!handlers.onUpdateProject) return;
        toggleBtn.disabled = true;
        try {
          await handlers.onUpdateProject(
            { id: item.id, archived: !isArchivedSection },
            { action: isArchivedSection ? 'restore' : 'archive' },
          );
        } catch (err) {
          showErr((err && err.message) || tr('studio.roster.err_archive'));
          if (toggleBtn.isConnected) toggleBtn.disabled = false;
        }
      });
      metaWrap.append(toggleBtn);
      row.append(idWrap, editWrap, metaWrap);
      list.append(row);
    }
    sec.append(list);
    return sec;
  };

  const body = el(doc, 'div', 'st-rmod-body');
  const renderSections = () => {
    const trimmed = searchQuery.trim();
    const filteredActive = filterRosterEntries(active, trimmed);
    const filteredArchived = filterRosterEntries(archived, trimmed);
    clearSearchBtn.hidden = !trimmed;
    searchMeta.textContent = trimmed
      ? tr('studio.roster.match_summary', { shown: filteredActive.length + filteredArchived.length, total: active.length + archived.length })
      : '';
    if (trimmed && filteredActive.length === 0 && filteredArchived.length === 0) {
      const emptyBox = el(doc, 'div', 'st-rmod-search-empty');
      emptyBox.append(el(doc, 'p', 'st-rmod-empty', tr('studio.roster.empty_both_q', { q: trimmed })));
      const resetBtn = el(doc, 'button', 'st-btn', tr('studio.roster.clear_search'));
      resetBtn.type = 'button';
      resetBtn.addEventListener('click', () => {
        searchQuery = '';
        searchInput.value = '';
        if (onQueryChange) onQueryChange('');
        renderSections();
        if (typeof searchInput.focus === 'function') searchInput.focus();
      });
      emptyBox.append(resetBtn);
      body.replaceChildren(emptyBox);
      return;
    }
    body.replaceChildren(
      buildSection(tr('studio.roster.sec_active'), filteredActive, active.length, false, trimmed),
      buildSection(tr('studio.roster.sec_archived'), filteredArchived, archived.length, true, trimmed),
    );
  };
  renderSections();

  searchInput.addEventListener('input', () => {
    searchQuery = String(searchInput.value || '');
    rosterDraft.searchQuery = searchQuery;
    syncRosterDraft();
    if (onQueryChange) onQueryChange(searchQuery);
    renderSections();
  });
  clearSearchBtn.addEventListener('click', () => {
    searchQuery = '';
    searchInput.value = '';
    rosterDraft.searchQuery = '';
    syncRosterDraft();
    if (onQueryChange) onQueryChange('');
    renderSections();
    if (typeof searchInput.focus === 'function') searchInput.focus();
  });

  modal.append(tri, head, addForm, searchBar, errBox, body);
  suppressRosterBlur = true;
  try { backdropEl.replaceChildren(modal); } finally { suppressRosterBlur = false; }
  backdropEl.hidden = false;
}

function makeStarterBlueprintDraft(existingIds = new Set()) {
  let id = 'custom-flow';
  let seq = 2;
  while (existingIds.has(id)) {
    id = `custom-flow-${seq}`;
    seq += 1;
  }
  return {
    id,
    name: tr('studio.pmod.starter_name'),
    description: '',
    theme: 'factory',
    sensing: { worktree_roles: false, pr_ci: false },
    fast_tracks: [],
    stages: getLang() === 'en'
      ? [
        { key: 'brief', label: 'Briefing', short_label: 'Brief', room: 'exec_suite', staffing: 'singleton', state_hint: 'running', shelf_label: 'Brief Shelf', short_shelf_label: 'Brief', keywords: ['簡報', '規劃', 'brief'] },
        { key: 'build', label: 'Execution', short_label: 'Build', room: 'multi_desk', staffing: 'per_project', state_hint: 'running', shelf_label: 'Build Shelf', short_shelf_label: 'Build', keywords: ['製作', '執行', 'build'] },
        { key: 'verify', label: 'QA Review', short_label: 'QA', room: 'review_gallery', staffing: 'singleton', state_hint: 'review', shelf_label: 'QA Shelf', short_shelf_label: 'QA', keywords: ['審核', '驗收', 'verify'] },
        { key: 'release', label: 'Release', short_label: 'Pub', room: 'publish_gate', staffing: 'terminal', state_hint: 'closed', shelf_label: '', short_shelf_label: '', keywords: [] },
      ]
      : [
        { key: 'brief', label: '需求簡報', short_label: '簡報', room: 'exec_suite', staffing: 'singleton', state_hint: 'running', shelf_label: '待簡報貨架', short_shelf_label: '待簡報', keywords: ['簡報', '規劃'] },
        { key: 'build', label: '製作執行', short_label: '執行', room: 'multi_desk', staffing: 'per_project', state_hint: 'running', shelf_label: '待執行貨架', short_shelf_label: '待執行', keywords: ['製作', '執行'] },
        { key: 'verify', label: '品質審核', short_label: '審核', room: 'review_gallery', staffing: 'singleton', state_hint: 'review', shelf_label: '待審核貨架', short_shelf_label: '待審核', keywords: ['審核', '驗收'] },
        { key: 'release', label: '完成發布', short_label: '發布', room: 'publish_gate', staffing: 'terminal', state_hint: 'closed', shelf_label: '', short_shelf_label: '', keywords: [] },
      ],
  };
}

function cloneBlueprintAsCustomDraft(bp, existingIds = new Set()) {
  const baseId = String(bp?.id || 'custom').replace(/-custom(?:-\d+)?$/, '');
  let id = `${baseId}-custom`;
  let seq = 2;
  while (existingIds.has(id) || id === 'software-factory') {
    id = `${baseId}-custom-${seq}`;
    seq += 1;
  }
  const baseName = String(bp?.name || tr('studio.pmod.custom_default')).replace(/(?:（自訂）|\s*\(Custom\))$/, '');
  return {
    id: id.slice(0, 40),
    name: tr('studio.pmod.custom_suffix', { base: baseName }).slice(0, 40),
    description: String(bp?.description || ''),
    theme: bp?.theme === 'office' ? 'office' : 'factory',
    sensing: {
      worktree_roles: Boolean(bp?.sensing?.worktree_roles),
      pr_ci: Boolean(bp?.sensing?.pr_ci),
    },
    fast_tracks: Array.isArray(bp?.fast_tracks) ? [...bp.fast_tracks] : [],
    stages: (Array.isArray(bp?.stages) ? bp.stages : []).map(s => ({
      key: String(s.key || ''),
      label: String(s.label || ''),
      short_label: String(s.short_label || ''),
      room: String(s.room || 'multi_desk'),
      staffing: String(s.staffing || 'singleton'),
      state_hint: String(s.state_hint || 'running'),
      shelf_label: String(s.shelf_label || ''),
      short_shelf_label: String(s.short_shelf_label || ''),
      keywords: Array.isArray(s.keywords) ? [...s.keywords] : [],
      ...(s.weight != null ? { weight: s.weight } : {}),
    })),
  };
}

function blueprintToCleanJson(bp) {
  const out = {
    id: String(bp?.id || ''),
    name: String(bp?.name || ''),
    theme: bp?.theme === 'office' ? 'office' : 'factory',
    sensing: {
      worktree_roles: Boolean(bp?.sensing?.worktree_roles),
      pr_ci: Boolean(bp?.sensing?.pr_ci),
    },
    fast_tracks: Array.isArray(bp?.fast_tracks) ? bp.fast_tracks : [],
    stages: (Array.isArray(bp?.stages) ? bp.stages : []).map(s => {
      const st = {
        key: String(s.key || ''),
        label: String(s.label || ''),
        short_label: String(s.short_label || ''),
        room: String(s.room || 'multi_desk'),
        staffing: String(s.staffing || 'singleton'),
        state_hint: String(s.state_hint || 'running'),
        shelf_label: s.staffing === 'terminal' ? '' : String(s.shelf_label || ''),
        short_shelf_label: s.staffing === 'terminal' ? '' : String(s.short_shelf_label || ''),
        keywords: Array.isArray(s.keywords) ? s.keywords : [],
      };
      if (s.weight != null) st.weight = s.weight;
      return st;
    }),
  };
  if (bp?.description) out.description = String(bp.description);
  return JSON.stringify(out, null, 2);
}

function renderPipeEditorModal(doc, backdropEl, ctx) {
  if (!backdropEl) return;
  if (!ctx || !ctx.open) {
    backdropEl.hidden = true;
    backdropEl.replaceChildren();
    return;
  }
  const {
    availableBlueprints = [],
    rawBlueprints = [],
    activeBlueprint = DEFAULT_SOFTWARE_BLUEPRINT,
    isDemo = false,
    handlers = {},
    onClose,
  } = ctx;

  const blueprints = Array.isArray(availableBlueprints) && availableBlueprints.length > 0
    ? availableBlueprints
    : getFallbackBlueprints();
  const rawById = new Map(
    (Array.isArray(rawBlueprints) && rawBlueprints.length > 0
      ? rawBlueprints
      : [BUILTIN_BLUEPRINTS['software-factory'], BUILTIN_BLUEPRINTS['content-studio'], BUILTIN_BLUEPRINTS['ops-desk']])
      .filter(b => b && b.id)
      .map(b => [b.id, b]),
  );
  const existingIds = new Set(blueprints.map(b => b.id));

  let activeTab = ctx.preservedState?.activeTab || 'form';
  let editingExistingId = ctx.preservedState ? ctx.preservedState.editingExistingId : (!activeBlueprint?.builtin ? activeBlueprint.id : null);
  let draft = ctx.preservedState?.draft || (!activeBlueprint?.builtin
    ? {
      id: activeBlueprint.id,
      name: activeBlueprint.name,
      description: activeBlueprint.description || '',
      theme: activeBlueprint.theme || 'factory',
      sensing: {
        worktree_roles: Boolean(activeBlueprint.sensing?.worktree_roles),
        pr_ci: Boolean(activeBlueprint.sensing?.pr_ci),
      },
      fast_tracks: Array.isArray(activeBlueprint.fast_tracks) ? [...activeBlueprint.fast_tracks] : [],
      stages: activeBlueprint.stages.map(s => ({ ...s, keywords: Array.isArray(s.keywords) ? [...s.keywords] : [] })),
    }
    : makeStarterBlueprintDraft(existingIds));
  let jsonText = ctx.preservedState?.jsonText ?? blueprintToCleanJson(draft);
  let errState = ctx.preservedState?.errState || null;
  let saving = false;
  const syncPreserved = () => {
    if (ctx.onStateChange) ctx.onStateChange({ activeTab, editingExistingId, draft, jsonText, errState });
  };

  const modal = el(doc, 'div', 'st-pipe-modal');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', tr('studio.pmod.title'));
  modal.addEventListener('click', e => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
  });

  const tri = el(doc, 'div', 'st-tri-bar');
  tri.append(el(doc, 'span', 'st-tri-r'), el(doc, 'span', 'st-tri-y'), el(doc, 'span', 'st-tri-b'));

  const head = el(doc, 'div', 'st-pmod-head');
  const titleWrap = el(doc, 'div', 'st-pmod-title-wrap');
  titleWrap.append(
    el(doc, 'h3', 'st-pmod-title', tr('studio.pmod.title')),
    el(doc, 'span', 'st-pmod-sub', tr('studio.pmod.sub')),
  );
  const closeBtn = el(doc, 'button', 'st-pmod-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', tr('studio.pmod.close_aria'));
  closeBtn.addEventListener('click', () => onClose());
  head.append(titleWrap, closeBtn);

  const errBox = el(doc, 'div', 'st-pmod-err');
  errBox.setAttribute('role', 'alert');
  errBox.hidden = true;
  const resolveErrText = st => {
    if (!st) return '';
    if (st.kind === 'form_validation') {
      const built = buildBlueprintPayload(draft);
      return !built.ok && built.errors.length ? built.errors.join(getLang() === 'en' ? '; ' : '；') : '';
    }
    if (st.kind === 'json_parse') return tr('studio.pmod.err_json_parse');
    if (st.kind === 'json_stages') return tr('studio.pmod.err_json_stages');
    if (st.kind === 'json_validation') {
      try {
        const built = buildBlueprintPayload(JSON.parse(jsonText));
        return !built.ok && built.errors.length ? built.errors.join(getLang() === 'en' ? '; ' : '；') : '';
      } catch {
        return tr('studio.pmod.err_json_parse');
      }
    }
    if (st.kind === 'key' && st.key) return tr(st.key);
    return String(st.message || '');
  };
  const showErr = (msg, nextState = null) => {
    errState = msg ? (nextState || { kind: 'raw', message: msg }) : null;
    errBox.textContent = msg || '';
    errBox.hidden = !msg;
    syncPreserved();
  };
  if (errState) {
    const restoredMsg = resolveErrText(errState);
    if (restoredMsg) {
      errBox.textContent = restoredMsg;
      errBox.hidden = false;
    } else {
      errState = null;
    }
  }

  const layout = el(doc, 'div', 'st-pmod-layout');
  const listCol = el(doc, 'aside', 'st-pmod-list-col');
  const editorCol = el(doc, 'div', 'st-pmod-editor-col');

  const tabsBar = el(doc, 'div', 'st-pmod-tabs');
  tabsBar.setAttribute('role', 'tablist');
  const formTabBtn = el(doc, 'button', 'st-pmod-tab', tr('studio.pmod.tab_form'));
  formTabBtn.type = 'button';
  formTabBtn.dataset.pipeTab = 'form';
  const jsonTabBtn = el(doc, 'button', 'st-pmod-tab', tr('studio.pmod.tab_json'));
  jsonTabBtn.type = 'button';
  jsonTabBtn.dataset.pipeTab = 'json';
  tabsBar.append(formTabBtn, jsonTabBtn);

  const editorBody = el(doc, 'div', 'st-pmod-editor-body');

  function syncDraftToJson() {
    jsonText = blueprintToCleanJson(draft);
    syncPreserved();
  }

  function renderSidebar() {
    const sbHead = el(doc, 'div', 'st-pmod-sb-head');
    sbHead.append(el(doc, 'h4', 'st-pmod-sb-title', tr('studio.pmod.sb_title', { count: blueprints.length })));
    const newBtn = el(doc, 'button', 'st-btn primary st-pmod-new-btn', tr('studio.pmod.new_btn'));
    newBtn.type = 'button';
    newBtn.dataset.pipeNew = '1';
    newBtn.addEventListener('click', () => {
      showErr('');
      editingExistingId = null;
      draft = makeStarterBlueprintDraft(existingIds);
      syncDraftToJson();
      activeTab = 'form';
      renderAll();
    });
    sbHead.append(newBtn);

    const list = el(doc, 'div', 'st-pmod-bp-list');
    for (const bp of blueprints) {
      const isSelected = editingExistingId === bp.id || (!editingExistingId && bp.id === activeBlueprint?.id);
      const card = el(doc, 'div', 'st-pmod-bp-item' + (isSelected ? ' is-selected' : ''));
      card.dataset.pipeItem = bp.id;

      const top = el(doc, 'div', 'st-pmod-bp-top');
      top.append(
        el(doc, 'span', 'st-pmod-bp-name', bp.name),
        el(doc, 'span', 'st-pmod-bp-badge' + (bp.builtin ? ' is-builtin' : ' is-custom'), bp.builtin ? tr('studio.pmod.badge_builtin') : tr('studio.pmod.badge_custom')),
        el(doc, 'span', 'st-pmod-bp-count', tr('studio.pmod.stage_cnt', { count: bp.stages.length })),
      );
      const meta = el(doc, 'div', 'st-pmod-bp-id mono', bp.id);
      const flow = el(doc, 'div', 'st-pmod-bp-flow', bp.stages.map(s => s.short_label || s.label).join(' → '));

      const acts = el(doc, 'div', 'st-pmod-bp-acts');
      if (bp.builtin) {
        const cloneBtn = el(doc, 'button', 'st-pmod-btn is-clone', tr('studio.pmod.clone_custom'));
        cloneBtn.type = 'button';
        cloneBtn.dataset.pipeClone = bp.id;
        cloneBtn.addEventListener('click', () => {
          showErr('');
          editingExistingId = null;
          draft = cloneBlueprintAsCustomDraft(bp, existingIds);
          syncDraftToJson();
          activeTab = 'form';
          renderAll();
        });
        const viewJsonBtn = el(doc, 'button', 'st-pmod-btn', tr('studio.pmod.view_json'));
        viewJsonBtn.type = 'button';
        viewJsonBtn.dataset.pipeInspectJson = bp.id;
        viewJsonBtn.addEventListener('click', () => {
          showErr('');
          jsonText = blueprintToCleanJson(rawById.get(bp.id) || bp);
          activeTab = 'json';
          renderAll();
        });
        acts.append(cloneBtn, viewJsonBtn);
        if (bp.id === 'software-factory') {
          acts.append(el(doc, 'span', 'st-pmod-lock-note', tr('studio.pmod.lock_note')));
        }
      } else {
        const editBtn = el(doc, 'button', 'st-pmod-btn is-edit', tr('studio.pmod.edit'));
        editBtn.type = 'button';
        editBtn.dataset.pipeEdit = bp.id;
        editBtn.addEventListener('click', () => {
          showErr('');
          editingExistingId = bp.id;
          draft = {
            id: bp.id,
            name: bp.name,
            description: bp.description || '',
            theme: bp.theme || 'factory',
            sensing: {
              worktree_roles: Boolean(bp.sensing?.worktree_roles),
              pr_ci: Boolean(bp.sensing?.pr_ci),
            },
            fast_tracks: Array.isArray(bp.fast_tracks) ? [...bp.fast_tracks] : [],
            stages: bp.stages.map(s => ({ ...s, keywords: Array.isArray(s.keywords) ? [...s.keywords] : [] })),
          };
          syncDraftToJson();
          activeTab = 'form';
          renderAll();
        });
        const cloneBtn = el(doc, 'button', 'st-pmod-btn is-clone', tr('studio.pmod.clone'));
        cloneBtn.type = 'button';
        cloneBtn.dataset.pipeClone = bp.id;
        cloneBtn.addEventListener('click', () => {
          showErr('');
          editingExistingId = null;
          draft = cloneBlueprintAsCustomDraft(bp, existingIds);
          syncDraftToJson();
          activeTab = 'form';
          renderAll();
        });
        const delBtn = el(doc, 'button', 'st-pmod-btn is-delete', tr('studio.pmod.del'));
        delBtn.type = 'button';
        delBtn.dataset.pipeDelete = bp.id;
        delBtn.addEventListener('click', async () => {
          showErr('');
          if (isDemo) {
            if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_del_bp'));
            return;
          }
          if (!handlers.onMutatePipelines || saving) return;
          saving = true;
          delBtn.disabled = true;
          try {
            await handlers.onMutatePipelines(
              { action: 'delete_pipeline', id: bp.id },
              tr('studio.pmod.deleted_notice', { name: bp.name }),
            );
            onClose();
          } catch (err) {
            showErr((err && err.message) || tr('studio.pmod.err_del'));
            if (delBtn.isConnected) delBtn.disabled = false;
          } finally {
            saving = false;
          }
        });
        acts.append(editBtn, cloneBtn, delBtn);
      }

      card.append(top, meta, flow, acts);
      list.append(card);
    }
    listCol.replaceChildren(sbHead, list);
  }

  function renderFormPane() {
    const form = el(doc, 'form', 'st-pmod-form');
    form.noValidate = true;

    const metaGrid = el(doc, 'div', 'st-pmod-meta-grid');

    const idField = el(doc, 'label', 'st-pmod-field');
    idField.append(el(doc, 'span', 'st-pmod-lbl', tr('studio.pmod.lbl_id')));
    const idIn = el(doc, 'input', 'st-pmod-input mono');
    idIn.name = 'pipeId';
    idIn.dataset.pipeField = 'id';
    idIn.maxLength = 40;
    idIn.value = draft.id || '';
    idIn.placeholder = tr('studio.pmod.ph_id');
    idIn.autocomplete = 'off';
    idIn.addEventListener('input', () => { draft.id = idIn.value; syncPreserved(); });
    idField.append(idIn);

    const nameField = el(doc, 'label', 'st-pmod-field');
    nameField.append(el(doc, 'span', 'st-pmod-lbl', tr('studio.pmod.lbl_name')));
    const nameIn = el(doc, 'input', 'st-pmod-input');
    nameIn.name = 'pipeName';
    nameIn.dataset.pipeField = 'name';
    nameIn.maxLength = 40;
    nameIn.value = draft.name || '';
    nameIn.placeholder = tr('studio.pmod.ph_name');
    nameIn.autocomplete = 'off';
    nameIn.addEventListener('input', () => { draft.name = nameIn.value; syncPreserved(); });
    nameField.append(nameIn);

    const themeField = el(doc, 'label', 'st-pmod-field');
    themeField.append(el(doc, 'span', 'st-pmod-lbl', tr('studio.pmod.lbl_theme')));
    const themeSel = el(doc, 'select', 'st-pmod-select');
    themeSel.name = 'pipeTheme';
    themeSel.dataset.pipeField = 'theme';
    for (const [val, lbl] of [['factory', tr('studio.pmod.theme_factory')], ['office', tr('studio.pmod.theme_office')]]) {
      const o = el(doc, 'option', null, lbl);
      o.value = val;
      if (val === (draft.theme || 'factory')) o.selected = true;
      themeSel.append(o);
    }
    themeSel.value = draft.theme || 'factory';
    themeSel.addEventListener('change', () => { draft.theme = themeSel.value; syncPreserved(); });
    themeField.append(themeSel);

    metaGrid.append(idField, nameField, themeField);

    const senseRow = el(doc, 'div', 'st-pmod-sense-row');
    const makeCheck = (key, label) => {
      const wrap = el(doc, 'label', 'st-pmod-check');
      const cb = el(doc, 'input');
      cb.type = 'checkbox';
      cb.checked = Boolean(draft.sensing?.[key]);
      cb.dataset.pipeField = key;
      cb.addEventListener('change', () => {
        draft.sensing = { ...(draft.sensing || {}), [key]: cb.checked };
        syncPreserved();
      });
      wrap.append(cb, el(doc, 'span', null, label));
      return wrap;
    };
    const ftWrap = el(doc, 'label', 'st-pmod-ft-wrap');
    ftWrap.append(el(doc, 'span', 'st-pmod-lbl', tr('studio.pmod.lbl_ft')));
    const ftIn = el(doc, 'input', 'st-pmod-input st-pmod-ft-in mono');
    ftIn.dataset.pipeField = 'fast_tracks';
    ftIn.placeholder = tr('studio.pmod.ph_ft');
    ftIn.value = Array.isArray(draft.fast_tracks) ? draft.fast_tracks.join(', ') : String(draft.fast_tracks || '');
    ftIn.addEventListener('input', () => {
      draft.fast_tracks = ftIn.value.split(/[,、，\s]+/).filter(Boolean);
      syncPreserved();
    });
    ftWrap.append(ftIn);
    senseRow.append(
      makeCheck('worktree_roles', tr('studio.pmod.chk_wt')),
      makeCheck('pr_ci', tr('studio.pmod.chk_ci')),
      ftWrap,
    );

    const stagesHead = el(doc, 'div', 'st-pmod-stages-head');
    stagesHead.append(el(doc, 'h4', 'st-pmod-stages-title', tr('studio.pmod.stages_title', { count: draft.stages.length })));
    const addStageBtn = el(doc, 'button', 'st-pmod-btn is-add-stage', tr('studio.pmod.add_stage'));
    addStageBtn.type = 'button';
    addStageBtn.dataset.pipeAddStage = '1';
    addStageBtn.disabled = draft.stages.length >= 8;
    addStageBtn.addEventListener('click', () => {
      if (draft.stages.length >= 8) return;
      const num = draft.stages.length;
      const newStage = {
        key: `stage_${num}`,
        label: tr('studio.pmod.new_stage_lbl', { num }),
        short_label: tr('studio.pmod.new_stage_short', { num }),
        room: 'studio_lab',
        staffing: 'singleton',
        state_hint: 'running',
        shelf_label: tr('studio.pmod.new_stage_shelf', { num }),
        short_shelf_label: tr('studio.pmod.new_stage_short_shelf', { num }),
        keywords: [],
      };
      draft.stages.splice(draft.stages.length - 1, 0, newStage);
      renderAll();
    });
    stagesHead.append(addStageBtn);

    const stagesList = el(doc, 'div', 'st-pmod-stages-list');
    const lastIdx = draft.stages.length - 1;
    draft.stages.forEach((st, idx) => {
      const isTerm = idx === lastIdx;
      const num = idx + 1;
      if (isTerm) {
        st.staffing = 'terminal';
        st.state_hint = 'closed';
      } else if (st.staffing === 'terminal') {
        st.staffing = 'singleton';
        st.state_hint = 'running';
      }
      const row = el(doc, 'div', 'st-pmod-stage-row' + (isTerm ? ' is-terminal' : ''));
      row.dataset.stageIndex = String(idx);

      const numBadge = el(doc, 'span', 'st-pmod-stage-num mono', String(num).padStart(2, '0'));

      const keyIn = el(doc, 'input', 'st-pmod-st-key mono');
      keyIn.dataset.stageField = 'key';
      keyIn.placeholder = 'key';
      keyIn.maxLength = 25;
      keyIn.value = st.key || '';
      keyIn.setAttribute('aria-label', tr('studio.pmod.stage_key_aria', { num }));
      keyIn.addEventListener('input', () => { st.key = keyIn.value; syncPreserved(); });

      const lblIn = el(doc, 'input', 'st-pmod-st-label');
      lblIn.dataset.stageField = 'label';
      lblIn.placeholder = tr('studio.pmod.stage_lbl_ph');
      lblIn.maxLength = 16;
      lblIn.value = st.label || '';
      lblIn.setAttribute('aria-label', tr('studio.pmod.stage_lbl_aria', { num }));
      lblIn.addEventListener('input', () => {
        st.label = lblIn.value;
        if (!st._shortTouched) {
          st.short_label = lblIn.value.trim().slice(0, 4);
          shortIn.value = st.short_label;
        }
        syncPreserved();
      });

      const shortIn = el(doc, 'input', 'st-pmod-st-short');
      shortIn.dataset.stageField = 'short_label';
      shortIn.placeholder = tr('studio.pmod.stage_short_ph');
      shortIn.maxLength = 6;
      shortIn.value = st.short_label || '';
      shortIn.setAttribute('aria-label', tr('studio.pmod.stage_short_aria', { num }));
      shortIn.addEventListener('input', () => {
        st._shortTouched = true;
        st.short_label = shortIn.value;
        syncPreserved();
      });

      const roomSel = el(doc, 'select', 'st-pmod-st-room');
      roomSel.dataset.stageField = 'room';
      roomSel.setAttribute('aria-label', tr('studio.pmod.stage_room_aria', { num }));
      for (const rk of VALID_PIPE_ROOMS) {
        const o = el(doc, 'option', null, roomLabel(rk));
        o.value = rk;
        if (rk === st.room) o.selected = true;
        roomSel.append(o);
      }
      roomSel.value = st.room || (isTerm ? 'publish_gate' : 'multi_desk');
      roomSel.addEventListener('change', () => { st.room = roomSel.value; syncPreserved(); });

      const staffSel = el(doc, 'select', 'st-pmod-st-staff');
      staffSel.dataset.stageField = 'staffing';
      staffSel.setAttribute('aria-label', tr('studio.pmod.stage_staff_aria', { num }));
      const staffChoices = isTerm ? ['terminal'] : ['singleton', 'per_project'];
      for (const sk of staffChoices) {
        const o = el(doc, 'option', null, staffingLabel(sk));
        o.value = sk;
        if (sk === st.staffing) o.selected = true;
        staffSel.append(o);
      }
      staffSel.value = st.staffing;
      staffSel.disabled = isTerm;
      staffSel.addEventListener('change', () => { st.staffing = staffSel.value; syncPreserved(); });

      const hintSel = el(doc, 'select', 'st-pmod-st-hint');
      hintSel.dataset.stageField = 'state_hint';
      hintSel.setAttribute('aria-label', tr('studio.pmod.stage_hint_aria', { num }));
      const hintChoices = isTerm ? ['closed'] : ['running', 'review'];
      for (const hk of hintChoices) {
        const o = el(doc, 'option', null, stateHintLabel(hk));
        o.value = hk;
        if (hk === st.state_hint) o.selected = true;
        hintSel.append(o);
      }
      hintSel.value = st.state_hint;
      hintSel.disabled = isTerm;
      hintSel.addEventListener('change', () => { st.state_hint = hintSel.value; syncPreserved(); });

      const shelfIn = el(doc, 'input', 'st-pmod-st-shelf');
      shelfIn.dataset.stageField = 'shelf_label';
      shelfIn.maxLength = 16;
      shelfIn.placeholder = isTerm ? tr('studio.pmod.stage_shelf_term') : tr('studio.pmod.stage_shelf_ph');
      shelfIn.value = isTerm ? '' : (st.shelf_label || '');
      shelfIn.disabled = isTerm;
      shelfIn.setAttribute('aria-label', tr('studio.pmod.stage_shelf_aria', { num }));
      shelfIn.addEventListener('input', () => {
        st.shelf_label = shelfIn.value;
        st.short_shelf_label = shelfIn.value.trim().replace(/貨架$/, '').slice(0, 6);
        syncPreserved();
      });

      const ops = el(doc, 'div', 'st-pmod-st-ops');
      const upBtn = el(doc, 'button', 'st-pmod-mini-btn', tr('studio.pmod.up'));
      upBtn.type = 'button';
      upBtn.dataset.stageMove = 'up';
      upBtn.disabled = isTerm || idx === 0;
      upBtn.addEventListener('click', () => {
        if (idx <= 0 || isTerm) return;
        const [moved] = draft.stages.splice(idx, 1);
        draft.stages.splice(idx - 1, 0, moved);
        renderAll();
      });

      const downBtn = el(doc, 'button', 'st-pmod-mini-btn', tr('studio.pmod.down'));
      downBtn.type = 'button';
      downBtn.dataset.stageMove = 'down';
      downBtn.disabled = isTerm || idx >= lastIdx - 1;
      downBtn.addEventListener('click', () => {
        if (isTerm || idx >= lastIdx - 1) return;
        const [moved] = draft.stages.splice(idx, 1);
        draft.stages.splice(idx + 1, 0, moved);
        renderAll();
      });

      const rmBtn = el(doc, 'button', 'st-pmod-mini-btn is-del', tr('studio.pmod.remove'));
      rmBtn.type = 'button';
      rmBtn.dataset.stageRemove = '1';
      rmBtn.disabled = isTerm || draft.stages.length <= 3;
      rmBtn.addEventListener('click', () => {
        if (isTerm || draft.stages.length <= 3) return;
        draft.stages.splice(idx, 1);
        renderAll();
      });
      ops.append(upBtn, downBtn, rmBtn);

      row.append(numBadge, keyIn, lblIn, shortIn, roomSel, staffSel, hintSel, shelfIn, ops);
      stagesList.append(row);
    });

    const foot = el(doc, 'div', 'st-pmod-foot');
    const saveBtn = el(doc, 'button', 'st-btn primary st-pmod-save-btn', editingExistingId ? tr('studio.pmod.save_update') : tr('studio.pmod.save_new'));
    saveBtn.type = 'submit';
    saveBtn.dataset.pipeSaveForm = '1';
    const cancelBtn = el(doc, 'button', 'st-btn', tr('studio.pmod.cancel'));
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => onClose());
    foot.append(cancelBtn, saveBtn);

    form.addEventListener('submit', async e => {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      showErr('');
      const built = buildBlueprintPayload(draft);
      if (!built.ok || !built.payload) {
        showErr(built.errors.join(getLang() === 'en' ? '; ' : '；'), { kind: 'form_validation' });
        return;
      }
      if (isDemo) {
        if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_save_bp'));
        return;
      }
      if (!handlers.onMutatePipelines || saving) return;
      saving = true;
      saveBtn.disabled = true;
      saveBtn.textContent = tr('studio.pmod.saving');
      try {
        await handlers.onMutatePipelines(
          { action: 'upsert_pipeline', pipeline: built.payload },
          tr('studio.pmod.applied_notice', { name: built.payload.name }),
        );
        onClose();
      } catch (err) {
        showErr((err && err.message) || tr('studio.pmod.err_save'));
        if (saveBtn.isConnected) {
          saveBtn.disabled = false;
          saveBtn.textContent = editingExistingId ? tr('studio.pmod.save_update') : tr('studio.pmod.save_new');
        }
      } finally {
        saving = false;
      }
    });

    form.append(metaGrid, senseRow, stagesHead, stagesList, foot);
    editorBody.replaceChildren(form);
  }

  function renderJsonPane() {
    const pane = el(doc, 'div', 'st-pmod-json-pane');
    const hint = el(doc, 'p', 'st-pmod-json-hint', tr('studio.pmod.json_hint'));
    const tools = el(doc, 'div', 'st-pmod-json-tools');

    const loadActiveBtn = el(doc, 'button', 'st-pmod-btn', tr('studio.pmod.load_active_json'));
    loadActiveBtn.type = 'button';
    loadActiveBtn.dataset.pipeJsonLoadActive = '1';
    loadActiveBtn.addEventListener('click', () => {
      showErr('');
      jsonText = blueprintToCleanJson(rawById.get(activeBlueprint?.id) || activeBlueprint);
      area.value = jsonText;
      syncPreserved();
    });

    const syncDraftBtn = el(doc, 'button', 'st-pmod-btn', tr('studio.pmod.load_draft_json'));
    syncDraftBtn.type = 'button';
    syncDraftBtn.dataset.pipeJsonSyncDraft = '1';
    syncDraftBtn.addEventListener('click', () => {
      showErr('');
      syncDraftToJson();
      area.value = jsonText;
    });

    const copyBtn = el(doc, 'button', 'st-pmod-btn', tr('studio.pmod.copy_json'));
    copyBtn.type = 'button';
    copyBtn.dataset.pipeJsonCopy = '1';
    copyBtn.addEventListener('click', async () => {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(area.value);
          if (handlers.onNotice) handlers.onNotice(tr('studio.pmod.copied_json'));
        }
      } catch {
        if (handlers.onNotice) handlers.onNotice(tr('studio.pmod.copy_json_fail'));
      }
    });
    tools.append(loadActiveBtn, syncDraftBtn, copyBtn);

    const area = el(doc, 'textarea', 'st-pmod-json-area mono');
    area.rows = 14;
    area.spellcheck = false;
    area.value = jsonText;
    area.dataset.pipeJsonInput = '1';
    area.setAttribute('aria-label', tr('studio.pmod.json_aria'));
    area.addEventListener('input', () => { jsonText = area.value; syncPreserved(); });

    const foot = el(doc, 'div', 'st-pmod-foot');
    const toFormBtn = el(doc, 'button', 'st-btn', tr('studio.pmod.to_form'));
    toFormBtn.type = 'button';
    toFormBtn.dataset.pipeJsonToForm = '1';
    toFormBtn.addEventListener('click', () => {
      showErr('');
      let parsed;
      try {
        parsed = JSON.parse(area.value);
      } catch {
        showErr(tr('studio.pmod.err_json_parse'), { kind: 'json_parse' });
        return;
      }
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.stages)) {
        showErr(tr('studio.pmod.err_json_stages'), { kind: 'json_stages' });
        return;
      }
      draft = {
        id: String(parsed.id || ''),
        name: String(parsed.name || ''),
        description: String(parsed.description || ''),
        theme: parsed.theme === 'office' ? 'office' : 'factory',
        sensing: {
          worktree_roles: Boolean(parsed.sensing?.worktree_roles),
          pr_ci: Boolean(parsed.sensing?.pr_ci),
        },
        fast_tracks: Array.isArray(parsed.fast_tracks) ? [...parsed.fast_tracks] : [],
        stages: parsed.stages.map(s => ({ ...s, keywords: Array.isArray(s?.keywords) ? [...s.keywords] : [] })),
      };
      activeTab = 'form';
      renderAll();
    });

    const applyBtn = el(doc, 'button', 'st-btn primary', tr('studio.pmod.apply_json'));
    applyBtn.type = 'button';
    applyBtn.dataset.pipeApplyJson = '1';
    applyBtn.addEventListener('click', async () => {
      showErr('');
      let parsed;
      try {
        parsed = JSON.parse(area.value);
      } catch {
        showErr(tr('studio.pmod.err_json_parse'), { kind: 'json_parse' });
        return;
      }
      const built = buildBlueprintPayload(parsed);
      if (!built.ok || !built.payload) {
        showErr(built.errors.join(getLang() === 'en' ? '; ' : '；'), { kind: 'json_validation' });
        return;
      }
      if (isDemo) {
        if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_import_bp'));
        return;
      }
      if (!handlers.onMutatePipelines || saving) return;
      saving = true;
      applyBtn.disabled = true;
      applyBtn.textContent = tr('studio.pmod.applying');
      try {
        await handlers.onMutatePipelines(
          { action: 'upsert_pipeline', pipeline: built.payload },
          tr('studio.pmod.imported_notice', { name: built.payload.name }),
        );
        onClose();
      } catch (err) {
        showErr((err && err.message) || tr('studio.pmod.err_apply'));
        if (applyBtn.isConnected) {
          applyBtn.disabled = false;
          applyBtn.textContent = tr('studio.pmod.apply_json');
        }
      } finally {
        saving = false;
      }
    });

    foot.append(toFormBtn, applyBtn);
    pane.append(hint, tools, area, foot);
    editorBody.replaceChildren(pane);
  }

  function renderAll() {
    formTabBtn.setAttribute('aria-pressed', String(activeTab === 'form'));
    jsonTabBtn.setAttribute('aria-pressed', String(activeTab === 'json'));
    syncPreserved();
    renderSidebar();
    if (activeTab === 'json') renderJsonPane();
    else renderFormPane();
  }

  formTabBtn.addEventListener('click', () => {
    showErr('');
    activeTab = 'form';
    renderAll();
  });
  jsonTabBtn.addEventListener('click', () => {
    showErr('');
    syncDraftToJson();
    activeTab = 'json';
    renderAll();
  });

  editorCol.append(tabsBar, errBox, editorBody);
  layout.append(listCol, editorCol);
  modal.append(tri, head, layout);
  renderAll();

  backdropEl.replaceChildren(modal);
  backdropEl.hidden = false;
}

function buildTickerStrip(doc, { isDemo, demoStep, studioEvents, senseData, tasks, nowSec, handlers, blueprint = DEFAULT_SOFTWARE_BLUEPRINT }) {
  const ticker = el(doc, 'div', 'st-ticker');
  ticker.setAttribute('role', 'region');
  ticker.setAttribute('aria-label', tr('studio.ticker.aria'));

  const liveBadge = el(doc, 'span', 'st-ticker-live');
  liveBadge.append(el(doc, 'span', 'st-blink-sq'), el(doc, 'span', null, 'LIVE'));
  ticker.append(liveBadge);

  const track = el(doc, 'div', 'st-ticker-track');
  const entries = [];

  if (isDemo) {
    const base = Math.floor(nowSec);
    const caption = getDemoCaptionForBlueprint(blueprint, demoStep);
    const isSoftware = !blueprint || blueprint.id === 'software-factory';
    const demoLogs = isSoftware
      ? [
        { ts: base - 15, taskId: 'demo-dev-1', text: caption },
        { ts: base - 85, taskId: 'demo-rev-1', text: tr('studio.ticker.demo_1') },
        { ts: base - 210, taskId: 'demo-test-1', text: tr('studio.ticker.demo_2') },
        { ts: base - 360, taskId: null, text: tr('studio.ticker.demo_3') },
      ]
      : [
        { ts: base - 15, taskId: tasks?.[0]?.id || null, text: caption },
        ...(Array.isArray(tasks) ? tasks.filter(t => t && t.state !== 'closed' && t.state !== 'ready').slice(0, 2).map((t, i) => ({
          ts: base - 75 * (i + 1),
          taskId: t.id,
          text: `${t.project} ${t.next_action || t.title}`,
        })) : []),
        { ts: base - 320, taskId: null, text: tr('studio.ticker.demo_custom', { name: blueprint.name, count: blueprint.stages.length }) },
      ];
    for (const item of demoLogs) entries.push({ ...item, demo: true });
  } else {
    const list = Array.isArray(studioEvents) ? studioEvents : [];
    for (const ev of list.slice(0, 4)) {
      const kindLbl = studioEventKindLabel(ev.kind) || ev.summary || ev.kind || tr('studio.ev.default');
      const head = ev.task_id ? `${ev.task_id} ${kindLbl}` : kindLbl;
      entries.push({
        ts: ev.happened_at,
        taskId: ev.task_id || null,
        text: head,
        title: ev.title ? `${ev.project ? `[${ev.project}] ` : ''}${ev.title}${ev.summary ? ' · ' + ev.summary : ''}` : ev.summary || head,
      });
    }
    if (senseData && senseData.last_sense_at != null) {
      const active = Number(senseData.active_workers_count) || 0;
      const stuck = (Number(senseData.stalled_count) || 0) + (Number(senseData.starved_count) || 0);
      entries.push({
        ts: senseData.last_sense_at,
        taskId: null,
        text: tr('studio.ticker.sense', { active, stuck }),
        title: tr('studio.ticker.sense_title'),
      });
    }
  }

  if (entries.length === 0) {
    track.append(el(doc, 'span', 'st-ticker-empty', tr('studio.ticker.empty')));
  } else {
    const taskById = new Map((Array.isArray(tasks) ? tasks : []).map(t => [String(t.id), t]));
    entries.slice(0, 4).forEach((entry, idx) => {
      if (idx > 0) track.append(el(doc, 'span', 'st-ticker-sep', '·'));
      const btn = el(doc, entry.taskId ? 'button' : 'span', 'st-ticker-item' + (entry.taskId ? ' is-link' : ''));
      if (entry.taskId) {
        btn.type = 'button';
        btn.dataset.tickerTask = String(entry.taskId);
        btn.addEventListener('click', () => {
          if (entry.demo) {
            if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_detail'));
            return;
          }
          const t = taskById.get(String(entry.taskId)) || { id: entry.taskId };
          openTaskSafe(t, handlers);
        });
      }
      if (entry.title) btn.title = entry.title;
      btn.append(
        el(doc, 'span', 'st-ticker-time mono', formatTaipeiHHMM(entry.ts)),
        el(doc, 'span', 'st-ticker-text', entry.text),
      );
      track.append(btn);
    });
  }

  ticker.append(track);
  return ticker;
}

function renderTransitOverlay(doc, transitLayer, beltPill, crates, beltDir, terminalBayIndex = 4) {
  const list = (crates || []).filter(c => !(c.delayFrames > 0));
  if (transitLayer) {
    const nodes = [];
    for (const c of list) {
      const isShip = Boolean(c.isTerminal) || c.toBay === terminalBayIndex;
      const cls = 'st-transit-tag' + (c.rework ? ' is-rework' : '') + (isShip ? ' is-ship' : '');
      const tag = el(doc, 'span', cls);
      const leftPct = Math.min(84, Math.max(14, (c.x / STAGE_W) * 100));
      tag.style.left = leftPct.toFixed(3) + '%';
      tag.style.top = (((c.y - 3) / STAGE_H) * 100).toFixed(3) + '%';
      const dot = el(doc, 'span', 'st-transit-dot');
      dot.style.backgroundColor = c.helmet?.fill || 'var(--accent)';
      tag.append(dot, el(doc, 'span', null, c.label || c.project));
      nodes.push(tag);
    }
    transitLayer.replaceChildren(...nodes);
  }
  if (beltPill) {
    if (list.length === 0) {
      beltPill.className = 'st-pill st-belt-pill';
      beltPill.textContent = tr('studio.belt.standby');
    } else if (beltDir < 0 || list.some(c => c.rework)) {
      const rw = list.find(c => c.rework) || list[0];
      beltPill.className = 'st-pill st-belt-pill is-rework';
      beltPill.textContent = tr('studio.belt.rework', { label: rw.label });
    } else {
      beltPill.className = 'st-pill st-belt-pill is-moving';
      beltPill.textContent = tr('studio.belt.handoff', { label: list[0].label });
    }
  }
}

// ---------------------------------------------------------------- Main render entry

const ACTIVE_STAGE_RANK = Object.freeze({
  alert: 0, decision: 1, blocked: 2, deploy: 3, dev: 4, test: 5, review: 6, spec: 7,
});

function sortActive(a, b) {
  const ua = a.task?._untrackedLive ? 1 : 0;
  const ub = b.task?._untrackedLive ? 1 : 0;
  if (ua !== ub) return ua - ub;
  const pa = a.task.priority ?? 2;
  const pb = b.task.priority ?? 2;
  if (pa !== pb) return pa - pb;
  const ra = ACTIVE_STAGE_RANK[a.stage] ?? 9;
  const rb = ACTIVE_STAGE_RANK[b.stage] ?? 9;
  if (ra !== rb) return ra - rb;
  return (b.task.last_at || 0) - (a.task.last_at || 0);
}

function sortQueue(a, b) {
  const pa = a.task.priority ?? 2;
  const pb = b.task.priority ?? 2;
  if (pa !== pb) return pa - pb;
  const sa = a.task.sort_key ?? 0;
  const sb = b.task.sort_key ?? 0;
  if (sa !== sb) return sa - sb;
  return (b.task.last_at || 0) - (a.task.last_at || 0);
}

export function renderStudio(container, tasks = [], uiState = {}, handlers = {}, nowSec = Date.now() / 1000) {
  const doc = container.ownerDocument || globalThis.document;
  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
  const realTasks = Array.isArray(tasks) ? tasks : [];
  const isDemo = Boolean(uiState.demo);

  // Resolve raw + localized blueprints, active blueprint, geometry, and project bindings
  const rawBlueprints = (Array.isArray(uiState?.pipelines) && uiState.pipelines.length > 0
    ? uiState.pipelines
    : [BUILTIN_BLUEPRINTS['software-factory'], BUILTIN_BLUEPRINTS['content-studio'], BUILTIN_BLUEPRINTS['ops-desk']])
    .filter(bp => bp && bp.id && Array.isArray(bp.stages) && bp.stages.length >= 3);
  const availableBlueprints = getAvailableBlueprints(uiState);
  const activeBlueprint = resolveActiveBlueprint(uiState);
  const geom = computePipelineGeometry(activeBlueprint);
  const defaultPipelineId = String(uiState.defaultPipeline || 'software-factory');
  const projectBindings = (uiState.projectBindings && typeof uiState.projectBindings === 'object')
    ? uiState.projectBindings
    : ((uiState.project_bindings && typeof uiState.project_bindings === 'object') ? uiState.project_bindings : {});
  const validPipeIds = new Set(availableBlueprints.map(bp => bp.id));
  const workStages = geom.stages.filter(s => s.staffing !== 'terminal');
  const terminalStage = geom.stages[geom.terminalBayIndex];
  const perProjBaySet = new Set(geom.perProjectBayIndices);
  const firstPerProjBay = geom.perProjectBayIndices[0] ?? -1;
  const excludeNonDev = geom.isGoldenSoftware ? NON_DEV_LINE_PROJECTS : new Set();

  // Compute live open & active counts per blueprint for the top Workspace Switcher
  const wsCounts = new Map();
  for (const bp of availableBlueprints) wsCounts.set(bp.id, { open: 0, active: 0 });
  const bpById = new Map(availableBlueprints.map(bp => [bp.id, bp]));
  // Only a fresh sensor's worker list is used (the same rule as the office): a sensor that stopped reporting
  // cannot vouch for anybody, so its last list must not keep stations lit or add items nobody is working on.
  const senseListsFresh = !isDemo && uiState.senseData?.stale_sensor !== true;
  const rawAllWorkers = senseListsFresh && Array.isArray(uiState.senseData?.active_workers) ? uiState.senseData.active_workers : [];
  const realSplitEpicMap = buildSplitEpicMap(realTasks);
  for (const t of realTasks) {
    if (!t || t.state === 'closed') continue;
    if (isSplitEpicContainer(t, realSplitEpicMap)) continue;
    const pid = resolveProjectPipelineId(t.project, projectBindings, defaultPipelineId, validPipeIds);
    const bucket = wsCounts.get(pid);
    if (!bucket) continue;
    bucket.open += 1;
    const targetBp = bpById.get(pid) || DEFAULT_SOFTWARE_BLUEPRINT;
    const targetGeom = pid === activeBlueprint.id ? geom : computePipelineGeometry(targetBp);
    const st = resolveStageForBlueprint(t, targetBp, { activeWorkers: rawAllWorkers });
    if (isStageActiveInGeom(st, targetGeom)) bucket.active += 1;
  }

  // Preserve continuous motion & real task history when staying inside the same blueprint/mode/project context;
  // reset history cleanly whenever switching workspace, toggling demo mode, or changing project scope.
  const prevCtrl = stageControllers.get(container);
  const rawStep = uiState.demoStep != null
    ? Number(uiState.demoStep)
    : (isDemo && prevCtrl?.isDemo ? prevCtrl.demoStep : 0);
  const demoStep = ((Math.floor(rawStep || 0) % DEMO_STEP_COUNT) + DEMO_STEP_COUNT) % DEMO_STEP_COUNT;

  const fullProjectMeta = !isDemo && uiState.projectMeta && typeof uiState.projectMeta === 'object'
    ? uiState.projectMeta
    : null;
  let scopedProjectMeta = fullProjectMeta;
  if (fullProjectMeta && Object.keys(projectBindings).length > 0) {
    scopedProjectMeta = {};
    for (const [k, v] of Object.entries(fullProjectMeta)) {
      const projKey = String((v && v.id) || k || '').trim();
      if (resolveProjectPipelineId(projKey, projectBindings, defaultPipelineId, validPipeIds) === activeBlueprint.id) {
        scopedProjectMeta[k] = v;
      }
    }
  } else if (fullProjectMeta && activeBlueprint.id !== defaultPipelineId) {
    scopedProjectMeta = {};
  }

  const scopedRealTasks = filterTasksForPipeline(realTasks, activeBlueprint.id, projectBindings, validPipeIds, defaultPipelineId);
  const sourceTasks = isDemo ? buildDemoTasksForBlueprint(activeBlueprint, nowSec, demoStep) : scopedRealTasks;
  const projectMeta = isDemo ? null : scopedProjectMeta;
  const rawActiveWorkers = isDemo
    ? []
    : rawAllWorkers.filter(w => {
      if (!w) return false;
      const wProj = typeof w === 'object' ? String(w.project || '').trim() : '';
      if (!wProj) return activeBlueprint.id === defaultPipelineId;
      return resolveProjectPipelineId(wProj, projectBindings, defaultPipelineId, validPipeIds) === activeBlueprint.id;
    });

  const { devLineProjects, filterProjects, workersByProject, projectStats } = buildStudioProjectRosters(sourceTasks, {
    archivedProjects: isDemo ? [] : (uiState.archivedProjects || []),
    projectMeta,
    activeWorkers: rawActiveWorkers,
    nonDevLineProjects: excludeNonDev,
    blueprint: activeBlueprint,
    nowSec,
  });
  const activeProject = uiState.project && filterProjects.includes(uiState.project) ? uiState.project : null;
  const activeStageFilter = uiState.stage || null;
  const activeInDevLine = Boolean(activeProject && devLineProjects.includes(activeProject));
  const useMultiFloorStage = devLineProjects.length > DEV_FLOOR_SIZE && (!activeProject || activeInDevLine);
  const fullStageProjectPool = useMultiFloorStage
    ? devLineProjects
    : activeProject
      ? (excludeNonDev.has(activeProject) ? [] : [activeProject])
      : devLineProjects;
  const devPagination = paginateDevProjects(
    fullStageProjectPool,
    useMultiFloorStage ? (uiState.devFloor ?? 0) : 0,
    DEV_FLOOR_SIZE,
    projectStats,
  );
  const isMultiFloor = devPagination.totalFloors > 1;
  const stageProjects = devPagination.pageItems;
  const contextKey = `${activeBlueprint.id}:${isDemo ? 'demo' : 'real'}:${activeProject || '*'}:f${devPagination.floor}`;

  let prevState = null;
  let prevDrafts = null;
  if (prevCtrl) {
    if (prevCtrl.contextKey === contextKey && !uiState._resetHistory) {
      prevState = prevCtrl.getState();
      prevDrafts = prevCtrl.getDrafts ? prevCtrl.getDrafts() : null;
    } else {
      prevCtrl.resetHistory();
    }
    prevCtrl.destroy();
    stageControllers.delete(container);
  }

  const splitEpicMap = buildSplitEpicMap(sourceTasks);
  const allClassified = sourceTasks.map(task => ({
    task,
    stage: resolveStageForBlueprint(task, activeBlueprint, { activeWorkers: rawActiveWorkers }),
  }));
  const allRealActiveItems = allClassified.filter(item => isStageActiveInGeom(item.stage, geom)).sort(sortActive);

  // Collect worker names already matched to open active tasks so remaining live workers can be projected
  // (as project::worktree keys: a worker by the same name in another project is not matched by this)
  const matchedWorkerNames = new Set();
  const activeRealTaskIds = new Set(allRealActiveItems.map(it => String(it.task.id)));
  for (const { task } of allRealActiveItems) {
    for (const mw of matchWorkersForTask(task, rawActiveWorkers)) {
      if (workerNameOf(mw)) matchedWorkerNames.add(workerKeyOf(mw));
    }
  }
  for (const w of rawActiveWorkers) {
    if (w && typeof w === 'object' && w.task_id && activeRealTaskIds.has(String(w.task_id).trim())) {
      if (workerNameOf(w)) matchedWorkerNames.add(workerKeyOf(w));
    }
  }
  const workspaceProjectSet = new Set(filterProjects);
  const projectedLiveTasks = isDemo
    ? []
    : projectUntrackedLiveWorkers(rawActiveWorkers, matchedWorkerNames, workspaceProjectSet, activeBlueprint);
  const allProjectedItems = projectedLiveTasks.map(task => ({ task, stage: task.stage }));
  const allActiveItems = [...allRealActiveItems, ...allProjectedItems].sort(sortActive);

  // Reflect projected live workers on the active workspace badge when no tracked task covers them
  if (!isDemo && allProjectedItems.length > 0 && wsCounts.has(activeBlueprint.id)) {
    const activeWsBucket = wsCounts.get(activeBlueprint.id);
    activeWsBucket.active += allProjectedItems.length;
    activeWsBucket.open += allProjectedItems.length;
  }

  const projectTasks = activeProject ? sourceTasks.filter(t => t.project === activeProject) : sourceTasks;
  const classified = activeProject
    ? allClassified.filter(item => item.task.project === activeProject)
    : allClassified;
  const viewProjectedItems = activeProject
    ? allProjectedItems.filter(item => item.task.project === activeProject)
    : allProjectedItems;

  const summaryStages = geom.isGoldenSoftware7
    ? studioSummaryStages(true)
    : geom.isGoldenSoftware
      ? studioSummaryStages(false)
      : [
        ...workStages.map(st => ({
          id: st.key,
          label: getStageVisualMeta(st.key, geom).label,
          accentIndex: st.accentIndex,
        })),
        { id: 'alert', label: tr('studio.stage_meta.alert_filter'), accentIndex: -1 },
      ];
  const counts = {};
  for (const st of summaryStages) counts[st.id] = 0;

  const activeItems = [];
  const queueItems = [];
  let doneCount = 0;
  for (const item of classified) {
    const meta = getStageVisualMeta(item.stage, geom);
    if (isStageActiveInGeom(item.stage, geom)) {
      activeItems.push(item);
      if (meta.filter in counts) counts[meta.filter] += 1;
    } else if (item.stage === 'queue' || item.stage === 'paused') {
      if (!isSplitEpicContainer(item.task, splitEpicMap)) {
        queueItems.push(item);
      }
    } else if (item.stage === 'done' || item.stage === terminalStage.key || item.task.state === 'closed') {
      doneCount += 1;
    }
  }
  for (const item of viewProjectedItems) {
    activeItems.push(item);
    // Generic unlinked sessions ('進行中') are not counted inside the '開發中' stage filter bucket.
    if (item.task?._untrackedLive && item.task?._hasExplicitStage === false) continue;
    const meta = getStageVisualMeta(item.stage, geom);
    if (meta.filter in counts) counts[meta.filter] += 1;
  }
  activeItems.sort(sortActive);
  queueItems.sort(sortQueue);

  const realDoneCount = scopedRealTasks.filter(t => t.state === 'closed').length;
  const demoExtraDone = isDemo ? Math.max(0, doneCount - 2) : 0;
  const shippedCount = isDemo ? (Math.max(geom.isGoldenSoftware ? 128 : 24, realDoneCount) + demoExtraDone) : doneCount;

  const visibleActive = activeStageFilter
    ? activeItems.filter(it => {
      if (it.task?._untrackedLive && it.task?._hasExplicitStage === false) return false;
      return getStageVisualMeta(it.stage, geom).filter === activeStageFilter;
    })
    : activeItems;

  const recentPulse = [...classified]
    .sort((a, b) => (b.task.last_at || 0) - (a.task.last_at || 0))
    .slice(0, 8);

  const stageTasks = useMultiFloorStage ? sourceTasks : projectTasks;
  const stageActiveItems = useMultiFloorStage ? allActiveItems : activeItems;
  const stageWorkers = useMultiFloorStage
    ? rawActiveWorkers
    : activeProject
      ? (workersByProject.get(activeProject) || []).map(w => w.raw || w)
      : rawActiveWorkers;
  const strictStageProjects = Boolean(activeProject) || isMultiFloor;
  const isDark = Boolean(doc?.documentElement?.dataset?.theme === 'bauhaus-dark');
  const isTheater = Boolean(uiState.theater);
  const sfxEnabled = uiState.sfx != null ? Boolean(uiState.sfx) : loadSfxPref(win?.localStorage);
  let dispatchOpen = Boolean(uiState.dispatchOpen);
  const defaultDispatchStage = (firstPerProjBay >= 0 ? geom.stages[firstPerProjBay]?.key : workStages[0]?.key) || 'dev';
  const workStageKeys = new Set(workStages.map(s => s.key));
  let dispatchStage = (uiState.dispatchStage && workStageKeys.has(uiState.dispatchStage))
    ? uiState.dispatchStage
    : defaultDispatchStage;
  let dispatchProject = uiState.dispatchProject ? String(uiState.dispatchProject) : null;
  let selectedShelfIndex = uiState.openShelf != null && uiState.openShelf >= 0 && uiState.openShelf < geom.shelves.length
    ? Number(uiState.openShelf)
    : null;
  let selectedEmpProject = uiState.openEmpProject ? String(uiState.openEmpProject) : null;
  let rosterOpen = Boolean(uiState.rosterOpen);
  let pipeEditorOpen = Boolean(uiState.pipeEditorOpen);

  if (doc?.body?.classList) doc.body.classList.toggle('st-theater', isTheater);
  if (container?.classList) container.classList.toggle('st-theater', isTheater);

  const rawDispName = String(uiState.dispatcherName || uiState.senseData?.dispatcher_name || '').trim();
  const rawDispLabel = String(uiState.dispatcherLabel || uiState.senseData?.dispatcher_label || '').trim();
  const cleanDispLabel = (rawDispLabel && !(getLang() === 'en' && rawDispLabel === '總指揮')) ? rawDispLabel : '';
  const dispatcherLabel = cleanDispLabel || (rawDispName
    ? (rawDispName.endsWith('總指揮') || /dispatch/i.test(rawDispName) ? rawDispName : tr('studio.dispatcher_named', { name: rawDispName }))
    : tr('studio.dispatcher_default'));
  const hasActiveDispatchTask = stageActiveItems.some(it => normalizeWorkStage(it.stage) === 'dispatch');
  const freshSenseData = uiState.senseData && uiState.senseData.stale_sensor !== true ? uiState.senseData : null;
  const dispatcherActive = isDemo
    ? hasActiveDispatchTask
    : isDispatcherSignalActive(freshSenseData, hasActiveDispatchTask ? [true] : []);

  const stageLayout = computeStageLayout(stageActiveItems, {
    isDark,
    projects: stageProjects,
    allTasks: stageTasks,
    activeWorkers: stageWorkers,
    excludeProjects: excludeNonDev,
    strictProjects: strictStageProjects,
    blueprint: activeBlueprint,
    geometry: geom,
    dispatcherActive,
    dispatcherLabel,
    dispatcherStatus: isDemo ? null : (uiState.senseData?.dispatcher_status || null),
    senseData: isDemo ? null : (uiState.senseData || null),
  });
  const shelfLayout = computeShelfLayout(stageTasks, stageActiveItems, {
    isDark,
    projects: stageProjects,
    allProjects: isMultiFloor ? fullStageProjectPool : null,
    layout: stageLayout,
    blueprint: activeBlueprint,
    geometry: geom,
    splitEpicMap,
  });

  function switchDevFloor(nextFloor) {
    const clamped = Math.min(devPagination.totalFloors - 1, Math.max(0, Math.floor(Number(nextFloor) || 0)));
    if (clamped === devPagination.floor) return;
    if (handlers.onChangeFloor) {
      handlers.onChangeFloor(clamped);
    } else {
      renderStudio(container, realTasks, { ...uiState, devFloor: clamped, openEmpProject: null }, handlers, nowSec);
    }
  }

  function locateFromRoster(pid) {
    const target = String(pid || '').trim();
    if (!target) return;
    const devIdx = devLineProjects.indexOf(target);
    const targetFloor = devIdx >= 0 ? Math.floor(devIdx / DEV_FLOOR_SIZE) : devPagination.floor;
    rosterOpen = false;
    if (handlers.onLocateProject) {
      handlers.onLocateProject(target, devIdx >= 0 ? targetFloor : null);
      return;
    }
    const nextProj = devIdx >= 0
      ? (activeProject && activeProject !== target ? null : activeProject)
      : target;
    renderStudio(container, realTasks, {
      ...uiState,
      rosterOpen: false,
      project: nextProj,
      devFloor: targetFloor,
      openShelf: null,
      openEmpProject: devIdx >= 0 ? target : null,
    }, handlers, nowSec);
  }

  const root = el(doc, 'div', 'st-root' + (isDemo ? ' is-demo' : '') + (isTheater ? ' st-theater' : ''));
  root.dataset.pipelineId = activeBlueprint.id;

  // 1. Hero Panoramic 8-Bit Factory Showcase Frame (.st-stage-shell)
  const shell = el(doc, 'section', 'st-stage-shell');
  const triBar = el(doc, 'div', 'st-tri-bar');
  triBar.append(el(doc, 'span', 'st-tri-r'), el(doc, 'span', 'st-tri-y'), el(doc, 'span', 'st-tri-b'));
  shell.append(triBar);

  // Top Multi-Workspace Switcher Strip (.st-ws-bar)
  const wsBar = el(doc, 'div', 'st-ws-bar');
  wsBar.setAttribute('role', 'region');
  wsBar.setAttribute('aria-label', tr('studio.top.ws_aria'));
  const wsTabs = el(doc, 'div', 'st-ws-tabs');
  wsTabs.setAttribute('role', 'group');
  wsTabs.setAttribute('aria-label', tr('studio.top.tabs_aria'));
  for (const bp of availableBlueprints) {
    const isSel = bp.id === activeBlueprint.id;
    const cnt = wsCounts.get(bp.id) || { open: 0, active: 0 };
    const countText = cnt.active > 0 ? `${cnt.active}/${cnt.open}` : String(cnt.open);
    const pill = el(
      doc,
      'button',
      'st-ws-pill' + (isSel ? ' is-active' : '') + (cnt.active > 0 ? ' has-live' : '') + (!bp.builtin ? ' is-custom' : ''),
    );
    pill.type = 'button';
    pill.dataset.pipelineId = bp.id;
    pill.setAttribute('aria-pressed', String(isSel));
    pill.title = tr('studio.top.tab_title', { name: bp.name, stages: bp.stages.length, active: cnt.active, open: cnt.open });
    pill.append(
      el(doc, 'span', 'st-ws-dot'),
      el(doc, 'span', 'st-ws-name', bp.name),
      el(doc, 'span', 'st-ws-count', countText),
    );
    pill.addEventListener('click', () => {
      if (bp.id === activeBlueprint.id) return;
      if (handlers.onSelectPipeline) {
        handlers.onSelectPipeline(bp.id);
      } else {
        renderStudio(container, realTasks, {
          ...uiState,
          pipelineId: bp.id,
          stage: null,
          project: null,
          devFloor: 0,
          openShelf: null,
          openEmpProject: null,
          dispatchStage: null,
          _resetHistory: true,
        }, handlers, nowSec);
      }
    });
    wsTabs.append(pill);
  }
  const pipeEditorToggle = el(doc, 'button', 'st-btn st-pipe-cfg-btn' + (pipeEditorOpen ? ' is-on' : ''), tr('studio.pmod.title'));
  pipeEditorToggle.type = 'button';
  pipeEditorToggle.id = 'studioPipeEditorToggle';
  pipeEditorToggle.dataset.pipeEditorToggle = '1';
  pipeEditorToggle.setAttribute('aria-expanded', String(pipeEditorOpen));
  pipeEditorToggle.setAttribute('aria-pressed', String(pipeEditorOpen));
  wsBar.append(wsTabs, pipeEditorToggle);
  shell.append(wsBar);

  // Top Chrome Bar inside showcase frame
  const chrome = el(doc, 'div', 'st-stage-chrome');
  const brand = el(doc, 'div', 'st-chrome-brand');
  const hasLiveFloorActivity = activeItems.length > 0 || stageLayout.bays.some(b => (b?.liveOnlyCount || 0) > 0);
  brand.append(buildBeaconSvg(doc, hasLiveFloorActivity));
  const titleWrap = el(doc, 'div', 'st-chrome-titles');
  titleWrap.append(el(doc, 'h2', 'st-hero-title', geom.isGoldenSoftware ? tr('studio.top.hero_sw') : activeBlueprint.name));
  const summaryPill = el(doc, 'div', 'st-summary-pills');
  const beltPill = el(doc, 'span', 'st-pill st-belt-pill', tr('studio.belt.standby'));
  const botCountVal = isMultiFloor ? fullStageProjectPool.length : stageLayout.projects.length;
  const botPill = el(doc, 'span', 'st-pill', tr('studio.top.bots_pill', { count: botCountVal }));
  if (isMultiFloor) {
    botPill.title = tr('studio.top.bots_title', { count: botCountVal, floors: devPagination.totalFloors, cur: devPagination.floor + 1 });
  }
  summaryPill.append(
    el(doc, 'span', 'st-pill is-live', tr('studio.top.active_pill', { count: activeItems.length })),
    botPill,
    el(doc, 'span', 'st-pill', tr('studio.top.queue_pill', { count: queueItems.length })),
    el(doc, 'span', 'st-pill is-done', tr('studio.top.done_pill', { short: terminalStage.short_label || tr('stage.done'), count: shippedCount })),
    beltPill,
  );
  titleWrap.append(summaryPill);
  brand.append(titleWrap);

  const actions = el(doc, 'div', 'st-hero-actions');

  const dispatchToggle = el(doc, 'button', 'st-btn st-dispatch-toggle' + (dispatchOpen ? ' is-on' : ''), tr('studio.top.quick_dispatch'));
  dispatchToggle.type = 'button';
  dispatchToggle.id = 'studioDispatchToggle';
  dispatchToggle.setAttribute('aria-expanded', String(dispatchOpen));
  dispatchToggle.setAttribute('aria-pressed', String(dispatchOpen));
  actions.append(dispatchToggle);

  const rosterToggle = el(doc, 'button', 'st-btn st-roster-toggle' + (rosterOpen ? ' is-on' : ''), tr('studio.top.roster'));
  rosterToggle.type = 'button';
  rosterToggle.id = 'studioRosterToggle';
  rosterToggle.setAttribute('aria-expanded', String(rosterOpen));
  rosterToggle.setAttribute('aria-pressed', String(rosterOpen));
  actions.append(rosterToggle);

  const demoBtn = el(doc, 'button', 'st-btn st-demo-btn' + (isDemo ? ' is-on' : ''), isDemo ? tr('studio.demo.back_btn') : tr('studio.demo.preview_btn'));
  demoBtn.type = 'button';
  demoBtn.dataset.demoToggle = '1';
  demoBtn.setAttribute('aria-pressed', String(isDemo));
  demoBtn.addEventListener('click', () => {
    if (handlers.onToggleDemo) handlers.onToggleDemo(!isDemo);
    else renderStudio(container, realTasks, { ...uiState, demo: !isDemo, demoStep: 0, openShelf: null, openEmpProject: null, rosterOpen: false, pipeEditorOpen: false, _resetHistory: true }, handlers, nowSec);
  });
  actions.append(demoBtn);

  const theaterBtn = el(doc, 'button', 'st-btn st-theater-btn' + (isTheater ? ' is-on' : ''), isTheater ? tr('studio.top.theater_exit') : tr('studio.top.theater_enter'));
  theaterBtn.type = 'button';
  theaterBtn.id = 'studioTheaterToggle';
  theaterBtn.setAttribute('aria-pressed', String(isTheater));
  theaterBtn.addEventListener('click', () => {
    const next = !isTheater;
    if (handlers.onToggleTheater) handlers.onToggleTheater(next);
    else renderStudio(container, realTasks, { ...uiState, theater: next }, handlers, nowSec);
  });
  actions.append(theaterBtn);

  const sfxBtn = el(doc, 'button', 'st-btn st-sfx-btn' + (sfxEnabled ? ' is-on' : ''));
  sfxBtn.type = 'button';
  sfxBtn.id = 'studioSfxToggle';
  sfxBtn.setAttribute('aria-pressed', String(sfxEnabled));
  sfxBtn.setAttribute('aria-label', sfxEnabled ? tr('studio.top.sfx_off_aria') : tr('studio.top.sfx_on_aria'));
  sfxBtn.append(buildSpeakerSvg(doc, sfxEnabled), el(doc, 'span', null, sfxEnabled ? tr('studio.top.sfx_on') : tr('studio.top.sfx_off')));
  sfxBtn.addEventListener('click', () => {
    const next = !sfxEnabled;
    saveSfxPref(next, win?.localStorage);
    if (next) playStudioSfx('pickup', true, win);
    if (handlers.onToggleSfx) handlers.onToggleSfx(next);
    else renderStudio(container, realTasks, { ...uiState, sfx: next }, handlers, nowSec);
  });
  actions.append(sfxBtn);

  if (activeStageFilter || activeProject) {
    const clearBtn = el(doc, 'button', 'st-btn', tr('tools.clear_filters'));
    clearBtn.type = 'button';
    clearBtn.addEventListener('click', () => handlers.onClearFilters && handlers.onClearFilters());
    actions.append(clearBtn);
  }
  const refBtn = el(doc, 'button', 'st-btn', tr('tools.refresh'));
  refBtn.type = 'button';
  refBtn.addEventListener('click', () => handlers.onRefresh && handlers.onRefresh());
  actions.append(refBtn);

  chrome.append(brand, actions);
  shell.append(chrome);

  // Collapsible 1-Line Bauhaus Quick Dispatch Bar (dynamic stage options from blueprint workstations!)
  const dispatchBar = el(doc, 'div', 'st-dispatch-bar');
  dispatchBar.id = 'studioDispatchBar';
  dispatchBar.hidden = !dispatchOpen;

  const dispatchForm = el(doc, 'form', 'st-dispatch-form');
  const CUSTOM_PROJ_SENTINEL = '__custom__';
  const archivedProjSet = new Set([
    ...(isDemo ? [] : (Array.isArray(uiState.archivedProjects) ? uiState.archivedProjects : [])),
    ...Object.entries(projectMeta || {})
      .filter(([, m]) => m && m.archived)
      .map(([k, m]) => String((m && m.id) || k || '').trim())
      .filter(Boolean),
  ]);
  const dispatchProjectOptions = [...new Set([...devLineProjects, ...filterProjects].filter(Boolean))]
    .filter(p => !archivedProjSet.has(p))
    .sort();

  const projPicker = el(doc, 'div', 'st-proj-picker');
  const projHidden = el(doc, 'input', 'st-df-proj');
  projHidden.type = 'hidden';
  projHidden.name = 'project';

  const projTrigger = el(doc, 'button', 'st-proj-trigger');
  projTrigger.type = 'button';
  projTrigger.setAttribute('aria-haspopup', 'listbox');
  projTrigger.setAttribute('aria-expanded', 'false');
  projTrigger.setAttribute('aria-label', tr('studio.dispatch.proj_aria'));
  const projTriggerSwatch = el(doc, 'span', 'st-proj-swatch');
  const projTriggerLbl = el(doc, 'span', 'st-proj-trigger-lbl');
  projTrigger.append(projTriggerSwatch, projTriggerLbl, buildCaretDownSvg(doc));

  const projMenu = el(doc, 'div', 'st-proj-menu');
  projMenu.setAttribute('role', 'listbox');
  projMenu.setAttribute('aria-label', tr('studio.dispatch.menu_aria'));
  projMenu.hidden = true;

  const projCustomInput = el(doc, 'input', 'st-df-proj-custom');
  projCustomInput.name = 'customProject';
  projCustomInput.maxLength = 64;
  projCustomInput.pattern = '[A-Za-z0-9_\\-]{1,64}';
  projCustomInput.placeholder = tr('studio.dispatch.custom_ph');
  projCustomInput.setAttribute('aria-label', tr('studio.dispatch.custom_aria'));
  projCustomInput.autocomplete = 'off';

  let projMenuOpen = false;
  let selectedProjMode = '';

  function setProjMenuOpen(nextOpen) {
    projMenuOpen = Boolean(nextOpen) && dispatchProjectOptions.length > 0;
    projMenu.hidden = !projMenuOpen;
    projTrigger.setAttribute('aria-expanded', String(projMenuOpen));
    if (projPicker.classList) projPicker.classList.toggle('is-open', projMenuOpen);
  }

  function updateProjTriggerVisual() {
    const hasKnown = dispatchProjectOptions.length > 0;
    const isCustom = !hasKnown || selectedProjMode === CUSTOM_PROJ_SENTINEL;
    projPicker.hidden = !hasKnown;
    projCustomInput.hidden = !isCustom;
    projCustomInput.required = isCustom;
    if (isCustom) {
      projTriggerSwatch.style.backgroundColor = 'var(--border-soft)';
      projTriggerLbl.textContent = tr('studio.dispatch.custom_lbl');
      projHidden.value = String(projCustomInput.value || '').trim();
    } else {
      const pid = selectedProjMode;
      const lbl = projectDisplayName(pid, projectMeta);
      const swatch = projectHelmetColor(pid, isDark);
      projTriggerSwatch.style.backgroundColor = swatch.fill;
      projTriggerLbl.textContent = (lbl && lbl !== pid) ? `${lbl} (${pid})` : pid;
      projHidden.value = pid;
    }
  }

  function renderProjMenuOptions() {
    const items = [];
    for (const p of dispatchProjectOptions) {
      const isSel = selectedProjMode === p;
      const opt = el(doc, 'button', 'st-proj-opt' + (isSel ? ' is-selected' : ''));
      opt.type = 'button';
      opt.setAttribute('role', 'option');
      opt.setAttribute('aria-selected', String(isSel));
      opt.dataset.projOpt = p;
      const sw = el(doc, 'span', 'st-proj-swatch');
      sw.style.backgroundColor = projectHelmetColor(p, isDark).fill;
      const lbl = projectDisplayName(p, projectMeta);
      opt.append(sw, el(doc, 'span', 'st-proj-opt-name', lbl || p));
      if (lbl && lbl !== p) {
        opt.append(el(doc, 'span', 'st-proj-opt-slug mono', p));
      }
      opt.addEventListener('click', e => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        selectedProjMode = p;
        dispatchProject = p;
        projCustomInput.value = '';
        updateProjTriggerVisual();
        renderProjMenuOptions();
        setProjMenuOpen(false);
        if (typeof titleInput.focus === 'function') titleInput.focus();
      });
      items.push(opt);
    }
    const isCustomSel = selectedProjMode === CUSTOM_PROJ_SENTINEL;
    const customOpt = el(doc, 'button', 'st-proj-opt is-custom-opt' + (isCustomSel ? ' is-selected' : ''), tr('studio.dispatch.custom_opt'));
    customOpt.type = 'button';
    customOpt.setAttribute('role', 'option');
    customOpt.setAttribute('aria-selected', String(isCustomSel));
    customOpt.dataset.projOpt = CUSTOM_PROJ_SENTINEL;
    customOpt.addEventListener('click', e => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      selectedProjMode = CUSTOM_PROJ_SENTINEL;
      updateProjTriggerVisual();
      renderProjMenuOptions();
      setProjMenuOpen(false);
      if (typeof projCustomInput.focus === 'function') projCustomInput.focus();
    });
    items.push(customOpt);
    projMenu.replaceChildren(...items);
  }

  function selectDispatchProject(pid) {
    const clean = String(pid || '').trim();
    if (clean) {
      if (!dispatchProjectOptions.includes(clean)) {
        dispatchProjectOptions.push(clean);
        dispatchProjectOptions.sort();
      }
      selectedProjMode = clean;
      projCustomInput.value = '';
    } else if (dispatchProjectOptions.length > 0) {
      selectedProjMode = (activeProject && dispatchProjectOptions.includes(activeProject))
        ? activeProject
        : dispatchProjectOptions[0];
      projCustomInput.value = '';
    } else {
      selectedProjMode = CUSTOM_PROJ_SENTINEL;
    }
    setProjMenuOpen(false);
    updateProjTriggerVisual();
    renderProjMenuOptions();
  }

  projTrigger.addEventListener('click', e => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    setProjMenuOpen(!projMenuOpen);
  });
  projCustomInput.addEventListener('input', () => {
    if (selectedProjMode === CUSTOM_PROJ_SENTINEL || dispatchProjectOptions.length === 0) {
      projHidden.value = String(projCustomInput.value || '').trim();
    }
  });
  projPicker.append(projHidden, projTrigger, projMenu);

  const initialDispatchProj = dispatchProject || activeProject || dispatchProjectOptions[0] || '';
  selectDispatchProject(initialDispatchProj);
  if (prevDrafts?.dispatch) {
    if (prevDrafts.dispatch.selectedProjMode === CUSTOM_PROJ_SENTINEL) {
      selectedProjMode = CUSTOM_PROJ_SENTINEL;
      projCustomInput.value = prevDrafts.dispatch.customProj || '';
      updateProjTriggerVisual();
      renderProjMenuOptions();
    }
  }

  const titleInput = el(doc, 'input', 'st-df-title');
  titleInput.name = 'title';
  titleInput.maxLength = 120;
  titleInput.required = true;
  titleInput.placeholder = geom.isGoldenSoftware
    ? tr('studio.dispatch.title_ph_sw')
    : tr('studio.dispatch.title_ph_custom', { name: activeBlueprint.name });
  titleInput.setAttribute('aria-label', tr('studio.dispatch.title_aria'));
  if (prevDrafts?.dispatch?.title) titleInput.value = prevDrafts.dispatch.title;

  const prioSelect = el(doc, 'select', 'st-df-prio');
  prioSelect.name = 'priority';
  prioSelect.setAttribute('aria-label', tr('studio.dispatch.prio_aria'));
  for (const val of ['0', '1', '2', '3']) {
    const o = el(doc, 'option', null, priorityLabel(Number(val)));
    o.value = val;
    if (val === '2') o.selected = true;
    prioSelect.append(o);
  }
  prioSelect.value = prevDrafts?.dispatch?.priority || '2';

  const stageSelect = el(doc, 'select', 'st-df-stage');
  stageSelect.name = 'stage';
  stageSelect.setAttribute('aria-label', tr('studio.dispatch.stage_aria'));
  for (const ws of workStages) {
    const o = el(doc, 'option', null, ws.label);
    o.value = ws.key;
    if (ws.key === dispatchStage) o.selected = true;
    stageSelect.append(o);
  }
  stageSelect.value = (prevDrafts?.dispatch?.stage && workStageKeys.has(prevDrafts.dispatch.stage))
    ? prevDrafts.dispatch.stage
    : dispatchStage;

  const submitBtn = el(doc, 'button', 'st-btn primary st-df-submit', tr('studio.dispatch.submit'));
  submitBtn.type = 'submit';

  const closeDispatchBtn = el(doc, 'button', 'st-df-close', '×');
  closeDispatchBtn.type = 'button';
  closeDispatchBtn.setAttribute('aria-label', tr('studio.dispatch.close_aria'));

  function setDispatchOpen(nextOpen, nextStage = null, focusTitle = false, nextProject = null) {
    dispatchOpen = Boolean(nextOpen);
    if (dispatchOpen && registerTrack) closeRegisterTrack();
    if (!dispatchOpen && projMenuOpen) setProjMenuOpen(false);
    if (nextStage && workStageKeys.has(String(nextStage))) {
      dispatchStage = String(nextStage);
      stageSelect.value = dispatchStage;
    }
    if (nextProject) {
      dispatchProject = String(nextProject).trim();
      selectDispatchProject(dispatchProject);
    }
    dispatchBar.hidden = !dispatchOpen;
    if (dispatchToggle.classList) dispatchToggle.classList.toggle('is-on', dispatchOpen);
    dispatchToggle.setAttribute('aria-expanded', String(dispatchOpen));
    dispatchToggle.setAttribute('aria-pressed', String(dispatchOpen));
    if (handlers.onToggleDispatch) handlers.onToggleDispatch(dispatchOpen, dispatchStage, dispatchProject);
    if (dispatchOpen && focusTitle && typeof titleInput.focus === 'function') {
      titleInput.focus();
    }
  }

  dispatchToggle.addEventListener('click', () => setDispatchOpen(!dispatchOpen, null, !dispatchOpen));
  closeDispatchBtn.addEventListener('click', () => setDispatchOpen(false));

  dispatchForm.addEventListener('submit', async e => {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    const hasKnown = dispatchProjectOptions.length > 0;
    const usingCustom = !hasKnown || selectedProjMode === CUSTOM_PROJ_SENTINEL;
    const project = String(usingCustom ? projCustomInput.value : selectedProjMode || '').trim();
    const title = String(titleInput.value || '').trim();
    const priority = Number(prioSelect.value);
    const stage = workStageKeys.has(stageSelect.value) ? stageSelect.value : defaultDispatchStage;
    if (!project || !title) return;
    if (isDemo) {
      if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_dispatch'));
      return;
    }
    if (!handlers.onQuickDispatch) return;
    submitBtn.disabled = true;
    submitBtn.textContent = tr('studio.dispatch.submitting');
    try {
      await handlers.onQuickDispatch({ project, title, priority, stage });
      titleInput.value = '';
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = tr('studio.dispatch.submit');
    }
  });

  dispatchForm.append(
    el(doc, 'span', 'st-df-tag', tr('studio.dispatch.tag')),
    projPicker,
    projCustomInput,
    titleInput,
    prioSelect,
    stageSelect,
    submitBtn,
    closeDispatchBtn,
  );
  dispatchBar.append(dispatchForm);
  shell.append(dispatchBar);

  // Dedicated Register-Only Track Bar (NEVER calls /api/studio/dispatch or wakes new workers!)
  let registerTrack = (uiState.registerTrack && typeof uiState.registerTrack === 'object')
    ? { ...uiState.registerTrack }
    : null;
  const registerBar = el(doc, 'div', 'st-dispatch-bar st-register-bar');
  registerBar.id = 'studioRegisterBar';
  registerBar.dataset.mode = 'register-track';
  registerBar.hidden = !registerTrack;

  const regHint = el(doc, 'p', 'st-rf-hint', tr('studio.reg.note_bound'));
  const regForm = el(doc, 'form', 'st-dispatch-form st-register-form');
  const regTag = el(doc, 'span', 'st-df-tag is-register', tr('studio.reg.tag'));
  const regSessionBadge = el(doc, 'span', 'st-rf-session mono');
  regSessionBadge.hidden = true;

  const regProjInput = el(doc, 'input', 'st-rf-proj');
  regProjInput.name = 'project';
  regProjInput.maxLength = 64;
  regProjInput.required = true;
  regProjInput.pattern = '[A-Za-z0-9_\\-]{1,64}';
  regProjInput.placeholder = tr('studio.reg.proj_ph');
  regProjInput.setAttribute('aria-label', tr('studio.reg.proj_aria'));
  regProjInput.autocomplete = 'off';

  const regTitleInput = el(doc, 'input', 'st-df-title st-rf-title');
  regTitleInput.name = 'title';
  regTitleInput.maxLength = 120;
  regTitleInput.required = true;
  regTitleInput.placeholder = tr('studio.reg.title_ph');
  regTitleInput.setAttribute('aria-label', tr('studio.reg.title_aria'));

  const regPrioSelect = el(doc, 'select', 'st-df-prio st-rf-prio');
  regPrioSelect.name = 'priority';
  regPrioSelect.setAttribute('aria-label', tr('studio.reg.prio_aria'));
  for (const val of ['0', '1', '2', '3']) {
    const o = el(doc, 'option', null, priorityLabel(Number(val)));
    o.value = val;
    if (val === '2') o.selected = true;
    regPrioSelect.append(o);
  }
  regPrioSelect.value = '2';

  const regStageSelect = el(doc, 'select', 'st-df-stage st-rf-stage');
  regStageSelect.name = 'stage';
  regStageSelect.setAttribute('aria-label', tr('studio.reg.stage_aria'));
  const autoStageOpt = el(doc, 'option', null, tr('studio.reg.stage_auto'));
  autoStageOpt.value = '';
  regStageSelect.append(autoStageOpt);
  for (const ws of workStages) {
    const o = el(doc, 'option', null, ws.label);
    o.value = ws.key;
    regStageSelect.append(o);
  }
  regStageSelect.value = '';

  const regSubmitBtn = el(doc, 'button', 'st-btn primary st-df-submit st-rf-submit', tr('studio.reg.submit_bind'));
  regSubmitBtn.type = 'submit';

  const closeRegBtn = el(doc, 'button', 'st-df-close st-rf-close', '×');
  closeRegBtn.type = 'button';
  closeRegBtn.setAttribute('aria-label', tr('studio.reg.close_aria'));

  let registerReturnFocusEl = null;
  function registerTargetKey(reg) {
    if (!reg || typeof reg !== 'object') return '';
    return `${String(reg.session_key || '').trim()}::${String(reg.project || '').trim()}::${String(reg.worktree || '').trim()}`;
  }

  function syncRegisterFormFields() {
    if (!registerTrack) {
      registerBar.hidden = true;
      return;
    }
    registerBar.hidden = false;
    const projVal = String(registerTrack.project || activeProject || dispatchProjectOptions[0] || '').trim();
    regProjInput.value = projVal;
    const lockedProj = Boolean(registerTrack.session_key && registerTrack.project);
    regProjInput.readOnly = lockedProj;
    if (regProjInput.classList) regProjInput.classList.toggle('is-locked', lockedProj);

    const wtLabel = String(registerTrack.worktree || '').trim();
    if (wtLabel) {
      regSessionBadge.textContent = registerTrack.session_key
        ? tr('studio.reg.badge_bound', { wt: wtLabel })
        : tr('studio.reg.badge_runner', { wt: wtLabel });
      regSessionBadge.hidden = false;
    } else {
      regSessionBadge.hidden = true;
    }
    if (typeof registerTrack.draftTitle === 'string') {
      regTitleInput.value = registerTrack.draftTitle;
    }
    if (registerTrack.draftPriority != null) {
      regPrioSelect.value = String(registerTrack.draftPriority);
    }
    const wantStage = String(registerTrack.draftStage !== undefined ? registerTrack.draftStage : (registerTrack.stage || '')).trim();
    regStageSelect.value = (wantStage && workStageKeys.has(wantStage)) ? wantStage : '';
    const hasSession = Boolean(registerTrack.session_key);
    regSubmitBtn.textContent = hasSession ? tr('studio.reg.submit_bind') : tr('studio.reg.submit_plain');
    regHint.textContent = hasSession ? tr('studio.reg.note_bound') : tr('studio.reg.note_plain');
  }

  function findRegisterTrigger(node, reg) {
    if (!node || !reg) return null;
    if (
      node.dataset
      && String(node.dataset.untrackedCreate || '') === String(reg.worktree || '')
      && (!reg.project || String(node.dataset.project || '') === String(reg.project))
      && (!reg.session_key || String(node.dataset.sessionKey || '') === String(reg.session_key))
    ) {
      return node;
    }
    for (const child of (node.children || [])) {
      const found = findRegisterTrigger(child, reg);
      if (found) return found;
    }
    return null;
  }

  function closeRegisterTrack(restoreFocus = false) {
    const prevReg = registerTrack;
    const returnEl = restoreFocus ? registerReturnFocusEl : null;
    registerReturnFocusEl = null;
    registerTrack = null;
    registerBar.hidden = true;
    if (handlers.onToggleRegisterTrack) handlers.onToggleRegisterTrack(null);
    if (restoreFocus) {
      const targetEl = (returnEl && returnEl.isConnected !== false)
        ? returnEl
        : findRegisterTrigger(container, prevReg);
      if (targetEl && typeof targetEl.focus === 'function') {
        targetEl.focus();
      }
    }
  }

  function openRegisterTrack(liveTask, liveStage = '', focusTitle = true, triggerEl = null) {
    if (dispatchOpen) setDispatchOpen(false);
    registerReturnFocusEl = triggerEl || doc?.activeElement || null;
    const hasExplicit = Boolean(liveTask && liveTask._hasExplicitStage);
    const normSt = hasExplicit && liveStage && workStageKeys.has(String(liveStage)) ? String(liveStage) : '';
    registerTrack = {
      project: String(liveTask?.project || '').trim(),
      stage: normSt,
      session_key: String(liveTask?.session_key || '').trim(),
      worktree: String(liveTask?.live_worker || liveTask?.title || '').trim(),
      agent: String(liveTask?.agent || '').trim(),
      draftTitle: '',
      draftPriority: '2',
      draftStage: normSt,
    };
    regTitleInput.value = '';
    regPrioSelect.value = '2';
    syncRegisterFormFields();
    if (handlers.onToggleRegisterTrack) handlers.onToggleRegisterTrack({ ...registerTrack });
    if (focusTitle && typeof regTitleInput.focus === 'function') {
      regTitleInput.focus();
    }
    if (typeof registerBar.scrollIntoView === 'function') {
      registerBar.scrollIntoView({ behavior: 'auto', block: 'nearest' });
    }
  }

  const persistRegisterDraft = () => {
    if (!registerTrack) return;
    registerTrack = {
      ...registerTrack,
      project: regProjInput.readOnly ? registerTrack.project : String(regProjInput.value || '').trim(),
      draftTitle: String(regTitleInput.value || ''),
      draftPriority: String(regPrioSelect.value || '2'),
      draftStage: String(regStageSelect.value || ''),
    };
    if (handlers.onToggleRegisterTrack) handlers.onToggleRegisterTrack({ ...registerTrack });
  };
  regProjInput.addEventListener('input', persistRegisterDraft);
  regTitleInput.addEventListener('input', persistRegisterDraft);
  regPrioSelect.addEventListener('change', persistRegisterDraft);
  regStageSelect.addEventListener('change', persistRegisterDraft);

  syncRegisterFormFields();
  closeRegBtn.addEventListener('click', () => closeRegisterTrack(true));

  regForm.addEventListener('submit', async e => {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    const project = String(regProjInput.value || '').trim();
    const title = String(regTitleInput.value || '').trim();
    const priority = Number(regPrioSelect.value);
    const stage = workStageKeys.has(regStageSelect.value) ? regStageSelect.value : '';
    if (!project || !title) return;
    if (isDemo) {
      if (handlers.onNotice) handlers.onNotice(tr('studio.demo.notice_register'));
      return;
    }
    if (!handlers.onRegisterTrack) return;
    const submittedKey = registerTargetKey(registerTrack);
    const submitSessionKey = String(registerTrack?.session_key || '').trim();
    const submitWorktree = String(registerTrack?.worktree || '').trim();
    const submitAgent = String(registerTrack?.agent || '').trim();
    const prevLabel = regSubmitBtn.textContent;
    regSubmitBtn.disabled = true;
    regSubmitBtn.textContent = tr('studio.reg.submitting');
    try {
      await handlers.onRegisterTrack({
        project,
        title,
        priority,
        stage,
        session_key: submitSessionKey,
        worktree: submitWorktree,
        agent: submitAgent,
      });
      if (registerTrack && registerTargetKey(registerTrack) === submittedKey) {
        regTitleInput.value = '';
        closeRegisterTrack(false);
      }
    } catch (err) {
      if (handlers.onNotice && err && err.message) handlers.onNotice(err.message);
    } finally {
      regSubmitBtn.disabled = false;
      if (registerTrack) {
        regSubmitBtn.textContent = registerTrack.session_key ? tr('studio.reg.submit_bind') : tr('studio.reg.submit_plain');
      } else {
        regSubmitBtn.textContent = prevLabel;
      }
    }
  });

  regForm.append(
    regTag,
    regSessionBadge,
    regProjInput,
    regTitleInput,
    regPrioSelect,
    regStageSelect,
    regSubmitBtn,
    closeRegBtn,
  );
  registerBar.append(regForm, regHint);
  shell.append(registerBar);

  function advanceDemoStep() {
    const nextStep = (demoStep + 1) % DEMO_STEP_COUNT;
    const wrapReset = nextStep === 0;
    renderStudio(
      container,
      realTasks,
      { ...uiState, demo: true, demoStep: nextStep, _resetHistory: wrapReset },
      handlers,
      Date.now() / 1000,
    );
  }

  // Unmistakable Ochre Demo Notice Ribbon (visible only when demo toggle is ON)
  if (isDemo) {
    const ribbon = el(doc, 'div', 'st-demo-ribbon');
    ribbon.setAttribute('role', 'status');
    const stepCaption = getDemoCaptionForBlueprint(activeBlueprint, demoStep);
    const msg = el(doc, 'span', 'st-demo-msg', tr('studio.demo.banner', { step: demoStep + 1, total: DEMO_STEP_COUNT, caption: stepCaption }));
    const nextBtn = el(doc, 'button', 'st-demo-step', tr('studio.demo.next_btn'));
    nextBtn.type = 'button';
    nextBtn.dataset.demoStepBtn = '1';
    nextBtn.addEventListener('click', () => advanceDemoStep());
    const backBtn = el(doc, 'button', 'st-demo-back', tr('studio.demo.back_btn'));
    backBtn.type = 'button';
    backBtn.addEventListener('click', () => {
      if (handlers.onToggleDemo) handlers.onToggleDemo(false);
      else renderStudio(container, realTasks, { ...uiState, demo: false, demoStep: 0, openShelf: null, _resetHistory: true }, handlers, nowSec);
    });
    ribbon.append(el(doc, 'span', 'st-blink-sq'), msg, nextBtn, backBtn);
    shell.append(ribbon);
  }

  // Dynamic 3..8-Bay Proportional Retina Zone Header Bar aligned 1-to-1 over geom.bayRects (bayRect.w / STAGE_W * 100%)
  const bayBar = el(doc, 'div', 'st-bay-headers' + (geom.stageCount >= 7 ? ' is-dense-bays' : ''));
  bayBar.setAttribute('role', 'group');
  bayBar.setAttribute(
    'aria-label',
    geom.isGoldenSoftware7
      ? tr('studio.bays.aria_7')
      : (geom.isGoldenSoftware ? tr('studio.bays.aria_6') : tr('studio.bays.aria_custom', { name: activeBlueprint.name, count: geom.stageCount })),
  );
  bayBar.style.gridTemplateColumns = geom.bayRects.map(r => `${r.w}fr`).join(' ');
  const testBayIdx = geom.isGoldenSoftware && geom.stageIndexByKey.has('test') ? geom.stageIndexByKey.get('test') : -1;
  const floorTooltip = devPagination.floorMeta
    .map(fm => {
      const bits = [];
      if (fm.liveCount > 0) bits.push(tr('studio.floor.tip_live', { count: fm.liveCount }));
      if (fm.alertCount > 0) bits.push(tr('studio.floor.tip_alert', { count: fm.alertCount }));
      return tr('studio.floor.tip_line', { label: fm.label, count: fm.count, status: bits.length ? bits.join(' · ') : tr('studio.emp.status_standby') });
    })
    .join(getLang() === 'en' ? ' | ' : '｜');

  const isLentWorker = findLentWorkers(allActiveItems, workersByProject);
  const projectedPerProjSet = new Set(
    allProjectedItems
      .filter(it => perProjBaySet.has(bayIndexForStage(it.task, it.stage, geom)) && it.task.project)
      .map(it => it.task.project),
  );
  geom.bays.forEach((b, idx) => {
    const rect = geom.bayRects[idx];
    const widthPct = ((rect.w / STAGE_W) * 100).toFixed(2);
    const info = stageLayout.bays[idx];
    const isTerminal = idx === geom.terminalBayIndex;
    const isFirstPerProj = idx === firstPerProjBay;
    const liveOnlyAll = isFirstPerProj && isMultiFloor
      ? fullStageProjectPool.filter(p => {
        if (projectedPerProjSet.has(p)) return false;
        const st = projectStats.get(p);
        // A worker already standing for another project's task is not this project's "live with no task" worker
        return st && st.activeTaskCount === 0 && (workersByProject.get(p) || []).some(w => !isLentWorker(p, w));
      }).length
      : (info?.liveOnlyCount || 0);
    const countVal = isTerminal
      ? shippedCount
      : b.staffing === 'per_project'
        ? ((info?.total || 0) + liveOnlyAll)
        : (info?.total || 0);
    const pressed = Boolean(b.filter && activeStageFilter === b.filter);
    const accCls = `st-acc-${b.accentIndex}`;

    if (isFirstPerProj && isMultiFloor) {
      const headCell = el(
        doc,
        'div',
        `st-bay-head ${accCls} st-bay-${b.key} has-floor-pager`
          + (pressed ? ' is-pressed' : '')
          + (info?.hasAlert ? ' has-alert' : '')
          + (countVal === 0 ? ' is-quiet' : ''),
      );
      headCell.dataset.bayKey = b.key;
      headCell.dataset.widthPct = widthPct;

      const titleBtn = el(doc, 'button', 'st-bay-title st-bay-title-btn');
      titleBtn.type = 'button';
      titleBtn.setAttribute('aria-pressed', String(pressed));
      const bayNameEl = el(doc, 'span', 'st-bay-name', b.label);
      bayNameEl.title = b.label;
      titleBtn.title = b.label;
      titleBtn.append(el(doc, 'span', 'st-bay-code', b.code), bayNameEl);
      titleBtn.addEventListener('click', () => {
        if (handlers.onFilterStage) handlers.onFilterStage(pressed ? null : b.filter);
      });

      const right = el(doc, 'span', 'st-bay-meta');
      if (info?.hasAlert) right.append(el(doc, 'span', 'st-bay-alert-dot', '!'));

      const switcher = el(doc, 'span', 'st-floor-switcher');
      switcher.setAttribute('role', 'group');
      switcher.setAttribute('aria-label', tr('studio.floor.switch_aria', { label: b.label }));
      switcher.dataset.floorSwitcher = '1';

      const prevBtn = el(doc, 'button', 'st-floor-btn is-prev');
      prevBtn.type = 'button';
      prevBtn.dataset.floorAction = 'prev';
      prevBtn.setAttribute('aria-label', tr('studio.floor.prev'));
      prevBtn.title = tr('studio.floor.prev');
      prevBtn.disabled = devPagination.floor <= 0;
      prevBtn.append(buildFloorArrowSvg(doc, 'prev'));
      prevBtn.addEventListener('click', e => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        switchDevFloor(devPagination.floor - 1);
      });

      const lblBtn = el(doc, 'button', 'st-floor-label', `${devPagination.floor + 1}F/${devPagination.totalFloors}F`);
      lblBtn.type = 'button';
      lblBtn.dataset.floorAction = 'cycle';
      lblBtn.dataset.floorIndex = String(devPagination.floor);
      lblBtn.dataset.totalFloors = String(devPagination.totalFloors);
      lblBtn.title = tr('studio.floor.lbl_title', { tip: floorTooltip });
      lblBtn.addEventListener('click', e => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        switchDevFloor((devPagination.floor + 1) % devPagination.totalFloors);
      });

      const nextBtn = el(doc, 'button', 'st-floor-btn is-next');
      nextBtn.type = 'button';
      nextBtn.dataset.floorAction = 'next';
      nextBtn.setAttribute('aria-label', tr('studio.floor.next'));
      nextBtn.title = tr('studio.floor.next');
      nextBtn.disabled = devPagination.floor >= devPagination.totalFloors - 1;
      nextBtn.append(buildFloorArrowSvg(doc, 'next'));
      nextBtn.addEventListener('click', e => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        switchDevFloor(devPagination.floor + 1);
      });

      switcher.append(prevBtn, lblBtn, nextBtn);
      right.append(switcher);

      if (devPagination.otherFloorActiveCount > 0 || devPagination.otherFloorAlertCount > 0) {
        const jumpTarget = devPagination.floorMeta.find(fm => fm.index !== devPagination.floor && fm.alertCount > 0)
          || devPagination.floorMeta.find(fm => fm.index !== devPagination.floor && fm.liveCount > 0);
        const otherCount = devPagination.otherFloorActiveCount || devPagination.otherFloorAlertCount;
        const otherBtn = el(
          doc,
          'button',
          'st-floor-other-badge' + (devPagination.otherFloorAlertCount > 0 ? ' is-alert' : ''),
        );
        otherBtn.type = 'button';
        otherBtn.dataset.floorJumpActive = String(jumpTarget ? jumpTarget.index : 0);
        otherBtn.title = `${floorTooltip}${jumpTarget ? tr('studio.floor.other_jump', { label: jumpTarget.label }) : ''}`;
        otherBtn.append(
          el(doc, 'span', 'st-floor-other-dot'),
          el(doc, 'span', 'st-floor-other-txt', tr('studio.floor.other_txt', { count: otherCount })),
        );
        otherBtn.addEventListener('click', e => {
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          if (jumpTarget) switchDevFloor(jumpTarget.index);
        });
        right.append(otherBtn);
      }

      right.append(el(doc, 'span', 'st-bay-num', String(countVal)));
      headCell.append(titleBtn, right);
      bayBar.append(headCell);
      return;
    }

    const isDispatchBay = b.key === 'dispatch';
    const isDispatchWorking = isDispatchBay && dispatcherActive;
    const isQuietBay = !isTerminal && countVal === 0 && !isDispatchWorking;
    const isBuiltinDispatchBay = isDispatchBay
      && activeBlueprint?.id === 'software-factory'
      && activeBlueprint?.builtin === true
      && (b.label === '總指揮派工' || b.label === 'Dispatch');
    const bayDisplayName = isBuiltinDispatchBay
      ? (dispatcherLabel === tr('studio.dispatcher_default') || dispatcherLabel === '總指揮'
        ? b.label
        : (dispatcherLabel.includes('派工') || /dispatch/i.test(dispatcherLabel) ? dispatcherLabel : (getLang() === 'en' ? `${dispatcherLabel} Dispatch` : `${dispatcherLabel}派工`)))
      : b.label;
    const btn = el(
      doc,
      'button',
      `st-bay-head ${accCls} st-bay-${b.key}`
        + (info?.hasAlert ? ' has-alert' : '')
        + (isDispatchWorking ? ' is-working' : '')
        + (isQuietBay ? ' is-quiet' : ''),
    );
    btn.type = 'button';
    btn.dataset.bayKey = b.key;
    btn.dataset.widthPct = widthPct;
    if (isBuiltinDispatchBay) {
      btn.dataset.dispatcherLabel = dispatcherLabel;
      btn.dataset.dispatcherActive = String(Boolean(isDispatchWorking));
      btn.title = tr('studio.bays.disp_title', { label: dispatcherLabel, state: isDispatchWorking ? tr('studio.bays.disp_working') : tr('studio.bays.disp_idle') });
    } else {
      btn.title = bayDisplayName;
    }
    btn.setAttribute('aria-pressed', String(pressed));
    const left = el(doc, 'span', 'st-bay-title');
    const bayNameEl = el(doc, 'span', 'st-bay-name', bayDisplayName);
    bayNameEl.title = bayDisplayName;
    left.append(el(doc, 'span', 'st-bay-code', b.code), bayNameEl);
    const right = el(doc, 'span', 'st-bay-meta');
    if (info?.hasAlert) right.append(el(doc, 'span', 'st-bay-alert-dot', '!'));
    if (isDispatchWorking && countVal === 0) {
      const liveDot = el(doc, 'span', 'st-bay-live-dot');
      liveDot.title = tr('studio.bays.disp_live_dot', { label: dispatcherLabel });
      right.append(liveDot);
    }
    if (geom.isGoldenSoftware && idx === testBayIdx && info?.overflow > 0) {
      const ov = el(doc, 'span', 'st-bay-overflow', `+${info.overflow}`);
      ov.dataset.bayOverflow = 'test';
      ov.title = tr('studio.bays.test_overflow', { count: info.overflow });
      right.append(ov);
    }
    right.append(el(doc, 'span', 'st-bay-num', String(countVal)));
    btn.append(left, right);
    btn.addEventListener('click', () => {
      if (b.filter) {
        if (handlers.onFilterStage) handlers.onFilterStage(pressed ? null : b.filter);
      } else {
        const pulse = container.querySelector?.('#studioPulseDeck');
        if (pulse && typeof pulse.scrollIntoView === 'function') pulse.scrollIntoView({ behavior: 'auto', block: 'start' });
      }
    });
    bayBar.append(btn);
  });
  shell.append(bayBar);

  // Canvas Stage + Crisp Retina Agent Nameplates + Shelf Count Pills + Live Transit Tags + Hover Card + Shelf Popover
  const viewport = el(doc, 'div', 'st-stage-viewport');
  const canvas = el(doc, 'canvas', 'st-canvas');
  canvas.width = STAGE_W;
  canvas.height = STAGE_H;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', tr('studio.canvas.aria', {
    name: activeBlueprint.name,
    active: activeItems.length,
    bots: stageLayout.projects.length,
    queue: queueItems.length,
    short: terminalStage.short_label || tr('stage.done'),
    shipped: shippedCount,
  }));

  const pinsLayer = el(doc, 'div', 'st-pins');
  const transitLayer = el(doc, 'div', 'st-transit-pins');
  const hoverCard = el(doc, 'div', 'st-hover-card');
  hoverCard.hidden = true;
  const shelfPopover = el(doc, 'div', 'st-shelf-popover');
  shelfPopover.hidden = true;
  const empPopover = el(doc, 'div', 'st-emp-popover');
  empPopover.hidden = true;
  const rosterBackdrop = el(doc, 'div', 'st-roster-backdrop');
  rosterBackdrop.hidden = true;
  const pipeBackdrop = el(doc, 'div', 'st-pipe-backdrop');
  pipeBackdrop.hidden = true;

  const pinNodesById = new Map();
  const perProjPinByProj = new Map();
  const shelfPinByIdx = new Map();
  const cardNodesById = new Map();
  let stageCtrl = null;
  let currentHoverId = null;
  let clearHoverTimer = null;

  // Validate preserved selectedEmpProject still exists on a per_project bay
  if (selectedEmpProject && !stageLayout.agents.some(a => perProjBaySet.has(a.bayIndex) && a.role === 'project_bot' && a.project === selectedEmpProject)) {
    selectedEmpProject = null;
    if (handlers.onSelectEmp) handlers.onSelectEmp(null);
  }

  function cancelHoverClear() {
    if (clearHoverTimer) {
      clearTimeout(clearHoverTimer);
      clearHoverTimer = null;
    }
  }

  function applyHover(id, showTooltip = true) {
    cancelHoverClear();
    const nextId = id ? String(id) : null;
    if (nextId === currentHoverId && (!showTooltip || !nextId)) return;
    currentHoverId = nextId;
    if (stageCtrl) stageCtrl.setHoveredId(nextId);
    for (const [aid, pinNode] of pinNodesById) {
      if (pinNode.classList) pinNode.classList.toggle('is-hovered', aid === nextId);
    }
    for (const [aid, cardNode] of cardNodesById) {
      if (cardNode.classList) cardNode.classList.toggle('is-hovered', aid === nextId);
    }
    if (showTooltip && nextId && selectedShelfIndex == null && selectedEmpProject == null) {
      const agent = stageLayout.agents.find(a => a.id === nextId);
      updateHoverCard(doc, hoverCard, agent, nowSec, projectMeta, geom);
    } else {
      updateHoverCard(doc, hoverCard, null, nowSec, projectMeta, geom);
    }
  }

  function syncHover(id, showTooltip = true) {
    if (id) {
      applyHover(id, showTooltip);
      return;
    }
    cancelHoverClear();
    clearHoverTimer = setTimeout(() => {
      clearHoverTimer = null;
      applyHover(null, false);
    }, 90);
  }

  function openEmpPopover(proj, agentHint = null) {
    const nextProj = proj ? String(proj) : null;
    const matchedAgent = nextProj
      ? (agentHint || stageLayout.agents.find(a => perProjBaySet.has(a.bayIndex) && a.role === 'project_bot' && a.project === nextProj) || null)
      : null;
    selectedEmpProject = matchedAgent ? nextProj : null;
    if (selectedEmpProject != null && selectedShelfIndex != null) {
      openShelfPopover(null);
    }
    if (stageCtrl && typeof stageCtrl.setSelectedProject === 'function') {
      stageCtrl.setSelectedProject(selectedEmpProject || activeProject || null);
    }
    if (handlers.onSelectEmp) handlers.onSelectEmp(selectedEmpProject);
    for (const [p, nodes] of perProjPinByProj) {
      const on = p === selectedEmpProject;
      for (const node of nodes) {
        if (node.classList) node.classList.toggle('is-open', on);
        node.setAttribute('aria-expanded', String(on));
      }
    }
    if (selectedEmpProject != null) {
      updateHoverCard(doc, hoverCard, null, nowSec, projectMeta, geom);
      renderEmployeePopover(doc, empPopover, {
        project: selectedEmpProject,
        agent: matchedAgent,
        projectMeta,
        allTasks: sourceTasks,
        projectWorkers: workersByProject.get(selectedEmpProject) || [],
        isDark,
        isDemo,
        uiState,
        handlers,
        geometry: geom,
        splitEpicMap,
        onClose: () => openEmpPopover(null),
        onDispatchForProject: p => {
          openEmpPopover(null);
          const empBayStage = matchedAgent ? geom.stages[matchedAgent.bayIndex]?.key : defaultDispatchStage;
          setDispatchOpen(true, empBayStage || defaultDispatchStage, true, p);
        },
      });
    } else {
      renderEmployeePopover(doc, empPopover, null);
    }
  }

  function openShelfPopover(shelfIdx) {
    const next = shelfIdx == null ? null : Number(shelfIdx);
    selectedShelfIndex = next != null && next >= 0 && next < shelfLayout.length ? next : null;
    if (selectedShelfIndex != null && selectedEmpProject != null) {
      openEmpPopover(null);
    }
    if (stageCtrl) stageCtrl.setSelectedShelf(selectedShelfIndex);
    if (handlers.onSelectShelf) handlers.onSelectShelf(selectedShelfIndex);
    for (const [si, node] of shelfPinByIdx) {
      const on = si === selectedShelfIndex;
      if (node.classList) node.classList.toggle('is-open', on);
      node.setAttribute('aria-expanded', String(on));
    }
    if (selectedShelfIndex != null) {
      updateHoverCard(doc, hoverCard, null, nowSec, projectMeta, geom);
      renderShelfPopover(doc, shelfPopover, shelfLayout[selectedShelfIndex], {
        isDark,
        nowSec,
        isDemo,
        uiState,
        handlers,
        geometry: geom,
        splitEpicMap,
        onClose: () => openShelfPopover(null),
        onOpenDispatchForShelf: sh => {
          openShelfPopover(null);
          setDispatchOpen(true, sh.stage || defaultDispatchStage, true);
        },
      });
    } else {
      renderShelfPopover(doc, shelfPopover, null, {});
    }
  }

  let rosterState = prevDrafts?.roster || null;
  let pipeEditorState = prevDrafts?.pipeEditor || null;

  function syncRosterModal() {
    renderRosterModal(doc, rosterBackdrop, rosterOpen ? {
      open: true,
      sourceTasks: isDemo ? sourceTasks : realTasks,
      projectMeta: isDemo ? null : fullProjectMeta,
      archivedProjects: isDemo ? [] : (uiState.archivedProjects || []),
      devLineProjects,
      availableBlueprints,
      projectBindings,
      defaultPipelineId,
      initialQuery: uiState.rosterQuery || '',
      preservedState: rosterState,
      onStateChange: st => { rosterState = st; },
      isDark,
      isDemo,
      handlers,
      onClose: () => openRosterModal(false),
      onLocate: locateFromRoster,
      onQueryChange: q => {
        if (handlers.onRosterQuery) handlers.onRosterQuery(q);
      },
    } : null);
  }

  function openRosterModal(nextOpen) {
    rosterOpen = Boolean(nextOpen);
    if (!rosterOpen) rosterState = null;
    if (rosterOpen) {
      if (pipeEditorOpen) openPipeEditor(false);
      if (selectedShelfIndex != null) openShelfPopover(null);
      if (selectedEmpProject != null) openEmpPopover(null);
    }
    if (rosterToggle.classList) rosterToggle.classList.toggle('is-on', rosterOpen);
    rosterToggle.setAttribute('aria-expanded', String(rosterOpen));
    rosterToggle.setAttribute('aria-pressed', String(rosterOpen));
    if (handlers.onToggleRoster) handlers.onToggleRoster(rosterOpen);
    syncRosterModal();
  }

  function syncPipeEditorModal() {
    renderPipeEditorModal(doc, pipeBackdrop, pipeEditorOpen ? {
      open: true,
      availableBlueprints,
      rawBlueprints,
      activeBlueprint,
      isDemo,
      handlers,
      preservedState: pipeEditorState,
      onStateChange: st => { pipeEditorState = st; },
      onClose: () => openPipeEditor(false),
    } : null);
  }

  function openPipeEditor(nextOpen) {
    pipeEditorOpen = Boolean(nextOpen);
    if (!pipeEditorOpen) pipeEditorState = null;
    if (pipeEditorOpen) {
      if (rosterOpen) openRosterModal(false);
      if (selectedShelfIndex != null) openShelfPopover(null);
      if (selectedEmpProject != null) openEmpPopover(null);
    }
    if (pipeEditorToggle.classList) pipeEditorToggle.classList.toggle('is-on', pipeEditorOpen);
    pipeEditorToggle.setAttribute('aria-expanded', String(pipeEditorOpen));
    pipeEditorToggle.setAttribute('aria-pressed', String(pipeEditorOpen));
    if (handlers.onTogglePipeEditor) handlers.onTogglePipeEditor(pipeEditorOpen);
    syncPipeEditorModal();
  }

  rosterToggle.addEventListener('click', () => openRosterModal(!rosterOpen));
  rosterBackdrop.addEventListener('click', () => openRosterModal(false));
  pipeEditorToggle.addEventListener('click', () => openPipeEditor(!pipeEditorOpen));
  pipeBackdrop.addEventListener('click', () => openPipeEditor(false));

  function activateAgent(agent) {
    if (!agent) return;
    if (perProjBaySet.has(agent.bayIndex) && agent.role === 'project_bot' && agent.project) {
      if (selectedShelfIndex != null) openShelfPopover(null);
      openEmpPopover(selectedEmpProject === agent.project ? null : agent.project, agent);
      return;
    }
    if (selectedEmpProject != null) openEmpPopover(null);
    if (selectedShelfIndex != null) openShelfPopover(null);
    if (agent.task) {
      if (agent.task._untrackedLive) {
        openRegisterTrack(agent.task, agent.task.stage || '', true);
        return;
      }
      openTaskSafe(agent.task, handlers);
      return;
    }
    if (agent.role === 'project_bot' && agent.project) {
      if (handlers.onFilterProject) {
        handlers.onFilterProject(activeProject === agent.project ? null : agent.project);
      }
      return;
    }
    if (agent.role === 'shipper') {
      const pulse = container.querySelector?.('#studioPulseDeck');
      if (pulse && typeof pulse.scrollIntoView === 'function') pulse.scrollIntoView({ behavior: 'auto', block: 'start' });
      return;
    }
    const bayStage = geom.stages[agent.bayIndex];
    if (bayStage && bayStage.staffing !== 'terminal' && handlers.onFilterStage) {
      handlers.onFilterStage(activeStageFilter === bayStage.key ? null : bayStage.key);
    }
  }

  const compactPins = stageLayout.isTwoRow && stageLayout.projects.length >= 6;
  const densePins = stageLayout.isTwoRow && stageLayout.projects.length >= 7;
  for (const agent of stageLayout.agents) {
    const isPerProjBot = perProjBaySet.has(agent.bayIndex) && agent.role === 'project_bot' && Boolean(agent.project);
    const bayW = geom.bayRects[agent.bayIndex]?.w || 144;
    const narrowPerProj = perProjBaySet.has(agent.bayIndex) && bayW < 136;
    const pin = buildAgentPinNode(doc, agent, {
      compact: (compactPins && perProjBaySet.has(agent.bayIndex)) || narrowPerProj,
      dense: densePins && perProjBaySet.has(agent.bayIndex),
      selected: isPerProjBot && selectedEmpProject === agent.project,
      targeted: isPerProjBot && activeProject === agent.project && selectedEmpProject !== agent.project,
      projectMeta,
      geometry: geom,
      dispatcherLabel,
    });
    pin.addEventListener('mouseenter', () => syncHover(agent.id, true));
    pin.addEventListener('mouseleave', () => syncHover(null, false));
    pin.addEventListener('focus', () => syncHover(agent.id, true));
    pin.addEventListener('blur', () => syncHover(null, false));
    pin.addEventListener('click', e => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      activateAgent(agent);
    });
    pinsLayer.append(pin);
    pinNodesById.set(agent.id, pin);
    if (isPerProjBot) {
      if (!perProjPinByProj.has(agent.project)) perProjPinByProj.set(agent.project, []);
      perProjPinByProj.get(agent.project).push(pin);
    }
  }

  // Clickable Retina Shelf Count Pills directly above every stocked shelf (count > 0)
  for (const shelf of shelfLayout) {
    if (shelf.count <= 0) continue;
    const sp = buildShelfPinNode(doc, shelf, selectedShelfIndex === shelf.index);
    sp.addEventListener('mouseenter', () => stageCtrl && stageCtrl.setHoveredShelf(shelf.index));
    sp.addEventListener('mouseleave', () => stageCtrl && stageCtrl.setHoveredShelf(null));
    sp.addEventListener('click', e => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      openShelfPopover(selectedShelfIndex === shelf.index ? null : shelf.index);
    });
    pinsLayer.append(sp);
    shelfPinByIdx.set(shelf.index, sp);
  }

  viewport.append(canvas, pinsLayer, transitLayer, hoverCard, shelfPopover, empPopover);
  shell.append(viewport);

  // Restore open shelf popover, employee command card, roster modal, or pipeline editor across SSE refresh
  if (selectedShelfIndex != null) {
    renderShelfPopover(doc, shelfPopover, shelfLayout[selectedShelfIndex], {
      isDark,
      nowSec,
      isDemo,
      uiState,
      handlers,
      geometry: geom,
      splitEpicMap,
      onClose: () => openShelfPopover(null),
      onOpenDispatchForShelf: sh => {
        openShelfPopover(null);
        setDispatchOpen(true, sh.stage || defaultDispatchStage, true);
      },
    });
  } else if (selectedEmpProject != null) {
    const matchedAgent = stageLayout.agents.find(a => perProjBaySet.has(a.bayIndex) && a.role === 'project_bot' && a.project === selectedEmpProject) || null;
    renderEmployeePopover(doc, empPopover, {
      project: selectedEmpProject,
      agent: matchedAgent,
      projectMeta,
      allTasks: sourceTasks,
      projectWorkers: workersByProject.get(selectedEmpProject) || [],
      isDark,
      isDemo,
      uiState,
      handlers,
      geometry: geom,
      splitEpicMap,
      onClose: () => openEmpPopover(null),
      onDispatchForProject: p => {
        openEmpPopover(null);
        const empBayStage = matchedAgent ? geom.stages[matchedAgent.bayIndex]?.key : defaultDispatchStage;
        setDispatchOpen(true, empBayStage || defaultDispatchStage, true, p);
      },
    });
  }
  if (rosterOpen) syncRosterModal();
  if (pipeEditorOpen) syncPipeEditorModal();

  // Live 8-Bit Event Ticker Strip directly below the conveyor apron!
  const allTaskProjById = new Map(realTasks.map(t => [String(t.id), t.project]));
  const scopedEvents = Array.isArray(uiState.events)
    ? uiState.events.filter(ev => {
      if (!ev) return false;
      const proj = ev.project || (ev.task_id ? allTaskProjById.get(String(ev.task_id)) : null);
      if (!proj) return geom.isGoldenSoftware;
      return resolveProjectPipelineId(proj, projectBindings, defaultPipelineId, validPipeIds) === activeBlueprint.id;
    })
    : [];
  shell.append(buildTickerStrip(doc, {
    isDemo,
    demoStep,
    studioEvents: scopedEvents,
    senseData: uiState.senseData,
    tasks: sourceTasks,
    nowSec,
    handlers,
    blueprint: activeBlueprint,
  }));

  // Compact Unified Stage & Project Filter Strip at bottom of stage frame
  const filterStrip = el(doc, 'div', 'st-filter-strip');

  const stageFilters = el(doc, 'div', 'st-stage-pills');
  stageFilters.setAttribute('role', 'group');
  stageFilters.setAttribute('aria-label', tr('studio.filter.stage_aria'));
  for (const st of summaryStages) {
    const n = counts[st.id] || 0;
    const pressed = activeStageFilter === st.id;
    const accCls = st.accentIndex != null && st.accentIndex >= 0 ? ` st-acc-${st.accentIndex}` : '';
    const btn = el(doc, 'button', `st-stage-pill${accCls} st-sc-${st.id}` + (n === 0 ? ' is-zero' : ''));
    btn.type = 'button';
    btn.dataset.stageFilter = st.id;
    btn.setAttribute('aria-pressed', String(pressed));
    btn.append(
      el(doc, 'span', 'st-sp-dot'),
      el(doc, 'span', 'st-sp-lbl', st.label),
      el(doc, 'strong', 'st-sp-num', String(n)),
    );
    btn.addEventListener('click', () => handlers.onFilterStage && handlers.onFilterStage(pressed ? null : st.id));
    stageFilters.append(btn);
  }

  const projBar = el(doc, 'div', 'st-proj-bar');
  projBar.setAttribute('role', 'group');
  projBar.setAttribute('aria-label', tr('studio.filter.proj_aria'));
  projBar.append(el(doc, 'span', 'st-bar-label', tr('filter.project')));
  const countableOpenTasks = sourceTasks.filter(t => t.state !== 'closed' && !isSplitEpicContainer(t, splitEpicMap));
  const totalOpenWithLive = countableOpenTasks.length + allProjectedItems.length;
  const allChip = el(doc, 'button', 'st-chip', tr('studio.filter.all_proj', { count: totalOpenWithLive }));
  allChip.type = 'button';
  allChip.setAttribute('aria-pressed', String(!activeProject));
  allChip.addEventListener('click', () => handlers.onFilterProject && handlers.onFilterProject(null));
  projBar.append(allChip);
  for (const p of filterProjects) {
    const pOpen = countableOpenTasks.filter(t => t.project === p).length
      + allProjectedItems.filter(it => it.task.project === p).length;
    const chipLabel = getLang() === 'en'
      ? `${projectDisplayName(p, projectMeta)} (${pOpen})`
      : `${projectDisplayName(p, projectMeta)}（${pOpen}）`;
    const chip = el(doc, 'button', 'st-chip', chipLabel);
    chip.type = 'button';
    chip.dataset.projectFilter = p;
    chip.setAttribute('aria-pressed', String(activeProject === p));
    chip.addEventListener('click', () => {
      const nextProj = activeProject === p ? null : p;
      const devIdx = nextProj ? devLineProjects.indexOf(nextProj) : -1;
      const nextFloor = devIdx >= 0 ? Math.floor(devIdx / DEV_FLOOR_SIZE) : devPagination.floor;
      if (handlers.onFilterProject) {
        handlers.onFilterProject(nextProj, devIdx >= 0 ? nextFloor : undefined);
      } else {
        renderStudio(container, realTasks, { ...uiState, project: nextProj, devFloor: nextFloor }, handlers, nowSec);
      }
    });
    projBar.append(chip);
  }

  filterStrip.append(stageFilters, projBar);
  shell.append(filterStrip);
  root.append(shell);

  // 2. Active Workstations Telemetry Cards (.st-floor-sec)
  const floorSec = el(doc, 'section', 'st-floor-sec');
  const floorHead = el(doc, 'div', 'st-sec-head');
  const activeStageMeta = summaryStages.find(s => s.id === activeStageFilter);
  const floorTitle = activeStageMeta
    ? tr('studio.sec.active_filtered', { label: activeStageMeta.label, count: visibleActive.length })
    : tr('studio.sec.active', { count: visibleActive.length });
  floorHead.append(
    el(doc, 'h3', 'st-sec-title', floorTitle),
    el(doc, 'span', 'st-sec-hint', tr('studio.sec.active_hint')),
  );
  floorSec.append(floorHead);

  if (visibleActive.length > 0) {
    const grid = el(doc, 'div', 'st-floor');
    for (const { task, stage } of visibleActive) {
      if (task._untrackedLive) {
        const bi = bayIndexForStage(task, stage, geom);
        const hoverKey = perProjBaySet.has(bi) && task.project
          ? (bi === firstPerProjBay ? `proj:${task.project}` : `proj:${task.project}:${geom.stages[bi]?.key || stage}`)
          : String(task.id);
        const card = renderUntrackedLiveCard(
          doc,
          task,
          stage,
          syncHover,
          (liveTask, liveStage, triggerEl) => {
            openRegisterTrack(liveTask, liveStage || '', true, triggerEl);
          },
          geom,
          projectMeta,
          hoverKey,
        );
        cardNodesById.set(String(task.id), card);
        if (hoverKey !== String(task.id) && !cardNodesById.has(hoverKey)) {
          cardNodesById.set(hoverKey, card);
        }
        grid.append(card);
      } else {
        const card = renderStationCard(
          doc, task, stage, nowSec, handlers, uiState, syncHover,
          workersByProject.get(task.project) || [],
          geom,
          splitEpicMap,
        );
        cardNodesById.set(String(task.id), card);
        grid.append(card);
      }
    }
    floorSec.append(grid);
  } else {
    floorSec.append(renderIdleBench(doc, {
      hasFilter: Boolean(activeStageFilter || activeProject),
      queueCount: queueItems.length,
      onClearFilters: handlers.onClearFilters,
      onNewDraft: handlers.onNewDraft,
      onToggleDemo: isDemo ? null : (next => {
        if (handlers.onToggleDemo) handlers.onToggleDemo(next);
        else renderStudio(container, realTasks, { ...uiState, demo: next, demoStep: 0, _resetHistory: true }, handlers, nowSec);
      }),
      onJumpQueue: () => {
        const q = container.querySelector?.('#studioQueueDeck');
        if (q && typeof q.scrollIntoView === 'function') q.scrollIntoView({ behavior: 'auto', block: 'start' });
      },
    }));
  }
  root.append(floorSec);

  // 3. Lower Split Deck (.st-lower): Queue Conveyor (Left) + Recent Delivery & Pulse (Right)
  const lower = el(doc, 'section', 'st-lower');

  const queuePanel = el(doc, 'div', 'st-deck-panel');
  queuePanel.id = 'studioQueueDeck';
  const qHead = el(doc, 'div', 'st-deck-head');
  qHead.append(el(doc, 'h3', 'st-sec-title', tr('studio.sec.queue')), el(doc, 'span', 'st-deck-count', String(queueItems.length)));
  queuePanel.append(qHead);
  if (queueItems.length > 0) {
    const qList = el(doc, 'div', 'st-deck-list');
    for (const { task, stage } of queueItems.slice(0, 14)) {
      qList.append(renderQueueRow(doc, task, stage, handlers, uiState, splitEpicMap));
    }
    if (queueItems.length > 14) {
      qList.append(el(doc, 'p', 'st-deck-more', tr('studio.sec.queue_more', { count: queueItems.length - 14 })));
    }
    queuePanel.append(qList);
  } else {
    queuePanel.append(el(doc, 'p', 'st-deck-empty', tr('studio.sec.queue_empty')));
  }

  const pulsePanel = el(doc, 'div', 'st-deck-panel');
  pulsePanel.id = 'studioPulseDeck';
  const pHead = el(doc, 'div', 'st-deck-head');
  pHead.append(el(doc, 'h3', 'st-sec-title', tr('studio.sec.pulse')), el(doc, 'span', 'st-deck-count', String(recentPulse.length)));
  pulsePanel.append(pHead);
  if (recentPulse.length > 0) {
    const pList = el(doc, 'div', 'st-deck-list');
    for (const { task, stage } of recentPulse) {
      pList.append(renderPulseRow(doc, task, stage, nowSec, handlers, geom));
    }
    pulsePanel.append(pList);
  } else {
    pulsePanel.append(el(doc, 'p', 'st-deck-empty', tr('studio.sec.pulse_empty')));
  }

  lower.append(queuePanel, pulsePanel);
  root.append(lower, rosterBackdrop, pipeBackdrop);

  suppressRosterBlur = true;
  try { container.replaceChildren(root); } finally { suppressRosterBlur = false; }

  // Hold the looping miniatures of every card that is off screen (rebuilt with the DOM on each render)
  const animGate = createStudioAnimGate(root, { doc, win });

  // Mount live 8-bit Factory Stage controller onto the rendered canvas
  stageCtrl = createFactoryStage(canvas, {
    doc,
    win,
    blueprint: activeBlueprint,
    initialState: prevState,
    selectedShelfIndex,
    selectedProject: selectedEmpProject || activeProject || null,
    onHoverAgent: hit => syncHover(hit ? hit.id : null, true),
    onClickAgent: hit => activateAgent(hit),
    onClickShelf: shelf => {
      if (!shelf) return;
      openShelfPopover(selectedShelfIndex === shelf.index ? null : shelf.index);
    },
    onClickEmpty: () => {
      if (selectedShelfIndex != null) openShelfPopover(null);
      if (selectedEmpProject != null) openEmpPopover(null);
    },
    onSoundEvent: kind => playStudioSfx(kind, sfxEnabled, win),
    onTransitUpdate: (crates, beltDir) => renderTransitOverlay(doc, transitLayer, beltPill, crates, beltDir, geom.terminalBayIndex),
  });
  stageCtrl.update({
    activeItems: stageActiveItems,
    allTasks: stageTasks,
    projects: stageProjects,
    allProjects: isMultiFloor ? fullStageProjectPool : null,
    activeWorkers: stageWorkers,
    excludeProjects: excludeNonDev,
    strictProjects: strictStageProjects,
    queueCount: queueItems.length,
    shippedCount,
    blueprint: activeBlueprint,
    splitEpicMap,
    dispatcherActive,
    dispatcherLabel,
    dispatcherStatus: isDemo ? null : (uiState.senseData?.dispatcher_status || null),
    senseData: isDemo ? null : (uiState.senseData || null),
    events: isDemo ? [] : (Array.isArray(uiState.events) ? uiState.events : []),
    nowSec,
    catchupStorage: uiState.catchupStorage !== undefined ? uiState.catchupStorage : win?.sessionStorage,
  });

  // Document-level Esc & outside-click listeners for Pipeline Modal, Roster Modal, Employee Card, Shelf Popover, and Focus Theater Mode
  let docKeyHandler = null;
  let docClickHandler = null;
  if (doc && typeof doc.addEventListener === 'function') {
    docKeyHandler = e => {
      if (!e || e.key !== 'Escape') return;
      if (typeof doc.querySelector === 'function' && doc.querySelector('dialog[open]')) return;
      if (projMenuOpen) {
        setProjMenuOpen(false);
        return;
      }
      if (registerTrack) {
        closeRegisterTrack(true);
        return;
      }
      if (pipeEditorOpen) {
        openPipeEditor(false);
        return;
      }
      if (rosterOpen) {
        openRosterModal(false);
        return;
      }
      if (selectedEmpProject != null) {
        openEmpPopover(null);
        return;
      }
      if (projMenuOpen && !target.closest('.st-proj-picker')) {
        setProjMenuOpen(false);
      }
      if (selectedShelfIndex != null) {
        openShelfPopover(null);
        return;
      }
      if (isTheater) {
        if (handlers.onToggleTheater) handlers.onToggleTheater(false);
        else renderStudio(container, realTasks, { ...uiState, theater: false }, handlers, nowSec);
      }
    };
    docClickHandler = e => {
      const target = e?.target;
      if (!target || typeof target.closest !== 'function') return;
      if (projMenuOpen && !target.closest('.st-proj-picker')) {
        setProjMenuOpen(false);
      }
      if (selectedShelfIndex != null) {
        if (!target.closest('.st-shelf-popover') && !target.closest('.st-shelf-pin') && target !== canvas) {
          openShelfPopover(null);
        }
      }
      if (selectedEmpProject != null) {
        if (!target.closest('.st-emp-popover') && !target.closest('.st-pin') && target !== canvas) {
          openEmpPopover(null);
        }
      }
    };
    doc.addEventListener('keydown', docKeyHandler);
    doc.addEventListener('click', docClickHandler);
  }

  // Live Scripted Demo Cycle timer (~4.5s/step; cleaned up on toggle-off / tab hide / view switch / reduced-motion)
  let demoTimer = null;
  let demoVisHandler = null;
  const isReducedMotion = () => {
    try {
      return Boolean(win && typeof win.matchMedia === 'function' && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch {
      return false;
    }
  };
  function stopDemoTimer() {
    if (demoTimer != null) {
      clearInterval(demoTimer);
      demoTimer = null;
    }
  }
  function startDemoTimer() {
    stopDemoTimer();
    if (!isDemo || isReducedMotion() || doc?.hidden || !win) return;
    demoTimer = setInterval(() => {
      if (!doc?.hidden) advanceDemoStep();
    }, DEMO_STEP_INTERVAL_MS);
  }
  if (isDemo && win) {
    startDemoTimer();
    if (doc && typeof doc.addEventListener === 'function') {
      demoVisHandler = () => {
        if (doc.hidden) stopDemoTimer();
        else startDemoTimer();
      };
      doc.addEventListener('visibilitychange', demoVisHandler);
    }
  }

  const renderedLang = getLang();
  const offLangChange = onLangChange((nextLang) => {
    const cur = stageControllers.get(container);
    if (!cur || cur.lastRenderedLang === nextLang) return;
    if (container && container.isConnected === false) return;
    renderStudio(
      container,
      realTasks,
      {
        ...uiState,
        demo: isDemo,
        demoStep,
        dispatchOpen,
        dispatchStage,
        dispatchProject,
        registerTrack: registerTrack ? {
          ...registerTrack,
          draftTitle: String(regTitleInput.value || ''),
          draftPriority: String(regPrioSelect.value || '2'),
          draftStage: String(regStageSelect.value || ''),
        } : null,
        openShelf: selectedShelfIndex,
        openEmpProject: selectedEmpProject,
        rosterOpen,
        pipeEditorOpen,
      },
      handlers,
      Date.now() / 1000,
    );
  });

  stageControllers.set(container, {
    isDemo,
    demoStep,
    contextKey,
    lastRenderedLang: renderedLang,
    destroy() {
      offLangChange();
      cancelHoverClear();
      stopDemoTimer();
      animGate.destroy();
      if (demoVisHandler && doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('visibilitychange', demoVisHandler);
        demoVisHandler = null;
      }
      if (docKeyHandler && doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('keydown', docKeyHandler);
        docKeyHandler = null;
      }
      if (docClickHandler && doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('click', docClickHandler);
        docClickHandler = null;
      }
      stageCtrl.destroy();
    },
    resetHistory: () => stageCtrl.resetHistory(),
    getState: () => stageCtrl.getState(),
    getDrafts: () => ({
      dispatch: {
        title: String(titleInput.value || ''),
        customProj: String(projCustomInput.value || ''),
        selectedProjMode,
        priority: String(prioSelect.value || '2'),
        stage: String(stageSelect.value || dispatchStage),
      },
      pipeEditor: pipeEditorOpen ? pipeEditorState : null,
      roster: rosterOpen ? rosterState : null,
    }),
  });

  return root;
}
