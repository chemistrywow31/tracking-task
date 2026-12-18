"""SQLite handles for the UI process, where reads and writes share one process.

Why readers are not opened with ``mode=ro``: a ``mode=ro`` handle keeps a read-only file descriptor. While
such a handle holds its shared lock, a writer in the *same process* cannot take the reserved lock on the
platform SQLite this UI runs on: ``BEGIN IMMEDIATE`` (or the first write of a deferred transaction) fails
at once with SQLITE_IOERR_LOCK ("disk I/O error") instead of waiting. Every GET that overlapped a POST
turned that POST into a 500. A reader in another process does not have this effect, and neither does a
reader whose descriptor is read-write.

So a reader opens the file read-write and switches the connection to ``query_only``, which makes SQLite
refuse every write on it with SQLITE_READONLY (the same error a ``mode=ro`` handle gives).
"""
from pathlib import Path
import sqlite3

SQLITE_IOERR_LOCK = 3850


def reader(path, timeout=.25, **kwargs):
    """A connection that cannot write and is safe beside writers in this process.

    Falls back to ``mode=ro`` only when the file cannot be opened read-write (read-only file or directory);
    no writer in this process can hold it open then, so the collision above cannot happen.
    """
    uri = Path(path).resolve().as_uri()
    try:
        db = sqlite3.connect(uri + '?mode=rw', uri=True, timeout=timeout, **kwargs)
    except sqlite3.OperationalError:
        return sqlite3.connect(uri + '?mode=ro', uri=True, timeout=timeout, **kwargs)
    try:
        db.execute('PRAGMA query_only=ON')
        if db.execute('PRAGMA query_only').fetchone()[0] != 1:
            raise sqlite3.OperationalError('query_only is not available')
    except BaseException:
        db.close()
        raise
    return db


def busy(exc):
    """True for lock contention that a retry can clear: SQLITE_BUSY / SQLITE_LOCKED (primary code 5 or 6, or
    the message where the code is unavailable) and SQLITE_IOERR_LOCK, the lock collision described above."""
    code = getattr(exc, 'sqlite_errorcode', 0) or 0
    return code & 255 in (5, 6) or code == SQLITE_IOERR_LOCK or 'locked' in str(exc)
