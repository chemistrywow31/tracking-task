"""Reconcile durable receipts and due tasks. --sources forces the daily comparison."""
import argparse
import datetime as dt
import sqlite3
import sys
import time
from pathlib import Path

from . import cli, import_existing, migrate, paths, parallel_judge, spec_delivery, task_parallel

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
    spec_retry(db, now)
    auto_judge(db, now)


def spec_retry(db, now):
    """§5.3 receipts waiting for their artifact (5, 30, 120 s). No-op unless 003 and the spec_delivery
    profile block exist; a failure is left for the next round and never breaks the poll."""
    try:
        with core['transaction'](db):
            return spec_delivery.retry_due(db, now)
    except Exception as exc:  # noqa: BLE001 - log the class only, never the content
        sys.stderr.write('reconcile: spec_retry skipped (' + type(exc).__name__ + ')\n')
        return None


def auto_judge(db, now, config=None):
    """§4 automatic sending of unknown tasks. Off unless the private profile turns it on and names a
    registered adapter; then each new (snapshot, unknown set) is queued once and one queued request runs.
    Runs after the refresh commit and never breaks the poll: a failure is left for the next round."""
    config = config or paths.judge_config()
    if not (config['auto_unknown'] and config['auto_unknown_harness']) or not migrate.task_parallel_supported(db):
        return None
    try:
        cat = core['ui']['load_catalog'](None)
        cat = cat if isinstance(cat, dict) else None
    except Exception:
        cat = None

    def current():
        return task_parallel.snapshot_hash(core['live_snapshot'](db, cat))
    try:
        with core['transaction'](db):
            snap = core['live_snapshot'](db, cat)
            result = task_parallel.judge(snap, now)
            targets = [u['task_id'] for u in result['unknown']]
            if targets:
                parallel_judge.enqueue(db, snap, result, targets, config['auto_unknown_harness'], 'auto', now,
                                       config['adapters'])
    except Exception:  # noqa: BLE001 - never break the poll; queued work below still runs
        pass
    try:
        return parallel_judge.work_once(db, core['transaction'], current, config['adapters'], now,
                                        lambda: int(time.time()), holder='reconcile')
    except Exception:  # noqa: BLE001 - left for the next round (lease expiry marks it failed)
        return None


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
