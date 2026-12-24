"""CLI for the Anti-Rot Shared Decision Brain (`tt mem`)."""

from __future__ import annotations

import argparse
import json
import sys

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


def cmd_put(args: argparse.Namespace) -> int:
    cfg = _load_cfg(args)
    # No --decision: the default action stands in for it (the store falls back to the principle after that)
    eff_decision = (args.decision or "").strip() or (args.default_action or "").strip()
    if not eff_decision and not (args.principle or "").strip():
        return _emit_error("either --decision or --default-action must be non-empty", bool(args.json))
    try:
        dec = store.mem_put(
            args.db,
            scope=args.scope,
            topic=args.topic,
            decision=eff_decision,
            source=args.source or "",
            tags=args.tags,
            supersedes_id=args.supersedes,
            cloud_sync=bool(args.cloud_sync),
            policy_code=args.policy_code or "",
            category=args.category,
            when_trigger=args.when_trigger or "",
            principle=args.principle or "",
            default_action=args.default_action or "",
            authority=args.authority,
            exceptions=args.exceptions or "",
            evidence=args.evidence or "",
            ttl_class=args.ttl_class,
            merge_if_similar=bool(args.merge_if_similar),
            config=cfg,
        )
    except (store.SecretLeakError, store.ConfidentialRedLineError, LookupError, ValueError) as exc:
        return _emit_error(str(exc), bool(args.json))

    if args.json:
        print(json.dumps({"ok": True, "decision": dec}, ensure_ascii=False))
    else:
        sync_label = "cloud_sync=1" if dec["cloud_sync"] else "local-only"
        code_tag = f" #{dec['policy_code']}" if dec.get("policy_code") else ""
        print(
            f"OK {dec['id']}{code_tag} [{dec['scope']}/{dec['category']}] "
            f"({dec['authority']}, {sync_label}) {dec['topic']}"
        )
        if dec.get("merged_from"):
            print(f"  merged_from: {dec['merged_from']}")
        if dec.get("similar_existing"):
            sim_ids = ", ".join(
                f"{s['id']}({s['policy_code'] or s['topic'][:20]}:{s['similarity']})"
                for s in dec["similar_existing"]
            )
            print(f"  warning: similar active decisions exist: {sim_ids}")
    return 0


def cmd_match(args: argparse.Namespace) -> int:
    cfg = _load_cfg(args)
    try:
        res = store.mem_match(
            args.db,
            args.query,
            project=args.project,
            category=args.category,
            scope=args.scope,
            limit=args.limit,
            record_hit=bool(args.record_hit),
            now=args.now,
            config=cfg,
        )
    except ValueError as exc:
        return _emit_error(str(exc), bool(args.json))

    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    print(f"Verdict: {res['verdict']} ({res['reason']})")
    primary = res.get("primary_policy")
    if primary:
        code = f"#{primary['policy_code']} " if primary.get("policy_code") else ""
        print(
            f"Primary: {code}[{primary['scope']}/{primary['category']}] "
            f"(score={primary['score']:.2f}, authority={primary['authority']}) {primary['topic']}"
        )
        if primary.get("when_trigger"):
            print(f"  When: {primary['when_trigger']}")
        if primary.get("principle"):
            print(f"  Principle: {primary['principle']}")
        if primary.get("default_action"):
            print(f"  Default: {primary['default_action']}")
        if primary.get("exceptions"):
            print(f"  Exceptions: {primary['exceptions']}")

    matches = res.get("matches") or []
    if not matches:
        print("Matches: 0")
        return 0

    print(f"Matches ({len(matches)}):")
    for idx, m in enumerate(matches, 1):
        code = f"#{m['policy_code']} " if m.get("policy_code") else ""
        print(
            f"  {idx}. {code}[{m['scope']}/{m['category']}] "
            f"score={m['score']:.2f} authority={m['authority']} — {m['topic']}"
        )
        if m.get("default_action"):
            print(f"     Default: {m['default_action']}")
    return 0


def cmd_search(args: argparse.Namespace) -> int:
    cfg = _load_cfg(args)
    rows = store.mem_search(
        args.db,
        args.query,
        scope=args.scope,
        category=args.category,
        include_inactive=bool(args.include_inactive),
        limit=args.limit,
        config=cfg,
    )
    if args.json:
        print(
            json.dumps(
                {"ok": True, "query": args.query, "count": len(rows), "decisions": rows},
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0
    if not rows:
        print(f"No decisions matched: {args.query}")
        return 0
    for d in rows:
        tags = f" tags={','.join(d['tags'])}" if d["tags"] else ""
        st = f" ({d['status']})" if d["status"] != "active" else ""
        print(f"- [{d['scope']}] {d['id']}{st} {d['topic']}{tags}\n  {d['decision']}")
    return 0


def cmd_list(args: argparse.Namespace) -> int:
    cfg = _load_cfg(args)
    rows = store.mem_list(
        args.db,
        scope=args.scope,
        category=args.category,
        include_inactive=bool(args.include_inactive),
        limit=args.limit,
        config=cfg,
    )
    if args.json:
        print(json.dumps({"ok": True, "count": len(rows), "decisions": rows}, ensure_ascii=False, indent=2))
        return 0
    if not rows:
        print("No decisions found.")
        return 0
    for d in rows:
        sync_tag = "sync" if d["cloud_sync"] else "local"
        st = f" [{d['status']}]" if d["status"] != "active" else ""
        code = f"#{d['policy_code']} " if d.get("policy_code") else ""
        cat_auth = f"{d.get('category', 'general')}/{d.get('authority', '')}"
        print(f"- {code}[{d['scope']}] {d['id']} ({cat_auth}, {sync_tag}){st} {d['topic']}: {d['decision']}")
    return 0


def cmd_supersede(args: argparse.Namespace) -> int:
    cfg = _load_cfg(args)
    try:
        dec = store.mem_supersede(
            args.db,
            old_id=args.old_id,
            decision=args.decision,
            topic=args.topic,
            source=args.source,
            tags=args.tags,
            cloud_sync=True if args.cloud_sync else None,
            policy_code=args.policy_code,
            category=args.category,
            when_trigger=args.when_trigger,
            principle=args.principle,
            default_action=args.default_action,
            authority=args.authority,
            exceptions=args.exceptions,
            evidence=args.evidence,
            ttl_class=args.ttl_class,
            config=cfg,
        )
    except (store.SecretLeakError, store.ConfidentialRedLineError, LookupError, ValueError) as exc:
        return _emit_error(str(exc), bool(args.json))

    if args.json:
        print(json.dumps({"ok": True, "superseded_id": args.old_id, "decision": dec}, ensure_ascii=False))
    else:
        code = f" #{dec['policy_code']}" if dec.get("policy_code") else ""
        print(f"OK {dec['id']}{code} supersedes {args.old_id} [{dec['scope']}] {dec['topic']}")
    return 0


def cmd_stale(args: argparse.Namespace) -> int:
    cfg = _load_cfg(args)
    rows = store.mem_stale_candidates(args.db, days=args.days, scope=args.scope, now=args.now, config=cfg)
    if args.json:
        print(
            json.dumps(
                {"ok": True, "days": args.days, "older_than_days": args.days, "count": len(rows), "candidates": rows},
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0
    if not rows:
        print(f"No stale seasonal/temporary decisions (>= {args.days} days untouched).")
        return 0
    for d in rows:
        code = f"#{d['policy_code']} " if d.get("policy_code") else ""
        print(
            f"- {code}[{d['scope']}/{d['category']}] {d['id']} "
            f"({d['days_since_touch']}d untouched, hits={d['hit_count']}) {d['topic']}"
        )
    return 0


def cmd_export_summary(args: argparse.Namespace) -> int:
    cfg = _load_cfg(args)
    print(store.mem_export_summary(args.db, scope=args.scope, limit=args.limit, config=cfg))
    return 0


# Program name shown in usage and error text; a wrapper installed under another name sets it before main()
PROG = "tt mem"


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog=PROG, description="Anti-Rot Shared Decision Brain CLI")
    ap.add_argument("--db", default=None, help="Path to hub SQLite DB (default: TT_HUB_DB or factory.toml)")
    ap.add_argument("--config", default=None, help="Path to factory.toml (default: TT_FACTORY_CONFIG)")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_put = sub.add_parser("put", help="Store a locked decision or structured policy")
    p_put.add_argument("--scope", required=True, help="e.g. global, project:my-api, confidential")
    p_put.add_argument("--topic", required=True)
    p_put.add_argument("--decision", default="", help="Summary decision text (or derived from principle/default-action)")
    p_put.add_argument("--policy-code", default="")
    p_put.add_argument("--category", choices=store.VALID_CATEGORIES, default="general")
    p_put.add_argument("--when-trigger", "--when", dest="when_trigger", default="")
    p_put.add_argument("--principle", default="")
    p_put.add_argument("--default-action", default="")
    p_put.add_argument(
        "--authority",
        choices=store.VALID_AUTHORITIES,
        default=None,
        help="Delegated authority level (default: [decisions] default_authority)",
    )
    p_put.add_argument("--exceptions", default="")
    p_put.add_argument("--evidence", default="")
    p_put.add_argument(
        "--ttl-class",
        choices=store.VALID_TTL_CLASSES,
        default=None,
        help="Policy lifetime class (default: [decisions] default_ttl_class)",
    )
    p_put.add_argument(
        "--merge-if-similar",
        action="store_true",
        help="Automatically supersede a highly similar active policy in the same scope+category",
    )
    p_put.add_argument("--source", default="")
    p_put.add_argument("--tags", default="")
    p_put.add_argument("--supersedes", default=None, help="Old decision ID to mark superseded atomically")
    p_put.add_argument("--cloud-sync", action="store_true", help="Allow hub sync (forbidden for confidential scopes)")
    p_put.add_argument("--json", action="store_true")
    p_put.set_defaults(func=cmd_put)

    p_match = sub.add_parser("match", help="6-step Context-Rot-Proof policy retrieval & verdict")
    p_match.add_argument("query")
    p_match.add_argument("--project", default=None, help="Project slug (narrows scope to global + project:<p>)")
    p_match.add_argument("--scope", default=None, help="Explicit scope filter")
    p_match.add_argument("--category", choices=(*store.VALID_CATEGORIES, "all"), default=None)
    p_match.add_argument("--limit", type=int, default=5)
    hit_grp = p_match.add_mutually_exclusive_group()
    hit_grp.add_argument(
        "--record-hit",
        dest="record_hit",
        action="store_true",
        default=True,
        help="Increment hit_count and refresh last_hit_at on primary policy match (default: enabled)",
    )
    hit_grp.add_argument(
        "--no-record-hit",
        dest="record_hit",
        action="store_false",
        help="Dry-run / inspection mode: do not increment hit_count or last_hit_at",
    )
    p_match.add_argument("--now", type=int, default=None, help="Override unix timestamp (for deterministic checks)")
    p_match.add_argument("--json", action="store_true")
    p_match.set_defaults(func=cmd_match)

    p_search = sub.add_parser("search", help="Keyword search across stored decisions")
    p_search.add_argument("query")
    p_search.add_argument("--scope", default=None)
    p_search.add_argument("--category", choices=store.VALID_CATEGORIES, default=None)
    p_search.add_argument("--include-inactive", action="store_true")
    p_search.add_argument("--limit", type=int, default=20)
    p_search.add_argument("--json", action="store_true")
    p_search.set_defaults(func=cmd_search)

    p_list = sub.add_parser("list", help="List decisions")
    p_list.add_argument("--scope", default=None)
    p_list.add_argument("--category", choices=store.VALID_CATEGORIES, default=None)
    p_list.add_argument("--include-inactive", action="store_true")
    p_list.add_argument("--limit", type=int, default=30)
    p_list.add_argument("--json", action="store_true")
    p_list.set_defaults(func=cmd_list)

    p_sup = sub.add_parser("supersede", help="Supersede an existing decision with a newer version")
    p_sup.add_argument("old_id")
    p_sup.add_argument("--decision", required=True)
    p_sup.add_argument("--topic", default=None)
    p_sup.add_argument("--policy-code", default=None)
    p_sup.add_argument("--category", choices=store.VALID_CATEGORIES, default=None)
    p_sup.add_argument("--when-trigger", "--when", dest="when_trigger", default=None)
    p_sup.add_argument("--principle", default=None)
    p_sup.add_argument("--default-action", default=None)
    p_sup.add_argument("--authority", choices=store.VALID_AUTHORITIES, default=None)
    p_sup.add_argument("--exceptions", default=None)
    p_sup.add_argument("--evidence", default=None)
    p_sup.add_argument("--ttl-class", choices=store.VALID_TTL_CLASSES, default=None)
    p_sup.add_argument("--source", default=None)
    p_sup.add_argument("--tags", default=None)
    p_sup.add_argument("--cloud-sync", action="store_true")
    p_sup.add_argument("--json", action="store_true")
    p_sup.set_defaults(func=cmd_supersede)

    p_stale = sub.add_parser("stale", help="List stale seasonal/temporary policies eligible for review/archive")
    p_stale.add_argument("--days", type=int, default=store.SEASONAL_DECAY_DAYS)
    p_stale.add_argument("--scope", default=None)
    p_stale.add_argument("--now", type=int, default=None)
    p_stale.add_argument("--json", action="store_true")
    p_stale.set_defaults(func=cmd_stale)

    p_exp = sub.add_parser("export-summary", help="Export compact markdown summary of active decisions")
    p_exp.add_argument("--scope", default=None)
    p_exp.add_argument("--limit", type=int, default=25)
    p_exp.set_defaults(func=cmd_export_summary)

    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
