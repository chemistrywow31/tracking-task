---
name: pipeline-builder
description: 透過 5 題結構化訪談為 tracking-task (tt) 設計自訂動態流水線藍圖（3 至 8 站工作坊），輸出符合 Schema v1 的 JSON、驗證並寫入 ~/.config/tt/pipelines.json，即時熱更新本機 8-bit 實況看板。
---

# `pipeline-builder` — tt 動態流水線藍圖訪談設計器

透過簡潔的 5 題訪談決策樹，為任何團隊或個人工作流（軟體開發、內容影音、研究分析、案件審查、日常營運／行銷或自訂流程）打造專屬的 **3 至 8 站**工作坊藍圖，並直接寫入本機設定檔 `~/.config/tt/pipelines.json`，讓 `tt` 實況看板透過 SSE 即時熱更新生效。

> **重要定位**：內建的 `software-factory`（7 站軟體工程產線）只是開箱即用的**預設範本（Default Preset），絕非寫死上限**。所有非軟體工作坊一律預設關閉軟體感測（`sensing.worktree_roles = false`、`sensing.pr_ci = false`），不強迫 Git、PR 或 CI。

## 執行模式與基本紀律

1. **互動模式（使用者在場）**：**一次只問一題**，每題附清楚的編號選項與「建議預設」；不跳題、不一口氣丟出 5 題清單。先用 `python3 -m tt.ui.pipelines list` 查閱目前既有藍圖與專案綁定，能由現況判斷的資訊不要重複詢問。
2. **無人／批次模式（例如簡報腳本或單次需求描述）**：依需求描述自動推導 Q1 至 Q5 決策，在總結中逐項標明「推導假設」，依然完整執行驗證、寫入與預覽輸出。
3. **安全與可攜紅線**：
   - 藍圖設定檔一律存於本機外部路徑 `~/.config/tt/pipelines.json`（或環境變數 `TT_PIPELINES_PATH` 指定路徑），**嚴禁將個人設定檔提交進專案 Git 版本庫**。
   - 藍圖名稱、站點名稱與關鍵字**不可填寫電腦資料夾路徑、機密金鑰或個人私密資訊**。
   - 預設內建的 `software-factory` 黃金基線受保護不可覆寫或刪除；若要微調軟體工程產線，請另取新 `id`（例如 `software-lite`）。
   - 全程採用繁體中文與純文字標示，不使用表情符號。

---

## 5 題逐題訪談決策樹

### Q1：場景與工作類型

先確認使用者想打造的工作坊定位（提醒：內建 `software-factory` 7 站僅為預設範本，非軟體情境 B／C／D 與非程式類 E 一律預設 `sensing.worktree_roles = false`、`sensing.pr_ci = false`），再決定後續預設骨架：

- **A. 軟體工程變體**（例如精簡 3 站快修、4 站原型、預設 7 站軟體產線，或 8 站含合規／預發布）
- **B. 內容影音製作**（選題調研 -> 腳本撰寫 -> 剪輯後製 -> 校稿終審 -> 上架發布，可依需求擴至 5–8 站）
- **C. 研究分析／案件審查**（資料蒐集 -> 深度分析 -> 同儕覆核 -> 結案定稿）
- **D. 輕量營運與行銷作業**（收件分派 -> 專案執行 -> 完成歸檔，或企劃 -> 製作 -> 審核 -> 上線）
- **E. 完全自訂工作流（3 至 8 站）**（請用一句話說明起點、關鍵關卡與終點核心交付物）

> **互動建議**：若使用者已在指令中提到領域（例如「幫我做一個 Podcast 製作流水線」），可直接確認 Q1 歸類並附帶推薦草案直接進入 Q2。

---

### Q2：站點設計（3 至 8 站）

依 Q1 結果先**主動端出一份推薦站點草案**（包含站點數、每站 `key`、中文全稱 `label` 與 2 至 4 字簡稱 `short_label`），請使用者確認或調整：

- 站點總數須介於 **3 至 8 站**之間。
- **最後一站固定為終點交付站**（`staffing: "terminal"`、`state_hint: "closed"`），不設緩衝貨架。
- 每個工作站（非最終站）可填寫 2 至 8 個領域關鍵字 `keywords`（供無明確 `--stage` 標籤時自動歸位）與緩衝貨架名稱 `shelf_label`（例如 `待剪輯貨架`）。
- 檢查每站 `key` 必須為小寫英數字、底線或連字號（1 至 25 字）且全藍圖不重複。

---

### Q3：人力模型、房間積木與場景主題

逐站決定像素工坊中要呈現的空間配置與人員站位：

1. **人力模型（`staffing`）**：
   - `singleton`：單例總控／專責審查位（畫面上固定 1 名專屬角色，例如總編、指揮官、審核官、實驗室工程師）。
   - `per_project`：多專案員工工位（每個綁定至此工作坊的專案都會分配 1 名專屬機器人，超過 8 個專案自動啟用多樓層 `1F/2F` 切換）。
   - `terminal`：僅限最後一站（自動出貨／發布口）。
2. **像素房間積木（`room`，5 種可自由混搭）**：
   - `exec_suite`：指揮統籌室（白板與藍圖桌，適合第 1 站規劃／選題／收件）。
   - `multi_desk`：多專案工位（多排工作桌，推薦搭配 `per_project` 站點）。
   - `studio_lab`：製作測試站（製作台與儀器架，適合後製、實驗、測試或分析）。
   - `review_gallery`：檢閱評審館（審閱台與看板，推薦搭配 `state_hint: "review"`）。
   - `publish_gate`：上架發佈門（輸送帶出口與交付閘門，推薦用於最後一站）。
3. **階段狀態提示（`state_hint`）**：
   - 一般作業站選 `running`；審核／核稿關卡選 `review`；最後一站固定選 `closed`。
4. **場景主題（`theme`）**：
   - 目前預設填 `"factory"`（8-bit 像素工坊）；Schema 亦預留 `"office"` 供後續辦公室主題切換。

---

### Q4：快車道與感測開關

確認流程例外規則與軟體感測器：

1. **快車道跳站（`fast_tracks`）**：
   - 詢問小型或低風險任務（例如 `["C0", "C1"]`）是否可在進度條顯示「精簡直出」並允許跳過 `state_hint: "review"` 的審核站；若不需要快車道，填入空陣列 `[]`。
2. **軟體開發感測開關（`sensing`）**：
   - `worktree_roles`：是否根據本機 Git worktree 與開發執行器自動推論角色與活躍工位。
   - `pr_ci`：是否根據 PR 與 CI 狀態自動將任務導向測試／警示站。
   - **建議預設**：**非軟體工程工作坊兩項一律設為 `false`**，避免與軟體分支規則互相干擾；僅軟體工程變體才依需求設為 `true`。

---

### Q5：預覽確認、綁定專案並寫入生效

在正式寫入本機設定前，務必輸出以下兩項給使用者確認：

1. **ASCII 站點流向圖**（純文字呈現站數、房間、人力與狀態流向）：

```text
[01 選題調研] (singleton / exec_suite / running)
      |
      v
[02 腳本撰寫] (per_project / multi_desk / running)
      |
      v
[03 剪輯後製] (per_project / studio_lab / running)
      |
      v
[04 校稿終審] (singleton / review_gallery / review)
      |
      v
[05 上架發布] (terminal / publish_gate / closed)
```

2. **完整藍圖 JSON 預覽**，並詢問使用者「要將哪些專案代號綁定到此工作坊？（可填逗號分隔清單，例如 `podcast,yt-main`，或先留空稍後於 UI 員工名冊綁定）」。

3. **驗證並寫入本機設定檔**（使用臨時檔案執行，完成後自動清除暫存）：

```sh
TMP_BP="$(mktemp "${TMPDIR:-/tmp}/tt-blueprint.XXXXXX.json")"
trap 'rm -f "$TMP_BP"' EXIT
cat <<'EOF' > "$TMP_BP"
{ ...已確認的藍圖 JSON... }
EOF

# 1. 嚴格 Schema v1 驗證（回傳 ok: true 才可繼續）
python3 -m tt.ui.pipelines validate "$TMP_BP"

# 2. 寫入 ~/.config/tt/pipelines.json 並選擇性綁定專案（不進 Git）
python3 -m tt.ui.pipelines apply "$TMP_BP" --bind proj-a,proj-b
```

> 若使用者不綁定專案，省略 `--bind ...` 即可。亦可在瀏覽器打開本機 `tt` 實況頁，點選右上角「**流水線設定**」->「**JSON 匯入／匯出**」分頁直接貼上 JSON 驗證套用。

4. **生效確認與日常操作提示**：
   - 寫入完成後，提示使用者打開本機 `tt` 實況看板（無須重整頁面，SSE 會在 `<250ms` 內自動於頂部工作坊切換列顯示新藍圖）。
   - 提醒使用者後續日常操作指令：
     - 查詢所有可用藍圖與站點代號：`tt-sync pipelines list`（或 `python3 -m tt.ui.pipelines list`）；驗證與套用亦可用 `tt-sync pipelines validate <file>` 與 `tt-sync pipelines apply <file>`（需一次綁定專案時請用 `python3 -m tt.ui.pipelines apply <file> --bind proj-a,proj-b`）
     - 將任務推進至自訂站點：`tt-sync update <task_id> running --stage <stage_key>`（審核站改用 `review`，完成交付改用 `done`）
     - 或直接在實況頁工位卡、員工檔案卡點選藍圖自動生成的「**送往下一站**」一鍵按鈕。

---

## Schema v1 欄位規格表

### 頂層欄位（Blueprint Object）

| 欄位 | 型別 | 必填 | 規則與說明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 小寫英數字開頭，僅限 `a-z`、`0-9`、`_`、`-`，長度 1..40 字；不可用保留字（`all`、`none`、`null`、`new`、`api`、`static`、`undefined`、`default`、`custom`、`builtin`、`system`），不可覆寫 `software-factory`。 |
| `name` | `string` | 是 | 工作坊中文或英文名稱，長度 1..40 字，不可含控制字元或資料夾路徑。 |
| `description` | `string` | 否 | 工作坊簡介，長度 0..160 字，不可含路徑或敏感字樣。 |
| `theme` | `string` | 否 | 預設 `"factory"`；允許 `"factory"` 或 `"office"`。 |
| `sensing` | `object` | 否 | `{ "worktree_roles": boolean, "pr_ci": boolean }`，預設皆為 `false`。 |
| `fast_tracks` | `string[]` | 否 | 最多 8 項、每項 1..16 字（如 `["C0", "C1"]`）；預設 `[]`。 |
| `stages` | `Stage[]` | 是 | **3 至 8 站**陣列；最後一站必須為 `terminal`，其餘站點不得為 `terminal`。 |

### 站點欄位（Stage Object）

| 欄位 | 型別 | 必填 | 規則與說明 |
| --- | --- | --- | --- |
| `key` | `string` | 是 | 小寫英數字開頭，僅限 `a-z`、`0-9`、`_`、`-`，長度 1..25 字；同藍圖內不可重複。 |
| `label` | `string` | 是 | 舞台分區標題與按鈕名稱，長度 1..16 字。 |
| `short_label` | `string` | 是 | 進度條與微標簡稱，長度 1..6 字。 |
| `room` | `string` | 是 | 5 種像素房間積木之一：`exec_suite`、`multi_desk`、`studio_lab`、`review_gallery`、`publish_gate`。 |
| `staffing` | `string` | 是 | `singleton`（單例）、`per_project`（多專案機器人）或 `terminal`（僅限末站）。 |
| `state_hint` | `string` | 是 | `running`（執行中）、`review`（審核中）或 `closed`（終點結案）。 |
| `shelf_label` | `string` | 否 | 緩衝貨架全稱，長度 0..16 字（末站自動清空）。 |
| `short_shelf_label` | `string` | 否 | 緩衝貨架膠囊簡稱，長度 0..6 字（末站自動清空）。 |
| `keywords` | `string[]` | 否 | 最多 32 項、每項 1..32 字；用於無明確 `stage` 時依 `next_action`／`last_action` 自動分類。 |
| `weight` | `number` | 否 | 選填房間寬度權重，介於 `0.7` 至 `2.2` 之間；未填則依房間與人力模型自動分配。 |

---

## 3 套開箱即用範例 JSON（皆可直接通過 `validate` 與 `apply`）

### 範例 1：3 站日常營運與工單作業流（`ops-triage`）

```json
{
  "id": "ops-triage",
  "name": "日常營運工單流",
  "description": "精簡三站受理、分派處理與結案歸檔流程",
  "theme": "factory",
  "sensing": {
    "worktree_roles": false,
    "pr_ci": false
  },
  "fast_tracks": [],
  "stages": [
    {
      "key": "intake",
      "label": "收件分派",
      "short_label": "收件",
      "room": "exec_suite",
      "staffing": "singleton",
      "state_hint": "running",
      "shelf_label": "待收件貨架",
      "short_shelf_label": "待收件",
      "keywords": ["收件", "受理", "分派", "評估", "intake", "triage"]
    },
    {
      "key": "handle",
      "label": "案件處理",
      "short_label": "處理",
      "room": "multi_desk",
      "staffing": "per_project",
      "state_hint": "running",
      "shelf_label": "待處理貨架",
      "short_shelf_label": "待處理",
      "keywords": ["處理", "執行", "跟進", "回覆", "handle", "execute"]
    },
    {
      "key": "archived",
      "label": "結案歸檔",
      "short_label": "歸檔",
      "room": "publish_gate",
      "staffing": "terminal",
      "state_hint": "closed",
      "shelf_label": "",
      "short_shelf_label": "",
      "keywords": []
    }
  ]
}
```

### 範例 2：4 站研究分析與同儕審查工作坊（`research-review`）

```json
{
  "id": "research-review",
  "name": "研究分析審查站",
  "description": "適用於調研報告、市場分析與制度審查的四站作業流",
  "theme": "factory",
  "sensing": {
    "worktree_roles": false,
    "pr_ci": false
  },
  "fast_tracks": ["C0"],
  "stages": [
    {
      "key": "collect",
      "label": "資料蒐集",
      "short_label": "蒐集",
      "room": "exec_suite",
      "staffing": "singleton",
      "state_hint": "running",
      "shelf_label": "待蒐集貨架",
      "short_shelf_label": "待蒐集",
      "keywords": ["蒐集", "調研", "文獻", "訪談", "collect", "survey"]
    },
    {
      "key": "analyze",
      "label": "深度分析",
      "short_label": "分析",
      "room": "studio_lab",
      "staffing": "per_project",
      "state_hint": "running",
      "shelf_label": "待分析貨架",
      "short_shelf_label": "待分析",
      "keywords": ["分析", "建模", "整理", "數據", "初稿", "analyze", "report"]
    },
    {
      "key": "peer_review",
      "label": "同儕覆核",
      "short_label": "覆核",
      "room": "review_gallery",
      "staffing": "singleton",
      "state_hint": "review",
      "shelf_label": "待覆核貨架",
      "short_shelf_label": "待覆核",
      "keywords": ["覆核", "審閱", "校對", "核實", "review", "verify"]
    },
    {
      "key": "finalized",
      "label": "定稿發布",
      "short_label": "定稿",
      "room": "publish_gate",
      "staffing": "terminal",
      "state_hint": "closed",
      "shelf_label": "",
      "short_shelf_label": "",
      "keywords": []
    }
  ]
}
```

### 範例 3：5 站影音與自媒體製作工作坊（`video-studio`）

```json
{
  "id": "video-studio",
  "name": "影音製作工作坊",
  "description": "從選題企劃、腳本撰寫、剪輯後製到終審上架的五站創作產線",
  "theme": "factory",
  "sensing": {
    "worktree_roles": false,
    "pr_ci": false
  },
  "fast_tracks": [],
  "stages": [
    {
      "key": "pitch",
      "label": "選題企劃",
      "short_label": "選題",
      "room": "exec_suite",
      "staffing": "singleton",
      "state_hint": "running",
      "shelf_label": "待選題貨架",
      "short_shelf_label": "待選題",
      "keywords": ["選題", "企劃", "靈感", "提案", "pitch", "topic"]
    },
    {
      "key": "script",
      "label": "腳本分鏡",
      "short_label": "腳本",
      "room": "multi_desk",
      "staffing": "per_project",
      "state_hint": "running",
      "shelf_label": "待腳本貨架",
      "short_shelf_label": "待腳本",
      "keywords": ["腳本", "分鏡", "撰寫", "文案", "script", "storyboard"]
    },
    {
      "key": "edit",
      "label": "剪輯後製",
      "short_label": "後製",
      "room": "studio_lab",
      "staffing": "per_project",
      "state_hint": "running",
      "shelf_label": "待剪輯貨架",
      "short_shelf_label": "待剪輯",
      "keywords": ["剪輯", "後製", "配音", "字幕", "封面", "edit", "render"]
    },
    {
      "key": "qa_check",
      "label": "成片終審",
      "short_label": "終審",
      "room": "review_gallery",
      "staffing": "singleton",
      "state_hint": "review",
      "shelf_label": "待終審貨架",
      "short_shelf_label": "待終審",
      "keywords": ["終審", "校稿", "成片", "預覽", "check", "approve"]
    },
    {
      "key": "release",
      "label": "上架發布",
      "short_label": "發布",
      "room": "publish_gate",
      "staffing": "terminal",
      "state_hint": "closed",
      "shelf_label": "",
      "short_shelf_label": "",
      "keywords": []
    }
  ]
}
```
