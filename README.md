# `tt`（tracking-task）— 不掉球的 AI 軟體工廠看板

**v0.4.0** · [升級清單](UPGRADE.md) · [版本紀錄](CHANGELOG.md)

用 `tt --version` 看目前指令的版本，更新原本的 repo 後，在該目錄執行 `./bin/tt doctor` 比對上次安裝紀錄。搭配 F-Team 時，可請 `factory-setup-doctor` 進入 Upgrade Mode，逐項檢查兩邊的升級結果。

> **一句話**：把散落各處的 Coding Agent（Claude Code、Codex、Grok Build、Antigravity、多代理協調器）收進同一座 **Local-First、零相依** 的軟體工廠 —— 你只說目標、只決定紅線問題；任務追蹤、卡關救援、決策回查與跨 Agent 交接，都在你自己的機器上自動運作。

純 **Python 3.9+ 標準函式庫** + **SQLite（WAL）**：不裝任何第三方套件、不綁雲端服務，clone 下來就能跑。

> **這份 README 是給人看的**：為什麼這樣設計、整體長什麼樣子、哪幾件事需要你親手觸發。
> **詳細建置步驟與完整命令規格請交給你的 AI Agent 讀 [`AGENT-README.md`](AGENT-README.md)。**

---

## 1. 為什麼要這樣用

| 你遇到的問題 | `tt` 的做法 |
|---|---|
| **任務掉球**：Agent 一多，交辦完就沒人記得 | **反掉球任務帳本**（`tt sync`）：交辦當下就登記，沿七站流程 `dispatch → spec → dev → test → review → deploy → done` 前進；補需求是「就地更新同一張任務」，不重複開單 |
| **看不到誰在做什麼** | **8-bit 實況看板**：只綁本機 `127.0.0.1:8764`，看板 + 8-bit Live Studio + Office World，哪個 Agent 在哪一站一眼看完 |
| **同一個問題被問十次**、提示詞越貼越長 | **Local-First 共用決策腦與信箱**（`tt mem` / `tt mail`）：決策只存一份在本機 SQLite，Agent 開口問你之前先查；跨 Agent 交接走有回執的信箱 |
| **卡住了沒人發現** | **0-token 即時感測**（`tt sense` + 心跳 Hook）：純 Python、健康時不花任何 LLM token，分得出「有人在做／排隊中／等人／卡住」，卡住才喚醒負責的 Agent |

所有資料都留在你的機器：設定在 `~/.config/tt/`、資料庫在 `~/.local/state/tt/`，都不進 Git。

---

## 2. 架構一覽

```mermaid
flowchart LR
    YOU["你<br/>給目標、決定紅線"] --> AG["Coding Agents"]
    AG <-->|"tt sync / tt mem / tt mail"| DB[("本機 SQLite<br/>任務帳本 + 決策腦 + 信箱")]
    HOOK["心跳 Hook + tt sense<br/>0 token"] --> DB
    DB --> UI["127.0.0.1:8764<br/>看板 + 8-bit Live Studio + Office World"]
    UI --> YOU
```

`tt` 可以單獨使用，也可以和 [`F-Team`](https://github.com/chemistrywow31/F-Team) 並裝成完整的個人 AI 軟體工廠：

| | 只裝 `tt` | `F-Team` + `tt` 並裝 |
|---|---|---|
| **你得到什麼** | 任務帳本、實況看板、0-token 感測、決策腦、信箱、MCP | 左邊全部，再加上 `F-Team` 的工作流程與安全層 |
| **誰負責什麼** | `tt` 一手包辦 | **`F-Team`**：Pattern B 規則、C0–C3 閘門、安全 Hook、跨執行器 Skills（`task-loop`、`grill-me`、`ship-review`）與 Mode A/B/C 起步路徑<br/>**`tt`**：即時控制面（七站帳本、8-bit 看板／辦公室、0-token `tt sense`、`tt mem`/`tt mail`/`tt mcp`、動態 `pipelines.json`） |
| **安裝入口** | [`AGENT-README.md`](AGENT-README.md) 情境 A | `F-Team` 的 `factory-setup-doctor` Skill（[`AGENT-README.md`](AGENT-README.md) 情境 B 只列雙倉銜接點） |
| **健檢** | `tt doctor --strict` | `f-verify --strict` + `f-hooks verify --strict` + `tt doctor --strict` |

**三種起步模式無縫相容**：**Mode A**（單一 Agent、不需 Orca）、**Mode B**（多執行器混搭 + 跨執行器 `ship-review`）、**Mode C**（Orca 多 Bot 工廠，從 `dispatcher` + `<project>-lead` 起步）。完整起步請讀 [`F-Team` `GETTING-STARTED.md`](https://github.com/chemistrywow31/F-Team/blob/main/docs/GETTING-STARTED.md)，專案導入見 [`docs/PROJECT-ONBOARDING.md`](docs/PROJECT-ONBOARDING.md)；完整架構與雙倉分工在 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 與 [`docs/PAIRING-WITH-F-TEAM.md`](docs/PAIRING-WITH-F-TEAM.md)。

---

## 3. 需要你親手觸發的 Skills

Skill 是「你一句話叫 Agent 照表操課」的入口。`pipeline-builder` **只裝 `tt` 即可獨立使用**；搭配 `F-Team` 時會再用到其餘三個：

| Skill | 什麼時候叫它 | 住在哪裡 |
|---|---|---|
| **`factory-setup-doctor`** | 第一次安裝、換新機器、覺得環境怪怪的想健檢 | **`F-Team`** 的 `skills/factory-setup-doctor/SKILL.md` —— 單一真源，由 `f-bootstrap --with-skills` 安裝；`tt` **不放第二份**，避免兩邊內容漂移 |
| **`task-loop`** | 日常開發：交辦一件事，讓 Agent 照「登記 → 凍結範圍 → 實作 → 測試 → 審查 → 收尾」跑完 | `F-Team` 的 `skills/task-loop/SKILL.md` |
| **`product-discovery`** | 有新題目，想先做市場研究與產品規劃再動工 | `F-Team` 的 `skills/product-discovery/SKILL.md` |
| **`pipeline-builder`** | 想把看板改成自己的 3–8 站流程（內容製作、營運……） | 本 repo 的 [`skills/pipeline-builder/SKILL.md`](skills/pipeline-builder/SKILL.md) |

**獨立自訂 3–8 站動態流水線（免裝 `F-Team`）**：只裝 `tt` 就能透過 [`skills/pipeline-builder/SKILL.md`](skills/pipeline-builder/SKILL.md)（**5 題訪談**）設計專屬工作坊；寫入 `~/.config/tt/pipelines.json` 會觸發看板 **SSE 即時熱更新**（無需重啟）：

```bash
./scripts/install-cli --with-skills                                   # 連結 pipeline-builder Skill
# 對 Agent 說：「請用 pipeline-builder 幫我設計一條自訂流水線」
tt sync pipelines validate <file> && tt sync pipelines apply <file>   # 驗證 Schema v1 並寫入設定
```

**只裝 `tt`（沒有 `F-Team`）也能直接上手**：把下一節的提示詞貼給 Agent 即可；想自己動手，就是兩行：

```bash
./scripts/install-cli --init-config --with-skills --with-hooks --doctor   # 安裝 + 接線 + 健檢；只合併、不覆蓋你既有的設定
tt-serve --port 8764                                                       # 然後打開 http://127.0.0.1:8764/
```

> **Windows 用戶請使用 WSL2（Ubuntu / Linux）**：原生 Windows 與 Git Bash **不支援**（依賴 POSIX `fcntl`、`O_NOFOLLOW`、`0600` 權限與 shebang）。請把 repo 與 SQLite 資料庫（`~/.local/state/tt/`）放在 **WSL2 原生 Linux ext4**（**嚴禁放 `/mnt/c/...`**，以免 9P 損壞 SQLite WAL 鎖與權限）；啟動 `tt-serve --port 8764` 後，Windows Chrome / Edge 直接開 `http://localhost:8764/` 即可存取全視圖與 SSE。完整 WSL2 指南、CRLF 防護（`.gitattributes`）與 `systemd --user` 常駐範本（[`deploy/wsl2-systemd/`](deploy/wsl2-systemd/)）見 [`AGENT-README.md`](AGENT-README.md#windows--wsl2)。

---

## 4. 複製貼給 Coding Agent 的啟動提示詞

整段三行直接貼上即可：

<!-- agent-prompt:begin -->
```text
請讀這個 repo 根目錄的 AGENT-README.md，照它完成 tt 的安裝與健檢；全程只合併、不覆蓋我既有的設定檔。
只裝 tt 就照「Scenario A」；同時有 F-Team 就改走「Scenario B」，以 F-Team 的 skills/factory-setup-doctor/SKILL.md（factory-setup-doctor Skill）為準。
修完重跑 tt doctor --strict 直到全綠（每個 runner 都裝了才改用 tt doctor --harness all --strict），再跑 30 秒煙測，最後用白話回報你做了哪些處置。
```
<!-- agent-prompt:end -->

---

## 5. 裝好之後，你只需要記得三件事

1. **看板**：打開 `http://127.0.0.1:8764/`（辦公室視角加上 `?view=office`）。
2. **還剩什麼沒做**：`tt-sync board`。
3. **覺得怪就健檢**：`tt doctor`（`PASS` 就是沒事；`WARN` / `FAIL` 底下會直接印出修法）。

其餘的登記、推進、交接、收尾，都是 Agent 的工作。

---

## 6. 文件導覽

| 你想做的事 | 讀這份 | 給誰看 |
|---|---|---|
| 安裝、健檢、排除 `WARN` / `FAIL`、30 秒煙測 | [`AGENT-README.md`](AGENT-README.md) | AI Agent |
| 專案導入、`factory.toml`、垂直切片與 Mode A/B/C | [`docs/PROJECT-ONBOARDING.md`](docs/PROJECT-ONBOARDING.md)、[`F-Team` Getting Started](https://github.com/chemistrywow31/F-Team/blob/main/docs/GETTING-STARTED.md) | 人與 Agent |
| 日常操作指令（帳本、感測、決策腦、信箱） | [`docs/LLM-TT-OPERATIONS.md`](docs/LLM-TT-OPERATIONS.md) | AI Agent |
| 了解完整設計與指令總表 | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | 人與 Agent |
| `F-Team` + `tt` 雙倉分工與對照 | [`docs/PAIRING-WITH-F-TEAM.md`](docs/PAIRING-WITH-F-TEAM.md) | 人與 Agent |
| 修改這個 repo（規則、隔離測試指令、紅線） | [`AGENTS.md`](AGENTS.md)、[`docs/CODEMAP.md`](docs/CODEMAP.md) | 貢獻者與 Agent |
