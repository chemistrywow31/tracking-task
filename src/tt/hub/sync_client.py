"""Bidirectional Local-First <-> Self-Hosted Hub Sync Client (`tt hub-sync`).

Hard Red-Line Guarantee (enforced BEFORE any HTTP request leaves this machine AND on pull):
- Decisions: ONLY rows whose ``cloud_sync`` is exactly 1, non-confidential scope/markers, and 0 secret leaks.
- Mailbox: ONLY rows with non-confidential scope/agents/markers and 0 secret leaks.
"""

from __future__ import annotations

import argparse
import http.client
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from .. import config as cfg_mod
from ..config import FactoryConfig
from . import hubd, store

DEFAULT_CLIENT_ENV = Path("~/.config/tt-hub/client.env")
DEFAULT_TIMEOUT_SEC = 20.0


def resolve_client_env_path(
    env_file: Path | str | None = None,
    *,
    config: FactoryConfig | None = None,
) -> Path:
    if env_file is not None and str(env_file).strip():
        return Path(str(env_file)).expanduser()
    override = cfg_mod.env("TT_HUB_CLIENT_ENV").strip()
    if override:
        return Path(override).expanduser()
    if config is not None:
        return config.hub_sync.client_env
    return DEFAULT_CLIENT_ENV.expanduser()


def load_client_env(
    env_file: Path | str | None = None,
    *,
    config: FactoryConfig | None = None,
) -> dict[str, str]:
    """Parse simple KEY=VALUE lines from client.env (ignoring comments and blank lines)."""
    path = resolve_client_env_path(env_file, config=config)
    if not path.is_file():
        return {}
    out: dict[str, str] = {}
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        k, v = line.split("=", 1)
        key = k.strip()
        val = v.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        if key:
            out[key] = val
    return out


def _read_token_file(path_str: str) -> str:
    p = Path(path_str).expanduser()
    if not p.is_file():
        raise ValueError(f"token file not found: {p}")
    val = p.read_text(encoding="utf-8").strip()
    if not val:
        raise ValueError(f"token file is empty: {p}")
    return val


def _file_value(file_cfg: dict[str, str], name: str) -> str:
    """A client.env value under the setting's own name or any legacy name registered for it."""
    for key in cfg_mod.env_names(name):
        val = file_cfg.get(key, "").strip()
        if val:
            return val
    return ""


def _state_keys(cfg: FactoryConfig) -> tuple[str, str, str]:
    """(push cursor key, pull cursor key, delivery state of a pulled mail) for this deployment."""
    prefix = cfg.hub_sync.state_prefix
    return f"{prefix}_last_push_at", f"{prefix}_last_pull_at", f"{prefix}_synced"


def _http_json(
    url: str,
    bearer: str,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    *,
    timeout: float = DEFAULT_TIMEOUT_SEC,
) -> dict[str, Any]:
    headers = {
        "Authorization": f"Bearer {bearer}",
        "Accept": "application/json",
    }
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json; charset=utf-8"
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            parsed = json.loads(raw) if raw else {"ok": True}
    except urllib.error.HTTPError as exc:
        try:
            body = exc.read().decode("utf-8", errors="replace")[:300]
        except (http.client.HTTPException, OSError):
            body = ""
        raise RuntimeError(f"HTTP {exc.code} from {url}: {body}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Network error calling {url}: {exc.reason}") from exc
    except (http.client.HTTPException, OSError, ValueError) as exc:
        # A reply cut off mid-body (IncompleteRead), a read timeout or a non-JSON body: the peer
        # restarted or the link dropped. One clear error, never a traceback in the caller.
        raise RuntimeError(f"Bad response from {url}: {type(exc).__name__}: {str(exc)[:200]}") from exc
    if not isinstance(parsed, dict):
        # RuntimeError like every other transport failure: that is the one type callers report
        raise RuntimeError(f"Bad response from {url}: expected a JSON object, got {type(parsed).__name__}")  # noqa: TRY004
    return parsed


def _is_cloud_sync_row(row: dict[str, Any]) -> bool:
    """Only a decision whose `cloud_sync` is exactly 1 may leave this machine (anything else stays local)."""
    try:
        return int(row.get("cloud_sync")) == 1  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return False


def collect_push_payload(
    db_path: Path | str | None,
    since: int = 0,
    *,
    now: int | None = None,
    config: FactoryConfig | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, int]]:
    cfg = config if config is not None else cfg_mod.load_config()
    decisions: list[dict[str, Any]] = []
    mailbox: list[dict[str, Any]] = []
    skipped = {
        "decisions_local_or_confidential": 0,
        "mailbox_confidential_or_secret": 0,
        "decisions_future_timestamp": 0,
        "mailbox_future_timestamp": 0,
    }
    ts_now = int(time.time()) if now is None else int(now)

    with store.connect_hub(db_path, config=cfg) as conn:
        for r in conn.execute("SELECT * FROM decisions WHERE updated_at >= ? ORDER BY updated_at ASC", (since,)).fetchall():
            d = dict(r)
            if not _is_cloud_sync_row(d) or hubd.check_decision_redline(d, require_cloud_sync=True, config=cfg) is not None:
                skipped["decisions_local_or_confidential"] += 1
                continue
            if store.is_future_sync_ts(d.get("updated_at"), ts_now):
                skipped["decisions_future_timestamp"] += 1
                continue
            if cfg.hub_sync.legacy_ttl_compat:
                # Only the outgoing copy is rewritten; the local row keeps its class
                d["ttl_class"] = store.LEGACY_TTL_CLASS_MAP.get(str(d.get("ttl_class") or ""), d.get("ttl_class"))
            decisions.append(d)

        for r in conn.execute(
            "SELECT * FROM mailbox WHERE MAX(created_at, COALESCE(claimed_at, 0), COALESCE(acked_at, 0)) >= ? ORDER BY created_at ASC",
            (since,),
        ).fetchall():
            m = dict(r)
            if hubd.check_mail_redline(m, config=cfg) is not None:
                skipped["mailbox_confidential_or_secret"] += 1
                continue
            m["updated_at"] = max(int(m["created_at"]), int(m.get("claimed_at") or 0), int(m.get("acked_at") or 0))
            if store.is_future_sync_ts(m["updated_at"], ts_now):
                # Would match `>= since` on every run and be re-pushed forever
                skipped["mailbox_future_timestamp"] += 1
                continue
            mailbox.append(m)

    return decisions, mailbox, skipped


def do_push(
    db_path: Path | str | None,
    base_url: str,
    bearer: str,
    dry_run: bool = False,
    *,
    timeout: float = DEFAULT_TIMEOUT_SEC,
    config: FactoryConfig | None = None,
) -> dict[str, Any]:
    cfg = config if config is not None else cfg_mod.load_config()
    push_key = _state_keys(cfg)[0]
    with store.connect_hub(db_path, config=cfg) as conn:
        row = conn.execute("SELECT value FROM sense_state WHERE key = ?", (push_key,)).fetchone()
        since = int(row["value"]) if row and str(row["value"]).isdigit() else 0

    decisions, mailbox, skipped = collect_push_payload(db_path, since=since, config=cfg)
    if dry_run:
        return {
            "ok": True,
            "dry_run": True,
            "since": since,
            "push_decisions": len(decisions),
            "push_mailbox": len(mailbox),
            "skipped": skipped,
        }

    resp = _http_json(
        f"{base_url.rstrip('/')}/api/sync/push",
        bearer,
        method="POST",
        payload={"decisions": decisions, "mailbox": mailbox},
        timeout=timeout,
    )
    now = int(time.time())
    with store.connect_hub(db_path, config=cfg) as conn:
        store.set_sense_state(conn, {push_key: str(now)}, now)
        conn.commit()
    return {
        "ok": True,
        "dry_run": False,
        "since": since,
        "pushed_decisions": len(decisions),
        "pushed_mailbox": len(mailbox),
        "skipped": skipped,
        "remote": resp,
    }


def do_pull(
    db_path: Path | str | None,
    base_url: str,
    bearer: str,
    dry_run: bool = False,
    *,
    timeout: float = DEFAULT_TIMEOUT_SEC,
    config: FactoryConfig | None = None,
) -> dict[str, Any]:
    cfg = config if config is not None else cfg_mod.load_config()
    _push_key, pull_key, synced_state = _state_keys(cfg)
    with store.connect_hub(db_path, config=cfg) as conn:
        row = conn.execute("SELECT value FROM sense_state WHERE key = ?", (pull_key,)).fetchone()
        since = int(row["value"]) if row and str(row["value"]).isdigit() else 0

    resp = _http_json(f"{base_url.rstrip('/')}/api/sync/pull?since={since}", bearer, method="GET", timeout=timeout)
    now = int(time.time())
    all_remote_decs = resp.get("decisions") or []
    all_remote_mail = resp.get("mailbox") or []
    # A peer that predates this filter keeps returning future-stamped rows on every pull: never merge them
    remote_decs = [d for d in all_remote_decs if not store.is_future_sync_ts(d.get("updated_at"), now)]
    remote_mail = [m for m in all_remote_mail if not store.is_future_sync_ts(store.mail_sync_ts(m), now)]
    rejected_future = (len(all_remote_decs) - len(remote_decs)) + (len(all_remote_mail) - len(remote_mail))

    merged_decs = 0
    merged_mail = 0
    rejected_remote = 0

    if not dry_run:
        with store.connect_hub(db_path, config=cfg) as conn:
            for d in remote_decs:
                if hubd.check_decision_redline(d, require_cloud_sync=False, config=cfg) is not None:
                    rejected_remote += 1
                    continue
                rem_updated = int(d.get("updated_at") or 0)
                has_structured = any(
                    k in d
                    for k in (
                        "policy_code",
                        "category",
                        "when_trigger",
                        "principle",
                        "default_action",
                        "authority",
                        "exceptions",
                        "evidence",
                        "ttl_class",
                    )
                )
                cur = conn.execute(
                    "SELECT updated_at, policy_code, category, when_trigger, ttl_class FROM decisions WHERE id = ?",
                    (d["id"],),
                ).fetchone()
                if cur:
                    local_updated = int(cur["updated_at"])
                    if local_updated > rem_updated:
                        continue
                    if local_updated == rem_updated and not has_structured:
                        # Older peer echoed back our own row without the policy columns; preserve local structured data.
                        continue
                if has_structured:
                    # A value this side does not know falls back to the deployment default, never to a refusal
                    raw_cat = str(d.get("category") or "general").strip().lower()
                    eff_cat = raw_cat if raw_cat in store.VALID_CATEGORIES else "general"
                    raw_auth = str(d.get("authority") or cfg.decisions.default_authority).strip().lower()
                    eff_auth = raw_auth if raw_auth in store.VALID_AUTHORITIES else cfg.decisions.default_authority
                    raw_ttl = str(d.get("ttl_class") or cfg.decisions.default_ttl_class).strip().lower()
                    eff_ttl = raw_ttl if raw_ttl in store.VALID_TTL_CLASSES else cfg.decisions.default_ttl_class
                    if cfg.hub_sync.legacy_ttl_compat and cur:
                        # The peer echoes back the class this side downgraded for it on push: keep the local one
                        local_ttl = str(cur["ttl_class"] or "")
                        if store.LEGACY_TTL_CLASS_MAP.get(local_ttl) == eff_ttl:
                            eff_ttl = local_ttl
                    conn.execute(
                        """
                        INSERT INTO decisions (
                          id, scope, topic, decision, source, tags_json, status,
                          supersedes_id, cloud_sync, created_at, updated_at,
                          policy_code, category, when_trigger, principle, default_action,
                          authority, exceptions, evidence, ttl_class, hit_count, last_hit_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(id) DO UPDATE SET
                          scope = excluded.scope,
                          topic = excluded.topic,
                          decision = excluded.decision,
                          source = excluded.source,
                          tags_json = excluded.tags_json,
                          status = excluded.status,
                          supersedes_id = excluded.supersedes_id,
                          cloud_sync = 1,
                          updated_at = excluded.updated_at,
                          policy_code = excluded.policy_code,
                          category = excluded.category,
                          when_trigger = excluded.when_trigger,
                          principle = excluded.principle,
                          default_action = excluded.default_action,
                          authority = excluded.authority,
                          exceptions = excluded.exceptions,
                          evidence = excluded.evidence,
                          ttl_class = excluded.ttl_class,
                          hit_count = MAX(decisions.hit_count, excluded.hit_count),
                          last_hit_at = COALESCE(
                            MAX(COALESCE(decisions.last_hit_at, 0), COALESCE(excluded.last_hit_at, 0)),
                            decisions.last_hit_at
                          )
                        WHERE excluded.updated_at >= decisions.updated_at
                        """,
                        (
                            d["id"],
                            d["scope"],
                            d["topic"],
                            d["decision"],
                            d.get("source", ""),
                            d.get("tags_json", "[]"),
                            d.get("status", "active"),
                            d.get("supersedes_id"),
                            int(d.get("created_at") or now),
                            rem_updated or now,
                            str(d.get("policy_code") or "").strip().upper(),
                            eff_cat,
                            str(d.get("when_trigger") or "").strip(),
                            str(d.get("principle") or "").strip(),
                            str(d.get("default_action") or "").strip(),
                            eff_auth,
                            str(d.get("exceptions") or "").strip(),
                            str(d.get("evidence") or "").strip(),
                            eff_ttl,
                            max(0, int(d.get("hit_count") or 0)),
                            max(0, int(d.get("last_hit_at") or 0)),
                        ),
                    )
                else:
                    # Backward-compatible upsert from an older peer: never overwrite local structured policy columns.
                    conn.execute(
                        """
                        INSERT INTO decisions (
                          id, scope, topic, decision, source, tags_json, status,
                          supersedes_id, cloud_sync, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
                        ON CONFLICT(id) DO UPDATE SET
                          scope = excluded.scope,
                          topic = excluded.topic,
                          decision = excluded.decision,
                          source = excluded.source,
                          tags_json = excluded.tags_json,
                          status = excluded.status,
                          supersedes_id = excluded.supersedes_id,
                          cloud_sync = 1,
                          updated_at = excluded.updated_at
                        WHERE excluded.updated_at > decisions.updated_at
                        """,
                        (
                            d["id"],
                            d["scope"],
                            d["topic"],
                            d["decision"],
                            d.get("source", ""),
                            d.get("tags_json", "[]"),
                            d.get("status", "active"),
                            d.get("supersedes_id"),
                            int(d.get("created_at") or now),
                            rem_updated or now,
                        ),
                    )
                merged_decs += 1

            for m in remote_mail:
                if hubd.check_mail_redline(m, config=cfg) is not None:
                    rejected_remote += 1
                    continue
                conn.execute(
                    """
                    INSERT INTO mailbox (
                      id, from_agent, to_agent, subject, body, thread_ref, task_id,
                      contract_path, scope, priority, status, delivery_state,
                      delivery_attempts, last_delivery_error, claimed_by, receipt_note,
                      dedupe_key, created_at, claimed_at, acked_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                      status = CASE
                        WHEN mailbox.status = 'acked' THEN 'acked'
                        WHEN excluded.status = 'acked' THEN 'acked'
                        WHEN mailbox.status = 'claimed' AND excluded.status = 'pending' THEN 'claimed'
                        ELSE excluded.status
                      END,
                      claimed_by = COALESCE(excluded.claimed_by, mailbox.claimed_by),
                      receipt_note = COALESCE(excluded.receipt_note, mailbox.receipt_note),
                      claimed_at = COALESCE(excluded.claimed_at, mailbox.claimed_at),
                      acked_at = COALESCE(excluded.acked_at, mailbox.acked_at)
                    """,
                    (
                        m["id"],
                        m["from_agent"],
                        m["to_agent"],
                        m["subject"],
                        m["body"],
                        m.get("thread_ref"),
                        m.get("task_id"),
                        m.get("contract_path"),
                        m.get("scope", "global"),
                        m.get("priority", "normal"),
                        m.get("status", "pending"),
                        m.get("delivery_state", synced_state),
                        int(m.get("delivery_attempts") or 0),
                        m.get("last_delivery_error"),
                        m.get("claimed_by"),
                        m.get("receipt_note"),
                        m.get("dedupe_key"),
                        int(m.get("created_at") or now),
                        m.get("claimed_at"),
                        m.get("acked_at"),
                    ),
                )
                merged_mail += 1

            store.set_sense_state(conn, {pull_key: str(now)}, now)
            conn.commit()

    return {
        "ok": True,
        "dry_run": dry_run,
        "since": since,
        "pulled_decisions": len(remote_decs) if dry_run else merged_decs,
        "pulled_mailbox": len(remote_mail) if dry_run else merged_mail,
        "rejected_remote": rejected_remote,
        "rejected_future": rejected_future,
    }


def resolve_endpoint(
    *,
    url: str | None = None,
    bearer: str | None = None,
    token_file: str | None = None,
    env_file: str | None = None,
    config: FactoryConfig | None = None,
) -> tuple[str, str]:
    cfg = config if config is not None else cfg_mod.load_config()
    file_cfg = load_client_env(env_file, config=cfg)

    def _pick(keys: tuple[str, ...]) -> str:
        for k in keys:
            v = cfg_mod.env(k).strip()
            if v:
                return v
        for k in keys:
            v = _file_value(file_cfg, k)
            if v:
                return v
        return ""

    eff_url = (url or "").strip() or _pick(("TT_HUB_URL",)) or cfg.hub_sync.url

    eff_bearer = (bearer or "").strip()
    if not eff_bearer and token_file and str(token_file).strip():
        eff_bearer = _read_token_file(str(token_file).strip())
    if not eff_bearer:
        eff_bearer = cfg_mod.env("TT_HUB_TOKEN").strip()
    if not eff_bearer:
        tf_env = cfg_mod.env("TT_HUB_TOKEN_FILE").strip()
        if tf_env:
            eff_bearer = _read_token_file(tf_env)
    if not eff_bearer:
        eff_bearer = _file_value(file_cfg, "TT_HUB_TOKEN")
    if not eff_bearer:
        tf_file = _file_value(file_cfg, "TT_HUB_TOKEN_FILE")
        if tf_file:
            eff_bearer = _read_token_file(tf_file)
    if not eff_bearer and cfg.hub_sync.token_file.is_file():
        eff_bearer = _read_token_file(str(cfg.hub_sync.token_file))

    return eff_url, eff_bearer


def _require_endpoint(args: argparse.Namespace, cfg: FactoryConfig) -> tuple[str, str]:
    url, bearer = resolve_endpoint(
        url=getattr(args, "url", None),
        bearer=getattr(args, "token", None),
        token_file=getattr(args, "token_file", None),
        env_file=getattr(args, "env_file", None),
        config=cfg,
    )
    if not url:
        raise ValueError("hub URL required via --url, TT_HUB_URL, factory.toml [hub_sync], or ~/.config/tt-hub/client.env")
    if not bearer:
        raise ValueError(
            "hub Bearer credential required via --token, --token-file, TT_HUB_TOKEN / TT_HUB_TOKEN_FILE, or client.env"
        )
    return url, bearer


# Program name shown in usage and error text; a wrapper installed under another name sets it before main()
PROG = "tt hub-sync"


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog=PROG, description="Bidirectional Hub Sync CLI")
    ap.add_argument("--db", default=None, help="Path to hub SQLite DB")
    ap.add_argument("--config", default=None, help="Path to factory.toml")
    ap.add_argument("--url", default=None, help="Hub base URL (default: TT_HUB_URL / factory.toml / client.env)")
    ap.add_argument("--token", default=None, help="Bearer credential (prefer --token-file or client.env)")
    ap.add_argument("--token-file", default=None, help="Path to 0600 Bearer credential file")
    ap.add_argument("--env-file", default=None, help="Path to client.env (default: ~/.config/tt-hub/client.env)")
    ap.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_SEC, help="HTTP timeout in seconds (default: 20)")
    sub = ap.add_subparsers(dest="cmd", required=True)

    for name in ("push", "pull", "sync"):
        sp = sub.add_parser(name)
        sp.add_argument("--dry-run", action="store_true")
        sp.add_argument("--json", action="store_true")
        sp.add_argument("--timeout", type=float, default=argparse.SUPPRESS, help="HTTP timeout in seconds")

    st = sub.add_parser("status")
    st.add_argument("--json", action="store_true")
    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    cfg = cfg_mod.load_config(args.config)
    timeout = max(0.5, float(getattr(args, "timeout", DEFAULT_TIMEOUT_SEC)))

    if args.cmd == "status":
        state = store.get_sense_state(args.db, config=cfg)
        push_key, pull_key, _synced = _state_keys(cfg)
        env_path = resolve_client_env_path(args.env_file, config=cfg)
        file_cfg = load_client_env(env_path, config=cfg)
        url_configured = bool(
            args.url
            or cfg_mod.env("TT_HUB_URL")
            or _file_value(file_cfg, "TT_HUB_URL")
            or cfg.hub_sync.url
        )
        out = {
            "ok": True,
            "db": str(store.get_hub_db_path(args.db, config=cfg)),
            "client_env_path": str(env_path),
            "client_env_exists": env_path.is_file(),
            "hub_url_configured": url_configured,
            push_key: state.get(push_key, {}).get("value"),
            pull_key: state.get(pull_key, {}).get("value"),
        }
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0

    try:
        url, bearer = _require_endpoint(args, cfg)
        if args.cmd == "push":
            res = do_push(args.db, url, bearer, dry_run=bool(args.dry_run), timeout=timeout, config=cfg)
        elif args.cmd == "pull":
            res = do_pull(args.db, url, bearer, dry_run=bool(args.dry_run), timeout=timeout, config=cfg)
        else:
            p = do_push(args.db, url, bearer, dry_run=bool(args.dry_run), timeout=timeout, config=cfg)
            q = do_pull(args.db, url, bearer, dry_run=bool(args.dry_run), timeout=timeout, config=cfg)
            res = {"ok": True, "push": p, "pull": q}
    except (OSError, ValueError, RuntimeError) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2

    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
