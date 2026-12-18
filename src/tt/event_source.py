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


def settle():
    """One-shot run: wait (bounded) for the background judgment reconcile started, so the process never
    exits under a running adapter. Never changes the output or the exit status."""
    try:
        MODULE['drain']()
    except Exception:  # noqa: BLE001 - a judgment left running is marked failed by lease expiry
        pass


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
    p.add_argument('--task-parallel', action='store_true',
                   help='add a task_parallel summary to every row (needs --readonly; null without migration 003)')
    a = p.parse_args(argv)
    if a.task_parallel and not a.readonly:
        p.error('--task-parallel requires --readonly')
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
            now = int(time.time())
            batch = core['claim'](db, now, readonly=True, route=a.route, extended=a.extended, catalog=a.catalog)
            if a.task_parallel and batch:
                # Same read transaction, evaluated once for all rows; never leases, queues or migrates.
                from .ui import parallel_api, store
                loaded = store.load_catalog(a.catalog)
                found = parallel_api.summaries(db, now, loaded if isinstance(loaded, dict) else None,
                                               sorted({r['task'] for r in batch}))
                for row in batch:
                    row['task_parallel'] = found[row['task']]
            db.rollback()
        else:
            try:
                MODULE['reconcile'](db, a.watch, int(time.time()))
                if a.post:
                    delivery['post'](db, core, config, int(time.time()), route=a.route, extended=a.extended,
                                     catalog=a.catalog)
                    sys.exit(0)
                with core['transaction'](db):
                    batch = core['claim'](db, int(time.time()), route=a.route, extended=a.extended, catalog=a.catalog)
            finally:
                settle()
        if batch:
            print(json.dumps(batch, ensure_ascii=False))
    except (OSError, sqlite3.Error, http.client.HTTPException, ValueError, KeyError) as exc:
        sys.exit('event-source: '+type(exc).__name__+' (poll failed)')


if __name__ == '__main__':
    main()
