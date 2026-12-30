// Pluggable Office Pack Registry & Helpers for tt Office World 2.0 (Wave B).
// Pure native ES Module (zero external deps, zero DOM/window reads at import, zero Unicode So).
// Mirrors the 3 built-in portable Office Packs (software-hq, creative-studio, ops-command)
// and merges live external packs discovered from GET /api/office/packs.

import { getLang } from '../i18n.js';

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const RGBA_COLOR_RE = /^rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(?:0|1|0?\.\d{1,3})\s*\)$/;
const PACK_ID_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;

export const DEFAULT_OFFICE_PACK_ID = 'software-hq';

export const VALID_CARD_WIDGETS = Object.freeze([
  'kpi_strip',
  'metric_bars',
  'task_list',
  'decision_feed',
  'quick_dispatch',
  'live_stream',
  'action_bar',
  'status_matrix',
]);

export const BUILTIN_OFFICE_PACKS = Object.freeze([
  Object.freeze({
    version: 1,
    id: 'software-hq',
    name: '軟體工程旗艦總部',
    description: '預設全能研發總部：戰略規劃、開放式工程師工位、審查設計室與 SRE 玻璃機房。',
    builtin: true,
    theme_accent: '#38bdf8',
    counter_labels: Object.freeze(['進行', '待辦', '卡住']),
    zone_tints: Object.freeze({}),
    rooms: Object.freeze({
      boss: Object.freeze({
        label: '老闆室',
        role: 'boss',
        subtitle: '高維度戰情指揮與決策核心',
        accent: '#e6b84c',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '全公司即時概況', metrics: Object.freeze(['working', 'queued', 'blocked', 'couriers']) }),
          Object.freeze({ type: 'status_matrix', title: '各專案健康矩陣', source: 'projects' }),
          Object.freeze({ type: 'decision_feed', title: '核心決策記憶', limit: 4 }),
          Object.freeze({ type: 'action_bar', title: '總控捷徑', actions: Object.freeze(['open_boss_hud', 'open_trends', 'open_decisions', 'focus_camera']) }),
        ]),
      }),
      war: Object.freeze({
        label: '戰略會議室',
        role: 'commander',
        subtitle: '總指揮受理派工與指揮官規格切 PR 聯合作戰室',
        accent: '#38bdf8',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '作戰室即時指標', metrics: Object.freeze(['working', 'queued', 'blocked', 'agents']) }),
          Object.freeze({ type: 'metric_bars', title: '各階段產線負載', source: 'stages' }),
          Object.freeze({ type: 'task_list', title: '派工與規劃任務清單', buckets: Object.freeze(['working', 'queued', 'blocked']), limit: 6 }),
          Object.freeze({ type: 'quick_dispatch', title: '總指揮受理派工', stage: 'dispatch', placeholder: '輸入新需求交由總指揮受理分流…' }),
          Object.freeze({ type: 'quick_dispatch', title: '指揮官快速派發規格', stage: 'spec', placeholder: '輸入規格或切 PR 項目，派發至指揮官…' }),
          Object.freeze({ type: 'decision_feed', title: '架構與交付決策', limit: 4 }),
          Object.freeze({ type: 'action_bar', title: '快速操作', actions: Object.freeze(['focus_camera', 'send_boss', 'open_decisions', 'open_boss_hud']) }),
        ]),
      }),
      review: Object.freeze({
        label: '審查設計室',
        role: 'review',
        subtitle: '程式碼審查、測試驗收與設計品質把關',
        accent: '#f59e0b',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '審查品質指標', metrics: Object.freeze(['working', 'queued', 'blocked', 'agents']) }),
          Object.freeze({ type: 'metric_bars', title: '任務優先度分佈', source: 'priority' }),
          Object.freeze({ type: 'task_list', title: '待審與驗收清單', buckets: Object.freeze(['working', 'queued', 'blocked']), limit: 6 }),
          Object.freeze({ type: 'decision_feed', title: '測試與審查準則', category: 'test_review', limit: 3 }),
          Object.freeze({ type: 'live_stream', title: '送審與退件紀錄', limit: 6 }),
          Object.freeze({ type: 'action_bar', title: '快速操作', actions: Object.freeze(['focus_camera', 'send_boss', 'open_decisions']) }),
        ]),
      }),
      sre: Object.freeze({
        label: 'SRE 玻璃機房',
        role: 'sre',
        subtitle: '持續交付、系統健康度與異常告警監控',
        accent: '#34d399',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '機房與交付指標', metrics: Object.freeze(['working', 'queued', 'blocked', 'projects']) }),
          Object.freeze({ type: 'status_matrix', title: '全專案部署狀態矩陣', source: 'projects' }),
          Object.freeze({ type: 'metric_bars', title: '專案負載分佈', source: 'projects' }),
          Object.freeze({ type: 'task_list', title: '交付與告警任務', buckets: Object.freeze(['working', 'queued', 'blocked']), limit: 5 }),
          Object.freeze({ type: 'live_stream', title: '即時交付與交接流', limit: 6 }),
          Object.freeze({ type: 'quick_dispatch', title: '建立維運／交付任務', stage: 'dev', placeholder: '輸入維運檢查或部署項目…' }),
          Object.freeze({ type: 'action_bar', title: '快速操作', actions: Object.freeze(['focus_camera', 'send_boss', 'open_boss_hud']) }),
        ]),
      }),
      pod: Object.freeze({
        label: '專案工位',
        role: 'dev',
        subtitle: '開放式專案開發工作站與即時數位計數器',
        accent: '#38bdf8',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '工位即時負載', metrics: Object.freeze(['working', 'queued', 'blocked', 'agents']) }),
          Object.freeze({ type: 'task_list', title: '本專案任務清單', buckets: Object.freeze(['working', 'queued', 'blocked']), limit: 8 }),
          Object.freeze({ type: 'live_stream', title: '專案收發紀錄', limit: 5 }),
          Object.freeze({ type: 'quick_dispatch', title: '快速派單至此專案', stage: 'dev', placeholder: '輸入開發任務標題，立即派出收發小弟…' }),
          Object.freeze({ type: 'action_bar', title: '快速操作', actions: Object.freeze(['focus_camera', 'send_boss']) }),
        ]),
      }),
      lounge: Object.freeze({
        label: '休憩電視區',
        role: 'lounge',
        subtitle: '手沖咖啡吧、劇院電視牆與收發櫃檯',
        accent: '#fbbf24',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '中庭狀態', metrics: Object.freeze(['agents', 'couriers', 'working', 'queued']) }),
          Object.freeze({ type: 'live_stream', title: '全公司最新收發動態', limit: 6 }),
          Object.freeze({ type: 'action_bar', title: '中庭捷徑', actions: Object.freeze(['open_tv', 'focus_camera', 'send_boss']) }),
        ]),
      }),
      balcony: Object.freeze({
        label: '景觀陽台',
        role: 'lounge',
        subtitle: '高空天際線露台與靈感放風區',
        accent: '#fbbf24',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '陽台概況', metrics: Object.freeze(['agents', 'working', 'queued']) }),
          Object.freeze({ type: 'action_bar', title: '快速操作', actions: Object.freeze(['focus_camera', 'send_boss']) }),
        ]),
      }),
    }),
  }),
  Object.freeze({
    version: 1,
    id: 'creative-studio',
    name: '內容創作與自媒體工作室',
    description: '專為內容團隊、影片腳本與設計製程打造的暖色工坊：選題策劃、創作工位、審稿設計與發布排程。',
    builtin: true,
    theme_accent: '#f59e0b',
    counter_labels: Object.freeze(['製作', '排程', '待修']),
    zone_tints: Object.freeze({
      war: 'rgba(245, 158, 11, 0.14)',
      review: 'rgba(251, 191, 36, 0.10)',
      sre: 'rgba(217, 119, 6, 0.18)',
    }),
    rooms: Object.freeze({
      boss: Object.freeze({
        label: '主編總控室',
        role: 'boss',
        subtitle: '內容方向定調、選題拍板與頻道節奏總覽',
        accent: '#f59e0b',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '工作室製片概況', metrics: Object.freeze(['working', 'queued', 'blocked', 'couriers']) }),
          Object.freeze({ type: 'status_matrix', title: '各頻道／系列健康度', source: 'projects' }),
          Object.freeze({ type: 'decision_feed', title: '品牌調性與內容準則', limit: 4 }),
          Object.freeze({ type: 'action_bar', title: '主編捷徑', actions: Object.freeze(['open_boss_hud', 'open_decisions', 'focus_camera']) }),
        ]),
      }),
      war: Object.freeze({
        label: '選題策劃室',
        role: 'commander',
        subtitle: '爆款選題發想、腳本大綱與排期策略',
        accent: '#f59e0b',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '策劃室節奏', metrics: Object.freeze(['working', 'queued', 'blocked', 'agents']) }),
          Object.freeze({ type: 'metric_bars', title: '內容製程分佈', source: 'stages' }),
          Object.freeze({ type: 'decision_feed', title: '選題與風格決策', limit: 4 }),
          Object.freeze({ type: 'task_list', title: '待策劃與選題池', buckets: Object.freeze(['working', 'queued', 'blocked']), limit: 6 }),
          Object.freeze({ type: 'quick_dispatch', title: '快速提案新選題', stage: 'spec', placeholder: '輸入新企劃、腳本或專題標題…' }),
          Object.freeze({ type: 'action_bar', title: '快速操作', actions: Object.freeze(['focus_camera', 'send_boss', 'open_decisions']) }),
        ]),
      }),
      review: Object.freeze({
        label: '審稿設計室',
        role: 'review',
        subtitle: '視覺封面、文案潤飾與成片終審',
        accent: '#fb923c',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '審稿進度', metrics: Object.freeze(['working', 'queued', 'blocked', 'agents']) }),
          Object.freeze({ type: 'metric_bars', title: '稿件緊急度分佈', source: 'priority' }),
          Object.freeze({ type: 'task_list', title: '待審稿與視覺校對', buckets: Object.freeze(['working', 'queued', 'blocked']), limit: 6 }),
          Object.freeze({ type: 'decision_feed', title: '設計與審稿準則', limit: 3 }),
          Object.freeze({ type: 'live_stream', title: '審稿與修訂動態', limit: 6 }),
          Object.freeze({ type: 'action_bar', title: '快速操作', actions: Object.freeze(['focus_camera', 'send_boss', 'open_decisions']) }),
        ]),
      }),
      sre: Object.freeze({
        label: '發布排程中控',
        role: 'sre',
        subtitle: '多平台排程上片、素材封存與發布監控',
        accent: '#f59e0b',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '發布中控指標', metrics: Object.freeze(['working', 'queued', 'blocked', 'projects']) }),
          Object.freeze({ type: 'status_matrix', title: '各系列發布排程矩陣', source: 'projects' }),
          Object.freeze({ type: 'metric_bars', title: '各頻道產能負載', source: 'projects' }),
          Object.freeze({ type: 'live_stream', title: '近期發布與交接流', limit: 6 }),
          Object.freeze({ type: 'quick_dispatch', title: '新增發布排程任務', stage: 'dev', placeholder: '輸入待上架素材或發布排程項目…' }),
          Object.freeze({ type: 'action_bar', title: '快速操作', actions: Object.freeze(['focus_camera', 'send_boss', 'open_boss_hud']) }),
        ]),
      }),
      pod: Object.freeze({
        label: '創作者工位',
        role: 'dev',
        subtitle: '剪輯、撰稿與設計製作專區',
        accent: '#f59e0b',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '創作工位負載', metrics: Object.freeze(['working', 'queued', 'blocked', 'agents']) }),
          Object.freeze({ type: 'task_list', title: '製作中與排程清單', buckets: Object.freeze(['working', 'queued', 'blocked']), limit: 8 }),
          Object.freeze({ type: 'live_stream', title: '稿件收發紀錄', limit: 5 }),
          Object.freeze({ type: 'quick_dispatch', title: '快速派發創作任務', stage: 'dev', placeholder: '輸入腳本、剪輯或封面製作需求…' }),
          Object.freeze({ type: 'action_bar', title: '快速操作', actions: Object.freeze(['focus_camera', 'send_boss']) }),
        ]),
      }),
      lounge: Object.freeze({
        label: '靈感休憩區',
        role: 'lounge',
        subtitle: '咖啡靈感角、影音觀摩電視與交流空間',
        accent: '#fbbf24',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '靈感區動態', metrics: Object.freeze(['agents', 'couriers', 'working', 'queued']) }),
          Object.freeze({ type: 'live_stream', title: '工作室即時動態', limit: 6 }),
          Object.freeze({ type: 'action_bar', title: '休憩捷徑', actions: Object.freeze(['open_tv', 'focus_camera', 'send_boss']) }),
        ]),
      }),
      balcony: Object.freeze({
        label: '景觀陽台',
        role: 'lounge',
        subtitle: '城市夜景露台與創意發想角',
        accent: '#fbbf24',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '陽台概況', metrics: Object.freeze(['agents', 'working', 'queued']) }),
          Object.freeze({ type: 'action_bar', title: '快速操作', actions: Object.freeze(['focus_camera', 'send_boss']) }),
        ]),
      }),
    }),
  }),
  Object.freeze({
    version: 1,
    id: 'ops-command',
    name: '營運商務與客服指揮中心',
    description: '面向商務營運、工單調度與 SLA 品保的即時指揮空間：營運戰情、業務工位、品保稽核與 SLA 調度。',
    builtin: true,
    theme_accent: '#34d399',
    counter_labels: Object.freeze(['處理', '排隊', '升級']),
    zone_tints: Object.freeze({
      war: 'rgba(52, 211, 153, 0.10)',
      sre: 'rgba(16, 185, 129, 0.14)',
    }),
    rooms: Object.freeze({
      boss: Object.freeze({
        label: '營運總控室',
        role: 'boss',
        subtitle: '跨線 SLA 監控、升級核決與營運決策中心',
        accent: '#34d399',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '營運總覽指標', metrics: Object.freeze(['working', 'queued', 'blocked', 'couriers']) }),
          Object.freeze({ type: 'status_matrix', title: '各業務線健康矩陣', source: 'projects' }),
          Object.freeze({ type: 'decision_feed', title: '營運 SOP 與決策規則', limit: 4 }),
          Object.freeze({ type: 'action_bar', title: '營運捷徑', actions: Object.freeze(['open_boss_hud', 'open_decisions', 'focus_camera']) }),
        ]),
      }),
      war: Object.freeze({
        label: '營運戰情室',
        role: 'commander',
        subtitle: '跨部門調度、異常分流與資源配置',
        accent: '#34d399',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '戰情即時指標', metrics: Object.freeze(['working', 'queued', 'blocked', 'agents']) }),
          Object.freeze({ type: 'status_matrix', title: '各業務線 SLA 矩陣', source: 'projects' }),
          Object.freeze({ type: 'metric_bars', title: '工單階段負載分佈', source: 'stages' }),
          Object.freeze({ type: 'decision_feed', title: '營運與升級決策', limit: 4 }),
          Object.freeze({ type: 'quick_dispatch', title: '快速分派營運工單', stage: 'spec', placeholder: '輸入異常通報或營運調度項目…' }),
          Object.freeze({ type: 'action_bar', title: '快速操作', actions: Object.freeze(['focus_camera', 'send_boss', 'open_decisions', 'open_boss_hud']) }),
        ]),
      }),
      review: Object.freeze({
        label: '品保稽核室',
        role: 'review',
        subtitle: '服務品質抽檢、合規複核與客訴回訪',
        accent: '#2dd4bf',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '品保稽核指標', metrics: Object.freeze(['working', 'queued', 'blocked', 'agents']) }),
          Object.freeze({ type: 'metric_bars', title: '案件優先等級分佈', source: 'priority' }),
          Object.freeze({ type: 'task_list', title: '待稽核與複檢清單', buckets: Object.freeze(['working', 'queued', 'blocked']), limit: 6 }),
          Object.freeze({ type: 'decision_feed', title: '合規與品保準則', limit: 3 }),
          Object.freeze({ type: 'live_stream', title: '稽核與退件紀錄', limit: 6 }),
          Object.freeze({ type: 'action_bar', title: '快速操作', actions: Object.freeze(['focus_camera', 'send_boss', 'open_decisions']) }),
        ]),
      }),
      sre: Object.freeze({
        label: 'SLA 調度中控',
        role: 'sre',
        subtitle: '服務水準監測、排隊水位與異常升級中樞',
        accent: '#10b981',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: 'SLA 即時水位', metrics: Object.freeze(['working', 'queued', 'blocked', 'projects']) }),
          Object.freeze({ type: 'status_matrix', title: '各線 SLA 與異常矩陣', source: 'projects' }),
          Object.freeze({ type: 'metric_bars', title: '各業務線佇列水位', source: 'projects' }),
          Object.freeze({ type: 'task_list', title: '升級與緊急工單', buckets: Object.freeze(['blocked', 'working', 'queued']), limit: 6 }),
          Object.freeze({ type: 'live_stream', title: '即時調度與結案流', limit: 6 }),
          Object.freeze({ type: 'quick_dispatch', title: '建立 SLA 緊急調度', stage: 'dev', placeholder: '輸入須優先處理的 SLA 項目…' }),
          Object.freeze({ type: 'action_bar', title: '快速操作', actions: Object.freeze(['focus_camera', 'send_boss', 'open_boss_hud']) }),
        ]),
      }),
      pod: Object.freeze({
        label: '業務工位',
        role: 'dev',
        subtitle: '第一線商務與客服工單處理專區',
        accent: '#34d399',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '業務線即時負荷', metrics: Object.freeze(['working', 'queued', 'blocked', 'agents']) }),
          Object.freeze({ type: 'task_list', title: '處理中與排隊工單', buckets: Object.freeze(['working', 'queued', 'blocked']), limit: 8 }),
          Object.freeze({ type: 'live_stream', title: '工單流轉紀錄', limit: 5 }),
          Object.freeze({ type: 'quick_dispatch', title: '派單至此業務線', stage: 'dev', placeholder: '輸入工單或商務跟進事項…' }),
          Object.freeze({ type: 'action_bar', title: '快速操作', actions: Object.freeze(['focus_camera', 'send_boss']) }),
        ]),
      }),
      lounge: Object.freeze({
        label: '休憩咖啡區',
        role: 'lounge',
        subtitle: '值班輪休咖啡吧與即時看板區',
        accent: '#34d399',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '休憩區概況', metrics: Object.freeze(['agents', 'couriers', 'working', 'queued']) }),
          Object.freeze({ type: 'live_stream', title: '指揮中心最新流轉', limit: 6 }),
          Object.freeze({ type: 'action_bar', title: '中庭捷徑', actions: Object.freeze(['open_tv', 'focus_camera', 'send_boss']) }),
        ]),
      }),
      balcony: Object.freeze({
        label: '景觀陽台',
        role: 'lounge',
        subtitle: '高空露台輪休透氣區',
        accent: '#fbbf24',
        cards: Object.freeze([
          Object.freeze({ type: 'kpi_strip', title: '陽台概況', metrics: Object.freeze(['agents', 'working', 'queued']) }),
          Object.freeze({ type: 'action_bar', title: '快速操作', actions: Object.freeze(['focus_camera', 'send_boss']) }),
        ]),
      }),
    }),
  }),
]);

const DEFAULT_PACK = BUILTIN_OFFICE_PACKS[0];

const BUILTIN_PACKS_EN = Object.freeze({
  'software-hq': Object.freeze({
    name: 'Software Engineering HQ',
    description: 'Default full-stack engineering HQ: strategy room, open-plan dev pods, review studio, and SRE glass room.',
    counter_labels: Object.freeze(['Active', 'Queue', 'Stuck']),
    rooms: Object.freeze({
      boss: Object.freeze({
        label: 'Boss Office',
        subtitle: 'Executive command and decision hub',
        cards: Object.freeze([
          { title: 'Company Live Overview' },
          { title: 'Project Health Matrix' },
          { title: 'Core Decision Memory' },
          { title: 'Command Shortcuts' },
        ]),
      }),
      war: Object.freeze({
        label: 'Strategy Room',
        subtitle: 'Dispatcher intake and commander spec/PR slicing hub',
        cards: Object.freeze([
          { title: 'Strategy Room Metrics' },
          { title: 'Stage Pipeline Load' },
          { title: 'Dispatch & Planning Tasks' },
          { title: 'Dispatcher Intake', placeholder: 'Enter a new request for dispatcher triage...' },
          { title: 'Commander Spec Dispatch', placeholder: 'Enter spec or PR slicing item for commander...' },
          { title: 'Architecture & Delivery Decisions' },
          { title: 'Quick Actions' },
        ]),
      }),
      review: Object.freeze({
        label: 'Review & Design',
        subtitle: 'Code review, QA verification, and design quality gate',
        cards: Object.freeze([
          { title: 'Review Quality Metrics' },
          { title: 'Task Priority Breakdown' },
          { title: 'Pending Review & QA' },
          { title: 'Test & Review Rules' },
          { title: 'Review & Rework Stream' },
          { title: 'Quick Actions' },
        ]),
      }),
      sre: Object.freeze({
        label: 'SRE Glass Room',
        subtitle: 'Continuous delivery, system health, and incident alerts',
        cards: Object.freeze([
          { title: 'Ops & Delivery Metrics' },
          { title: 'Project Deploy Matrix' },
          { title: 'Project Load Distribution' },
          { title: 'Delivery & Alert Tasks' },
          { title: 'Live Delivery & Handoff Stream' },
          { title: 'Create Ops / Delivery Task', placeholder: 'Enter ops check or deployment item...' },
          { title: 'Quick Actions' },
        ]),
      }),
      pod: Object.freeze({
        label: 'Project Pod',
        subtitle: 'Open-plan engineering workstation with live counters',
        cards: Object.freeze([
          { title: 'Pod Live Load' },
          { title: 'Project Tasks' },
          { title: 'Project Handoff Log' },
          { title: 'Quick Dispatch to Project', placeholder: 'Enter dev task title to dispatch courier...' },
          { title: 'Quick Actions' },
        ]),
      }),
      lounge: Object.freeze({
        label: 'TV Lounge',
        subtitle: 'Coffee bar, cinema wall, and dispatch desk',
        cards: Object.freeze([
          { title: 'Atrium Status' },
          { title: 'Latest Company Activity' },
          { title: 'Atrium Shortcuts' },
        ]),
      }),
      balcony: Object.freeze({
        label: 'Balcony',
        subtitle: 'Skyline terrace and inspiration deck',
        cards: Object.freeze([
          { title: 'Balcony Overview' },
          { title: 'Quick Actions' },
        ]),
      }),
    }),
  }),
  'creative-studio': Object.freeze({
    name: 'Content & Media Studio',
    description: 'Warm workshop for content teams, scripts, and visual production: planning, creator desks, editorial review, and publishing.',
    counter_labels: Object.freeze(['Making', 'Sched', 'Revise']),
    rooms: Object.freeze({
      boss: Object.freeze({
        label: 'Editor Control',
        subtitle: 'Editorial direction, approvals, and channel cadence',
        cards: Object.freeze([
          { title: 'Studio Production Overview' },
          { title: 'Channel / Series Health' },
          { title: 'Brand & Content Guidelines' },
          { title: 'Editor Shortcuts' },
        ]),
      }),
      war: Object.freeze({
        label: 'Editorial Room',
        subtitle: 'Topic ideation, script outlines, and release cadence',
        cards: Object.freeze([
          { title: 'Editorial Cadence' },
          { title: 'Production Stage Split' },
          { title: 'Topic & Style Decisions' },
          { title: 'Planning & Pitch Queue' },
          { title: 'Pitch New Topic', placeholder: 'Enter new concept, script, or feature title...' },
          { title: 'Quick Actions' },
        ]),
      }),
      review: Object.freeze({
        label: 'Editorial Review',
        subtitle: 'Thumbnails, copy polish, and final cut approval',
        cards: Object.freeze([
          { title: 'Review Progress' },
          { title: 'Draft Urgency Split' },
          { title: 'Pending Editorial Review' },
          { title: 'Design & Editorial Rules' },
          { title: 'Review & Revision Stream' },
          { title: 'Quick Actions' },
        ]),
      }),
      sre: Object.freeze({
        label: 'Publish Control',
        subtitle: 'Multi-platform scheduling, archival, and release monitoring',
        cards: Object.freeze([
          { title: 'Publish Control Metrics' },
          { title: 'Series Release Matrix' },
          { title: 'Channel Capacity Load' },
          { title: 'Recent Publish & Handoff Stream' },
          { title: 'Add Release Task', placeholder: 'Enter asset or scheduled publish item...' },
          { title: 'Quick Actions' },
        ]),
      }),
      pod: Object.freeze({
        label: 'Creator Desk',
        subtitle: 'Editing, writing, and visual production pods',
        cards: Object.freeze([
          { title: 'Creator Desk Load' },
          { title: 'Active & Scheduled Items' },
          { title: 'Draft Handoff Log' },
          { title: 'Dispatch Creative Task', placeholder: 'Enter script, edit, or thumbnail task...' },
          { title: 'Quick Actions' },
        ]),
      }),
      lounge: Object.freeze({
        label: 'Creative Lounge',
        subtitle: 'Coffee corner, screening wall, and hangout zone',
        cards: Object.freeze([
          { title: 'Lounge Activity' },
          { title: 'Live Studio Feed' },
          { title: 'Lounge Shortcuts' },
        ]),
      }),
      balcony: Object.freeze({
        label: 'Balcony',
        subtitle: 'City skyline terrace and brainstorming deck',
        cards: Object.freeze([
          { title: 'Balcony Overview' },
          { title: 'Quick Actions' },
        ]),
      }),
    }),
  }),
  'ops-command': Object.freeze({
    name: 'Operations & Support Command',
    description: 'Real-time command floor for ops, ticket routing, QA audits, and SLA dispatch.',
    counter_labels: Object.freeze(['Active', 'Queue', 'Escal']),
    rooms: Object.freeze({
      boss: Object.freeze({
        label: 'Ops Control',
        subtitle: 'Cross-line SLA monitoring, escalations, and executive decisions',
        cards: Object.freeze([
          { title: 'Operations Overview' },
          { title: 'Service Line Health Matrix' },
          { title: 'Ops SOP & Decision Rules' },
          { title: 'Ops Shortcuts' },
        ]),
      }),
      war: Object.freeze({
        label: 'Ops War Room',
        subtitle: 'Cross-team dispatch, incident triage, and allocation',
        cards: Object.freeze([
          { title: 'Live Ops Metrics' },
          { title: 'Service Line SLA Matrix' },
          { title: 'Ticket Stage Load' },
          { title: 'Ops & Escalation Decisions' },
          { title: 'Dispatch Ops Ticket', placeholder: 'Enter incident report or ops dispatch item...' },
          { title: 'Quick Actions' },
        ]),
      }),
      review: Object.freeze({
        label: 'QA Audit Room',
        subtitle: 'Service quality sampling, compliance checks, and follow-ups',
        cards: Object.freeze([
          { title: 'QA Audit Metrics' },
          { title: 'Case Priority Breakdown' },
          { title: 'Pending Audit & Review' },
          { title: 'Compliance & QA Rules' },
          { title: 'Audit & Rework Log' },
          { title: 'Quick Actions' },
        ]),
      }),
      sre: Object.freeze({
        label: 'SLA Dispatch Hub',
        subtitle: 'SLA monitoring, queue depth, and escalation control',
        cards: Object.freeze([
          { title: 'Live SLA Levels' },
          { title: 'Line SLA & Incident Matrix' },
          { title: 'Service Line Queue Depth' },
          { title: 'Escalations & Urgent Tickets' },
          { title: 'Live Dispatch & Closure Stream' },
          { title: 'Create Urgent SLA Dispatch', placeholder: 'Enter high-priority SLA item...' },
          { title: 'Quick Actions' },
        ]),
      }),
      pod: Object.freeze({
        label: 'Service Desk',
        subtitle: 'Frontline business and customer ticket workspace',
        cards: Object.freeze([
          { title: 'Service Line Load' },
          { title: 'Active & Queued Tickets' },
          { title: 'Ticket Handoff Log' },
          { title: 'Dispatch to Service Line', placeholder: 'Enter ticket or account follow-up...' },
          { title: 'Quick Actions' },
        ]),
      }),
      lounge: Object.freeze({
        label: 'Coffee Lounge',
        subtitle: 'Shift-break coffee bar and live wallboard',
        cards: Object.freeze([
          { title: 'Lounge Overview' },
          { title: 'Latest Command Activity' },
          { title: 'Atrium Shortcuts' },
        ]),
      }),
      balcony: Object.freeze({
        label: 'Balcony',
        subtitle: 'Skyline shift-break terrace',
        cards: Object.freeze([
          { title: 'Balcony Overview' },
          { title: 'Quick Actions' },
        ]),
      }),
    }),
  }),
});

const _localizedPackCache = new WeakMap();

export function localizeBuiltinOfficePack(pack) {
  const lang = getLang();
  if (!pack || typeof pack !== 'object' || pack.builtin !== true || lang !== 'en') {
    return pack;
  }
  const byLang = _localizedPackCache.get(pack);
  if (byLang && byLang[lang]) return byLang[lang];
  const en = BUILTIN_PACKS_EN[pack.id];
  if (!en) return pack;
  const localizedRooms = {};
  const srcRooms = pack.rooms && typeof pack.rooms === 'object' ? pack.rooms : {};
  for (const [rk, rv] of Object.entries(srcRooms)) {
    const enRoom = en.rooms && en.rooms[rk];
    if (!enRoom || !rv || typeof rv !== 'object') {
      localizedRooms[rk] = rv;
      continue;
    }
    const cards = Array.isArray(rv.cards)
      ? rv.cards.map((card, idx) => {
        const enCard = Array.isArray(enRoom.cards) ? enRoom.cards[idx] : null;
        if (!enCard || !card || typeof card !== 'object') return card;
        const patched = { ...card };
        if (enCard.title) patched.title = enCard.title;
        if (enCard.placeholder && typeof card.placeholder === 'string') patched.placeholder = enCard.placeholder;
        return patched;
      })
      : [];
    localizedRooms[rk] = {
      ...rv,
      label: enRoom.label || rv.label,
      subtitle: enRoom.subtitle || rv.subtitle,
      cards,
    };
  }
  const localized = {
    ...pack,
    name: en.name || pack.name,
    description: en.description || pack.description,
    counter_labels: en.counter_labels || pack.counter_labels,
    rooms: localizedRooms,
  };
  if (byLang) byLang[lang] = localized;
  else _localizedPackCache.set(pack, { [lang]: localized });
  return localized;
}

function normalizeHexColor(val, fallback = '#38bdf8') {
  if (typeof val === 'string' && HEX_COLOR_RE.test(val.trim())) {
    return val.trim().toLowerCase();
  }
  return fallback;
}

function hexToRgb(hex) {
  const c = normalizeHexColor(hex);
  return {
    r: parseInt(c.slice(1, 3), 16),
    g: parseInt(c.slice(3, 5), 16),
    b: parseInt(c.slice(5, 7), 16),
  };
}

function safePackAssetUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/api/office/pack-asset/')) return '';
  if (trimmed.includes('..') || trimmed.includes('\\') || /[\x00-\x1f]/.test(trimmed)) return '';
  return trimmed;
}

function sanitizePack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
  if (!PACK_ID_RE.test(id)) return null;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 48) : id;
  const description = typeof raw.description === 'string' ? raw.description.trim().slice(0, 180) : '';
  const themeAccent = normalizeHexColor(raw.theme_accent, '#38bdf8');
  const rawLabels = Array.isArray(raw.counter_labels) && raw.counter_labels.length === 3
    ? raw.counter_labels
    : DEFAULT_PACK.counter_labels;
  const counterLabels = rawLabels.map((lbl, idx) => {
    const s = typeof lbl === 'string' ? lbl.trim().slice(0, 8) : '';
    return s || DEFAULT_PACK.counter_labels[idx];
  });
  const zoneTints = {};
  if (raw.zone_tints && typeof raw.zone_tints === 'object') {
    for (const [k, v] of Object.entries(raw.zone_tints)) {
      if (typeof v === 'string' && (HEX_COLOR_RE.test(v.trim()) || RGBA_COLOR_RE.test(v.trim()))) {
        zoneTints[k] = v.trim();
      }
    }
  }
  const rooms = {};
  if (raw.rooms && typeof raw.rooms === 'object') {
    for (const [rk, rv] of Object.entries(raw.rooms)) {
      if (!rv || typeof rv !== 'object') continue;
      rooms[rk] = {
        label: typeof rv.label === 'string' ? rv.label.trim().slice(0, 32) : '',
        role: typeof rv.role === 'string' ? rv.role.trim().slice(0, 24) : '',
        subtitle: typeof rv.subtitle === 'string' ? rv.subtitle.trim().slice(0, 80) : '',
        accent: rv.accent ? normalizeHexColor(rv.accent, themeAccent) : '',
        cards: Array.isArray(rv.cards) ? rv.cards.filter((c) => c && typeof c === 'object') : [],
      };
    }
  }
  return {
    version: 1,
    id,
    name,
    description,
    builtin: Boolean(raw.builtin),
    theme_accent: themeAccent,
    counter_labels: counterLabels,
    zone_tints: zoneTints,
    background_night_url: safePackAssetUrl(raw.background_night_url),
    background_day_url: safePackAssetUrl(raw.background_day_url),
    rooms,
  };
}

export function mergeOfficePacks(remotePacks = null) {
  const byId = new Map();
  for (const bp of BUILTIN_OFFICE_PACKS) {
    byId.set(bp.id, bp);
  }
  const incoming = Array.isArray(remotePacks)
    ? remotePacks
    : (remotePacks && Array.isArray(remotePacks.packs) ? remotePacks.packs : []);
  for (const item of incoming) {
    const clean = sanitizePack(item);
    if (!clean) continue;
    if (byId.has(clean.id) && byId.get(clean.id).builtin) {
      // Built-in packs can receive backend updates if identical id is marked builtin
      if (clean.builtin) byId.set(clean.id, clean);
      continue;
    }
    byId.set(clean.id, clean);
  }
  return Array.from(byId.values());
}

export function getActivePack(packs = BUILTIN_OFFICE_PACKS, prefs = null, floorIndex = 0) {
  const list = Array.isArray(packs) && packs.length > 0 ? packs : BUILTIN_OFFICE_PACKS;
  const fKey = String(Math.max(0, Math.floor(Number(floorIndex) || 0)));
  const floorOverride = prefs && prefs.floor_packs && typeof prefs.floor_packs === 'object'
    ? String(prefs.floor_packs[fKey] || '').trim().toLowerCase()
    : '';
  const globalType = prefs && typeof prefs.office_type === 'string'
    ? prefs.office_type.trim().toLowerCase()
    : '';
  const desired = floorOverride || globalType || DEFAULT_OFFICE_PACK_ID;
  return list.find((p) => p && p.id === desired)
    || list.find((p) => p && p.id === DEFAULT_OFFICE_PACK_ID)
    || DEFAULT_PACK;
}

export function resolveRoomPackKey(room) {
  if (!room || typeof room !== 'object') return 'pod';
  if (room.kind === 'boss' || room.roomId === 'boss' || room.id === 'boss') return 'boss';
  if (room.kind === 'lounge' || room.roomId === 'lounge' || room.id === 'lounge') return 'lounge';
  if (room.kind === 'balcony' || room.roomId === 'balcony' || room.id === 'balcony') return 'balcony';
  if (room.kind === 'project') return 'pod';
  if (room.wing === 'top_left' || room.roomType === 'exec_suite' || room.stageKey === 'spec') return 'war';
  if (room.wing === 'top_right' || room.roomType === 'review_gallery' || room.stageKey === 'review') return 'review';
  if (room.kind === 'terminal' || room.wing === 'bottom_right' || room.roomType === 'publish_gate') return 'sre';
  return 'pod';
}

export function getRoomPackMeta(pack, room) {
  const active = localizeBuiltinOfficePack(pack && typeof pack === 'object' ? pack : DEFAULT_PACK);
  const key = resolveRoomPackKey(room);
  const aliases = key === 'war'
    ? ['war', 'commander']
    : key === 'pod'
      ? ['pod', 'dev']
      : [key];

  let entry = null;
  if (active.rooms && typeof active.rooms === 'object') {
    for (const k of aliases) {
      if (active.rooms[k] && typeof active.rooms[k] === 'object') {
        entry = active.rooms[k];
        break;
      }
    }
  }
  const fallbackPack = localizeBuiltinOfficePack(DEFAULT_PACK);
  const fallbackEntry = fallbackPack.rooms[key] || fallbackPack.rooms.pod;
  const label = (entry && entry.label) || (fallbackEntry && fallbackEntry.label) || (room && room.label) || key;
  const role = (entry && entry.role) || (fallbackEntry && fallbackEntry.role) || 'dev';
  const subtitle = (entry && entry.subtitle) || (fallbackEntry && fallbackEntry.subtitle) || '';
  const accent = normalizeHexColor((entry && entry.accent) || active.theme_accent, DEFAULT_PACK.theme_accent);
  const cards = entry && Array.isArray(entry.cards) && entry.cards.length > 0
    ? entry.cards
    : (fallbackEntry && Array.isArray(fallbackEntry.cards) ? fallbackEntry.cards : []);
  const zoneTint = (active.zone_tints && (active.zone_tints[key] || (key === 'war' && active.zone_tints.commander))) || '';

  return {
    key,
    role,
    label,
    subtitle,
    accent,
    zoneTint,
    cards,
  };
}

export function getCounterLabels(pack) {
  const active = pack && typeof pack === 'object' ? localizeBuiltinOfficePack(pack) : localizeBuiltinOfficePack(DEFAULT_PACK);
  const fallbackLabels = localizeBuiltinOfficePack(DEFAULT_PACK).counter_labels;
  const raw = active && Array.isArray(active.counter_labels) && active.counter_labels.length === 3
    ? active.counter_labels
    : fallbackLabels;
  return [
    String(raw[0] || fallbackLabels[0]).slice(0, 8),
    String(raw[1] || fallbackLabels[1]).slice(0, 8),
    String(raw[2] || fallbackLabels[2]).slice(0, 8),
  ];
}

export function getPackAccentPalette(pack) {
  const active = pack && typeof pack === 'object' ? pack : DEFAULT_PACK;
  const accent = normalizeHexColor(active.theme_accent, DEFAULT_PACK.theme_accent);
  const { r, g, b } = hexToRgb(accent);
  return {
    accent,
    glow: `rgba(${r}, ${g}, ${b}, 0.28)`,
    border: `rgba(${r}, ${g}, ${b}, 0.62)`,
    softBg: `rgba(${r}, ${g}, ${b}, 0.14)`,
    zoneTints: active.zone_tints && typeof active.zone_tints === 'object' ? { ...active.zone_tints } : {},
  };
}
