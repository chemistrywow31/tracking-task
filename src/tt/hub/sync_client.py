"""Bidirectional Local-First <-> Self-Hosted Hub Sync Client (`tt hub-sync`).

Hard Red-Line Guarantee (enforced BEFORE any HTTP request leaves this machine AND on pull):
- Decisions: ONLY rows with ``cloud_sync = 1``, non-confidential scope/markers, and 0 secret leaks.
- Mailbox: ONLY rows with non-confidential scope/agents/markers and 0 secret leaks.
"""

from __future__ import annotations

import argparse
import json
import os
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
    override = os.environ.get("TT_HUB_CLIENT_ENV", "").strip()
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
            return json.loads(raw) if raw else {"ok": True}
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")[:300]
        raise RuntimeError(f"HTTP {exc.code} from {url}: {body}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Network error calling {url}: {exc.reason}") from exc


def collect_push_payload(
    db_path: Path | str | None,
    *,
    since: int = 0,
    config: FactoryConfig | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, int]]:
    cfg = config if config is not None else cfg_mod.load_config()
    decisions: list[dict[str, Any]] = []
    mailbox: list[dict[str, Any]] = []
    skipped = {"decisions_local_or_confidential": 0, "mailbox_confidential_or_secret": 0}

    with store.connect_hub(db_path, config=cfg) as conn:
        for r in conn.execute("SELECT * FROM decisions WHERE updated_at >= ? ORDER BY updated_at ASC", (since,)).fetchall():
            d = dict(r)
            if hubd.check_decision_redline(d, require_cloud_sync=True, config=cfg) is not None:
                skipped["decisions_local_or_confidential"] += 1
                continue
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
    with store.connect_hub(db_path, config=cfg) as conn:
        row = conn.execute("SELECT value FROM sense_state WHERE key = 'hub_last_push_at'").fetchone()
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
        store.set_sense_state(conn, {"hub_last_push_at": str(now)}, now)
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
    with store.connect_hub(db_path, config=cfg) as conn:
        row = conn.execute("SELECT value FROM sense_state WHERE key = 'hub_last_pull_at'").fetchone()
        since = int(row["value"]) if row and str(row["value"]).isdigit() else 0

    resp = _http_json(f"{base_url.rstrip('/')}/api/sync/pull?since={since}", bearer, method="GET", timeout=timeout)
    remote_decs = resp.get("decisions") or []
    remote_mail = resp.get("mailbox") or []

    merged_decs = 0
    merged_mail = 0
    rejected_remote = 0
    now = int(time.time())

    if not dry_run:
        with store.connect_hub(db_path, config=cfg) as conn:
            for d in remote_decs:
                if hubd.check_decision_redline(d, require_cloud_sync=False, config=cfg) is not None:
                    rejected_remote += 1
                    continue
                cur = conn.execute("SELECT updated_at FROM decisions WHERE id = ?", (d["id"],)).fetchone()
                if cur and int(cur["updated_at"]) > int(d.get("updated_at") or 0):
                    continue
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
                        int(d.get("updated_at") or now),
                        str(d.get("policy_code") or ""),
                        str(d.get("category") or "general"),
                        str(d.get("when_trigger") or ""),
                        str(d.get("principle") or ""),
                        str(d.get("default_action") or ""),
                        str(d.get("authority") or "decide_and_notify"),
                        str(d.get("exceptions") or ""),
                        str(d.get("evidence") or ""),
                        str(d.get("ttl_class") or "evergreen"),
                        int(d.get("hit_count") or 0),
                        int(d["last_hit_at"]) if d.get("last_hit_at") is not None else None,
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
                        m.get("delivery_state", "hub_synced"),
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

            store.set_sense_state(conn, {"hub_last_pull_at": str(now)}, now)
            conn.commit()

    return {
        "ok": True,
        "dry_run": dry_run,
        "since": since,
        "pulled_decisions": len(remote_decs) if dry_run else merged_decs,
        "pulled_mailbox": len(remote_mail) if dry_run else merged_mail,
        "rejected_remote": rejected_remote,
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
            v = os.environ.get(k, "").strip()
            if v:
                return v
        for k in keys:
            v = file_cfg.get(k, "").strip()
            if v:
                return v
        return ""

    eff_url = (url or "").strip() or _pick(("TT_HUB_URL",)) or cfg.hub_sync.url

    eff_bearer = (bearer or "").strip()
    if not eff_bearer and token_file and str(token_file).strip():
        eff_bearer = _read_token_file(str(token_file).strip())
    if not eff_bearer:
        eff_bearer = os.environ.get("TT_HUB_TOKEN", "").strip()
    if not eff_bearer:
        tf_env = os.environ.get("TT_HUB_TOKEN_FILE", "").strip()
        if tf_env:
            eff_bearer = _read_token_file(tf_env)
    if not eff_bearer:
        eff_bearer = file_cfg.get("TT_HUB_TOKEN", "").strip()
    if not eff_bearer:
        tf_file = file_cfg.get("TT_HUB_TOKEN_FILE", "").strip()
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


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="tt hub-sync", description="Bidirectional Hub Sync CLI")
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
        env_path = resolve_client_env_path(args.env_file, config=cfg)
        file_cfg = load_client_env(env_path, config=cfg)
        url_configured = bool(
            args.url
            or os.environ.get("TT_HUB_URL")
            or file_cfg.get("TT_HUB_URL")
            or cfg.hub_sync.url
        )
        out = {
            "ok": True,
            "db": str(store.get_hub_db_path(args.db, config=cfg)),
            "client_env_path": str(env_path),
            "client_env_exists": env_path.is_file(),
            "hub_url_configured": url_configured,
            "hub_last_push_at": state.get("hub_last_push_at", {}).get("value"),
            "hub_last_pull_at": state.get("hub_last_pull_at", {}).get("value"),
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
