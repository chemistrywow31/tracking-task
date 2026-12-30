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
_STAGE_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,24}$")
_STAGE_PLACEHOLDERS = frozenset({"none", "null"})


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
class CollabBotConfig:
    bot: str
    stage: str = ""
    label: str = ""


@dataclass(frozen=True)
class ProjectConfig:
    slug: str
    repo: str = ""
    local_path: str = ""
    owner_bot: str = ""
    aliases: tuple[str, ...] = ()
    confidential: bool = False
    redline_note: str = ""
    collab_bots: tuple[CollabBotConfig, ...] = ()


@dataclass(frozen=True)
class SenseConfig:
    stall_min: float = 15.0
    starved_min: float = 20.0
    aging_min: float = 240.0
    nudge_cooldown_min: float = 30.0
    burst_limit: int = 3
    burst_window_sec: int = 300
    gh_check_interval_sec: int = 120
    headless_session_ttl_sec: int = 900
    # Stall-nudge cap per (task, reason) episode: after `max_nudges` nudges the task is left to the
    # escalation recipient instead of being re-nudged every cooldown. 0 disables the count cap.
    max_nudges: int = 2
    stop_after_escalation: bool = True
    # Stepped/exponential backoff for consecutive stall nudges (1.0 = flat cooldown, 2.0 = 1x, 2x, 4x...).
    nudge_backoff_multiplier: float = 2.0
    nudge_max_cooldown_min: float = 480.0
    # Extra words (besides the built-in generic ones) that mark a `wait_for` as waiting on a person
    human_hold_keywords: tuple[str, ...] = ()


@dataclass(frozen=True)
class HubSyncConfig:
    url: str = ""
    token_file: Path = field(default_factory=lambda: DEFAULT_HUB_TOKEN_FILE.expanduser())
    client_env: Path = field(default_factory=lambda: DEFAULT_HUB_CLIENT_ENV.expanduser())
    # Prefix of the sync cursors in sense_state (`<prefix>_last_push_at`) and of the delivery state a
    # pulled mail gets (`<prefix>_synced`). A deployment that already has cursors keeps its prefix.
    state_prefix: str = "hub"
    # Mixed-version bridge: a peer hub that predates the `evergreen` / `temporary` TTL classes rejects
    # a whole push batch that carries one. When true, the outgoing copy is sent as `permanent` /
    # `seasonal` (the local row keeps its class). Turn it off once every peer is upgraded.
    legacy_ttl_compat: bool = False


@dataclass(frozen=True)
class ConfidentialConfig:
    scopes: tuple[str, ...] = ("confidential",)
    blocked_agents: tuple[str, ...] = ()
    blocked_markers: tuple[str, ...] = ()
    # Task-id prefixes that always denote confidential work (kept off any cross-machine channel)
    task_prefixes: tuple[str, ...] = ()


@dataclass(frozen=True)
class SreConfig:
    """Cross-machine SRE writeback routing. Empty values disable the matching behaviour."""

    project: str = "sre"
    event_recipient: str = "sys:tt-sre"
    primary_agent: str = ""
    backup_bot: str = ""
    # Runner labels an SRE event may carry; `backup_runner` routes the task to `backup_bot`
    runners: tuple[str, ...] = ()
    backup_runner: str = ""
    # Host label written on SRE events and virtual workers (falls back to `[defaults] remote_host`)
    host: str = ""


@dataclass(frozen=True)
class DecisionsConfig:
    """Decision-brain defaults: what a policy gets when the caller names no authority / TTL class."""

    default_authority: str = "decide_and_notify"
    default_ttl_class: str = "evergreen"
    # "weighted": per-token field weights with polarity conflict detection.
    # "synonym": token-set scoring with synonym expansion and a minimum-score floor.
    matcher: str = "weighted"
    synonym_groups: tuple[tuple[str, ...], ...] = ()


@dataclass(frozen=True)
class FactoryConfig:
    config_path: Path
    config_loaded: bool = False
    tasks_db: Path = field(default_factory=lambda: DEFAULT_TASKS_DB.expanduser())
    hub_db: Path = field(default_factory=lambda: DEFAULT_HUB_DB.expanduser())
    alerts_dir: Path = field(default_factory=lambda: DEFAULT_ALERTS_DIR.expanduser())
    detail_roots: tuple[Path, ...] = ()
    # Single-instance lock for `tt sense` when it runs on the default DBs (None: beside the tasks DB)
    sense_lock: Path | None = None
    tasks_db_configured: bool = False
    hub_db_configured: bool = False
    # The deployment's own pair, as the config file (or the built-in default) names it, ignoring any
    # environment override: the hub from the file belongs to the ledger from the file and to no other.
    paired_tasks_db: Path = field(default_factory=lambda: DEFAULT_TASKS_DB.expanduser())
    paired_hub_db: Path = field(default_factory=lambda: DEFAULT_HUB_DB.expanduser())
    hub_db_from_env: bool = False
    default_owner_bot: str = ""
    architect_bot: str = "bot:Architect"
    escalation_bot: str = "bot:Coordinator"
    runner_cli: str = ""
    remote_host: str = ""
    # Wake-up sender for callers outside a runner session (schedulers, cron): see deliver_runner_handoff
    runner_sender: str = "sys:tt"
    runner_identity_env: tuple[str, ...] = ()
    runner_sender_retry_markers: tuple[str, ...] = ()
    # Runner product name: a successful wake is stored as `delivered_<runner_name>` (plain `delivered` when empty)
    runner_name: str = ""
    # Command the mail receipt hint tells a recipient to run
    mail_cli: str = "tt mail"
    # Language of generated mail / next-action text: "en" or "zh-TW"
    locale: str = "en"
    # Bot that hands work out before a project owner takes it (empty: the escalation bot)
    dispatcher_bot: str = ""
    # Every mailbox sender id that hands out work (the dispatcher bot is always one of them)
    dispatcher_senders: tuple[str, ...] = ()
    # Bots that coordinate across projects without owning one (reviewers, directors)
    coordinator_bots: tuple[str, ...] = ()
    # Project label for coordination work that belongs to no product project
    ops_project: str = "ops"
    # Bots that live on another machine: {"bot:Name": "<host label>"}
    bot_hosts: dict[str, str] = field(default_factory=dict)
    projects: dict[str, ProjectConfig] = field(default_factory=dict)
    confidential: ConfidentialConfig = field(default_factory=ConfidentialConfig)
    sense: SenseConfig = field(default_factory=SenseConfig)
    hub_sync: HubSyncConfig = field(default_factory=HubSyncConfig)
    sre: SreConfig = field(default_factory=SreConfig)
    decisions: DecisionsConfig = field(default_factory=DecisionsConfig)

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

    def collab_entries_for_bot(self, bot_name: str) -> tuple[tuple[str, CollabBotConfig], ...]:
        """Return ``((project_slug, CollabBotConfig), ...)`` for every project declaring ``bot_name`` as a collab bot."""
        target = _normalize_bot_key(bot_name)
        if not target:
            return ()
        matches: list[tuple[str, CollabBotConfig]] = []
        for slug, pc in self.projects.items():
            for cb in pc.collab_bots:
                if _normalize_bot_key(cb.bot) == target:
                    matches.append((slug, cb))
        return tuple(matches)

    def gh_repo_for(self, project: str | None) -> str | None:
        pc = self.project_config(project)
        return pc.repo if (pc and pc.repo) else None

    def owner_bot_for_task(self, project: str | None, meta: dict[str, str] | None = None) -> str:
        """Owner of one task: the SRE backup bot when the task names the backup runner, else the project owner."""
        sre = self.sre
        if (
            sre.backup_bot
            and sre.backup_runner
            and meta
            and self.norm_project(project) == sre.project
            and (meta.get("runner") or "").strip().lower() == sre.backup_runner.lower()
        ):
            return sre.backup_bot
        return self.owner_bot_for(project)

    def host_for_bot(self, bot_name: str | None) -> str | None:
        """Remote host label a bot lives on, or None for a local bot."""
        raw = (bot_name or "").strip()
        if not raw or not self.bot_hosts:
            return None
        if raw in self.bot_hosts:
            return self.bot_hosts[raw]
        if not raw.startswith("bot:"):
            return self.bot_hosts.get(f"bot:{raw}")
        return None

    def remote_hosts(self) -> tuple[str, ...]:
        """Every configured remote host label (the default remote host first)."""
        hosts = [self.remote_host, self.sre.host, *self.bot_hosts.values()]
        return tuple(dict.fromkeys(h.strip() for h in hosts if h and h.strip()))

    def hub_db_for_ledger(self, tasks_db: Path | str | None) -> Path | None:
        """Hub DB that belongs to a ledger, or None when the two are not known to belong together.

        A hub named in the environment is the caller's explicit choice and goes with any ledger. The
        hub from the config file goes with the config file's ledger only: a command pointed at some
        other ledger (a copy, a fixture, a second project) must never wake real agents through it.
        """
        if self.hub_db_from_env:
            return self.hub_db
        if tasks_db is not None and not same_path(tasks_db, self.paired_tasks_db):
            return None
        if self.hub_db_configured or self.hub_db.exists():
            return self.hub_db
        return None

    def delivered_state(self) -> str:
        """Mailbox `delivery_state` of a wake the runner accepted."""
        name = self.runner_name.strip().lower()
        return f"delivered_{name}" if name else "delivered"

    def effective_dispatcher_bot(self) -> str:
        return self.dispatcher_bot or self.escalation_bot

    def dispatcher_agents(self) -> tuple[str, ...]:
        """Lower-case mailbox sender ids that hand out work: the dispatcher bot plus `dispatcher_senders`."""
        raw = (self.effective_dispatcher_bot(), *self.dispatcher_senders)
        return tuple(dict.fromkeys(a.strip().lower() for a in raw if a and a.strip()))

    def sre_host(self) -> str:
        return self.sre.host or self.remote_host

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

    def is_confidential_task_id(self, task_id: Any) -> bool:
        """Whether a task id denotes confidential work: a `[confidential] task_prefixes` prefix or a blocked marker."""
        tid = str(task_id or "").strip().lower()
        if not tid:
            return False
        prefixes = tuple(p.lower() for p in self.confidential.task_prefixes if p)
        return bool(prefixes and tid.startswith(prefixes)) or self.has_blocked_marker(tid)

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


# Other names a wrapper script may register for the core's environment variables, e.g.
# `ENV_ALIASES["TT_HUB_DB"] = ("OLD_HUB_DB",)`. The canonical `TT_*` name always wins.
ENV_ALIASES: dict[str, tuple[str, ...]] = {}


def env(name: str) -> str:
    """Value of an environment variable ("" when unset), falling back to its registered aliases."""
    val = os.environ.get(name, "")
    if val.strip():
        return val
    for alias in ENV_ALIASES.get(name, ()):
        alt = os.environ.get(alias, "")
        if alt.strip():
            return alt
    return val


def env_names(name: str) -> tuple[str, ...]:
    """A setting's own name followed by the legacy names registered for it (lookup order)."""
    return (name, *ENV_ALIASES.get(name, ()))


def same_path(a: Path | str, b: Path | str) -> bool:
    try:
        return Path(a).expanduser().resolve() == Path(b).expanduser().resolve()
    except OSError:
        return False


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


def _normalize_bot_key(raw: str | None) -> str:
    norm = str(raw or "").strip().lower()
    return norm.removeprefix("bot:").strip()


def _normalize_collab_stage(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    st = raw.strip().lower()
    if not st or st in _STAGE_PLACEHOLDERS or not _STAGE_SLUG_RE.fullmatch(st):
        return ""
    return st


def _parse_collab_bots(raw: Any) -> tuple[CollabBotConfig, ...]:
    """Parse ``[projects.<slug>.collab_bots]`` (dict of string / inline table) or list of dicts."""
    if not raw:
        return ()
    out: list[CollabBotConfig] = []
    seen: set[str] = set()
    if isinstance(raw, dict):
        for raw_bot, spec in raw.items():
            bot_str = str(raw_bot or "").strip()
            bot_key = _normalize_bot_key(bot_str)
            if not bot_key or bot_key in seen:
                continue
            if isinstance(spec, str):
                stage = _normalize_collab_stage(spec)
                label = ""
            elif isinstance(spec, dict):
                stage = _normalize_collab_stage(spec.get("stage"))
                label = " ".join(str(spec.get("label") or "").splitlines()).strip()
            else:
                continue
            seen.add(bot_key)
            out.append(CollabBotConfig(bot=bot_str, stage=stage, label=label))
    elif isinstance(raw, (list, tuple)):
        for item in raw:
            if not isinstance(item, dict):
                continue
            bot_str = str(item.get("bot") or item.get("name") or "").strip()
            bot_key = _normalize_bot_key(bot_str)
            if not bot_key or bot_key in seen:
                continue
            stage = _normalize_collab_stage(item.get("stage"))
            label = " ".join(str(item.get("label") or "").splitlines()).strip()
            seen.add(bot_key)
            out.append(CollabBotConfig(bot=bot_str, stage=stage, label=label))
    return tuple(out)


def resolve_config_path(config_path: Path | str | None = None) -> Path:
    if config_path is not None and str(config_path).strip():
        return Path(str(config_path)).expanduser()
    env_path = env("TT_FACTORY_CONFIG").strip()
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
    sre_sec = raw.get("sre") if isinstance(raw.get("sre"), dict) else {}
    dec_sec = raw.get("decisions") if isinstance(raw.get("decisions"), dict) else {}
    hosts_sec = raw.get("bot_hosts") if isinstance(raw.get("bot_hosts"), dict) else {}

    tasks_env = env("TT_DB_PATH").strip() or os.environ.get("GG_TRACKING_DB", "").strip()
    tasks_cfg = str(paths_sec.get("tasks_db") or "").strip()
    tasks_db = Path(tasks_env or tasks_cfg or str(DEFAULT_TASKS_DB)).expanduser()
    tasks_db_configured = bool(tasks_env or tasks_cfg)

    hub_env = env("TT_HUB_DB").strip()
    hub_cfg = str(paths_sec.get("hub_db") or "").strip()
    hub_db = Path(hub_env or hub_cfg or str(DEFAULT_HUB_DB)).expanduser()
    hub_db_configured = bool(hub_env or hub_cfg)

    alerts_env = env("TT_ALERTS_DIR").strip()
    alerts_cfg = str(paths_sec.get("alerts_dir") or "").strip()
    alerts_dir = Path(alerts_env or alerts_cfg or str(DEFAULT_ALERTS_DIR)).expanduser()

    detail_roots_raw: list[str] = []
    detail_env = env("TT_DETAIL_ROOTS").strip()
    if detail_env:
        detail_roots_raw.extend(part.strip() for part in detail_env.split(os.pathsep) if part.strip())
    detail_roots_raw.extend(_as_str_tuple(paths_sec.get("detail_roots")))
    detail_roots = tuple(Path(p).expanduser() for p in dict.fromkeys(detail_roots_raw))

    lock_raw = env("TT_SENSE_LOCK").strip() or str(paths_sec.get("sense_lock") or "").strip()
    sense_lock = Path(lock_raw).expanduser() if lock_raw else None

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
            local_path=str(entry.get("local_path") or entry.get("path") or "").strip(),
            owner_bot=str(entry.get("owner_bot") or "").strip(),
            aliases=_as_str_tuple(entry.get("aliases")),
            confidential=bool(entry.get("confidential", False)),
            redline_note=str(entry.get("redline_note") or "").strip(),
            collab_bots=_parse_collab_bots(entry.get("collab_bots")),
        )

    scopes = _as_str_tuple(conf_sec.get("scopes")) or ("confidential",)
    confidential = ConfidentialConfig(
        scopes=scopes,
        blocked_agents=_as_str_tuple(conf_sec.get("blocked_agents")),
        blocked_markers=_as_str_tuple(conf_sec.get("blocked_markers")),
        task_prefixes=_as_str_tuple(conf_sec.get("task_prefixes")),
    )

    sense = SenseConfig(
        stall_min=_as_float(sense_sec.get("stall_min"), 15.0),
        starved_min=_as_float(sense_sec.get("starved_min"), 20.0),
        aging_min=_as_float(sense_sec.get("aging_min"), 240.0),
        nudge_cooldown_min=_as_float(sense_sec.get("nudge_cooldown_min"), 30.0),
        burst_limit=max(1, _as_int(sense_sec.get("burst_limit"), 3)),
        burst_window_sec=max(1, _as_int(sense_sec.get("burst_window_sec"), 300)),
        gh_check_interval_sec=max(10, _as_int(sense_sec.get("gh_check_interval_sec"), 120)),
        headless_session_ttl_sec=max(0, _as_int(sense_sec.get("headless_session_ttl_sec"), 900)),
        max_nudges=max(0, _as_int(sense_sec.get("max_nudges"), 2)),
        stop_after_escalation=_as_bool(sense_sec.get("stop_after_escalation"), True),
        nudge_backoff_multiplier=max(1.0, _as_float(sense_sec.get("nudge_backoff_multiplier"), 2.0)),
        nudge_max_cooldown_min=max(0.0, _as_float(sense_sec.get("nudge_max_cooldown_min"), 480.0)),
        human_hold_keywords=tuple(
            k.lower() for k in _as_str_tuple(sense_sec.get("human_hold_keywords")) if k.strip()
        ),
    )

    sync_url = env("TT_HUB_URL").strip() or str(sync_sec.get("url") or "").strip()
    sync_token_raw = (
        env("TT_HUB_TOKEN_FILE").strip()
        or str(sync_sec.get("token_file") or "").strip()
        or str(DEFAULT_HUB_TOKEN_FILE)
    )
    sync_client_env_raw = (
        env("TT_HUB_CLIENT_ENV").strip()
        or str(sync_sec.get("client_env") or "").strip()
        or str(DEFAULT_HUB_CLIENT_ENV)
    )
    sync_state_prefix = re.sub(r"[^a-z0-9_]+", "_", str(sync_sec.get("state_prefix") or "").strip().lower()).strip("_")
    hub_sync = HubSyncConfig(
        url=sync_url,
        token_file=Path(sync_token_raw).expanduser(),
        client_env=Path(sync_client_env_raw).expanduser(),
        state_prefix=sync_state_prefix or "hub",
        legacy_ttl_compat=_as_bool(sync_sec.get("legacy_ttl_compat"), False),
    )

    sre = SreConfig(
        project=str(sre_sec.get("project") or "sre").strip() or "sre",
        event_recipient=str(sre_sec.get("event_recipient") or "sys:tt-sre").strip() or "sys:tt-sre",
        primary_agent=str(sre_sec.get("primary_agent") or "").strip(),
        backup_bot=str(sre_sec.get("backup_bot") or "").strip(),
        runners=_as_str_tuple(sre_sec.get("runners")),
        backup_runner=str(sre_sec.get("backup_runner") or "").strip(),
        host=str(sre_sec.get("host") or "").strip(),
    )

    groups_raw = dec_sec.get("synonym_groups")
    synonym_groups = tuple(
        grp for grp in (_as_str_tuple(g) for g in (groups_raw if isinstance(groups_raw, (list, tuple)) else ())) if grp
    )
    matcher = str(dec_sec.get("matcher") or "weighted").strip().lower()
    decisions = DecisionsConfig(
        default_authority=str(dec_sec.get("default_authority") or "decide_and_notify").strip().lower(),
        default_ttl_class=str(dec_sec.get("default_ttl_class") or "evergreen").strip().lower(),
        matcher=matcher if matcher in ("weighted", "synonym") else "weighted",
        synonym_groups=synonym_groups,
    )

    bot_hosts = {str(k).strip(): str(v).strip() for k, v in hosts_sec.items() if str(k).strip() and str(v).strip()}
    locale = str(defaults_sec.get("locale") or "en").strip() or "en"

    return FactoryConfig(
        config_path=path,
        config_loaded=loaded,
        tasks_db=tasks_db,
        hub_db=hub_db,
        alerts_dir=alerts_dir,
        detail_roots=detail_roots,
        sense_lock=sense_lock,
        tasks_db_configured=tasks_db_configured,
        paired_tasks_db=Path(tasks_cfg or str(DEFAULT_TASKS_DB)).expanduser(),
        paired_hub_db=Path(hub_cfg or str(DEFAULT_HUB_DB)).expanduser(),
        hub_db_from_env=bool(hub_env),
        hub_db_configured=hub_db_configured,
        default_owner_bot=str(defaults_sec.get("owner_bot") or "").strip(),
        architect_bot=str(defaults_sec.get("architect_bot") or "bot:Architect").strip(),
        escalation_bot=str(defaults_sec.get("escalation_bot") or "bot:Coordinator").strip(),
        runner_cli=str(defaults_sec.get("runner_cli") or "").strip(),
        remote_host=str(defaults_sec.get("remote_host") or "").strip(),
        runner_name=str(defaults_sec.get("runner_name") or "").strip(),
        mail_cli=str(defaults_sec.get("mail_cli") or "tt mail").strip() or "tt mail",
        locale=locale,
        dispatcher_bot=str(defaults_sec.get("dispatcher_bot") or "").strip(),
        dispatcher_senders=_as_str_tuple(defaults_sec.get("dispatcher_senders")),
        coordinator_bots=_as_str_tuple(defaults_sec.get("coordinator_bots")),
        ops_project=str(defaults_sec.get("ops_project") or "ops").strip() or "ops",
        bot_hosts=bot_hosts,
        runner_sender=(
            env("TT_RUNNER_SENDER").strip()
            or str(defaults_sec.get("runner_sender") or "").strip()
            or "sys:tt"
        ),
        runner_identity_env=_as_str_tuple(defaults_sec.get("runner_identity_env")),
        runner_sender_retry_markers=_as_str_tuple(defaults_sec.get("runner_sender_retry_markers")),
        projects=projects,
        confidential=confidential,
        sense=sense,
        hub_sync=hub_sync,
        sre=sre,
        decisions=decisions,
    )
