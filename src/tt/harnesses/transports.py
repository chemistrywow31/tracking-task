"""Hook transport abstractions: hook_cli (default), file_inbox, unix_socket, and loopback_http.

Security guarantees:
  - hook_cli: zero-daemon default, 64 KiB cap, O_NOFOLLOW for --file, strict JSON (no duplicate keys).
  - file_inbox: 256 KiB cap, filename allowlist, O_NOFOLLOW on directories & files (rejects symlinks).
  - unix_socket: 0600 socket permissions, same-UID peer credential check, 64 KiB cap.
  - loopback_http: strict 127.0.0.1:<port>, O_NOFOLLOW + exact 0600 bearer token file, constant-time
    comparison, zero secret echo in errors or logs.
"""
from __future__ import annotations

import errno
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import socket
import sqlite3
import stat
import struct
import sys
import tempfile
import threading
import time
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple

from . import hooks, registry as registry_mod, spi

DEFAULT_TRANSPORT = 'hook_cli'
TRANSPORTS = ('hook_cli', 'file_inbox', 'unix_socket', 'loopback_http')
MAX_HOOK_BYTES = hooks.MAX_HOOK_BYTES  # 64 KiB
MAX_INBOX_FILE_BYTES = 256 * 1024      # 256 KiB
MAX_TOKEN_FILE_BYTES = 4096
MIN_TOKEN_LEN = 16
MAX_TOKEN_LEN = 256

INBOX_FILENAME_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$')
TOKEN_VALUE_RE = re.compile(r'^[!-~]{16,256}$')


def parse_strict_json_bytes(raw: bytes, *, max_bytes: int = MAX_HOOK_BYTES) -> dict:
    return registry_mod.parse_strict_json(raw, max_bytes=max_bytes, code='invalid_json')


def read_regular_file_nofollow(path: Any, *, max_bytes: int, exact_mode: Optional[int] = None,
                               require_owner: bool = True, disallow_group_world_write: bool = False) -> bytes:
    """Open path with O_NOFOLLOW, verify regular file/uid/mode via fstat, and read up to max_bytes."""
    try:
        fd = os.open(str(path), os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
    except FileNotFoundError:
        raise spi.SpiError('file_missing', 'Input file does not exist.', exit_code=3, http_status=404) from None
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise spi.SpiError('symlink_rejected', 'Symlink file is not allowed.', exit_code=4, http_status=400) from None
        raise spi.SpiError('io_error', 'Unable to open file safely.', exit_code=3, http_status=400) from None
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise spi.SpiError('invalid_input', 'Path must be a regular file.', exit_code=4, http_status=400)
        if require_owner and info.st_uid != os.getuid():
            raise spi.SpiError('permission_denied', 'File must be owned by the current user.', exit_code=4, http_status=403)
        if exact_mode is not None and stat.S_IMODE(info.st_mode) != exact_mode:
            raise spi.SpiError('unsafe_permissions', f'File permissions must be {oct(exact_mode)}.', exit_code=4, http_status=503)
        if disallow_group_world_write and (info.st_mode & 0o022):
            raise spi.SpiError('unsafe_permissions', 'File must not be group/world writable.', exit_code=4, http_status=403)
        if info.st_size > max_bytes:
            raise spi.SpiError('input_too_large', f'File exceeds {max_bytes} bytes.', exit_code=4, http_status=413)
        raw = stream.read(max_bytes + 1)
    if len(raw) > max_bytes:
        raise spi.SpiError('input_too_large', f'File exceeds {max_bytes} bytes.', exit_code=4, http_status=413)
    return raw


# ---------------------------------------------------------------- 1. hook_cli (default zero-daemon)

class HookCliTransport:
    """Default zero-daemon inbound transport: reads JSON from stdin or --file (O_NOFOLLOW, <= 64 KiB)."""
    name = 'hook_cli'

    def read_payload(self, *, file_path: Optional[Any] = None, stdin_stream: Any = None) -> dict:
        if file_path is not None:
            raw = read_regular_file_nofollow(file_path, max_bytes=MAX_HOOK_BYTES)
            return parse_strict_json_bytes(raw, max_bytes=MAX_HOOK_BYTES) if raw.strip() else {}
        stream = stdin_stream if stdin_stream is not None else sys.stdin.buffer
        if hasattr(stream, 'isatty') and stream.isatty():
            return {}
        raw = stream.read(MAX_HOOK_BYTES + 1)
        if isinstance(raw, str):
            raw = raw.encode('utf-8')
        if len(raw) > MAX_HOOK_BYTES:
            raise spi.SpiError('input_too_large', f'Stdin payload exceeds {MAX_HOOK_BYTES} bytes.', http_status=413)
        if not raw.strip():
            return {}
        return parse_strict_json_bytes(raw, max_bytes=MAX_HOOK_BYTES)

    def ingest(self, db: sqlite3.Connection, harness: str, raw_event: str, *,
               file_path: Optional[Any] = None, stdin_stream: Any = None,
               task_id: Optional[str] = None, run_id: Optional[str] = None,
               session_id: Optional[str] = None, now: Optional[int] = None,
               registry: Optional[registry_mod.HarnessRegistry] = None,
               config_path: Optional[Any] = None) -> dict:
        payload = self.read_payload(file_path=file_path, stdin_stream=stdin_stream)
        return hooks.ingest_hook(
            db, harness, raw_event, payload,
            task_id=task_id, run_id=run_id, session_id=session_id,
            now=now, registry=registry, config_path=config_path,
        )


# ---------------------------------------------------------------- 2. file_inbox (O_NOFOLLOW + 256 KiB)

def _open_safe_dir_fd(path: Path, *, parent_fd: Optional[int] = None, name: Optional[str] = None) -> int:
    dir_flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_DIRECTORY', 0)
    try:
        fd = os.open(name if parent_fd is not None else str(path), dir_flags, dir_fd=parent_fd) if parent_fd is not None else os.open(str(path), dir_flags)
    except FileNotFoundError:
        raise spi.SpiError('inbox_missing', 'Inbox directory does not exist.', exit_code=3) from None
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            raise spi.SpiError('symlink_rejected', 'Symlink directory is not allowed in file_inbox.', exit_code=4) from None
        raise spi.SpiError('io_error', 'Unable to open inbox directory.', exit_code=3) from None
    info = os.fstat(fd)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        os.close(fd)
        raise spi.SpiError('permission_denied', 'Inbox directory must be owned by current user.', exit_code=4)
    return fd


class FileInboxTransport:
    """Offline file_inbox transport (<inbox_root>/<harness>/<event_id>.json) with O_NOFOLLOW and 256 KiB cap."""
    name = 'file_inbox'

    def enqueue_file(self, inbox_root: Any, harness: str, event_id: str, payload: Mapping[str, Any]) -> Path:
        hid = spi.check_identifier(harness, 'harness', spi.HARNESS_ID)
        ev_id_clean = spi.assert_secret_free(event_id, 'event_id')
        fname = ev_id_clean if ev_id_clean.endswith('.json') else f'{ev_id_clean}.json'
        if not INBOX_FILENAME_RE.fullmatch(fname) or ev_id_clean != event_id:
            raise spi.SpiError('invalid_input', 'Invalid inbox event filename.')
        if not isinstance(payload, Mapping):
            raise spi.SpiError('invalid_input', 'Inbox payload must be a JSON object.')
        payload_dict = dict(payload)
        body_str = spi.canonical_json(payload_dict)
        body = body_str.encode('utf-8')
        if len(body) > MAX_INBOX_FILE_BYTES:
            raise spi.SpiError('input_too_large', f'Inbox payload exceeds {MAX_INBOX_FILE_BYTES} bytes.', http_status=413)
        spi.scan_object_recursive(payload_dict, 'inbox.payload')
        if spi.has_sensitive_data(body_str):
            raise spi.SpiError('sensitive_input', 'Inbox payload contains sensitive data.', http_status=422)

        root = Path(inbox_root).expanduser()
        if not root.is_absolute():
            raise spi.SpiError('invalid_input', 'inbox_root must be an absolute path.')
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        root_fd = _open_safe_dir_fd(root)
        try:
            hdir = root / hid
            hdir.mkdir(mode=0o700, exist_ok=True)
            hfd = _open_safe_dir_fd(hdir, parent_fd=root_fd, name=hid)
            os.close(hfd)
        finally:
            os.close(root_fd)

        dest = root / hid / fname
        fd, tmp = tempfile.mkstemp(prefix='.inb-', suffix='.tmp', dir=str(root / hid))
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, 'wb') as stream:
                stream.write(body)
                stream.flush()
            os.replace(tmp, dest)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        return dest

    def drain_inbox(
        self,
        db: sqlite3.Connection,
        inbox_root: Any,
        *,
        harness: Optional[str] = None,
        now: Optional[int] = None,
        registry: Optional[registry_mod.HarnessRegistry] = None,
        config_path: Optional[Any] = None,
        archive: bool = True,
        limit: int = 100,
    ) -> dict:
        if type(limit) is not int or not (1 <= limit <= 500):
            raise spi.SpiError('invalid_input', 'limit must be 1..500.')
        filter_h = spi.check_identifier(harness, 'harness', spi.HARNESS_ID) if harness is not None else None
        root = Path(inbox_root).expanduser()
        if not root.is_absolute():
            raise spi.SpiError('invalid_input', 'inbox_root must be an absolute path.')
        try:
            root.lstat()
        except FileNotFoundError:
            return dict(ok=True, drained=0, applied=0, deduplicated=0, rejected=0, results=[])

        root_fd = _open_safe_dir_fd(root)
        results: List[dict] = []
        applied = deduped = rejected = 0
        try:
            entries = sorted(os.listdir(root))
            for entry in entries:
                if entry.startswith('.'):
                    continue
                if filter_h is not None and entry != filter_h:
                    continue
                if not spi.HARNESS_ID.fullmatch(entry):
                    continue
                if len(results) >= limit:
                    break
                try:
                    hfd = _open_safe_dir_fd(root / entry, parent_fd=root_fd, name=entry)
                except spi.SpiError as exc:
                    rejected += 1
                    results.append(dict(harness=entry, file=entry, ok=False, code=exc.code))
                    continue
                try:
                    hdir = root / entry
                    for fname in sorted(os.listdir(hdir)):
                        if fname.startswith('.'):
                            continue
                        if len(results) >= limit:
                            break
                        if not INBOX_FILENAME_RE.fullmatch(fname):
                            rejected += 1
                            safe_name = '[redacted]' if spi.has_sensitive_data(fname) else fname
                            results.append(dict(harness=entry, file=safe_name, ok=False, code='invalid_filename'))
                            continue
                        if spi.has_sensitive_data(fname):
                            rejected += 1
                            results.append(dict(harness=entry, file='[redacted]', ok=False, code='sensitive_input'))
                            continue
                        file_flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
                        try:
                            ffd = os.open(fname, file_flags, dir_fd=hfd)
                        except OSError as exc:
                            rejected += 1
                            code = 'symlink_rejected' if exc.errno == errno.ELOOP else 'io_error'
                            results.append(dict(harness=entry, file=fname, ok=False, code=code))
                            continue
                        try:
                            with os.fdopen(ffd, 'rb') as stream:
                                info = os.fstat(stream.fileno())
                                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
                                    raise spi.SpiError('invalid_input', 'Inbox entry must be a regular file owned by current user.')
                                if info.st_size > MAX_INBOX_FILE_BYTES:
                                    raise spi.SpiError('input_too_large', 'Inbox file exceeds 256 KiB.', http_status=413)
                                raw = stream.read(MAX_INBOX_FILE_BYTES + 1)
                            data = parse_strict_json_bytes(raw, max_bytes=MAX_INBOX_FILE_BYTES)
                            spi.scan_object_recursive(data, 'inbox.file')
                            if spi.has_sensitive_data(spi.canonical_json(data)):
                                raise spi.SpiError('sensitive_input', 'Inbox file contains sensitive data.', http_status=422)
                            raw_event = data.get('raw_event') or data.get('event')
                            if not isinstance(raw_event, str) or not raw_event.strip():
                                raise spi.SpiError('invalid_input', 'Inbox JSON requires raw_event or event.')
                            if 'payload' in data and not isinstance(data['payload'], dict):
                                raise spi.SpiError('invalid_input', 'Inbox payload must be an object.')
                            inner = data['payload'] if isinstance(data.get('payload'), dict) else {
                                k: v for k, v in data.items() if k not in ('raw_event', 'event', 'harness')
                            }
                            res = hooks.ingest_hook(
                                db, entry, raw_event, inner,
                                task_id=data.get('task_id') if isinstance(data.get('payload'), dict) else None,
                                run_id=data.get('run_id') if isinstance(data.get('payload'), dict) else None,
                                session_id=data.get('session_id') if isinstance(data.get('payload'), dict) else None,
                                now=now, registry=registry, config_path=config_path,
                            )
                            if res.get('deduplicated'):
                                deduped += 1
                            else:
                                applied += 1
                            results.append(dict(harness=entry, file=fname, ok=True, status=res.get('status'),
                                                deduplicated=bool(res.get('deduplicated')),
                                                canonical_event=res.get('canonical_event'),
                                                task_id=res.get('task_id')))
                            if archive:
                                proc_base = root / '.processed'
                                proc_base.mkdir(mode=0o700, exist_ok=True)
                                pbase_fd = _open_safe_dir_fd(proc_base, parent_fd=root_fd, name='.processed')
                                try:
                                    proc_dir = proc_base / entry
                                    proc_dir.mkdir(mode=0o700, exist_ok=True)
                                    os.close(_open_safe_dir_fd(proc_dir, parent_fd=pbase_fd, name=entry))
                                finally:
                                    os.close(pbase_fd)
                                os.replace(hdir / fname, proc_dir / fname)
                            else:
                                os.unlink(hdir / fname)
                        except spi.SpiError as exc:
                            rejected += 1
                            results.append(dict(harness=entry, file=fname, ok=False, code=exc.code))
                finally:
                    os.close(hfd)
        finally:
            os.close(root_fd)

        return dict(
            ok=True,
            drained=len(results),
            applied=applied,
            deduplicated=deduped,
            rejected=rejected,
            results=results,
        )


# ---------------------------------------------------------------- 3. unix_socket (0600 + same UID)

def peer_uid(conn: socket.socket) -> Optional[int]:
    """Return peer UID on AF_UNIX socket (macOS LOCAL_PEERCRED or Linux SO_PEERCRED), or None if unsupported."""
    try:
        if sys.platform == 'darwin':
            # SOL_LOCAL = 0, LOCAL_PEERCRED = 1; struct xucred begins with (u_int cr_version, uid_t cr_uid)
            raw = conn.getsockopt(0, 1, 76)
            ver, uid = struct.unpack('II', raw[:8])
            return uid if ver == 0 else None
        if hasattr(socket, 'SO_PEERCRED'):
            raw = conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i'))
            _pid, uid, _gid = struct.unpack('3i', raw)
            return uid
    except OSError:
        return None
    return None


class UnixSocketHookServer:
    """Bounded AF_UNIX hook ingress server (0600 socket, same-UID verification, <= 64 KiB JSON)."""
    name = 'unix_socket'

    def __init__(self, sock_path: Any, db_factory: Callable[[], sqlite3.Connection], *,
                 registry: Optional[registry_mod.HarnessRegistry] = None,
                 now_fn: Optional[Callable[[], int]] = None):
        self.sock_path = Path(sock_path).expanduser()
        self._db_factory = db_factory
        self._registry = registry
        self._now_fn = now_fn
        self._sock: Optional[socket.socket] = None
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None

    def start(self) -> 'UnixSocketHookServer':
        parent = self.sock_path.parent
        parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        try:
            st = self.sock_path.lstat()
            if stat.S_ISSOCK(st.st_mode) and st.st_uid == os.getuid():
                self.sock_path.unlink()
            else:
                raise spi.SpiError('unsafe_path', 'Refusing to replace non-socket or foreign path.')
        except FileNotFoundError:
            pass
        old_umask = os.umask(0o077)
        try:
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.bind(str(self.sock_path))
            os.chmod(self.sock_path, 0o600)
            sock.listen(16)
            sock.settimeout(0.1)
            self._sock = sock
        finally:
            os.umask(old_umask)
        self._thread = threading.Thread(target=self._serve, name='tt-hook-unix-sock', daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None and self._thread.is_alive():
            self._thread.join(timeout=2.0)
        if self._sock is not None:
            try:
                self._sock.close()
            except OSError:
                pass
            self._sock = None
        try:
            if self.sock_path.exists():
                self.sock_path.unlink()
        except OSError:
            pass

    def _serve(self) -> None:
        assert self._sock is not None
        while not self._stop.is_set():
            try:
                conn, _ = self._sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            with conn:
                self._handle_conn(conn)

    def _handle_conn(self, conn: socket.socket) -> None:
        conn.settimeout(3.0)
        puid = peer_uid(conn)
        if puid is not None and puid != os.getuid():
            self._send(conn, dict(ok=False, code='permission_denied', message='Peer UID mismatch.'))
            return
        chunks = []
        total = 0
        while True:
            try:
                chunk = conn.recv(4096)
            except OSError:
                return
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_HOOK_BYTES + 1:
                self._send(conn, dict(ok=False, code='input_too_large', message='Hook payload exceeds 64 KiB.'))
                return
            chunks.append(chunk)
            if b'\n' in chunk:
                break
        raw = b''.join(chunks).split(b'\n', 1)[0]
        try:
            req = parse_strict_json_bytes(raw, max_bytes=MAX_HOOK_BYTES)
            harness = req.get('harness')
            raw_event = req.get('raw_event') or req.get('event')
            payload = req.get('payload') if isinstance(req.get('payload'), dict) else {}
            if not isinstance(harness, str) or not isinstance(raw_event, str):
                raise spi.SpiError('invalid_input', 'Unix socket request requires harness and raw_event.')
            db = self._db_factory()
            try:
                now = self._now_fn() if self._now_fn is not None else int(time.time())
                res = hooks.ingest_hook(
                    db, harness, raw_event, payload,
                    task_id=req.get('task_id'), run_id=req.get('run_id'),
                    session_id=req.get('session_id'), now=now, registry=self._registry,
                )
            finally:
                db.close()
            self._send(conn, res)
        except spi.SpiError as exc:
            self._send(conn, dict(ok=False, code=exc.code, message=exc.safe_message()))
        except Exception:
            self._send(conn, dict(ok=False, code='internal_error', message='Hook processing failed.'))

    @staticmethod
    def _send(conn: socket.socket, obj: dict) -> None:
        try:
            conn.sendall(json.dumps(obj, ensure_ascii=False).encode('utf-8') + b'\n')
        except OSError:
            pass


def send_unix_socket(sock_path: Any, request_obj: Mapping[str, Any], *, timeout: float = 5.0) -> dict:
    """Client helper for unix_socket transport; verifies socket ownership & 0600-like mode first."""
    p = Path(sock_path).expanduser()
    try:
        info = p.lstat()
    except OSError:
        raise spi.SpiError('socket_missing', 'Hook Unix socket does not exist.', exit_code=3) from None
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid() or (info.st_mode & 0o077):
        raise spi.SpiError('unsafe_permissions', 'Hook Unix socket permissions or ownership are unsafe.', exit_code=4)
    body = spi.canonical_json(dict(request_obj)).encode('utf-8')
    if len(body) > MAX_HOOK_BYTES:
        raise spi.SpiError('input_too_large', 'Request exceeds 64 KiB.', http_status=413)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(timeout)
        client.connect(str(p))
        client.sendall(body + b'\n')
        client.shutdown(socket.SHUT_WR)
        raw = client.recv(MAX_HOOK_BYTES + 1)
    return parse_strict_json_bytes(raw.strip(), max_bytes=MAX_HOOK_BYTES)


# ---------------------------------------------------------------- 4. loopback_http (0600 bearer token)

def load_hook_token(token_path: Any) -> str:
    """Read hook bearer token strictly with O_NOFOLLOW, regular file, owner UID, exact 0600 permissions."""
    raw = read_regular_file_nofollow(
        token_path,
        max_bytes=MAX_TOKEN_FILE_BYTES,
        exact_mode=0o600,
        require_owner=True,
    )
    try:
        token = raw.decode('utf-8').strip('\r\n')
    except UnicodeDecodeError:
        raise spi.SpiError('hook_token_invalid', 'Hook token file is not valid UTF-8.', http_status=503) from None
    if not TOKEN_VALUE_RE.fullmatch(token):
        raise spi.SpiError('hook_token_invalid', 'Hook token format is invalid (requires 16..256 printable ASCII chars).', http_status=503)
    return token


def verify_hook_token(expected_token: str, *, auth_header: str = '', hook_header: str = '') -> bool:
    """Constant-time verification of Authorization: Bearer <token> and/or X-TT-Hook-Token."""
    exp = expected_token.encode('utf-8')
    provided: List[str] = []
    if auth_header:
        parts = auth_header.split(' ')
        if len(parts) != 2 or parts[0].lower() != 'bearer' or not parts[1]:
            return False
        provided.append(parts[1])
    if hook_header:
        provided.append(hook_header)
    if not provided:
        return False
    return all(secrets.compare_digest(val.encode('utf-8'), exp) for val in provided)


class LoopbackHttpTransport:
    """Optional loopback HTTP transport client targeting 127.0.0.1:<port>/api/v1/hooks/<h>/<e>."""
    name = 'loopback_http'

    def post(self, port: int, harness: str, raw_event: str, payload: Mapping[str, Any], *,
             token: str, timeout: float = 5.0) -> Tuple[int, dict]:
        if type(port) is not int or not (1024 <= port <= 65535):
            raise spi.SpiError('invalid_input', 'Loopback port must be 1024..65535.')
        hid = spi.check_identifier(harness, 'harness', spi.HARNESS_ID)
        ev = spi.check_text(raw_event, 128, 'raw_event')
        body = spi.canonical_json(dict(payload)).encode('utf-8')
        if len(body) > MAX_HOOK_BYTES:
            raise spi.SpiError('input_too_large', 'Payload exceeds 64 KiB.', http_status=413)
        conn = http.client.HTTPConnection('127.0.0.1', port, timeout=timeout)
        try:
            conn.putrequest('POST', f'/api/v1/hooks/{hid}/{ev}', skip_host=True)
            conn.putheader('Host', f'127.0.0.1:{port}')
            conn.putheader('Authorization', f'Bearer {token}')
            conn.putheader('Content-Type', 'application/json')
            conn.putheader('Content-Length', str(len(body)))
            conn.endheaders(body)
            resp = conn.getresponse()
            raw = resp.read(MAX_HOOK_BYTES + 1)
            try:
                parsed = json.loads(raw.decode('utf-8')) if raw else {}
            except (UnicodeDecodeError, ValueError):
                parsed = {}
            return resp.status, parsed if isinstance(parsed, dict) else {}
        finally:
            conn.close()
