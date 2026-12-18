"""Runtime bridge to Direction 1 Requirement Groups (req_group / req_group_task).

Uses sqlite_schema capability detection with zero DDL intrusion: works seamlessly whether
Direction 1's tables are installed or not, and adapts to both 6-column and 7-column
(updated_at) req_group_task layouts.
"""
import hashlib
import json
import re
import sqlite3
import unicodedata

from .ui import store

GROUP_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}')
HEX64 = re.compile(r'[a-f0-9]{64}')
GROUP_ROLES = ('spec', 'impl', 'test', 'docs', 'ops', 'review', 'chore')
REQ_GROUP_COLS = frozenset((
    'id', 'project', 'title', 'refined_spec', 'original_quote', 'split_criteria',
    'status', 'priority', 'sort_key', 'rev', 'created_at', 'updated_at',
))
REQ_GROUP_TASK_COLS = frozenset(('task_id', 'group_id', 'split_rationale', 'pr_order', 'role', 'attached_at'))
INLINE_GROUP_KEYS = frozenset(('group_id', 'refined_spec', 'original_quote', 'split_rationale', 'group_spec_sha256'))
QUOTE_KEYS = frozenset(('ref', 'excerpt', 'sha256'))
REFINED_SPEC_LIMIT = 1000
SPLIT_RATIONALE_LIMIT = 400
QUOTE_EXCERPT_LIMIT = 400


class GroupError(Exception):
    """Structured error raised by group_bridge for core_ops/handoff to wrap into OpError."""
    def __init__(self, code, message, *, exit_code=4, detail=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.exit_code = exit_code
        self.detail = dict(detail or {})


def spec_sha256(text):
    return hashlib.sha256((text or '').encode('utf-8')).hexdigest()


def _table_cols(db, name):
    try:
        exists = db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", (name,)).fetchone()
        if not exists:
            return None
        return {r[1] for r in db.execute(f'PRAGMA table_info({name})')}
    except sqlite3.Error:
        return None


def available(db):
    """True only when both req_group and req_group_task exist with required Direction 1 columns."""
    gcols = _table_cols(db, 'req_group')
    tcols = _table_cols(db, 'req_group_task')
    return bool(gcols and tcols and REQ_GROUP_COLS <= gcols and REQ_GROUP_TASK_COLS <= tcols)


def _bad_ctrl(text, *, allow_newlines=False):
    for ch in text:
        if unicodedata.category(ch) == 'Cc' and not (allow_newlines and ch in ('\n', '\t')):
            return True
    return False


def _scan_text(text, field):
    if text and store.scan(text):
        raise GroupError('sensitive_input', f'{field} contains sensitive data.', detail=dict(field=field))


def _clip(text, limit):
    text = (text or '').replace('\r\n', '\n').replace('\r', '\n').strip()
    if len(text) <= limit:
        return text
    return text[:max(0, limit - 3)].rstrip() + '...'


def attach_task(db, task_id, group_id, project, *, split_rationale=None, pr_order=0, role=None, now=0):
    """Bind a newly intaken task to an existing req_group inside the caller's write transaction."""
    if not available(db):
        raise GroupError('requirement_groups_unavailable', 'Requirement groups tables are not installed.')
    if role is not None and role not in GROUP_ROLES:
        raise GroupError('invalid_input', 'Unsupported requirement group task role.', detail=dict(field='group_role'))
    grow = db.execute('SELECT id,project,refined_spec FROM req_group WHERE id=?', (group_id,)).fetchone()
    if grow is None:
        raise GroupError('group_missing', f'Unknown requirement group: {group_id}', detail=dict(group_id=group_id))
    if grow['project'] != project:
        raise GroupError('group_project_mismatch', 'Task project does not match requirement group project.',
                         detail=dict(group_id=group_id, task_project=project, group_project=grow['project']))
    rat = '' if split_rationale is None else split_rationale
    _scan_text(rat, 'split_rationale')
    tcols = _table_cols(db, 'req_group_task') or set()
    if 'updated_at' in tcols:
        db.execute('INSERT INTO req_group_task(task_id,group_id,split_rationale,pr_order,role,attached_at,updated_at)'
                   ' VALUES (?,?,?,?,?,?,?)', (task_id, group_id, rat, int(pr_order), role, int(now), int(now)))
    else:
        db.execute('INSERT INTO req_group_task(task_id,group_id,split_rationale,pr_order,role,attached_at)'
                   ' VALUES (?,?,?,?,?,?)', (task_id, group_id, rat, int(pr_order), role, int(now)))
    return dict(group_id=group_id, split_rationale=rat, group_spec_sha256=spec_sha256(grow['refined_spec']))


def task_group_id(db, task_id):
    if not available(db):
        return None
    row = db.execute('SELECT group_id FROM req_group_task WHERE task_id=?', (task_id,)).fetchone()
    return row[0] if row else None


def task_group_row(db, task_id):
    if not available(db):
        return None
    row = db.execute(
        'SELECT rgt.task_id,rgt.group_id,rgt.split_rationale,rgt.pr_order,rgt.role,rgt.attached_at,'
        ' rg.project,rg.title,rg.refined_spec,rg.original_quote,rg.split_criteria,'
        ' rg.status,rg.priority,rg.sort_key,rg.rev,rg.created_at,rg.updated_at'
        ' FROM req_group_task rgt JOIN req_group rg ON rg.id=rgt.group_id WHERE rgt.task_id=?',
        (task_id,),
    ).fetchone()
    if row is None:
        return None
    out = dict(row)
    out['group_spec_sha256'] = spec_sha256(out.get('refined_spec') or '')
    return out


def group_task_ids(db, group_id):
    """Return ordered list of task_ids belonging to group_id, or raise if groups unavailable."""
    if not available(db):
        raise GroupError('requirement_groups_unavailable', 'Requirement groups tables are not installed.')
    rows = db.execute('SELECT task_id FROM req_group_task WHERE group_id=? ORDER BY pr_order,task_id',
                      (group_id,)).fetchall()
    return [r[0] for r in rows]


def baseline_spec_sha(db, task_id, *, run_id=None):
    """Return the most recent recorded group_spec_sha256 baseline for task_id (claim/handoff/intake)."""
    best = None  # (happened_at, rowid, sha)
    rows = db.execute(
        "SELECT kind,run_id,happened_at,rowid,evidence_ref FROM event WHERE task_id=?"
        " AND source IN ('ai-op','ai-op-item')"
        " AND kind IN ('ai_claim','ai_handoff','ai_intake','ai_intake_item')"
        " ORDER BY happened_at DESC,rowid DESC LIMIT 32",
        (task_id,),
    ).fetchall()
    for r in rows:
        try:
            data = json.loads(r['evidence_ref'] or '{}')
        except ValueError:
            continue
        meta = data.get('m') if isinstance(data, dict) else None
        gsha = meta.get('group_spec_sha256') if isinstance(meta, dict) else None
        if not (isinstance(gsha, str) and HEX64.fullmatch(gsha)):
            continue
        cand = (r['happened_at'] or 0, r['rowid'] or 0, gsha)
        if run_id is not None and r['run_id'] == run_id and r['kind'] in ('ai_claim', 'ai_handoff'):
            best = cand
            break
        if best is None:
            best = cand
            if run_id is None:
                break

    has_pkt = db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='handoff_packet'").fetchone()
    if has_pkt:
        prow = db.execute(
            'SELECT created_at,body_json FROM handoff_packet WHERE task_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1',
            (task_id,),
        ).fetchone()
        if prow:
            try:
                body = json.loads(prow['body_json'] or '{}')
            except ValueError:
                body = {}
            rg = body.get('requirement_group') if isinstance(body, dict) else None
            gsha = rg.get('group_spec_sha256') if isinstance(rg, dict) else None
            if isinstance(gsha, str) and HEX64.fullmatch(gsha):
                pat = prow['created_at'] or 0
                if best is None or pat > best[0]:
                    return gsha
    return best[2] if best is not None else None


def check_spec_drift(db, task_id, *, run_id=None, expect_sha=None):
    """Return (spec_drifted: bool, group_row: dict | None)."""
    row = task_group_row(db, task_id)
    if row is None:
        return False, None
    cur = row['group_spec_sha256']
    if expect_sha is not None:
        return (expect_sha != cur), row
    base = baseline_spec_sha(db, task_id, run_id=run_id)
    return (base is not None and base != cur), row


def next_group_info(db, task_id):
    """Compact group summary for `next` candidates: {group_id, split_rationale, spec_drifted}."""
    drifted, row = check_spec_drift(db, task_id)
    if row is None:
        return None
    return dict(
        group_id=row['group_id'],
        split_rationale=_clip(row['split_rationale'], SPLIT_RATIONALE_LIMIT),
        spec_drifted=drifted,
    )


def validate_inline_group(inline, *, expect_sha=None):
    """Validate optional inline requirement_group when Direction 1 is absent or task is ungrouped."""
    if not isinstance(inline, dict):
        raise GroupError('invalid_input', 'requirement_group must be an object.', detail=dict(field='requirement_group'))
    unknown = sorted(set(inline) - INLINE_GROUP_KEYS)
    if unknown:
        raise GroupError('invalid_input', 'Unknown requirement_group fields.',
                         detail=dict(field='requirement_group', unknown=unknown))
    gid = inline.get('group_id')
    if gid is not None:
        if not isinstance(gid, str):
            raise GroupError('invalid_input', 'requirement_group.group_id must be a string.')
        _scan_text(gid, 'requirement_group.group_id')
        if not GROUP_ID.fullmatch(gid):
            raise GroupError('invalid_input', 'requirement_group.group_id has invalid format.')
    raw_spec = inline.get('refined_spec', '')
    if not isinstance(raw_spec, str):
        raise GroupError('invalid_input', f'requirement_group.refined_spec must be <= {REFINED_SPEC_LIMIT} printable chars.')
    refined = raw_spec.strip()
    if len(refined) <= max(REFINED_SPEC_LIMIT, 4096):
        _scan_text(refined, 'requirement_group.refined_spec')
    if len(refined) > REFINED_SPEC_LIMIT or _bad_ctrl(refined, allow_newlines=True):
        raise GroupError('invalid_input', f'requirement_group.refined_spec must be <= {REFINED_SPEC_LIMIT} printable chars.')

    raw_rat = inline.get('split_rationale', '')
    if not isinstance(raw_rat, str):
        raise GroupError('invalid_input', f'requirement_group.split_rationale must be <= {SPLIT_RATIONALE_LIMIT} printable chars.')
    split_rat = raw_rat.strip()
    if len(split_rat) <= max(SPLIT_RATIONALE_LIMIT, 4096):
        _scan_text(split_rat, 'requirement_group.split_rationale')
    if len(split_rat) > SPLIT_RATIONALE_LIMIT or _bad_ctrl(split_rat, allow_newlines=False):
        raise GroupError('invalid_input', f'requirement_group.split_rationale must be <= {SPLIT_RATIONALE_LIMIT} printable chars.')

    raw_quote = inline.get('original_quote')
    if raw_quote is None:
        quote_obj = None
    elif isinstance(raw_quote, str):
        quote_text = raw_quote.strip()
        if len(quote_text) <= 4096:
            _scan_text(quote_text, 'requirement_group.original_quote')
        if len(quote_text) > 4096 or _bad_ctrl(quote_text, allow_newlines=True):
            raise GroupError('invalid_input', 'requirement_group.original_quote contains invalid text.')
        quote_obj = dict(ref=f'group:{gid}#quote' if gid else 'inline:quote',
                         excerpt=_clip(quote_text, QUOTE_EXCERPT_LIMIT), sha256=spec_sha256(quote_text))
    elif isinstance(raw_quote, dict):
        q_unknown = sorted(set(raw_quote) - QUOTE_KEYS)
        if q_unknown:
            raise GroupError('invalid_input', 'Unknown original_quote fields.', detail=dict(unknown=q_unknown))
        qref = raw_quote.get('ref', f'group:{gid}#quote' if gid else 'inline:quote')
        qexc = raw_quote.get('excerpt', '')
        qsha = raw_quote.get('sha256')
        if not isinstance(qref, str) or not isinstance(qexc, str):
            raise GroupError('invalid_input', 'requirement_group.original_quote fields must be strings.')
        qref_s, qexc_s = qref.strip(), qexc.strip()
        if len(qref_s) <= 4096:
            _scan_text(qref_s, 'requirement_group.original_quote.ref')
        if len(qexc_s) <= 4096:
            _scan_text(qexc_s, 'requirement_group.original_quote.excerpt')
        if not (1 <= len(qref_s) <= 128) or _bad_ctrl(qref_s):
            raise GroupError('invalid_input', 'requirement_group.original_quote.ref is invalid.')
        if len(qexc_s) > QUOTE_EXCERPT_LIMIT or _bad_ctrl(qexc_s, allow_newlines=True):
            raise GroupError('invalid_input', 'requirement_group.original_quote.excerpt is invalid.')
        if qsha is None:
            qsha = spec_sha256(qexc_s)
        elif not (isinstance(qsha, str) and HEX64.fullmatch(qsha)):
            raise GroupError('invalid_input', 'requirement_group.original_quote.sha256 must be 64 lowercase hex chars.')
        quote_obj = dict(ref=qref_s, excerpt=qexc_s, sha256=qsha)
    else:
        raise GroupError('invalid_input', 'requirement_group.original_quote must be a string, object or null.')

    computed = spec_sha256(refined)
    raw_sha = inline.get('group_spec_sha256')
    if raw_sha is not None and not (isinstance(raw_sha, str) and HEX64.fullmatch(raw_sha)):
        raise GroupError('invalid_input', 'requirement_group.group_spec_sha256 must be 64 lowercase hex chars.')
    gsha = raw_sha or computed
    warnings = []
    if expect_sha is not None and expect_sha != gsha:
        warnings.append('group_spec_drifted')
    elif raw_sha is not None and refined and raw_sha != computed:
        warnings.append('group_spec_drifted')
    return dict(group_id=gid, refined_spec=refined, original_quote=quote_obj,
                split_rationale=split_rat, group_spec_sha256=gsha), warnings


def handoff_requirement_group(db, task_id, *, inline=None, run_id=None, expect_sha=None):
    """Build requirement_group block for tt.handoff.v1 (DB-authoritative when Direction 1 is attached)."""
    drifted, row = check_spec_drift(db, task_id, run_id=run_id, expect_sha=expect_sha)
    if row is not None:
        raw_spec = row.get('refined_spec') or ''
        raw_quote = row.get('original_quote') or ''
        raw_rat = row.get('split_rationale') or ''
        _scan_text(raw_spec, 'req_group.refined_spec')
        _scan_text(raw_quote, 'req_group.original_quote')
        _scan_text(raw_rat, 'req_group_task.split_rationale')
        if _bad_ctrl(raw_spec, allow_newlines=True) or _bad_ctrl(raw_quote, allow_newlines=True) or _bad_ctrl(raw_rat, allow_newlines=True):
            raise GroupError('invalid_input', 'Requirement group text contains disallowed control characters.')
        gid = row['group_id']
        obj = dict(
            group_id=gid,
            refined_spec=_clip(raw_spec, REFINED_SPEC_LIMIT),
            original_quote=dict(
                ref=f'group:{gid}#quote',
                excerpt=_clip(raw_quote, QUOTE_EXCERPT_LIMIT),
                sha256=spec_sha256(raw_quote),
            ),
            split_rationale=_clip(raw_rat, SPLIT_RATIONALE_LIMIT),
            group_spec_sha256=row['group_spec_sha256'],
        )
        return obj, (['group_spec_drifted'] if drifted else [])
    if inline is None:
        return None, []
    return validate_inline_group(inline, expect_sha=expect_sha)


def group_progress(db, task_id, metrics_fn, now):
    """Compute aggregate group progress for complete/block responses when task belongs to a req_group."""
    gid = task_group_id(db, task_id)
    if not gid:
        return None
    rows = db.execute(
        'SELECT t.* FROM req_group_task rgt JOIN task t ON t.id=rgt.task_id WHERE rgt.group_id=?'
        ' ORDER BY rgt.pr_order,t.id',
        (gid,),
    ).fetchall()
    closed = open_cnt = blocked = total_active_sec = total_rework_count = 0
    for r in rows:
        if r['state'] == 'closed':
            closed += 1
        else:
            open_cnt += 1
        if r['state'] in ('blocked', 'decision'):
            blocked += 1
        m = metrics_fn(db, r, now)
        total_active_sec += int(m.get('active_sec', 0))
        total_rework_count += int(m.get('rework_count', 0))
    return dict(
        group_id=gid,
        closed=closed,
        open=open_cnt,
        blocked=blocked,
        total_active_sec=total_active_sec,
        total_rework_count=total_rework_count,
    )
