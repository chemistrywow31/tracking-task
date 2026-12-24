"""Read-only view of the pipeline blueprints for `tt sync pipelines show`.

Built-in presets come from `tt.ui.pipelines` (the one place they are defined); custom blueprints and
project bindings are read from the externalized `pipelines.json`. A missing file means "built-ins
only"; an unreadable one falls back to the built-ins and says so. Nothing here writes.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

from .. import messages
from ..config import FactoryConfig
from ..model_config import select_pipeline
from ..ui import pipelines as _ui_pipelines


def resolve_pipelines_path() -> Path:
    return Path(_ui_pipelines.default_pipelines_path())


def _t(locale: str | None, key: str, **fmt: Any) -> str:
    return messages.text(f"sync.pipelines.{key}", locale, **fmt)


def build_show_parser(prog: str) -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog=f"{prog} pipelines", description="List pipeline blueprints and project bindings")
    ap.add_argument("project", nargs="?", help="Optional project name to resolve its bound pipeline")
    ap.add_argument("--json", action="store_true", help="Output structured JSON")
    return ap


def load_pipelines_config(config_path: Path | None = None) -> dict[str, Any]:
    path = config_path or resolve_pipelines_path()
    state = _ui_pipelines.load_pipeline_state(path)
    warning = state.get("warning")
    merged = state["pipelines"]
    project_bindings = state["project_bindings"]
    default_pipeline = state["default_pipeline"]
    projects_by_pipeline: dict[str, list[str]] = {p["id"]: [] for p in merged}
    for proj, pid in sorted(project_bindings.items()):
        if pid in projects_by_pipeline:
            projects_by_pipeline[pid].append(proj)

    enriched: list[dict[str, Any]] = []
    for p in merged:
        stages = p["stages"]
        stage_keys = [s["key"] for s in stages]
        active_stages = [s["key"] for s in stages if s.get("staffing") != "terminal"]
        stage_chain = " -> ".join(f"{s['key']}({s['label']})" for s in stages)
        entry = dict(p)
        entry["default"] = p["id"] == default_pipeline
        entry["stage_keys"] = stage_keys
        entry["active_stages"] = active_stages
        entry["stage_chain"] = stage_chain
        entry["projects"] = projects_by_pipeline.get(p["id"], [])
        enriched.append(entry)

    res: dict[str, Any] = {
        "ok": True,
        "version": state["version"],
        "config_path": str(path),
        "config_loaded": path.is_file() and not warning,
        "fallback": bool(warning),
        "default_pipeline": default_pipeline,
        "project_bindings": dict(sorted(project_bindings.items())),
        "pipelines": enriched,
    }
    if warning:
        res["warning"] = warning
    return res


def _print_pipeline_entry(entry: dict[str, Any], locale: str | None) -> None:
    tags = [_t(locale, "builtin") if entry.get("builtin") else _t(locale, "custom")]
    if entry.get("default"):
        tags.append(_t(locale, "default"))
    tag_str = ", ".join(tags)
    stages_str = " | ".join(entry.get("active_stages") or entry.get("stage_keys") or [])
    projs = entry.get("projects") or []
    proj_str = ", ".join(projs) if projs else _t(locale, "none")
    print(f"- {entry['id']} [{tag_str}] {entry['name']}")
    print(_t(locale, "chain", chain=entry["stage_chain"]))
    print(f"  --stage：{stages_str}")
    print(_t(locale, "projects", projects=proj_str))


def show(args: argparse.Namespace, factory: FactoryConfig, prog: str) -> int:
    locale = factory.locale
    cfg = load_pipelines_config()
    if args.project:
        raw_proj = args.project.strip()
        norm_proj = factory.norm_project(raw_proj)
        selected, bound = select_pipeline(cfg, raw_proj, norm_proj)
        resolved_pid = selected["id"]
        if args.json:
            out = dict(cfg)
            out["project"] = raw_proj
            out["normalized_project"] = norm_proj
            out["bound"] = bound
            out["resolved_pipeline"] = resolved_pid
            out["pipeline"] = selected
            out["pipelines"] = [selected]
            print(json.dumps(out, ensure_ascii=False, indent=2))
            return 0
        bind_note = _t(locale, "bound" if bound else "unbound")
        print(_t(locale, "project_header", prog=prog, project=raw_proj, pipeline=resolved_pid, note=bind_note))
        if cfg.get("fallback"):
            print(_t(locale, "fallback", warning=cfg.get("warning", "")))
        _print_pipeline_entry(selected, locale)
        return 0

    if args.json:
        print(json.dumps(cfg, ensure_ascii=False, indent=2))
        return 0

    print(_t(locale, "header", prog=prog, default=cfg["default_pipeline"], n=len(cfg["pipelines"])))
    if cfg.get("fallback"):
        print(_t(locale, "fallback", warning=cfg.get("warning", "")))
    for entry in cfg["pipelines"]:
        _print_pipeline_entry(entry, locale)
    return 0
