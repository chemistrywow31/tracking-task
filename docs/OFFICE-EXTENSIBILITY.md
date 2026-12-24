# `tt` Office World 2.0 — Extensibility & Zero-Lock-In Adapter Guide

> Build custom Office Types (`Office Packs`), composable Modular Role Cards, optional read-only Decision Memory viewers, and zero-lock-in Agent Relays with pure JSON — no code forks required.

---

## 1. Quick Start: Switching Built-In Office Types & Per-Floor Packs

Open `/?view=office` and use the top toolbar **辦公室類型** dropdown to switch live between the 3 built-in Office Packs:

| Pack ID | Name | Accent | Desk Counter Labels | Best For |
|---|---|---|---|---|
| `software-hq` | 軟體工程旗艦總部 | `#38bdf8` | `進行 / 待辦 / 卡住` | Software engineering & DevOps teams (default) |
| `creative-studio` | 內容創作與自媒體工作室 | `#f59e0b` | `製作 / 排程 / 待修` | Content creators, video production & design studios |
| `ops-command` | 營運商務與客服指揮中心 | `#34d399` | `處理 / 排隊 / 升級` | Business operations, support queues & SLA triage |

- Each Scenic Elevator floor (`F1`, `F2`, …) can independently select its own Office Type.
- Selections persist outside Git in `~/.config/tt/office.json` (overridable via `TT_OFFICE_PREFS_PATH`) under `office_type` and `floor_packs: { "0": "software-hq", "1": "creative-studio" }`.

### Reversible Empty-Desk Hiding (`display.hidden_empty_projects`)

Office preferences also support reversible view-only hiding of idle project desks under `display.hidden_empty_projects` (`string[]`, normalized lowercase, deduplicated, up to 200 valid project codes, persisted atomically with `0600` permissions in `~/.config/tt/office.json`):

- **Coexistence**: stored alongside `display.active_projects_only` and `display.show_path_preview`, operating independently from the global active-only toggle.
- **Strict eligibility**: a desk can be hidden only when the project has `0` open tasks (`draft`, `waiting`, `ready`, `claiming`, `running`, `saved`, `review`, `decision`, `blocked`, and `paused` tasks all count as open) and no credible active worker/bot from a fresh sensor snapshot. When data is insufficient or any source reports open work, the desk stays visible.
- **Automatic reappearance**: when a hidden project receives a new open task or credible active worker, its desk and Boss Health Matrix card reappear immediately and the project is pruned from `display.hidden_empty_projects` so it will not unexpectedly vanish the next time it empties.
- **View-only scope**: hiding an empty desk never calls `/api/studio/project-update`, never writes `project.archived`, never alters `factory.toml` or `pipelines.json`, and never removes projects from Quick Dispatch candidates, Board/List history filters, Search, Dashboard metrics, Trends reports, or task deep links. Users can restore individual desks or all hidden desks at any time from the Boss Command Deck or the Office Scene popover.

---

## 2. Custom Office Packs (`~/.config/tt/office-packs/<pack_id>/pack.json`)

Drop a folder containing `pack.json` into `~/.config/tt/office-packs/` (or the directory set in `TT_OFFICE_PACKS_DIR`). `GET /api/office/packs` auto-discovers up to 32 valid external packs at runtime without restarting the server.

### Directory Layout

```text
~/.config/tt/office-packs/
  design-agency/
    pack.json
    bg_night.png   # optional 2240x1472 custom night background
    bg_day.png     # optional 2240x1472 custom day background
```

### Schema v1 Reference

```json
{
  "version": 1,
  "id": "design-agency",
  "name": "品牌設計事務所",
  "description": "專為品牌設計、視覺提案與印刷打樣打造的暖色創意總部。",
  "theme_accent": "#fb7185",
  "counter_labels": ["設計", "待提案", "修稿"],
  "background_night": "bg_night.png",
  "background_day": "bg_day.png",
  "zone_tints": {
    "war": "rgba(251, 113, 133, 0.12)",
    "sre": "rgba(244, 63, 94, 0.14)"
  },
  "rooms": {
    "boss": {
      "label": "創意總監室",
      "role": "boss",
      "subtitle": "品牌方向定調與客戶核准總覽",
      "accent": "#fb7185",
      "cards": [
        { "type": "kpi_strip", "title": "事務所概況", "metrics": ["working", "queued", "blocked", "couriers"] },
        { "type": "status_matrix", "title": "客戶專案矩陣", "source": "projects" },
        { "type": "decision_feed", "title": "品牌與設計規範", "limit": 4 },
        { "type": "action_bar", "title": "總監捷徑", "actions": ["open_boss_hud", "open_decisions", "focus_camera"] }
      ]
    },
    "war": {
      "label": "提案策略室",
      "role": "commander",
      "cards": [
        { "type": "kpi_strip", "title": "提案進度", "metrics": ["working", "queued", "blocked", "agents"] },
        { "type": "metric_bars", "title": "階段負載分佈", "source": "stages" },
        { "type": "task_list", "title": "待提案與拆解項目", "buckets": ["working", "queued", "blocked"], "limit": 6 },
        { "type": "quick_dispatch", "title": "建立新提案", "stage": "spec", "placeholder": "輸入客戶名稱與設計簡報方向…" }
      ]
    },
    "review": {
      "label": "完稿校對室",
      "role": "review",
      "cards": [
        { "type": "kpi_strip", "title": "校對指標", "metrics": ["working", "queued", "blocked"] },
        { "type": "task_list", "title": "待校對與退稿項目", "buckets": ["working", "queued", "blocked"], "limit": 6 },
        { "type": "live_stream", "title": "送審紀錄", "limit": 6 }
      ]
    },
    "sre": {
      "label": "交付發印中控",
      "role": "sre",
      "cards": [
        { "type": "kpi_strip", "title": "交付進度", "metrics": ["working", "queued", "blocked", "projects"] },
        { "type": "status_matrix", "title": "各專案交付狀態", "source": "projects" },
        { "type": "live_stream", "title": "近期交付紀錄", "limit": 6 }
      ]
    },
    "pod": {
      "label": "設計師工位",
      "role": "dev",
      "cards": [
        { "type": "kpi_strip", "title": "工位負載", "metrics": ["working", "queued", "blocked", "agents"] },
        { "type": "task_list", "title": "設計稿任務", "buckets": ["working", "queued", "blocked"], "limit": 8 },
        { "type": "quick_dispatch", "title": "派發設計任務", "stage": "dev" }
      ]
    },
    "lounge": { "label": "手沖靈感角", "role": "lounge" },
    "balcony": { "label": "高空露台", "role": "lounge" }
  }
}
```

### Validation & Security Rules

- `id`: must match the folder name and regex `^[a-z0-9][a-z0-9_-]{1,39}$`; cannot override built-in pack IDs (`software-hq`, `creative-studio`, `ops-command`).
- `pack.json`: regular file only (no symlinks), max **128 KiB**, valid UTF-8 JSON, scanned to block accidental secrets.
- `background_night` / `background_day`: optional relative paths inside the pack folder (`.png`, `.jpg`, `.jpeg`, `.webp` up to **8 MiB**, recommended **`2240x1472`** matching the single-level penthouse canvas). Served safely via `/api/office/pack-asset/<pack_id>/<rel_path>` with `O_NOFOLLOW` and real-path containment.
- Invalid packs are skipped cleanly and listed in `errors[]` from `GET /api/office/packs` without breaking the UI.

---

## 3. Declarative Modular Card Catalog (8 Safe Widget Blocks)

Every room's `cards[]` array (up to 12 cards per room) is rendered purely through DOM APIs (`createElement` / `textContent`, zero `innerHTML`, zero script execution). Only these 8 widget types are accepted:

1. **`kpi_strip`** — Compact metric tiles (`working`, `queued`, `blocked`, `agents`, `couriers`, `projects`):
   ```json
   { "type": "kpi_strip", "title": "空間指標", "metrics": ["working", "queued", "blocked", "agents"] }
   ```
2. **`metric_bars`** — Proportional horizontal bar distribution (`source`: `stages` | `priority` | `projects`):
   ```json
   { "type": "metric_bars", "title": "各階段負載", "source": "stages" }
   ```
3. **`task_list`** — Live filtered room tasks (`buckets`: subset of `["working", "queued", "blocked"]`, `limit`: `1..24`):
   ```json
   { "type": "task_list", "title": "本區任務", "buckets": ["working", "queued", "blocked"], "limit": 6 }
   ```
4. **`decision_feed`** — Top active rules from the Boss Decision Memory store (`category` optional, `limit`: `1..24`):
   ```json
   { "type": "decision_feed", "title": "審查與測試準則", "category": "test_review", "limit": 4 }
   ```
5. **`quick_dispatch`** — Inline 1-line task creation form (`stage`: `spec` | `dev`, optional `placeholder`):
   ```json
   { "type": "quick_dispatch", "title": "快速派單", "stage": "dev", "placeholder": "輸入任務標題…" }
   ```
6. **`live_stream`** — Chronological handoff & courier stream (`limit`: `1..24`):
   ```json
   { "type": "live_stream", "title": "即時交接流", "limit": 6 }
   ```
7. **`action_bar`** — Whitelisted quick action buttons (`focus_camera`, `send_boss`, `open_boss_hud`, `open_tv`, `open_decisions`):
   ```json
   { "type": "action_bar", "title": "快速操作", "actions": ["focus_camera", "send_boss", "open_decisions"] }
   ```
8. **`status_matrix`** — Multi-project or multi-room health grid (`source`: `projects` | `rooms`):
   ```json
   { "type": "status_matrix", "title": "各專案健康矩陣", "source": "projects" }
   ```

---

## 4. Zero-Lock-In Backend Adapters

### A. `DecisionStoreAdapter` (`GET /api/office/decisions`)

The Boss Executive Console's **決策記憶庫** tab and the `decision_feed` widget read strictly in read-only mode (`mode=ro`) from the SQLite database resolved via:
1. `TT_HUB_DB` environment variable,
2. `factory.toml` `hub_db` setting, or
3. Default local hub path (`~/.local/state/tt/hub.sqlite3`).

When no database is mounted, `GET /api/office/decisions` returns HTTP `200` with `{ "ok": true, "available": false, "decisions": [] }` and the UI displays a clean setup hint. All text fields are scrubbed for secrets and user home paths before serialization.

Expected `decisions` table columns: `id`, `policy_code`, `category`, `scope`, `topic`, `decision`, `when_trigger`, `principle`, `default_action`, `authority`, `exceptions`, `status`, `hit_count`, `last_hit_at`, `created_at`, `updated_at`, `tags_json`.

### B. 5-Mode Zero-Lock-In `AgentRelayAdapter` (`POST /api/office/bot-talk`)

Walking up to any employee in `/?view=office` (pressing `T` or clicking the character) opens a fire-and-forget RPG dialogue bubble. Submitting ALWAYS creates a tracked `ready` task in `tt` SQLite (launching a live courier and pulsing the desk counter), then optionally triggers an asynchronous background relay configured outside Git in `~/.config/tt/relay.json` (overridable via `TT_OFFICE_RELAY_PATH`).

Routes resolve in order: `routes["<project>"]` -> `routes["role:<target_role>"]` -> `default`.

**What `relay.status` in the response means**

| `status` | Meaning |
|---|---|
| `task_only` | No relay route (`mode: none`): the task exists, nobody was notified. |
| `queued` | A `cli`, `webhook`, `api`, or `cw_mail_orca` (with `recipient`) relay was handed to a background thread. Nothing is known yet about the delivery, and the page says "排入送出佇列", not "已派發". |
| `dispatched` | Only `cw_mail_orca` without a `recipient` (the built-in wake of the project's owner), as reported by that wake itself. |
| `skipped` | The relay was not started; `reason` says why (`invalid_command`, `flag_like_argument`, `invalid_url`, `sandbox`, ...). The task still exists. |

When a `queued` relay ends, its real result is written to the task's event log as one `office_relay` event (`source: ui`), visible under the task's recent events and pushed to open pages by the live-update stream:

- `relay=delivered mode=cli target=<executable name>` — the command exited `0`, or the HTTP answer was `2xx` (`detail=http=200`).
- `relay=failed mode=webhook target=<scheme://host> detail=http=502` — likewise `detail=exit=<code>`, `detail=timeout`, or the name of the error class (for example `FileNotFoundError` when the executable is missing).

Only that short summary is stored. The command's output is discarded unread, and response bodies, request headers, tokens, and the webhook path never reach the database.

#### Mode 1: `none` (Task-Only — Universal Default)
```json
{
  "default": { "mode": "none" }
}
```

#### Mode 2: `cli` (Local Coding Agent CLI — Explicit Argv List, Strictly `shell=False`)
Placeholders `{message}`, `{task_id}`, `{project}`, and `{role}` are substituted into individual argv arguments (never into the executable, `command[0]`):
```json
{
  "default": {
    "mode": "cli",
    "command": ["claude", "-p", "[{task_id}/{project}] {message}"],
    "timeout": 20
  },
  "routes": {
    "role:review": {
      "mode": "cli",
      "command": ["codex", "exec", "Review task {task_id}: {message}"]
    },
    "alpha": {
      "mode": "cli",
      "command": ["my-agent", "say", "--", "{message}"]
    },
    "beta": {
      "mode": "cli",
      "command": ["my-agent", "say", "--body={message}"]
    }
  }
}
```

**Keep a message from being read as an option.** The text is whatever was typed in the office, so it may start with `-` (`--force`, `-n`). An argument holding a placeholder is checked after substitution, and the command is **not started** (`"status": "skipped", "reason": "flag_like_argument"`) when the result would begin with `-` in a place where the target CLI still reads options. Three template shapes are always safe:

| Template | Why it is safe |
|---|---|
| `["tool", "say", "--", "{message}"]` | Everything after a literal `--` is positional for the target CLI, so any text is sent as-is. **Recommended for a bare `{message}`.** |
| `["tool", "say", "--body={message}"]` | The value stays attached to its flag (`--name=` or `-n=`, name made of letters, digits, `.`, `_`, `-`). |
| `["tool", "-p", "[{task_id}] {message}"]` | A fixed prefix that does not start with `-` keeps the whole argument from looking like an option. |

A bare `["tool", "send", "{message}"]` works for ordinary text and is refused only for a message that starts with `-`; add `--` to accept those too. A placeholder in `command[0]` is refused as `invalid_command`.

#### Mode 3: `webhook` (n8n / Dify / Custom Automation Server)
URL must be `https://` or loopback `http://127.0.0.1` / `http://localhost`. Optional bearer tokens MUST come from an environment variable name (`auth_env`) — inline secrets are rejected:
```json
{
  "default": {
    "mode": "webhook",
    "url": "http://127.0.0.1:5678/webhook/tt-office",
    "auth_env": "TT_WEBHOOK_TOKEN",
    "timeout": 8
  }
}
```

#### Mode 4: `api` (OpenAI-Compatible / Anthropic / Local Ollama)
API keys MUST be referenced via `api_key_env` (never stored inline in `relay.json`):
```json
{
  "default": {
    "mode": "api",
    "provider": "ollama",
    "base_url": "http://127.0.0.1:11434",
    "model": "qwen2.5-coder:14b",
    "timeout": 15
  },
  "routes": {
    "role:spec": {
      "mode": "api",
      "provider": "openai",
      "base_url": "https://api.openai.com/v1",
      "model": "gpt-4.1-mini",
      "api_key_env": "OPENAI_API_KEY"
    }
  }
}
```

#### Mode 5: `cw_mail_orca` (Optional Local Hub Mailbox Wake)
```json
{
  "default": {
    "mode": "cw_mail_orca"
  },
  "routes": {
    "alpha": {
      "mode": "cw_mail_orca",
      "recipient": "bot:alpha-owner"
    }
  }
}
```

---

### C. `BlockedAsksAdapter` (`GET /api/office/blocked-asks`, `POST /api/office/blocked-asks/answer`)

The Boss Command Deck's **等你決定** section and every project room drawer list the questions that wait on the owner, and let the owner answer them in place (pick an option and/or type a reply, then **送出回覆並喚醒**). Three sources are merged into one list:

| `kind` | Source | Answer is delivered by |
| --- | --- | --- |
| `runner_item` | `<cli> bot list --json` (un-paused bots), then `<cli> bot item list --bot <name> --status needs-you --json` per bot | `<cli> orchestration send --to bot:<name> --item <n> --type handoff --subject "Owner decision on item #<n>" --body-file - --retry-request <request_id> --json` (answer text on `stdin`) |
| `runner_gate` | `<cli> orchestration gate-list --json` | `<cli> orchestration gate-resolve --id <gate_id> --resolution=<text> --retry-request <request_id> --json` |
| `tt_task` | Local tasks waiting on the owner (`decision` / `blocked` state, owner `wait_for`, or an open card) | An `owner_answer` event on the task, then the `AgentRelayAdapter` route of its project (section B) |

`<cli>` is the runner CLI resolved from the `TT_RUNNER_CLI` environment variable or the `factory.toml` `runner_cli` setting; bots are always discovered through it, never from a list in this repository. A local task that carries `item=<n>` in its handoff reference is folded into the matching `runner_item`.

- **Never blocks the page**: each query runs with a 5s timeout (bot queries at most 6 at a time) under an 8s overall budget, and results are cached for 12s (`?refresh=1` bypasses the cache; a delivered answer clears it). Without a runner CLI, or when it fails, the list falls back to local tasks and reports `"runner_available": false`.
- **Request**: `POST` requires the same `Host` / `Origin` / `X-CSRF-Token` checks as every other write, and a JSON body of `{kind, ask_id, bot_name?, item_number?, gate_id?, task_id?, selected_option?, answer_text?, request_id}`. Identifiers are validated against strict patterns; a picked option, typed text, or both must be present (`400 invalid_answer` otherwise); the text is at most 2000 characters after control characters are dropped, and replies that look like credentials are refused (`400 sensitive`).
- **Idempotent**: repeating a `request_id` within 5 minutes replays the first result without sending twice; the same id with a different body is `409 request_conflict`. An answer addressed to a different bot than the one the list shows for that item is refused (`409 ask_changed`). The id is also handed to the runner as `--retry-request`.
- **Delivery**: `{"ok": true, "delivery": "dispatched", ...}` when the runner (or a relay route) accepted the answer — for a relay route the nested `relay.status` is `queued` and the real result follows as an `office_relay` event on the task (section B); a `tt_task` answer with no relay route is stored and reported as `"delivery": "recorded"`, and the toast says so instead of claiming a wake-up. A runner failure is `502` with a short scrubbed `detail`; no runner CLI is `503 runner_unavailable`.
- **Subprocess hygiene**: explicit argv lists with `shell=False`; the answer text never becomes a separate command-line argument; the runner's own session variables are removed from the child environment.

---

## 5. Copy-Pasteable 1-Shot LLM Expansion Prompt Template

Paste the prompt below into any LLM (replacing `[填入你的團隊類型與工作流程]`) to generate a ready-to-drop `pack.json` in seconds:

```text
請幫我設計一份符合 tt Office World 2.0 Schema v1 的自訂辦公室擴充包 JSON（儲存為 ~/.config/tt/office-packs/<id>/pack.json）。

我的團隊類型與工作流程：[填入你的團隊類型與工作流程，例如：電商行銷團隊、法律事務所、獨立遊戲工作室]

嚴格規範：
1. 頂層欄位必須包含：
   - "version": 1
   - "id": 小寫英文、數字或連字號（^[a-z0-9][a-z0-9_-]{1,39}$），不可使用 software-hq / creative-studio / ops-command
   - "name": 繁體中文名稱（1..48 字）
   - "description": 一句簡介（<=180 字）
   - "theme_accent": 6 碼 HEX 色票（如 "#f59e0b"）
   - "counter_labels": 恰好 3 個簡短中文字串（各 2..4 字），對應 [進行中, 待辦, 卡關]
   - "zone_tints": 可選，為 war / review / sre 指定柔和 rgba(r, g, b, 0.12) 環境色溫
   - "rooms": 必須包含 boss, war, review, sre, pod, lounge, balcony 七個房間設定
2. 每個房間可設定 label、role、subtitle、accent，以及 cards 陣列（最多 8 張卡片）。
3. cards[].type 只能使用這 8 種安全元件：
   - kpi_strip (metrics: ["working","queued","blocked","agents","couriers","projects"])
   - metric_bars (source: "stages" | "priority" | "projects")
   - task_list (buckets: ["working","queued","blocked"], limit: 1..12)
   - decision_feed (limit: 1..8, 可選 category)
   - quick_dispatch (stage: "spec" | "dev", placeholder)
   - live_stream (limit: 1..12)
   - action_bar (actions: ["focus_camera","send_boss","open_boss_hud","open_tv","open_decisions"])
   - status_matrix (source: "projects" | "rooms")
4. 請直接輸出純合法 JSON（不要加註解、不要包含任何個資、本機路徑或金鑰）。
```
