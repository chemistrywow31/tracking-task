"""Live-update core for the UI, independent of the HTTP handler.

One background watcher per database polls a cheap content revision at most once per tick and
notifies waiting streams only when it changes. Streams write Server-Sent Events to any file-like
object, send heartbeats, end after a bounded lifetime, and leave within one tick once the shared
stop event is set. A limiter caps concurrent streams; callers answer the overflow with 503.
"""
import json
from pathlib import Path
import sqlite3
import threading
import time

BIND_HOST = '127.0.0.1'
MAX_STREAMS = 16
TICK = 1.0
HEARTBEAT = 15.0
LIFETIME = 300.0
RETRY_MS = 4000
CSP = "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
HEADERS = (('Content-Type', 'text/event-stream; charset=utf-8'), ('Cache-Control', 'no-store'),
           ('Connection', 'close'), ('X-Content-Type-Options', 'nosniff'), ('Content-Security-Policy', CSP))
TOO_MANY = dict(code='too_many_streams', message='即時更新的連線已滿，畫面會改成每 15 秒自動更新。', retry_after=5)


def _has(db, name):
    return db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", (name,)).fetchone() is not None


def gates_supported(db):
    """True only when ``spec_delivery`` exists with the ``task_id`` and ``status`` columns gates need.

    Any other shape counts as not installed: callers skip gate data instead of raising.
    """
    if not _has(db, 'spec_delivery'):
        return False
    cols = {r[0] for r in db.execute("SELECT name FROM pragma_table_info('spec_delivery')")}
    return {'task_id', 'status'} <= cols


def data_rev(db):
    """Content revision of everything the dashboard and lists show.

    Built only from table contents, so two connections (or processes) agree on the value; it changes
    on any task, draft, card, milestone, dependency, event or project write.
    """
    parts = []
    parts += db.execute("""SELECT count(*), coalesce(sum(rev),0), coalesce(sum(ui_rev),0), coalesce(max(last_at),0),
        coalesce(sum(check_at),0), coalesce(sum(paused),0), coalesce(sum(term_idle),0),
        coalesce(sum(runner='idle'),0) FROM task""").fetchone()
    parts += db.execute('SELECT count(*), coalesce(sum(draft_rev),0), coalesce(max(updated_at),0) FROM task_draft').fetchone()
    parts += db.execute("SELECT count(*), coalesce(sum(rev),0), coalesce(sum(status='open'),0) FROM card").fetchone()
    parts += db.execute('SELECT count(*), coalesce(max(at),0) FROM milestone').fetchone()
    parts += db.execute('SELECT count(*) FROM dep').fetchone()
    parts += db.execute('SELECT coalesce(max(rowid),0) FROM event').fetchone()
    if _has(db, 'project'):
        parts += db.execute('SELECT count(*), coalesce(max(updated_at),0), coalesce(sum(archived),0) FROM project').fetchone()
    if gates_supported(db):
        parts += db.execute("SELECT count(*), coalesce(sum(status='gated'),0) FROM spec_delivery").fetchone()
    return ':'.join(str(p) for p in parts)


def read_only(path):
    db = sqlite3.connect(Path(path).resolve().as_uri() + '?mode=ro', uri=True, timeout=.25,
                         check_same_thread=False)
    return db


def since(path, rev):
    """Short-polling fallback: has the revision moved past ``rev``?"""
    db = read_only(path)
    try:
        current = data_rev(db)
    finally:
        db.close()
    return dict(changed=current != rev, rev=current)


class Watcher:
    """Single background revision detector for one database file."""

    def __init__(self, path, stop_event=None, tick=TICK, clock=time.time):
        self.path = path
        self.stop_event = stop_event or threading.Event()
        self.tick = tick
        self.clock = clock
        self.cond = threading.Condition()
        self.rev = None
        self.error = None
        self.checks = 0
        self._ready = threading.Event()
        self._thread = threading.Thread(target=self._run, name='tt-ui-rev-watcher', daemon=True)

    def start(self):
        self._thread.start()
        self._ready.wait(5)
        return self

    def _run(self):
        db = None
        seen = None
        try:
            while not self.stop_event.is_set():
                try:
                    if db is None:
                        db = read_only(self.path)
                        seen = None
                    version = db.execute('PRAGMA data_version').fetchone()[0]
                    # data_version is per connection: it moves when another connection commits.
                    if version != seen or self.rev is None:
                        seen = version
                        rev = data_rev(db)
                        self.checks += 1
                        with self.cond:
                            self.error = None
                            if rev != self.rev:
                                self.rev = rev
                                self.cond.notify_all()
                except sqlite3.Error as exc:
                    self.error = type(exc).__name__
                    if db is not None:
                        db.close()
                        db = None
                self._ready.set()
                self.stop_event.wait(self.tick)
        finally:
            if db is not None:
                db.close()
            self._ready.set()
            with self.cond:
                self.cond.notify_all()

    def current(self):
        with self.cond:
            return self.rev

    def wait(self, rev, timeout):
        """Block until the revision differs from ``rev``, the stop event is set, or ``timeout`` passes."""
        deadline = time.monotonic() + timeout
        with self.cond:
            while self.rev == rev and not self.stop_event.is_set():
                left = deadline - time.monotonic()
                if left <= 0:
                    break
                self.cond.wait(left)
            return self.rev

    def wake(self):
        with self.cond:
            self.cond.notify_all()

    def stop(self, timeout=2.0):
        self.stop_event.set()
        self.wake()
        if self._thread.is_alive():
            self._thread.join(timeout)

    def alive(self):
        return self._thread.is_alive()


class Limiter:
    """At most ``limit`` concurrent streams; acquire() is False for the overflow request."""

    def __init__(self, limit=MAX_STREAMS):
        self.limit = limit
        self.active = 0
        self.lock = threading.Lock()

    def acquire(self):
        with self.lock:
            if self.active >= self.limit:
                return False
            self.active += 1
            return True

    def release(self):
        with self.lock:
            self.active = max(0, self.active - 1)


def message(event, data):
    return f'event: {event}\ndata: {json.dumps(data, ensure_ascii=False, separators=(",", ":"))}\n\n'.encode()


def stream(wfile, watcher, stop_event=None, heartbeat=HEARTBEAT, lifetime=LIFETIME, tick=TICK,
           retry_ms=RETRY_MS, clock=time.monotonic, now=time.time):
    """Write one SSE session to ``wfile``. Returns why it ended: stop, lifetime or disconnect."""
    stop_event = stop_event or watcher.stop_event

    def send(chunk):
        wfile.write(chunk)
        wfile.flush()

    try:
        rev = watcher.current()
        send(f'retry: {retry_ms}\n'.encode() + message('hello', dict(rev=rev, ts=int(now()))))
        started = last = clock()
        while True:
            if stop_event.is_set():
                return 'stop'
            if clock() - started >= lifetime:
                send(message('reconnect', {}))
                return 'lifetime'
            fresh = watcher.wait(rev, min(tick, max(0.0, lifetime - (clock() - started))))
            if stop_event.is_set():
                return 'stop'
            if fresh != rev and fresh is not None:
                rev = fresh
                send(message('changed', dict(rev=rev, ts=int(now()))))
                last = clock()
            elif clock() - last >= heartbeat:
                send(b': keepalive\n\n')
                last = clock()
    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError, ValueError):
        return 'disconnect'


class Hub:
    """Watcher, limiter and shared stop event for one database; server code delegates to serve()."""

    def __init__(self, path, stop_event=None, limit=MAX_STREAMS, tick=TICK, heartbeat=HEARTBEAT,
                 lifetime=LIFETIME):
        self.stop_event = stop_event or threading.Event()
        self.watcher = Watcher(path, self.stop_event, tick=tick)
        self.limiter = Limiter(limit)
        self.tick, self.heartbeat, self.lifetime = tick, heartbeat, lifetime

    def start(self):
        self.watcher.start()
        return self

    def admit(self):
        """True when a stream slot was taken; the caller must then call serve(), which releases it."""
        return self.limiter.acquire()

    def serve(self, wfile, begin=None):
        """Stream to ``wfile`` after ``begin()`` (which sends the status line and HEADERS); always frees the slot."""
        try:
            if begin is not None:
                begin()
            return stream(wfile, self.watcher, self.stop_event, heartbeat=self.heartbeat,
                          lifetime=self.lifetime, tick=self.tick)
        finally:
            self.limiter.release()

    def since(self, rev):
        current = self.watcher.current()
        if current is None:
            return since(self.watcher.path, rev)
        return dict(changed=current != rev, rev=current)

    def stop(self, timeout=2.0):
        self.watcher.stop(timeout)
