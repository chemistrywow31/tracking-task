"""HTTP DTOs for external model settings. All request guards live in server.py."""

from .. import model_config as models
from .. import model_config_store as settings
from .. import model_dispatch as dispatch
from . import pipelines, store

_LEGACY_CATALOG_MESSAGES = {
    "catalog_invalid": "模型目錄格式錯誤",
    "catalog_permission": "模型目錄權限不符（須為本人擁有的一般檔、不可為 symlink、群組與其他人不可寫）",
}


def _build_catalog_suggestions(catalog):
    if not isinstance(catalog, dict):
        return models.default_catalog_suggestions()
    suggestions = [
        {
            "runner": h["id"],
            "model": m["id"],
            "efforts": [e["id"] for e in m["efforts"]],
        }
        for h in catalog["data"]["harnesses"]
        for m in h["models"]
    ]
    leading = {
        "runner": "codex",
        "model": "gpt-6.3-astra",
        "efforts": ["low", "medium", "high", "xhigh", "max", "ultra"],
    }
    first_codex = next((i for i, item in enumerate(suggestions) if item["runner"] == "codex"), None)
    cleaned = [
        item
        for item in suggestions
        if not (item["runner"] == "codex" and item["model"] == "gpt-6.3-astra")
    ]
    if first_codex is not None:
        insert_at = next((i for i, item in enumerate(cleaned) if item["runner"] == "codex"), len(cleaned))
        cleaned.insert(insert_at, leading)
    else:
        cleaned.append(leading)
    return cleaned


def location(http):
    state_root = getattr(http, "state_root", None)
    fixtures = bool(getattr(http, "fixtures_mode", False))
    return {
        "config_dir": dispatch.config_location(
            getattr(http, "config_dir", None),
            state_root,
            fixtures=fixtures,
        ),
        "pipelines_path": pipelines.default_pipelines_path(
            getattr(http, "pipelines_path", None),
            state_root=state_root,
            fixtures=fixtures,
        ),
    }


def show(http):
    options = location(http)
    root = options["config_dir"]
    snapshot = settings.load_global_config(root)
    state = pipelines.load_pipeline_state(options["pipelines_path"])
    diagnostics = (
        snapshot["diagnostics"]
        + settings.load_task_configs(db_path=http.database, config_dir=root)["diagnostics"]
    )
    if state.get("warning"):
        diagnostics.append({"code": "invalid_pipelines", "message": state["warning"]})
    catalog = store.load_catalog(getattr(http, "catalog_path", None))
    suggestions = _build_catalog_suggestions(catalog)
    legacy_status = "ok" if isinstance(catalog, dict) else catalog.code
    config = snapshot["config"]
    return dict(
        ok=True,
        config=config,
        revision=config["revision"],
        persisted=(root / "models.json").is_file(),
        diagnostics=diagnostics,
        catalog=suggestions,
        legacy_catalog_status=legacy_status,
        legacy_catalog_message=_LEGACY_CATALOG_MESSAGES.get(legacy_status),
        **state,
    )


def write(http, data, task_id=None, action=None):
    options = location(http)
    payload = dict(data)
    controls = {
        "request_id": payload.pop("request_id", None),
        "expected_revision": payload.pop("expected_revision", None),
        "config_dir": options["config_dir"],
    }
    try:
        if task_id is None:
            config = payload["config"] if set(payload) == {"config"} else payload
            result = settings.save_global_config(config, **controls)
            return dict(ok=True, **result, revision=result["config"]["revision"], persisted=True)

        controls["db_path"] = http.database
        resolved = dispatch.resolve_task_effective_model(http.database, task_id, **options)
        if action == "receipt":
            receipt = payload["receipt"] if set(payload) == {"receipt"} else payload
            result = dispatch.record_receipt(resolved, receipt, **controls)
        else:
            if action == "inherit":
                store.require(not payload)
                override = {"mode": "inherit"}
            else:
                override = payload["config"] if set(payload) == {"config"} else payload
                store.require(isinstance(override, dict) and override.get("mode") == "override")
            result = settings.save_task_override(task_id, override, **controls)
        current = dispatch.resolve_task_effective_model(http.database, task_id, **options)
        return dict(
            ok=True,
            replayed=result["replayed"],
            revision=current["task_model_config"]["revision"],
            **current,
        )
    except LookupError as exc:
        raise store.Error(404, "missing", "找不到任務") from exc
    except settings.RevisionConflictError as exc:
        raise store.Error(409, "revision_conflict", str(exc)) from exc
    except settings.InvalidConfigError as exc:
        raise store.Error(409, "invalid_model_config", str(exc)) from exc
    except OSError as exc:
        raise store.Error(503, "model_write_failed", "無法寫入模型設定") from exc
