"""Cross-platform shims (stdlib only). POSIX behaviour is unchanged: every helper delegates to the native call.

Windows lacks fcntl, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY and os.fchmod; callers import the safe stand-ins from here.
Only import/lock compatibility lives here; it never relaxes a security check (callers keep their fstat/ownership checks).
"""
import os
import time

try:
    import fcntl
except ImportError:  # Windows
    fcntl = None
    import msvcrt

O_NOFOLLOW = getattr(os, 'O_NOFOLLOW', 0)
O_NONBLOCK = getattr(os, 'O_NONBLOCK', 0)
O_DIRECTORY = getattr(os, 'O_DIRECTORY', 0)
HAS_FCHMOD = hasattr(os, 'fchmod')


def fchmod(fd, mode):
    """os.fchmod where available; a no-op on Windows (no POSIX permission bits to set)."""
    if HAS_FCHMOD:
        os.fchmod(fd, mode)


def _fd(target):
    return target if isinstance(target, int) else target.fileno()


def flock(target, nonblock=False):
    """Exclusive advisory lock on an fd or file object. Raises BlockingIOError when nonblock and already held."""
    fd = _fd(target)
    if fcntl is not None:
        fcntl.flock(fd, fcntl.LOCK_EX | (fcntl.LOCK_NB if nonblock else 0))
        return
    pos = os.lseek(fd, 0, os.SEEK_CUR)
    os.lseek(fd, 0, os.SEEK_SET)
    try:
        while True:
            try:
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                return
            except OSError as exc:
                if nonblock:
                    raise BlockingIOError(*exc.args) from exc
                time.sleep(0.05)
    finally:
        os.lseek(fd, pos, os.SEEK_SET)


def funlock(target):
    fd = _fd(target)
    if fcntl is not None:
        fcntl.flock(fd, fcntl.LOCK_UN)
        return
    pos = os.lseek(fd, 0, os.SEEK_CUR)
    os.lseek(fd, 0, os.SEEK_SET)
    try:
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
    finally:
        os.lseek(fd, pos, os.SEEK_SET)
