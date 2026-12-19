"""Safe process & optional substrate adapters (shell=False, start_new_session=True, os.killpg)."""
from __future__ import annotations

from tt import compat
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import tempfile
import time
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

from .. import spi

MAX_OUTPUT_BYTES = 256 * 1024
ENV_NAME_RE = re.compile(r'^[A-Z_][A-Z0-9_]{0,63}$')
SPEC_SHA_LINE_RE = re.compile(r'\b(?:spec_sha|packet_sha256)=[a-f0-9]{64}\b')


def _assert_text_secret_free(text: str, field: str) -> str:
    stripped = text.strip()
    if not stripped:
        return ''
    probe = SPEC_SHA_LINE_RE.sub('spec_sha=<sha256>', stripped)
    spi.assert_secret_free(probe, field)
    return stripped


def validate_argv(argv: Sequence[str]) -> Tuple[str, ...]:
    """Validate strict argv list (never a shell string, no NUL bytes, no traversal in argv[0])."""
    if isinstance(argv, (str, bytes)) or not isinstance(argv, (list, tuple)) or not argv:
        raise spi.SpiError('invalid_argv', 'Launch argv must be a non-empty list of strings.')
    out: List[str] = []
    for idx, token in enumerate(argv):
        if not isinstance(token, str) or '\0' in token:
            raise spi.SpiError('invalid_argv', f'Launch argv[{idx}] must be a NUL-free string.')
        if idx == 0:
            if not token.strip():
                raise spi.SpiError('invalid_argv', 'Launch argv[0] cannot be empty.')
            if '..' in Path(token).parts:
                raise spi.SpiError('invalid_argv', 'Launch argv[0] cannot contain path traversal.')
        out.append(token)
    return tuple(out)


def resolve_executable(exe: str, env_path: Optional[str] = None) -> str:
    """Resolve an executable path or binary name safely without shell expansion."""
    if not isinstance(exe, str) or not exe or '\0' in exe or '..' in Path(exe).parts:
        raise spi.SpiError('invalid_argv', 'Invalid executable path.')
    if '/' in exe or os.sep in exe:
        try:
            info = os.stat(exe)
        except OSError:
            raise spi.SpiError('executable_not_found', f'Executable not found: {Path(exe).name}', exit_code=3) from None
        if not stat.S_ISREG(info.st_mode) or not os.access(exe, os.X_OK):
            raise spi.SpiError('executable_not_found', f'Path is not executable: {Path(exe).name}', exit_code=3)
        return exe
    found = shutil.which(exe, path=env_path if env_path is not None else os.environ.get('PATH', ''))
    if not found:
        raise spi.SpiError('executable_not_found', f'Executable not found in PATH: {exe}', exit_code=3)
    return found


def build_clean_env(allowlist: Sequence[str], *, extra: Optional[Mapping[str, str]] = None) -> Dict[str, str]:
    """Construct minimal child environment from allowlisted host env vars + secret-scanned extras."""
    env: Dict[str, str] = {}
    for key in allowlist:
        if isinstance(key, str) and ENV_NAME_RE.fullmatch(key) and key in os.environ:
            env[key] = os.environ[key]
    if extra:
        for key, val in extra.items():
            if not (isinstance(key, str) and ENV_NAME_RE.fullmatch(key)):
                raise spi.SpiError('invalid_input', 'Invalid environment variable name.')
            env[key] = spi.assert_secret_free(str(val), f'env.{key}')
    return env


def kill_process_group(pid: int, *, grace_sec: float = 0.2, force: bool = False) -> None:
    """Terminate an entire process group started with start_new_session=True via os.killpg."""
    if not isinstance(pid, int) or pid <= 0:
        return
    if not force:
        try:
            os.killpg(pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            return
        deadline = time.monotonic() + max(0.0, float(grace_sec))
        while time.monotonic() < deadline:
            try:
                os.killpg(pid, 0)
            except ProcessLookupError:
                return
            except PermissionError:
                break
            time.sleep(0.02)
    try:
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def _materialize_handoff(argv: Tuple[str, ...], handoff_text: str) -> Tuple[Tuple[str, ...], Optional[Path], Optional[Path]]:
    """Create a 0700 temp dir + 0600 handoff file if {handoff_file} is referenced in argv."""
    if not any('{handoff_file}' in tok for tok in argv):
        return argv, None, None
    _assert_text_secret_free(handoff_text, 'handoff_file_content')
    tmp_dir = Path(tempfile.mkdtemp(prefix='tt-handoff-'))
    os.chmod(tmp_dir, 0o700)
    fpath = tmp_dir / 'handoff.txt'
    fd = os.open(str(fpath), os.O_WRONLY | os.O_CREAT | os.O_EXCL | compat.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'wb') as stream:
            compat.fchmod(stream.fileno(), 0o600)
            stream.write(handoff_text.encode('utf-8'))
    except BaseException:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise
    replaced = tuple(tok.replace('{handoff_file}', str(fpath)) for tok in argv)
    return replaced, tmp_dir, fpath


class LocalProcessSubstrate:
    """Default cross-platform SubstrateAdapter using subprocess.Popen(shell=False, start_new_session=True)."""

    substrate_id = 'local-process'

    def __init__(self):
        self._procs: Dict[str, dict] = {}

    def _prune_finished(self) -> None:
        done = [h for h, info in self._procs.items() if info['proc'].poll() is not None]
        for h in done:
            info = self._procs.pop(h, None)
            if info and info.get('tmp_dir'):
                shutil.rmtree(info['tmp_dir'], ignore_errors=True)

    def probe_occupancy(self, now: int) -> spi.SubstrateSnapshot:
        self._prune_finished()
        active = tuple(
            dict(
                handle=h,
                pid=info['proc'].pid,
                harness=info['harness'],
                role=info.get('role'),
                started_at=info['started_at'],
            )
            for h, info in sorted(self._procs.items())
        )
        return spi.SubstrateSnapshot(substrate_id=self.substrate_id, observed_at=int(now), active_sessions=active)

    def run_plan(
        self,
        plan: spi.LaunchPlan,
        *,
        cwd: str,
        handoff_text: Optional[str] = None,
        timeout_sec: Optional[float] = None,
        extra_env: Optional[Mapping[str, str]] = None,
    ) -> dict:
        """Execute LaunchPlan synchronously with shell=False, start_new_session=True, and os.killpg timeout cleanup."""
        cwd_path = Path(cwd)
        if not cwd_path.is_dir():
            raise spi.SpiError('invalid_input', 'Execution cwd must be an existing directory.')
        raw_argv = validate_argv(plan.argv)
        text_for_file = plan.prompt_text if handoff_text is None else handoff_text
        if plan.prompt_text:
            _assert_text_secret_free(plan.prompt_text, 'launch_plan.prompt_text')
        argv, tmp_dir, handoff_path = _materialize_handoff(raw_argv, text_for_file or '')
        try:
            env = build_clean_env(plan.env_allowlist, extra=extra_env)
            exe = resolve_executable(argv[0], env.get('PATH'))
            final_argv = [exe, *argv[1:]]
            eff_timeout = float(plan.timeout_sec if timeout_sec is None else timeout_sec)
            if eff_timeout <= 0:
                raise spi.SpiError('invalid_input', 'timeout_sec must be > 0.')
            use_stdin = bool(plan.prompt_text) and handoff_path is None
            stdin_arg = subprocess.PIPE if use_stdin else subprocess.DEVNULL
            stdin_bytes = plan.prompt_text.encode('utf-8') if use_stdin else None
            t0 = time.monotonic()
            proc = subprocess.Popen(
                final_argv,
                shell=False,
                start_new_session=True,
                stdin=stdin_arg,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
                cwd=str(cwd_path),
            )
            timed_out = False
            try:
                out, err = proc.communicate(input=stdin_bytes, timeout=eff_timeout)
            except subprocess.TimeoutExpired:
                timed_out = True
                kill_process_group(proc.pid, grace_sec=0.15, force=False)
                try:
                    out, err = proc.communicate(timeout=2.0)
                except subprocess.TimeoutExpired:
                    kill_process_group(proc.pid, force=True)
                    out, err = proc.communicate()
            duration_ms = int((time.monotonic() - t0) * 1000)
            def _safe_cap(raw: Optional[bytes]) -> bytes:
                stripped = (raw or b'').strip()
                if stripped:
                    probe = SPEC_SHA_LINE_RE.sub('packet_sha256=<sha256>', stripped.decode('utf-8', 'replace'))
                    if spi.has_sensitive_data(probe):
                        raise spi.SpiError('sensitive_input', 'Subprocess output contains sensitive data.', http_status=422)
                return stripped[:MAX_OUTPUT_BYTES]

            return dict(
                argv=tuple(final_argv),
                pid=proc.pid,
                exit_code=-signal.SIGKILL if timed_out and proc.returncode is None else int(proc.returncode or 0),
                timed_out=timed_out,
                stdout_bytes=_safe_cap(out),
                stderr_bytes=_safe_cap(err),
                duration_ms=duration_ms,
                handoff_file_used=handoff_path is not None,
            )
        finally:
            if tmp_dir is not None:
                shutil.rmtree(tmp_dir, ignore_errors=True)

    def start(self, plan: spi.LaunchPlan, *, cwd: str) -> spi.StartedSession:
        cwd_path = Path(cwd)
        if not cwd_path.is_dir():
            raise spi.SpiError('invalid_input', 'Execution cwd must be an existing directory.')
        raw_argv = validate_argv(plan.argv)
        if plan.prompt_text:
            _assert_text_secret_free(plan.prompt_text, 'launch_plan.prompt_text')
        argv, tmp_dir, _ = _materialize_handoff(raw_argv, plan.prompt_text or '')
        try:
            env = build_clean_env(plan.env_allowlist)
            exe = resolve_executable(argv[0], env.get('PATH'))
            proc = subprocess.Popen(
                [exe, *argv[1:]],
                shell=False,
                start_new_session=True,
                stdin=subprocess.PIPE if plan.prompt_text else subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
                cwd=str(cwd_path),
            )
        except BaseException:
            if tmp_dir is not None:
                shutil.rmtree(tmp_dir, ignore_errors=True)
            raise
        handle = f'proc-{proc.pid}-{int(time.time())}'
        self._procs[handle] = dict(proc=proc, harness=plan.harness, tmp_dir=tmp_dir, started_at=int(time.time()))
        return spi.StartedSession(substrate_id=self.substrate_id, handle=handle, pid=proc.pid)

    def send_handoff(self, handle: str, packet_ref: str, prompt_text: str) -> spi.DeliveryReceipt:
        spi.check_identifier(handle, 'handle', spi.IDENTIFIER)
        spi.check_text(packet_ref, 128, 'packet_ref')
        clean_prompt = spi.assert_secret_free(prompt_text, 'prompt_text')
        info = self._procs.get(handle)
        if info is None or info['proc'].poll() is not None:
            raise spi.SpiError('session_not_running', f'Process handle is not active: {handle}')
        proc = info['proc']
        if proc.stdin is not None and not proc.stdin.closed:
            proc.stdin.write((clean_prompt + '\n').encode('utf-8'))
            proc.stdin.flush()
            return spi.DeliveryReceipt(handle=handle, packet_ref=packet_ref, delivered_at=int(time.time()), ok=True)
        return spi.DeliveryReceipt(handle=handle, packet_ref=packet_ref, delivered_at=int(time.time()), ok=False)

    def stop(self, handle: str, *, force: bool = False) -> None:
        info = self._procs.pop(handle, None)
        if info is None:
            return
        proc = info['proc']
        if proc.poll() is None:
            kill_process_group(proc.pid, force=force)
            try:
                proc.wait(timeout=2.0)
            except subprocess.TimeoutExpired:
                kill_process_group(proc.pid, force=True)
                proc.wait()
        if info.get('tmp_dir'):
            shutil.rmtree(info['tmp_dir'], ignore_errors=True)


class OrcaSubstrate:
    """Optional non-core SubstrateAdapter for Orca; auto-degrades when absent or disabled."""

    substrate_id = 'orca'

    def __init__(self, *, cli_path: Optional[str] = None, timeout_sec: float = 10.0, enabled: bool = False):
        self._cli_path = cli_path
        self._timeout_sec = float(timeout_sec)
        self.enabled = bool(enabled)

    def _exe(self) -> str:
        if not self.enabled:
            raise spi.SpiError('substrate_disabled', 'Optional Orca substrate is disabled.', exit_code=3)
        target = self._cli_path or 'orca'
        return resolve_executable(target)

    def is_available(self) -> bool:
        if not self.enabled:
            return False
        try:
            self._exe()
            return True
        except spi.SpiError:
            return False

    def _run_orca(self, args: Sequence[str], *, cwd: Optional[str] = None) -> dict:
        exe = self._exe()
        argv = [exe, *validate_argv(args)]
        env = build_clean_env(('PATH', 'HOME', 'LANG', 'ORCA_CLI_COMMAND', 'ORCA_TERMINAL_HANDLE'))
        proc = subprocess.Popen(
            argv,
            shell=False,
            start_new_session=True,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            cwd=cwd,
        )
        try:
            out, _ = proc.communicate(timeout=self._timeout_sec)
        except subprocess.TimeoutExpired:
            kill_process_group(proc.pid, force=False)
            proc.communicate()
            raise spi.SpiError('substrate_timeout', 'Orca CLI call timed out.', exit_code=3) from None
        if proc.returncode != 0:
            raise spi.SpiError('substrate_error', f'Orca CLI exited with {proc.returncode}.', exit_code=3)
        try:
            data = json.loads(out[:MAX_OUTPUT_BYTES].decode('utf-8'))
        except ValueError:
            raise spi.SpiError('substrate_bad_output', 'Orca CLI returned invalid JSON.', exit_code=3) from None
        if not isinstance(data, dict) or data.get('ok') is not True:
            raise spi.SpiError('substrate_error', 'Orca CLI returned unsuccessful payload.', exit_code=3)
        return data.get('result') if isinstance(data.get('result'), dict) else {}

    def probe_occupancy(self, now: int) -> spi.SubstrateSnapshot:
        res = self._run_orca(('agent', 'list', '--json'))
        agents = res.get('agents') if isinstance(res.get('agents'), list) else []
        active = tuple(
            dict(
                handle=a.get('paneKey') or a.get('orcaSessionId') or '',
                harness=a.get('agent') or 'unknown',
                state=a.get('state') or 'unknown',
            )
            for a in agents
            if isinstance(a, dict) and a.get('state') == 'working'
        )
        return spi.SubstrateSnapshot(substrate_id=self.substrate_id, observed_at=int(now), active_sessions=active)

    def start(self, plan: spi.LaunchPlan, *, cwd: str) -> spi.StartedSession:
        res = self._run_orca(('agent', 'launch', '--agent', plan.harness, '--json'), cwd=cwd)
        handle = str(res.get('handle') or res.get('orcaSessionId') or f'orca-{int(time.time())}')
        return spi.StartedSession(substrate_id=self.substrate_id, handle=handle, external_session_id=res.get('orcaSessionId'))

    def send_handoff(self, handle: str, packet_ref: str, prompt_text: str) -> spi.DeliveryReceipt:
        spi.check_text(handle, 128, 'handle')
        spi.check_text(packet_ref, 128, 'packet_ref')
        clean_prompt = spi.assert_secret_free(prompt_text, 'prompt_text')
        self._run_orca(('terminal', 'send', '--handle', handle, '--text', clean_prompt, '--json'))
        return spi.DeliveryReceipt(handle=handle, packet_ref=packet_ref, delivered_at=int(time.time()), ok=True)

    def stop(self, handle: str, *, force: bool = False) -> None:
        spi.check_text(handle, 128, 'handle')
        args = ['agent', 'stop', '--handle', handle, '--json']
        if force:
            args.append('--force')
        self._run_orca(args)
