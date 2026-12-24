"""Live-update core for the UI, independent of the HTTP handler.

One background watcher per database polls a cheap content revision at most once per tick and
notifies waiting streams only when it changes. Streams write Server-Sent Events to any file-like
object, send heartbeats, end after a bounded lifetime, and leave within one tick once the shared
stop event is set. A limiter caps concurrent streams; callers answer the overflow with 503.
"""
import hashlib
import json
from pathlib import Path
import sqlite3
import threading
import time

from ..model_config_store import get_model_config_signature
from . import dbconn, office, pipelines, sense

BIND_HOST = '127.0.0.1'
ASSET_SUFFIXES = frozenset({
    '.html', '.js', '.css', '.svg', '.woff2',
    '.png', '.webp', '.ogg', '.mp3', '.wav', '.json',
})
MAX_STREAMS = 16
TICK = 0.25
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


def table_names(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}


def data_rev(db, tables=None):
    """Content revision of everything the dashboard and lists show.

    Built only from table contents, so two connections (or processes) agree on the value; it changes
    on any task, draft, card, milestone, dependency, event, project, group or metrics write, and when an
    agent session starts, stops or moves to another task. A heartbeat alone (a session that is still alive
    reporting in) does not move it: that is sense_rev(), so a heartbeat never makes a page refetch its tasks.
    """
    if tables is None:
        tables = table_names(db)
    subs = [
        "(SELECT count(*) c0, coalesce(sum(rev),0) c1, coalesce(sum(ui_rev),0) c2, coalesce(max(last_at),0) c3, "
        "coalesce(sum(check_at),0) c4, coalesce(sum(paused),0) c5, coalesce(sum(term_idle),0) c6, "
        "coalesce(sum(runner='idle'),0) c7, coalesce(sum(runner='active'),0) c8, "
        "coalesce(sum(length(coalesce(handoff_ref,''))),0) c9 FROM task)",
        "(SELECT count(*) d0, coalesce(sum(draft_rev),0) d1, coalesce(max(updated_at),0) d2 FROM task_draft)",
        "(SELECT count(*) k0, coalesce(sum(rev),0) k1, coalesce(sum(status='open'),0) k2 FROM card)",
        "(SELECT count(*) m0, coalesce(max(at),0) m1 FROM milestone)",
        "(SELECT count(*) p0 FROM dep)",
        "(SELECT coalesce(max(rowid),0) e0 FROM event)",
    ]
    if 'project' in tables:
        subs.append('(SELECT count(*) pr0, coalesce(max(updated_at),0) pr1, coalesce(sum(archived),0) pr2 FROM project)')
    if 'spec_delivery' in tables and gates_supported(db):
        subs.append("(SELECT count(*) s0, coalesce(sum(status='gated'),0) s1 FROM spec_delivery)")
    if 'req_group' in tables:
        subs.append('(SELECT count(*) g0, coalesce(sum(rev),0) g1, coalesce(max(updated_at),0) g2 FROM req_group)')
    if 'req_group_task' in tables:
        subs.append('(SELECT count(*) gt0, coalesce(max(updated_at),0) gt1 FROM req_group_task)')
    if 'task_metrics' in tables:
        subs.append('(SELECT count(*) tm0, coalesce(max(updated_at),0) tm1 FROM task_metrics)')
    if 'harness_session' in tables:
        # Which sessions exist, which are active and which task each active one works on: all the task views
        # read from this table. last_seen_at is the heartbeat and belongs to sense_rev().
        subs.append("(SELECT count(*) hs0, coalesce(sum(hs.state='active'),0) hs2, "
                    "coalesce(sum(CASE WHEN hs.state='active' THEN hs.rowid*t.rowid END),0) hs3 "
                    "FROM harness_session hs LEFT JOIN task t ON t.id=hs.task_id)")
    parts = db.execute('SELECT * FROM ' + ', '.join(subs)).fetchone()
    return ':'.join(str(p) for p in parts)


def sense_rev(db, tables=None):
    """Liveness revision: moves on every agent heartbeat (harness_session.last_seen_at, a hook_delivery row),
    when a session parks on its owner or leaves that wait (the owner_wait.* rows), and on nothing else.
    '' when neither table exists. /api/sense and the list of what waits on the owner depend on it."""
    if tables is None:
        tables = table_names(db)
    subs = []
    if 'harness_session' in tables:
        subs.append('(SELECT coalesce(max(last_seen_at),0) hs1, coalesce(sum(last_seen_at),0) hs4 FROM harness_session)')
    if 'hook_delivery' in tables:
        subs.append("(SELECT count(*) hd0, coalesce(max(seen_at),0) hd1, coalesce(max(rowid),0) hd2, "
                    "coalesce(sum(canonical_event LIKE 'owner_wait.%'),0) hd3 FROM hook_delivery)")
    if not subs:
        return ''
    parts = db.execute('SELECT * FROM ' + ', '.join(subs)).fetchone()
    return ':'.join(str(p) for p in parts)


def read_only(path):
    return dbconn.reader(path, check_same_thread=False)


def compute_asset_ver(static_dir):
    """Deterministic 12-hex SHA-256 fingerprint of static UI assets sorted by relative path."""
    if not static_dir:
        return '0'
    root = Path(static_dir)
    if not root.is_dir():
        return '0'
    files = sorted(
        (p.relative_to(root).as_posix(), p)
        for p in root.rglob('*')
        if p.is_file() and p.suffix.lower() in ASSET_SUFFIXES
    )
    if not files:
        return '0'
    digest = hashlib.sha256()
    for rel, path in files:
        digest.update(rel.encode('utf-8'))
        digest.update(b'\0')
        digest.update(path.read_bytes())
        digest.update(b'\0')
    return digest.hexdigest()[:12]


def since(path, rev, asset_ver=None):
    """Short-polling fallback: has the revision moved past ``rev``?"""
    db = read_only(path)
    try:
        current = data_rev(db)
    finally:
        db.close()
    out = dict(changed=current != rev, rev=current)
    if asset_ver is not None:
        out['asset_ver'] = asset_ver
    return out


class Watcher:
    """Single background revision detector for one database file."""

    def __init__(self, path, stop_event=None, tick=TICK, clock=time.time, hub_db=None, asset_ver=None,
                 pipelines_path=None, office_prefs_path=None, config_dir=None):
        self.path = path
        self.hub_db = hub_db
        self.pipelines_path = pipelines_path
        self.office_prefs_path = office_prefs_path
        self.config_dir = config_dir
        self.asset_ver = asset_ver
        self.stop_event = stop_event or threading.Event()
        self.tick = tick
        self.clock = clock
        self.cond = threading.Condition()
        self.rev = None
        self.sense_rev = None
        self.error = None
        self.checks = 0
        self._ready = threading.Event()
        self._wake = threading.Event()
        self._thread = threading.Thread(target=self._run, name='tt-ui-rev-watcher', daemon=True)

    def start(self):
        self._thread.start()
        self._ready.wait(5)
        return self

    def _run(self):
        db = None
        seen = None
        task_rev = None
        live_rev = ''
        hub_sig = None
        hub_rev = ''
        pipe_sig = None
        pipe_rev = ''
        model_sig = None
        office_sig = None
        office_rev = ''
        try:
            while not self.stop_event.is_set():
                self._wake.clear()
                try:
                    if db is None:
                        db = read_only(self.path)
                        seen = None
                    version = db.execute('PRAGMA data_version').fetchone()[0]
                    # data_version is per connection: it moves when another connection commits.
                    task_changed = version != seen or task_rev is None
                    if task_changed:
                        seen = version
                        tables = table_names(db)
                        task_rev = data_rev(db, tables)
                        live_rev = sense_rev(db, tables)
                        self.checks += 1
                    hub_changed = False
                    if self.hub_db is not None:
                        sig = sense.hub_stat_sig(self.hub_db)
                        if sig != hub_sig:
                            hub_sig = sig
                            new_hub_rev = sense.hub_content_rev(self.hub_db) if sig is not None else ''
                            if new_hub_rev != hub_rev:
                                hub_rev = new_hub_rev
                                hub_changed = True
                    pipe_changed = False
                    if self.pipelines_path is not None:
                        psig = pipelines.pipelines_stat_sig(self.pipelines_path)
                        if psig != pipe_sig:
                            pipe_sig = psig
                            new_pipe_rev = psig or ''
                            if new_pipe_rev != pipe_rev:
                                pipe_rev = new_pipe_rev
                                pipe_changed = True
                    office_changed = False
                    if self.office_prefs_path is not None:
                        osig = office.prefs_stat_sig(self.office_prefs_path)
                        if osig != office_sig:
                            office_sig = osig
                            new_office_rev = osig or ''
                            if new_office_rev != office_rev:
                                office_rev = new_office_rev
                                office_changed = True
                    signature = get_model_config_signature(self.config_dir)
                    if task_changed or hub_changed or pipe_changed or office_changed or signature != model_sig:
                        model_sig = signature
                        combined = task_rev
                        if model_sig != '-|-':
                            combined = f'{combined}|models:{model_sig}'
                        if hub_rev:
                            combined = f'{combined}|sense:{hub_rev}'
                        if pipe_rev:
                            combined = f'{combined}|pipe:{pipe_rev}'
                        if office_rev:
                            combined = f'{combined}|office:{office_rev}'
                        with self.cond:
                            self.error = None
                            if combined != self.rev or live_rev != self.sense_rev:
                                self.rev = combined
                                self.sense_rev = live_rev
                                self.cond.notify_all()
                except sqlite3.Error as exc:
                    self.error = type(exc).__name__
                    if db is not None:
                        db.close()
                        db = None
                self._ready.set()
                deadline = time.monotonic() + self.tick
                while not self.stop_event.is_set():
                    if self._wake.is_set():
                        break
                    left = deadline - time.monotonic()
                    if left <= 0:
                        break
                    self._wake.wait(min(left, 0.25))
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

    def snapshot(self):
        """(content revision, liveness revision) as one consistent pair."""
        with self.cond:
            return self.rev, self.sense_rev

    def wait_any(self, rev, sense, timeout):
        """Like wait(), but also returns when only the liveness revision moved. Returns the current pair."""
        deadline = time.monotonic() + timeout
        with self.cond:
            while self.rev == rev and self.sense_rev == sense and not self.stop_event.is_set():
                left = deadline - time.monotonic()
                if left <= 0:
                    break
                self.cond.wait(left)
            return self.rev, self.sense_rev

    def poke(self):
        """Interrupt the watcher's tick sleep so writes propagate over SSE immediately."""
        self._wake.set()

    def wake(self):
        with self.cond:
            self.cond.notify_all()

    def stop(self, timeout=2.0):
        self.stop_event.set()
        self.poke()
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
           retry_ms=RETRY_MS, clock=time.monotonic, now=time.time, asset_ver=None):
    """Write one SSE session to ``wfile``. Returns why it ended: stop, lifetime or disconnect.

    Two event types report changes. ``changed`` means the content revision moved: the page refetches its
    view. ``sense`` means only agent heartbeats arrived: the page refetches /api/sense and nothing else.
    When both moved in the same tick one ``changed`` is sent, since that refetch covers the liveness too.
    """
    stop_event = stop_event or watcher.stop_event

    def send(chunk):
        wfile.write(chunk)
        wfile.flush()

    def payload(rev_val):
        out = dict(rev=rev_val, ts=int(now()))
        ver = asset_ver if asset_ver is not None else getattr(watcher, 'asset_ver', None)
        if ver is not None:
            out['asset_ver'] = ver
        return out

    try:
        rev, live = watcher.snapshot()
        send(f'retry: {retry_ms}\n'.encode() + message('hello', payload(rev)))
        started = last = clock()
        while True:
            if stop_event.is_set():
                return 'stop'
            if clock() - started >= lifetime:
                send(message('reconnect', {}))
                return 'lifetime'
            fresh, fresh_live = watcher.wait_any(rev, live, min(tick, max(0.0, lifetime - (clock() - started))))
            if stop_event.is_set():
                return 'stop'
            if fresh != rev and fresh is not None:
                rev, live = fresh, fresh_live
                send(message('changed', payload(rev)))
                last = clock()
            elif fresh_live != live:
                live = fresh_live
                send(message('sense', dict(payload(rev), sense_rev=live)))
                last = clock()
            elif clock() - last >= heartbeat:
                send(b': keepalive\n\n')
                last = clock()
    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError, ValueError):
        return 'disconnect'


class Hub:
    """Watcher, limiter and shared stop event for one database; server code delegates to serve()."""

    def __init__(self, path, stop_event=None, limit=MAX_STREAMS, tick=TICK, heartbeat=HEARTBEAT,
                 lifetime=LIFETIME, hub_db=None, asset_ver=None, pipelines_path=None,
                 office_prefs_path=None, config_dir=None):
        self.stop_event = stop_event or threading.Event()
        self.watcher = Watcher(path, self.stop_event, tick=tick, hub_db=hub_db,
                               asset_ver=asset_ver, pipelines_path=pipelines_path,
                               office_prefs_path=office_prefs_path, config_dir=config_dir)
        self.limiter = Limiter(limit)
        self.tick, self.heartbeat, self.lifetime = tick, heartbeat, lifetime

    @property
    def asset_ver(self):
        return self.watcher.asset_ver

    @asset_ver.setter
    def asset_ver(self, value):
        self.watcher.asset_ver = value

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
        ver = self.asset_ver
        current = self.watcher.current()
        if current is None:
            return since(self.watcher.path, rev, asset_ver=ver)
        out = dict(changed=current != rev, rev=current)
        if ver is not None:
            out['asset_ver'] = ver
        return out

    def poke(self):
        """Interrupt the background watcher immediately after a local write."""
        self.watcher.poke()

    def stop(self, timeout=2.0):
        self.watcher.stop(timeout)
