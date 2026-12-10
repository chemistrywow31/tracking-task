# tracking-task

本機任務追蹤器：SQLite 任務登錄、事件接收與輪詢、派工批次，加上只綁 `127.0.0.1` 的網頁介面。只用 Python 標準函式庫（3.9 以上），從 checkout 直接執行，不需要安裝套件或連網。

## 目錄

| 路徑 | 內容 |
|---|---|
| `bin/` | 命令入口：`track`、`event-source`、`reconcile`、`import-existing`、`shadow`、`legacy-from-ccwatch`、`serve` |
| `src/tt/` | 套件本體（CLI、遷移、路由、額度、匯入、投遞）；`src/tt/ui/` 是網頁介面 |
| `fixtures/`、`examples/` | 合成示範資料與範例模型目錄 |
| `tests/core`、`tests/ui` | 兩套 unittest；`tests/ui/js/` 是以 Node 執行的瀏覽器走查 |
| `scripts/` | 測試、公開稽核、LaunchAgent 安裝與移除 |
| `launchd/` | 輪詢 LaunchAgent 範本 |

## 資料與設定位置

解析順序：命令列參數（如 `--db`、`--watch`、`--catalog`、`--state-root`）→ 環境變數 → 本機設定檔 → 預設值。

| 項目 | 環境變數 | 預設 |
|---|---|---|
| 設定檔 | `GG_TRACKING_PROFILE` | `~/.config/tt/local.json`（須為本人所有、權限 0600） |
| 狀態目錄 | `GG_TRACKING_STATE_ROOT` | `~/.local/state/tt` |
| 資料庫 | `GG_TRACKING_DB` | `<狀態目錄>/tasks.sqlite3` |
| 事件來源 | `GG_TRACKING_WATCH` | `<狀態目錄>/watch` |
| 模型目錄 | `GG_TRACKING_MODEL_CATALOG` | `~/.config/tt/model-catalog.json` |
| 投遞設定 | `GG_TRACKING_WEBHOOK_CONFIG` | `~/.config/tt/webhook.env`（0600） |

設定檔是 JSON，只放路徑與規則，不放憑證。可用的鍵：`state`、`database`、`watch`、`catalog`、`webhook`、`source_root`、`repositories`（專案 → 本機 repo 或 git 目錄，供 `track merged` 驗證）、`sources`（每日比對的來源清單）、`source_rules`、`default_project`、`pause_project`、`driver`、`signature_header`、`batch_event`、`poll_label`。資料庫、設定、記錄與備份都留在 repo 外。

## 執行

```sh
bin/serve --fixtures            # 合成資料，前景執行，終端印出網址
bin/serve --stop                # 停止上面那個實例
bin/serve                       # 正式資料庫，隨機埠
bin/track migrate               # 明確套用遷移（只做加法；套用前自動備份）
bin/track show --task <id>
bin/track add --task <id> --project <p> --title <t> --state ready --next-action <下一步>   # 只新增；id 已存在退出碼 5，新專案加 --new-project
bin/event-source --readonly --route
```

## 跨任務平行判斷（選用）

預設不啟用。要用就明確安裝遷移 003（只加 5 張旁表，安裝前自動備份）；沒裝時新指令與網頁的「平行」分頁都不出現，其他行為不變。

```sh
bin/track migrate --task-parallel
bin/track parallel inputs <id>                     # 看工作範圍：依賴、會動到的範圍、資源（null＝還沒填）
bin/track parallel edit <id> --file scope.json     # 改工作範圍（與網頁抽屜共用驗證）
bin/track parallel groups                          # 可一起派的組、被擋、待補
bin/track parallel groups --dry-run --overlay fixtures/task-parallel.synthetic.json --as-of 2026-01-15T00:00:00Z
bin/track parallel judge --by offline-check --unknown   # 送外部判斷（只入列，不在請求路徑啟動程式）
bin/track parallel judge-work --once               # 跑一筆排隊中的判斷
bin/track parallel judge --by manual --task <id> --verdict must_serial --reason serial_policy
bin/track show --task <id> --task-parallel
bin/track spec gate show <id>                      # 規格關卡只能用指令解除
```

設定檔（合成例）的 `task_parallel` 區塊：

```json
{"task_parallel": {
  "domains": {"app": {"isolated": true}, "docs": {"isolated": true}},
  "areas": {"handbook": {"domain": "docs", "paths": ["handbook/"]}},
  "resources": {"full-suite": {"capacity": 1}},
  "max_parallel": 2,
  "adapters": {"offline-check": {"argv": ["/absolute/path/to/offline-adapter"], "timeout": 30}},
  "auto_unknown": false
}}
```

判斷的限制：
- 只算這個追蹤器記錄的進行中任務；外部占用不追蹤，畫面標示「未追蹤」。
- 無法證明互不重疊的任務一律不排在同一組；外部或人工判斷只能多加限制，不能解除內建規則的限制。
- 外部判斷器只跑設定檔登錄的命令（絕對路徑、乾淨環境、暫存 HOME），收到的是匿名代號，不含任務標題。
- 網頁的「平行」分頁可看分組與原因、編輯工作範圍、送外部判斷與重試、加人工限制；規格關卡只顯示狀態，請用指令解除。

## 固定埠的常駐介面（macOS）

```sh
scripts/install-ui --python /absolute/path/to/python3   # 預設 127.0.0.1:8764，KeepAlive
scripts/uninstall-ui
```

安裝前會檢查埠是否空閒；埠被占用就失敗，不會改用其他埠或位址。主機、Origin 與每次啟動的 CSRF 檢查照常。LaunchAgent 管理的實例請用 `scripts/uninstall-ui` 停止；對它執行 `bin/serve --stop` 只會讓 launchd 再次啟動。記錄寫在 `<狀態目錄>/logs/ui.out`、`ui.err`。

## 合併憑據

`bin/track merged --task <id> --expect-rev N --scope <run> --branch main --evidence <sha>` 只接受設定檔 `repositories` 對應 repo 中，本機 `refs/remotes/origin/main` 第一親代歷史上唯一符合的 7–40 碼 SHA。未設定的專案、repo 不存在、缺 ref、側支提交、模糊前綴或格式不符都會拒絕，任務不變。不會連線抓取。

## 測試

```sh
scripts/test --core-python /usr/bin/python3 --ui-python /absolute/path/to/python3
```

測試在暫存 HOME 與合成設定檔下執行，碰不到真實資料；網路測試只用 `127.0.0.1` 隨機埠。

## 公開稽核

```sh
scripts/audit-public --tree --index --all-history [--terms /path/outside/repo]
```

掃描工作樹（含 ignored 與未追蹤檔）、index 與所有 ref 可達的歷史，只印規則代號與檔名行號，不印命中內容。`.audit-allow` 記錄經審核的合成字串放行（規則、檔案、命中雜湊、理由）。
