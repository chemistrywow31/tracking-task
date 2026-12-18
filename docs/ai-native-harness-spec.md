# AI-Native 核心簡化與開源多 Harness 通知／交互派工架構規格

- **文件狀態**：架構評估與實作規格（供 PR-2A 起直接派工開發）
- **評估基線**：本機 `main`（`f19e556458f087dc907ef27bf6f1f030d1669b26`）
- **適用範圍**：`tracking-task`（`tt`）核心協議層、多 Harness 轉接層（SPI）、事件驅動通知、跨 Harness 交互派工、可攜式交接封包（Portable Handoff Packet）、與方向一（Requirement Group）介面整合，以及無痛升級與開源化路徑
- **設計原則**：零外部第三方依賴（維持 Python 3.9+ 標準函式庫）、100% 向後相容既有指令與資料表、設定與憑證嚴格分離、只綁定本機 loopback／Unix socket、絕不主動 `git push`／`git fetch`

---

## 0. 執行摘要

盤點 `f19e5564` 基線後，現有 `tt` 已經具備極高價值的**確定性核心資產**：SQLite 單筆交易樂觀鎖、防環依賴與里程碑解鎖（`deps.py`、`milestones.py`）、離線 Git 第一親代合併驗證（`merge.py`）、路徑／資源平行衝突規則引擎（`task_parallel.py`、`parallel_judge.py`）、多廠牌模型目錄與額度降級決策演算法（`catalog.py`、`routing.py`、`quota.py`）、以及只綁 `127.0.0.1` 的即時面板（`ui/server.py`、`ui/events.py`）。

然而，長期從「人類＋單一終端監看＋輪詢腳本」演化至今，介面層已累積嚴重的 **LLM 認知摩擦與特定執行環境耦合**：

1. **指令表面膨脹**：`src/tt/cli.py` 實測註冊了 **35 個頂層子指令**（展開為 **74 個可呼叫葉節點**），加上 `bin/` 另有 **6 支獨立執行檔**（`event-source`、`reconcile`、`import-existing`、`shadow`、`legacy-from-ccwatch`、`serve`），共 **41 個頂層入口／80 個 CLI 操作**。對 LLM 而言，過碎的動詞會倍增 tool-call 回合數與工具定義 token 消耗。
2. **啟動一顆任務需要 11 次 CLI 往返＋最長 120 秒輪詢**：從 `tests/core/fixtures/tt-helpers.sh:201-230` 可實證，現況為了繞過 `dispatch → receipt → progress → set-term --session` 的狀態分段與 `tt-session-pending` 佔位符，啟動單一任務需反覆 `track show` 查 `rev` 並輪詢 `hook-*.jsonl` 等待終端吐出 session ID。
3. **回傳契約分裂且缺少結構化下一步**：`progress`、`merged`、`close`、`set-*`、`ack`、`renew` 成功時 stdout 空白，迫使 LLM 每次寫入後再補一次 `show`；`task.rev`、`task.ui_rev`、`task_work_scope.revision` 三套樂觀鎖並存；核心表與錯誤訊息寫死人類中文提示，缺少機器可直接執行的 `next_action_hint`。
4. **執行載體與監看機制強耦合**：`cli.py:393,477-506` 與 `live_slots.py` 直接寫死 `term_<hex>` 格式、`orca` CLI 呼叫與特定池名（`cc-dev`、`agy-spec`）；`orca_term_status()` 甚至在 `BEGIN IMMEDIATE` 寫入交易內同步執行外部 subprocess；`launchd/poll.plist.in` 則每 120 秒對整個 SQLite 做一次 `shadow.py` 快照備份空轉。

**方向二的核心解方**是以**只做加法、零破壞**的方式建立三層乾淨分層：

```mermaid
flowchart TD
    subgraph Clients["呼叫端（LLM / Harness / 既有腳本 / Web UI）"]
        A1["AI-Native CLI / track rpc"]
        A2["選用薄層 stdio MCP Server (7 Core Tools)"]
        A3["既有 35 個 track 子指令 & 既有自動化腳本"]
        A4["既有 127.0.0.1 Web UI"]
    end

    subgraph Core["AI-Native 核心層（src/tt/core_ops.py，零 Harness 耦合）"]
        C1["7 個原子動詞：intake / next / claim / checkpoint / handoff / complete / block"]
        C2["確定性引擎：deps / milestones / merge / routing / quota / task_parallel / group_bridge"]
        C3["SQLite 單一事實來源（001-004 保留 + 選用加法旁表）"]
    end

    subgraph SPI["開源多 Harness 轉接層（Harness Adapter SPI）"]
        S1["事件入口：tt hook &lt;harness&gt; &lt;event&gt; / Loopback / Unix Socket / File Inbox"]
        S2["宣告式設定：~/.config/tt/harnesses.json + 內建 Presets"]
        S3["主流 Adapters：Claude Code / Codex / agy / Gemini CLI / OpenCode / Cursor / Aider / Shell / Orca / Webhook"]
        S4["可攜式交接封包：tt.handoff.v1（對接方向一 Requirement Group）"]
    end

    A1 --> C1
    A2 --> C1
    A3 -->|100% 相容層| C2
    A4 --> C3
    C1 --> C2 --> C3
    S3 --> S1 --> C1
    C1 --> S4 --> S2 --> S3
```

---

## 1. AI-Native 體檢與核心協議設計

### 1.1 現況完整盤點：35 頂層子指令（74 葉操作）＋ 6 支獨立執行檔

> **實測口徑說明**：檢視 `f19e5564` 的 `src/tt/cli.py:921-1031,1073-1258,1989-2004`，`track` 實際註冊 **35 個頂層子指令**（其中 `draft`、`dep`、`model`、`quota`、`parallel`、`spec` 含多層巢狀子指令，共 **74 個可執行 CLI 路徑**），另有 `bin/` 下 **6 支獨立腳本**（`event-source`、`reconcile`、`import-existing`、`shadow`、`legacy-from-ccwatch`、`serve`）。下表逐類體檢每一項的定位。

| 分類 | 現有指令／執行檔 | 程式碼位置 | 體檢結論 | 具體問題與處置 |
|---|---|---|---|---|
| **A. 任務啟動與進展（高摩擦重災區）** | `dispatch`, `receipt`, `progress`, `set-term`, `probe`, `ingest-ledger` | `cli.py:243-363, 709-730, 780-890` | **人類／終端歷史債 → 收斂為相容層** | 將「領單並開始」切碎為 4 道指令與 `claiming` 過渡態，衍生 FX-1 隱式回執、AR1 隱式啟動、`tt-session-pending` 佔位符、`TERM_HANDLE` 正則與 `briefs/.../handoff-*.md` 路徑寫死。AI-Native 改由單一原子 **`claim`** 與 **`checkpoint`** 取代；舊指令 100% 保留。 |
| **B. 任務建立與結案（核心但表面偏碎）** | `add`, `show`, `merged`, `close`, `fix-receipt`, `publish-check`, `note` | `cli.py:422-471, 584-620, 683-686, 743-769, 865-882, 2181-2231` | **高價值核心 → 原子化升級** | `merge.py` 離線 Git 驗證、`close` 級聯規則與 `fix-receipt` 不刪歷史設計優秀；但 `add` 無法一次帶入 scope／group／多任務，且成功寫入多數不回傳新 `rev`。AI-Native 收斂為 **`intake`**（建單）與 **`complete`**（型別化證據結案／入審），`show` 擴充緊湊視圖。 |
| **C. 輪詢與喚醒租約（外部機器人導向）** | `claim`（無 `--task`）, `ack`, `renew`, `recheck-spread`, `bin/event-source`, `bin/reconcile`, `bin/shadow`, `bin/legacy-from-ccwatch`, `bin/import-existing`, `launchd/poll.plist.in` | `cli.py:136-229, 366-384, 687-708`, `event_source.py`, `shadow.py`, `reconcile.py`, `delivery.py` | **輪詢導向冗餘 → 由事件驅動取代** | `claim→renew→ack` 要求調用者追蹤 `batch_id` 與對應 `event_key`；`recheck-spread` 依中文前綴 `待核對%` 與固定時區排程；`shadow.py` 每 120s 複製整份 DB 空轉。AI-Native 以 **`next`**（唯讀／選用領取）與事件驅動 **`hook`** 取代無效輪詢；舊輪詢路徑保留相容直到漸進退役。 |
| **D. 人工微調與互動卡片（人類導向）** | `set-next`, `set-state`, `set-title`, `pause`, `resume`, `priority`, `open-card`, `use-card`, `card-reply`, `draft (list/show/ack/register)` | `cli.py:509-560, 655-681, 770-776, 832-838, 991-1008`, `ui/store.py` | **人類 UI 導向 → 收斂為 `block` / `intake` / 管理面** | 修改欄位拆成 6 個頂層指令並混用 `rev` 與 `ui_rev`；`open-card` 把問題與選項寫死為中文固定字串（`cli.py:835-837`）；`draft` 與 `add` 並存兩條建單線；`set-state` 在寫入交易中同步呼叫 `orca_term_status()`（最長鎖庫 5 秒）。AI-Native 統一用 **`block`** 承載結構化受阻與決策卡片。 |
| **E. 依賴、平行規則與規格關卡（LLM 最需要的確定性護欄）** | `dep set-needs`, `unlink`, `parallel (9 葉)`, `spec (5 葉)` | `deps.py`, `milestones.py`, `task_parallel.py`, `parallel_judge.py`, `spec_delivery.py` | **核心確定性引擎 → 保留引擎、簡化入口** | 路徑 glob 交集、資源容量、匿名外部判斷、SHA-bound 規格關卡均屬極佳防錯設計；但 14 個分散子指令與 `spec report` 6+ 必選 flag 摩擦過高。AI-Native 將其作為 `intake`／`next`／`checkpoint`／`complete` 的內建結構化欄位，原指令保留供進階／人工解除關卡。 |
| **F. 路由、額度、槽位與介面控制面** | `model (22 葉)`, `quota (4 葉)`, `slots`, `migrate`, `bin/serve` | `catalog.py`, `routing.py`, `quota.py`, `live_slots.py`, `migrate.py`, `ui/server.py` | **控制面資產 → 移出 LLM 主循環、抽離 Orca 耦合** | `model catalog` 的 10 個維護指令屬於設定管理面，不該塞進 LLM 日常 tool schema；`routing.pick_route()` 與 `quota.py` 隔離執行器直接供多 Harness 路由複用；`slots` 應從硬寫 Orca 抽離為通用 `SubstrateAdapter` 探針。 |

### 1.2 六大「反 AI-Native」根因診斷

1. **狀態機顆粒度錯誤**：把單一意圖「接手並開始執行」拆成 `dispatch` → `receipt` → `progress` → `set-term --session`，又因為真實環境不同步而堆疊多層補丁（FX-1、AR1、`SESSION_PLACEHOLDER`）。
2. **成功靜默＋錯誤外顯不對稱**：`cli.py:2360` 僅在 `result` 非空時印出 JSON，導致多數寫入命令成功不回傳最新 `rev` 與狀態，LLM 被迫在每次寫入前後多做一次 `show`。
3. **三套版本鎖並存**：`task.rev`（狀態機）、`task.ui_rev`（UI／model／parallel／draft）、`task_work_scope.revision`（scope）各自遞增、錯誤碼各異（`task revision changed` vs `revision` vs `scope_revision`），極易造成 LLM 誤傳。
4. **鎖內執行外部 I/O**：`edit_task()`（`cli.py:544-550`）在 `BEGIN IMMEDIATE` 內呼叫 `orca_term_status()`（預設逾時 5 秒），若外部進程慢回應會直接把整個 SQLite（目前為 delete journal mode）鎖死，並連帶觸發 Web UI `503 busy`。
5. **人類文字與機器狀態混寫**：`next_action` 同時充當衍生狀態摘要與人工備註，`recheck-spread` 甚至以 `next_action LIKE '待核對%'` 當查詢條件（`cli.py:374`）。
6. **單一編排工具硬編碼**：`live_slots.py`、`orca_term_status()`、`TERM_HANDLE`、`cc-watch` log parser 使 `tt` 無法在沒有 Orca 的標準開發機或 CI 環境直接開箱運作。

### 1.3 AI-Native 核心協議（`tt.ai.v1`）

AI-Native 核心層以**單一核心模組 `src/tt/core_ops.py`** 實作，提供**三種等價存取介面**（共用同一份驗證、交易與冪等邏輯）：

1. **高階原子 CLI 動詞**（頂層無衝突子指令，預設輸出單行精簡 JSON）：
   - `track intake`
   - `track next`
   - `track claim --task <id>`（保留無 `--task` 的舊 `track claim` 語意）
   - `track checkpoint`
   - `track handoff`
   - `track complete`
   - `track block`
2. **單一 JSON／NDJSON RPC 入口**：`track rpc`（stdin 接收單筆 JSON 物件或每行一筆 NDJSON，stdout 逐行回傳 `tt.ai.v1` 信封；讓自動化腳本或高階 agent 在單一子進程中低延遲完成多步操作）。
3. **選用薄型 stdio MCP Server**：`track mcp`（純 Python 標準函式庫實作 JSON-RPC 2.0 over stdio，直接包裝上述 7 個核心操作，見 §1.5）。

#### 1.3.1 七個原子動詞規格

| 原子動詞 | 語意與取代的舊流程 | 核心輸入欄位（JSON / CLI 等價） | 原子交易效果 |
|---|---|---|---|
| **`intake`** | 建立 1..N 筆任務並可同時綁定 Requirement Group、依賴、工作範圍與路由偏好（取代 `add` + `draft` + `parallel edit` + `model set` 多輪呼叫） | `tasks[]`（或單筆 `task_id`, `project`, `title`, `segment`, `state=ready\|waiting\|blocked`, `depends_on[]`, `scope?`, `route_hint?`, `group_id?`, `split_rationale?`）, `new_project?`, `idempotency_key` | 單一 `BEGIN IMMEDIATE` 內驗證防環、敏感詞掃描、插入 `task`/`dep`/`task_work_scope`/group 關聯與稽核事件；失敗全體回滾。 |
| **`next`** | 唯讀取得目前最值得派工／接手的工作清單（整合 `slots` + `parallel groups` + `claim --readonly --route --extended` + `quota`） | `harness?`, `role?`, `project?`, `group_id?`, `limit=5`, `view=compact\|standard\|full`, `explain=false` | 純唯讀快照交易；回傳排序後的候選任務、鎖定／預覽路由、平行相容性、最新 handoff 摘要與可直接複製執行的 `claim` 建議參數。 |
| **`claim`** | 單步原子領取並啟動／接續任務（取代 `dispatch` + `receipt` + 首次 `progress` + `set-term` 的 11 次往返） | `task_id`, `expect_rev`, `actor{harness, model?, effort?, role?, session_id?, substrate?, handle?}`, `run_id?`（不填由核心產生）, `lease_sec=1800`, `idempotency_key` | 檢查狀態（`ready`／`saved`／`review` 續跑）、未滿足依賴、開啟中關卡、槽位上限與並行鎖；原子轉為 `running`、建立／綁定 `harness_session`、鎖定 `model_claim` 並寫入事件；**立即可收 `checkpoint`／`complete`**，絕不需要 placeholder session。 |
| **`checkpoint`** | 記錄階段進度、已驗證證據、續租或更新工作範圍（取代 `progress` + `renew` + `probe` + `parallel edit`） | `task_id`, `expect_rev`, `run_id`, `summary`, `evidence?{git_head?, changed_files?, checks[]}`, `scope_patch?`, `extend_lease_sec?`, `idempotency_key` | 驗證 `run_id` fencing 與 `expect_rev`；寫入進度事件與結構化證據（若有 `git_head` 則離線驗證 commit 存在）、延長租約並回傳新 `rev`。 |
| **`handoff`** | 產出並保存可攜式交接封包 `tt.handoff.v1`，並可選擇切換任務狀態準備跨 Harness 接力（取代手動寫 `handoff-*.md` + `probe` + `set-next`） | `task_id`, `expect_rev`, `run_id`, `target_role`, `preferred_harness?`, `exclude_harnesses?`, `transition=stay\|saved\|review\|ready`, `open_items?`, `next_instruction`, `dispatch=false\|propose\|auto`, `idempotency_key` | 自動收集唯讀 Git 資訊、已驗證證據與方向一 `requirement_group` 快照，計算 `packet_sha256` 存入 `handoff_packet`，寫入通知 outbox，回傳 `packet_id` 與精簡封包。 |
| **`complete`** | 帶型別化證據完成當前階段或結案，並自動解鎖等待中的子任務（整合 `merged` / `close` / `spec report` / `model advance`） | `task_id`, `expect_rev`, `run_id`, `outcome=review\|advance\|merged\|spec_approved\|closed`, `evidence{commit_sha?, merge_sha?, branch?, shared_receipt?, artifact_path?, checks[], reason?}`, `close_reason?`, `cascade_children=blocked\|ready`, `idempotency_key` | 離線驗證 `commit_sha`/`merge_sha`（複用 `merge.py`）或 `artifact_path`（複用 `spec_delivery.py` `O_NOFOLLOW` 安全開檔與 hash），寫入對應 milestone（`MERGED`/`SPEC-READY`/`PLAN-READY`/`DONE`）解鎖子項，釋放 `harness_session`，回傳解鎖清單。 |
| **`block`** | 結構化標記受阻、等待前置或發起人工決策（統一 `set-state blocked\|waiting` + `open-card`） | `task_id`, `expect_rev`, `kind=blocked\|waiting\|decision`, `reason_code`, `summary`, `wait_for?`, `decision?{question, options[], advice?, fallback?, due_sec?}`, `idempotency_key` | 驗證狀態轉換合法性（禁止將 `waiting` 指向全已關閉前置，維持既有安全規則），清除活躍終端／釋放 session 槽位，若為 `decision` 則建立結構化 `card` 並排入通知 outbox。 |

#### 1.3.2 統一 JSON 輸入／輸出與錯誤契約

- **成功回傳信封**（所有 AI-Native 動詞強制單行 JSON 輸出於 stdout，退出碼 `0`）：

```json
{
  "ok": true,
  "v": 1,
  "op": "claim",
  "idempotency_key": "idem_auth_01",
  "idempotent_replay": false,
  "task": {
    "id": "auth-token-refresh",
    "project": "demo-app",
    "state": "running",
    "segment": "dev",
    "rev": 4,
    "run_id": "auth-token-refresh-r2",
    "group_id": "grp_auth_01",
    "metrics": {
      "created_at": 1765760000,
      "first_started_at": 1765760600,
      "active_sec": 1820,
      "queue_wait_sec": 600,
      "stall_sec": 0,
      "rework_count": 0,
      "handoff_count": 1,
      "harness_runs": 2,
      "harness_switches": 1,
      "harnesses_used": ["claude-code", "codex"]
    }
  },
  "result": {
    "session_key": "hs_01",
    "route": {"harness": "claude-code", "model": "opus", "effort": "medium"},
    "handoff_packet_id": "pkt_01"
  },
  "warnings": [],
  "next_action_hint": {
    "op": "checkpoint",
    "why": "report_progress_or_complete_run",
    "suggested_args": {"task_id": "auth-token-refresh", "expect_rev": 4, "run_id": "auth-token-refresh-r2"}
  }
}
```

- **結構化拒絕／錯誤信封**（CLI 模式下 stdout 保持空白、stderr 印單行 JSON 並維持 `EXIT` 退出碼 `2/3/4/5`；`track rpc` 與 `track mcp` 模式下直接於協定回應回傳同一物件）：

```json
{
  "ok": false,
  "v": 1,
  "op": "checkpoint",
  "error": {
    "code": "rev_conflict",
    "legacy_code": "task revision changed",
    "retryable": true,
    "exit_code": 5,
    "message": "Task revision changed; inspect current snapshot and retry.",
    "current": {
      "task_id": "auth-token-refresh",
      "state": "running",
      "rev": 5,
      "run_id": "auth-token-refresh-r2"
    },
    "detail": {"expected_rev": 4, "actual_rev": 5},
    "next_action_hint": {
      "op": "checkpoint",
      "why": "retry_with_current_rev",
      "suggested_args": {"task_id": "auth-token-refresh", "expect_rev": 5, "run_id": "auth-token-refresh-r2"}
    }
  }
}
```

- **確定性與低 Token 護欄**：
  1. **統一樂觀鎖與自動同步**：AI-Native 寫入只要求單一 `expect_rev`（對應 `task.rev`）；每次透過 `core_ops.py` 寫入成功時，會在同一交易內同步遞增 `task.ui_rev`，讓既有 Web UI 的 `data_rev` 與 SSE 即時更新零延遲感知。
  2. **強制冪等語意**：每個寫入操作接受 `idempotency_key`（CLI 未帶時自動產生；建議 LLM 傳入確定性鍵如 `<task>-<op>-<step>`）。核心以 `(source='ai-op', event_key=idempotency_key)` 記錄請求指紋 `sha256(canonical(op, task_id, params))`：
     - 同鍵同指紋重送 → 回傳 `ok: true, idempotent_replay: true` 與最新快照（退出碼 `0`）。
     - 同鍵不同指紋 → 拒絕 `idempotency_conflict`（退出碼 `5`，`retryable: false`）。
  3. **Token 預算分級（`--view`）**：
     - `compact`（預設）：單一任務約 120–220 tokens，僅含 id/project/state/segment/rev/run_id/group_id/unmet/route/latest_handoff_id，不附冗長事件歷史與中文展示字串。
     - `standard`：附加完整 `requirement_group` 精煉規格、scope 與最新 `handoff_packet`。
     - `full`：附加最近事件與完整模型降級鏈評估細節。
  4. **核心絕不鎖內做外部 I/O**：所有 subprocess（Git 驗證、Harness 探針、額度檢查）一律在交易外完成或採短快照後驗證，徹底消除 `BEGIN IMMEDIATE` 持鎖等待外部程式的風險。

#### 1.3.3 生命週期時間與指標 Meta 自動記錄（Core-Clock Authority）

為了讓 Dashboard 與方向一（Requirement Group）能精確追蹤每顆任務與整組需求的交付效率，**所有時間戳、區間時長與計數指標皆由 `src/tt/core_ops.py` 於狀態轉換交易內自動記錄與累加，LLM 與 Harness 完全不需要手動填寫時間欄位**（且忽略未授權的外部偽造時長）。

- **追蹤指標定義**：
  - **時間戳**：`created_at`（開立時間）、`first_started_at`（首次開始執行時間，寫入後不可變）、`last_started_at`（本輪開始時間）、`active_cursor_at`（實際執行時長已結算游標）、`last_state_at`（進入當前狀態時間）、`last_progress_at`（最後實質進展時間）、`completed_at`（結案時間）。
  - **區間累加（單位：秒，僅取 `max(0, now - cursor)` 防時鐘回撥；讀取時即時補上當前進行中區間）**：
    - `active_sec`（實際執行時長）：處於 `running` 時沿 `active_cursor_at → now` 累加，避免重複計算且於每次 `checkpoint` 持久化，即使進程異常中斷也不遺失已完成的執行時長。
    - `queue_wait_sec`（排隊等待時長）：離開 `ready` 進入 `running` 時累加 `now - last_state_at`（讀取若仍在 `ready` 則加上即時差值）。
    - `blocked_sec`（受阻／待決策等待時長）：離開 `blocked` 或 `decision` 時累加 `now - last_state_at`。
    - `stall_sec`（停滯時間）：處於 `running` 且距上次進展超過靜默門檻（預設 `stall_threshold_sec = 1200`，20 分鐘）的超出段 `max(0, (now - last_progress_at) - stall_threshold_sec)`，加上 `saved` 閒置未接續區間。
  - **計數與 Harness 軌跡**：
    - `rework_count`（返工次數）：任務從 `review` 退回執行（如 `changes_requested`／requeue）、於已開始（`first_started_at IS NOT NULL`）後自 `blocked` 重回執行、或同 `segment` 二度以上重開新 run 時自動 `+1`。
    - `handoff_count`（交接次數）：每次產出 `tt.handoff.v1` 封包自動 `+1`。
    - `harness_runs`（執行輪次）、`harness_switches`（跨 Harness 切換次數，當 `actor.harness != last_harness` 時自動 `+1`）、`harnesses_used`（去重有序 Harness 清單，如 `["claude-code", "codex"]`）。

- **各原子動詞自動記錄矩陣**：

| 觸發動作（`core_ops` / `tt hook`） | 自動更新的時間戳 | 自動累加的區間時長 | 自動遞增的計數 |
|---|---|---|---|
| **`intake`** | `created_at = last_state_at = now` | 全部初始化為 `0` | 全部初始化為 `0` |
| **`claim`** | `first_started_at = COALESCE(first_started_at, now)`；`last_started_at = active_cursor_at = last_progress_at = last_state_at = now` | 離 `ready` → 累加 `queue_wait_sec`；離 `blocked`/`decision` → 累加 `blocked_sec`；離 `saved` → 累加 `stall_sec` | `harness_runs += 1`；若 `actor.harness != last_harness` 則 `harness_switches += 1`；若自 `review` 退回或同段重跑則 `rework_count += 1` |
| **`checkpoint`** | `active_cursor_at = last_progress_at = now` | `active_sec += now - prev_active_cursor`；若超過靜默門檻則結算超出段至 `stall_sec` | — |
| **`handoff`** | 若切換狀態則 `last_state_at = now` | 若離開 `running` 則結算 `active_sec` 與超時 `stall_sec` | `handoff_count += 1` |
| **`block`** | `last_state_at = now` | 若離開 `running` 則結算 `active_sec` 與超時 `stall_sec` | — |
| **`complete`** | 結案時寫入 `completed_at = now`；若子任務自 `waiting → ready` 解鎖，同步重設子任務 `last_state_at = now` | 若離開 `running` 則結算 `active_sec` 與超時 `stall_sec` | 若為 `review` 退回修改（`changes_requested`）則 `rework_count += 1` |

- **相容推導與儲存分階段**：
  - **PR-2A（零遷移階段）**：`core_ops.py` 於 `event(source='ai-op')` 寫入精簡機器欄位，並於讀取時由既有 `task` + `event` 推導回傳同結構 `metrics` 物件（既有 900+ 筆歷史列依 `min(event.happened_at)` 或 `baseline` 推導 `created_at`，零錯誤）。
  - **PR-2B（安裝 `005_ai_native_harness.sql` 後）**：於專用旁表 `task_metrics` 進行 O(1) 即時維護，讓 `tt.ai.v1` 狀態回傳、`tt.handoff.v1`、Dashboard（`GET /api/dashboard`）與方向一群組彙總皆無須掃描全量 `event` 表。

### 1.4 100% 向後相容層設計

向後相容不是「口頭承諾」，而是硬性結構約束：

1. **零破壞保留既有全部指令**：`dispatch`、`receipt`、`progress`、`merged`、`close`、`add`、`show`、`set-term`、`set-next`、`set-state`、`set-title`、`unlink`、`fix-receipt`、`publish-check`、`note`、`probe`、`ack`、`renew`、`open-card`、`use-card`、`card-reply`、`pause`、`resume`、`priority`、`draft/*`、`dep/*`、`model/*`、`quota/*`、`parallel/*`、`spec/*`、`slots`、`recheck-spread`、`ingest-ledger`、`migrate` 以及 `bin/*` 全部保留原參數、原 stdout/stderr 格式與原退出碼。
2. **`track claim` 無衝突雙軌分流**：
   - 無 `--task` 且無 `--input`（如 `track claim`、`track claim --route --extended`）→ 100% 走既有 wake-batch lease 邏輯（`cli.py:183-229`）。
   - 帶 `--task <id>` 或 `--input <file|->` → 走 AI-Native 單任務原子 `claim` 邏輯。
3. **既有資料庫與 `tt-helpers.sh` 零修改續跑**：
   - PR-2A **完全不需要任何資料庫遷移**即可運作在現行 `001`–`004` schema 上（`harness_session` 與 `handoff_packet` 在 PR-2B 才透過選用加法旁表落地）。
   - `task` 表不重建、`live_term` 索引不強制移除：非終端型 Harness（無 `term` handle）在 `task.term` 留 `NULL`，改於 `harness_session` 旁表追蹤連線與會話；既有 Orca 終端任務仍可寫入 `task.term`，與現行腳本無縫互通。
   - 現有 `tests/core/*` 與 `tests/ui/*` 全數作為回歸保護門禁，任何 PR 不得破壞既有測試斷言。

### 1.5 可選薄層 stdio MCP Server（`track mcp`）

為了讓所有原生支援 MCP 的 LLM Harness（Claude Code、Antigravity、Gemini CLI、OpenCode、Cursor 等）免去 shell 跳脫與子進程冷啟動，直接以結構化 tool call 一回合完成任務操作，提供零外部依賴的選用 MCP 薄層：

- **啟動方式**：`bin/track mcp [--db <path>] [--catalog <path>] [--harnesses <path>]`（透過 stdin/stdout 執行 JSON-RPC 2.0，依 MCP 規格支援 `initialize`、`notifications/initialized`、`tools/list`、`tools/call`、`resources/list`、`resources/read`）。
- **工具表面嚴格收斂為 7 個核心 Tools**（總 schema 約 1,000–1,300 tokens，絕不暴露 74 個舊 CLI 指令）：
  1. `tt_intake`
  2. `tt_next`
  3. `tt_claim`
  4. `tt_checkpoint`
  5. `tt_handoff`
  6. `tt_complete`
  7. `tt_block`
- **唯讀 Resources**：
  - `tt://task/{task_id}`（`compact`／`standard` 任務狀態）
  - `tt://handoff/{packet_id}`（完整 `tt.handoff.v1` 交接封包）
  - `tt://group/{group_id}`（方向一 Requirement Group 精煉需求與任務進度；未安裝方向一時回傳結構化 unavailable）
- **架構紀律**：`src/tt/mcp_server.py` 僅做 JSON-RPC 封裝與參數轉發，**100% 呼叫 `src/tt/core_ops.py`**，不另寫任何 SQL 或狀態機分支；所有 stdout 僅輸出合法 JSON-RPC 訊息，任何診斷只寫入 `0600` log 檔或脫敏 stderr。

---

## 2. 開源多 Harness 統一轉接層（Harness Adapter SPI）

### 2.1 分層與宣告式配置架構

將系統徹底切為兩側：

- **Core（無廠牌意識）**：只認識 `harness_id`、`role`、`session_key`、`canonical_event`、`handoff_packet`、`route_decision`。
- **Harness Adapter SPI（可插拔、宣告式優先）**：每個 Harness 由「**內建 Preset（純資料 JSON）** + **本機使用者覆寫（`~/.config/tt/harnesses.json` 或 `local.json` 的 `harnesses` 區塊）** + **輕量 Python Adapter 類別（僅在需要客製解析時）**」組成。

#### 設定與憑證嚴格分離

- **設定檔位置與優先序**：`--harnesses` → `$TT_HARNESSES_CONFIG` → `local.json["harnesses_config"]` → `~/.config/tt/harnesses.json` → `local.json["harnesses"]` → 內建 `src/tt/harnesses/presets.json`。
- **權限檢查**：沿用 `paths.py:18` 與 `catalog.py:225` 規格（一般檔、非 symlink、本人所有、群組與其他人不可寫 `mode & 0o022 == 0`，若放私密覆寫建議 `0600`）。
- **絕不放憑證**：`harnesses.json` 只放執行檔名／絕對路徑、參數範本、超時秒數、允許透傳的環境變數名稱清單（`env_allowlist`）、事件對應規則與角色路由策略；任何 API key、webhook secret 或本機 hook token 必須留在獨立 `0600` 檔案（如 `webhook.env`、`<state_root>/hook-token`），嚴禁寫入設定 JSON、CLI `argv` 或 SQLite。
- **與現有 `model-catalog.json` 的分工**：
  - `model-catalog.json`（既有）：維護每個 `harness_id` 下的 `models`、`efforts`、`launch.model`/`launch.effort`、`defaults`、`routing.fallback`、`routing.quota`。
  - `harnesses.json`（新增，可選）：為同一 `harness_id` 補齊 **執行協定（transport）**、**啟動／續跑命令範本（dispatch / resume）**、**Hook 正規化規則（hooks）**、**執行載體（substrate）**與**通知輸出（notifiers）**。

#### 宣告式配置範例（合成範例，無任何私密資訊）

```json
{
  "schema": "tracking-task.harnesses/1",
  "dispatch_mode": "propose",
  "default_substrate": "local-process",
  "role_policies": {
    "author": {"prefer_segment": "dev"},
    "reviewer": {
      "distinct_from_roles": ["author"],
      "preferred_harnesses": ["codex", "agy", "claude-code"],
      "readonly_hint": true
    },
    "spec": {"prefer_segment": "spec"},
    "fixer": {"prefer_segment": "dev"}
  },
  "slot_pools": {
    "global_max": 8,
    "pools": {
      "dev": {"cap": 4},
      "spec": {"cap": 3},
      "review": {"cap": 4, "reserved": true},
      "ship": {"cap": 2}
    }
  },
  "adapters": {
    "claude-code": {
      "preset": "claude-code",
      "enabled": true,
      "cli_path": null,
      "transports": ["hook_cli", "cli_stdio"],
      "substrate": "local-process",
      "timeout_sec": 3600,
      "env_allowlist": ["PATH", "HOME", "LANG", "ANTHROPIC_BASE_URL"]
    },
    "codex": {
      "preset": "codex",
      "enabled": true,
      "transports": ["hook_cli", "cli_stdio"]
    },
    "my-custom-agent": {
      "preset": "generic-shell",
      "enabled": true,
      "argv": ["/usr/local/bin/my-agent", "--json", "--prompt-file", "{handoff_file}"],
      "resume_argv": ["/usr/local/bin/my-agent", "--resume", "{session_id}", "--prompt-file", "{handoff_file}"],
      "output_format": "json_last_line",
      "timeout_sec": 1800
    }
  },
  "notifiers": [
    {"id": "sse", "kind": "sse_broadcast", "enabled": true},
    {"id": "inbox", "kind": "file_inbox", "enabled": false, "dir": "~/.local/state/tt/outbox-drop"},
    {"id": "webhook", "kind": "webhook", "enabled": false, "config_env": "TT_WEBHOOK_CONFIG"}
  ]
}
```

### 2.2 SPI 介面與四種標準傳送協定

#### 核心 Python SPI 抽象（`src/tt/harnesses/spi.py`）

```python
class HarnessAdapter(Protocol):
    harness_id: str

    def capabilities(self) -> dict:
        """宣告支援項目：supports_resume, supports_hooks, supports_json_stream, supports_mcp, transports."""

    def normalize_hook(self, raw_event: str, payload: dict, meta: dict) -> CanonicalHookEvent | None:
        """將各家原生 Hook 負載正規化為 tt.hook.v1；無關事件回傳 None（不寫入噪音）。"""

    def build_launch_plan(self, packet: dict, route: dict, *, resume_session: str | None = None) -> LaunchPlan:
        """純函式：依據 Portable Handoff Packet 與鎖定 model route 產生安全 argv、env_allowlist 與 prompt 檔內容。"""

    def parse_output(self, stdout_bytes: bytes, stderr_bytes: bytes, exit_code: int) -> RunOutcome:
        """從 cli_stdio 執行結果擷取 session_id、canonical_event、summary、quota_signal 與證據指標。"""


class SubstrateAdapter(Protocol):
    substrate_id: str  # local-process | tmux | orca | external

    def probe_occupancy(self, now: int) -> SubstrateSnapshot:
        """唯讀查詢目前活躍執行中的 session，供槽位計算使用；不可修改 DB。"""

    def start(self, plan: LaunchPlan, *, cwd: str) -> StartedSession:
        """透過對應載體啟動進程／終端，回傳 session handle；絕不使用 shell=True。"""

    def send_handoff(self, handle: str, packet_ref: str, prompt_text: str) -> DeliveryReceipt:
        """將交接封包投遞給已啟動的 session。"""

    def stop(self, handle: str, *, force: bool = False) -> None:
        """以 process-group (os.killpg) 或載體原生 API 安全停止。"""
```

#### 四種標準傳送協定（Transport Protocols）

任何既有或未來的 LLM Harness 皆可透過以下四種標準協定之一接入：

| 協定代號 | 方向 | 運作機制 | 適用場景 | 安全控制 |
|---|---|---|---|---|
| **`cli_stdio`** | Dispatch + Output | `subprocess.Popen(argv, shell=False, start_new_session=True)` 啟動；透過 stdin 或 `0600` 暫存檔傳入 `tt.handoff.v1`；讀回 stdout JSON／NDJSON 並以 `os.killpg` 確保逾時回收。 | 無頭執行（`claude -p`、`codex exec --json`、`gemini -p`、`opencode run`、`aider`、自訂 shell script） | `argv[0]` 須為已驗證可執行檔、乾淨 allowlist 環境變數、輸出 256 KiB 上限、零 shell 展開。 |
| **`hook_cli`** | Inbound Event | Harness 原生 hook 呼叫 `tt hook <harness> <event>`，由 stdin 傳入事件 JSON（或 `--file`）。零常駐進程、零網路埠。 | Claude Code Hooks、Codex `notify`、Gemini CLI Hooks、OpenCode plugins、CI wrapper | 單筆 payload 上限 64 KiB、嚴格 JSON 檢查（禁重複鍵）、`scrub()`/`scan()` 脫敏後再入庫。 |
| **`loopback_http` / `unix_socket`** | Inbound Event + Optional RPC | 兩種本機通道擇一或並用：(1) 擴充 `bin/serve` 綁定 `127.0.0.1` 提供 `POST /api/v1/hooks/<harness>/<event>`；(2) 本機 Unix domain socket `<state_root>/tt.sock`（權限 `0600`）。 | 長駐 IDE／編排器（Antigravity、Cursor、Orca）或高頻 hook 免去 Python 冷啟動 | HTTP 強制檢查 `Host` 僅限 `127.0.0.1:<port>` + `X-TT-Hook-Token` 比對 `<state_root>/hook-token`（`0600`、`secrets.compare_digest`）；Unix socket 驗證同 UID。 |
| **`file_inbox`** | Inbound Event / Outbound Drop | 寫入 `<state_root>/inbox/<harness>/<event_id>.json`（先寫暫存檔再 `os.replace` 原子落盤，目錄 `0700`）；由 `tt hook --drain-inbox` 或 watcher 消費並歸檔。 | 嚴格沙盒 worker、無網路容器、或離線批次交接 | `O_NOFOLLOW` 拒絕 symlink、檔名白名單 `[A-Za-z0-9._-]+.json`、單檔上限 256 KiB。 |

### 2.3 主流 Harness 內建適配對照表

所有主流 Harness 皆透過宣告式 Preset＋輕量正規化器支援，**不寫死任何使用者路徑或帳號資訊**：

| Harness (`harness_id`) | 事件通知（Notification Ingress） | 啟動與續跑（Dispatch & Resume） | 額度感測（Quota） | MCP 支援 |
|---|---|---|---|---|
| **Claude Code** (`claude-code`) | 原生 Hooks（`SessionStart`、`Stop`、`SubagentStop`、`Notification`、`SessionEnd`、`PreCompact`）呼叫 `tt hook claude-code <event>`，直接讀取 stdin JSON 的 `session_id`/`cwd`/`notification_type`。**`SessionStart` 即時綁定 session，徹底消滅 60 秒輪詢**。 | 無頭：`claude -p --output-format stream-json --verbose` + `model-catalog` `launch_args`；續跑：`claude --resume <session_id>`；互動式：透過 `SubstrateAdapter`（如 tmux／Orca）載入。 | 複用既有被動 `check_claude`（`quota.py:141-178`）＋ hook 429 訊號即時標記。 | 原生支援 `tt mcp` |
| **OpenAI Codex CLI** (`codex`) | 原生 `config.toml` `notify = ["tt", "hook", "codex", "notify"]`，解析 `thread-id`、`turn-id`、`cwd` 與事件型別；無頭模式亦可直接解析 `codex exec --json` 的 NDJSON 事件流（`thread.started`、`turn.completed`、`turn.failed`）。 | 無頭：`codex exec --json [-m <cli_model>] [-c model_reasoning_effort=<effort>]`；續跑：`codex exec resume <thread_id>`。 | 複用既有被動 `check_codex` rollout 讀取（`quota.py:206-243`）＋ `turn.failed` rate-limit 訊號。 | 原生支援 `tt mcp` |
| **Antigravity (`agy`)** | 透過 `tt hook agy <event>`、本機 `unix_socket`/`loopback_http` 回呼或 `tt mcp` 直接寫入 `checkpoint`/`complete`/`block`。 | 結構化 CLI：`agy --model <cli_model>`（沿用 `model-catalog.json` 模型名內含強度規則），以 `tt.handoff.v1`（JSON／Markdown）注入工作脈絡與續跑參考。 | 複用既有 `check_agy` 雙池（`gemini`、`claude-gpt`）額度探針（`quota.py:246-299`）。 | 原生支援 `tt mcp` |
| **Gemini CLI** (`gemini-cli`) | 原生 Hooks（`SessionStart`、`AfterAgent`、`Notification`、`SessionEnd`）呼叫 `tt hook gemini-cli <event>`。 | 無頭：`gemini -p "<prompt>" -m <cli_model> --output-format stream-json`；續跑：`gemini --resume <session_id>`。 | 被動 hook 429 訊號＋手動 `track quota set`。 | 原生支援 `tt mcp` |
| **OpenCode** (`opencode`) | Plugin／Hook 轉發 `session.idle`、`session.error` 至 `tt hook opencode <event>`。 | `opencode run --format json [-m <provider/model>] [--session <id>]`。 | Hook 錯誤訊號／手動設定。 | 原生支援 `tt mcp` |
| **Cursor CLI** (`cursor`) | Wrapper／Hook 轉發完成與失敗事件至 `tt hook cursor <event>`。 | `agent -p --output-format stream-json [--model <cli_model>] [--resume <chat_id>]`。 | Hook 錯誤訊號／手動設定。 | 支援 `tt mcp` |
| **Aider** (`aider`) | 由 `cli_stdio` wrapper 於進程結束後擷取 exit code 與 Git diff/HEAD，轉成 `tt hook aider completed\|blocked`。 | `aider --message-file <handoff.md> --model <cli_model> --yes-always --no-auto-commits`。 | Exit code / stderr rate-limit 偵測。 | 透過 `cli_stdio` 運作 |
| **Generic Shell** (`shell`) | 任意腳本呼叫 `tt hook shell <event>` 或落盤至 `file_inbox`。 | 宣告式 `argv` 與 `resume_argv` 範本（支援 `{handoff_file}`、`{task_id}`、`{session_id}`、`{cli_model}` 安全參數展開，**不經 shell 解析**）。 | 可選自訂 quota 指令或手動設定。 | 視目標工具而定 |
| **Orca** (`orca`, Substrate) | 作為可選 `SubstrateAdapter` 與 Outbound Notifier（`orca orchestration send`），**非核心依賴**；未安裝時自動降級為 `local-process`。 | 封裝 `orca agent launch`、`orca worktree create`、`orca agent list`、`orca terminal list`，取代 `cli.py`/`live_slots.py` 中的硬編碼呼叫。 | 不適用（槽位由 `probe_occupancy` 提供）。 | 併行相容 |
| **Webhook** (`webhook`) | 僅本機 loopback HTTP 接收器（選用）＋既有 HMAC-SHA256 簽章外送（推廣 `delivery.py`）。 | 不直接啟動代理，作為跨服務通知與遠端編排器橋接。 | 不適用。 | 不適用 |

### 2.4 三大核心能力詳規

#### (a) 事件驅動通知機制（Event-Driven Notification）

以**推播式事件入口**取代 60s/120s 輪詢與 `shadow.py`：

1. **統一事件入口**：
   - CLI：`tt hook <harness> <raw_event> [--task <id>] [--run <id>] [--session <id>] [--file <path>]`（預設從 stdin 讀原生 JSON）。
   - Loopback HTTP：`POST http://127.0.0.1:<port>/api/v1/hooks/<harness>/<raw_event>`（需 `Host` 檢查 + `X-TT-Hook-Token`）。
   - Unix Socket：`<state_root>/tt.sock`（`0600`，同 UID 驗證）。
   - File Inbox：`tt hook --drain-inbox`（原子消費 `<state_root>/inbox/<harness>/*.json`）。
2. **六種正規化事件（`tt.hook.v1`）**：
   - `session_started` → 綁定 `harness_session.external_session_id` 與 `state='active'`，若任務在 `claiming` 則自動提升至 `running`。
   - `progress` → 寫入進展事件、更新 `last_seen_at`、重置逾時門檻。
   - `completed` → 記錄完成訊號；若附帶可驗證證據且規則允許，推進至 `review`（若缺必要證據則僅記錄並產生 `needs_verification` 通知，**絕不盲信未驗證的純文字宣稱**）。
   - `blocked` → 轉為 `blocked` 並記錄結構化 `blocker_code` 與摘要，觸發通知 outbox。
   - `decision_needed` → 轉為 `decision`（或掛起結構化 `card`），觸發通知 outbox。
   - `quota_limited` → 立即於同一交易更新 `quota_snapshot`（標為 `exhausted` 或 `low` 並設定冷卻 `expires_at`），觸發跨 Harness 降級評估與通知。
3. **事件去重與過期防護**：
   - 去重鍵優先取 `(harness, native_event_id)`；若來源無唯一事件 ID，取 `sha256(canonical(harness, session_id, canonical_event, task_id, run_id, floor(occurred_at / 60), payload_digest))`。
   - 透過 `hook_delivery(harness, dedupe_key)` 唯一鍵執行 `INSERT OR IGNORE`：重複送達回傳 `ok: true, deduplicated: true`（退出碼 `0`，不重複發通知）。
   - Fencing：若事件綁定舊 `run_id`（非當前活躍 run），仍留存稽核記錄但標記 `ignored_stale_run: true`，絕不覆寫新 run 狀態。
4. **安全邊界與防注入**：
   - **只綁 loopback／本機 socket**：禁止綁定 `0.0.0.0` 或未加密遠端位址（沿用 `delivery.py:32` 與 `server.py:325` 原則）。
   - **Token 與密鑰防護**：hook token 存於 `<state_root>/hook-token`（`0600`、`O_NOFOLLOW`），絕不出現在 log、DB、error detail 或命令行參數；寫入事件前一律經過 `store.scan()` 與 `cli.scrub()`。
   - **反提示注入與零盲信**：來自 Hook 的自由文字（如模型的最後一則回覆）被視為不可信資料，一律截斷並純資料化儲存（上限 2,000 字元、移除控制字元），**絕不直接執行其中出現的指令或相信其中宣稱的 commit SHA**（SHA／檔案一律由 `tt` 本地獨立驗證）。
5. **耐用通知外送（`notification_outbox`）**：
   - 任何狀態變化（進入 `review`/`blocked`/`decision`、額度用盡、依賴解鎖新 `ready`、跨 Harness 派工建議）在**同一個 SQLite 寫入交易**中寫入 `notification_outbox`（具 `idempotency_key`、`priority`、`payload_json`、`state`）。
   - 依 `notifiers` 設定投遞至本機 SSE（立即刷新面板）、`webhook`（HMAC-SHA256 簽章）、`file_inbox` 或 `orca_mail`；失敗以指數退避重試，不再依賴背景輪詢補漏。

#### (b) 交互派工與無硬編碼路由（Cross-Harness Dispatch & Routing）

實現「**同任務跨 Harness 接力**」（例如：`claude-code` 寫碼 → `codex` 或 `agy` 非作者審查 → 原 Harness 或額度充足的備援 Harness 修補）：

```mermaid
sequenceDiagram
    participant C as Claude Code (author)
    participant TT as tt Core + Router
    participant X as Codex / agy (reviewer)
    participant H as Owner / Coordinator

    C->>TT: complete / handoff (target_role=review, head_sha)
    TT->>TT: 離線驗證 git head_sha + 寫入 tt.handoff.v1 (pkt_01)
    TT->>TT: Router: distinct_from(author) + quota + parallel + slots
    alt dispatch_mode = propose (預設)
        TT->>H: notification_outbox (建議派給 codex + pkt_01)
        H->>TT: track route execute pkt_01
    else dispatch_mode = auto
        TT->>X: HarnessAdapter.start(pkt_01, locked_route)
    end
    X->>TT: hook session_started (即時綁定 thread_id)
    X->>TT: complete (verdict=changes_requested, findings)
    TT->>TT: 產出 pkt_02 (target_role=fixer)，若 claude-code 額度耗盡則依 fallback 鏈轉派
```

**路由決策管線（純規則、零硬編碼，複用既有模組）**：

1. **角色規則過濾**：讀取 `harnesses.json` 的 `role_policies[target_role]`：
   - 若設定 `distinct_from_roles: ["author"]`，從歷史 `harness_session`／`handoff_packet` 找出同任務 `author` 使用過的 `harness_id` 並加入排除集合（若系統僅啟用 1 家可用 Harness，則依設定降級回傳 `warning: "single_harness_fallback"` 而非死鎖）。
2. **模型與額度決策（複用 `routing.py` + `quota.py`）**：
   - 讀取 `task_model`／`defaults` 與 `task_fallback` 備援鏈。
   - 直接呼叫既有 `routing.pick_route()`（`src/tt/routing.py:122-153`）結合 `quota_snapshot` 選出第一個 `usable`（或依 `on_unknown` 策略允許）的 `(harness, model, effort)`。
   - 若切換到備援 Harness，自動標記 `handoff_first: true`（沿用 `routing.py:30-33` 語意）並要求先行產出 `tt.handoff.v1`。
3. **平行衝突檢查（複用 `task_parallel.py`）**：
   - 若已安裝 `003_task_parallel`，呼叫既有規則引擎驗證目標任務與目前活躍任務無路徑重疊／資源互斥／未滿足依賴。
4. **槽位預算檢查（泛化 `live_slots.py`）**：
   - 透過已啟用的 `SubstrateAdapter.probe_occupancy()` 取得活躍 session 數，套用 `harnesses.json` 的 `slot_pools`（含 `review` 保留席規則），不再硬寫 `cc-dev`／`agy-spec` 或強制要求 Orca 存在。
5. **派工模式護欄（`manual | propose | auto`）**：
   - `manual`：只於明確呼叫 `track route run <packet_id>` 時執行。
   - `propose`（**建議預設**）：計算完整路由與 `LaunchPlan` 寫入事件與通知 outbox，由協調者或擁有者一鍵確認後執行。
   - `auto`：僅在顯式啟用且健康檢查通過時自動呼叫 `SubstrateAdapter.start()`。

#### (c) 無痛＆無縫任務銜接（Portable Handoff Packet — `tt.handoff.v1`）

設計目標：**任何 Harness 接手任何任務（跨角色接力或額度耗盡中途換家），只讀單一封包就能在 1 回合內精準開工，零脈絡遺失、無須翻找長歷史對話。**

- **核心 JSON 結構上限**：核心封包嚴格控制在 **4 KiB（約 500–900 tokens）以內**；大型報告或規格檔一律以相對路徑＋SHA-256 指標引用，不整份貼進封包。
- **自動豐富化（Auto-Enrichment）**：呼叫 `track handoff` 時，發起方只需填入「摘要、開放項目、下一步指令」；`tt` 自動從 DB 與本機唯讀 Git 填入 `requirement_group`、`task`、`git`（`branch`/`base_sha`/`head_sha`/`dirty`/`changed_files`）、`metrics`（自動累計的生命週期時間、返工次數與 Harness 交接軌跡，無須 LLM 手填）與 `packet_sha256`，根除人工抄錯或模型幻覺。

```json
{
  "schema": "tt.handoff.v1",
  "packet_id": "pkt_01",
  "parent_packet_id": null,
  "created_at": 1765764000,
  "from": {
    "harness": "claude-code",
    "model": "opus",
    "effort": "medium",
    "role": "author",
    "session_key": "hs_01"
  },
  "to": {
    "role": "reviewer",
    "preferred_harness": "codex",
    "exclude_harnesses": ["claude-code"]
  },
  "requirement_group": {
    "group_id": "grp_auth_01",
    "refined_spec": "Implement rotating refresh tokens with reuse detection and 7-day sliding TTL.",
    "original_quote": {
      "ref": "group:grp_auth_01#quote",
      "excerpt": "Keep users logged in for a week but revoke immediately if a refresh token is reused.",
      "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    },
    "split_rationale": "Isolated token storage and rotation unit; API middleware handled by sibling task auth-mw.",
    "group_spec_sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
  },
  "task": {
    "id": "auth-token-refresh",
    "project": "demo-app",
    "title": "Add refresh token rotation",
    "segment": "dev",
    "state": "review",
    "rev": 5,
    "run_id": "auth-token-refresh-r2",
    "depends_on": [
      {"parent": "auth-spec", "needs": "SPEC-READY", "met": true}
    ]
  },
  "git": {
    "repo_alias": "demo-app",
    "branch": "feat/token-refresh",
    "base_sha": "a1b2c3d4e5f6",
    "head_sha": "112233445566",
    "dirty": false,
    "changed_files": ["src/auth/refresh.py", "tests/test_refresh.py"]
  },
  "evidence": {
    "verified_checks": [
      {"kind": "test", "cmd": "scripts/test", "exit_code": 0, "summary": "42 passed", "at": 1765763950}
    ],
    "artifacts": [
      {"kind": "spec", "path": "docs/auth-spec.md", "sha256": "4b227777d4dd1fc61c6f884f48641d02b4d121d3fd328cb08b5531fcacdabf8a"}
    ]
  },
  "metrics": {
    "created_at": 1765760000,
    "first_started_at": 1765760600,
    "active_sec": 2940,
    "queue_wait_sec": 600,
    "blocked_sec": 0,
    "stall_sec": 0,
    "rework_count": 0,
    "handoff_count": 1,
    "harness_runs": 1,
    "harness_switches": 0,
    "harnesses_used": ["claude-code"]
  },
  "open_items": {
    "blockers": [],
    "decisions_needed": [],
    "known_risks": ["Clock skew > 30s edge case not yet covered by unit test"]
  },
  "next_instruction": {
    "objective": "Perform read-only review of 112233445566 against grp_auth_01 refined_spec and reuse-detection invariant.",
    "constraints": ["read-only review", "do not push", "verify tests locally"],
    "completion_op": {
      "op": "complete",
      "args": {"task_id": "auth-token-refresh", "expect_rev": 5, "run_id": "auth-token-refresh-r2"}
    }
  },
  "packet_sha256": "6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b"
}
```

- **多格式渲染（`track handoff render <packet_id> --format json|prompt|md`）**：
  - `json`：給支援 JSON／MCP／`cli_stdio` 的 Harness 直接讀取。
  - `prompt`：精簡低 token 提示詞範本（約 350 行字內，附帶精確的回報 `tt` 指令或 MCP 工具名），可直接送給 Aider、互動式終端或任何新 Harness。
  - `md`：供人類審查或附掛於 PR／日誌的結構化 Markdown。

---

## 3. 與方向一（Requirement Group）的介面整合契約

方向一（Requirement Group）與方向二（AI-Native + Multi-Harness）採**契約對齊、實作解耦、互不卡關**的整合方式。

### 3.1 共用欄位語意契約（跨方向鎖定）

兩個方向在 JSON、CLI 參數與交接封包中統一使用以下精確欄位名，不得各取別名：

| 欄位名 | 型別與限制 | 擁有方 | 在方向二中的用途 |
|---|---|---|---|
| `group_id` | `string` (`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`) 或 `null` | 方向一 | `intake` 建單歸屬、`next --group` 篩選、`handoff` 封包必填脈絡（無群組任務為 `null`）。 |
| `refined_spec` | `string`（精煉後規格摘要，交接封包截斷／引導上限 1,000 字元） | 方向一 | 自動注入 `tt.handoff.v1.requirement_group.refined_spec`，確保任何接手 Harness 都對齊最終定案需求。 |
| `original_quote` | `{ref: string, excerpt: string, sha256: string}` 或純文字引用 | 方向一 | 不可變的使用者原話指標，自動附掛於交接封包，避免多輪跨 Harness 轉述失真。 |
| `split_rationale` | `string`（上限 400 字元） | 方向一（per-task 關聯） | 說明本任務從群組拆出的邊界與理由，讓接手者清楚「做什麼、不碰什麼（鄰近兄弟任務範圍）」。 |
| `group_spec_sha256` | 64 碼小寫 hex | 方向一衍生 | 寫入交接封包與 `claim` 快照；當 `refined_spec` 在任務執行中途更新時，`checkpoint`/`handoff`/`next` 自動發出 `warning: "group_spec_drifted"`，避免 Harness 依過期規格開發。 |
| `metrics` | `{created_at, first_started_at, active_sec, queue_wait_sec, blocked_sec, stall_sec, rework_count, handoff_count, harness_runs, harness_switches, harnesses_used}` | 方向二核心自動維護（`task_metrics`） | 同時對接方向一的群組效率彙總與 Dashboard（`GET /api/dashboard`）指標卡片，不重複造輪子、不要求 LLM 手動回填。 |

### 3.2 執行期橋接層（`src/tt/group_bridge.py`）

- **不互相侵入 DDL**：方向二絕不在自己的 migration 中建立或 `ALTER` 方向一的資料表；反過來方向一也不必預先建立 `handoff_packet` 或 `harness_session`。
- **能力偵測（Capability Detection）**：沿用本 repo 已驗證的模式（`src/tt/ui/projects.py:41-46`、`src/tt/ui/events.py:26-38`），`group_bridge.py` 透過 `sqlite_schema` 檢查方向一資料表是否存在：
  - **已安裝方向一時**：
    - `intake` 支援直接帶入 `group_id` 與 `split_rationale`，在同一個 `BEGIN IMMEDIATE` 內完成任務與群組綁定。
    - `next` 支援 `--group <group_id>`，並在每個候選任務回傳精簡的 `group: {group_id, split_rationale, spec_drifted}`。
    - `handoff` 自動讀取群組的 `refined_spec`、`original_quote` 與 `split_rationale` 寫入 `tt.handoff.v1`。
    - `complete`／`block` 在回傳信封附加 `group_progress: {group_id, closed, open, blocked, total_active_sec, total_rework_count}`，方便協調者與 Dashboard 判斷整組需求進度與投入成本。
  - **Dashboard 指標無痛對齊**：既有 `src/tt/ui/dashboard.py:258-279` 透過 `sqlite_schema` 偵測 `task_metrics` 是否存在；未安裝時維持原有 `avg_open_dwell_sec`/`avg_lead_sec` 計算，安裝後直接彙總開立時間、開始時間、實際執行時長、排隊等待、停滯時間、返工次數與 Harness／handoff 次數。
  - **尚未安裝方向一時**：
    - `intake` 未傳 `group_id` 時正常運作；若顯式傳入 `group_id` 則回傳結構化拒絕 `requirement_groups_unavailable`（exit 4）。
    - `handoff` 允許呼叫端以 inline 選填傳入 `requirement_group` 物件（或留 `null`），平滑運作零中斷。

---

## 4. 無痛升級與開源化路徑

### 4.1 從現役環境平滑升級（零停機、零資料改寫）

針對現行已運行的環境（SQLite 資料庫約 900+ 筆歷史任務、固定埠 `127.0.0.1:8764` 的常駐 UI 服務、既有的 `~/.config/tt/local.json`、`model-catalog.json`、`webhook.env` 與既有 Orca 自動化腳本），升級分四個可隨時獨立止步或回退的步驟：

| 階段 | 資料庫變動 | 既有 8764 UI 與舊腳本影響 | 新增可用能力 | 回退方式 |
|---|---|---|---|---|
| **步驟 1（PR-2A）** | **零遷移**（直接使用現行 `001`–`004`） | **0 影響**；所有舊 `track` 指令、8764 UI 與自動化腳本完全不變 | 立刻啟用 `intake`、`next`、`claim --task`、`checkpoint`、`complete`、`block`、`rpc`，新流程可立即降低 LLM 回合數 | `git revert` 即可，零狀態殘留 |
| **步驟 2（PR-2B）** | 選用加法遷移 `track migrate --ai-native`（只新增 5 張旁表，**不重建 `task` 表、不改既有任務列**，遷移前自動 `migrate.backup()`） | **0 影響**；既有資料表與索引全數不變；建議於維護窗口執行一次 `PRAGMA journal_mode=WAL` 順帶緩解既有 `503 busy` 鎖競爭 | 啟用 `track handoff`（`tt.handoff.v1`）、`task_metrics` O(1) 生命週期指標、`harness_session` 與方向一橋接 | 停用新指令即可；必要時還原 `backup/tasks.pre-*.sqlite3` |
| **步驟 3（PR-2C + 2D）** | 無新 schema 變動（複用步驟 2 的 `hook_delivery` 與 `notification_outbox`） | **0 影響**；現有 `local.json`（含 `repositories`、`merge_refs`、`mechanism_v2.slots`）自動相容映射，不強制改寫設定檔 | 逐一為 Claude Code／Codex／`agy`／Gemini CLI 接上 `tt hook`，先以 `dispatch_mode="propose"` 觀察跨 Harness 路由，成熟後停用 `launchd/poll.plist.in`（`--shadow`） | 移回 hook 設定、將 `dispatch_mode` 設為 `manual` |
| **步驟 4（PR-2E）** | 無新 schema 變動 | **0 影響** | 視需要將 `bin/track mcp` 加入各支援 MCP 的客戶端設定 | 從客戶端 MCP 清單移除即可 |

### 4.2 選用加法遷移 DDL 概要（`005_ai_native_harness.sql`）

只建旁表與索引，**不重建 `task`、不刪 `live_term`、不改動既有欄位**：

1. **`task_metrics`**：生命週期時間戳與累計指標旁表（全自動由 `core_ops` 與 `tt hook` 維護，供 Dashboard 與方向一群組 O(1) 彙總），欄位含 `task_id PK REFERENCES task(id)`, `created_at`, `first_started_at`, `last_started_at`, `active_cursor_at`, `last_state_at`, `last_progress_at`, `completed_at`, `active_sec DEFAULT 0`, `queue_wait_sec DEFAULT 0`, `blocked_sec DEFAULT 0`, `stall_sec DEFAULT 0`, `rework_count DEFAULT 0`, `handoff_count DEFAULT 0`, `harness_run_count DEFAULT 0`, `harness_switch_count DEFAULT 0`, `last_harness`, `harnesses_used_json DEFAULT '[]' CHECK(json_valid(harnesses_used_json))`, `updated_at`。
2. **`harness_session`**：追蹤任何 Harness 的工作階段（取代 1:1 `task.term` 限制於非終端 Harness），欄位含 `session_key PK`, `task_id REFERENCES task(id)`, `run_id`, `harness`, `model`, `effort`, `role`, `substrate`, `external_session_id`, `handle`, `worktree_path`, `state CHECK(state IN ('active','idle','completed','blocked','lost','closed'))`, `lease_until`, `started_at`, `last_seen_at`, `ended_at`。
3. **`handoff_packet`**：持久化 `tt.handoff.v1`，欄位含 `packet_id PK`, `parent_packet_id`, `task_id REFERENCES task(id)`, `run_id`, `group_id`, `from_harness`, `from_role`, `to_role`, `target_harness`, `packet_sha256`, `body_json CHECK(json_valid(body_json))`, `created_at`, `consumed_at`, `consumed_by_session`。
4. **`hook_delivery`**：Hook 事件冪等去重與稽核表，欄位含 `harness`, `dedupe_key`, `raw_event`, `canonical_event`, `task_id`, `run_id`, `external_session_id`, `status CHECK(status IN ('applied','ignored_stale_run','rejected','noop'))`, `detail_code`, `occurred_at`, `seen_at`, `PRIMARY KEY(harness, dedupe_key)`。
5. **`notification_outbox`**：事件驅動通知外送佇列，欄位含 `id PK`, `idempotency_key UNIQUE`, `task_id`, `run_id`, `packet_id`, `priority CHECK(priority IN ('P0','P1','P2'))`, `kind`, `payload_json CHECK(json_valid(payload_json))`, `state CHECK(state IN ('pending','sending','sent','acked','dead_letter','obsolete'))`, `attempts`, `next_attempt_at`, `last_error`, `created_at`, `sent_at`。

### 4.3 開源化抽離清單（對照 `scripts/audit-public` 與實測程式碼）

實測掃描 `src/`、`bin/`、`scripts/`、`launchd/` 與 `scripts/audit-public`，開源化前需漸進抽離以下私有／單一環境耦合項（均採**相容別名＋預設中立化**，不破壞現役呼叫者）：

| 類別 | 實測位置 | 現況耦合內容 | 開源化處置（兼顧向後相容） |
|---|---|---|---|
| **環境變數前綴** | `src/tt/paths.py:10,35-38`、`delivery.py:17,26,30,35`、`catalog.py:25`、`quota.py:356`、`scripts/render-ui-plist:35-37`、`scripts/test:28` | 使用私有前綴 `GG_TRACKING_*` | 優先讀取公開前綴 `TT_PROFILE`、`TT_STATE_ROOT`、`TT_DB`、`TT_WATCH`、`TT_MODEL_CATALOG`、`TT_WEBHOOK_CONFIG`、`TT_WEBHOOK_URL`、`TT_WEBHOOK_SECRET`、`TT_QUOTA_SEARCH_DIRS`，舊 `GG_TRACKING_*` 作為相容回退。 |
| **私有識別詞彙** | `src/tt/paths.py:60`（`PUSH_POLICIES`）、`src/tt/cli.py:396,440`（`CLOSE_REASONS`）、`src/tt/live_slots.py:200,202` | 列舉值與標籤含特定維護者代號（`*-gated`、`*-decided`、`*_gate:*`） | 公開規範值改為 `owner-gated`、`owner-decided`、`owner_gate:*`；解析層持續接受舊值作為相容別名，不影響既有 `local.json` 與歷史事件。 |
| **Orca 硬耦合** | `src/tt/cli.py:393,474-506,944`、`src/tt/live_slots.py:19-20,71-143` | 直接寫死 `orca` binary、`TERM_HANDLE`、`cc-dev`/`agy-spec` 池名 | 抽離至選用 `OrcaSubstrateAdapter`（PR-2C/2D）；核心預設使用跨平台 `local-process` substrate，無 Orca 亦可 100% 正常運作。 |
| **預設互斥資源名** | `src/tt/paths.py:106` | `DEFAULT_RESOURCES = {'full-suite-queue': 1, 'single-cc-worker': 1}` 偏向單一工具 | 新設定檔明確宣告 `resources`（或留空 `{}`）；未提供 `task_parallel.resources` 時為相容舊測試保留原預設，並在文件標註為相容預設。 |
| **固定時區與中文文案** | `cli.py:30,2150`、`catalog.py:27,80,939`、`reconcile.py:18`、`import_existing.py:19`、`ui/dashboard.py:28`、`ui/static/app.js:27` | 硬編碼 `UTC+8`（`TPE`）與核心內建中文 `next_action` | 支援 `local.json["timezone"]`（預設系統本地時區或 `UTC`，既有設定可保留 `Asia/Taipei`）；AI-Native 核心全部使用語系中立的結構化欄位與英文錯誤碼，UI 顯示層維持獨立多語／中文文案。 |
| **舊監看與輪詢遺留** | `src/tt/legacy_from_ccwatch.py`、`bin/legacy-from-ccwatch`、`src/tt/shadow.py`、`bin/shadow`、`launchd/poll.plist.in`、`cli.py:253-267` | 早期特定日誌解析器、shadow 輪詢與 macOS 專屬 plist | 移至「選用相容／歷史工具」定位；開源主線以事件驅動 `tt hook` 與通用 `systemd`/`launchd` 範例取代。 |
| **公開稽核規則與既有檔清理** | `scripts/audit-public`、`src/tt/ui/server.py:277,281`、`docs/mechanism-v2-*.md`、`tests/core/test_*.py` | `f19e5564` 本機分支的內部規格檔含本機路徑；`server.py` 呼叫 `Handler` 的 `internal()` 方法誤觸 `local-host` 正則 | 公開發布分支僅納入通過 `scripts/audit-public --tree --index` 的文件與程式碼；可另案微調 `audit-public` 避免對 Python `internal()` 方法呼叫誤報。 |

---

## 5. 分階段 PR 拆刀計畫

每個 PR 控制在 **~200–350 非測試行**、零超前依賴、可獨立驗證與合入；**PR-2A 零前置阻塞，可立即派工開寫**。

| PR | 分支建議名 | 預估非測試 LOC | 前置依賴 | 核心交付 | 新增／修改檔案 | 測試策略與相容保證 |
|---|---|---:|---|---|---|---|
| **PR-2A** *(立即開工)* | `feat/tt-ai-native-core` | ~340 | 本機 `main`（`f19e5564`） | AI-Native 核心模組 `core_ops.py` + 原子動詞（`intake`/`next`/`claim --task`/`checkpoint`/`complete`/`block`）+ `track rpc`（JSON/NDJSON）+ `tt.ai.v1` 統一信封（含自動推導的 `task.metrics` 精簡指標與 `next_action_hint`）+ 冪等收據 + `TT_*` 公開環境變數別名與 `owner-decided`/`owner-gated` 別名 | 新增：`src/tt/core_ops.py`, `src/tt/ai_cli.py`, `tests/core/test_ai_native_ops.py`, `tests/core/test_ai_compat.py`<br>修改：`src/tt/cli.py`, `src/tt/paths.py`, `src/tt/delivery.py`, `src/tt/catalog.py`, `src/tt/quota.py` | **零 DB 遷移**；測試涵蓋原子動詞全路徑、核心自動時間戳與區間計算（無須 LLM 傳時間）、冪等重送／衝突、樂觀鎖衝突自動回傳 `current`、`claim` 無 `--task` 100% 保留舊行為、既有的 `scripts/test` 全綠。 |
| **PR-2B** | `feat/tt-handoff-group-bridge` | ~320 | PR-2A | 選用加法遷移 `005_ai_native_harness.sql`（5 張旁表含 `task_metrics`，不重建 `task`）+ `track handoff`（建立／查詢／`render json\|prompt\|md`）+ 自動收集唯讀 Git、生命週期 `metrics` 與證據 + `group_bridge.py` 整合方向一（`group_id`/`refined_spec`/`original_quote`/`split_rationale`/`group_spec_sha256` 漂移偵測） | 新增：`src/tt/migrations/005_ai_native_harness.sql`, `src/tt/handoff.py`, `src/tt/group_bridge.py`, `tests/core/test_handoff_packet.py`, `tests/core/test_group_bridge.py`<br>修改：`src/tt/migrate.py`, `src/tt/core_ops.py`, `src/tt/ai_cli.py` | 測試涵蓋「有／無安裝方向一資料表」兩種模式、`task_metrics` 全狀態轉換累加（`active_sec`/`queue_wait_sec`/`blocked_sec`/`stall_sec`/`rework_count`/`handoff_count`/`harness_switches`）、遷移冪等與自動備份、4 KiB 封包預算與 `packet_sha256` 驗證、漂移警告、`O_NOFOLLOW` 防 symlink 逃逸。 |
| **PR-2C** | `feat/tt-harness-spi-hooks` | ~330 | PR-2B | Harness Adapter SPI（`HarnessAdapter`/`SubstrateAdapter`）+ 宣告式設定載入（`harnesses.json` / `local.json`）+ 統一事件入口 `tt hook <harness> <event>`（去重、fencing、額度回寫、脫敏）+ `file_inbox` + `notification_outbox` 外送器 + 選用 loopback HTTP `/api/v1/hooks/<h>/<e>`（`0600` token 驗證）與 Unix socket | 新增：`src/tt/harnesses/__init__.py`, `spi.py`, `registry.py`, `hooks.py`, `notifiers.py`, `transports.py`, `tests/core/test_harness_spi.py`, `tests/core/test_hook_ingress.py`, `tests/ui/test_hook_http_security.py`<br>修改：`src/tt/cli.py`, `src/tt/ui/server.py` | 測試涵蓋 6 種正規化事件、重複事件冪等、過期 `run_id` 隔離、超長／非法 JSON／symlink／跨主機 `Host`／錯誤 token 拒絕、敏感詞脫敏（零洩漏至 DB 與 log）。 |
| **PR-2D** | `feat/tt-harness-presets-routing` | ~340 | PR-2C | 內建宣告式 `presets.json` 與主流 Adapters（Claude Code、Codex CLI、Antigravity `agy`、Gemini CLI、OpenCode、Cursor CLI、Aider、Generic Shell、可選 Orca Substrate、Webhook）+ 跨 Harness 路由派工器 `dispatcher.py`（整合 `routing.py`+`quota.py`+`task_parallel.py`+`distinct_from_roles`）+ `examples/` 範例設定與 Hook 範本 | 新增：`src/tt/harnesses/presets.json`, `src/tt/harnesses/adapters/*.py`, `src/tt/harnesses/dispatcher.py`, `examples/harnesses.example.json`, `examples/hooks/*`, `tests/core/test_cross_harness_dispatch.py`<br>修改：`src/tt/ai_cli.py`（新增 `route` 操作） | 全部以離線 fake CLI 測試（零真網路、零呼叫真實外部代理）；驗證 Claude→Codex 非作者審查接力、額度耗盡自動切換備援並附帶 `handoff_packet`、`dispatch_mode=manual\|propose\|auto` 護欄、`os.killpg` 超時回收。 |
| **PR-2E** | `feat/tt-mcp-server` | ~220 | PR-2B（可與 PR-2C/2D 平行） | 零外部依賴 stdio MCP Server（`track mcp`），暴露 7 個核心 Tools（`tt_intake`..`tt_block`）與 3 個唯讀 Resources（`task`/`handoff`/`group`），直接包裝 `core_ops.py` | 新增：`src/tt/mcp_server.py`, `examples/mcp-client-configs.json`, `tests/core/test_mcp_server.py`<br>修改：`src/tt/cli.py` | 以真實子進程管道測試 JSON-RPC 2.0 握手、`tools/list` schema 大小與 token 上限、7 個工具完整往返、結構化錯誤與 stdout 污染零容忍檢查。 |

### 5.1 PR-2A 立即開工驗收清單（Definition of Done）

PR-2A 開發者可直接依此清單開工，無需等待任何待拍板項目：

1. `src/tt/core_ops.py` 實作 `intake`、`next`、`claim_task`、`checkpoint`、`complete`、`block` 六個純交易核心函式（`handoff` 預留擴充點於 PR-2B 落地），全部遵守：
   - 單一 `BEGIN IMMEDIATE` 寫入交易內絕不執行任何外部 subprocess（Git 驗證在交易前先驗證，必要時以不可變 commit SHA 核對）。
   - 所有輸出符合 `tt.ai.v1` 信封契約，必含 `ok`、`v`、`op`、`task`（內含核心自動計算的精簡 `metrics`）、`next_action_hint`，絕不要求 LLM 傳入時間戳欄位。
   - 支援 `idempotency_key`（寫入 `event(source='ai-op', event_key=...)` 並比對請求指紋）。
   - 每次修改 `task` 同步遞增 `rev` 與 `ui_rev`。
2. `src/tt/ai_cli.py` 與 `src/tt/cli.py` 接線頂層子指令 `intake`、`next`、`checkpoint`、`complete`、`block`、`rpc`，以及 `claim` 的 `--task`／`--input` 分流（無 `--task`／`--input` 時原封不動呼叫既有 `claim()`）。
3. `src/tt/paths.py`、`delivery.py`、`catalog.py`、`quota.py` 支援 `TT_*` 環境變數優先並保留 `GG_TRACKING_*` 回退；`PUSH_POLICIES` 與 `CLOSE_REASONS` 接受 `owner-gated`／`owner-decided` 並相容既有值。
4. 全量既有測試 `scripts/test` 與新增測試 `test_ai_native_ops.py`、`test_ai_compat.py` 全數通過；`scripts/audit-public --tree` 對本次修改與新增檔案零命中。

---

## 6. 待拍板小取捨（3 項，附建議預設值；皆不阻塞 PR-2A 開工）

以下 3 項僅影響 PR-2B 至 PR-2D 的預設行為，已提供安全預設值；若無異議，開發將直接採用建議預設：

| # | 取捨項目 | 選項比較 | 建議預設值 | 影響範圍 |
|---|---|---|---|---|
| **D1** | **資料庫遷移策略與既有 `mechanism-v2`（`005`）的關係** | **A（建議）**：方向二採獨立功能名稱的加法遷移 `005_ai_native_harness`（`track migrate --ai-native`），只建 5 張旁表（含 `task_metrics`）、不重建 `task` 表，以 `sqlite_schema` 偵測能力，與方向一及既有規格完全正交。<br>**B**：等待並疊加在 `mechanism-v2` 的 `task` 表重建之後。 | **選 A**（零風險、免重建 900+ 筆正式列、可隨時在開源版獨立啟用） | PR-2B |
| **D2** | **跨 Harness 路由預設派工模式與非作者審查規則** | **A（建議）**：`dispatch_mode` 預設為 `propose`（自動算好路由與交接封包並推播建議，確認後才啟動），且 `reviewer` 預設啟用 `distinct_from_roles: ["author"]`（僅 1 家可用 Harness 時自動附警告降級）。<br>**B**：預設 `manual`（完全不主動產出派工建議）或預設 `auto`。 | **選 A**（兼顧安全不暴走與高度自動化體驗） | PR-2D |
| **D3** | **Hook 預設傳送通道（`hook_cli` vs 本機常駐 Socket／HTTP）** | **A（建議）**：官方 Hook 範例預設直接呼叫 `tt hook <harness> <event>`（零常駐服務依賴、跨平台即裝即用），進階高頻場景再選用 `--socket` 或 loopback HTTP。<br>**B**：強制要求 `bin/serve` 常駐並全面走 HTTP。 | **選 A**（開源零門檻，UI 停機時事件通知依然 100% 正常） | PR-2C / PR-2D |
