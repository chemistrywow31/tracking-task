"""Perform one local poll, printing a JSON array only when a batch is available."""
import argparse
import http.client
import json
import sqlite3
import sys
import time
from pathlib import Path

from . import delivery as delivery_module, reconcile as reconcile_module

MODULE = vars(reconcile_module)
core = MODULE['core']
delivery = vars(delivery_module)


def main(argv=None):
    p = argparse.ArgumentParser(prog='event-source', description=__doc__)
    p.add_argument('--db', default=core['DEFAULT_DB'])
    p.add_argument('--watch', type=Path, default=core['WATCH'])
    mode = p.add_mutually_exclusive_group()
    mode.add_argument('--post', action='store_true')
    mode.add_argument('--shadow', action='store_true')
    mode.add_argument('--readonly', action='store_true', help='inspect queued candidates without ingesting files or reserving a batch')
    p.add_argument('--route', action='store_true', help='add a route object (model snapshot) to every row')
    p.add_argument('--extended', action='store_true', help='Stage C: evaluate fallback chains; add route.fallback, route.warnings and parallel (needs --route)')
    p.add_argument('--catalog', help='model catalog path')
    a = p.parse_args(argv)
    if a.route and a.shadow:
        p.error('--route cannot be combined with --shadow')
    if a.extended and a.shadow:
        p.error('--extended cannot be combined with --shadow')
    if a.extended and not a.route:
        p.error('--extended requires --route')
    try:
        config = delivery['settings']() if a.post else None
        if a.shadow:
            from . import shadow
            shadow.poll(MODULE, a.db, a.watch, int(time.time()))
            sys.exit(0)
        db = core['connect'](a.db, readonly=a.readonly)
        if a.readonly:
            core['migration']['ensure_migrated'](a.db, readonly=True)
            db.execute('BEGIN')
            batch = core['claim'](db, int(time.time()), readonly=True, route=a.route, extended=a.extended, catalog=a.catalog)
            db.rollback()
        else:
            MODULE['reconcile'](db, a.watch, int(time.time()))
            if a.post:
                delivery['post'](db, core, config, int(time.time()), route=a.route, extended=a.extended, catalog=a.catalog)
                sys.exit(0)
            with core['transaction'](db):
                batch = core['claim'](db, int(time.time()), route=a.route, extended=a.extended, catalog=a.catalog)
        if batch:
            print(json.dumps(batch, ensure_ascii=False))
    except (OSError, sqlite3.Error, http.client.HTTPException, ValueError, KeyError) as exc:
        sys.exit('event-source: '+type(exc).__name__+' (poll failed)')


if __name__ == '__main__':
    main()
