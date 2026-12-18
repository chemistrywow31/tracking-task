# 需求群組化與任務追蹤指標（Requirement Groups & Tracking Metrics）架構評估與規格書

> **執行摘要**
> 1. **核心病灶**：現行面板以單顆 `task` 為唯一顯示單位，預設將全庫 934 筆任務（含 657 筆已結案、占 70.3%）攤平堆入 P0–P3 優先度泳道，單一 `P2 一般` 泳道即塞滿 740 張卡片，同時每張卡片曝光 4 顆路由／平行標籤（造成超過 3,700 顆「未設定」噪音）與執行層欄位；`GET /api/tasks` 每請求觸發超過 11,000 次 SQLite N+1 查詢；Dashboard 也缺少開立／開工／實際執行／排隊／停滯／瓶頸與返工輪次等追蹤指標。
> 2. **嚴格加法資料模型（遷移 `006_req_groups`）**：採三張純加法側表——`req_group`（原始需求群組：精煉需求、原始原話、整體拆刀基準）、`req_group_task`（任務歸屬、拆刀理由、`pr_order`、角色）與 `task_metrics`（任務開立／開工／結案時間、累計執行與受阻時長、停留與停滯時間、派工／審查／交接輪次與執行 harness），**對既有 `task` 表零修改**；編號採 `006_req_groups` 以完全避開規劃中 `005_mechanism_v2` 的編號與 `task` 表重建衝突。
> 3. **100% 無痛升級**：沿用 `track migrate` 預檢→自動備份（`tasks.pre-006-*`）→單交易套用→`PRAGMA foreign_key_check` 驗證流程；既有 934 筆任務零改寫、零遺失，所有既有 `track` 指令在不帶群組參數時完全照舊運作。
> 4. **934 筆歷史任務無痛收斂與事件回推**：
>    - 面板分三層收斂：(1) 活躍正式群組、(2) 預設折疊的「未歸組的未結任務」（支援非破壞性唯讀 `dep`＋前綴推斷分群）、(3) 預設隱藏的 657 筆已結案冷資料（群組內已合併 PR 仍計入群組進度與短 SHA）。
>    - 歷史指標透過 `track metrics backfill` 由既有 `event`（5,354 筆）／`milestone`／`model_claim` 確定性回推；**缺資料一律誠實標記 `null`（未知），絕不拿 `task.baseline` 或 `last_at` 造假**。
> 5. **Group-First 面板與三層漸進式指標揭露**：主視圖預設呈現精簡群組卡（進度條、精煉摘要、整體拆刀基準、一鍵展開「原話」、最多 2 個關鍵時長／瓶頸 PR 標示），展開後顯示有序 PR 與「為什麼拆這顆」理由及單一當下關鍵時長，完整時間軸與時長分解收納於右側抽屜「詳情」分頁，兼顧高密度決策資訊與版面清爽。
> 6. **四階段小 PR 拆刀**：拆為 **PR-1A1**（Additive Schema + Migration + Group CLI）、**PR-1A2**（Metrics Engine + Event Backfill + Transition Hooks）、**PR-1B**（O(1) Group Tree & Metrics API + Legacy Compat + SSE）、**PR-1C**（Group-First Panel UI & Progressive Metrics），皆 ≤ 350 非測試行；**PR-1A1 無阻塞可立即派工**，僅 3 項不擋 PR-1A1 的小取捨待擁有者確認（皆附建議預設值）。

- **基準基線**：本機 `main` (`f19e556`)，已套用遷移 `001_ui_controls`、`002_model_routing`、`003_task_parallel`、`004_projects_ui`
- **適用範圍**：`tracking-task` (`tt`) SQLite schema、CLI、事件指標引擎、本機 Web UI 後端與前端
- **公開規範**：本文件所有命名、範例與查詢契約皆遵守開源公開準則，不含私密路徑、內部專案代號或個資

---

## 1. 現況診斷（為什麼面板讀起來混亂）

本節盤點現行程式碼（`src/tt/schema.sql`、`src/tt/migrations/001`–`004`、`src/tt/cli.py`、`src/tt/ui/store.py`、`src/tt/ui/dashboard.py`、`src/tt/ui/server.py`、`src/tt/ui/static/app.js`、`dashboard.js`、`router.js`、`app.css`），並輔以對現行正式資料庫（唯讀匿名統計快照：總計 **934 筆任務**，跨 **10 個專案**，其中 **277 筆未結**、**657 筆已結案**；**5,354 筆事件紀錄**）的結構分析，歸納五大結構性根因。

### 1.1 列表、看板與總覽如何把 900+ 筆任務攤平

| 視圖 | 現行資料來源與渲染邏輯 | 實際造成的閱讀障礙（以 934 筆規模量化） |
|---|---|---|
| **任務列表（List）** | `GET /api/tasks`（`src/tt/ui/store.py:103-107, 189-205`）一次查出全表 `task`，**無 `state != 'closed'` 過濾**。前端 `app.js:8` 預設 `filters = {project:[], state:[], priority:[], search:'', view:'list'}`，在 `app.js:63-87` 依 `priority`（P0–P3）分四條泳道直接全量繪製。 | **657 筆已結案任務（70.3%）預設全部攤在畫面上**。實測優先度分布為 `P0: 0`、`P1: 30`（未結 4）、`P2: 740`（未結 167）、`P3: 164`（未結 106）——單一 `P2 一般` 泳道直接堆疊 **740 張扁平卡片**；即使從總覽鑽取未結案（`closed=0`），仍面對 **277 張無階層卡片**，完全看不出哪些 PR 屬於同一個原始需求。 |
| **優先度看板（Board）** | 與列表共用 `draw()`（`app.js:44, 63-87`），僅將 CSS 切換為 4 欄網格（`.board`，`app.css:1`）。 | `P2` 單欄高度極度膨脹，跨欄無法呈現「需求 → PR」的父子收斂或拆刀脈絡。 |
| **總覽（Dashboard）** | `src/tt/ui/dashboard.py:220-341` 與 `dashboard.js:167-265` 聚合 5 個 KPI、專案健康度矩陣（按專案統計）與「需要關注」清單（上限 20 筆、逐顆 task 列出）。 | 專案矩陣只到「專案」粒度，關注清單只到「單顆 task」粒度；兩者之間缺少「需求」層級，且無法看到排隊等待、累計實際執行、受阻佔比、返工次數或當前瓶頸 PR。 |
| **草稿（Drafts）** | `app.js:1000` 以 `t.state === 'draft'` 過濾扁平清單。 | 實測庫中 `state = 'draft'` 僅 1 筆、`task_draft` 為 **0 筆**，幾乎為空頁。 |

### 1.2 單張卡片的 UI 雜訊過度曝光

在 `src/tt/ui/static/app.js:66-85` 與 `chips(t)`（`app.js:248-273`）中，**每一筆任務列（包含 657 筆已結案）** 都會無條件渲染以下 6 欄（且 `app.css:1` 強制 `.task.list { min-width: 960px }` 觸發窄螢幕橫向捲動）：

1. **86px 單寬拖曳把手 `⠿ <task_id>`（`app.js:69`）**：實庫 ID 長度介於 8–48 字元，強佔最左側第一視覺焦點卻對閱讀需求毫無幫助。
2. **標題＋執行器元資料（`app.js:71`）**：標題平均 44.3 字（最長 120 字），下方緊貼 `<project> <driver> / <term>`；但絕大多數未派工與全部 657 筆已結案任務的 `term` 都是 `—`，`driver` 也全都重複相同值。
3. **4 顆路由／平行 chip（`app.js:248-273`）**：每張卡固定繪出「規格」「開發」「交付」三段模型與「並行／序列」標籤。實測庫中 `task_model` 為 **0 筆**，導致畫面一次平白出現超過 **3,700 顆「未設定」虛線標籤**，嚴重稀釋真正需要閱讀的資訊。
4. **狀態＋等待條件＋時間戳（`app.js:72-74`）**：對沒有依賴的任務顯示 `等待 —`，已結案任務也仍重複繪製。
5. **`next_action` 純文字欄（`app.js:75`）**：混雜系統佔位詞與人工核對備註，無法區分「這顆 PR 為什麼被拆出來」與「現在卡在哪」。
6. **每列常駐優先度 `<select>` 與「暫停／恢復」按鈕（`app.js:76-83`）**：連 657 筆已結案任務都掛著可點擊的優先度選單與暫停按鈕。

### 1.3 既有結構與時間追蹤欄位的缺口分析

| 既有表／欄位／設定 | 所在位置 | 實庫覆蓋現況（934 筆） | 設計用途 | 作為「需求群組與追蹤指標」的結構性缺口 |
|---|---|---|---|---|
| `task_draft` | `src/tt/migrations/001_ui_controls.sql:6-16` | **0 筆** | UI 新增草稿的 Markdown 編輯與交稿（`DRAFT_READY`） | `track add`（`cli.py:2181-2218`）從不寫入；為 1:1 綁定單顆 task 的自由文字，無法表達 1 需求 → N 顆 PR，也無法結構化查詢拆刀基準。 |
| `original_heading` | `src/tt/ui/store.py:17` | 僅為設定鍵（預設 `'需求原文'`） | 決定 `task_draft` 範本第 6 個 Markdown 標題 | 沒有獨立資料欄位，不存在於 `task` 或任何 API 列表回傳中；CLI 建單完全不會使用。 |
| `dep` | `src/tt/schema.sql:21-24` | 137 條邊、175 筆任務（39 個連通分量；僅 **33 筆未結任務**涉入，占未結 11.9%；另有 5 條跨專案邊） | 任務間的執行前置相依（`MERGED` 126、`SPEC-READY` 7、`DONE` 3、`READY-LOCAL` 1） | 只表達先後鎖定關係，無法涵蓋同一需求下彼此獨立可並行的 PR（244 筆未結無任何 `dep`），亦無原話、精煉規格或拆刀理由。 |
| `source_ref` | `src/tt/schema.sql:13-16` | 377 筆、195 筆任務、82 個來源檔（僅 **2 筆未結任務**） | 既有文件匯入的檔案指紋追蹤（`import_existing.py:101-103`） | 偏向舊清單匯入對帳，未涵蓋線上直接透過 CLI 開立的新任務，不含需求摘要與拆刀理由。 |
| `handoff_ref` | `src/tt/schema.sql:7` | **4 筆**非空 | 執行中 `SAVED` 狀態的終端交接 Markdown 路徑 | 屬單次執行的續作交接檔，與原始需求或 PR 切分無關。 |
| `milestone` | `src/tt/schema.sql:17-20` | `MERGED` 331、`SPEC-READY` 6、`PLAN-READY` 6、`DONE` 4、`READY-LOCAL` 1 | 記錄里程碑與驗證過的 commit SHA（`evidence`） | 資料已存在，但 `GET /api/tasks`（`store.py:103-107`）完全沒撈取，面板列表看不到任何合併 SHA。 |
| `task.last_at` / `task.baseline` | `src/tt/schema.sql:7-8`、`cli.py:856` | 934 筆非空 | `last_at` 為最近一次動作時間；`baseline` 為「本輪派工基準時間」 | **無法取代 `created_at`／`started_at`／`closed_at`**：實庫檢查顯示 **411 筆任務的 `baseline > min(event.happened_at)`**（因 `cli.py:856` 每次 `dispatch` 都會覆寫 `baseline = now`），且 `last_at` 在結案或核對時會更新，既不是開立時間也不是真實執行時長。 |
| `dashboard.py` 現行吞吐指標 | `src/tt/ui/dashboard.py:258-279` | 僅兩個全域平均值 | `avg_open_dwell_sec = avg(now - last_at)`、`avg_lead_sec = avg(last_at - min(event.happened_at))` | 把「任何最後動作」當作狀態停留、把「首事件→最後動作」粗估為交付時長；**完全缺少** `queue_sec`（排隊等待）、`active_run_sec`（純執行時長，剔除受阻／等待／暫停）、`blocked_ratio`、`stale_sec`、`dispatch_count`、`review_rounds`、`handoff_count`、`harness` 與群組層級瓶頸標示。 |

### 1.4 附帶效能與鎖爭用隱患（設計新 API 時必須根治）

檢視 `src/tt/ui/store.py:197-202` 發現：`GET /api/tasks` 在 Python 迴圈中對每一筆任務呼叫 `routes()`（7 次 SQL）、`parallel_effective()`（多段查詢）與 `route_fallback()`（3 次 SQL）。在 934 筆資料下，**單次 `GET /api/tasks` 會執行超過 11,000 次 SQLite 查詢**。現行資料庫為 `journal_mode=delete` 且 UI 讀取逾時僅 `0.25s`（`store.py:97`），長時間持有讀取交易會顯著提高與 CLI 寫入碰撞而回傳 `503 busy` 的機率。

因此，本規格新增的群組樹與追蹤指標端點 `GET /api/groups` 強制要求採 **O(1) 固定次數批次 SQL 查詢**（讀取 `req_group`、`req_group_task`、`task_metrics` 等批次結果），嚴禁逐筆 N+1 查詢。

---

## 2. 資料模型設計（嚴格加法遷移、100% 無痛升級）

### 2.1 架構決策：純側表設計（`req_group` + `req_group_task` + `task_metrics`）vs 修改 `task` 表

針對「需求群組歸屬＋拆刀理由＋任務時間與品質追蹤指標」的儲存方式，評估兩種方案：

| 評估面向 | 方案 A（推薦）：三張側表 `req_group` + `req_group_task` + `task_metrics` | 方案 B：`req_group` + `ALTER TABLE task ADD COLUMN ...`（逾 12 個新欄） |
|---|---|---|
| **對既有 `task` 表影響** | **零修改**（`task` DDL 與 934 筆既有列 0 byte 改寫） | 大幅膨脹 `task` 表欄位（從 27 欄增至 40+ 欄） |
| **與既有遷移慣例一致** | 完全一致：`003_task_parallel`（5 張側表）與 `004_projects_ui`（1 張側表）均嚴守不改 `task` DDL（參見 `tests/ui/test_projects_004.py:44-45`） | 打破 `003`/`004` 的側表隔離原則 |
| **與規劃中 `005_mechanism_v2` 的相容性** | **100% 無衝突**。`005` 將重建 `task` 表以擴充 `state CHECK`；側表透過 `REFERENCES task(id)` 在重建後零損保留 | **高風險**：若 `006` 先裝於 `005`，`005` 重建 `task` 若複製舊欄位清單會直接遺失所有新增欄位 |
| **舊版程式碼／測試相容** | `SELECT * FROM task` 欄位與既有 `cli.py:show`、`import_existing.py`、`tests/core/*` 100% 相同 | 改變 `SELECT * FROM task` 回傳鍵數，可能破壞既有快照測試 |
| **效能與查詢清晰度** | `task_id PRIMARY KEY` 確保 1:1 映射與 O(1) `LEFT JOIN`；`task_metrics` 專責高頻時間區間記帳，不干擾 `task` 主表鎖與 `rev`；API/CLI 仍扁平暴露 `group_id`、`split_rationale`、`pr_order`、`metrics` | 每次更新 `last_progress_at` 或累加區間時長都得改寫整筆 `task` 列 |
| **與 `migrate.py:missing()` 相容** | 僅含 `CREATE TABLE` 與 `CREATE INDEX`，100% 原生相容 `src/tt/migrate.py:51` | 需驗證大量 `ALTER TABLE` 語法簽章 |

**架構結論**：採用 **方案 A（三張純加法側表）**。所有新能力封裝於同一支遷移 `006_req_groups.sql`，對 `task` 表零修改、對 `005_mechanism_v2` 零衝突、對既有 934 筆資料零改寫。

### 2.2 遷移編號與觸發方式：`006_req_groups`

- **為何編號為 `006` 而非 `005`**：`005` 編號段保留給獨立選用遷移與 `tasks.pre-005-*` 備份前綴。`schema_migration` 表主鍵為 `name TEXT PRIMARY KEY`（`src/tt/migrate.py:17, 85`），支援獨立 opt-in 遷移以任意順序安裝（實庫中 `003` 與 `004` 即彼此獨立）。採用 **`006_req_groups`** 可讓需求群組與追蹤指標**獨立先行上線**，與 `005` 互不干擾。
- **安裝方式（opt-in）**：新增 `track migrate --req-groups`（沿用 `--task-parallel` 與 `--projects-ui` 模式）。
- **裸 `track migrate` 不變**：`MIGRATIONS()` 與 `core_names()`（`src/tt/migrate.py:18, 96-99`）維持 `001_ui_controls`＋`002_model_routing`，既有 `tests/ui/test_migrate*.py` 全數零修改通過。

### 2.3 完整 DDL（`src/tt/migrations/006_req_groups.sql`）

> 嚴格僅使用 `CREATE TABLE` 與 `CREATE INDEX`（不含 `TRIGGER` 或 `ALTER TABLE`），與 `src/tt/migrate.py:30-56` 的 `missing()` 檢查器 100% 原生相容。
> 注意：`req_group.project` **不設 `REFERENCES project(id)`**，因 `004_projects_ui` 的 `project` 表為選用且實庫為 0 筆。

```sql
CREATE TABLE req_group (
  id TEXT PRIMARY KEY NOT NULL CHECK(length(id) BETWEEN 1 AND 64),
  project TEXT NOT NULL CHECK(length(project) BETWEEN 1 AND 64),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 120),
  refined_spec TEXT NOT NULL DEFAULT '' CHECK(length(refined_spec) <= 32768),
  original_quote TEXT NOT NULL DEFAULT '' CHECK(length(original_quote) <= 32768),
  split_criteria TEXT NOT NULL DEFAULT '' CHECK(length(split_criteria) <= 8192),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('draft','active','done','archived')),
  priority INTEGER NOT NULL DEFAULT 2 CHECK(typeof(priority)='integer' AND priority BETWEEN 0 AND 3),
  sort_key REAL NOT NULL DEFAULT 0,
  source_channel TEXT CHECK(source_channel IS NULL OR length(source_channel) BETWEEN 1 AND 64),
  rev INTEGER NOT NULL DEFAULT 1 CHECK(typeof(rev)='integer' AND rev >= 1),
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  updated_at INTEGER NOT NULL CHECK(updated_at >= 0)
);
CREATE TABLE req_group_task (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES task(id),
  group_id TEXT NOT NULL REFERENCES req_group(id),
  split_rationale TEXT NOT NULL DEFAULT '' CHECK(length(split_rationale) <= 1024),
  pr_order INTEGER NOT NULL DEFAULT 0 CHECK(typeof(pr_order)='integer' AND pr_order >= 0),
  role TEXT CHECK(role IS NULL OR role IN ('spec','impl','test','docs','ops','review','chore')),
  attached_at INTEGER NOT NULL CHECK(attached_at >= 0),
  updated_at INTEGER NOT NULL CHECK(updated_at >= 0)
);
CREATE TABLE task_metrics (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES task(id),
  created_at INTEGER CHECK(created_at IS NULL OR created_at >= 0),
  created_at_source TEXT NOT NULL DEFAULT 'unknown' CHECK(created_at_source IN ('exact','first_event','unknown')),
  started_at INTEGER CHECK(started_at IS NULL OR started_at >= 0),
  closed_at INTEGER CHECK(closed_at IS NULL OR closed_at >= 0),
  state_entered_at INTEGER CHECK(state_entered_at IS NULL OR state_entered_at >= 0),
  last_progress_at INTEGER CHECK(last_progress_at IS NULL OR last_progress_at >= 0),
  active_run_sec INTEGER CHECK(active_run_sec IS NULL OR active_run_sec >= 0),
  active_segment_since INTEGER CHECK(active_segment_since IS NULL OR active_segment_since >= 0),
  blocked_sec INTEGER CHECK(blocked_sec IS NULL OR blocked_sec >= 0),
  blocked_segment_since INTEGER CHECK(blocked_segment_since IS NULL OR blocked_segment_since >= 0),
  dispatch_count INTEGER NOT NULL DEFAULT 0 CHECK(dispatch_count >= 0),
  review_rounds INTEGER NOT NULL DEFAULT 0 CHECK(review_rounds >= 0),
  handoff_count INTEGER NOT NULL DEFAULT 0 CHECK(handoff_count >= 0),
  last_harness TEXT CHECK(last_harness IS NULL OR length(last_harness) BETWEEN 1 AND 64),
  metrics_quality TEXT NOT NULL DEFAULT 'unknown' CHECK(metrics_quality IN ('exact','backfilled','partial','unknown')),
  updated_at INTEGER NOT NULL CHECK(updated_at >= 0)
);
CREATE INDEX req_group_order ON req_group(status, priority, sort_key, id);
CREATE INDEX req_group_project ON req_group(project, status, priority, id);
CREATE INDEX req_group_task_group ON req_group_task(group_id, pr_order, task_id);
CREATE INDEX task_metrics_started ON task_metrics(started_at);
CREATE INDEX task_metrics_closed ON task_metrics(closed_at);
```

### 2.4 需求群組欄位語意與驗證不變量

| 表／欄位 | 規則與語意 |
|---|---|
| `req_group.id` | 正則 `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`（禁止系統保留字 `all`, `none`, `null`, `new`, `api`, `static`, `undefined`, `ungrouped`, `legacy`, `inferred`），須通過 `store.scan()`。 |
| `req_group.project` | 同 `task.project`（`^[A-Za-z0-9_-]{1,64}$`），作為群組主專案。 |
| `req_group.title` | 1–120 字單行標題（禁控制字元 `Cc`/`Cf`/`Zl`/`Zp`），通過 `store.scan()`。 |
| `req_group.refined_spec` | 精煉後需求規格（Markdown，上限 32 KiB），換行正規化為 `\n` 並通過 `store.scan()`。 |
| `req_group.original_quote` | 使用者原始需求原話（上限 32 KiB），換行正規化為 `\n` 並通過 `store.scan()`；面板預設收合、一鍵展開。 |
| `req_group.split_criteria` | 整體拆刀判斷基準（上限 8 KiB），說明拆出各顆 PR 的邊界與順序原則，通過 `store.scan()`。 |
| `req_group.status` | `draft`（草擬拆刀中）、`active`（推進中，預設）、`done`（已完成）、`archived`（封存）。讀取 API 另回衍生旗標 `all_tasks_closed: bool`。 |
| `req_group.rev` | 樂觀鎖版本（群組修改或成員排序變更時遞增 1）。 |
| `req_group_task.split_rationale` | 單顆 PR／task 切出的具體理由與邊界（上限 1024 字，通過 `store.scan()`）。 |
| `req_group_task.pr_order` | 非負整數，決定群組內閱讀順序（未指定時自動取該群組 `coalesce(max(pr_order), 0) + 10`）。 |
| `req_group_task.role` | 選填 PR 角色：`spec`、`impl`、`test`、`docs`、`ops`、`review`、`chore`。 |
| **跨專案子任務規則** | 預設驗證 `task.project == group.project`，不符拒 `cross_project_denied`（exit 4 / HTTP 422）。針對真實跨 repo 需求（實庫已有 5 條跨專案 `dep` 邊），顯式帶 `--allow-cross-project` / `allow_cross_project: true` 即放行，UI 於該子列旁加註 `[<task.project>]` 徽章。 |

### 2.5 追蹤指標定義與即時增量記帳規則（`task_metrics`）

#### (A) 任務層級指標公式（所有讀取端共用單一定義）

設讀取時刻為 `now`（Unix 秒）：

| 指標鍵名 | 計算規則 | 邊界與缺失規則（絕不造假） |
|---|---|---|
| `created_at` | `task_metrics.created_at`（附 `created_at_source: exact\|first_event\|unknown`） | 缺資料為 `null` |
| `started_at` | `task_metrics.started_at`（首次進入 `claiming`/`running` 或首次執行回報） | 未開工或無紀錄為 `null` |
| `closed_at` | `task_metrics.closed_at`（僅當 `task.state == 'closed'`） | 未結案或無結案時間為 `null` |
| `queue_sec` | 若 `created_at` 與 `started_at` 皆非空且 `started_at >= created_at` → `started_at - created_at`（`queue_pending: false`）；若未結案且 `started_at IS NULL` 且 `created_at` 非空 → `max(0, now - created_at)`（`queue_pending: true`） | 其餘一律 `null` |
| `active_run_sec` | **只計 `running` / `claiming` 且 `paused = 0` 區間**，不計 `waiting`／`blocked`／`paused`／`saved`／`review`／`decision`／`draft`／`closed`。<br>讀取時計算：`base + (now - active_segment_since if active_segment_since is not None and state in ('claiming','running') and paused == 0 else 0)` | 若 `base IS NULL` 且 `active_segment_since IS NULL` → `null`（歷史無起訖對不造假） |
| `blocked_sec` | 只計 `blocked` / `waiting` / `paused = 1` 區間。<br>讀取時計算：`base + (now - blocked_segment_since if blocked_segment_since is not None and (state in ('blocked','waiting') or paused == 1) else 0)` | 無區間起點紀錄 → `null` |
| `blocked_ratio` | 若 `blocked_sec` 非空且 `created_at` 非空，設 `span = (closed_at if state == 'closed' else now) - created_at`；當 `span > 0` 時回 `round(min(1.0, blocked_sec / span), 4)` | `created_at`／`blocked_sec` 為空或 `span <= 0` → `null`（絕不以 `0.0` 偽裝缺資料） |
| `stage_dwell_sec` | 未結案且 `state_entered_at` 非空 → `max(0, now - state_entered_at)` | 已結案或 `state_entered_at IS NULL` → `null` |
| `lead_sec` | 僅當 `state == 'closed'` 且 `created_at`、`closed_at` 非空且 `closed_at >= created_at` → `closed_at - created_at` | 未結案或任一時間未知 → `null`（未結案另提供 `elapsed_sec = max(0, now - created_at)`，絕不混進平均交付時長） |
| `stale_sec` | 未結案且 `last_progress_at` 非空 → `max(0, now - last_progress_at)` | 已結案或從未有執行進展 → `null`（未開工任務看 `queue_sec`，不誤報停滯） |
| `dispatch_count` | 累計派工／啟動輪次（`dispatch`、`implicit-start`、`launch`） | 整數 `>= 0` |
| `review_rounds` | 累計進入審查／審查返工輪次（進入 `review`、審查回報 `reviewed`、`segment-advance` 去重） | 整數 `>= 0` |
| `handoff_count` | 累計 `SAVED` 交接存檔次數（或歷史 `handoff_ref` 紀錄） | 整數 `>= 0` |
| `last_harness` | 最近一次執行採用的 harness 代號（來自 `model_claim`／`task_model`／執行參數） | 未記錄一律 `null`（絕不從 `task.driver` 猜測） |
| `metrics_quality` | `exact`（全程即時記帳）、`backfilled`（由完整事件鏈回推）、`partial`（部分區間缺漏）、`unknown`（無事件紀錄） | 誠實標示資料可信度 |

#### (B) 即時增量維護鉤子（`metrics.on_transition()`）

當 `006_req_groups` 已安裝時，所有改變任務狀態、暫停或進展的寫入點（`cli.py`：`add`, `dispatch`, `receipt`, `progress`, `consume`, `set-state`, `unlink`, `dep set-needs`, `merged`, `close`, `segment_advance`, `open-card`, `card-reply`；`store.py`：`create`, `pause`, `resume`, `draft/register`）在**同一 `BEGIN IMMEDIATE` 交易內**呼叫單一輔助函式 `metrics.on_transition(...)`：

1. **開立（`add` / `create`）**：寫入 `created_at = now, created_at_source = 'exact', state_entered_at = now, active_run_sec = 0, blocked_sec = 0, metrics_quality = 'exact'`；若初始狀態即為 `waiting`/`blocked` 則同步開啟 `blocked_segment_since = now`。
2. **純執行區間開關（`active_segment_since`）**：
   - `is_active(state, paused) := state in ('claiming', 'running') and paused == 0`。
   - 當 `was_active` 轉為 `not now_active`（包含被暫停 `pause`！）：立即結算 `active_run_sec = coalesce(active_run_sec, 0) + max(0, now - active_segment_since)` 並清 `active_segment_since = NULL`。
   - 當 `not was_active` 轉為 `now_active`：設定 `started_at = coalesce(started_at, now)`、`active_segment_since = now`。
3. **受阻／等待區間開關（`blocked_segment_since`）**：
   - `is_blocked_wait(state, paused) := state in ('blocked', 'waiting') or (state != 'closed' and paused == 1)`。
   - 進出時對稱開關並累加至 `blocked_sec`（確保 `active_run_sec` 與 `blocked_sec` 嚴格互斥，永不重疊雙計！）。
4. **狀態停留與進展隔離**：
   - 僅當 `new_state != old_state` 時更新 `state_entered_at = now`（`progress`、`set-next`、`set-title`、`priority` **絕不重置** `stage_dwell_sec`）。
   - 僅在實質執行／進展事件（`dispatch`, `receipt`, `implicit-receipt`, `implicit-start`, `progress`, `DONE`, `SAVED`, `PLAN-READY`, `READY-LOCAL`, `merged`）更新 `last_progress_at = now`（`set-next`、`set-title`、`recheck-spread` **絕不覆蓋** `last_progress_at`，延續 `tt-set-next-keeps-signals` 原則）。
5. **結案與輪次**：
   - 進入 `closed`：寫入 `closed_at = now`，結算並清空 `active_segment_since` 與 `blocked_segment_since`。
   - `dispatch`／無前驅 `dispatch` 之 `implicit-start` → `dispatch_count += 1`；進入 `review`（非同 run 重複）或 `reviewed` → `review_rounds += 1`；`SAVED` → `handoff_count += 1`。
   - 鎖定 `model_claim` 或寫入已知 harness 時更新 `last_harness`。
6. **未安裝 `006_req_groups` 時**：`on_transition()` 檢查快取或 `sqlite_schema` 後直接 no-op 返回，零額外開銷、零影響既有路徑。

#### (C) 群組層級彙總指標與瓶頸 PR 計算

針對每個 `req_group` 及其成員子任務（共 $N$ 顆，其中 $M$ 顆有 `MERGED` milestone、$C$ 顆 `closed`、$O$ 顆未結），於讀取端即時彙總：

- **進度**：`progress = {total: N, merged: M, closed: C, open: O, by_state: {...}, all_tasks_closed: (N > 0 and O == 0)}`（明確區分 `merged` 與非合併關閉如 `spec-approved`/`superseded`）。
- **時間軸彙總**：
  - `earliest_created_at`：`min(group.created_at, min(m.created_at for m in members if m.created_at))`
  - `first_started_at`：`min(m.started_at for m in members if m.started_at)`（皆未開工為 `null`）
  - `closed_at`：僅當 `all_tasks_closed` 且所有成員皆有 `closed_at` 時取 `max(m.closed_at)`（否則 `null`）
  - `total_elapsed_sec`：`(closed_at if all_tasks_closed and closed_at else now) - earliest_created_at`
  - `total_active_run_sec`：所有非空成員 `active_run_sec` 之加總（附 `active_run_known_count` 與 `total`；若 `active_run_known_count == 0` 則回 `null`，不偽報 `0 秒`）
  - `avg_queue_sec`、`avg_blocked_ratio`：僅對非空成員取平均（附樣本數）
  - `total_dispatches`、`total_review_rounds`、`total_handoffs`：各成員加總
- **當前瓶頸 PR 標示（`bottleneck`）**：在群組所有未結案（且未暫停，或全暫停時納計）子任務中，依確定性優先順序選出 1 顆最需要推進的 PR（全部已結案則為 `null`）：
  1. **等你決定**（`decision`／有開啟確認卡／`wait_for` 指向擁有者／開啟規格關卡）→ 同層以最長 `stage_dwell_sec`（次之 `stale_sec`）決勝
  2. **受阻或執行逾時**（`blocked`／逾時 `claiming`／逾時 `running`）→ 同層以最長 `stage_dwell_sec` 決勝
  3. **等待前置**（`waiting` 且有 `unmet`；若前置父項也在同群組且未結，優先標示「根因父項」為瓶頸而非下游等待項！）→ 同層以最長 `stage_dwell_sec` 決勝
  4. **待審查或交接閒置**（`review`／`saved` 閒置）→ 同層以最長 `stage_dwell_sec` 決勝
  5. **進行中停滯**（`running` 且 `stale_sec >= 1800`）→ 最長 `stale_sec` 決勝
  - 回傳 `{task_id, title, pr_order, category, reason_zh, dwell_sec, stale_sec}`（純中文原因如「受阻 6.5 小時」「等待審查 2.1 小時」「等你決定 1.2 小時」，不含原始英文欄位碼）。

### 2.6 審計事件與 SSE 即時更新連動

- **審計事件（`event` 表）**：群組操作於同一交易內寫入 `event`（`group_create`、`group_update`、`group_attach`、`group_detach`、`group_reorder`，UI 來源加 `ui_` 前綴），沿用 `request_id` 冪等鍵與 `payload_signature` 比對（同 `src/tt/ui/projects.py:213-226`）。
- **SSE `data_rev`（`src/tt/ui/events.py:41-60`）**：新增條件段落：
  ```python
  if _has(db, 'req_group'):
      parts += db.execute('SELECT count(*), coalesce(sum(rev),0), coalesce(max(updated_at),0) FROM req_group').fetchone()
      parts += db.execute('SELECT count(*), coalesce(max(updated_at),0) FROM req_group_task').fetchone()
  if _has(db, 'task_metrics'):
      parts += db.execute('SELECT count(*), coalesce(max(updated_at),0) FROM task_metrics').fetchone()
  ```

### 2.7 `track migrate --req-groups` 加法遷移與自動備份保證

`apply_006(path)`（由 `src/tt/migrate.py:ensure_req_groups(path)` 呼叫）沿用 `src/tt/ui/projects.py:51-89` 的嚴格安全流程：

1. 先執行 `ensure_migrated(path)` 確保 core `001`/`002` 與 `schema_migration` 存在。
2. 開啟 `BEGIN IMMEDIATE` 並以 `migrate.missing(db, DDL_006)` 預檢（已登記且完整直接 `rollback()` 回 `'already_applied'`，不重複備份；已登記但缺表直接拋錯）。
3. 呼叫 `migrate.backup(path, '006')` 產生 `<state>/backup/tasks.pre-006-<ts>-<uuid>.sqlite3`（目錄 `0700`、檔 `0600`）並以 `PRAGMA quick_check == ok` 驗證。
4. 逐句執行 `DDL_006` → 再次確認 `missing() == []` → 登記 `schema_migration('006_req_groups', now)` → `PRAGMA foreign_key_check` 無異常 → `COMMIT`。任何失敗全交易捲回。
5. **純 DDL 隔離**：`apply_006` 只建空表與索引，**不改動任何既有表資料**；歷史 934 筆的 `task_metrics` 回填由獨立、冪等、可 `--dry-run` 的 `track metrics backfill` 執行（且未回填前讀取 API 仍可唯讀由 `event` 即時推算降級）。

---

## 3. 既有 934 筆歷史任務的無痛相容、收斂與事件回推策略

### 3.1 面板三層分流呈現（升級第一眼立刻乾淨）

| 層級 | 包含資料（以現行 934 筆為例） | 預設顯示狀態 | 使用者心智模型 |
|---|---|---|---|
| **第一層：正式需求群組（`req_group`）** | `status IN ('draft','active')` 的正式需求群組（勾選「顯示已完成」含 `done`） | **置頂直接呈現**（1 需求 = 1 張精簡摘要卡；展開看全部 PR 含已合併短 SHA） | 「我正在推進或拍板的需求」 |
| **第二層：未歸組未結任務（Standalone / Legacy Open）** | 不在 `req_group_task` 且 `state != 'closed'` 的既有任務（升級首日為 277 筆） | **收斂於底部單一可折疊區「未歸組的未結任務（277）」**，有正式群組時**預設折疊**（尚無正式群組時展開為專案＋推斷群組摘要列） | 「尚未歸組的既有待辦與歷史尾項」 |
| **第三層：已結案歷史任務（Closed Ungrouped）** | 不在 `req_group_task` 且 `state = 'closed'` 的任務（657 筆） | **預設不載入、不顯示**；透過「顯示已結案（657）」切換鈕按需檢視 | 「歷史封存紀錄，查得到但不干擾今天的工作」 |

> 已歸入正式 `req_group` 的已結案 PR 仍計入該群組進度條與展開清單，只有「未歸組且已結案」的冷資料才預設隱藏。

### 3.2 非破壞性唯讀群組推斷（Read-Only Virtual Clustering）

針對未歸組的 277 筆未結任務，提供**純唯讀、確定性、零寫入**的推斷演算法（供 `GET /api/groups?infer_legacy=1` 與 `track group suggest` 共用）：

1. **Tier 1 — 依賴圖連通分量（高置信度，`confidence: "dep"`）**：沿未歸組任務間的 `dep` 邊做無向連通分量（Union-Find），保留至少含 1 筆未結且規模 ≥ 2 的分量（實庫識別 **19 組**、涵蓋 33 筆未結與關聯前驅）；以拓撲排序建議 `pr_order`，跨專案分量標 `cross_project: true`。
2. **Tier 2 — 同源 ID 前綴聚類（中置信度，`confidence: "prefix"`）**：對未落入 Tier 1 的未結任務，剝離 `<project>-` 後優先以剝除尾段 `-pr\d+[a-z]?`／`-t\d+`／`-phase\d+`／`-stage\d+`／`-(spec|dev|ship|plan|review|fix|test|ui|api|cli)$` 的精準主幹成組，次以 `(project, 第一段 slug token)` 成組（≥ 2 筆未結）。實庫可把 **202 / 277 筆未結任務（72.9%）收斂為 33 個主題簇**，版面降維約 85%。
3. **Tier 3 — 獨立任務（`standalone`）**：其餘孤立未結任務（約 75 筆）按專案收在折疊清單內。

推斷群組一律以虛線邊框與「建議群組（唯讀推斷）」標示區隔，提供一鍵「轉為正式群組」按鈕（或 CLI `track group suggest` + `create`/`attach`），歷史 657 筆已結案零回補負擔。

### 3.3 既有 934 筆任務的歷史事件回推策略（不造假、誠實標示缺漏）

針對既有正式庫（唯讀實測共 **5,354 筆 `event`**、分布於 **884 / 934 筆任務**，另有 50 筆早期匯入任務無事件紀錄），`track metrics backfill` 嚴格遵循 **「有證據才推算，無證據一律標 `null`（未知），絕不偽造」** 原則。所有掃描皆強制加上 `WHERE task_id IS NOT NULL`（避免未配對的 `hook` 雜訊事件污染）。

| 指標欄位 | 由既有 `event` / `milestone` / `model_claim` 回推規則 | 實庫 934 筆覆蓋實測 | 缺資料處置（不造假） |
|---|---|---|---|
| **`created_at`** | ① `min(happened_at)` where `kind IN ('add','ui_draft_create')` → `created_at_source = 'exact'`；<br>② 否則 `min(happened_at)` where `task_id = T` → `created_at_source = 'first_event'`；<br>③ 0 筆事件 → `NULL`（`created_at_source = 'unknown'`）。<br>**嚴禁使用 `task.baseline` 或 `task.last_at` 假冒**：實測 411 筆的 `baseline > min(event.happened_at)`（因 `dispatch` 會覆寫 `baseline`）。 | 725 筆精確（未結 270/277 = **97.5%**）＋ 159 筆首事件下界 ＝ **884 筆（94.6%）**；50 筆（48 已結、1 draft、1 waiting）標 `null` | `null`（面板顯示「—」） |
| **`started_at`** | `min(happened_at)` where `kind IN ('dispatch','receipt','implicit-receipt','implicit-start','progress','DONE','SAVED','PLAN-READY','READY-LOCAL')`。 | **480 筆（51.4%）**具明確開工紀錄 | 未開工或無紀錄 → `null` |
| **`closed_at`** | 僅當 `task.state = 'closed'`：① `max(happened_at)` where `kind IN ('merged','closed','verified-close')`；② 否則 `max(at)` from `milestone WHERE name='MERGED'`；③ 兩者皆無 → `NULL`（不拿 `last_at` 假冒）。 | **606 / 657 已結案（92.2%）**具精確結案事件；51 筆標 `null` | `null` |
| **`queue_sec`** | `started_at - created_at`（須兩者皆非空且 `started_at >= created_at`）；未結且未開工時於讀取端算 `now - created_at`（標 `queue_pending: true`）。 | 涵蓋絕大多數已開工與 270 筆未結任務 | 任一為空或倒置 → `null` |
| **`active_run_sec`** | 將單一任務事件按 `(happened_at, rowid)` 排序跑確定性區間狀態機：<br>• **開啟執行區間**：`dispatch`、`receipt`、`implicit-receipt`、`implicit-start`（若已在執行中則不重複開啟）。<br>• **關閉執行區間並累加**：`DONE`、`PLAN-READY`、`READY-LOCAL`、`SAVED`、`BLOCKED`、`set-state`、`ui_pause`、`merged`、`closed`、`verified-close`。<br>• 僅當至少出現過一組完整起訖事件時才寫入累計秒數（標 `metrics_quality='backfilled'`；若只有開啟無對應終止事件且任務已結案，不猜測結束點，標 `active_run_sec = NULL, metrics_quality='partial'`）。<br>• 48 筆僅有 `progress` 而無 `dispatch`/`receipt` 的舊直跑任務不猜測執行起點，標 `null`。 | **365 筆**具完整起訖事件可精確算出純執行區間；48 筆無起點與未開工任務誠實標 `null` | `null`（絕不以 `closed_at - started_at` 充數） |
| **`blocked_sec` & `blocked_ratio`** | 同狀態機：`set-state`（`evidence_ref` 含 `->blocked` 或 `->waiting`）、`child-blocked-parent-closed`、`BLOCKED`、`ui_pause` 開啟受阻區間；`dispatch`、`receipt`、`unlinked`、`dep-set-needs`、`ui_resume`、`merged`、`closed`、`verified-close` 關閉受阻區間。若任務目前在 `blocked`/`waiting`/`paused=1` 且找得到最後開啟事件，設定 `blocked_segment_since` 持續累計；完全無開啟事件則 `blocked_sec = NULL`、`blocked_ratio = NULL`。 | 113 筆含顯式狀態／暫停事件可精確回推；其餘標 `null`（往後新事件 100% 精確累計） | `null`（絕不把未知受阻顯示為 `0%`） |
| **`stage_dwell_sec`** | `state_entered_at` 取該任務事件流中最後一次狀態切換事件之 `happened_at`（`add`, `ui_draft_create`, `dispatch`, `receipt`, `implicit-receipt`, `implicit-start`, `DONE`, `SAVED`, `PLAN-READY`, `READY-LOCAL`, `BLOCKED`, `set-state`, `child-blocked-parent-closed`, `unlinked`, `dep-set-needs`, `reviewed`, `segment-advance`, `merged`, `closed`, `verified-close`）。 | 未結任務 **275 / 277（99.3%）**具可追溯事件 | 無狀態事件 → `null` |
| **`last_progress_at` & `stale_sec`** | `max(happened_at)` where `kind IN ('dispatch','receipt','implicit-receipt','implicit-start','progress','DONE','SAVED','PLAN-READY','READY-LOCAL','merged')`（嚴格排除 `set-next`、`set-title`、`ui_priority`）。 | 88 / 277 未結任務有進展紀錄；其餘未開工任務標 `null` | `null` |
| **`dispatch_count`** | `count(*)` where `kind = 'dispatch'` ＋ 同 `run_id` 無 `dispatch` 之 `implicit-start`。 | 427 筆任務有紀錄，其中 **51 筆重派 2–4 次** | `0` |
| **`review_rounds`** | 每個不同 `run_id` 的首次 `DONE`/`PLAN-READY`/`READY-LOCAL` ＋ `reviewed` ＋ `segment-advance` 去重計數。 | 52 筆任務可回推 | `0` |
| **`handoff_count`** | `count(*)` where `kind = 'SAVED'`；若為 0 但 `task.handoff_ref IS NOT NULL` 則記 `1`。 | 實庫 5–8 筆 | `0` |
| **`last_harness`** | 優先取最新 `model_claim(status='locked').harness`，次取當前段 `task_model.harness`；實庫兩表皆為 0 筆，一律誠實記 `NULL`。 | 0 筆（啟用模型路由／CLI 後自動紀錄） | `null`（顯示「未記錄」） |

**回填冪等與增量安全性**：
- `track metrics backfill` 支援 `--dry-run`（印出涵蓋統計與各 `metrics_quality` 筆數，零寫入）與 `--force`（僅重算 `metrics_quality != 'exact'` 的列，或明確重算全庫；預設對已有 `metrics_quality = 'exact'` 的新任務**絕不覆寫**）。
- 所有計算皆在單一 `BEGIN IMMEDIATE` 交易寫入 `task_metrics`，**完全不碰 `task`、`event`、`milestone` 表**，934 筆全量回填耗時 < 50 ms。

---

## 4. 面板 UI 設計（人看的層級資訊架構）

本節延續 `dashboard.css` 的 Warm Carbon 深色語意色票、純 Vanilla ES Modules（零建置工具、純 DOM `createElement`/`textContent`、`md.js` 渲染）與純中文顯示規範（禁止任何 snake_case 欄位名、錯誤碼或英文時間單位，時間一律使用 `formatDurationZh` 產出「秒／分鐘／小時／天」與「—」）。

### 4.1 資訊架構與導覽對齊

- **頂部導覽維持 4–5 格不膨脹**：`總覽`｜`列表`（升級為 **Group-first 需求群組優先**）｜`看板`｜`草稿`｜`平行`（選用）。
- **視圖切換與 URL 狀態（`router.js`）**：
  - `view=list` 預設以 **群組模式（`layout=groups`）** 呈現；工具列提供 `依需求群組（預設）｜扁平列表` 分段切換（`?layout=flat` 切回扁平，同時支援 `?view=groups` 別名）。
  - 所有從「總覽」點入的鑽取連結（`drilldownParamsFor`）自動套用群組收斂，只顯示命中鑽取的群組與子任務，並自動展開含命中子任務的群組。
  - 工具列提供「展開全部／全部收合」與「顯示已結案（N）」（預設關閉）。

### 4.2 需求群組卡片：收合態與展開態線框規格

#### (A) 預設收合態（1 需求 = 1 張高可掃描卡片）

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ ▸ [P1] 面板需求群組化與追蹤指標            [tracker]  [進行中]  [查看原話 ▾] │
│   進度 ████████░░░░  已完成 2 / 4 PR  · 執行 2.4 小時 · 瓶頸：#3 受阻 6.5 小時│
│   摘要：在專案與單顆 PR 之間新增原始需求群組層，保留原話、拆刀理由與時間指標… │
│   拆刀基準：先落純加法 schema 與 CLI，再補指標引擎與 O(1) API，最後切 UI     │
└──────────────────────────────────────────────────────────────────────────────┘
```

#### (B) 展開態（需求上下文 ＋ 單行群組指標列 ＋ 有序 PR 子任務樹）

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ ▾ [P1] 面板需求群組化與追蹤指標            [tracker]  [進行中]   [編輯群組]  │
│   進度 ████████░░░░  已完成 2 / 4 PR  · 瓶頸：#3 受阻 6.5 小時               │
│   開立 12/10 · 首開工 12/10 · 累計執行 2.4 小時 · 總耗時 2.1 天 · 派工 5 次  │
│ ──────────────────────────────────────────────────────────────────────────── │
│  精煉後需求（md.js 渲染）                                                    │
│  • 新增 req_group / req_group_task / task_metrics 三張純加法側表             │
│  • 面板改以群組為第一層，收斂 934 筆歷史任務並精簡 UI 雜訊                   │
│                                                                              │
│  整體拆刀基準                                                                │
│  先驗證資料層與 CLI，再做指標回推與後端聚合，最後交付前端 UI 並過 UI 審查    │
│                                                                              │
│  ▸ 查看原始原話（點擊展開原話引用塊）                                        │
│ ──────────────────────────────────────────────────────────────────────────── │
│  拆出的 PR（4 顆，依序排列）                                                 │
│                                                                              │
│  #1 [規格] 新增 006 加法遷移與 group CLI      [已結案] SHA a1b2c3d · 執行 32 分鐘 │
│     為什麼拆這顆：資料表與 CLI 獨立驗證，可先行讓派工器使用                  │
│                                                                              │
│  #2 [實作] 事件回推與任務指標增量引擎         [已結案] SHA d4e5f6a · 執行 48 分鐘 │
│     為什麼拆這顆：隔離狀態機與 934 筆回推邊界測試，避免與 API 混在同一顆 PR  │
│                                                                              │
│  #3 [實作] 後端 O(1) 群組樹與指標 API  [受阻] 停留 6.5 小時 · 重派 2 次      │
│     為什麼拆這顆：分離資料聚合與效能測試，確保 934 筆不 N+1 撞鎖             │
│     受阻原因：等待前置驗證完成                                               │
│                                                                              │
│  #4 [實作] 面板 Group-First UI 與雜訊精簡     [等待前置] 排隊 1.2 天         │
│     為什麼拆這顆：前端視圖改動集中於單一 PR，便於 UI 審查與視覺驗收          │
│     前置：等 #3 已合併                                                       │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 4.3 追蹤指標的三層漸進式揭露原則（保持畫面簡潔不雜亂）

為了讓追蹤指標真正幫助決策而不變成新的視覺雜訊，所有時間與品質指標強制遵守 **三層漸進揭露（Progressive Disclosure）**：

| 揭露層級 | 顯示位置 | 嚴格顯示上限 | 顯示內容與省略規則 |
|---|---|---|---|
| **第一層：掃描層（收合態）** | 群組收合卡、PR 子列、總覽頁 | **群組卡 ≤ 2 項**；<br>**PR 列僅 1 項當下最關鍵時長** | • **群組收合卡**：只顯示「累計執行時長（或未開工顯示排隊時長）」＋「瓶頸 PR 標示（僅有瓶頸時出現，點擊直接展開並捲動定位該 PR）」。<br>• **PR 子任務列**：依狀態動態擇一顯示——`running`/`claiming` 顯示「執行 X 分鐘」（停滯 ≥ 20 分鐘改亮琥珀「已靜默 X 分鐘」）；`blocked`/`waiting`/`review`/`decision` 顯示「停留 X 小時」；`ready`/`draft` 顯示「排隊 X 小時」；`closed` 顯示「執行 X 分鐘」（無資料直接省略，絕不印「執行 —」）。<br>• 僅當 `dispatch_count >= 2` 或 `review_rounds >= 2` 時才附加單一精簡小標「重派 N 次」；正常 1 次不顯示。<br>• **總覽（Dashboard）**：維持 5 格 KPI 版型不膨脹；於「完成趨勢」底列補上「平均排隊 · 平均執行 · 平均交付」，並於專案矩陣上方或側邊提供精簡「活躍需求進度」摘要卡（前 5 個活躍群組的進度條與瓶頸，點入即開啟該群組）。 |
| **第二層：群組詳情層（展開態）** | 群組展開區頂部單行摘要列 | **單行緊湊摘要列** | 依序列出：`開立 MM/DD`、`首開工 MM/DD`、`累計執行 X 小時（含 k/n 項）`、`總耗時 X 天`、`派工 N 次`（若 `review_rounds > 0` 附 `審查 M 輪`）；缺資料項直接省略不佔空間。 |
| **第三層：深度排查層（抽屜）** | 右側抽屜「詳情」分頁（保留既有詳情／草稿／模型／工作範圍四分頁） | **獨立「追蹤指標與時間軸」卡片** | 完整呈現：<br>1. **所屬需求群組卡片**（群組標題、可折疊原始原話、本 PR 拆刀理由）<br>2. **時間戳記**：開立時間（含精確／事件回推標記）、首次開工、結案時間<br>3. **時長拆解**：排隊等待、累計實際執行、受阻／等待（含受阻佔比 `%`）、目前狀態停留、總交付時長、停滯時間（無資料統一顯示「—」並附提示「歷史紀錄不足，未推估」）<br>4. **品質與執行資訊**：派工輪次、審查／返工輪次、交接次數、執行工具（harness，未記錄顯示「未記錄」）<br>5. 既有前置依賴與「最近事件」完整時間軸。 |

- **SSE 無閃爍保護**：收到 `/api/events` `changed` 時，以 `Set` 記憶展開的 `group_id` 與已打開的「原始原話」折疊狀態，不重置使用者閱讀位置或關閉已開啟的抽屜／彈窗（沿用 `app.js:699, 1046` 慣例）。

### 4.4 具體 UI 雜訊精簡清單（逐項對照現行程式碼）

| 現行 UI 元素（檔案與行號） | 現況問題 | 改造處置 |
|---|---|---|
| 列表預設顯示全部 `closed` 任務（`app.js:8, 58`） | 657 筆已結案占滿 70% 版面 | **預設隱藏未歸組已結案**；以「顯示已結案」開關按需載入 |
| 每張卡 3 顆模型 chip「規格／開發／交付 未設定」（`app.js:248-269`） | 實庫 `task_model=0`，產生 3,700+ 顆噪音標籤 | **收進抽屜「模型」分頁**；主視圖僅於有異常告警（`claim_error`、不可選、或已觸發備援／需人工確認）時顯示單一精簡警示徽章 |
| 每張卡「並行／序列」小字標籤（`app.js:270-271`） | 屬排程細節，干擾需求掃描 | **收進抽屜「模型」與「平行」分頁** |
| 每張卡 `<driver> / <term>`（`app.js:71`） | 幾乎全都重複顯示相同 `driver` 與 `—` | 非活躍與已結案一律**隱藏**；僅在 `running`/`claiming`/`saved` 顯示精簡狀態點，詳細值留抽屜「詳情」 |
| 左側 86px 單寬 `⠿ <task_id>` 欄位（`app.js:69`、`app.css:1`） | 佔用首欄卻難以辨識需求意義 | **降為次要資訊**（標題旁淡色小字或 hover 複製 ID）；拖曳把手僅於扁平排序／看板模式顯示 |
| 每列常駐優先度 `<select>` 與「暫停／恢復」按鈕（`app.js:76-83`） | 連 657 筆已結案都放操作控件，視覺擁擠 | **移至抽屜「詳情」與群組層級控制**；已結案子列完全不顯示變更控件 |
| 無依賴時的 `等待 —`（`app.js:74`） | 無資訊量的空白佔位文字 | 僅在實際有未達成前置依賴或 `wait_for` 時才顯示 |
| `.task.list { min-width: 960px }` 6 欄剛性網格（`app.css:1`） | 窄視窗強制水平捲動 | 群組卡片與子任務列改採**響應式縱向／彈性佈局**（桌面與窄螢幕皆零水平捲動） |

---

## 5. CLI／API 介面契約（並對齊 AI-Native 方向）

設計目標：讓 **AI 協調者（LLM）** 與 **面板 UI** 共用同一套資料模型、指標計算與驗證規則；兼顧 LLM context token 經濟、單交易原子建單歸組、既有 JSON 錯誤契約與 100% 向後相容。

### 5.1 AI-Native 設計準則

1. **精簡輸出省 Token**：`track group list` 預設只輸出群組摘要、進度與關鍵彙總指標（不含萬字長文 `original_quote` / `refined_spec`）；需要全文再用 `track group show <id>` 或加 `--include-text`。
2. **原子建單歸組**：`track add` 新增選填 `--group` 與 `--split-rationale`，一次呼叫原子完成 `INSERT task + INSERT dep + INSERT req_group_task + INSERT task_metrics`。
3. **檔案／Stdin 輸入防跳脫事故**：長文字欄位（`refined_spec`, `original_quote`, `split_criteria`）提供 `*-file <path|->` 選項。
4. **統一 JSON 錯誤契約與安全掃描**：沿用 `JsonArgumentParser`、stdout 單行 JSON、stderr 單行 `{"error": "...", "message": "...", "detail": {...}}`，所有新拒絕碼註冊於 `src/tt/cli.py:EXIT`，所有文字欄位均通過 `store.scan()`。

### 5.2 CLI 指令契約

#### (1) 遷移與歷史指標回填

```sh
track migrate --req-groups
# stdout: {"name": "006_req_groups", "status": "applied", "applied": ["001_ui_controls", "002_model_routing", "006_req_groups"]}

track metrics backfill [--dry-run] [--force]
# stdout: {"dry_run": false, "scanned": 934, "written": 934, "quality": {"exact": 0, "backfilled": 365, "partial": 519, "unknown": 50}}

track metrics show --task <task_id>
track metrics show --group <group_id>
```

#### (2) `track group` 子命令群

| 指令 | 參數 | 行為與回傳（單行 JSON） |
|---|---|---|
| `track group create` | `--id <id>`（必填）、`--project <p>`（必填）、`--title <t>`（必填）、`--refined-spec <text>`／`--refined-spec-file <path>`、`--original-quote <text>`／`--original-quote-file <path>`、`--split-criteria <text>`／`--split-criteria-file <path>`、`--priority 0..3`（預設 2）、`--status draft\|active`（預設 `active`）、`--source-channel <ch>`、`--request-id <uuid>` | 寫入 `req_group` 與 `group_create` 事件；同 `request_id`＋同 payload 冪等重播（`replayed: true`）；ID 重複拒 `group_exists`（exit 5）。 |
| `track group show <id>` | `[--open-only]`、`[--compact]`（省略長篇原話與精煉規格全文） | 回傳完整群組物件、`progress`、`metrics`（群組彙總時長、品質與 `bottleneck` 瓶頸 PR）與依 `pr_order` 排序的 `tasks`（含每顆 `split_rationale`, `pr_order`, `role`, `merged_sha`, `metrics`）。 |
| `track group list` | `[--project <p>]` `[--status draft\|active\|done\|archived\|all]`（預設 `active,draft`） `[--include-empty]` `[--include-tasks]` `[--limit N]`（預設 100，上限 500） | 精簡列表 `{req_groups_table, total, truncated, groups: [...]}`（每群組帶 `progress`、`metrics` 精簡摘要與 `bottleneck`，不帶長文）。 |
| `track group update <id>` | `--expect-rev <rev>`（必填）、選填：`--title`、`--refined-spec[ -file]`、`--original-quote[ -file]`、`--split-criteria[ -file]`、`--status`、`--priority`、`--request-id <uuid>` | 至少一個變更欄位；樂觀鎖 `WHERE id=? AND rev=?` 遞增 `rev` 並記 `group_update` 事件；衝突拒 `revision`（exit 5）。 |
| `track group attach <group_id>` | `--task <task_id>`（必填，可重複）、`--split-rationale <text>`、`--pr-order <int>`、`--role <role>`、`--force-move`、`--allow-cross-project`、`--request-id <uuid>` | 單交易歸組；已在其他群組未帶 `--force-move` 拒 `task_already_grouped`（exit 5）；跨專案未帶 `--allow-cross-project` 拒 `cross_project_denied`（exit 4）。 |
| `track group detach` | `--task <task_id>`（必填）、`--request-id <uuid>` | 僅移出 `req_group_task`（不刪 `task`），遞增原群組 `rev`；未歸組時為安全 no-op（`detached: false`）。 |
| `track group reorder <group_id>` | `--expect-rev <rev>`、`--order <t1,t2,...>`、`--request-id <uuid>` | 依序重設 `pr_order = 10, 20, 30...`；成員集合不符拒 `group_invalid`（exit 4）。 |
| `track group suggest` | `[--project <p>]` `[--open-only]`（預設 true）`[--limit N]` | **純唯讀**（未裝 `006` 也可跑）。輸出 Tier 1 `dep` 與 Tier 2 前綴建議群組。 |

#### (3) 既有指令的 100% 向後相容擴充

- **`track add`**（`src/tt/cli.py:1009-1019, 2181-2218`）：
  - 新增選填旗標：`--group <group_id>`、`--split-rationale <text>`、`--pr-order <int>`、`--role <role>`、`--allow-cross-project`。
  - 不帶上述旗標時行為與輸出與現行 100% 一致，未裝 `006` 亦照常運作；若 `006` 已裝則同步建立精確 `task_metrics` 初始列。
  - 帶 `--split-rationale`／`--pr-order`／`--role` 卻沒帶 `--group` → exit 2 `usage_error`；帶 `--group` 但未裝 `006` → exit 4 `req_groups_unavailable`。
- **`track show --task <id>`**（`src/tt/cli.py:683-686`）：
  - 若 `006` 已安裝：附加 `group`（已歸組時為物件，否則 `null`）與 `metrics`（任務完整即時指標物件）；未安裝時兩者為 `null` 或省略，既有欄位一字不改。

#### (4) 新拒絕碼與結束碼（註冊於 `src/tt/cli.py:EXIT`）

| 錯誤碼 | CLI Exit Code | HTTP Status | 觸發情境 |
|---|---:|---:|---|
| `req_groups_unavailable` / `needs_migration` | `4` | `409` | 未安裝 `006_req_groups` 卻呼叫群組寫入、`add --group` 或 `metrics backfill` |
| `group_missing` | `4` | `404` | 指定的 `group_id` 不存在 |
| `group_invalid` | `4` | `422` | ID 保留字／格式不符、欄位超長、控制字元、reorder 成員不符 |
| `cross_project_denied` | `4` | `422` | `task.project != group.project` 且未允許跨專案 |
| `sensitive` | `4` | `422` | `store.scan()` 命中疑似金鑰／憑證／email／電話 |
| `group_exists` | `5` | `409` | 建立已存在的 `group_id` |
| `task_already_grouped` | `5` | `409` | 任務已歸屬另一群組且未帶 `--force-move` |
| `revision` / `request_reused` | `5` | `409` | 樂觀鎖版本衝突或 `request_id` 不同 payload 重用 |

### 5.3 HTTP API 契約（本機迴圈 `127.0.0.1`）

所有 POST 路由沿用 `Host`＋`Origin`＋`X-CSRF-Token`＋`application/json`＋256 KiB 上限＋`request_id` 冪等＋`503 busy` 保護；所有 GET 路由採 `mode=ro` 唯讀連線。

#### `GET /api/groups`

- **Query 參數**（未知鍵回 `400 invalid`）：`project`、`status`（預設 `active,draft`）、`include_closed=0|1`（預設 `0`）、`infer_legacy=0|1`（預設 `1`）、`q`（上限 200 字）。
- **O(1) 查詢預算（硬性要求）**：整支 API 固定執行 **≤ 8 條批次 SQL**（讀 `req_group`、讀 `req_group_task JOIN task LEFT JOIN task_draft LEFT JOIN task_metrics`、讀 `milestone WHERE name='MERGED'`、讀 `unmet`、讀 `card` 開啟數＋`model_claim` 異常批次查、讀未歸組 `task LEFT JOIN task_metrics`；未安裝 `task_metrics` 或尚未 backfill 時另以單次批次 `event` 聚合降級），完全消除 N+1。
- **回應結構示意**：

```json
{
  "schema_version": 1,
  "req_groups_table": true,
  "metrics_table": true,
  "data_rev": "...",
  "counts": {
    "groups_active": 4,
    "groups_done": 2,
    "grouped_open_tasks": 11,
    "ungrouped_open_tasks": 266,
    "ungrouped_closed_tasks": 657
  },
  "groups": [
    {
      "id": "grp-auth-redesign",
      "project": "web-app",
      "title": "登入流程改版與權限收斂",
      "refined_spec": "將舊版會話檢查收斂為單一中介層並補齊錯誤提示。",
      "refined_summary": "將舊版會話檢查收斂為單一中介層並補齊錯誤提示。",
      "original_quote": "登入頁常常重導失敗，順便把權限檢查收成一個地方，不要散在三個檔案。",
      "split_criteria": "先落中介層與單元測試，再切換路由與前端錯誤提示。",
      "status": "active",
      "priority": 1,
      "sort_key": 0,
      "rev": 3,
      "created_at": 1765000000,
      "updated_at": 1765010000,
      "progress": {
        "total": 3,
        "merged": 1,
        "closed": 1,
        "open": 2,
        "all_tasks_closed": false,
        "by_state": {"closed": 1, "running": 1, "blocked": 1}
      },
      "metrics": {
        "earliest_created_at": 1765000000,
        "first_started_at": 1765001200,
        "closed_at": null,
        "total_elapsed_sec": 86400,
        "total_active_run_sec": 7800,
        "active_run_known_count": 2,
        "avg_queue_sec": 1800,
        "avg_blocked_ratio": 0.24,
        "total_dispatches": 4,
        "total_review_rounds": 2,
        "total_handoffs": 1
      },
      "bottleneck": {
        "task_id": "web-auth-pr2",
        "title": "切換路由至新中介層",
        "pr_order": 20,
        "category": "blocked",
        "reason_zh": "受阻 6.5 小時",
        "dwell_sec": 23400,
        "stale_sec": 25200
      },
      "tasks": [
        {
          "id": "web-auth-pr1",
          "project": "web-app",
          "title": "抽取共用會話驗證中介層",
          "state": "closed",
          "priority": 1,
          "paused": 0,
          "segment": "dev",
          "wait_for": null,
          "next_action": "已合併",
          "last_at": 1765005000,
          "ui_rev": 2,
          "draft_status": null,
          "split_rationale": "純重構且可獨立驗證，避免和 UI 錯誤頁混在同一個大 PR",
          "pr_order": 10,
          "role": "impl",
          "merged_sha": "a1b2c3d",
          "unmet": [],
          "route_alert": null,
          "metrics": {
            "created_at": 1765000000,
            "created_at_source": "exact",
            "started_at": 1765001200,
            "closed_at": 1765005000,
            "queue_sec": 1200,
            "queue_pending": false,
            "active_run_sec": 3400,
            "blocked_sec": 0,
            "blocked_ratio": 0.0,
            "stage_dwell_sec": null,
            "lead_sec": 5000,
            "elapsed_sec": null,
            "stale_sec": null,
            "dispatch_count": 1,
            "review_rounds": 1,
            "handoff_count": 0,
            "last_harness": "codex",
            "metrics_quality": "exact"
          }
        }
      ]
    }
  ],
  "legacy": {
    "inferred_groups": [],
    "standalone_open": [],
    "closed_ungrouped_count": 657
  }
}
```

#### 其他群組與指標 HTTP 端點

| Method & Path | 請求 Body（POST 均需 `request_id` UUID） | 回應與狀態碼 |
|---|---|---|
| `GET /api/groups/<id>` | — | `200` 單一群組完整詳情（含全部子任務、完整指標、瓶頸與最近事件）；`404` 不存在 |
| `POST /api/groups` | `{request_id, id, project, title, refined_spec?, original_quote?, split_criteria?, priority?, status?, source_channel?, initial_tasks?: [{task_id, split_rationale?, pr_order?, role?, allow_cross_project?}]}` | `201` 建立成功（含原子歸組 `initial_tasks` 供一鍵轉正）；`200` 重播；`409` 未遷移或重複；`422` 驗證／敏感資料錯誤 |
| `POST /api/groups/<id>/update` | `{request_id, expected_rev, title?, refined_spec?, original_quote?, split_criteria?, status?, priority?}` | `200` 更新後群組物件；`409 revision` |
| `POST /api/groups/<id>/attach` | `{request_id, task_id, split_rationale?, pr_order?, role?, force_move?, allow_cross_project?}` | `200` 更新後群組物件；`409 task_already_grouped` |
| `POST /api/groups/<id>/detach` | `{request_id, task_id}` | `200` `{group_id, task_id, detached, rev}` |
| `POST /api/groups/<id>/reorder` | `{request_id, expected_rev, order: [task_id, ...]}` | `200` 更新後群組物件；`409 revision`／`422 group_invalid` |

#### 既有端點相容性擴充

- **`GET /api/tasks`**：維持既有回傳鍵與 20 筆 fixture 行為不變；`006` 已安裝時以單次批次查詢附帶 `group_id`、`group_title`、`split_rationale`、`pr_order`。
- **`GET /api/tasks/<id>`**：`006` 已安裝時附帶 `group`（所屬群組詳情摘要）與 `metrics`（任務完整時間與品質指標），供右側抽屜「詳情」直接繪製「追蹤指標與時間軸」卡片。
- **`GET /api/dashboard`**：
  - `capabilities` 新增 `req_groups: bool`、`task_metrics: bool`。
  - `summary` 新增 `active_groups`、`ungrouped_open`、`stale_tasks`（停滯逾 2 小時未結執行項）。
  - `throughput` 新增 `avg_queue_sec`、`avg_active_run_sec`、`avg_blocked_ratio`（皆依誠實非空樣本計算，無樣本為 `null`；既有 `avg_open_dwell_sec`、`avg_lead_sec` 維持同鍵名並在有 `task_metrics` 時改用更精準的 `state_entered_at` / `closed_at - created_at` 計算）。
  - 新增精簡頂層陣列 `active_groups_preview`（最多前 5 個活躍群組的標題、進度、累計執行時長與純中文瓶頸摘要，供總覽頁「活躍需求進度」區塊使用；所有顯示字串皆通過 `test_dashboard_api.py` 純中文 regex 稽核）。

---

## 6. 分階段 PR 拆刀計畫與待拍板取捨

所有 PR 嚴格控制在 **≤ 350 非測試行**、依序可獨立驗收與 `git revert` 回滾，且任一 PR 合併後既有 934 筆任務與既有測試套件皆 100% 綠燈。

### 6.1 PR 總覽表

| 階段／PR | 分支名建議 | 預估非測試行數 | 相依前置 | 需 UI 審查？ | 核心交付 |
|---|---|---:|---|---|---|
| **PR-1A1** | `feat/tt-req-groups-schema-cli` | ~290 | 本機 `main`（**立即可開工**） | 否 | `006_req_groups.sql`（含 `req_group`、`req_group_task`、`task_metrics` 三側表）、加法遷移＋自動備份、`src/tt/groups.py`、`track group` 全套 CLI、`track add --group`、`track show` 群組擴充 |
| **PR-1A2** | `feat/tt-req-groups-metrics` | ~250 | `PR-1A1` | 否 | `src/tt/metrics.py`（事件狀態機回推、即時 `on_transition()` 記帳、群組彙總與瓶頸計算）、`track metrics backfill/show`、CLI／store 轉換鉤子掛載 |
| **PR-1B** | `feat/tt-req-groups-api-compat` | ~290 | `PR-1A2` | 否 | `src/tt/ui/groups_api.py`（O(1) 群組樹＋指標＋瓶頸＋唯讀遺留推斷）、`/api/groups/*` 路由、SSE `data_rev`、`GET /api/tasks/<id>` & `/api/dashboard` 擴充、fixture 示範群組 |
| **PR-1C** | `feat/tt-req-groups-panel-ui` | ~340 | `PR-1B` | **是** | `groups.js` / `groups.css`、Group-first 階層主視圖、原話一鍵展開、拆刀理由與短 SHA、三層漸進式指標顯示、雜訊精簡、未歸組折疊區與抽屜時間軸卡片 |

---

### 6.2 各 PR 詳細規格

#### PR-1A1：Additive Schema (`006_req_groups`) + Migration + Group CLI（立即可派工）

- **修改／新增檔案**：
  - 新增：`src/tt/migrations/006_req_groups.sql`（完整三張側表 `req_group`、`req_group_task`、`task_metrics` 與 5 個索引，零 `ALTER TABLE task`）
  - 新增：`src/tt/groups.py`（`apply_006`、`supported`、驗證與 `store.scan`、群組 CRUD / attach / detach / reorder、唯讀 `suggest` 兩層推斷核心）
  - 修改：`src/tt/migrate.py`（新增 `NAME_006 = '006_req_groups'`、`ensure_req_groups(path)`）
  - 修改：`src/tt/cli.py`（`migrate --req-groups`、`group` 子命令、`add` 選填 `--group`/`--split-rationale`/`--pr-order`/`--role`/`--allow-cross-project`、`show` 附帶 `group`、`EXIT` 註冊新拒絕碼）
  - 新增測試：`tests/core/test_req_groups_migration.py`、`tests/core/test_req_groups_cli.py`
- **驗收測試**：
  1. **加法與零破壞遷移測試**：播種 934 筆合成既有任務 → `track migrate --req-groups` → 斷言 `task` DDL 與 934 筆列 byte-identical、僅新增 3 表＋5 索引、`tasks.pre-006-*` 備份 `0600` 且 `PRAGMA quick_check == ok`、重跑 `'already_applied'` 不二次備份、壞 DDL 全交易捲回。
  2. **無 `006` 向後相容**：舊 `track add`（無 `--group`）、`show`、`claim`、`close`、`set-state` 零變動；帶 `--group` 回 exit `4` `req_groups_unavailable`；`track group suggest` 唯讀照常可用。
  3. **Group CLI 與 `add --group` 契約**：涵蓋 `create`/`show`/`list`（省 token 無長文）/`update`（`expect_rev` 衝突 exit 5）/`attach`（`task_already_grouped` exit 5、`--force-move`、`cross_project_denied` exit 4、`--allow-cross-project`）/`detach`/`reorder`/`suggest`、`store.scan()` 敏感資料拒絕、`add --group` 失敗全捲回。
- **回滾方式**：`git revert`；本機庫可還原 `tasks.pre-006-*` 或保留空側表（舊碼完全無視）。

#### PR-1A2：Task & Group Metrics Engine + Event Backfill + Transition Hooks

- **修改／新增檔案**：
  - 新增：`src/tt/metrics.py`（事件區間狀態機 `backfill_all`、單任務即時計算 `task_metrics_view`、群組彙總與瓶頸判定 `group_metrics_rollup`、交易內增量鉤子 `on_transition`）
  - 修改：`src/tt/cli.py`（`track metrics backfill [--dry-run] [--force]`、`track metrics show --task|--group`、`track show` 附帶 `metrics`、在 `add`/`dispatch`/`receipt`/`progress`/`consume`/`set-state`/`unlink`/`dep set-needs`/`merged`/`close`/`segment_advance`/`open-card`/`card-reply` 交易內呼叫 `metrics.on_transition()`）
  - 修改：`src/tt/ui/store.py`（在 `create`/`pause`/`resume`/`draft/register` 交易內呼叫 `metrics.on_transition()`）
  - 新增測試：`tests/core/test_task_metrics.py`
- **驗收測試**：
  1. **不造假邊界測試**：0 事件任務 → `created_at/started_at/closed_at/active_run_sec/blocked_ratio/stale_sec/last_harness` 全為 `null`；`baseline > min(event.happened_at)` 任務絕不誤用 `baseline`；僅有 `progress` 無 `dispatch` 之舊任務 `active_run_sec` 誠實為 `null`；未開工任務 `stale_sec` 為 `null` 而 `queue_pending: true`。
  2. **純執行區間互斥測試**：模擬 `add → dispatch → pause → resume → set-state blocked → unlink → dispatch → DONE → merged` 全流程，驗證 `active_run_sec` 嚴格只含未暫停的 `claiming`/`running` 秒數、`blocked_sec` 只含 `blocked`/`waiting`/`paused` 秒數、`set-next`/`set-title` 不動 `stage_dwell_sec` 與 `last_progress_at`、`dispatch_count == 2`、`review_rounds >= 1`。
  3. **934 筆規模回填與冪等測試**：模擬 934 筆＋5,000+ 事件合成庫，`backfill --dry-run` 零寫入，實跑 < 200 ms，重跑不覆寫 `metrics_quality='exact'` 列且不碰 `task` 表。
  4. **瓶頸判定測試**：驗證「等你決定 > 受阻 > 上游根因父項 > 待審查 > 進行中停滯」優先序與純中文原因字串。

#### PR-1B：Backend Group Tree & Metrics API + Legacy Compat + SSE

- **修改／新增檔案**：
  - 新增：`src/tt/ui/groups_api.py`（O(1) 批次 SQL 群組樹＋即時指標＋瓶頸＋唯讀遺留推斷＋HTTP 寫入含 `initial_tasks` 原子轉正＋無 `006` 降級）
  - 修改：`src/tt/ui/server.py`（註冊 `/api/groups`、`/api/groups/<id>`、`/api/groups/<id>/(update|attach|detach|reorder)`）
  - 修改：`src/tt/ui/events.py`（`data_rev()` 納入 `req_group`、`req_group_task`、`task_metrics`）
  - 修改：`src/tt/ui/store.py`（批次附帶 `group_id`/`split_rationale`/`pr_order`；單筆詳情附帶 `group` 與 `metrics`）
  - 修改：`src/tt/ui/dashboard.py`（`capabilities.req_groups`/`task_metrics`、`summary`、`throughput` 新指標與 `active_groups_preview`）
  - 修改：`fixtures/make_fixture_db.py`（套用 `006` 並將既有 20 筆 fixture task 歸組為 2–3 個示範群組＋回填指標，**維持 task 總數為 20 筆**以相容 `tests/ui/test_server.py:76`）
  - 新增測試：`tests/ui/test_groups_api.py`
- **驗收測試**：
  1. **O(1) 查詢預算硬斷言**：934 筆合成庫上以 SQLite `set_trace_callback` 斷言 `GET /api/groups?infer_legacy=1` 總 SQL ≤ 15 條且耗時 < 100 ms。
  2. **無 `006` 降級、CSRF／Origin／Host／`request_id` 冪等、`503 busy` 鎖爭用、SSE `data_rev` 聯動**。
  3. **純中文顯示字串稽核**：`/api/groups` 的 `bottleneck.reason_zh` 與 `/api/dashboard` 所有新增顯示字串通過 `test_dashboard_api.py` 的 `TECH`／`EN_UNITS` 檢查。

#### PR-1C：Group-First Panel UI & Progressive Metrics（需 UI 審查）

- **修改／新增檔案**：
  - 新增：`src/tt/ui/static/groups.js`、`src/tt/ui/static/groups.css`
  - 修改：`src/tt/ui/server.py`（`RESOURCES` 加入 `/groups.js`、`/groups.css`）
  - 修改：`src/tt/ui/static/index.html`、`src/tt/ui/static/router.js`、`src/tt/ui/static/app.js`、`src/tt/ui/static/dashboard.js`
  - 新增測試：`tests/ui/js/groups_e2e.mjs`、`tests/ui/test_groups_ui.py`
- **驗收測試**：
  1. **Node E2E 瀏覽器走查（`tests/ui/js/groups_e2e.mjs`）**：
     - 群組預設收合顯示進度條、精煉摘要、整體拆刀基準、累計執行時長與瓶頸 PR 標示；點擊瓶頸直接展開並定位該 PR；點擊「查看原話」原地展開原文。
     - 展開群組顯示單行群組指標列與有序 PR 子項（「為什麼拆這顆」、狀態、7 碼合併 SHA、單一當下關鍵時長）；無資料不印假數值。
     - 抽屜「詳情」顯示所屬群組卡＋完整「追蹤指標與時間軸」卡片（開立／開工／結案、排隊／執行／受阻佔比／停留／交付、輪次與 harness），同時保留草稿／模型／工作範圍四分頁。
     - 驗證未設定模型 chip 不出現在主列表、未歸組收斂於底部折疊區、已結案預設隱藏可一鍵切換、SSE 更新不洗掉展開狀態與原話折疊、切換扁平列表與總覽鑽取零破壞。
  2. **既有測試零退化**：`stage2a_e2e.mjs`、`stage2b_e2e.mjs`、`parallel_e2e.mjs` 與 `scripts/test` 全過；`scripts/audit-public` 零新增命中。
- *(Fallback 拆刀若 PR-1C 超 350 非測試行：將「＋ 新增群組／推斷群組一鍵轉正彈窗」拆入 PR-1D，讓 PR-1C 專注 Group-first 檢視＋三層漸進指標＋抽屜詳情＋雜訊精簡。)*

---

### 6.3 待擁有者拍板的小取捨（皆附建議預設值，**不擋 PR-1A1 開工**）

下列 3 項僅影響 **PR-1C（前端互動細節）**，PR-1A1、PR-1A2 與 PR-1B 皆可立即推進：

| # | 取捨議題 | 選項比較 | 建議預設值 |
|---|---|---|---|
| **D1** | **群組視圖的導覽入口位置** | **A.** 直接將現有 `列表`（`view=list`）升級為 Group-first 預設視圖，並在工具列提供 `依需求群組｜扁平列表` 切換（`?layout=flat`）。<br>**B.** 保留 `列表` 為扁平，在頂部導覽另外新增第 6 個分頁 `需求`（`view=groups`）。 | **採 A**：頂部導覽維持精簡不膨脹，總覽所有既有鑽取連結立刻獲得群組降噪紅利，舊書籤零失效。 |
| **D2** | **未歸組歷史任務的預設折疊方式** | **A.** 底部收斂為單一折疊區「未歸組的未結任務（N 筆）」，展開後依「專案＋唯讀推斷群組」整理。<br>**B.** 直接在正式群組下方攤開所有唯讀推斷群組卡片（約 33 張）。 | **採 A**：升級第一眼畫面立刻乾淨聚焦於正式需求；需要處理歷史任務時一鍵展開即可利用推斷群組快速檢視與轉正。 |
| **D3** | **PR-1C UI 編輯能力邊界** | **A.** PR-1C 先交付 Group-first 檢視＋三層指標＋「＋ 新增群組」＋「推斷群組一鍵轉正」，跨群組搬移與細部重排先走 CLI（`track group attach/reorder/update`），視需要再開 PR-1D 補 UI 編輯器。<br>**B.** PR-1C 一次做齊所有群組表單、跨群組拖曳搬移與 PR 拖曳重排。 | **採 A**：貼合「AI／CLI 寫結構、人看面板檢視與拍板」的工作流，並將 PR-1C 控制在 350 行以內快速落地。 |
