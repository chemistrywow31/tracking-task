"""Reconcile durable receipts and due tasks. --sources forces the daily comparison."""
import argparse
import datetime as dt
import sqlite3
import sys
import time
from pathlib import Path

from . import cli, import_existing

core = vars(cli)


def reconcile(db, watch, now, force=False):
    core['ingest'](db, watch, now)
    local = dt.datetime.fromtimestamp(now, core['TPE'])
    day = local.date().isoformat()
    if force or (local.hour >= 9 and core['cursor'](db, 'source-day') != day
                 and db.execute("SELECT 1 FROM cursor WHERE source LIKE 'file/%'").fetchone()):
        inv = import_existing.scan_files(now)
        # No configured source list: skip rather than report every source as vanished.
        if inv is not None:
            with core['transaction'](db):
                import_existing.difference(db, inv, now)
                core['advance'](db, 'source-day', day)
    with core['transaction'](db):
        # refresh repairs missing ready-version wakes in this same transaction.
        core['refresh'](db, now)


def main(argv=None):
    p = argparse.ArgumentParser(prog='reconcile', description=__doc__)
    p.add_argument('--db', default=core['DEFAULT_DB'])
    p.add_argument('--watch', type=Path, default=core['WATCH'])
    p.add_argument('--sources', action='store_true')
    a = p.parse_args(argv)
    try:
        reconcile(core['connect'](a.db), a.watch, int(time.time()), a.sources)
    except (OSError, sqlite3.Error, ValueError, KeyError) as exc:
        sys.exit('reconcile: '+type(exc).__name__+' (check database and input files)')


if __name__ == '__main__':
    main()
