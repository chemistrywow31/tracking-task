"""Read-only bridge between the task ledger, external settings and worker transports."""

import json
import re
import sqlite3
from contextlib import closing

from . import model_config as models
from . import model_config_store as settings
from .config import load_config
from .split_groups import parse_meta
from .ui import dbconn


def config_location(config_dir=None, state_root=None, *, fixtures=False):
    return settings.resolve_config_dir(config_dir, state_root=state_root, fixtures=fixtures)


class ModelSnapshot:
    """One settings and legacy snapshot per list, even for thousands of tasks."""

    def __init__(
        self,
        db,
        *,
        task_id=None,
        tables=None,
        config_dir=None,
        pipelines_path=None,
        state_root=None,
        factory=None,
    ):
        from .ui.pipelines import default_pipelines_path, load_pipeline_state

        root = config_location(config_dir, state_root)
        self.global_config = settings.load_global_config(root)
        self.pipelines = load_pipeline_state(default_pipelines_path(pipelines_path, state_root=state_root))
        self.factory = factory or load_config()
        if tables is None:
            tables = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        self.legacy = {}
        where, args = (" WHERE task_id=?", (task_id,)) if task_id is not None else ("", ())
        for table, key in (("task_model", "legacy_model"), ("task_fallback", "legacy_fallback")):
            if table not in tables:
                continue
            cursor = db.cursor()
            cursor.row_factory = sqlite3.Row
            for row in cursor.execute("SELECT * FROM " + table + where, args):
                self.legacy.setdefault((row["task_id"], row["segment"]), {})[key] = row
        path = db.execute("PRAGMA database_list").fetchone()[2]
        self.tasks = (
            settings.load_task_configs(db_path=path, config_dir=root)
            if path
            else {"tasks": {}, "diagnostics": []}
        )

    def summaries(self, db, ids):
        """Resolve only the ledger rows matching the requested tasks, below SQLite's variable limit."""
        result = {}
        for offset in range(0, len(ids), 500):
            batch = ids[offset : offset + 500]
            query = "SELECT * FROM task WHERE id IN (" + ",".join("?" * len(batch)) + ")"
            for row in db.execute(query, batch):
                result[row["id"]] = self.resolve(row)
        return result

    def resolve(self, row, *, stage_override=None, detail=False):
        from .ui.sense import normalize_stage_slug, stage_to_segment

        task = dict(row)
        tid = task["id"]
        meta = parse_meta(task.get("handoff_ref"))
        stage = stage_override or meta.get("live_stage") or task.get("stage") or meta.get("stage")
        # A custom station can itself be named "ship", a historical alias for deploy.
        project = task["project"]
        normalized = self.factory.norm_project(project)
        if stage and normalize_stage_slug(stage) != stage:
            pipeline, _ = models.select_pipeline(self.pipelines, project, normalized)
            if not any(item["key"] == stage for item in pipeline["stages"]):
                stage = normalize_stage_slug(stage) or stage
        segment = task.get("segment") or ("ship" if task["state"] == "review" else "dev")
        legacy_segment = stage_to_segment(stage) if stage else segment
        entry = settings.task_config_from_snapshot(self.tasks, tid)
        warnings = self.global_config["diagnostics"] + entry["diagnostics"]
        if self.pipelines.get("warning"):
            warnings.append({"code": "invalid_pipelines", "message": self.pipelines["warning"]})
        effective = models.resolve_effective_model_config(
            self.global_config["config"],
            pipelines=self.pipelines,
            project=project,
            normalized_project=normalized,
            stage_key=stage,
            segment=segment,
            closed=task["state"] == "closed",
            task_override=entry["task_override"],
            execution_receipt=entry["execution_receipt"],
            diagnostics=warnings,
            **self.legacy.get((tid, legacy_segment), {}),
        )
        if not detail:
            return {k: v for k, v in effective.items() if k not in ("execution_receipt", "diagnostics")}
        return {
            "task_id": tid,
            "effective_model_config": effective,
            "task_model_config": entry,
            "global_model_config": self.global_config["config"],
            "launch_hints": models.format_worker_launch_hints(effective),
            "orca_launch": effective["orca_launch"],
            "fallback_launches": effective["fallback_launches"],
        }


def resolve_task_effective_model(
    db_path,
    task_id,
    *,
    stage_override=None,
    config_dir=None,
    pipelines_path=None,
    state_root=None,
    factory=None,
):
    with closing(dbconn.reader(db_path)) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        row = db.execute("SELECT * FROM task WHERE id=?", (task_id,)).fetchone()
        if row is None:
            raise LookupError("task not found")
        snapshot = ModelSnapshot(
            db,
            task_id=task_id,
            config_dir=config_dir,
            state_root=state_root,
            pipelines_path=pipelines_path,
            factory=factory,
        )
        return snapshot.resolve(row, stage_override=stage_override, detail=True)


def select_runnable_candidate(resolved, *, probe_fn=None):
    """The receiver supplies a positive acceptance probe. Never infer adoption from config alone."""
    cfg = resolved["effective_model_config"]
    receipt = {"config_revision": cfg["config_revision"], "stage_key": cfg["stage_key"]}
    reason = "not_dispatchable"
    if cfg["dispatchable"]:
        for index, candidate in enumerate([cfg["effective_model"], *cfg["effective_fallback"]]):
            if not models.is_concrete_model_spec(candidate):
                reason = "unresolved_model"
                continue
            if probe_fn is None:
                reason = "no_runner_probe"
                continue
            try:
                accepted = probe_fn(dict(candidate))
            except OSError:
                accepted = False
            if accepted is True:
                status = "fallback_used" if index else "adopted"
                return candidate, dict(
                    receipt,
                    **candidate,
                    status=status,
                    reason=reason if index else "runner_accepted",
                )
            reason = "runner_unavailable"
    return None, dict(receipt, status="unsupported", reason=reason)


def validate_receipt(resolved, receipt):
    cfg = resolved["effective_model_config"]
    receipt = models.normalize_execution_receipt(receipt)
    if (receipt["stage_key"], receipt["config_revision"]) != (
        cfg["stage_key"],
        cfg["config_revision"],
    ):
        raise settings.RevisionConflictError("resolution has changed")
    if receipt["status"] in ("adopted", "fallback_used"):
        choices = [cfg["effective_model"]] if receipt["status"] == "adopted" else cfg["effective_fallback"]
        if not cfg["dispatchable"] or not any(
            all(receipt.get(k) == v for k, v in candidate.items()) for candidate in choices
        ):
            raise ValueError("executed model does not match the resolution")


def record_receipt(resolved, receipt, **options):
    # Validate new reports only. An exact replay remains valid after a stage/global change.
    return settings.save_execution_receipt(
        resolved["task_id"],
        receipt,
        validate=lambda: validate_receipt(resolved, receipt),
        **options,
    )


_BLOCK = "TT_MODEL_V1 "


def build_relay_model_block(resolved):
    cfg = resolved["effective_model_config"]
    tid = resolved["task_id"]
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}", tid):
        tid = "<task_id>"
    payload = {
        "stage": cfg["stage_key"],
        "source": cfg["source"],
        "rev": cfg["config_revision"],
        "primary": cfg["effective_model"],
        "fallback": cfg["effective_fallback"],
        "orca_launch": cfg["orca_launch"],
        "fallback_launches": cfg["fallback_launches"],
        "dispatchable": cfg["dispatchable"],
        "resolve": f"tt sync models resolve {tid} --json",
    }
    return _BLOCK + json.dumps(payload, separators=(",", ":"))


def fit_relay_body(body, max_chars=3500):
    """Keep the complete envelope, red lines and revision. Only shorten optional prose and links."""
    if len(body) <= max_chars:
        return body
    lines = body.split("\n")
    if lines[-1].startswith(_BLOCK):
        try:
            payload = json.loads(lines[-1][len(_BLOCK) :])
        except (ValueError, RecursionError):
            payload = None
        if isinstance(payload, dict) and isinstance(payload.get("fallback"), list) and payload["fallback"]:
            payload["fallback_count"] = len(payload["fallback"])
            payload["fallback"] = None
            if "fallback_launches" in payload:
                payload["fallback_launches"] = None
            lines[-1] = _BLOCK + json.dumps(payload, separators=(",", ":"))
    excess = len("\n".join(lines)) - max_chars
    for prefix in (
        "- Note: ",
        "- Next Action: ",
        "- Title: ",
        "下一步：",
        "人工備註：",
    ):
        for i, line in enumerate(lines):
            if excess <= 0:
                return "\n".join(lines)
            if line.startswith(prefix):
                lines[i] = line[: max(len(prefix), len(line) - excess - 1)] + "…"
                excess -= len(line) - len(lines[i])
    result = "\n".join(lines)
    if len(result) > max_chars:
        raise ValueError("mandatory relay fields exceed transport limit")
    return result


def inject_model_context_into_body(body, resolved, max_chars=3500):
    return fit_relay_body(body + "\n" + build_relay_model_block(resolved), max_chars)
