"""Externalized user configuration loader for the tt AI-native factory monorepo.

Pure Python 3.9+ standard library (uses ``tomllib`` on 3.11+ with a minimal stdlib
TOML subset parser fallback on 3.9-3.10, plus JSON support). All personal paths,
project mappings, owner bots, confidential scopes, and hub sync endpoints live
outside git in ``~/.config/tt/factory.toml`` (or ``TT_FACTORY_CONFIG``).
"""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

try:
    import tomllib as _tomllib  # type: ignore[import-not-found]
except ModuleNotFoundError:
    _tomllib = None

DEFAULT_CONFIG_PATH = Path("~/.config/tt/factory.toml")
DEFAULT_STATE_DIR = Path("~/.local/state/tt")
DEFAULT_TASKS_DB = DEFAULT_STATE_DIR / "tasks.sqlite3"
DEFAULT_HUB_DB = DEFAULT_STATE_DIR / "hub.sqlite3"
DEFAULT_ALERTS_DIR = DEFAULT_STATE_DIR / "alerts"
DEFAULT_HUB_TOKEN_FILE = Path("~/.config/tt-hub/token")
DEFAULT_HUB_CLIENT_ENV = Path("~/.config/tt-hub/client.env")

_BARE_KEY_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_INT_RE = re.compile(r"^[+-]?\d+$")
_FLOAT_RE = re.compile(r"^[+-]?(?:\d+\.\d*|\.\d+|\d+[eE][+-]?\d+|\d+\.\d*[eE][+-]?\d+)$")


def _strip_toml_comment(line: str) -> str:
    """Remove trailing ``#`` comment while respecting single and double quotes."""
    in_double = False
    in_single = False
    escaped = False
    for idx, ch in enumerate(line):
        if escaped:
            escaped = False
            continue
        if in_double:
            if ch == "\\":
                escaped = True
            elif ch == '"':
                in_double = False
            continue
        if in_single:
            if ch == "'":
                in_single = False
            continue
        if ch == '"':
            in_double = True
        elif ch == "'":
            in_single = True
        elif ch == "#":
            return line[:idx]
    return line


def _split_top_level(text: str, sep: str = ",") -> list[str]:
    """Split ``text`` on ``sep`` outside quotes and brackets/braces."""
    parts: list[str] = []
    buf: list[str] = []
    in_double = False
    in_single = False
    escaped = False
    depth = 0
    for ch in text:
        if escaped:
            buf.append(ch)
            escaped = False
            continue
        if in_double:
            buf.append(ch)
            if ch == "\\":
                escaped = True
            elif ch == '"':
                in_double = False
            continue
        if in_single:
            buf.append(ch)
            if ch == "'":
                in_single = False
            continue
        if ch == '"':
            in_double = True
            buf.append(ch)
        elif ch == "'":
            in_single = True
            buf.append(ch)
        elif ch in "[{":
            depth += 1
            buf.append(ch)
        elif ch in "]}":
            depth = max(0, depth - 1)
            buf.append(ch)
        elif ch == sep and depth == 0:
            parts.append("".join(buf).strip())
            buf = []
        else:
            buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts


def _unquote_key(token: str) -> str:
    tok = token.strip()
    if len(tok) >= 2 and tok[0] == '"' and tok[-1] == '"':
        return json.loads(tok)
    if len(tok) >= 2 and tok[0] == "'" and tok[-1] == "'":
        return tok[1:-1]
    if not _BARE_KEY_RE.match(tok):
        raise ValueError(f"invalid TOML key: {tok!r}")
    return tok


def _parse_dotted_key(raw: str) -> list[str]:
    parts = _split_top_level(raw.strip(), sep=".")
    if not parts:
        raise ValueError(f"empty TOML key: {raw!r}")
    return [_unquote_key(p) for p in parts]


def _parse_toml_value(raw: str) -> Any:
    val = raw.strip()
    if not val:
        raise ValueError("empty TOML value")
    if val[0] == '"' and val[-1] == '"' and len(val) >= 2:
        return json.loads(val)
    if val[0] == "'" and val[-1] == "'" and len(val) >= 2:
        return val[1:-1]
    if val == "true":
        return True
    if val == "false":
        return False
    cleaned_num = val.replace("_", "")
    if _INT_RE.match(cleaned_num):
        return int(cleaned_num)
    if _FLOAT_RE.match(cleaned_num):
        return float(cleaned_num)
    if val[0] == "[" and val[-1] == "]":
        inner = val[1:-1].strip()
        if not inner:
            return []
        return [_parse_toml_value(item) for item in _split_top_level(inner, sep=",")]
    if val[0] == "{" and val[-1] == "}":
        inner = val[1:-1].strip()
        out: dict[str, Any] = {}
        if not inner:
            return out
        for entry in _split_top_level(inner, sep=","):
            if "=" not in entry:
                raise ValueError(f"invalid inline table entry: {entry!r}")
            k, v = entry.split("=", 1)
            out[_unquote_key(k)] = _parse_toml_value(v)
        return out
    raise ValueError(f"unsupported TOML value: {val!r}")


def _brackets_balanced(text: str) -> bool:
    in_double = False
    in_single = False
    escaped = False
    depth = 0
    for ch in text:
        if escaped:
            escaped = False
            continue
        if in_double:
            if ch == "\\":
                escaped = True
            elif ch == '"':
                in_double = False
            continue
        if in_single:
            if ch == "'":
                in_single = False
            continue
        if ch == '"':
            in_double = True
        elif ch == "'":
            in_single = True
        elif ch in "[{":
            depth += 1
        elif ch in "]}":
            depth -= 1
    return depth <= 0 and not in_double and not in_single


def _parse_toml_fallback(text: str) -> dict[str, Any]:
    """Minimal pure-stdlib TOML subset parser for Python 3.9/3.10."""
    root: dict[str, Any] = {}
    current = root
    lines = text.splitlines()
    idx = 0
    while idx < len(lines):
        raw_line = _strip_toml_comment(lines[idx]).strip()
        idx += 1
        if not raw_line:
            continue
        if raw_line.startswith("[") and raw_line.endswith("]") and not raw_line.startswith("[["):
            header = raw_line[1:-1].strip()
            keys = _parse_dotted_key(header)
            node = root
            for k in keys:
                nxt = node.get(k)
                if nxt is None:
                    nxt = {}
                    node[k] = nxt
                elif not isinstance(nxt, dict):
                    raise ValueError(f"table conflicts with value at {k!r}")
                node = nxt
            current = node
            continue
        if "=" not in raw_line:
            raise ValueError(f"invalid TOML line: {raw_line!r}")
        k_raw, v_raw = raw_line.split("=", 1)
        val_buf = v_raw.strip()
        while not _brackets_balanced(val_buf) and idx < len(lines):
            cont = _strip_toml_comment(lines[idx]).strip()
            idx += 1
            if cont:
                val_buf = f"{val_buf} {cont}"
        keys = _parse_dotted_key(k_raw)
        target = current
        for k in keys[:-1]:
            nxt = target.get(k)
            if nxt is None:
                nxt = {}
                target[k] = nxt
            elif not isinstance(nxt, dict):
                raise ValueError(f"dotted key conflicts with value at {k!r}")
            target = nxt
        target[keys[-1]] = _parse_toml_value(val_buf)
    return root


def parse_toml(text: str) -> dict[str, Any]:
    """Parse TOML text using stdlib ``tomllib`` on 3.11+ or pure-Python fallback on 3.9-3.10."""
    if _tomllib is not None:
        return dict(_tomllib.loads(text))
    return _parse_toml_fallback(text)


@dataclass(frozen=True)
class ProjectConfig:
    slug: str
    repo: str = ""
    owner_bot: str = ""
    aliases: tuple[str, ...] = ()
    confidential: bool = False
    redline_note: str = ""


@dataclass(frozen=True)
class SenseConfig:
    stall_min: float = 15.0
    starved_min: float = 20.0
    aging_min: float = 240.0
    nudge_cooldown_min: float = 30.0
    burst_limit: int = 3
    burst_window_sec: int = 300
    gh_check_interval_sec: int = 120
    # Stall-nudge cap per (task, reason) episode: after `max_nudges` nudges the task is left to the
    # escalation recipient instead of being re-nudged every cooldown. 0 disables the count cap.
    max_nudges: int = 2
    stop_after_escalation: bool = True


@dataclass(frozen=True)
class HubSyncConfig:
    url: str = ""
    token_file: Path = field(default_factory=lambda: DEFAULT_HUB_TOKEN_FILE.expanduser())
    client_env: Path = field(default_factory=lambda: DEFAULT_HUB_CLIENT_ENV.expanduser())


@dataclass(frozen=True)
class ConfidentialConfig:
    scopes: tuple[str, ...] = ("confidential",)
    blocked_agents: tuple[str, ...] = ()
    blocked_markers: tuple[str, ...] = ()


@dataclass(frozen=True)
class FactoryConfig:
    config_path: Path
    config_loaded: bool = False
    tasks_db: Path = field(default_factory=lambda: DEFAULT_TASKS_DB.expanduser())
    hub_db: Path = field(default_factory=lambda: DEFAULT_HUB_DB.expanduser())
    alerts_dir: Path = field(default_factory=lambda: DEFAULT_ALERTS_DIR.expanduser())
    tasks_db_configured: bool = False
    hub_db_configured: bool = False
    default_owner_bot: str = "bot:Lead"
    architect_bot: str = "bot:Architect"
    escalation_bot: str = "bot:Coordinator"
    runner_cli: str = ""
    remote_host: str = ""
    # Wake-up sender for callers outside a runner session (schedulers, cron): see deliver_runner_handoff
    runner_sender: str = "sys:tt"
    runner_identity_env: tuple[str, ...] = ()
    runner_sender_retry_markers: tuple[str, ...] = ()
    projects: dict[str, ProjectConfig] = field(default_factory=dict)
    confidential: ConfidentialConfig = field(default_factory=ConfidentialConfig)
    sense: SenseConfig = field(default_factory=SenseConfig)
    hub_sync: HubSyncConfig = field(default_factory=HubSyncConfig)

    def _alias_map(self) -> dict[str, str]:
        mapping: dict[str, str] = {}
        for slug, proj in self.projects.items():
            mapping[slug.lower()] = slug
            for alias in proj.aliases:
                if alias:
                    mapping[alias.lower()] = slug
            if proj.repo:
                mapping[proj.repo.lower()] = slug
                short_repo = proj.repo.rsplit("/", 1)[-1].lower()
                if short_repo:
                    mapping[short_repo] = slug
        return mapping

    def norm_project(self, project: str | None) -> str:
        raw = (project or "").strip()
        if not raw:
            return ""
        aliases = self._alias_map()
        return aliases.get(raw.lower(), raw)

    def project_config(self, project: str | None) -> ProjectConfig | None:
        slug = self.norm_project(project)
        return self.projects.get(slug)

    def owner_bot_for(self, project: str | None) -> str:
        pc = self.project_config(project)
        if pc and pc.owner_bot:
            return pc.owner_bot
        return self.default_owner_bot

    def gh_repo_for(self, project: str | None) -> str | None:
        pc = self.project_config(project)
        return pc.repo if (pc and pc.repo) else None

    def all_confidential_scopes(self) -> tuple[str, ...]:
        scopes = [s.strip().lower() for s in self.confidential.scopes if s and s.strip()]
        for slug, pc in self.projects.items():
            if pc.confidential:
                scopes.append(slug.lower())
                scopes.append(f"project:{slug.lower()}")
        if "confidential" not in scopes:
            scopes.insert(0, "confidential")
        return tuple(dict.fromkeys(scopes))

    def all_blocked_agents(self) -> tuple[str, ...]:
        agents = [a.strip().lower() for a in self.confidential.blocked_agents if a and a.strip()]
        for pc in self.projects.values():
            if pc.confidential and pc.owner_bot:
                agents.append(pc.owner_bot.strip().lower())
                if ":" in pc.owner_bot:
                    agents.append(pc.owner_bot.split(":", 1)[1].strip().lower())
        return tuple(dict.fromkeys(agents))

    def all_blocked_markers(self) -> tuple[str, ...]:
        markers = [m.strip().lower() for m in self.confidential.blocked_markers if m and m.strip()]
        for slug, pc in self.projects.items():
            if pc.confidential:
                markers.append(slug.lower())
                for alias in pc.aliases:
                    if alias and alias.strip():
                        markers.append(alias.strip().lower())
        if "confidential" not in markers:
            markers.insert(0, "confidential")
        return tuple(dict.fromkeys(markers))

    def is_confidential_project(self, project: str | None) -> bool:
        pc = self.project_config(project)
        return bool(pc and pc.confidential)

    def is_confidential_scope(self, scope: str | None) -> bool:
        s = (scope or "").strip().lower()
        if not s:
            return False
        for cscope in self.all_confidential_scopes():
            if s == cscope or s.startswith(f"{cscope}:"):
                return True
        if s.startswith("project:"):
            proj = s.split(":", 1)[1].split(":", 1)[0]
            if self.is_confidential_project(proj):
                return True
        return False

    def is_blocked_agent(self, agent: str | None) -> bool:
        s = (agent or "").strip().lower()
        if not s:
            return False
        for blocked in self.all_blocked_agents():
            if blocked and blocked in s:
                return True
        for marker in self.all_blocked_markers():
            if marker and marker in s:
                return True
        return False

    def has_blocked_marker(self, text: str | None) -> bool:
        s = (text or "").strip().lower()
        if not s:
            return False
        if self.is_confidential_scope(s):
            return True
        for marker in self.all_blocked_markers():
            if marker and marker in s:
                return True
        return False

    def confidential_redline_note(self, project: str | None) -> str:
        pc = self.project_config(project)
        if not pc or not pc.confidential:
            return ""
        if pc.redline_note:
            return pc.redline_note
        return (
            f"Confidential policy ({pc.slug}): keep all code, notes, and artifacts local-only; "
            "do not auto-push, auto-merge, or sync off-machine."
        )


def _as_str_tuple(val: Any) -> tuple[str, ...]:
    if not val:
        return ()
    if isinstance(val, str):
        items = [p.strip() for p in val.split(",") if p.strip()]
    elif isinstance(val, (list, tuple)):
        items = [str(x).strip() for x in val if str(x).strip()]
    else:
        items = []
    return tuple(dict.fromkeys(items))


def _as_float(val: Any, default: float) -> float:
    if val is None or isinstance(val, bool):
        return default
    try:
        return float(val)
    except (TypeError, ValueError):
        return default


def _as_int(val: Any, default: int) -> int:
    if val is None or isinstance(val, bool):
        return default
    try:
        return int(val)
    except (TypeError, ValueError):
        return default


def _as_bool(val: Any, default: bool) -> bool:
    if isinstance(val, bool):
        return val
    if isinstance(val, str) and val.strip().lower() in ("true", "false"):
        return val.strip().lower() == "true"
    return default


def resolve_config_path(config_path: Path | str | None = None) -> Path:
    if config_path is not None and str(config_path).strip():
        return Path(str(config_path)).expanduser()
    env_path = os.environ.get("TT_FACTORY_CONFIG", "").strip()
    if env_path:
        return Path(env_path).expanduser()
    return DEFAULT_CONFIG_PATH.expanduser()


def load_config(config_path: Path | str | None = None, *, strict: bool = False) -> FactoryConfig:
    """Load externalized factory config from TOML/JSON with graceful defaults when absent."""
    path = resolve_config_path(config_path)
    raw: dict[str, Any] = {}
    loaded = False

    if path.is_file():
        text = path.read_text(encoding="utf-8")
        if path.suffix.lower() == ".json":
            parsed = json.loads(text)
            if not isinstance(parsed, dict):
                raise ValueError(f"config root must be a JSON object: {path}")
            raw = parsed
        else:
            raw = parse_toml(text)
        loaded = True
    elif strict:
        raise FileNotFoundError(f"factory config not found: {path}")

    paths_sec = raw.get("paths") if isinstance(raw.get("paths"), dict) else {}
    defaults_sec = raw.get("defaults") if isinstance(raw.get("defaults"), dict) else {}
    projects_sec = raw.get("projects") if isinstance(raw.get("projects"), dict) else {}
    conf_sec = raw.get("confidential") if isinstance(raw.get("confidential"), dict) else {}
    sense_sec = raw.get("sense") if isinstance(raw.get("sense"), dict) else {}
    sync_sec = raw.get("hub_sync") if isinstance(raw.get("hub_sync"), dict) else {}

    tasks_env = os.environ.get("TT_DB_PATH", "").strip() or os.environ.get("GG_TRACKING_DB", "").strip()
    tasks_cfg = str(paths_sec.get("tasks_db") or "").strip()
    tasks_db = Path(tasks_env or tasks_cfg or str(DEFAULT_TASKS_DB)).expanduser()
    tasks_db_configured = bool(tasks_env or tasks_cfg)

    hub_env = os.environ.get("TT_HUB_DB", "").strip()
    hub_cfg = str(paths_sec.get("hub_db") or "").strip()
    hub_db = Path(hub_env or hub_cfg or str(DEFAULT_HUB_DB)).expanduser()
    hub_db_configured = bool(hub_env or hub_cfg)

    alerts_env = os.environ.get("TT_ALERTS_DIR", "").strip()
    alerts_cfg = str(paths_sec.get("alerts_dir") or "").strip()
    alerts_dir = Path(alerts_env or alerts_cfg or str(DEFAULT_ALERTS_DIR)).expanduser()

    projects: dict[str, ProjectConfig] = {}
    for slug, entry in projects_sec.items():
        if not isinstance(entry, dict):
            continue
        clean_slug = str(slug).strip()
        if not clean_slug:
            continue
        projects[clean_slug] = ProjectConfig(
            slug=clean_slug,
            repo=str(entry.get("repo") or "").strip(),
            owner_bot=str(entry.get("owner_bot") or "").strip(),
            aliases=_as_str_tuple(entry.get("aliases")),
            confidential=bool(entry.get("confidential", False)),
            redline_note=str(entry.get("redline_note") or "").strip(),
        )

    scopes = _as_str_tuple(conf_sec.get("scopes")) or ("confidential",)
    confidential = ConfidentialConfig(
        scopes=scopes,
        blocked_agents=_as_str_tuple(conf_sec.get("blocked_agents")),
        blocked_markers=_as_str_tuple(conf_sec.get("blocked_markers")),
    )

    sense = SenseConfig(
        stall_min=_as_float(sense_sec.get("stall_min"), 15.0),
        starved_min=_as_float(sense_sec.get("starved_min"), 20.0),
        aging_min=_as_float(sense_sec.get("aging_min"), 240.0),
        nudge_cooldown_min=_as_float(sense_sec.get("nudge_cooldown_min"), 30.0),
        burst_limit=max(1, _as_int(sense_sec.get("burst_limit"), 3)),
        burst_window_sec=max(1, _as_int(sense_sec.get("burst_window_sec"), 300)),
        gh_check_interval_sec=max(10, _as_int(sense_sec.get("gh_check_interval_sec"), 120)),
        max_nudges=max(0, _as_int(sense_sec.get("max_nudges"), 2)),
        stop_after_escalation=_as_bool(sense_sec.get("stop_after_escalation"), True),
    )

    sync_url = os.environ.get("TT_HUB_URL", "").strip() or str(sync_sec.get("url") or "").strip()
    sync_token_raw = (
        os.environ.get("TT_HUB_TOKEN_FILE", "").strip()
        or str(sync_sec.get("token_file") or "").strip()
        or str(DEFAULT_HUB_TOKEN_FILE)
    )
    sync_client_env_raw = (
        os.environ.get("TT_HUB_CLIENT_ENV", "").strip()
        or str(sync_sec.get("client_env") or "").strip()
        or str(DEFAULT_HUB_CLIENT_ENV)
    )
    hub_sync = HubSyncConfig(
        url=sync_url,
        token_file=Path(sync_token_raw).expanduser(),
        client_env=Path(sync_client_env_raw).expanduser(),
    )

    return FactoryConfig(
        config_path=path,
        config_loaded=loaded,
        tasks_db=tasks_db,
        hub_db=hub_db,
        alerts_dir=alerts_dir,
        tasks_db_configured=tasks_db_configured,
        hub_db_configured=hub_db_configured,
        default_owner_bot=str(defaults_sec.get("owner_bot") or "bot:Lead").strip(),
        architect_bot=str(defaults_sec.get("architect_bot") or "bot:Architect").strip(),
        escalation_bot=str(defaults_sec.get("escalation_bot") or "bot:Coordinator").strip(),
        runner_cli=str(defaults_sec.get("runner_cli") or "").strip(),
        remote_host=str(defaults_sec.get("remote_host") or "").strip(),
        runner_sender=(
            os.environ.get("TT_RUNNER_SENDER", "").strip()
            or str(defaults_sec.get("runner_sender") or "").strip()
            or "sys:tt"
        ),
        runner_identity_env=_as_str_tuple(defaults_sec.get("runner_identity_env")),
        runner_sender_retry_markers=_as_str_tuple(defaults_sec.get("runner_sender_retry_markers")),
        projects=projects,
        confidential=confidential,
        sense=sense,
        hub_sync=hub_sync,
    )
