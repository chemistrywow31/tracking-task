"""CLI for the Durable Cross-Agent Mailbox (`tt mail`)."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from .. import config as cfg_mod
from . import store


def _emit_error(msg: str, as_json: bool) -> int:
    if as_json:
        print(json.dumps({"ok": False, "error": msg}, ensure_ascii=False), file=sys.stderr)
    else:
        print(f"error: {msg}", file=sys.stderr)
    return 2


def _load_cfg(args: argparse.Namespace) -> cfg_mod.FactoryConfig:
    return cfg_mod.load_config(getattr(args, "config", None))


def _load_body(args: argparse.Namespace) -> str:
    if args.body is not None:
        return args.body
    path = Path(args.body_file)
    if not path.is_file():
        raise FileNotFoundError(f"body file not found: {path}")
    return path.read_text(encoding="utf-8")


def cmd_send(args: argparse.Namespace) -> int:
    cfg = _load_cfg(args)
    try:
        body = _load_body(args)
        res = store.mail_send(
            args.db,
            from_agent=args.from_agent,
            to_agent=args.to_agent,
            subject=args.subject,
            body=body,
            thread_ref=args.thread_ref,
            task_id=args.task_id,
            contract_path=args.contract,
            scope=args.scope,
            priority=args.priority,
            dedupe_key=args.dedupe_key,
            wake=bool(args.wake),
            dry_run=bool(args.dry_run),
            config=cfg,
        )
    except (store.SecretLeakError, FileNotFoundError, ValueError) as exc:
        return _emit_error(str(exc), bool(args.json))

    if args.json:
        print(json.dumps(res, ensure_ascii=False))
    else:
        m = res["mail"]
        tag = " (deduped)" if res.get("deduped") else ""
        print(f"OK {m['id']}{tag} {m['from_agent']} -> {m['to_agent']} [{m['delivery_state']}] {m['subject']}")
    return 0


def cmd_inbox(args: argparse.Namespace) -> int:
    cfg = _load_cfg(args)
    rows = store.mail_inbox(
        args.db,
        to_agent=args.to_agent,
        status=args.status,
        limit=args.limit,
        config=cfg,
    )
    if args.json:
        print(json.dumps({"ok": True, "count": len(rows), "messages": rows}, ensure_ascii=False, indent=2))
        return 0
    if not rows:
        print("Inbox empty.")
        return 0
    for m in rows:
        task_tag = f" task={m['task_id']}" if m.get("task_id") else ""
        print(
            f"- [{m['priority'].upper()}/{m['status']}/{m['delivery_state']}] {m['id']} "
            f"{m['from_agent']} -> {m['to_agent']}{task_tag}: {m['subject']}"
        )
    return 0


def cmd_claim(args: argparse.Namespace) -> int:
    cfg = _load_cfg(args)
    try:
        m = store.mail_claim(args.db, mail_id=args.mail_id, by=args.by, config=cfg)
    except (LookupError, ValueError) as exc:
        return _emit_error(str(exc), bool(args.json))

    if args.json:
        print(json.dumps({"ok": True, "mail": m}, ensure_ascii=False))
    else:
        print(f"CLAIMED {m['id']} by {m['claimed_by']}")
    return 0


def cmd_ack(args: argparse.Namespace) -> int:
    cfg = _load_cfg(args)
    try:
        m = store.mail_ack(args.db, mail_id=args.mail_id, by=args.by, note=args.note, config=cfg)
    except (store.SecretLeakError, LookupError, ValueError) as exc:
        return _emit_error(str(exc), bool(args.json))

    if args.json:
        print(json.dumps({"ok": True, "mail": m}, ensure_ascii=False))
    else:
        print(f"ACKED {m['id']} ({m.get('receipt_note') or 'no note'})")
    return 0


def cmd_reply(args: argparse.Namespace) -> int:
    cfg = _load_cfg(args)
    try:
        body = _load_body(args)
        res = store.mail_reply(
            args.db,
            mail_id=args.mail_id,
            from_agent=args.from_agent,
            body=body,
            subject=args.subject,
            priority=args.priority,
            wake=bool(args.wake),
            dry_run=bool(args.dry_run),
            config=cfg,
        )
    except (store.SecretLeakError, FileNotFoundError, LookupError, ValueError) as exc:
        return _emit_error(str(exc), bool(args.json))

    if args.json:
        print(json.dumps(res, ensure_ascii=False))
    else:
        m = res["mail"]
        print(f"REPLY {m['id']} (thread={m['thread_ref']}) {m['from_agent']} -> {m['to_agent']} [{m['delivery_state']}]")
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    cfg = _load_cfg(args)
    try:
        m = store.mail_status(args.db, args.mail_id, config=cfg)
    except LookupError as exc:
        return _emit_error(str(exc), bool(args.json))

    if args.json:
        print(json.dumps({"ok": True, "mail": m}, ensure_ascii=False, indent=2))
    else:
        print(
            f"{m['id']} | {m['from_agent']} -> {m['to_agent']} | status={m['status']} "
            f"| delivery={m['delivery_state']} (attempts={m['delivery_attempts']}) | thread={m['thread_ref']}"
        )
        if m.get("last_delivery_error"):
            print(f"  last_error: {m['last_delivery_error']}")
        if m.get("receipt_note"):
            print(f"  receipt: {m['receipt_note']}")
    return 0


def cmd_flush_offline(args: argparse.Namespace) -> int:
    cfg = _load_cfg(args)
    res = store.mail_flush_offline(
        args.db,
        dry_run=bool(args.dry_run),
        tt_db_path=args.tt_db,
        max_retry=args.max_retry,
        # An explicit flush means "retry now": skip the per-mail backoff wait (attempts still count)
        respect_backoff=False,
        config=cfg,
    )
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        print(
            f"flush-offline: queued={res['queued_count']} delivered={res['delivered']} "
            f"still_offline={res['still_offline']} expired_closed={res.get('expired_closed', 0)} "
            f"expired_ttl={res.get('expired_ttl', 0)} dead_lettered={res.get('dead_lettered', 0)} "
            f"dry_run={res['dry_run']}"
        )
    return 0


# Program name shown in usage and error text; a wrapper installed under another name sets it before main()
PROG = "tt mail"


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog=PROG, description="Durable Cross-Agent Mailbox CLI")
    ap.add_argument("--db", default=None, help="Path to hub SQLite DB (default: TT_HUB_DB or factory.toml)")
    ap.add_argument("--config", default=None, help="Path to factory.toml (default: TT_FACTORY_CONFIG)")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_send = sub.add_parser("send", help="Send a durable message (optionally wake via runner CLI)")
    p_send.add_argument("--from", dest="from_agent", required=True)
    p_send.add_argument("--to", dest="to_agent", required=True)
    p_send.add_argument("--subject", required=True)
    bg = p_send.add_mutually_exclusive_group(required=True)
    bg.add_argument("--body")
    bg.add_argument("--body-file")
    p_send.add_argument("--thread-ref", default=None)
    p_send.add_argument("--task-id", default=None)
    p_send.add_argument("--contract", default=None)
    p_send.add_argument("--scope", default="global")
    p_send.add_argument("--priority", choices=store.VALID_PRIORITIES, default="normal")
    p_send.add_argument("--dedupe-key", default=None)
    p_send.add_argument("--wake", action="store_true")
    p_send.add_argument("--dry-run", action="store_true")
    p_send.add_argument("--json", action="store_true")
    p_send.set_defaults(func=cmd_send)

    p_in = sub.add_parser("inbox", help="List mailbox messages")
    p_in.add_argument("--to", dest="to_agent", default=None)
    p_in.add_argument("--status", choices=("pending", "claimed", "acked", "open", "all"), default="pending")
    p_in.add_argument("--limit", type=int, default=30)
    p_in.add_argument("--json", action="store_true")
    p_in.set_defaults(func=cmd_inbox)

    p_claim = sub.add_parser("claim", help="Claim a message for handling")
    p_claim.add_argument("mail_id")
    p_claim.add_argument("--by", required=True)
    p_claim.add_argument("--json", action="store_true")
    p_claim.set_defaults(func=cmd_claim)

    p_ack = sub.add_parser("ack", help="Acknowledge a message with optional receipt note")
    p_ack.add_argument("mail_id")
    p_ack.add_argument("--by", default=None)
    p_ack.add_argument("--note", default=None)
    p_ack.add_argument("--json", action="store_true")
    p_ack.set_defaults(func=cmd_ack)

    p_rep = sub.add_parser("reply", help="Reply to an existing message preserving thread and context")
    p_rep.add_argument("mail_id")
    p_rep.add_argument("--from", dest="from_agent", required=True)
    rbg = p_rep.add_mutually_exclusive_group(required=True)
    rbg.add_argument("--body")
    rbg.add_argument("--body-file")
    p_rep.add_argument("--subject", default=None)
    p_rep.add_argument("--priority", choices=store.VALID_PRIORITIES, default=None)
    p_rep.add_argument("--wake", action="store_true")
    p_rep.add_argument("--dry-run", action="store_true")
    p_rep.add_argument("--json", action="store_true")
    p_rep.set_defaults(func=cmd_reply)

    p_st = sub.add_parser("status", help="Inspect delivery and receipt status of a message")
    p_st.add_argument("mail_id")
    p_st.add_argument("--json", action="store_true")
    p_st.set_defaults(func=cmd_status)

    p_fl = sub.add_parser("flush-offline", help="Retry offline_queued pending messages once")
    p_fl.add_argument("--dry-run", action="store_true")
    p_fl.add_argument("--tt-db", default=None, help="Optional tasks DB path for the closed-task expiration guard")
    p_fl.add_argument(
        "--max-retry",
        type=int,
        default=store.DEFAULT_OFFLINE_FLUSH_MAX_RETRY,
        help="Max live retries per flush",
    )
    p_fl.add_argument("--json", action="store_true")
    p_fl.set_defaults(func=cmd_flush_offline)

    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
