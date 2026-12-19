"""Durable notification_outbox manager and offline-safe notifier sinks.

Features:
  - Priority ordering (P0 > P1 > P2) with idempotent enqueue (UNIQUE idempotency_key).
  - Exponential backoff retry and dead-letter transition after max_attempts.
  - Strict separation of SQLite transactions and external delivery I/O (zero I/O inside BEGIN IMMEDIATE).
  - Offline-callable by default (memory, SSE signal, O_NOFOLLOW 0600 file_inbox drop, optional loopback webhook).
  - Full secret scanning via store.scan() on enqueue and strict log scrubbing on delivery errors.
"""
from __future__ import annotations

from tt import compat
from contextlib import contextmanager
import errno
import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import sqlite3
import stat
import tempfile
import time
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Protocol, Sequence, Tuple, runtime_checkable
from urllib.parse import urlsplit

from .. import migrate, paths
from . import spi

PRIORITIES = ('P0', 'P1', 'P2')
STATES = ('pending', 'sending', 'sent', 'acked', 'dead_letter', 'obsolete')
DEFAULT_MAX_ATTEMPTS = 5
DEFAULT_BASE_BACKOFF_SEC = 30
MAX_BACKOFF_SEC = 3600
MAX_PAYLOAD_BYTES = 16384


def _now(now: Optional[int]) -> int:
    return int(time.time()) if now is None else int(now)


def _has_outbox(db: sqlite3.Connection) -> bool:
    return db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='notification_outbox'").fetchone() is not None


def _require_outbox(db: sqlite3.Connection) -> None:
    if not migrate.ai_native_supported(db) or not _has_outbox(db):
        raise spi.SpiError(
            'ai_native_unavailable',
            'notification_outbox requires migration 005 (track migrate --ai-native).',
            exit_code=4,
            http_status=409,
        )


@contextmanager
def _tx(db: sqlite3.Connection):
    if db.in_transaction:
        yield
        return
    db.execute('BEGIN IMMEDIATE')
    try:
        yield
        db.commit()
    except BaseException:
        if db.in_transaction:
            db.rollback()
        raise


def backoff_seconds(attempts: int, *, base: int = DEFAULT_BASE_BACKOFF_SEC, cap: int = MAX_BACKOFF_SEC) -> int:
    """Exponential backoff: base * 2**(attempts - 1), capped at cap."""
    step = max(1, int(attempts))
    return min(int(cap), int(base) * (2 ** (step - 1)))


def enqueue_notification(
    db: sqlite3.Connection,
    *,
    idempotency_key: str,
    kind: str,
    payload: Mapping[str, Any],
    priority: str = 'P1',
    task_id: Optional[str] = None,
    run_id: Optional[str] = None,
    packet_id: Optional[str] = None,
    now: Optional[int] = None,
) -> Tuple[str, bool]:
    """Idempotently enqueue a notification_outbox entry. Returns (notification_id, inserted)."""
    _require_outbox(db)
    ts = _now(now)
    idem = spi.check_text(idempotency_key, 128, 'idempotency_key')
    kind_clean = spi.check_text(kind, 64, 'kind')
    if priority not in PRIORITIES:
        raise spi.SpiError('invalid_input', 'priority must be P0, P1 or P2.', detail=dict(field='priority'))
    if not isinstance(payload, Mapping):
        raise spi.SpiError('invalid_input', 'payload must be an object.', detail=dict(field='payload'))
    tid = spi.check_identifier(task_id, 'task_id', spi.IDENTIFIER) if task_id is not None else None
    rid = spi.check_identifier(run_id, 'run_id', spi.RUN_ID_RE) if run_id is not None else None
    pid = spi.check_identifier(packet_id, 'packet_id', spi.IDENTIFIER) if packet_id is not None else None

    payload_dict = dict(payload)
    spi.scan_object_recursive(payload_dict, 'outbox.payload')
    payload_json = spi.canonical_json(payload_dict)
    raw_len = len(payload_json.encode('utf-8'))
    if not (2 <= raw_len <= MAX_PAYLOAD_BYTES):
        raise spi.SpiError('input_too_large', f'outbox payload exceeds {MAX_PAYLOAD_BYTES} bytes.', http_status=413)
    if spi.has_sensitive_data(payload_json):
        raise spi.SpiError('sensitive_input', 'outbox payload contains sensitive data.', http_status=422)

    outbox_id = 'ntf_' + spi.sha256_hex(idem)[:16]
    with _tx(db):
        cur = db.execute(
            'INSERT OR IGNORE INTO notification_outbox('
            'id,idempotency_key,task_id,run_id,packet_id,priority,kind,payload_json,state,'
            'attempts,next_attempt_at,last_error,created_at,sent_at)'
            " VALUES (?,?,?,?,?,?,?,?,'pending',0,?,NULL,?,NULL)",
            (outbox_id, idem, tid, rid, pid, priority, kind_clean, payload_json, ts, ts),
        )
        if cur.rowcount == 1:
            return outbox_id, True
        row = db.execute('SELECT id FROM notification_outbox WHERE idempotency_key=?', (idem,)).fetchone()
        return (row[0] if row else outbox_id), False


# ---------------------------------------------------------------- Offline-Safe Notifier Sinks

@runtime_checkable
class NotifierSink(Protocol):
    sink_id: str

    def deliver(self, item: dict) -> None: ...


class MemoryNotifier:
    """In-memory offline notifier sink (for tests and local in-process subscribers)."""

    def __init__(self, sink_id: str = 'memory', *, callback: Optional[Callable[[dict], None]] = None):
        self.sink_id = sink_id
        self.delivered: List[dict] = []
        self._callback = callback

    def deliver(self, item: dict) -> None:
        if self._callback is not None:
            self._callback(item)
        self.delivered.append(dict(item))


class SseSignalNotifier:
    """Offline local SSE marker: UI Events Watcher observes SQLite revision changes directly."""

    def __init__(self, sink_id: str = 'sse'):
        self.sink_id = sink_id

    def deliver(self, item: dict) -> None:
        return None


class FileInboxNotifier:
    """Offline atomic file drop sink (0700 dir, O_NOFOLLOW dir check, 0600 temp + os.replace)."""

    def __init__(self, drop_dir: Any, sink_id: str = 'file_inbox'):
        self.sink_id = sink_id
        self.drop_dir = Path(drop_dir).expanduser()

    def _ensure_safe_dir(self) -> Path:
        target = self.drop_dir
        if not target.is_absolute():
            raise spi.SpiError('invalid_input', 'Notifier drop_dir must be an absolute path.')
        target.mkdir(mode=0o700, parents=True, exist_ok=True)
        dir_flags = os.O_RDONLY | compat.O_NOFOLLOW | compat.O_DIRECTORY
        try:
            fd = os.open(str(target), dir_flags)
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                raise spi.SpiError('unsafe_path', 'Notifier drop_dir cannot be a symlink.') from None
            raise spi.SpiError('io_error', 'Unable to open notifier drop_dir.', exit_code=3) from None
        try:
            info = os.fstat(fd)
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
                raise spi.SpiError('unsafe_path', 'Notifier drop_dir ownership or type is invalid.')
            if info.st_mode & 0o077:
                compat.fchmod(fd, 0o700)
        finally:
            os.close(fd)
        return target

    def deliver(self, item: dict) -> None:
        folder = self._ensure_safe_dir()
        nid = spi.check_identifier(item['id'], 'notification.id', spi.IDENTIFIER)
        prio = item['priority'] if item.get('priority') in PRIORITIES else 'P1'
        body = spi.canonical_json(item).encode('utf-8')
        fd, tmp = tempfile.mkstemp(prefix='.ntf-', suffix='.tmp', dir=str(folder))
        try:
            compat.fchmod(fd, 0o600)
            with os.fdopen(fd, 'wb') as stream:
                stream.write(body)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp, folder / f'{prio}-{nid}.json')
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise


class LoopbackWebhookNotifier:
    """Loopback-only HMAC-SHA256 webhook sink (offline/loopback safe; never logs secrets)."""

    def __init__(self, url: str, secret: bytes, *, sink_id: str = 'webhook', timeout: int = 10,
                 allow_https: bool = False):
        self.sink_id = sink_id
        self._timeout = timeout
        self._secret = bytes(secret)
        parsed = urlsplit(url)
        allowed = (parsed.scheme == 'http' and parsed.hostname == '127.0.0.1') or (
            allow_https and parsed.scheme == 'https' and bool(parsed.hostname)
        )
        if not allowed or parsed.username or parsed.password or parsed.fragment:
            raise spi.SpiError('unsafe_destination', 'Webhook notifier only allows loopback http://127.0.0.1 by default.')
        self._url = parsed

    def deliver(self, item: dict) -> None:
        body = spi.canonical_json(item).encode('utf-8')
        sig = hmac.new(self._secret, body, hashlib.sha256).hexdigest()
        cls = http.client.HTTPSConnection if self._url.scheme == 'https' else http.client.HTTPConnection
        conn = cls(self._url.hostname, self._url.port, timeout=self._timeout)
        try:
            target = (self._url.path or '/') + ('?' + self._url.query if self._url.query else '')
            conn.request('POST', target, body, {
                'Content-Type': 'application/json',
                paths.signature_header: 'sha256=' + sig,
            })
            resp = conn.getresponse()
            resp.read(4096)
            if not (200 <= resp.status < 300):
                raise RuntimeError(f'webhook_http_{resp.status}')
        finally:
            conn.close()


def offline_sinks_from_config(config: Optional[Mapping[str, Any]] = None, *,
                              drop_dir: Optional[Any] = None) -> List[NotifierSink]:
    """Construct offline-safe sinks from declarative config (never makes external network calls)."""
    sinks: List[NotifierSink] = []
    if drop_dir is not None:
        sinks.append(FileInboxNotifier(drop_dir, sink_id='cli_drop'))
        return sinks
    entries = (config or {}).get('notifiers') or []
    for entry in entries:
        if not isinstance(entry, Mapping) or not entry.get('enabled'):
            continue
        kind = entry.get('kind')
        nid = str(entry.get('id') or kind)
        if kind == 'sse_broadcast':
            sinks.append(SseSignalNotifier(sink_id=nid))
        elif kind == 'file_inbox' and entry.get('dir'):
            sinks.append(FileInboxNotifier(entry['dir'], sink_id=nid))
    if not sinks:
        sinks.append(SseSignalNotifier())
    return sinks


# ---------------------------------------------------------------- Outbox Inspection & Dispatcher

def _row_to_item(row: sqlite3.Row) -> dict:
    try:
        payload = json.loads(row['payload_json'])
    except ValueError:
        payload = {}
    return dict(
        id=row['id'],
        idempotency_key=row['idempotency_key'],
        task_id=row['task_id'],
        run_id=row['run_id'],
        packet_id=row['packet_id'],
        priority=row['priority'],
        kind=row['kind'],
        payload=payload,
        state=row['state'],
        attempts=row['attempts'],
        next_attempt_at=row['next_attempt_at'],
        last_error=row['last_error'],
        created_at=row['created_at'],
        sent_at=row['sent_at'],
    )


def list_outbox(
    db: sqlite3.Connection,
    *,
    state: Optional[str] = None,
    priority: Optional[str] = None,
    task_id: Optional[str] = None,
    limit: int = 50,
) -> List[dict]:
    _require_outbox(db)
    if type(limit) is not int or not (1 <= limit <= 200):
        raise spi.SpiError('invalid_input', 'limit must be 1..200.')
    clauses, args = [], []
    if state is not None:
        if state not in STATES:
            raise spi.SpiError('invalid_input', 'Unsupported outbox state.', detail=dict(field='state'))
        clauses.append('state=?')
        args.append(state)
    if priority is not None:
        if priority not in PRIORITIES:
            raise spi.SpiError('invalid_input', 'priority must be P0, P1 or P2.', detail=dict(field='priority'))
        clauses.append('priority=?')
        args.append(priority)
    if task_id is not None:
        clauses.append('task_id=?')
        args.append(spi.check_identifier(task_id, 'task_id', spi.IDENTIFIER))
    where = (' WHERE ' + ' AND '.join(clauses)) if clauses else ''
    args.append(limit)
    rows = db.execute(
        f'SELECT * FROM notification_outbox{where}'
        ' ORDER BY priority ASC, next_attempt_at ASC, created_at ASC, id ASC LIMIT ?',
        args,
    ).fetchall()
    return [_row_to_item(r) for r in rows]


def dispatch_due(
    db: sqlite3.Connection,
    *,
    sinks: Optional[Sequence[NotifierSink]] = None,
    now: Optional[int] = None,
    limit: int = 20,
    max_attempts: int = DEFAULT_MAX_ATTEMPTS,
    base_backoff: int = DEFAULT_BASE_BACKOFF_SEC,
    dry_run: bool = False,
) -> dict:
    """Deliver due pending notifications ordered by priority (P0 -> P1 -> P2) outside BEGIN IMMEDIATE."""
    _require_outbox(db)
    ts = _now(now)
    if type(limit) is not int or not (1 <= limit <= 200):
        raise spi.SpiError('invalid_input', 'limit must be 1..200.')
    if type(max_attempts) is not int or not (1 <= max_attempts <= 20):
        raise spi.SpiError('invalid_input', 'max_attempts must be 1..20.')
    if type(base_backoff) is not int or not (1 <= base_backoff <= MAX_BACKOFF_SEC):
        raise spi.SpiError('invalid_input', 'base_backoff must be 1..3600.')
    if db.in_transaction:
        raise RuntimeError('dispatch_due must run outside an open SQLite transaction')

    if dry_run:
        db.execute('BEGIN')
        try:
            rows = db.execute(
                "SELECT * FROM notification_outbox WHERE state='pending' AND next_attempt_at<=?"
                ' ORDER BY priority ASC, next_attempt_at ASC, created_at ASC, id ASC LIMIT ?',
                (ts, limit),
            ).fetchall()
            items = [_row_to_item(r) for r in rows]
        finally:
            db.rollback()
        return dict(ok=True, dry_run=True, due=len(items), sent=0, retried=0, dead_letter=0, items=items)

    active_sinks = list(sinks) if sinks is not None else [SseSignalNotifier()]

    # Phase 1: short BEGIN IMMEDIATE to claim due rows as 'sending'.
    claimed: List[dict] = []
    with _tx(db):
        rows = db.execute(
            "SELECT * FROM notification_outbox WHERE state='pending' AND next_attempt_at<=?"
            ' ORDER BY priority ASC, next_attempt_at ASC, created_at ASC, id ASC LIMIT ?',
            (ts, limit),
        ).fetchall()
        for row in rows:
            if db.execute(
                "UPDATE notification_outbox SET state='sending' WHERE id=? AND state='pending'",
                (row['id'],),
            ).rowcount == 1:
                claimed.append(_row_to_item(row))

    # Phase 2: deliver strictly outside any SQLite transaction.
    outcomes: List[Tuple[dict, Optional[str]]] = []
    for item in claimed:
        err: Optional[str] = None
        for sink in active_sinks:
            try:
                sink.deliver(item)
            except Exception as exc:
                safe = spi.scrub_log_text(f'{sink.sink_id}: {type(exc).__name__}: {exc}', limit=512)
                err = 'delivery_error_redacted' if spi.has_sensitive_data(safe) else safe
                break
        outcomes.append((item, err))

    # Phase 3: record results, exponential backoff, or dead-letter transition.
    sent_n = retried_n = dead_n = 0
    results = []
    with _tx(db):
        for item, err in outcomes:
            new_attempts = int(item['attempts']) + 1
            if err is None:
                db.execute(
                    "UPDATE notification_outbox SET state='sent',attempts=?,sent_at=?,last_error=NULL"
                    " WHERE id=? AND state='sending'",
                    (new_attempts, ts, item['id']),
                )
                sent_n += 1
                results.append(dict(id=item['id'], priority=item['priority'], kind=item['kind'],
                                    state='sent', attempts=new_attempts))
            elif new_attempts >= max_attempts:
                db.execute(
                    "UPDATE notification_outbox SET state='dead_letter',attempts=?,next_attempt_at=?,last_error=?"
                    " WHERE id=? AND state='sending'",
                    (new_attempts, ts, err, item['id']),
                )
                dead_n += 1
                results.append(dict(id=item['id'], priority=item['priority'], kind=item['kind'],
                                    state='dead_letter', attempts=new_attempts, last_error=err))
            else:
                delay = backoff_seconds(new_attempts, base=base_backoff)
                next_at = ts + delay
                db.execute(
                    "UPDATE notification_outbox SET state='pending',attempts=?,next_attempt_at=?,last_error=?"
                    " WHERE id=? AND state='sending'",
                    (new_attempts, next_at, err, item['id']),
                )
                retried_n += 1
                results.append(dict(id=item['id'], priority=item['priority'], kind=item['kind'],
                                    state='pending', attempts=new_attempts, next_attempt_at=next_at, last_error=err))

    return dict(
        ok=True,
        dry_run=False,
        due=len(claimed),
        sent=sent_n,
        retried=retried_n,
        dead_letter=dead_n,
        results=results,
    )


def ack_notification(db: sqlite3.Connection, notification_id: str) -> dict:
    _require_outbox(db)
    nid = spi.check_identifier(notification_id, 'notification_id', spi.IDENTIFIER)
    with _tx(db):
        row = db.execute('SELECT state FROM notification_outbox WHERE id=?', (nid,)).fetchone()
        if row is None:
            raise spi.SpiError('missing', f'Unknown notification: {nid}', http_status=404)
        if row['state'] not in ('pending', 'sent', 'acked'):
            raise spi.SpiError('state_invalid', f"Cannot ack notification in state '{row['state']}'.", http_status=409)
        if row['state'] != 'acked':
            db.execute("UPDATE notification_outbox SET state='acked' WHERE id=?", (nid,))
        fresh = db.execute('SELECT * FROM notification_outbox WHERE id=?', (nid,)).fetchone()
    return dict(ok=True, notification=_row_to_item(fresh))


def retry_dead_letter(db: sqlite3.Connection, notification_id: str, *, now: Optional[int] = None) -> dict:
    _require_outbox(db)
    ts = _now(now)
    nid = spi.check_identifier(notification_id, 'notification_id', spi.IDENTIFIER)
    with _tx(db):
        row = db.execute('SELECT state FROM notification_outbox WHERE id=?', (nid,)).fetchone()
        if row is None:
            raise spi.SpiError('missing', f'Unknown notification: {nid}', http_status=404)
        if row['state'] != 'dead_letter':
            raise spi.SpiError('state_invalid', 'Only dead_letter notifications can be retried.', http_status=409)
        db.execute(
            "UPDATE notification_outbox SET state='pending',attempts=0,next_attempt_at=?,last_error=NULL WHERE id=?",
            (ts, nid),
        )
        fresh = db.execute('SELECT * FROM notification_outbox WHERE id=?', (nid,)).fetchone()
    return dict(ok=True, notification=_row_to_item(fresh))
