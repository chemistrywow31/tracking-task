# `tt`（tracking-task）— 不掉球的 AI 軟體工廠看板

**繁體中文** · [English](README.en.md)

快速導覽：[核心亮點](#1-核心亮點與資料邊界) · [兩行啟動](#2-兩行快速啟動單裝-tt-即可獨立運作) · [Agent 提示詞](#3-複製貼給-coding-agent-的啟動提示詞) · [架構與選配](#4-架構一覽與選配合體f-team) · [自訂流水線](#5-自訂-38-站流水線與日常三件事) · [文件導覽](#6-文件導覽)

**v0.4.2** · [升級清單](UPGRADE.md) · [版本紀錄](CHANGELOG.md) · [MIT 授權](LICENSE)

用 `tt --version` 查看目前產品版本（不要以內部 MCP／hubd 服務握手版號判斷），更新 repo 後在該目錄執行 `./bin/tt doctor` 比對上次安裝紀錄。

> **一句話**：把散落各處的 Coding Agent（Claude Code、Codex、Grok CLI、Gemini CLI、Antigravity）收進同一座 **Local-First、零第三方相依** 的軟體工廠 —— 你只給目標、拍板紅線問題；任務帳本、卡關感測、決策回查與跨 Agent 交接，都在本機自動運作。

純 **Python 3.9+ 標準函式庫** + **SQLite（WAL）**：零 pip 套件、單裝 `tt` 兩行指令就能獨立運作，無需先裝 `F-Team` 或 Orca。

> **這份 README 是給人看的**：為什麼這樣用、核心亮點、資料邊界與快速啟動。
> **詳細建置步驟與完整命令規格請交給你的 AI Agent 讀 [`AGENT-README.md`](AGENT-README.md)。**

| 2.5D 像素辦公室實況全景（原創角色＋待決策提示） | 8-bit 實況工坊（7 站流水線＋即時感測＋雙語切換） |
| :---: | :---: |
| ![2.5D 像素辦公室實況全景](docs/images/01-office-live.png) | ![8-bit 實況工坊](docs/images/02-studio-live.png) |
| **老闆辦公室統一決策匣與 5 要素白話決策卡** | **全域多階段模型與備援設定＋英文介面即時切換** |
| ![老闆辦公室統一決策匣與白話決策卡](docs/images/03-boss-decision-card.png) | ![全域多階段模型與備援設定與英文介面](docs/images/04-models-and-i18n.png) |

---

## 1. 核心亮點與資料邊界

| 你遇到的問題 | `tt` 的做法 |
|---|---|
| **任務掉球**：開多個 Agent 視窗就忘了誰做到哪 | **反掉球任務帳本**（`tt sync`）：交辦即登記，沿七站流程 `dispatch → spec → dev → test → review → deploy → done` 前進；未開工補需求就地更新不重開單；隨手開的未登記工作階段可於實況頁一鍵收編（`register-track`） |
| **看不到誰在做什麼** | **8-bit 實況看板**：只綁 `127.0.0.1`，涵蓋總覽、看板、趨勢報表、8-bit Live Studio 與 Office World，支援繁中／英文即時切換（覆蓋總覽／趨勢／實況／辦公室／列表／看板） |
| **半夜卡決策、翻遍終端機** | **老闆辦公室 5 來源統一決策匣**：收斂終端權限、Runner 提問與任務決策為 5 要素白話決策卡，拍板即時回寫 |
| **同一件事重複講、換工具就失憶** | **Local-First 共用決策腦與信箱**（`tt mem` / `tt mail` / `tt mcp`）：決策存於本機 SQLite，Agent 開口前先查；跨 Agent 交接有回執 |
| **卡住沒人知、模型切換靠人肉** | **0-token 即時感測**（`tt sense` + 心跳 Hook）＋**全域／單任務多階段模型與備援設定**（`tt sync models`；下拉清單僅為可自由編輯建議值，支援任意自訂模型 ID 與 `~/.config/tt/models.json` 本機覆蓋） |

- **本機優先與選配外連邊界**：設定在 `~/.config/tt/`、帳本／決策／信箱在本機 SQLite（`~/.local/state/tt/`），皆不進 Git；看板預設只監聽 `127.0.0.1` loopback，核心功能不需雲端帳號。僅在你主動啟用跨機同步（`[hub_sync]`）、`gh` PR 查詢、外部派送或影音嵌入時，才會連向相應服務；`tt sense` 與心跳 Hook 本身 **0-token**，被喚醒或主動呼叫工具的 Agent 則消耗各自額度。
- **自訂專屬辦公室角色皮膚（本機外掛）**：內建 100% 原創可調色角色；你也可以直接請自己的 AI 繪製或匯出原創／自選角色 `.png`（含站立／行走／工作圖與可選座椅動作圖），連同清單 `skins.json` 放入本機資料夾 `~/.local/share/tt/office-skins/custom/`（可用 `TT_OFFICE_SKINS_DIR` 覆寫根目錄）。
  看板啟動後會經 `GET /api/office/local-skins` 自動載入白名單 `.png`（僅限一般檔案、永不進 Git），立即打造專屬辦公室；格式與目錄規則見 [`AGENT-README.md`](AGENT-README.md#optional-local-office-character-skins)。

---

## 2. 兩行快速啟動（單裝 `tt` 即可獨立運作）

**前置條件**：Python 3.9+、Git、Bash；先進入本 repo 目錄並確保 `~/.local/bin` 在 `PATH`（`export PATH="$HOME/.local/bin:$PATH"`）。

```bash
./scripts/install-cli --init-config --with-skills --with-hooks --doctor   # 安裝 + 接線 + 健檢；只合併、不覆蓋既有設定
tt-serve --port 8764                                                       # 打開 http://127.0.0.1:8764/（辦公室加 ?view=office）
```

> **獨立安裝嚴格健檢**：未搭配 `F-Team` 時，請在非 Git 專案目錄（例如家目錄本身非 Git 倉時）執行 `cd "$HOME" && tt doctor --strict`，可略過專案 Code Map 檢查直到全綠。
> **Windows 用戶請使用 WSL2（Ubuntu / Linux）**：原生 Windows 與 Git Bash **不支援**。請把 repo 與 SQLite 放於 **WSL2 原生 Linux ext4**（嚴禁 `/mnt/c/...`），啟動後由 Windows 瀏覽器開 `http://localhost:8764/`。詳見 [`AGENT-README.md`](AGENT-README.md#windows--wsl2) 與 [`deploy/wsl2-systemd/`](deploy/wsl2-systemd/)。

---

## 3. 複製貼給 Coding Agent 的啟動提示詞

整段三行直接貼上即可：

<!-- agent-prompt:begin -->
```text
請讀這個 repo 根目錄的 AGENT-README.md，照它完成 tt 的安裝與健檢；全程只合併、不覆蓋我既有的設定檔。
只裝 tt 就照「Scenario A」；同時有 F-Team 就改走「Scenario B」，以 F-Team 的 skills/factory-setup-doctor/SKILL.md（factory-setup-doctor Skill）為準。
修完重跑 tt doctor --strict 直到全綠（每個 runner 都裝了才改用 tt doctor --harness all --strict），再跑 30 秒煙測，最後用白話回報你做了哪些處置。
```
<!-- agent-prompt:end -->

---

## 4. 架構一覽與選配合體（`F-Team`）

```mermaid
flowchart LR
    YOU["你<br/>給目標、拍板紅線"] --> AG["Coding Agents"]
    AG <-->|"tt sync / tt mem / tt mail"| DB[("本機 SQLite<br/>任務帳本 + 決策腦 + 信箱")]
    HOOK["心跳 Hook + tt sense<br/>0 token"] --> DB
    DB --> UI["127.0.0.1:8764<br/>看板 + 8-bit Live Studio + Office World"]
    UI --> YOU
```

單裝 `tt` 已完整涵蓋帳本、感測、決策腦與看板；若需要安全攔截 Hook、審查紀律與多代理模板，可選配 [`F-Team`](https://github.com/chemistrywow31/F-Team)：

| | 只裝 `tt` | `F-Team` + `tt` 並裝 |
|---|---|---|
| **定位與分工** | `tt` 獨立包辦任務帳本、實況看板、辦公室決策匣、0-token 感測、決策腦、信箱、MCP 與動態流水線 | **`F-Team`** 提供工作流規範、安全 Hook 與跨執行器 Skills（`task-loop`、`product-discovery`）；**`tt`** 提供即時控制面、看板與本機記憶 |
| **安裝與健檢** | [`AGENT-README.md`](AGENT-README.md) Scenario A；非專案目錄跑 `cd "$HOME" && tt doctor --strict` | `F-Team` 的 `skills/factory-setup-doctor/SKILL.md`（單一真源，由 `f-bootstrap --with-skills` 安裝，`tt` **不放第二份**）；健檢跑 `f-verify --strict` + `f-hooks verify --strict` + `tt doctor --strict` |

---

## 5. 自訂 3–8 站流水線與日常三件事

`pipeline-builder`（[`skills/pipeline-builder/SKILL.md`](skills/pipeline-builder/SKILL.md)）**只裝 `tt` 即可獨立使用**，透過 5 題訪談設計 3–8 站工作坊並寫入 `~/.config/tt/pipelines.json`，由看板 **SSE 自動更新**（通常無需重啟）：

```bash
./scripts/install-cli --with-skills                                       # 連結 pipeline-builder Skill
tt sync pipelines validate <file> && tt sync pipelines apply <file>       # 驗證 Schema v1 並寫入設定
```

裝好之後只需記得三件事：**開看板** `http://127.0.0.1:8764/`（`?view=office` 進辦公室）、**查待辦** `tt-sync board`、**做健檢** `tt doctor`。

---

## 6. 文件導覽

| 你想做的事 | 讀這份 | 給誰看 |
|---|---|---|
| 安裝、健檢、排除 `WARN` / `FAIL`、30 秒煙測 | [`AGENT-README.md`](AGENT-README.md) | AI Agent |
| 專案導入、`factory.toml`、任務切片與起步模式 | [`docs/PROJECT-ONBOARDING.md`](docs/PROJECT-ONBOARDING.md)、[`F-Team` Getting Started](https://github.com/chemistrywow31/F-Team/blob/main/docs/GETTING-STARTED.md) | 人與 Agent |
| 日常操作指令（帳本、感測、決策腦、信箱） | [`docs/LLM-TT-OPERATIONS.md`](docs/LLM-TT-OPERATIONS.md) | AI Agent |
| 完整系統設計與指令總表 | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | 人與 Agent |
| `F-Team` + `tt` 雙倉分工與整合細節 | [`docs/PAIRING-WITH-F-TEAM.md`](docs/PAIRING-WITH-F-TEAM.md) | 人與 Agent |
| 修改這個 repo（規則、隔離測試、紅線） | [`AGENTS.md`](AGENTS.md)、[`docs/CODEMAP.md`](docs/CODEMAP.md) | 貢獻者與 Agent |
