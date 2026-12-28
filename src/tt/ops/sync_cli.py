"""Zero-friction anti-drop task backlog CLI (`tt sync`).

Config-driven (reads project aliases, GitHub repo mappings, owner bots, and DB paths
from ``tt.config``). Compatible with the ``tasks.sqlite3`` schema and Web UI while
supporting ``--after`` dependency chaining, ``split`` into child tasks, in-place edits of
queued tasks (``update`` without a state), and 0-token auto-relay.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sqlite3
import subprocess
import sys
import time
import uuid
from contextlib import closing
from pathlib import Path
from typing import Any

from .. import config as cfg_mod
from .. import messages, model_config, model_dispatch, split_groups
from .. import model_config_store as model_settings
from ..config import FactoryConfig
from ..hub import store as hub_store

STATE_MAP = {
    "todo": "ready",
    "ready": "ready",
    "draft": "draft",
    "dispatch": "ready",
    "triage": "ready",
    "assign": "ready",
    "spec": "running",
    "dev": "running",
    "test": "running",
    "running": "running",
    "in-progress": "running",
    "review": "review",
    "deploy": "running",
    "sre": "running",
    "ship": "running",
    "waiting": "waiting",
    "decision": "decision",
    "needs-you": "decision",
    "blocked": "blocked",
    "done": "closed",
    "closed": "closed",
}

STAGE_ALIASES = {
    "triage": "dispatch",
    "assign": "dispatch",
    "sre": "deploy",
    "ship": "deploy",
}

VALID_STAGES = ("dispatch", "spec", "dev", "test", "review", "deploy")
SPEC_STAGES = frozenset({"dispatch", "triage", "assign", "spec", "plan", "intake", "research", "brief"})
SHIP_STAGES = frozenset({"review", "approve", "audit", "qa_signoff", "deploy", "sre", "ship", "done"})
SEGMENT_TO_STAGE = {
    "spec": "spec",
    "dev": "dev",
    "ship": "review",
}
DETAIL_FILE_MAX_CHARS = 512
_CARD_TABLE_DDL = """
CREATE TABLE IF NOT EXISTS card (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES task(id), action_scope TEXT NOT NULL,
  question TEXT NOT NULL, options TEXT NOT NULL, advice TEXT NOT NULL, reason TEXT NOT NULL,
  fallback TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('open','answered','skipped')),
  answer TEXT, due_at INTEGER NOT NULL, rev INTEGER NOT NULL DEFAULT 1, used_at INTEGER
);
"""

parse_meta = hub_store.parse_meta
format_meta = hub_store.format_meta
SecretLeakError = hub_store.SecretLeakError
check_secret_leak = hub_store.check_secret_leak
ensure_no_secret_leak = hub_store.ensure_no_secret_leak


_IMPLICIT_STATE_STAGES = {
    "dispatch": "dispatch",
    "triage": "dispatch",
    "assign": "dispatch",
    "spec": "spec",
    "dev": "dev",
    "test": "test",
    "deploy": "deploy",
    "sre": "deploy",
    "ship": "deploy",
}

_STAGE_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,24}$")
_STAGE_PLACEHOLDERS = frozenset({"none", "null"})


def normalize_stage(raw: str | None) -> str | None:
    """Validate and normalize a pipeline stage slug (7-stage canonical + aliases + custom slugs)."""
    if raw is None:
        return None
    slug = str(raw).strip().lower()
    if slug in _STAGE_PLACEHOLDERS or not _STAGE_SLUG_RE.fullmatch(slug):
        raise ValueError(
            f"invalid stage '{raw}' for --stage (expected lowercase slug [a-z0-9][a-z0-9_-]{{0,24}}, "
            "e.g. dispatch, spec, dev, test, review, deploy, done)"
        )
    return STAGE_ALIASES.get(slug, slug)


def stage_to_segment(stage: str | None, state: str | None = None) -> str | None:
    norm_state = state.strip().lower() if state else None
    if not stage:
        return "ship" if norm_state == "review" else None
    norm = stage.strip().lower()
    if not norm:
        return "ship" if norm_state == "review" else None
    norm = STAGE_ALIASES.get(norm, norm)
    if norm in SPEC_STAGES:
        return "spec"
    if norm in SHIP_STAGES or norm_state == "review":
        return "ship"
    if _STAGE_SLUG_RE.fullmatch(norm):
        return "dev"
    return None


def default_next_for_stage(stage: str, locale: str | None = None) -> str:
    key = f"sync.next.stage.{stage}"
    known = messages.text(key, locale)
    if known != key:
        return known
    return f"{messages.text('sync.next.stage_prefix', locale)}{stage}"


def _all_locales(key: str) -> frozenset[str]:
    return frozenset(messages.text(key, loc) for loc in messages.locales())


def is_idle_next(text: str | None) -> bool:
    """A next-action that only says "not started": blank, the ready default, or the split-child default."""
    t = (text or "").strip()
    return not t or t in _all_locales("sync.next.ready") or t in _all_locales("sync.next.split_child")


def is_generic_next(text: str | None) -> bool:
    """A next-action the CLI wrote itself (in any locale), so a real note may replace it."""
    t = (text or "").strip()
    if is_idle_next(t) or t in _all_locales("sync.next.running"):
        return True
    for stage in VALID_STAGES:
        if t in _all_locales(f"sync.next.stage.{stage}"):
            return True
    return any(t.startswith(prefix) for prefix in _all_locales("sync.next.stage_prefix"))


def _t(cfg: FactoryConfig, key: str, **fmt: Any) -> str:
    return messages.text(key, cfg.locale, **fmt)


def _has_column(conn: sqlite3.Connection, table: str, column: str) -> bool:
    cols = {row[1] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}
    return column in cols

_SCHEMA_SQL = Path(__file__).resolve().parents[1] / "schema.sql"


def _has_foreign_layout(db_path: Path) -> bool:
    """Whether an existing ledger's tables or columns contradict this schema, so it cannot be migrated.

    Read-only: only the layout check of each migration runs, nothing is written or backed up.
    """
    from .. import migrate

    conn = sqlite3.connect(db_path.resolve().as_uri() + "?mode=ro", uri=True, timeout=10.0)
    try:
        for _name, ddl in migrate.MIGRATIONS():
            migrate.missing(conn, ddl)
    except ValueError:
        return True
    finally:
        conn.close()
    return False


def ensure_tasks_db(db_path: Path) -> None:
    """Create and migrate tasks.sqlite3 if missing or uninitialized."""
    from .. import migrate

    db_path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(str(db_path), timeout=10.0)) as conn:
        has_task = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task'").fetchone()
        if not has_task:
            migrate.task_sync_supported(conn)  # reject a damaged ledger before creating anything
            conn.executescript(_SCHEMA_SQL.read_text(encoding="utf-8"))
        try:
            current = migrate.applied_all(conn)
        except ValueError:
            if migrate.task_sync_supported(conn) or not _has_foreign_layout(db_path):
                raise
            return
        if not current:
            if migrate.task_sync_supported(conn):
                raise ValueError("Incomplete core migrations")
            if _has_foreign_layout(db_path):
                return
            migrate.ensure_migrated(db_path)
        migrate.ensure_task_sync(db_path, conn)


def connect_tasks_db(db_path: Path, *, init_if_missing: bool = True) -> sqlite3.Connection:
    if init_if_missing:
        ensure_tasks_db(db_path)
    conn = sqlite3.connect(str(db_path), timeout=10.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def _resolve_tasks_db(args: argparse.Namespace, cfg: FactoryConfig) -> Path:
    return hub_store.get_tasks_db_path(getattr(args, "db", None), config=cfg)


def _resolve_hub_db(args: argparse.Namespace, cfg: FactoryConfig, tasks_db: Path | None = None) -> Path | None:
    """Hub DB a ledger write may relay through: `--hub-db`, else the hub paired with this ledger."""
    explicit = getattr(args, "hub_db", None)
    if explicit and str(explicit).strip():
        return Path(str(explicit).strip()).expanduser()
    return cfg.hub_db_for_ledger(tasks_db)


def _safe_auto_relay(
    args: argparse.Namespace,
    cfg: FactoryConfig,
    *,
    tasks_db: Path,
    task_id: str,
    reason: str,
) -> dict[str, Any]:
    if getattr(args, "no_wake", False):
        return {"dispatched": False, "skip_reason": "no_wake"}
    hub_db = _resolve_hub_db(args, cfg, tasks_db)
    if hub_db is None:
        return {"dispatched": False, "skip_reason": "hub_db_unconfigured"}
    try:
        return hub_store.relay_auto_dispatch(
            tasks_db,
            hub_db,
            task_id=task_id,
            reason=reason,
            from_agent="sys:tt-sync",
            config=cfg,
        )
    except (sqlite3.Error, OSError, ValueError, LookupError, RuntimeError, subprocess.SubprocessError) as exc:
        return {"dispatched": False, "error": str(exc)[:200]}


def _safe_unlock_and_relay(
    args: argparse.Namespace,
    cfg: FactoryConfig,
    *,
    tasks_db: Path,
    completed_task_id: str,
    merge_sha: str = "",
) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    if getattr(args, "no_wake", False):
        return [], None
    hub_db = _resolve_hub_db(args, cfg, tasks_db)
    if hub_db is None:
        return [], {"dispatched": False, "skip_reason": "hub_db_unconfigured"}
    try:
        relays = hub_store.unlock_and_relay_dependents(
            tasks_db,
            hub_db,
            completed_task_id=completed_task_id,
            merge_sha=merge_sha,
            from_agent="sys:tt-sync",
            config=cfg,
        )
        return relays, None
    except (sqlite3.Error, OSError, ValueError, LookupError, RuntimeError, subprocess.SubprocessError) as exc:
        return [], {"dispatched": False, "error": str(exc)[:200]}


def parse_after_args(after_values: list[str] | None, existing_csv: str = "") -> list[str]:
    parents: list[str] = []
    seen: set[str] = set()
    sources: list[str] = []
    if existing_csv:
        sources.append(existing_csv)
    if after_values:
        sources.extend(after_values)
    for raw in sources:
        for part in str(raw).split(","):
            pid = part.strip()
            if pid and pid not in seen:
                seen.add(pid)
                parents.append(pid)
    return parents


def insert_deps(conn: sqlite3.Connection, child_id: str, parent_ids: list[str]) -> None:
    if not parent_ids:
        return
    has_dep = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dep'").fetchone()
    if not has_dep:
        return
    for pid in parent_ids:
        conn.execute(
            "INSERT OR IGNORE INTO dep (child, parent, needs, scope) VALUES (?, ?, 'DONE', 'tt-sync')",
            (child_id, pid),
        )


def insert_event(
    conn: sqlite3.Connection,
    task_id: str,
    kind: str,
    evidence: str,
    now: int,
    source: str = "tt-sync",
) -> None:
    ev_key = f"{source}:{task_id}:{kind}:{now}:{uuid.uuid4().hex[:8]}"
    conn.execute(
        """
        INSERT INTO event (source, event_key, task_id, run_id, kind, happened_at, seen_at, evidence_ref)
        VALUES (?, ?, ?, NULL, ?, ?, ?, ?)
        """,
        (source, ev_key, task_id, kind, now, now, evidence[:300]),
    )


NOTE_APPEND_SEP = " ;; "
NOTE_MAX_CHARS = 4000
_TRANSIENT_LIVE_KEYS = ("live_stage", "live_state", "live_worker")


def append_note(existing: str | None, addition: str) -> str:
    """Append ``addition`` to an existing note without losing any of it.

    Raises ``ValueError`` instead of truncating once the combined note would exceed
    ``NOTE_MAX_CHARS``: note history is never dropped silently.
    """
    base = (existing or "").strip()
    extra = (addition or "").strip()
    if not extra:
        raise ValueError("--append-note must be non-empty")
    combined = f"{base}{NOTE_APPEND_SEP}{extra}" if base else extra
    if len(combined) > NOTE_MAX_CHARS:
        raise ValueError(
            f"note would exceed {NOTE_MAX_CHARS} chars ({len(combined)}); move long requirements into the "
            "task contract (--contract <path>) and append a short pointer instead"
        )
    return combined


def _has_table(conn: sqlite3.Connection, table: str) -> bool:
    return bool(conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone())


def record_done_milestones(conn: sqlite3.Connection, task_id: str, evidence: str, now: int) -> None:
    """Write the ``DONE`` milestones that ``dep`` edges on this task wait on (every scope, see hub store)."""
    hub_store.record_done_milestones(conn, task_id, evidence, now)


def clear_done_milestones(conn: sqlite3.Connection, task_id: str) -> None:
    """Drop the ``DONE`` milestones when a closed task is reopened."""
    hub_store.clear_done_milestones(conn, task_id)


def retire_open_cards(
    conn: sqlite3.Connection,
    task_id: str,
    *,
    prev_state: str | None,
    new_state: str,
    now: int,
) -> int:
    """Retire unanswered open cards when a task leaves ``decision`` or closes."""
    return hub_store.retire_open_cards(conn, task_id, prev_state=prev_state, new_state=new_state, now=now)


def maybe_auto_close_parent(
    conn: sqlite3.Connection,
    child_meta: dict[str, str],
    now: int,
    merge_sha: str = "",
    locale: str | None = None,
    *,
    dry_run: bool = False,
    virtual_closed: set[str] | None = None,
    clear_stall: bool = False,
    event_source: str = "tt-sync",
) -> str | None:
    """Close a split parent once every child carrying ``parent=<id>`` is closed.

    ``virtual_closed`` names tasks the caller has decided to close in this pass but may not have
    written yet (a dry run writes nothing): they count as closed children, and a parent already in
    the set is not closed twice. With ``dry_run`` the parent id is returned without any write.
    ``clear_stall`` also resets the parent's sensed stall reason (the sensor's own close does).
    """
    parent_id = (child_meta.get("parent") or "").strip()
    if not parent_id or parent_id.lower() in ("none", "null", "-"):
        return None
    vclosed = virtual_closed or set()
    if parent_id in vclosed:
        return None
    parent = conn.execute("SELECT id, state, handoff_ref FROM task WHERE id = ?", (parent_id,)).fetchone()
    if not parent or parent["state"] == "closed":
        return None
    candidates = conn.execute(
        "SELECT id, state, handoff_ref FROM task WHERE handoff_ref IS NOT NULL AND handoff_ref LIKE '%parent=%'"
    ).fetchall()
    children = [
        r
        for r in candidates
        if r["id"] != parent_id and hub_store.parse_meta(r["handoff_ref"]).get("parent") == parent_id
    ]
    if not children or not all(r["state"] == "closed" or r["id"] in vclosed for r in children):
        return None
    if dry_run:
        return parent_id

    p_meta = hub_store.parse_meta(parent["handoff_ref"])
    for key in _TRANSIENT_LIVE_KEYS:
        p_meta.pop(key, None)
    if clear_stall:
        p_meta["stall_reason"] = "none"
    if merge_sha:
        p_meta["merge_sha"] = merge_sha
    last_act = f"auto-close parent ({len(children)}/{len(children)} children done)"
    conn.execute(
        """
        UPDATE task
        SET state = 'closed', rev = rev + 1, ui_rev = ui_rev + 1, runner = 'idle', term = NULL,
            paused = 0, paused_at = NULL, wait_for = NULL, next_action = ?,
            last_action = ?, last_at = ?, handoff_ref = ?
        WHERE id = ?
        """,
        (
            messages.text("sync.next.children_delivered", locale),
            last_act,
            now,
            hub_store.format_meta(p_meta) or None,
            parent_id,
        ),
    )
    retire_open_cards(conn, parent_id, prev_state=parent["state"], new_state="closed", now=now)
    record_done_milestones(conn, parent_id, last_act, now)
    insert_event(conn, parent_id, "closed", f"{parent['state']}->closed | {last_act}", now, source=event_source)
    return parent_id


def _parse_decision_options(
    raw_options: list[str] | None,
    recommend: str | None = None,
) -> tuple[list[dict[str, Any]], str]:
    """Parse repeatable ``--option`` values (``label`` or ``label::detail``) into card option dicts."""
    rec_clean = (recommend or "").strip()
    parsed: list[dict[str, Any]] = []
    for raw in raw_options or []:
        text = str(raw or "").strip()
        if not text:
            continue
        if "::" in text:
            label_part, detail_part = text.split("::", 1)
            label = label_part.strip()
            detail = detail_part.strip()
        else:
            label = text
            detail = ""
        if not label:
            continue
        is_rec = bool(rec_clean and label == rec_clean)
        parsed.append({"label": label, "detail": detail, "recommended": is_rec})
    advice = rec_clean or next((o["label"] for o in parsed if o["recommended"]), "")
    return parsed, advice


def segment_to_stage(segment: str | None) -> str | None:
    if not segment:
        return None
    return SEGMENT_TO_STAGE.get(segment.strip().lower())


def task_has_column(conn: sqlite3.Connection, col_name: str) -> bool:
    cols = {r[1] for r in conn.execute("PRAGMA table_info(task)").fetchall()}
    return col_name in cols


def _validate_detail_file(raw: str | None) -> str | None:
    """Validate and normalize ``--detail-file`` before storing in ``handoff_ref``."""
    if raw is None:
        return None
    val = str(raw).strip()
    if not val:
        raise ValueError("--detail-file must be non-empty")
    if len(val) > DETAIL_FILE_MAX_CHARS:
        raise ValueError(f"--detail-file exceeds max length ({DETAIL_FILE_MAX_CHARS} chars)")
    if "|" in val or any(ord(ch) < 32 or ord(ch) == 127 for ch in val):
        raise ValueError("--detail-file must not contain control characters or '|'")
    return val


def _validate_decision_card_args(
    question: str | None,
    raw_options: list[str] | None,
) -> None:
    """Reject malformed explicit decision-card arguments before opening the DB."""
    if question is not None and not str(question).strip():
        raise ValueError("--question must be non-empty")
    for raw in raw_options or []:
        text = str(raw or "").strip()
        if not text:
            raise ValueError("--option must be non-empty")
        label = text.split("::", 1)[0].strip() if "::" in text else text
        if not label:
            raise ValueError("--option label must be non-empty")


def upsert_decision_card(
    conn: sqlite3.Connection,
    task_id: str,
    *,
    question: str | None,
    options_raw: list[str] | None,
    recommend: str | None,
    reason: str | None,
    fallback: str | None,
    default_question: str,
    now: int,
) -> dict[str, Any] | None:
    """Create or update an open ``card`` row with structured decision details for a task."""
    has_payload = any(
        val not in (None, "", [])
        for val in (question, options_raw, recommend, reason, fallback)
    )
    if not has_payload:
        return None
    has_card = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='card'"
    ).fetchone()
    if not has_card:
        conn.execute(_CARD_TABLE_DDL)

    opts, advice = _parse_decision_options(options_raw, recommend=recommend)
    q_text = (question or "").strip() or default_question
    reason_text = (reason or "").strip()
    fb_text = (fallback or "").strip() or advice or "pause"
    opts_json = json.dumps(opts, ensure_ascii=False)

    existing = conn.execute(
        "SELECT id, question, options, advice, reason, fallback, rev FROM card "
        "WHERE task_id = ? AND status = 'open' AND action_scope = 'decision' "
        "ORDER BY due_at ASC, id ASC LIMIT 1",
        (task_id,),
    ).fetchone()
    if existing:
        card_id = existing["id"]
        new_rev = int(existing["rev"] or 1) + 1
        final_q = (question or "").strip() or existing["question"]
        if options_raw:
            final_opts = opts_json
        elif recommend is not None:
            rec_clean = recommend.strip()
            try:
                prev_opts = json.loads(existing["options"] or "[]")
            except ValueError:
                prev_opts = []
            rebuilt: list[dict[str, Any]] = []
            for item in prev_opts if isinstance(prev_opts, list) else []:
                if isinstance(item, str) and item.strip():
                    lbl = item.strip()
                    rebuilt.append({"label": lbl, "detail": "", "recommended": bool(rec_clean and lbl == rec_clean)})
                elif isinstance(item, dict):
                    lbl = str(item.get("label") or "").strip()
                    if not lbl:
                        continue
                    rebuilt.append({
                        **item,
                        "label": lbl,
                        "recommended": bool(rec_clean and lbl == rec_clean),
                    })
            final_opts = json.dumps(rebuilt, ensure_ascii=False)
        else:
            final_opts = existing["options"]
        final_advice = advice if (recommend or options_raw) else existing["advice"]
        final_reason = reason_text if reason is not None else existing["reason"]
        final_fb = (fallback or "").strip() or (final_advice if (recommend or options_raw) else existing["fallback"]) or "pause"
        conn.execute(
            """
            UPDATE card
            SET question = ?, options = ?, advice = ?, reason = ?, fallback = ?, rev = rev + 1
            WHERE id = ?
            """,
            (final_q, final_opts, final_advice, final_reason, final_fb, card_id),
        )
        return {
            "id": card_id,
            "rev": new_rev,
            "question": final_q,
            "options_count": len(json.loads(final_opts or "[]")),
            "advice": final_advice,
        }

    card_id = f"card-{task_id}-{uuid.uuid4().hex[:6]}"
    conn.execute(
        """
        INSERT INTO card (id, task_id, action_scope, question, options, advice, reason, fallback, status, due_at)
        VALUES (?, ?, 'decision', ?, ?, ?, ?, ?, 'open', ?)
        """,
        (card_id, task_id, q_text, opts_json, advice, reason_text, fb_text, now + 86400),
    )
    return {
        "id": card_id,
        "rev": 1,
        "question": q_text,
        "options_count": len(opts),
        "advice": advice,
    }


def _has_decision_card_flags(args: argparse.Namespace, *, include_reason: bool = False) -> bool:
    fields = ("question", "option", "recommend", "fallback")
    if include_reason:
        fields = (*fields, "reason")
    return any(getattr(args, name, None) not in (None, "", []) for name in fields)


def cmd_add(args: argparse.Namespace, cfg: FactoryConfig) -> int:
    tasks_db = _resolve_tasks_db(args, cfg)
    proj = cfg.norm_project(args.project)
    now = int(time.time())
    task_id = args.id or f"{proj}-{time.strftime('%m%d')}-{uuid.uuid4().hex[:6]}"
    meta: dict[str, str] = {}
    if args.complexity:
        meta["complexity"] = args.complexity
    if args.pr:
        meta["pr"] = str(args.pr)
    if args.item:
        meta["item"] = str(args.item)
    try:
        detail_file = _validate_detail_file(getattr(args, "detail_file", None))
        _validate_decision_card_args(getattr(args, "question", None), getattr(args, "option", None))
    except ValueError as exc:
        return _fail(str(exc))
    if args.contract:
        meta["contract"] = args.contract
    if detail_file:
        meta["detail_file"] = detail_file
    if args.runner:
        meta["harness"] = args.runner
    after_ids = parse_after_args(args.after)
    if after_ids:
        meta["after"] = ",".join(after_ids)

    explicit_state_raw = getattr(args, "state", None)
    has_strict_card = _has_decision_card_flags(args, include_reason=False)
    if explicit_state_raw is None:
        raw_state = "decision" if has_strict_card else "todo"
    else:
        raw_state = explicit_state_raw
    state = STATE_MAP[raw_state]
    if state != "decision" and has_strict_card:
        return _fail("decision card flags (--question/--option/--recommend/--fallback) require --state decision")
    raw_stage = getattr(args, "stage", None)
    explicit_stage: str | None = None
    if raw_stage is not None:
        try:
            explicit_stage = normalize_stage(raw_stage)
        except ValueError as exc:
            print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
            return 2

    if explicit_stage:
        stage: str | None = explicit_stage
    elif raw_state in _IMPLICIT_STATE_STAGES:
        stage = _IMPLICIT_STATE_STAGES[raw_state]
    elif state == "review":
        stage = "review"
    elif state == "running":
        stage = "dev"
    else:
        stage = None

    segment = stage_to_segment(stage, state=state)
    if stage:
        meta["stage"] = stage

    runner_col = "active" if state in ("running", "review") else "idle"
    if args.next:
        next_act = args.next
    elif stage:
        next_act = default_next_for_stage(stage, cfg.locale)
    else:
        next_act = _t(cfg, "sync.next.running" if state == "running" else "sync.next.ready")
    last_act = args.note or f"{PROG} add ({args.complexity})"
    title_clean = args.title.strip()
    if not title_clean:
        return _fail("title must be non-empty")

    try:
        ensure_no_secret_leak(
            title_clean,
            next_act,
            last_act,
            args.contract,
            detail_file,
            getattr(args, "question", None),
            getattr(args, "reason", None),
            getattr(args, "recommend", None),
            getattr(args, "fallback", None),
            *(getattr(args, "option", None) or []),
        )
    except SecretLeakError as exc:
        return _fail(str(exc))

    card_out: dict[str, Any] | None = None
    try:
        with connect_tasks_db(tasks_db) as conn:
            has_segment = task_has_column(conn, "segment")
            if has_segment:
                conn.execute(
                    """
                    INSERT INTO task (
                      id, project, title, state, driver, term, run_id, rev,
                      wait_for, next_action, last_action, last_at, check_at,
                      handoff_ref, baseline, runner, priority, sort_key, paused, paused_at, ui_rev, segment
                    ) VALUES (?, ?, ?, ?, ?, NULL, NULL, 1, NULL, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, NULL, 0, ?)
                    """,
                    (
                        task_id,
                        proj,
                        args.title.strip(),
                        state,
                        args.driver,
                        next_act,
                        last_act,
                        now,
                        now + 86400,
                        format_meta(meta) or None,
                        runner_col,
                        args.priority,
                        float(now),
                        segment,
                    ),
                )
            else:
                conn.execute(
                    """
                    INSERT INTO task (
                      id, project, title, state, driver, term, run_id, rev,
                      wait_for, next_action, last_action, last_at, check_at,
                      handoff_ref, baseline, runner, priority, sort_key, paused, paused_at, ui_rev
                    ) VALUES (?, ?, ?, ?, ?, NULL, NULL, 1, NULL, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, NULL, 0)
                    """,
                    (
                        task_id,
                        proj,
                        args.title.strip(),
                        state,
                        args.driver,
                        next_act,
                        last_act,
                        now,
                        now + 86400,
                        format_meta(meta) or None,
                        runner_col,
                        args.priority,
                        float(now),
                    ),
                )
            insert_deps(conn, task_id, after_ids)
            if state == "decision":
                card_out = upsert_decision_card(
                    conn,
                    task_id,
                    question=getattr(args, "question", None),
                    options_raw=getattr(args, "option", None),
                    recommend=getattr(args, "recommend", None),
                    reason=getattr(args, "reason", None),
                    fallback=getattr(args, "fallback", None),
                    default_question=next_act or title_clean,
                    now=now,
                )
            if state == "closed":
                record_done_milestones(conn, task_id, last_act, now)
            insert_event(conn, task_id, "add", f"{title_clean} [{format_meta(meta)}]", now)
            conn.commit()
    except sqlite3.IntegrityError as exc:
        print(json.dumps({"ok": False, "error": f"dependency/integrity error: {exc}"}, ensure_ascii=False), file=sys.stderr)
        return 2

    out: dict[str, Any] = {"ok": True, "id": task_id, "project": proj, "state": state, "meta": meta, "after": after_ids}
    if card_out is not None:
        out["card"] = card_out
    if stage:
        out["stage"] = stage
        out["segment"] = segment
    if state == "ready":
        if args.no_wake:
            out["auto_relay"] = {"dispatched": False, "skip_reason": "no_wake"}
        else:
            out["auto_relay"] = _safe_auto_relay(args, cfg, tasks_db=tasks_db, task_id=task_id, reason="new_ready")
    out["effective_model_config"] = model_dispatch.resolve_task_effective_model(
        tasks_db, out["id"], factory=cfg)["effective_model_config"]
    print(json.dumps(out, ensure_ascii=False))
    return 0


def cmd_split(args: argparse.Namespace, cfg: FactoryConfig) -> int:
    """Split a parent task into chained (default) or parallel ready child tasks, idempotently."""
    tasks_db = _resolve_tasks_db(args, cfg)
    parent_id = args.parent_id.strip()
    mode = args.mode or "chain"
    parent_state = args.parent_state
    now = int(time.time())
    raw_rationale = getattr(args, "rationale", None)
    rationale = split_groups.sanitize_meta_value(raw_rationale, limit=240) if raw_rationale is not None else ""

    clean_titles: list[str] = []
    for raw_title in args.titles:
        title = raw_title.strip()
        if not title:
            return _fail("child title must be non-empty")
        if title in clean_titles:
            return _fail(f"duplicate child title in split: {title}")
        clean_titles.append(title)
    try:
        hub_store.ensure_no_secret_leak(*clean_titles, raw_rationale)
    except hub_store.SecretLeakError as exc:
        return _fail(str(exc))

    children_out: list[dict[str, Any]] = []
    created_ids: set[str] = set()
    reused_count = 0
    proj = ""
    group_id = parent_id
    group_title = ""

    conn = connect_tasks_db(tasks_db)
    try:
        conn.execute("BEGIN IMMEDIATE")
        parent = conn.execute("SELECT * FROM task WHERE id = ?", (parent_id,)).fetchone()
        if not parent:
            conn.rollback()
            return _fail(f"parent task not found: {parent_id}")

        has_seg = _has_column(conn, "task", "segment")
        proj = cfg.norm_project(parent["project"])
        parent_meta = hub_store.parse_meta(parent["handoff_ref"])
        group_id = (parent_meta.get("group_id") or "").strip() or parent_id
        group_title = (
            (parent_meta.get("group_title") or "").strip()
            or split_groups.sanitize_meta_value(parent["title"], limit=160)
            or parent_id
        )
        complexity = args.complexity or parent_meta.get("complexity") or "C1"
        item_val = str(args.item) if args.item is not None else parent_meta.get("item")
        priority = args.priority if args.priority is not None else int(parent["priority"] if parent["priority"] is not None else 2)
        driver = parent["driver"] or "harness"

        # Children already created for this parent make a re-run a no-op for them.
        existing_children: list[sqlite3.Row] = []
        existing_by_title: dict[str, sqlite3.Row] = {}
        all_child_ids: list[str] = []
        for er in conn.execute(
            "SELECT * FROM task WHERE project = ? ORDER BY sort_key ASC, last_at ASC, id ASC",
            (parent["project"],),
        ).fetchall():
            if hub_store.parse_meta(er["handoff_ref"]).get("parent") == parent_id:
                existing_children.append(er)
                all_child_ids.append(er["id"])
                existing_by_title[er["title"].strip()] = er

        new_titles_count = sum(1 for title in clean_titles if title not in existing_by_title)
        total_children_planned = len(existing_children) + new_titles_count
        next_pos = len(existing_children) + 1
        existing_pos_by_id = {er["id"]: idx for idx, er in enumerate(existing_children, start=1)}

        # If appending new children to an existing split, keep existing auto pr_order denominators in sync.
        if new_titles_count > 0:
            for er in existing_children:
                e_meta = hub_store.parse_meta(er["handoff_ref"])
                changed = False
                if not (e_meta.get("group_id") or "").strip():
                    e_meta["group_id"] = group_id
                    changed = True
                if not (e_meta.get("group_title") or "").strip() and group_title:
                    e_meta["group_title"] = group_title
                    changed = True
                target_order = f"{existing_pos_by_id[er['id']]}/{total_children_planned}"
                if split_groups.is_auto_pr_order(e_meta.get("pr_order")) and e_meta.get("pr_order") != target_order:
                    e_meta["pr_order"] = target_order
                    changed = True
                if changed:
                    conn.execute(
                        "UPDATE task SET handoff_ref = ?, rev = rev + 1, ui_rev = ui_rev + 1 WHERE id = ?",
                        (hub_store.format_meta(e_meta) or None, er["id"]),
                    )

        prev_child_id: str | None = None
        for idx, title in enumerate(clean_titles):
            after_list = [prev_child_id] if (mode == "chain" and prev_child_id) else []
            existing = existing_by_title.get(title)
            if existing is not None:
                cid = existing["id"]
                fresh_row = conn.execute("SELECT state, handoff_ref FROM task WHERE id = ?", (cid,)).fetchone()
                c_meta = hub_store.parse_meta(fresh_row["handoff_ref"] if fresh_row else existing["handoff_ref"])
                had_after = parse_after_args(None, existing_csv=c_meta.get("after", ""))
                merged_after = parse_after_args(after_list, existing_csv=c_meta.get("after", ""))
                meta_dirty = False
                if after_list and prev_child_id not in had_after:
                    c_meta["after"] = ",".join(merged_after)
                    meta_dirty = True
                if not (c_meta.get("group_id") or "").strip():
                    c_meta["group_id"] = group_id
                    meta_dirty = True
                if not (c_meta.get("group_title") or "").strip() and group_title:
                    c_meta["group_title"] = group_title
                    meta_dirty = True
                if not (c_meta.get("pr_order") or "").strip():
                    c_meta["pr_order"] = f"{existing_pos_by_id[cid]}/{total_children_planned}"
                    meta_dirty = True
                if rationale and c_meta.get("split_rationale") != rationale:
                    c_meta["split_rationale"] = rationale
                    meta_dirty = True
                if meta_dirty:
                    conn.execute(
                        "UPDATE task SET handoff_ref = ?, rev = rev + 1, ui_rev = ui_rev + 1 WHERE id = ?",
                        (hub_store.format_meta(c_meta) or None, cid),
                    )
                if after_list and prev_child_id not in had_after:
                    insert_deps(conn, cid, after_list)
                reused_count += 1
                child_rec: dict[str, Any] = {
                    "id": cid,
                    "title": title,
                    "state": existing["state"],
                    "after": merged_after,
                    "parent": parent_id,
                    "group_id": c_meta.get("group_id") or group_id,
                    "group_title": c_meta.get("group_title") or group_title,
                    "pr_order": c_meta.get("pr_order") or f"{existing_pos_by_id[cid]}/{total_children_planned}",
                }
                if c_meta.get("split_rationale"):
                    child_rec["split_rationale"] = c_meta["split_rationale"]
                children_out.append(child_rec)
                prev_child_id = cid
                continue

            cid = f"{proj}-{time.strftime('%m%d')}-{uuid.uuid4().hex[:6]}"
            pr_order = f"{next_pos}/{total_children_planned}"
            next_pos += 1
            c_meta = {
                "parent": parent_id,
                "group_id": group_id,
                "group_title": group_title,
                "pr_order": pr_order,
                "stage": "dev",
                "complexity": complexity,
            }
            if rationale:
                c_meta["split_rationale"] = rationale
            if item_val:
                c_meta["item"] = str(item_val)
            if parent_meta.get("contract"):
                c_meta["contract"] = parent_meta["contract"]
            if parent_meta.get("harness"):
                c_meta["harness"] = parent_meta["harness"]
            if after_list:
                c_meta["after"] = ",".join(after_list)
            ref_str = hub_store.format_meta(c_meta)
            columns = [
                "id", "project", "title", "state", "driver", "rev", "next_action", "last_action", "last_at",
                "check_at", "handoff_ref", "baseline", "runner", "priority", "sort_key", "paused", "ui_rev",
            ]  # fmt: skip
            values: list[Any] = [
                cid, parent["project"], title, "ready", driver, 1, _t(cfg, "sync.next.split_child"),
                f"split from {parent_id}", now, now + 86400, ref_str or None, 0, "idle", priority,
                float(now) + idx * 0.001, 0, 0,
            ]  # fmt: skip
            if has_seg:
                columns.append("segment")
                values.append("dev")
            conn.execute(
                f"INSERT INTO task ({', '.join(columns)}) VALUES ({', '.join('?' * len(columns))})",
                values,
            )
            insert_deps(conn, cid, after_list)
            insert_event(conn, cid, "add", f"split_from={parent_id} | {title} [{ref_str}]", now)
            created_ids.add(cid)
            all_child_ids.append(cid)
            child_rec = {
                "id": cid,
                "title": title,
                "state": "ready",
                "after": after_list,
                "parent": parent_id,
                "group_id": group_id,
                "group_title": group_title,
                "pr_order": pr_order,
            }
            if rationale:
                child_rec["split_rationale"] = rationale
            children_out.append(child_rec)
            prev_child_id = cid

        total_children = len(all_child_ids)
        if parent_state == "waiting":
            parent_wait_for: str | None = _t(cfg, "sync.split.parent_wait", n=total_children)
        elif parent_state == "closed":
            parent_wait_for = None
        else:
            parent_wait_for = parent["wait_for"]
        parent_next = _t(cfg, "sync.split.parent_next", n=total_children)
        parent_last = f"{PROG} split ({mode}) -> {total_children} children"
        if parent_state == "closed":
            for key in _TRANSIENT_LIVE_KEYS:
                parent_meta.pop(key, None)

        # Re-running an identical split leaves the parent untouched (no rev bump, no event).
        parent_needs_update = (
            bool(created_ids)
            or parent["state"] != parent_state
            or parent["wait_for"] != parent_wait_for
            or parent["next_action"] != parent_next
        )
        if parent_needs_update:
            conn.execute(
                """
                UPDATE task
                SET state = ?, rev = rev + 1, ui_rev = ui_rev + 1, runner = ?, term = ?,
                    paused = CASE WHEN ? = 'closed' THEN 0 ELSE paused END,
                    paused_at = CASE WHEN ? = 'closed' THEN NULL ELSE paused_at END,
                    wait_for = ?, next_action = ?, last_action = ?, last_at = ?, check_at = ?, handoff_ref = ?
                WHERE id = ?
                """,
                (
                    parent_state,
                    "active" if parent_state == "running" else "idle",
                    None if parent_state == "closed" else parent["term"],
                    parent_state,
                    parent_state,
                    parent_wait_for,
                    parent_next,
                    parent_last,
                    now,
                    now + 86400,
                    hub_store.format_meta(parent_meta) or None,
                    parent_id,
                ),
            )
            retire_open_cards(conn, parent_id, prev_state=parent["state"], new_state=parent_state, now=now)
            if parent_state == "closed":
                record_done_milestones(conn, parent_id, parent_last, now)
            child_ids_csv = ",".join(c["id"] for c in children_out)
            insert_event(
                conn,
                parent_id,
                "closed" if parent_state == "closed" else "progress",
                f"{parent['state']}->{parent_state} | split {mode} ({len(children_out)}): {child_ids_csv}",
                now,
            )
        conn.commit()
        models = model_dispatch.ModelSnapshot(conn, factory=cfg)
        summaries = models.summaries(conn, [parent_id, *(child["id"] for child in children_out)])
    except sqlite3.IntegrityError as exc:
        conn.rollback()
        return _fail(f"dependency/integrity error: {exc}")
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()

    # Only children created by this call and free of dependencies are relayed: a reused child was
    # relayed when it was first created, so re-running a split never wakes anyone twice.
    auto_relays: list[dict[str, Any]] = []
    for child in children_out:
        child["effective_model_config"] = summaries[child["id"]]
        if child["after"] or child["id"] not in created_ids:
            continue
        if args.no_wake:
            auto_relays.append({"task_id": child["id"], "dispatched": False, "skip_reason": "no_wake"})
        else:
            auto_relays.append(_safe_auto_relay(args, cfg, tasks_db=tasks_db, task_id=child["id"], reason="new_ready"))

    print(
        json.dumps(
            {
                "ok": True,
                "parent_id": parent_id,
                "group_id": group_id,
                "group_title": group_title,
                "project": proj,
                "mode": mode,
                "parent_state": parent_state,
                "effective_model_config": summaries[parent_id],
                "children": children_out,
                "created_count": len(created_ids),
                "reused_count": reused_count,
                "auto_relays": auto_relays,
            },
            ensure_ascii=False,
        )
    )
    return 0


_IN_PLACE_EDIT_FLAGS = (
    "title",
    "append_note",
    "note",
    "next",
    "wait_for",
    "stage",
    "pr",
    "sha",
    "runner",
    "complexity",
    "item",
    "contract",
    "detail_file",
    "question",
    "reason",
    "option",
    "recommend",
    "fallback",
    "after",
)


def _fail(message: str) -> int:
    print(json.dumps({"ok": False, "error": message}, ensure_ascii=False), file=sys.stderr)
    return 2


def _canonical_json(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _sha256_hex(value):
    return hashlib.sha256(_canonical_json(value).encode("utf-8")).hexdigest()


def _match_idempotency_receipt(row, fingerprint):
    stored = json.loads(row["receipt_json"] or "null")
    result = stored.get("res") if isinstance(stored, dict) else None
    task = result.get("task") if isinstance(result, dict) else None
    if (not isinstance(task, dict) or not stored.get("op") or not isinstance(stored.get("m"), dict)
            or not re.fullmatch("[0-9a-f]{64}", str(stored.get("fprint")))
            or result.get("ok") is not True or result.get("replayed") is not False
            or any(result.get(k) != row[k] for k in ("cursor", "task_id", "rev", "idempotency_key"))
            or result.get("event_key") != f"te1:{row['cursor']}" or not isinstance(row["rev"], int)
            or result.get("prev_rev") != row["rev"] - 1 or task.get("id") != row["task_id"]
            or task.get("rev") != row["rev"] or task.get("project") != row["project"]
            or not {"state", "stage", "paused"} <= task.keys()):
        raise ValueError("Inconsistent receipt")
    if stored["op"] == "sync.update" and stored["fprint"] == fingerprint:
        return dict(result, replayed=True)
    return None


def _sync_error(code, task_id=None, **details):
    result = {"ok": False, "error": dict(code=code, **details)}
    if task_id is not None:
        result["task_id"] = task_id
    print(_canonical_json(result))
    return 5 if code.endswith("_conflict") or code == "cursor_ahead" else 2


def _number(value, minimum=0, maximum=2**63 - 1):
    if not re.fullmatch("[0-9]+", value):
        raise ValueError("Invalid integer")
    number = int(value)
    if not minimum <= number <= maximum:
        raise ValueError("Integer out of range")
    return number


def _sync_label(value):
    if value is None:
        return None
    if not value.isprintable() or not 1 <= len(value.strip()) <= 128:
        raise ValueError("Invalid sync label")
    ensure_no_secret_leak(value.strip())
    return value.strip()


def _update_fingerprint(args, title, append, detail, stage):
    request = {name: getattr(args, name) for name in _IN_PLACE_EDIT_FLAGS}
    for field in ("question", "reason", "recommend", "fallback"):
        if request[field] is not None:
            request[field] = request[field].strip()
    implied = "review" if args.state == "review" else _IMPLICIT_STATE_STAGES.get(args.state)
    request.update(
        title=title, append_note=append, detail_file=detail, after=parse_after_args(args.after),
        option=_parse_decision_options(args.option, recommend=args.recommend)[0],
        state=STATE_MAP.get(args.state), stage=stage or implied,
        expect_rev=args.expect_rev, expect_cursor=args.expect_cursor, no_wake=args.no_wake,
        origin=args.origin, causation_id=args.causation_id,
    )
    return _sha256_hex(["sync.update.v1", args.id, request])


def _high_water_mark(conn):
    return conn.execute("SELECT COALESCE(MAX(cursor), 0) FROM task_event_cursor").fetchone()[0]


def _existing_ledger(path, mode):
    conn = sqlite3.connect(path.resolve().as_uri() + "?mode=" + mode, uri=True, timeout=5)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def cmd_events(args, cfg):
    from .. import migrate

    try:
        since = _number(args.since)
        limit = _number(args.limit, 1, 500)
    except ValueError:
        return _sync_error("invalid_input")
    path = _resolve_tasks_db(args, cfg)
    if not path.is_file():
        return _sync_error("migration_required")
    with closing(_existing_ledger(path, "ro")) as conn:
        conn.execute("BEGIN")
        if not migrate.task_sync_supported(conn):
            return _sync_error("migration_required")
        high = _high_water_mark(conn)
        if since > high:
            return _sync_error("cursor_ahead", since=since, high_water_mark=high)
        sql = """SELECT cursor,task_id,project,source,kind,happened_at,rev,origin,idempotency_key,causation_id
                 FROM task_event_cursor"""
        if args.task is not None and args.project is not None:
            # Without statistics SQLite may otherwise walk the whole project's event range.
            sql += " INDEXED BY task_event_by_task"
        sql += " WHERE cursor > ? AND cursor <= ?"
        params = [since, high]
        if args.task is not None:
            sql += " AND task_id = ?"
            params.append(args.task)
        if args.project is not None:
            sql += " AND project = ?"
            params.append(cfg.norm_project(args.project))
        rows = conn.execute(sql + " ORDER BY cursor ASC LIMIT ?", (*params, limit + 1)).fetchall()
    events = [dict(row, event_key=f"te1:{row['cursor']}") for row in rows[:limit]]
    more = len(rows) > limit
    print(_canonical_json({"ok": True, "events": events, "has_more": more,
                           "next_cursor": events[-1]["cursor"] if more else high, "high_water_mark": high}))
    return 0


def _update_receipt(conn, args, prev_rev, cursor, card, parent, fingerprint):
    task = dict(conn.execute("SELECT id,project,state,paused,rev,handoff_ref FROM task WHERE id=?", (args.id,)).fetchone())
    task["paused"] = bool(task["paused"])
    task["stage"] = parse_meta(task.pop("handoff_ref")).get("stage")
    result = {"ok": True, "task_id": args.id, "prev_rev": prev_rev, "rev": task["rev"], "cursor": cursor,
              "event_key": f"te1:{cursor}", "idempotency_key": args.idempotency_key, "replayed": False, "task": task}
    if card:
        result["card"] = {"id": card["id"], "rev": card["rev"]}
    if parent:
        result["auto_closed_parent"] = parent
    receipt = _canonical_json({"op": "sync.update", "fprint": fingerprint, "m": {}, "res": result}) if fingerprint else None
    changed = conn.execute("""UPDATE task_event_cursor SET rev=?, origin=?, causation_id=?,
                              idempotency_key=?, receipt_json=? WHERE cursor=?""",
                           (task["rev"], args.origin, args.causation_id, args.idempotency_key, receipt, cursor))
    if changed.rowcount != 1:
        raise sqlite3.IntegrityError("Missing event cursor")
    return result


def cmd_update(args: argparse.Namespace, cfg: FactoryConfig) -> int:
    from .. import migrate

    def invalid(message):
        return _sync_error("invalid_input", args.id) if args.machine else _fail(message)

    tasks_db = _resolve_tasks_db(args, cfg)
    # No state given = in-place edit: state, runner, wait_for, term, last_at and check_at stay as
    # stored, the event is 'edit' (never progress/closed), and nothing is relayed or unlocked.
    raw_state = getattr(args, "state", None)
    in_place = raw_state is None
    now = int(time.time())

    title_new: str | None = None
    if getattr(args, "title", None) is not None:
        title_new = str(args.title).strip()
        if not title_new:
            return invalid("--title must be non-empty")
    append_text: str | None = None
    if getattr(args, "append_note", None) is not None:
        append_text = str(args.append_note).strip()
        if not append_text:
            return invalid("--append-note must be non-empty")
    if append_text is not None and args.note is not None:
        return invalid("--note replaces the note and --append-note adds to it; pass only one of them")
    if in_place and not any(getattr(args, name, None) not in (None, "", []) for name in _IN_PLACE_EDIT_FLAGS):
        return invalid(
            "nothing to update: pass a state (e.g. running) or at least one edit flag "
            "(--title, --append-note, --note, --next, --wait-for, --stage, --pr, --sha, --runner, "
            "--complexity, --item, --contract, --detail-file, --question, --reason, --option, "
            "--recommend, --fallback, --after)"
        )

    try:
        detail_file = _validate_detail_file(getattr(args, "detail_file", None))
        _validate_decision_card_args(getattr(args, "question", None), getattr(args, "option", None))
    except ValueError as exc:
        return invalid(str(exc))

    has_strict_card = _has_decision_card_flags(args, include_reason=False)
    if not in_place and STATE_MAP[raw_state] != "decision" and has_strict_card:
        return invalid("decision card flags (--question/--option/--recommend/--fallback) require state 'decision'")

    try:
        ensure_no_secret_leak(
            args.next,
            args.note,
            args.wait_for,
            title_new,
            append_text,
            args.contract,
            detail_file,
            getattr(args, "question", None),
            getattr(args, "reason", None),
            getattr(args, "recommend", None),
            getattr(args, "fallback", None),
            *(getattr(args, "option", None) or []),
        )
    except SecretLeakError as exc:
        return invalid(str(exc))

    raw_stage = getattr(args, "stage", None)
    explicit_stage: str | None = None
    if raw_stage is not None:
        try:
            explicit_stage = normalize_stage(raw_stage)
        except ValueError as exc:
            return invalid(str(exc))

    fingerprint = None
    if args.machine:
        try:
            if args.expect_rev is not None:
                args.expect_rev = _number(args.expect_rev, 1)
            if args.expect_cursor is not None:
                args.expect_cursor = _number(args.expect_cursor)
            args.idempotency_key = _sync_label(args.idempotency_key)
            args.origin = _sync_label(args.origin)
            args.causation_id = _sync_label(args.causation_id)
        except ValueError as exc:
            return invalid(str(exc))
        if args.idempotency_key:
            fingerprint = _update_fingerprint(args, title_new, append_text, detail_file, explicit_stage)
        if not tasks_db.is_file():
            return _sync_error("migration_required", args.id)

    with closing(_existing_ledger(tasks_db, "rw") if args.machine else connect_tasks_db(tasks_db)) as conn:
        conn.execute("BEGIN IMMEDIATE")
        supported = migrate.task_sync_supported(conn)
        if args.machine and not supported:
            return _sync_error("migration_required", args.id)
        if fingerprint:
            prior = conn.execute("SELECT * FROM task_event_cursor WHERE idempotency_key=?",
                                 (args.idempotency_key,)).fetchone()
            if prior:
                replay = _match_idempotency_receipt(prior, fingerprint)
                conn.rollback()
                if replay is None:
                    return _sync_error("idempotency_conflict", args.id, idempotency_key=args.idempotency_key)
                print(_canonical_json(replay))
                return 0

        row = conn.execute("SELECT * FROM task WHERE id = ?", (args.id,)).fetchone()
        if not row:
            return _sync_error("missing", args.id) if args.machine else _fail(f"task not found: {args.id}")
        if args.expect_rev is not None and args.expect_rev != row["rev"]:
            return _sync_error("rev_conflict", args.id, expected_rev=args.expect_rev, actual_rev=row["rev"])
        high = _high_water_mark(conn) if supported else None
        if args.expect_cursor is not None:
            if args.expect_cursor > high:
                return _sync_error("cursor_ahead", args.id, expected_cursor=args.expect_cursor, high_water_mark=high)
            latest = conn.execute("SELECT COALESCE(MAX(cursor),0) FROM task_event_cursor WHERE task_id=?",
                                  (args.id,)).fetchone()[0]
            if latest > args.expect_cursor:
                return _sync_error("cursor_conflict", args.id, expected_cursor=args.expect_cursor,
                                   actual_cursor=latest, actual_rev=row["rev"])

        # An in-place edit keeps the stored state verbatim (it may be one STATE_MAP cannot name, e.g. claiming).
        new_state = row["state"] if in_place else STATE_MAP[raw_state]
        if new_state != "decision" and has_strict_card:
            conn.rollback()
            return invalid("decision card flags (--question/--option/--recommend/--fallback) require state 'decision'")
        has_segment = task_has_column(conn, "segment")
        existing_segment = row["segment"] if has_segment else None
        meta = parse_meta(row["handoff_ref"])
        if args.pr is not None:
            meta["pr"] = str(args.pr)
        if args.sha:
            if new_state == "closed":
                meta["merge_sha"] = args.sha
            else:
                meta["sha"] = args.sha
        if args.runner:
            meta["harness"] = args.runner
        if args.complexity:
            meta["complexity"] = args.complexity
        if args.item:
            meta["item"] = str(args.item)
        if args.contract:
            meta["contract"] = args.contract
        if detail_file:
            meta["detail_file"] = detail_file
        after_ids = parse_after_args(args.after, existing_csv=meta.get("after", ""))
        if args.after:
            meta["after"] = ",".join(after_ids)

        if explicit_stage:
            target_stage: str | None = explicit_stage
            meta["stage"] = explicit_stage
            new_segment = stage_to_segment(explicit_stage, state=new_state)
        elif not in_place and raw_state in _IMPLICIT_STATE_STAGES:
            target_stage = _IMPLICIT_STATE_STAGES[raw_state]
            meta["stage"] = target_stage
            new_segment = stage_to_segment(target_stage, state=new_state)
        elif new_state == "review" and not in_place:
            target_stage = "review"
            meta["stage"] = "review"
            new_segment = stage_to_segment("review", state=new_state)
        elif not in_place and new_state == "closed" and "stage" in meta:
            # A staged task that closes lands on the terminal stage
            target_stage = None
            meta["stage"] = "done"
            new_segment = stage_to_segment("done", state=new_state)
        else:
            target_stage = None
            new_segment = existing_segment

        if new_state == "closed" and not in_place:
            meta.pop("live_stage", None)
            meta.pop("live_state", None)
            meta.pop("live_worker", None)

        runner_col = "active" if new_state in ("running", "review") else "idle"
        old_next = (row["next_action"] or "").strip()
        note_clean = (args.note or "").strip()
        if args.next is not None:
            next_act = args.next
        elif in_place:
            next_act = row["next_action"]
        elif new_state == "closed":
            next_act = _t(cfg, "sync.next.done")
        elif target_stage is not None:
            if note_clean and is_generic_next(old_next):
                next_act = note_clean[:120]
            else:
                next_act = default_next_for_stage(target_stage, cfg.locale)
        elif note_clean and is_generic_next(old_next):
            next_act = note_clean[:120]
        elif new_state == "running" and is_idle_next(old_next):
            next_act = _t(cfg, "sync.next.running")
        else:
            next_act = row["next_action"]

        try:
            if append_text is not None:
                last_act = append_note(row["last_action"], append_text)
            elif args.note:
                last_act = args.note
            elif in_place:
                last_act = row["last_action"]
            else:
                last_act = f"{PROG} -> {new_state}"
        except ValueError as exc:
            return invalid(str(exc))
        if args.wait_for is not None:
            wait_for = args.wait_for
        elif in_place:
            wait_for = row["wait_for"]
        else:
            wait_for = None if new_state in ("running", "closed", "ready") else row["wait_for"]
        term_val = None if new_state == "closed" else row["term"]

        auto_closed_parent: str | None = None
        card_out: dict[str, Any] | None = None
        retired_cards = 0
        try:
            sets = ["rev = rev + 1", "ui_rev = ui_rev + 1", "wait_for = ?", "next_action = ?",
                    "last_action = ?", "handoff_ref = ?"]
            params = [wait_for, next_act, last_act, format_meta(meta) or None]
            if title_new is not None:
                sets.append("title = ?")
                params.append(title_new)
            if has_segment:
                sets.append("segment = ?")
                params.append(new_segment)
            if not in_place:
                sets.extend(["state = ?", "runner = ?", "term = ?", "last_at = ?", "check_at = ?",
                             "paused = CASE WHEN ? = 'closed' THEN 0 ELSE paused END",
                             "paused_at = CASE WHEN ? = 'closed' THEN NULL ELSE paused_at END"])
                params.extend([new_state, runner_col, term_val, now, now + 86400, new_state, new_state])
            changed = conn.execute(f"UPDATE task SET {', '.join(sets)} WHERE id = ? AND rev = ?",
                                   (*params, args.id, row["rev"]))
            if changed.rowcount != 1:
                raise sqlite3.IntegrityError("Task revision changed")
            if args.after:
                insert_deps(conn, args.id, after_ids)
            if not in_place:
                retired_cards = retire_open_cards(
                    conn, args.id, prev_state=row["state"], new_state=new_state, now=now
                )
            if new_state == "decision":
                card_out = upsert_decision_card(
                    conn,
                    args.id,
                    question=getattr(args, "question", None),
                    options_raw=getattr(args, "option", None),
                    recommend=getattr(args, "recommend", None),
                    reason=getattr(args, "reason", None),
                    fallback=getattr(args, "fallback", None),
                    default_question=next_act or title_new or row["title"],
                    now=now,
                )
            if in_place:
                changes: list[str] = []
                if title_new is not None and title_new != row["title"]:
                    changes.append(f"title: {row['title']} => {title_new}")
                if append_text is not None:
                    changes.append(f"+note: {append_text}")
                elif args.note:
                    changes.append(f"note: {args.note}")
                if args.next is not None:
                    changes.append(f"next: {args.next}")
                if args.wait_for is not None:
                    changes.append(f"wait_for: {args.wait_for}")
                if detail_file:
                    changes.append(f"detail_file: {detail_file}")
                if card_out is not None:
                    changes.append(f"card: {card_out['id']}@rev{card_out['rev']}")
                detail = " | ".join(changes) or "meta"
                ev_kind = "edit"
                evidence = f"edit[{row['state']}] | {detail} | {format_meta(meta)}"
            else:
                if new_state == "closed":
                    record_done_milestones(conn, args.id, f"{last_act} | {format_meta(meta)}", now)
                elif row["state"] == "closed":
                    clear_done_milestones(conn, args.id)
                ev_kind = "closed" if new_state == "closed" else "progress"
                evidence = f"{row['state']}->{new_state} | {last_act} | {format_meta(meta)}"
            insert_event(conn, args.id, ev_kind, evidence, now)
            # Capture the primary event before a parent close can append its own.
            if supported:
                event = conn.execute("""SELECT cursor, task_id, source, kind FROM task_event_cursor
                                        ORDER BY cursor DESC LIMIT 1""").fetchone()
                if not event or event[0] <= high or tuple(event)[1:] != (args.id, "tt-sync", ev_kind):
                    raise sqlite3.IntegrityError("Missing or inconsistent event cursor")
            if ev_kind == "closed":
                auto_closed_parent = maybe_auto_close_parent(
                    conn, meta, now, merge_sha=meta.get("merge_sha", ""), locale=cfg.locale
                )
            if supported:
                receipt = _update_receipt(conn, args, row["rev"], event["cursor"], card_out,
                                          auto_closed_parent, fingerprint)
            conn.commit()
        except sqlite3.IntegrityError as exc:
            conn.rollback()
            if args.machine:
                return _sync_error("integrity_error", args.id)
            return _fail(f"dependency/integrity error: {exc}")

    out: dict[str, Any] = {"ok": True, "id": args.id, "prev_state": row["state"], "state": new_state, "meta": meta}
    if card_out is not None:
        out["card"] = card_out
    if retired_cards:
        out["retired_cards"] = retired_cards
    if auto_closed_parent:
        out["auto_closed_parent"] = auto_closed_parent
    if meta.get("stage"):
        out["stage"] = meta["stage"]
    if has_segment and new_segment is not None:
        out["segment"] = new_segment
    if title_new is not None:
        out["title"] = title_new
    if append_text is not None:
        out["last_action"] = last_act
    if in_place:
        # A metadata edit is not a state transition: never relay, never unlock.
        out["in_place"] = True
        out["auto_relay"] = {"dispatched": False, "skip_reason": "in_place_edit"}
    elif not args.no_wake:
        if new_state == "closed":
            unlocked_relays, relay_err = _safe_unlock_and_relay(
                args,
                cfg,
                tasks_db=tasks_db,
                completed_task_id=args.id,
                merge_sha=meta.get("merge_sha", ""),
            )
            if auto_closed_parent:
                parent_relays, _ = _safe_unlock_and_relay(
                args,
                cfg,
                tasks_db=tasks_db,
                    completed_task_id=auto_closed_parent,
                    merge_sha=meta.get("merge_sha", ""),
                )
                unlocked_relays.extend(parent_relays)
            out["unlocked_relays"] = unlocked_relays
            if relay_err is not None:
                out["auto_relay"] = relay_err
        elif new_state == "review" and meta.get("complexity") == "C3":
            out["auto_relay"] = _safe_auto_relay(args, cfg, tasks_db=tasks_db, task_id=args.id, reason="c3_review_ready")
        elif new_state == "ready":
            out["auto_relay"] = _safe_auto_relay(args, cfg, tasks_db=tasks_db, task_id=args.id, reason="new_ready")
    else:
        out["auto_relay"] = {"dispatched": False, "skip_reason": "no_wake"}

    if args.machine:
        print(_canonical_json(receipt))
        return 0
    out["effective_model_config"] = model_dispatch.resolve_task_effective_model(
        tasks_db, out["id"], factory=cfg)["effective_model_config"]
    print(json.dumps(out, ensure_ascii=False))
    return 0


def cmd_board(args: argparse.Namespace, cfg: FactoryConfig) -> int:
    from .. import migrate

    tasks_db = _resolve_tasks_db(args, cfg)
    proj = cfg.norm_project(args.project) if args.project else None
    with closing(connect_tasks_db(tasks_db)) as conn:
        conn.execute("BEGIN")
        high = _high_water_mark(conn) if args.json and migrate.task_sync_supported(conn) else None
        has_segment = task_has_column(conn, "segment")
        seg_col = ", segment" if has_segment else ""
        if args.json:
            seg_col += ", rev, paused" if task_has_column(conn, "paused") else ", rev, 0 AS paused"
        sql = f"SELECT id, project, title, state, priority, wait_for, next_action, last_action, last_at, handoff_ref{seg_col} FROM task WHERE 1=1"
        params: list[Any] = []
        if not args.all:
            sql += " AND state != 'closed'"
        if proj:
            sql += " AND project = ?"
            params.append(proj)
        if args.task is not None:
            sql += " AND id = ?"
            params.append(args.task)
        sql += " ORDER BY project ASC, CASE state WHEN 'running' THEN 1 WHEN 'review' THEN 2 WHEN 'decision' THEN 3 WHEN 'ready' THEN 4 WHEN 'waiting' THEN 5 WHEN 'blocked' THEN 6 ELSE 9 END, priority ASC, last_at DESC"
        rows = [dict(r) for r in conn.execute(sql, params).fetchall()]
        if args.json:
            models = model_dispatch.ModelSnapshot(conn, factory=cfg, task_id=args.task)
            for row in rows:
                row["rev"] = int(row["rev"])
                row["paused"] = bool(row["paused"])
                if args.task is not None:
                    row["cards"] = []
                    if conn.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='card'").fetchone():
                        row["cards"] = [dict(card) for card in conn.execute(
                            "SELECT id, rev, status FROM card WHERE task_id = ? AND action_scope = 'decision' ORDER BY id",
                            (args.task,))]
                row["effective_model_config"] = models.resolve(row)

    for r in rows:
        meta = parse_meta(r.get("handoff_ref"))
        eff_stage = meta.get("live_stage") or meta.get("stage") or segment_to_stage(r.get("segment"))
        if eff_stage:
            r["stage"] = eff_stage
        if meta.get("live_stage"):
            r["live_stage"] = meta["live_stage"]

    if args.json:
        print(json.dumps({"count": len(rows), "tasks": rows, "high_water_mark": high}, ensure_ascii=False, indent=2))
        return 0

    scope = proj or _t(cfg, "sync.board.all_projects")
    if not rows:
        print(_t(cfg, "sync.board.empty", prog=PROG, scope=scope))
        return 0

    print(_t(cfg, "sync.board.header", prog=PROG, scope=scope, n=len(rows)))
    cur_p = None
    for r in rows:
        if r["project"] != cur_p:
            cur_p = r["project"]
            print(f"\n[{cur_p}]")
        meta = parse_meta(r.get("handoff_ref"))
        tags = []
        if r.get("stage"):
            tags.append(f"stage:{r['stage']}")
        if meta.get("complexity"):
            tags.append(meta["complexity"])
        if meta.get("pr"):
            tags.append(f"PR#{meta['pr']}")
        if meta.get("item"):
            tags.append(f"item:{meta['item']}")
        if meta.get("harness"):
            tags.append(meta["harness"])
        tag_str = f" ({', '.join(tags)})" if tags else ""
        nxt = f" -> {r['next_action']}" if r.get("next_action") else ""
        print(f"  - [{r['state'].upper()}] {r['id']}{tag_str}: {r['title']}{nxt}")
    return 0


def cmd_reconcile(args: argparse.Namespace, cfg: FactoryConfig) -> int:
    tasks_db = _resolve_tasks_db(args, cfg)
    now = int(time.time())
    closed_ids: list[dict[str, Any]] = []
    auto_closed_parents: list[str] = []
    checked = 0

    with connect_tasks_db(tasks_db) as conn:
        rows = conn.execute("SELECT id, project, title, state, handoff_ref FROM task WHERE state != 'closed'").fetchall()

        for r in rows:
            if r["id"] in auto_closed_parents:
                continue
            meta = hub_store.parse_meta(r["handoff_ref"])
            pr_num = meta.get("pr")
            if not pr_num:
                m = re.search(r"#(\d+)", r["title"])
                if m:
                    pr_num = m.group(1)
            gh_repo = cfg.gh_repo_for(r["project"])
            if not pr_num or not gh_repo:
                continue
            checked += 1
            proc = subprocess.run(
                ["gh", "pr", "view", str(pr_num), "-R", gh_repo, "--json", "state,mergeCommit"],
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
            if proc.returncode != 0 or not proc.stdout.strip():
                continue
            info = json.loads(proc.stdout)
            if info.get("state") == "MERGED":
                msha = (info.get("mergeCommit") or {}).get("oid", "")[:12]
                item_rec: dict[str, Any] = {"id": r["id"], "project": r["project"], "pr": pr_num, "merge_sha": msha}
                closed_ids.append(item_rec)
                if not args.dry_run:
                    meta["pr"] = str(pr_num)
                    if msha:
                        meta["merge_sha"] = msha
                    for key in _TRANSIENT_LIVE_KEYS:
                        meta.pop(key, None)
                    conn.execute(
                        """
                        UPDATE task
                        SET state = 'closed', rev = rev + 1, ui_rev = ui_rev + 1,
                            runner = 'idle', term = NULL, paused = 0, paused_at = NULL,
                            next_action = ?,
                            last_action = ?, last_at = ?, handoff_ref = ?
                        WHERE id = ?
                        """,
                        (
                            _t(cfg, "sync.next.merged"),
                            f"{PROG} reconcile: PR #{pr_num} merged ({msha})",
                            now,
                            hub_store.format_meta(meta),
                            r["id"],
                        ),
                    )
                    retire_open_cards(conn, r["id"], prev_state=r["state"], new_state="closed", now=now)
                    record_done_milestones(conn, r["id"], f"reconcile PR #{pr_num} merged {msha}", now)
                    insert_event(conn, r["id"], "closed", f"reconcile PR #{pr_num} merged {msha}", now)
                    closed_parent = maybe_auto_close_parent(conn, meta, now, merge_sha=msha, locale=cfg.locale)
                    if closed_parent:
                        item_rec["auto_closed_parent"] = closed_parent
                        auto_closed_parents.append(closed_parent)
        if not args.dry_run:
            conn.commit()

    out: dict[str, Any] = {
        "ok": True,
        "dry_run": args.dry_run,
        "checked_prs": checked,
        "auto_closed": len(closed_ids),
        "items": closed_ids,
    }
    if auto_closed_parents:
        out["auto_closed_parent"] = auto_closed_parents[0]
        out["auto_closed_parents"] = auto_closed_parents
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def cmd_archive_stale(args: argparse.Namespace, cfg: FactoryConfig) -> int:
    tasks_db = _resolve_tasks_db(args, cfg)
    now = int(time.time())
    cutoff = now - int(args.older_than_hours * 3600)
    with connect_tasks_db(tasks_db) as conn:
        rows = conn.execute(
            "SELECT id, project, state, last_at FROM task WHERE state != 'closed' AND last_at < ?",
            (cutoff,),
        ).fetchall()
        ids = [r["id"] for r in rows]
        if not args.dry_run and ids:
            for r in rows:
                tid = r["id"]
                conn.execute(
                    """
                    UPDATE task
                    SET state = 'closed',
                        rev = rev + 1,
                        ui_rev = ui_rev + 1,
                        runner = 'idle',
                        term = NULL,
                        paused = 0,
                        paused_at = NULL,
                        wait_for = NULL,
                        next_action = ?,
                        last_action = 'archived-stale',
                        last_at = ?
                    WHERE id = ?
                    """,
                    (_t(cfg, "sync.next.archived"), now, tid),
                )
                retire_open_cards(conn, tid, prev_state=r["state"], new_state="closed", now=now)
                record_done_milestones(conn, tid, "archived-stale (stale backlog cleanup)", now)
                insert_event(conn, tid, "closed", "archived-stale (stale backlog cleanup)", now)
            conn.commit()

    print(
        json.dumps(
            {"ok": True, "dry_run": args.dry_run, "older_than_hours": args.older_than_hours, "archived_count": len(ids)},
            ensure_ascii=False,
        )
    )
    return 0


# Command the `sense` subcommand hands its arguments to. Empty: the sensing engine runs in this
# process. A wrapper that ships its own sensing entry point names it here, so both are one program.
SENSE_COMMAND: tuple[str, ...] = ()


def cmd_sense(args: argparse.Namespace, extra_args: list[str]) -> int:
    from . import sense_cli

    fwd = list(extra_args)
    if args.db and "--db" not in fwd:
        fwd = ["--db", str(args.db), *fwd]
    if args.hub_db and "--hub-db" not in fwd:
        fwd = ["--hub-db", str(args.hub_db), *fwd]
    if args.config and "--config" not in fwd:
        fwd = ["--config", str(args.config), *fwd]
    if SENSE_COMMAND:
        return int(subprocess.run([*SENSE_COMMAND, *fwd], check=False).returncode)
    return sense_cli.main(fwd)


# What a bare `pipelines` runs: "list" prints the stored blueprint file as JSON (`tt.ui.pipelines`);
# "show" prints the merged read-only view. A wrapper that predates `list` sets this to "show".
PIPELINES_DEFAULT_COMMAND = "list"
_PIPELINES_STORE_COMMANDS = ("list", "validate", "apply")


def cmd_pipelines(args: argparse.Namespace, extra_args: list[str]) -> int:
    fwd = list(extra_args)
    if not fwd and PIPELINES_DEFAULT_COMMAND in _PIPELINES_STORE_COMMANDS:
        fwd = [PIPELINES_DEFAULT_COMMAND]
    if fwd and fwd[0] in _PIPELINES_STORE_COMMANDS:
        from ..ui import pipelines as pipelines_mod

        return int(pipelines_mod.main(fwd))

    from . import pipelines_view

    if fwd and fwd[0] == "show":
        fwd = fwd[1:]
    view_args = pipelines_view.build_show_parser(PROG).parse_args(fwd)
    return pipelines_view.show(view_args, cfg_mod.load_config(args.config), PROG)


# Program name shown in usage and error text; a wrapper installed under another name sets it before main()
PROG = "tt sync"


def _add_models_parser(sub):
    models = sub.add_parser("models", help="Inspect model settings and report worker adoption")
    actions = models.add_subparsers(dest="action", required=True)
    for name in ("resolve", "show", "set-global", "set-task", "reset-task", "receipt"):
        parser = actions.add_parser(name)
        parser.set_defaults(func=cmd_models)
        parser.add_argument("--json", action="store_true", help="Compact JSON")
        if name not in ("show", "set-global"):
            parser.add_argument("id")
        if name not in ("resolve", "show"):
            parser.add_argument("--request-id")
            parser.add_argument("--expected-revision", type=int)
        if name in ("resolve", "set-global", "set-task", "receipt"):
            parser.add_argument("--stage", type=_model_stage, help="Exact pipeline stage key")
        if name in ("set-global", "set-task", "receipt"):
            for field in ("runner", "model", "effort"):
                parser.add_argument("--" + field)
        if name.startswith("set-"):
            parser.add_argument("--fallback", type=json.loads, help="Ordered JSON array of runner/model/effort objects")
            parser.add_argument("--config-json", type=json.loads, help="Replace the entire configuration")
        if name == "receipt":
            parser.add_argument("--status", required=True, choices=("dispatched", "adopted", "fallback_used", "unsupported"))
            parser.add_argument("--config-revision", required=True, help="Opaque resolution from the launch")
            parser.add_argument("--reason", help="Short machine-readable reason code")


def _model_stage(value):
    if not model_config.STAGE_KEY_RE.fullmatch(value):
        raise argparse.ArgumentTypeError("invalid pipeline stage key")
    return value


def _model_change(args, current, fields):
    stage = args.stage
    if args.fallback is not None:
        fields["fallback"] = args.fallback
    if args.config_json is not None:
        if stage or fields:
            raise ValueError("use either --config-json or individual settings")
        return args.config_json
    if not fields:
        raise ValueError("missing model settings")
    if args.action == "set-task":
        current = current or {}
        current["mode"] = "override"
    if stage:
        rule = current.setdefault("stages", {}).setdefault(stage, {})
    else:
        rule = current.setdefault("default", {})
    rule.update(fields)
    return current


def _models_result(args, cfg):
    db = _resolve_tasks_db(args, cfg)
    action = args.action
    if action in ("show", "set-global"):
        snapshot = model_settings.load_global_config()
        if action == "show":
            return dict(snapshot, revision=snapshot["config"]["revision"])
        current = snapshot["config"]
    else:
        resolved = model_dispatch.resolve_task_effective_model(
            db, args.id, stage_override=args.stage if action == "resolve" else None, factory=cfg
        )
        if action == "resolve":
            return resolved
        current = resolved["task_model_config"]

    revision = args.expected_revision if args.expected_revision is not None else current["revision"]
    options = {"expected_revision": revision, "request_id": args.request_id or str(uuid.uuid4())}
    fields = {k: getattr(args, k) for k in ("runner", "model", "effort") if getattr(args, k, None) is not None}
    if action == "set-global":
        config = _model_change(args, current, fields)
        if args.config_json is None:
            config["revision"] = revision
        return model_settings.save_global_config(config, **options)
    if action == "receipt":
        effective = resolved["effective_model_config"]
        receipt = dict(fields, status=args.status, config_revision=args.config_revision,
                       stage_key=args.stage or effective["stage_key"])
        if args.reason is not None:
            receipt["reason"] = args.reason
        result = model_dispatch.record_receipt(resolved, receipt, db_path=db, **options)
    else:
        override = {"mode": "inherit"}
        if action == "set-task":
            override = _model_change(args, current["task_override"], fields)
            if not isinstance(override, dict) or override.get("mode") != "override":
                raise ValueError("set-task requires override mode")
        result = model_settings.save_task_override(args.id, override, db_path=db, **options)
    return dict(result, effective_model_config=model_dispatch.resolve_task_effective_model(
        db, args.id, factory=cfg)["effective_model_config"])


def cmd_models(args, cfg):
    try:
        result = _models_result(args, cfg)
    except (LookupError, ValueError, OSError, sqlite3.Error) as exc:
        return _fail(str(exc) if isinstance(exc, (LookupError, ValueError)) else "model settings unavailable")
    print(json.dumps(dict(ok=True, **result), ensure_ascii=False, indent=None if args.json else 2))
    return 0


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog=PROG, description="Zero-friction anti-drop backlog CLI")
    ap.add_argument("--db", default=None, help="Path to tasks.sqlite3 (default: TT_DB_PATH or factory.toml)")
    ap.add_argument("--hub-db", default=None, help="Path to hub SQLite DB (default: TT_HUB_DB or factory.toml)")
    ap.add_argument("--config", default=None, help="Path to factory.toml")
    sub = ap.add_subparsers(dest="cmd", required=True)

    _add_models_parser(sub)
    probe = sub.add_parser("capabilities", help="Describe the executable's sync contract without opening a ledger")
    probe.add_argument("--json", action="store_true", required=True)

    events = sub.add_parser("events", help="Read task events after a durable ledger cursor")
    events.add_argument("--since", required=True, help="Exclusive lower cursor bound, starting at 0")
    events.add_argument("--limit", default="100", help="Page size, 1 to 500 (default 100)")
    events.add_argument("--task", help="Filter by exact task ID")
    events.add_argument("--project", help="Filter by project")
    events.add_argument("--json", action="store_true", required=True)
    events.set_defaults(func=cmd_events)

    p_add = sub.add_parser("add", help="Register a task immediately (anti-drop)")
    p_add.add_argument("project")
    p_add.add_argument("title")
    p_add.add_argument("--id")
    p_add.add_argument("--complexity", choices=("C0", "C1", "C2", "C3"), default="C1")
    p_add.add_argument(
        "--state",
        choices=tuple(STATE_MAP.keys()),
        default=None,
        help="Initial state (default: todo, or decision when decision card flags are provided)",
    )
    p_add.add_argument("--stage", default=None, help="Pipeline stage slug (dispatch|spec|dev|test|review|deploy|done or custom)")
    p_add.add_argument("--pr", type=int)
    p_add.add_argument("--item", type=int)
    p_add.add_argument("--contract")
    p_add.add_argument("--detail-file", dest="detail_file", default=None, help="Whitelisted detail/choice-card file path (Markdown/JSON) for Boss UI preview")
    p_add.add_argument("--question", default=None, help="Plain-language core decision question with zero bare IDs (creates an open decision card)")
    p_add.add_argument("--reason", default=None, help="Complete plain-language background & current progress (multiline ok; state project/goal, what is done, and why this decision is needed)")
    p_add.add_argument("--option", action="append", default=None, help="Decision option with tradeoffs: 'Label::Pros, cons, and impact' (repeatable; include >=2 options when asking)")
    p_add.add_argument("--recommend", default=None, help="Recommended option label (matches one --option label; state rationale in --reason or option detail)")
    p_add.add_argument("--fallback", default=None, help="Safe default action if the decision card goes unanswered")
    p_add.add_argument("--runner", default=None, help="Runner label (default: [defaults] runner_name, else 'agent')")
    p_add.add_argument("--driver", default="harness")
    p_add.add_argument("--priority", type=int, choices=(0, 1, 2, 3), default=2)
    p_add.add_argument("--after", action="append", help="Parent task ID(s) this task waits on (repeatable or CSV)")
    p_add.add_argument("--next")
    p_add.add_argument("--note")
    p_add.add_argument("--no-wake", action="store_true", help="Disable 0-token auto-relay wake after add")
    p_add.add_argument("--hub-db", dest="hub_db", default=argparse.SUPPRESS)
    p_add.set_defaults(func=cmd_add)

    p_spl = sub.add_parser("split", help="Split a parent task into chained or parallel ready child tasks")
    p_spl.add_argument("parent_id", help="Parent task ID")
    p_spl.add_argument("titles", nargs="+", help="Child task titles, created in order")
    spl_mode = p_spl.add_mutually_exclusive_group()
    spl_mode.add_argument("--chain", dest="mode", action="store_const", const="chain", help="Chain children one after another via --after deps (default)")
    spl_mode.add_argument("--parallel", dest="mode", action="store_const", const="parallel", help="Create independent children with no deps between them")
    p_spl.set_defaults(mode="chain")
    p_spl.add_argument("--complexity", choices=("C0", "C1", "C2", "C3"), default=None, help="Child complexity (default: inherit from parent)")
    p_spl.add_argument("--item", type=int, default=None)
    p_spl.add_argument("--priority", type=int, choices=(0, 1, 2, 3), default=None, help="Child priority (default: inherit from parent)")
    p_spl.add_argument("--rationale", default=None, help="Optional split rationale explaining why this requirement is sliced")
    p_spl.add_argument("--parent-state", choices=("waiting", "running", "closed"), default="waiting", help="State the parent moves to after the split (default: waiting; auto-closes when all children are done)")
    p_spl.add_argument("--no-wake", action="store_true", help="Disable 0-token auto-relay wake after split")
    p_spl.add_argument("--hub-db", dest="hub_db", default=argparse.SUPPRESS)
    p_spl.set_defaults(func=cmd_split)

    p_upd = sub.add_parser(
        "update",
        help="Change a task's state, or edit a task in place when no state is given",
        description=(
            "Update a task atomically in 1 call. With STATE this is a state transition (leaving "
            "'decision' for any other state automatically retires unanswered open decision cards). "
            "Without STATE it is an in-place edit: the task keeps its current state, queue position "
            "and stall clocks, the event is recorded as 'edit', and no auto-relay wake or dependency "
            "unlock is triggered. To add requirements to a task that has not started yet "
            "(waiting/ready/todo), edit it in place with --append-note / --title rather than "
            "registering a duplicate with 'add'."
        ),
        epilog=(
            "examples:\n"
            "  tt sync update T1 dev --runner claude --next 'implement'      # state transition\n"
            "  tt sync update T1 --title 'New title'                          # in-place, state kept\n"
            "  tt sync update T1 --append-note 'also cover the retry path'    # in-place, note history kept\n"
            "  tt sync update T1 review --pr 12 --append-note 'PR opened'     # transition + appended note\n"
            "  tt sync update T1 decision --reason 'Project background & status' \\\n"
            "    --question 'Plain-language decision question?' \\\n"
            "    --option 'Option A::Pros & cons' --option 'Option B::Pros & cons' \\\n"
            "    --recommend 'Option A' --fallback 'Wait for confirmation'   # 5-element decision card"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    p_upd.add_argument("id")
    p_upd.add_argument(
        "state",
        nargs="?",
        default=None,
        choices=tuple(STATE_MAP.keys()),
        help="New state (optional). Omit to edit the task in place and keep its current state.",
    )
    p_upd.add_argument("--title", default=None, help="Replace the task title in place")
    p_upd.add_argument("--stage", default=None, help="Pipeline stage slug (dispatch|spec|dev|test|review|deploy|done or custom)")
    p_upd.add_argument("--pr", type=int)
    p_upd.add_argument("--sha")
    p_upd.add_argument("--runner")
    p_upd.add_argument("--complexity", choices=("C0", "C1", "C2", "C3"))
    p_upd.add_argument("--item", type=int)
    p_upd.add_argument("--contract")
    p_upd.add_argument("--detail-file", dest="detail_file", default=None, help="Whitelisted detail/choice-card file path (Markdown/JSON) for Boss UI preview")
    p_upd.add_argument("--question", default=None, help="Plain-language core decision question with zero bare IDs (creates/updates an open decision card)")
    p_upd.add_argument("--reason", default=None, help="Complete plain-language background & current progress (multiline ok; state project/goal, what is done, and why this decision is needed)")
    p_upd.add_argument("--option", action="append", default=None, help="Decision option with tradeoffs: 'Label::Pros, cons, and impact' (repeatable; include >=2 options when asking)")
    p_upd.add_argument("--recommend", default=None, help="Recommended option label (matches one --option label; state rationale in --reason or option detail)")
    p_upd.add_argument("--fallback", default=None, help="Safe default action if the decision card goes unanswered")
    p_upd.add_argument("--after", action="append", help="Parent task ID(s) this task waits on (repeatable or CSV)")
    p_upd.add_argument("--wait-for")
    p_upd.add_argument("--next")
    upd_note = p_upd.add_mutually_exclusive_group()
    upd_note.add_argument("--note", help="Replace the note (last action) with this text")
    upd_note.add_argument(
        "--append-note",
        dest="append_note",
        default=None,
        help=f"Append to the existing note (joined with '{NOTE_APPEND_SEP.strip()}'), never overwriting it; "
        "cannot be combined with --note",
    )
    p_upd.add_argument("--no-wake", action="store_true", help="Disable 0-token auto-relay wake after update")
    p_upd.add_argument("--hub-db", dest="hub_db", default=argparse.SUPPRESS)
    p_upd.add_argument("--expect-rev", help="Require this task revision")
    p_upd.add_argument("--expect-cursor", help="Reject newer events for this task since the board snapshot")
    p_upd.add_argument("--idempotency-key", help="Ledger-wide key for retrying the identical update")
    p_upd.add_argument("--origin", help="Producer label, unauthenticated")
    p_upd.add_argument("--causation-id", help="Producer event identifier")
    p_upd.add_argument("--json", action="store_true", help="Return a machine-readable commit receipt")
    p_upd.set_defaults(func=cmd_update)

    p_brd = sub.add_parser("board", help="Print compact remaining-tasks checklist")
    p_brd.add_argument("project", nargs="?")
    p_brd.add_argument("--json", action="store_true")
    p_brd.add_argument("--all", action="store_true")
    p_brd.add_argument("--task", help="Limit the board to one task ID and include decision card summaries in JSON")
    p_brd.set_defaults(func=cmd_board)

    p_rec = sub.add_parser("reconcile", help="Auto-close tasks whose PR is merged on GitHub")
    p_rec.add_argument("--dry-run", action="store_true")
    p_rec.set_defaults(func=cmd_reconcile)

    p_arc = sub.add_parser("archive-stale", help="Archive stale unclosed tasks")
    p_arc.add_argument("--older-than-hours", type=float, default=24.0)
    p_arc.add_argument("--dry-run", action="store_true")
    p_arc.set_defaults(func=cmd_archive_stale)

    sub.add_parser("sense", help="Forward arguments to tt sense 0-token live sensing engine", add_help=False)
    sub.add_parser("pipelines", help="List, validate, or apply dynamic pipeline blueprints", add_help=False)
    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_parser()
    args, extra = ap.parse_known_args(argv)
    if args.cmd == "sense":
        return cmd_sense(args, extra)
    if args.cmd == "pipelines":
        return cmd_pipelines(args, extra)
    if args.cmd == "update" and args.state is None and len(extra) == 1 and extra[0] in STATE_MAP:
        # Python < 3.12 argparse settles an optional positional before it has read the options, so
        # `update <id> --note x running` leaves the state in the leftovers; put it back.
        args.state, extra = extra[0], []
    if extra:
        ap.error(f"unrecognized arguments: {' '.join(extra)}")
    if args.cmd == "capabilities":
        print('{"contract_version":1,"task_cas":true,"idempotency":true,'
              '"stable_event_key":true,"cursor_replay":true,"expect_cursor":true}')
        return 0
    cfg = cfg_mod.load_config(args.config)
    if args.cmd == "update":
        args.machine = args.json or any(value is not None for value in (
            args.expect_rev, args.expect_cursor, args.idempotency_key, args.origin, args.causation_id))
    if args.cmd == "add" and not args.runner:
        args.runner = cfg.runner_name or "agent"
    try:
        return int(args.func(args, cfg))
    except (sqlite3.Error, ValueError):
        if args.cmd == "events" or (args.cmd == "board" and args.json):
            return _sync_error("integrity_error")
        if args.cmd == "update" and args.machine:
            return _sync_error("integrity_error", args.id)
        raise


if __name__ == "__main__":
    raise SystemExit(main())
