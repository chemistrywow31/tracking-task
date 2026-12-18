"""Reconcile durable receipts and due tasks. --sources forces the daily comparison."""
import argparse
import contextlib
import datetime as dt
import sqlite3
import sys
import threading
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
    return WORKER.submit(db, config['adapters'], now, current)


class Worker:
    """Bounded background executor for queued judgments (spec §4). One request at a time on its own thread
    and its own SQLite connection, so the poll never waits on an adapter. Each job is bounded by the adapter
    timeout plus the kill/reap grace (parallel_judge.run_adapter); while one runs, later rounds only queue."""
    MARGIN = 5  # seconds on top of timeout + reap grace before a job counts as overdue

    def __init__(self):
        self.lock = threading.Lock()
        self.thread = None
        self.deadline = 0.0
        self.result = None
        self.cancel = None  # Event of the running job: once set, it opens no further transaction
        self.gate = None  # Lock of the running job, held from its cancel check to the end of that transaction
        self.skipped = 0  # rounds that found a job still running (their request stays queued)
        self.overdue = 0  # of those, rounds where the running job was already past its bound

    def bound(self, adapters):
        return max((a['timeout'] for a in adapters.values()), default=0) + 2 * parallel_judge.REAP_GRACE + self.MARGIN

    def alive(self):  # caller holds self.lock
        return self.thread is not None and self.thread.is_alive()

    def busy(self):
        with self.lock:
            return self.alive()

    def submit(self, db, adapters, now, current, wait=0.0):
        """Start one queued request in the background. Returns its request_id only if it finished within
        `wait` seconds (default: do not wait), else None. A file-less database runs inline (still bounded)."""
        row = db.execute('PRAGMA database_list').fetchone()
        path = row[2] if row else ''
        if not path:
            return self.job(lambda: (db, False), adapters, now, current)
        with self.lock:
            if self.alive():
                self.skipped += 1
                if time.monotonic() > self.deadline:
                    self.overdue += 1
                    sys.stderr.write('reconcile: auto_judge worker overdue; skipped this round\n')
                    sys.stderr.write('reconcile: auto_judge worker overdue count=%d skipped=%d\n'
                                     % (self.overdue, self.skipped))
                return None
            self.result = None
            self.deadline = time.monotonic() + self.bound(adapters)
            self.cancel = threading.Event()
            self.gate = threading.Lock()
            self.thread = threading.Thread(target=self.run, args=(path, adapters, now, self.cancel, self.gate),
                                           name='tt-judge', daemon=True)
            self.thread.start()
        return self.drain(wait) if wait else None

    def run(self, path, adapters, now, cancel=None, gate=None):
        def opened():
            if not Path(path).exists():  # e.g. a shadow snapshot already cleaned up: never recreate it
                raise FileNotFoundError('database gone')
            return core['connect'](path, migrate=False), True
        result = self.job(opened, adapters, now, None, cancel, gate)  # outside the lock
        with self.lock:
            if self.thread is threading.current_thread():
                self.result = result

    @staticmethod
    def job(opened, adapters, now, current, cancel=None, gate=None):
        db = None
        own = False

        @contextlib.contextmanager
        def transaction(conn):
            with gate if gate is not None else contextlib.nullcontext():  # abandon() waits for this block
                if cancel is not None and cancel.is_set():  # abandoned, e.g. its shadow snapshot is being removed
                    raise Abandoned('judgment abandoned')
                with core['transaction'](conn):
                    yield
        try:
            db, own = opened()
            if current is None:
                try:
                    cat = core['ui']['load_catalog'](None)
                    cat = cat if isinstance(cat, dict) else None
                except Exception:  # noqa: BLE001 - same fallback as auto_judge
                    cat = None

                def current():
                    return task_parallel.snapshot_hash(core['live_snapshot'](db, cat))
            return parallel_judge.work_once(db, transaction, current, adapters, now,
                                            lambda: int(time.time()), holder='reconcile')
        except Exception as exc:  # noqa: BLE001 - left for the next round (lease expiry marks it failed)
            sys.stderr.write('reconcile: auto_judge skipped (' + type(exc).__name__ + ')\n')
            return None
        finally:
            if own and db is not None:
                db.close()

    def drain(self, timeout=None):
        """Wait for the running job, at most `timeout` seconds (default: its own bound). Returns its result."""
        with self.lock:
            thread, deadline = self.thread, self.deadline
        if thread is None:
            return None
        limit = max(0.0, deadline - time.monotonic()) if timeout is None else timeout
        thread.join(limit)  # never under the lock
        if thread.is_alive():
            return None
        with self.lock:
            return self.result if self.thread is thread else None

    def abandon(self):
        """Tell the running job (if any) to open no further transaction, and wait for the one it may already be
        in (at most one write-back): once this returns no transaction of it is open, though the thread may still
        be running its adapter or closing its own read connection. Used before the database it opened is removed.
        Lock order: self.lock is released before the job's gate is taken; the job never takes self.lock while
        holding its gate. Call it holding no other lock the job could need."""
        with self.lock:
            cancel, gate = self.cancel, self.gate
        if cancel is not None:
            cancel.set()
        if gate is not None:
            with gate:  # the job's cancel check runs under it, so every later transaction raises Abandoned
                pass


class Abandoned(Exception):
    pass


WORKER = Worker()


def drain(timeout=None):
    return WORKER.drain(timeout)


def abandon():
    WORKER.abandon()


def main(argv=None):
    p = argparse.ArgumentParser(prog='reconcile', description=__doc__)
    p.add_argument('--db', default=core['DEFAULT_DB'])
    p.add_argument('--watch', type=Path, default=core['WATCH'])
    p.add_argument('--sources', action='store_true')
    a = p.parse_args(argv)
    try:
        reconcile(core['connect'](a.db), a.watch, int(time.time()), a.sources)
        drain()  # one-shot run: let the background judgment finish (bounded) before exiting
    except (OSError, sqlite3.Error, ValueError, KeyError) as exc:
        sys.exit('reconcile: '+type(exc).__name__+' (check database and input files)')


if __name__ == '__main__':
    main()
