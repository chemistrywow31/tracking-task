"""Operator-facing message catalog selected by `[defaults] locale` in factory.toml.

Only text a person reads (mail headers, next-action hints, alert lines) lives here. Machine-read
values (states, reasons, JSON keys) never change with the locale. An unknown locale or key falls
back to English, and a missing key returns the key itself so a typo is visible instead of fatal.
"""

from __future__ import annotations

DEFAULT_LOCALE = "en"

_CATALOG: dict[str, dict[str, str]] = {
    "en": {
        "relay.c3_review_header": "C3 high-risk task entered review; architect review requested:",
        "relay.dep_unlocked_header": "Upstream dependency closed and unlocked this task on an idle project:",
        "relay.ready_header": "Highest-priority ready task detected on an idle project:",
        "relay.parent_closed_note": "Parent task {task_id} closed{sha_suffix}; all dependencies satisfied.",
        "sense.nudge.subject": "[tt-sense] stall alert ({reason}): {task_id}",
        "sense.nudge.intro": "tt-sense 0-token check detected a stalled or starved task:",
        "sense.nudge.age": "- Age: {age}m | nudge #{count}",
        "sense.nudge.final_cap": "- Notice: reached automated nudge limit ({count}); further automatic reminders are paused until task progress or worker activity.",
        "sense.nudge.footer": "Inspect the active worker / PR CI and resume progress; if awaiting human/external input, set state to waiting.",
        "sense.sre.next.add": "Waiting for SRE to take over deployment / operations",
        "sense.sre.next.start": "SRE deployment / operations in progress",
        "sense.sre.next.block": "SRE deployment blocked; waiting for architect confirmation",
        "sense.sre.next.done": "SRE verified and delivered",
        "sense.cmo.next.start": "CMO publish in progress",
        "sense.cmo.next.block": "CMO publish blocked; waiting for owner confirmation",
        "sense.cmo.next.done": "CMO publish completed",
        "sync.next.ready": "Ready for dispatch",
        "sync.next.running": "In progress",
        "sync.next.done": "Done",
        "sync.next.children_delivered": "All child tasks delivered",
        "sync.next.split_child": "Ready to start (split from parent)",
        "sync.next.merged": "Auto-closed (PR merged)",
        "sync.next.archived": "Archived (stale backlog cleanup)",
        "sync.next.stage.dispatch": "Intake and dispatch",
        "sync.next.stage.spec": "Planning and slicing",
        "sync.next.stage.dev": "Implementation in progress",
        "sync.next.stage.test": "Testing and verification",
        "sync.next.stage.review": "In review",
        "sync.next.stage.deploy": "Deployment in progress",
        "sync.next.stage_prefix": "Entered stage: ",
        "sync.split.parent_wait": "child tasks in progress ({n})",
        "sync.split.parent_next": "Split into {n} child tasks",
        "sync.board.all_projects": "all",
        "sync.board.empty": "[{prog} board | {scope}] 0 open tasks.",
        "sync.board.header": "[{prog} board | {scope} | {n} tasks]",
        "sync.pipelines.builtin": "built-in",
        "sync.pipelines.custom": "custom",
        "sync.pipelines.default": "default",
        "sync.pipelines.none": "(none)",
        "sync.pipelines.chain": "  stages: {chain}",
        "sync.pipelines.projects": "  projects: {projects}",
        "sync.pipelines.bound": "bound",
        "sync.pipelines.unbound": "default",
        "sync.pipelines.project_header": "[{prog} pipelines | project: {project} -> {pipeline} ({note})]",
        "sync.pipelines.header": "[{prog} pipelines | default: {default} | {n} pipelines]",
        "sync.pipelines.fallback": "(config unreadable, using the built-in presets: {warning})",
    },
    "zh-TW": {
        "relay.c3_review_header": "C3 高風險任務已進入 review，請 Chief Architect 進行獨立審查：",
        "relay.dep_unlocked_header": "上游依賴已完成並自動解鎖，專案目前閒置，請立即接手推進：",
        "relay.ready_header": "偵測到新就緒最高優先任務且專案目前閒置，請立即接手推進：",
        "relay.parent_closed_note": "父任務 {task_id} 已結案{sha_suffix}，所有前置依賴已清空。",
        "sense.nudge.subject": "[tt-sense] 任務卡死提醒 ({reason}): {task_id}",
        "sense.nudge.intro": "tt-sense 0-token 感測偵測到任務卡死／待推進：",
        "sense.nudge.age": "- Age: {age}m | 第 {count} 次自動喚醒",
        "sense.nudge.final_cap": "- 提示：已達連續自動催辦上限（第 {count} 次），在任務狀態／階段更新或出現新 worker 活動前將暫停重複喚醒。",
        "sense.nudge.footer": "請檢查對應 worker／PR 狀態並恢復推進；若等待外部回應請更新為 waiting。",
        "sense.sre.next.add": "待 SRE 接手部署／維運",
        "sense.sre.next.start": "SRE 部署／維運執行中",
        "sense.sre.next.block": "SRE 部署受阻，待架構師確認",
        "sense.sre.next.done": "SRE 已驗收上線交付",
        "sense.cmo.next.start": "CMO 發布執行中",
        "sense.cmo.next.block": "CMO 發布受阻，待負責人確認",
        "sense.cmo.next.done": "CMO 發布已完成",
        "sync.next.ready": "待派工",
        "sync.next.running": "推進中",
        "sync.next.done": "已完成",
        "sync.next.children_delivered": "子任務已全數交付",
        "sync.next.split_child": "待開工（由指揮官切分）",
        "sync.next.merged": "已合併自動結案",
        "sync.next.archived": "已歸檔（v2 清理舊殘留）",
        "sync.next.stage.dispatch": "受理與分派任務",
        "sync.next.stage.spec": "規劃與切分 PR",
        "sync.next.stage.dev": "開發實作中",
        "sync.next.stage.test": "測試驗證中",
        "sync.next.stage.review": "審查把關中",
        "sync.next.stage.deploy": "SRE 部署／維運執行中",
        "sync.next.stage_prefix": "進入階段：",
        "sync.split.parent_wait": "子 PR 進行中 ({n} 筆)",
        "sync.split.parent_next": "已切分 {n} 筆子 PR 上貨架",
        "sync.board.all_projects": "全部專案",
        "sync.board.empty": "【{prog} 看板｜{scope}】目前無未完成任務（0 筆）。",
        "sync.board.header": "【{prog} 剩餘未完成看板｜{scope}｜共 {n} 筆】",
        "sync.pipelines.builtin": "內建",
        "sync.pipelines.custom": "自訂",
        "sync.pipelines.default": "預設",
        "sync.pipelines.none": "（無）",
        "sync.pipelines.chain": "  站點鏈：{chain}",
        "sync.pipelines.projects": "  綁定專案：{projects}",
        "sync.pipelines.bound": "已綁定",
        "sync.pipelines.unbound": "使用預設",
        "sync.pipelines.project_header": "【{prog} 流水線藍圖｜專案：{project} -> {pipeline}（{note}）】",
        "sync.pipelines.header": "【{prog} 流水線藍圖｜預設：{default}｜共 {n} 條】",
        "sync.pipelines.fallback": "（設定檔讀取異常，已回退內建 3 套 Preset：{warning}）",
    },
}


def locales() -> tuple[str, ...]:
    return tuple(_CATALOG)


def text(key: str, locale: str | None = None, **fmt: object) -> str:
    """Message for `key` in `locale`, formatted with `fmt`."""
    table = _CATALOG.get((locale or DEFAULT_LOCALE).strip(), _CATALOG[DEFAULT_LOCALE])
    template = table.get(key)
    if template is None:
        template = _CATALOG[DEFAULT_LOCALE].get(key, key)
    return template.format(**fmt) if fmt else template
