"""Harness Adapter SPI (tt.harnesses.spi): abstract protocols, typed contracts, and security validators.

Zero third-party dependencies (Python 3.9+ stdlib). Aligns with three core architecture constraints:
  (a) Rule/skill projection uses AGENTS.md + .agents/skills/<name>/SKILL.md as the cross-tool
      lowest common denominator (no forced cross-directory copying, no hardcoded model/effort).
  (b) Guardrails use a thin, stateless adapter contract (allow/ask/deny risk semantics only;
      no heavy local state machine, no .worklog/, no phrase lockers).
  (c) Events and verification/review contracts carry an explicit `not_run` field and strictly
      separate blocking `high` findings from non-blocking `advisory` findings.

Security red line: every free-text field, identifier, and metadata string is stripped first and
scanned in full via store.scan() (never sliced or truncated prior to scanning).
"""
from __future__ import annotations

from dataclasses import dataclass, field
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import unicodedata
from typing import Any, Mapping, Optional, Protocol, Sequence, Tuple, runtime_checkable

from ..ui import store

HOOK_SCHEMA = 'tt.hook.v1'
COMMON_RULES_FILE = 'AGENTS.md'
COMMON_SKILLS_DIR = '.agents/skills'
SKILL_FILENAME = 'SKILL.md'

CANONICAL_EVENTS = (
    'session_started',
    'progress',
    'completed',
    'blocked',
    'decision_needed',
    'quota_limited',
)
SUBSTRATES = ('local-process', 'tmux', 'orca', 'external')
TRANSPORTS = ('hook_cli', 'cli_stdio', 'file_inbox', 'unix_socket', 'loopback_http')
GUARDRAIL_DECISIONS = ('allow', 'ask', 'deny')
FINDING_SEVERITIES = ('high', 'advisory')

HARNESS_ID = re.compile(r'[a-z][a-z0-9-]{0,63}')
IDENTIFIER = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}')
RUN_ID_RE = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}')
REASON_CODE = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}')
SKILL_NAME_RE = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}')
KIND_ID = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}')
HEX_SHA = re.compile(r'[a-f0-9]{7,40}')

# Supplementary secret prefixes beyond store.scan() (never embeds real values).
EXTRA_SECRET_RE = re.compile(
    r'(?:gh[pousr]_|xox[abpr]-|AKIA)[A-Za-z0-9_-]{12,}'
    r'|(?i:\bauthorization\s*[:=]\s*(?:bearer|basic)\s+\S+)'
)
LOG_SCRUB_RE = re.compile(
    r'''(?i)(https?://\S+|[\w-]{0,64}(?:token|secret|password|passwd|api[_-]?key|webhook|authorization)[\w-]{0,64}'''
    r'''["']?\s*[=:]\s*(?:["']?digest\s+[^\n]{0,500}|"(?:[^"\\\n]|\\.){0,200}"\S{0,200}|'(?:[^'\\\n]|\\.){0,200}'\S{0,200}|'''
    r'''["']?(?:(?:bearer|basic|token|digest)\s+)?\S+)|(?:bearer|basic)\s+\S+|'''
    r'''(?:sk-|gh[pousr]_|github_pat_|xox[abpr]-|AKIA)[A-Za-z0-9_-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)'''
)

MAX_SCAN_STRING_LEN = 262144
MAX_PROJECTION_FILE_BYTES = 256 * 1024
NOT_RUN_KEYS = frozenset(('check', 'name', 'kind', 'cmd', 'reason'))
FINDING_KEYS = frozenset(('summary', 'code', 'ref', 'path'))
FINDING_LIST_KEYS = FINDING_KEYS | frozenset(('severity',))


def _sanitize_detail(value: Any, *, depth: int = 0) -> Any:
    if depth > 12:
        return '[redacted]'
    if isinstance(value, str):
        return scrub_log_text(value, limit=200)
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            sk = scrub_log_text(str(k), limit=80)
            out[sk] = _sanitize_detail(v, depth=depth + 1)
        return out
    if isinstance(value, (list, tuple)):
        return [_sanitize_detail(item, depth=depth + 1) for item in value[:32]]
    return value


class SpiError(Exception):
    """Structured error raised across the harnesses SPI, config, transport, hook, and outbox layers."""

    def __init__(self, code: str, message: str, *, exit_code: int = 4, http_status: int = 400,
                 detail: Optional[dict] = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.exit_code = exit_code
        self.http_status = http_status
        self.detail = dict(detail or {})

    def safe_message(self) -> str:
        return scrub_log_text(self.message, limit=300)

    def safe_detail(self) -> dict:
        return _sanitize_detail(self.detail)


def canonical_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'))


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def has_sensitive_data(text: str) -> bool:
    """Strip first, then run full store.scan() + supplementary token checks (never slice before scan)."""
    if not isinstance(text, str):
        return False
    stripped = text.strip()
    if not stripped:
        return False
    if store.scan(stripped):
        return True
    return bool(EXTRA_SECRET_RE.search(stripped))


def assert_secret_free(value: str, field: str, *, max_len: int = MAX_SCAN_STRING_LEN) -> str:
    """Validate string, strip first, scan in full without prefix truncation, and return stripped text."""
    if not isinstance(value, str):
        raise SpiError('invalid_input', f'{field} must be a string.', detail=dict(field=field))
    stripped = value.strip()
    if len(stripped) > max_len:
        raise SpiError('input_too_large', f'{field} exceeds maximum length.', http_status=413, detail=dict(field=field))
    if has_sensitive_data(stripped):
        raise SpiError('sensitive_input', f'{field} contains sensitive data.', http_status=422, detail=dict(field=field))
    return stripped


def scan_object_recursive(obj: Any, field: str = 'payload', *, depth: int = 0) -> None:
    """Recursively strip and full-scan every string key and value inside a JSON-like object."""
    if depth > 24:
        raise SpiError('invalid_input', f'{field} exceeds nesting depth limit.', detail=dict(field=field))
    if isinstance(obj, str):
        assert_secret_free(obj, field)
        return
    if isinstance(obj, dict):
        for k, v in obj.items():
            if not isinstance(k, str):
                raise SpiError('invalid_input', f'{field} keys must be strings.', detail=dict(field=field))
            assert_secret_free(k, f'{field}.<key>')
            scan_object_recursive(v, f'{field}.{k}' if len(k) <= 48 else field, depth=depth + 1)
        return
    if isinstance(obj, (list, tuple)):
        for item in obj:
            scan_object_recursive(item, field, depth=depth + 1)
        return


def bad_ctrl(text: str, *, allow_newlines: bool = False) -> bool:
    for ch in text:
        if unicodedata.category(ch) == 'Cc' and not (allow_newlines and ch in ('\n', '\t')):
            return True
    return False


def strip_control_chars(text: str, *, keep_newlines: bool = False) -> str:
    out = []
    for ch in text:
        if unicodedata.category(ch) == 'Cc':
            if keep_newlines and ch in ('\n', '\t'):
                out.append(ch)
            else:
                out.append(' ')
        else:
            out.append(ch)
    return ''.join(out)


def check_identifier(value: Any, field: str, pattern: re.Pattern = IDENTIFIER) -> str:
    stripped = assert_secret_free(value, field)
    if not pattern.fullmatch(value) or value != stripped:
        raise SpiError('invalid_input', f'{field} has invalid format.', detail=dict(field=field))
    return value


def check_text(value: Any, limit: int, field: str, *, allow_newlines: bool = False) -> str:
    stripped = assert_secret_free(value, field)
    if not (1 <= len(stripped) <= limit) or bad_ctrl(stripped, allow_newlines=allow_newlines):
        raise SpiError('invalid_input', f'{field} must be 1..{limit} printable chars.', detail=dict(field=field))
    return stripped


def scrub_log_text(text: Any, *, limit: int = 300) -> str:
    """Scrub secrets for error/log output; if store.scan still hits after regex scrub, fully redact."""
    raw = str(text or '')
    cleaned = LOG_SCRUB_RE.sub('[redacted]', raw)
    cleaned = strip_control_chars(cleaned).strip()
    if has_sensitive_data(cleaned):
        return '[redacted]'
    return cleaned[:limit]


# ---------------------------------------------------------------- (c) Verification & Findings Contract

def normalize_not_run(raw: Any, field: str = 'not_run') -> list:
    """Normalize explicit `not_run` list: records skipped checks with required reasons."""
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > 32:
        raise SpiError('invalid_input', f'{field} must be a list of <= 32 items.', detail=dict(field=field))
    out = []
    for item in raw:
        if not isinstance(item, dict):
            raise SpiError('invalid_input', f'{field} entries must be objects.', detail=dict(field=field))
        unknown = sorted(set(item) - NOT_RUN_KEYS)
        if unknown:
            raise SpiError('invalid_input', f'Unknown {field} fields.', detail=dict(field=field, unknown=unknown))
        check_name = item.get('check') if item.get('check') is not None else item.get('name')
        norm = dict(
            check=check_text(check_name, 128, f'{field}.check'),
            reason=check_text(item.get('reason'), 240, f'{field}.reason'),
        )
        if item.get('kind') is not None:
            norm['kind'] = check_identifier(item['kind'], f'{field}.kind', KIND_ID)
        if item.get('cmd') is not None:
            norm['cmd'] = check_text(item['cmd'], 200, f'{field}.cmd')
        out.append(norm)
    return out


def _normalize_finding_item(entry: Any, field: str, *, allow_severity: bool = False) -> dict:
    if isinstance(entry, str):
        return dict(summary=check_text(entry, 300, field))
    if not isinstance(entry, dict):
        raise SpiError('invalid_input', f'{field} entries must be strings or objects.', detail=dict(field=field))
    allowed = FINDING_LIST_KEYS if allow_severity else FINDING_KEYS
    unknown = sorted(set(entry) - allowed)
    if unknown:
        raise SpiError('invalid_input', f'Unknown {field} fields.', detail=dict(field=field, unknown=unknown))
    norm = dict(summary=check_text(entry.get('summary'), 300, f'{field}.summary'))
    if entry.get('code') is not None:
        norm['code'] = check_identifier(entry['code'], f'{field}.code', KIND_ID)
    if entry.get('ref') is not None:
        norm['ref'] = check_text(entry['ref'], 160, f'{field}.ref')
    if entry.get('path') is not None:
        norm['path'] = check_text(entry['path'], 256, f'{field}.path')
    return norm


def normalize_findings(raw: Any, field: str = 'findings') -> dict:
    """Normalize findings into blocking `high` and non-blocking `advisory` buckets."""
    if raw is None:
        return dict(high=[], advisory=[])
    if isinstance(raw, dict):
        unknown = sorted(set(raw) - set(FINDING_SEVERITIES))
        if unknown:
            raise SpiError('invalid_input', f'{field} keys must be high or advisory.', detail=dict(field=field, unknown=unknown))
        out = {}
        for sev in FINDING_SEVERITIES:
            entries = raw.get(sev)
            if entries is None:
                entries = []
            if not isinstance(entries, list) or len(entries) > 32:
                raise SpiError('invalid_input', f'{field}.{sev} must be a list of <= 32 items.', detail=dict(field=f'{field}.{sev}'))
            out[sev] = [_normalize_finding_item(e, f'{field}.{sev}', allow_severity=False) for e in entries]
        return out
    if isinstance(raw, list):
        if len(raw) > 64:
            raise SpiError('invalid_input', f'{field} list must have <= 64 items.', detail=dict(field=field))
        out = dict(high=[], advisory=[])
        for entry in raw:
            if not isinstance(entry, dict):
                raise SpiError('invalid_input', f'{field} list entries must be objects with severity.', detail=dict(field=field))
            sev = entry.get('severity')
            if sev not in FINDING_SEVERITIES:
                raise SpiError('invalid_input', 'finding severity must be high or advisory.', detail=dict(field=f'{field}.severity'))
            out[sev].append(_normalize_finding_item(entry, f'{field}.{sev}', allow_severity=True))
        return out
    raise SpiError('invalid_input', f'{field} must be {{high, advisory}} or a list of severity items.', detail=dict(field=field))


def normalize_verified_checks(raw: Any, field: str = 'verified_checks') -> list:
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > 32:
        raise SpiError('invalid_input', f'{field} must be a list of <= 32 items.', detail=dict(field=field))
    out = []
    for item in raw:
        if not isinstance(item, dict):
            raise SpiError('invalid_input', f'{field} entries must be objects.', detail=dict(field=field))
        scan_object_recursive(item, field)
        ser = canonical_json(item)
        if len(ser) > 1024 or bad_ctrl(ser):
            raise SpiError('invalid_input', f'{field} entry exceeds size limit or has control chars.', detail=dict(field=field))
        out.append(dict(item))
    return out


@dataclass(frozen=True)
class VerificationReport:
    """Review/verification report with explicit `not_run` and blocking `high` vs non-blocking `advisory`."""
    verified_checks: Tuple[dict, ...] = ()
    not_run: Tuple[dict, ...] = ()
    high: Tuple[dict, ...] = ()
    advisory: Tuple[dict, ...] = ()

    @property
    def has_blocking_findings(self) -> bool:
        return bool(self.high)

    def to_dict(self) -> dict:
        return dict(
            verified_checks=[dict(c) for c in self.verified_checks],
            not_run=[dict(n) for n in self.not_run],
            findings=dict(high=[dict(h) for h in self.high], advisory=[dict(a) for a in self.advisory]),
            blocking=self.has_blocking_findings,
        )

    @classmethod
    def from_raw(cls, raw: Optional[Mapping[str, Any]]) -> 'VerificationReport':
        if raw is None:
            return cls()
        if not isinstance(raw, Mapping):
            raise SpiError('invalid_input', 'verification/evidence must be an object.', detail=dict(field='evidence'))
        checks_raw = raw.get('verified_checks') if raw.get('verified_checks') is not None else raw.get('checks')
        checks = tuple(normalize_verified_checks(checks_raw))
        not_run = tuple(normalize_not_run(raw.get('not_run')))
        findings = normalize_findings(raw.get('findings'))
        return cls(
            verified_checks=checks,
            not_run=not_run,
            high=tuple(findings['high']),
            advisory=tuple(findings['advisory']),
        )


# ---------------------------------------------------------------- (a) Rule & Skill Projection Contract

@dataclass(frozen=True)
class SkillRef:
    name: str
    path: str
    sha256: Optional[str] = None

    def to_dict(self) -> dict:
        return dict(name=self.name, path=self.path, sha256=self.sha256)


@dataclass(frozen=True)
class RuleSkillProjection:
    """Cross-tool lowest-common-denominator projection: AGENTS.md + .agents/skills/<name>/SKILL.md.

    Never forces cross-directory duplication and never hardbinds model or reasoning effort.
    """
    rules_path: Optional[str] = COMMON_RULES_FILE
    rules_sha256: Optional[str] = None
    skills_root: str = COMMON_SKILLS_DIR
    skills: Tuple[SkillRef, ...] = ()
    copy_to_tool_dirs: bool = False

    def __post_init__(self) -> None:
        if self.copy_to_tool_dirs:
            raise SpiError('invalid_config', 'RuleSkillProjection must not force cross-directory copying.')
        if self.rules_path is not None and self.rules_path != COMMON_RULES_FILE:
            raise SpiError('invalid_config', f'rules_path must be {COMMON_RULES_FILE} or None.')
        if self.skills_root != COMMON_SKILLS_DIR:
            raise SpiError('invalid_config', f'skills_root must be {COMMON_SKILLS_DIR}.')

    def to_dict(self) -> dict:
        return dict(
            rules_path=self.rules_path,
            rules_sha256=self.rules_sha256,
            skills_root=self.skills_root,
            skills=[s.to_dict() for s in self.skills],
            copy_to_tool_dirs=False,
        )


def _read_rel_nofollow(root_fd: int, rel_parts: Sequence[str], *, max_bytes: int = MAX_PROJECTION_FILE_BYTES) -> Optional[bytes]:
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    dir_flags = flags | getattr(os, 'O_DIRECTORY', 0)
    fds = []
    cur = root_fd
    try:
        for part in rel_parts[:-1]:
            cur = os.open(part, dir_flags, dir_fd=cur)
            fds.append(cur)
        leaf_fd = os.open(rel_parts[-1], flags, dir_fd=cur)
    except FileNotFoundError:
        return None
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR, errno.EISDIR):
            raise SpiError('projection_unsafe', 'Projection path traverses a symlink or non-regular entry.') from None
        raise SpiError('io_error', 'Unable to read projection file.', exit_code=3) from None
    finally:
        for fd in fds:
            os.close(fd)
    with os.fdopen(leaf_fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > max_bytes:
            raise SpiError('projection_unsafe', 'Projection file must be a regular file within size limit.')
        raw = stream.read(max_bytes + 1)
    if len(raw) > max_bytes:
        raise SpiError('projection_unsafe', 'Projection file exceeds size limit.')
    return raw


def discover_common_projection(workspace_root: Any) -> RuleSkillProjection:
    """Read-only discovery of AGENTS.md and .agents/skills/<name>/SKILL.md using O_NOFOLLOW."""
    root_path = Path(workspace_root)
    if not root_path.is_absolute():
        raise SpiError('invalid_input', 'workspace_root must be an absolute path.')
    dir_flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_DIRECTORY', 0)
    try:
        root_fd = os.open(str(root_path), dir_flags)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise SpiError('projection_unsafe', 'workspace_root cannot be a symlink.') from None
        raise SpiError('io_error', 'Unable to open workspace_root.', exit_code=3) from None
    try:
        agents_bytes = _read_rel_nofollow(root_fd, (COMMON_RULES_FILE,))
        rules_path = COMMON_RULES_FILE if agents_bytes is not None else None
        rules_sha = hashlib.sha256(agents_bytes).hexdigest() if agents_bytes is not None else None

        skills: list = []
        agents_fd = None
        skills_fd = None
        try:
            agents_fd = os.open('.agents', dir_flags, dir_fd=root_fd)
            skills_fd = os.open('skills', dir_flags, dir_fd=agents_fd)
        except FileNotFoundError:
            skills_fd = None
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                raise SpiError('projection_unsafe', 'Skills directory cannot be a symlink.') from None
            raise SpiError('io_error', 'Unable to inspect .agents/skills.', exit_code=3) from None
        try:
            if skills_fd is not None:
                skills_dir_path = root_path / '.agents' / 'skills'
                for entry in sorted(os.listdir(skills_dir_path)):
                    if not SKILL_NAME_RE.fullmatch(entry):
                        continue
                    data = _read_rel_nofollow(skills_fd, (entry, SKILL_FILENAME))
                    if data is not None:
                        skills.append(SkillRef(
                            name=entry,
                            path=f'{COMMON_SKILLS_DIR}/{entry}/{SKILL_FILENAME}',
                            sha256=hashlib.sha256(data).hexdigest(),
                        ))
        finally:
            if skills_fd is not None:
                os.close(skills_fd)
            if agents_fd is not None:
                os.close(agents_fd)
        return RuleSkillProjection(
            rules_path=rules_path,
            rules_sha256=rules_sha,
            skills_root=COMMON_SKILLS_DIR,
            skills=tuple(skills),
            copy_to_tool_dirs=False,
        )
    finally:
        os.close(root_fd)


@runtime_checkable
class RuleProjectionAdapter(Protocol):
    """Cross-tool projection interface (AGENTS.md + .agents/skills/<name>/SKILL.md; no copy/model lock)."""
    def project_rules_and_skills(self, workspace_root: str) -> RuleSkillProjection: ...


class CommonRuleProjection:
    """Default read-only projection reading AGENTS.md and .agents/skills/<name>/SKILL.md in place."""

    def project_rules_and_skills(self, workspace_root: str) -> RuleSkillProjection:
        return discover_common_projection(workspace_root)


# ---------------------------------------------------------------- (b) Thin Guardrail Contract

@dataclass(frozen=True)
class GuardrailVerdict:
    """Thin risk/guardrail report: common semantics allow | ask | deny, zero local state machine."""
    decision: str
    reason_code: str
    summary: str
    severity: str = 'advisory'
    rule_id: Optional[str] = None
    metadata: dict = field(default_factory=dict)

    def __post_init__(self) -> None:
        if self.decision not in GUARDRAIL_DECISIONS:
            raise SpiError('invalid_input', 'guardrail decision must be allow, ask or deny.', detail=dict(field='guardrail.decision'))
        if self.severity not in FINDING_SEVERITIES:
            raise SpiError('invalid_input', 'guardrail severity must be high or advisory.', detail=dict(field='guardrail.severity'))
        check_identifier(self.reason_code, 'guardrail.reason_code', REASON_CODE)
        check_text(self.summary, 300, 'guardrail.summary')
        if self.rule_id is not None:
            check_identifier(self.rule_id, 'guardrail.rule_id', REASON_CODE)
        if not isinstance(self.metadata, dict):
            raise SpiError('invalid_input', 'guardrail.metadata must be an object.')
        scan_object_recursive(self.metadata, 'guardrail.metadata')

    @property
    def blocks(self) -> bool:
        return self.decision == 'deny' or self.severity == 'high'

    def to_dict(self) -> dict:
        out = dict(
            decision=self.decision,
            reason_code=self.reason_code,
            summary=self.summary,
            severity=self.severity,
        )
        if self.rule_id is not None:
            out['rule_id'] = self.rule_id
        if self.metadata:
            out['metadata'] = dict(self.metadata)
        return out

    @classmethod
    def from_raw(cls, raw: Optional[Mapping[str, Any]]) -> Optional['GuardrailVerdict']:
        if raw is None:
            return None
        if not isinstance(raw, Mapping):
            raise SpiError('invalid_input', 'guardrail must be an object.', detail=dict(field='guardrail'))
        decision = raw.get('decision')
        if decision not in GUARDRAIL_DECISIONS:
            raise SpiError('invalid_input', 'guardrail.decision must be allow, ask or deny.', detail=dict(field='guardrail.decision'))
        default_sev = 'high' if decision == 'deny' else 'advisory'
        severity = raw.get('severity', default_sev)
        reason_code = raw.get('reason_code') or f'guardrail_{decision}'
        summary = raw.get('summary') or f'guardrail decision: {decision}'
        rule_id = raw.get('rule_id')
        meta = raw.get('metadata') if raw.get('metadata') is not None else {}
        return cls(
            decision=decision,
            reason_code=check_identifier(reason_code, 'guardrail.reason_code', REASON_CODE),
            summary=check_text(summary, 300, 'guardrail.summary'),
            severity=severity,
            rule_id=check_identifier(rule_id, 'guardrail.rule_id', REASON_CODE) if rule_id is not None else None,
            metadata=dict(meta) if isinstance(meta, Mapping) else meta,
        )


@runtime_checkable
class GuardrailAdapter(Protocol):
    """Stateless thin guardrail adapter: translates native risk checks into allow/ask/deny reports."""
    guardrail_id: str

    def evaluate(self, action: str, context: dict) -> GuardrailVerdict: ...
    def normalize_report(self, raw_report: dict) -> GuardrailVerdict: ...


class ThinGuardrailAdapter:
    """Minimal stateless default guardrail adapter (no .worklog, no local state machine, no phrase lock)."""

    def __init__(self, guardrail_id: str = 'default-thin'):
        self.guardrail_id = check_identifier(guardrail_id, 'guardrail_id', HARNESS_ID)

    def evaluate(self, action: str, context: dict) -> GuardrailVerdict:
        act = check_text(action, 128, 'action')
        if not isinstance(context, dict):
            raise SpiError('invalid_input', 'guardrail context must be an object.')
        scan_object_recursive(context, 'guardrail.context')
        decision = context.get('decision', 'allow')
        if decision not in GUARDRAIL_DECISIONS:
            decision = 'ask'
        severity = 'high' if decision == 'deny' else 'advisory'
        return GuardrailVerdict(
            decision=decision,
            reason_code=context.get('reason_code') or f'action_{decision}',
            summary=context.get('summary') or f'{act}: {decision}',
            severity=severity,
            rule_id=context.get('rule_id'),
        )

    def normalize_report(self, raw_report: dict) -> GuardrailVerdict:
        verdict = GuardrailVerdict.from_raw(raw_report)
        if verdict is None:
            raise SpiError('invalid_input', 'raw_report must be a guardrail object.')
        return verdict


# ---------------------------------------------------------------- Core SPI Data Structures & Protocols

@dataclass(frozen=True)
class CanonicalHookEvent:
    """Normalized tt.hook.v1 event emitted by HarnessAdapter.normalize_hook()."""
    harness: str
    raw_event: str
    canonical_event: str
    task_id: Optional[str] = None
    run_id: Optional[str] = None
    external_session_id: Optional[str] = None
    native_event_id: Optional[str] = None
    occurred_at: Optional[int] = None
    summary: Optional[str] = None
    blocker_code: Optional[str] = None
    decision: Optional[dict] = None
    quota_signal: Optional[dict] = None
    evidence: Optional[dict] = None
    verification: VerificationReport = field(default_factory=VerificationReport)
    guardrail: Optional[GuardrailVerdict] = None
    metadata: dict = field(default_factory=dict)
    schema: str = HOOK_SCHEMA

    def __post_init__(self) -> None:
        if self.canonical_event not in CANONICAL_EVENTS:
            raise SpiError('invalid_event', 'Unsupported canonical_event.', detail=dict(canonical_event=self.canonical_event))
        check_identifier(self.harness, 'harness', HARNESS_ID)
        check_text(self.raw_event, 128, 'raw_event')

    def to_dict(self) -> dict:
        return dict(
            schema=self.schema,
            harness=self.harness,
            raw_event=self.raw_event,
            canonical_event=self.canonical_event,
            task_id=self.task_id,
            run_id=self.run_id,
            external_session_id=self.external_session_id,
            native_event_id=self.native_event_id,
            occurred_at=self.occurred_at,
            summary=self.summary,
            blocker_code=self.blocker_code,
            decision=self.decision,
            quota_signal=self.quota_signal,
            evidence=self.evidence,
            verification=self.verification.to_dict(),
            guardrail=self.guardrail.to_dict() if self.guardrail else None,
            metadata=dict(self.metadata),
        )


@dataclass(frozen=True)
class LaunchPlan:
    """Pure launch description produced by HarnessAdapter.build_launch_plan() (never uses shell=True)."""
    harness: str
    argv: Tuple[str, ...]
    env_allowlist: Tuple[str, ...] = ('PATH', 'HOME', 'LANG')
    prompt_text: str = ''
    handoff_ref: Optional[str] = None
    timeout_sec: int = 1800
    projection: Optional[RuleSkillProjection] = None


@dataclass(frozen=True)
class RunOutcome:
    """Structured result extracted by HarnessAdapter.parse_output()."""
    canonical_event: str
    summary: str = ''
    session_id: Optional[str] = None
    quota_signal: Optional[dict] = None
    verification: VerificationReport = field(default_factory=VerificationReport)
    guardrail: Optional[GuardrailVerdict] = None
    exit_code: int = 0

    def to_dict(self) -> dict:
        return dict(
            canonical_event=self.canonical_event,
            summary=self.summary,
            session_id=self.session_id,
            quota_signal=self.quota_signal,
            verification=self.verification.to_dict(),
            guardrail=self.guardrail.to_dict() if self.guardrail else None,
            exit_code=self.exit_code,
        )


@dataclass(frozen=True)
class SubstrateSnapshot:
    substrate_id: str
    observed_at: int
    active_sessions: Tuple[dict, ...] = ()


@dataclass(frozen=True)
class StartedSession:
    substrate_id: str
    handle: str
    pid: Optional[int] = None
    external_session_id: Optional[str] = None


@dataclass(frozen=True)
class DeliveryReceipt:
    handle: str
    packet_ref: str
    delivered_at: int
    ok: bool = True


@runtime_checkable
class HarnessAdapter(Protocol):
    harness_id: str

    def capabilities(self) -> dict: ...

    def normalize_hook(self, raw_event: str, payload: dict, meta: dict) -> Optional[CanonicalHookEvent]: ...

    def build_launch_plan(self, packet: dict, route: dict, *, resume_session: Optional[str] = None) -> LaunchPlan: ...

    def parse_output(self, stdout_bytes: bytes, stderr_bytes: bytes, exit_code: int) -> RunOutcome: ...


@runtime_checkable
class SubstrateAdapter(Protocol):
    substrate_id: str

    def probe_occupancy(self, now: int) -> SubstrateSnapshot: ...

    def start(self, plan: LaunchPlan, *, cwd: str) -> StartedSession: ...

    def send_handoff(self, handle: str, packet_ref: str, prompt_text: str) -> DeliveryReceipt: ...

    def stop(self, handle: str, *, force: bool = False) -> None: ...
