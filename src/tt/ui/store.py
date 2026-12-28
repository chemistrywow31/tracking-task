"""Task controls and draft lifecycle. All mutations share a single transaction."""
import hashlib
import json
import math
from pathlib import Path
import re
from .. import catalog as catalog_module, metrics, migrate, paths, split_groups, task_parallel as scope_module
from ..model_dispatch import ModelSnapshot
from . import dbconn, sense
import sqlite3
import time
import unicodedata
from urllib.parse import parse_qsl, urlsplit
import uuid

# The only place catalog.py is loaded; track, server and routing use store['catalog'].
catalog = vars(catalog_module)
SEGMENTS = catalog['SEGMENTS']
HEADINGS = ('目標', '範圍', '不碰', '驗收', '依賴', paths.profile.get('original_heading','需求原文'))
TEMPLATE = ''.join(f'## {h}\n\n' for h in HEADINGS)
FIELDS = {
    'create': {'project','title'}, 'priority': {'priority'}, 'move': {'priority','before_id'},
    'pause': set(), 'resume': set(), 'draft/save': {'body'}, 'draft/unready': set(),
    'draft/ready': {'draft_rev','body_hash'}, 'draft/ack': {'version'},
    'draft/register': {'version'},
    'model/set': {'segment','harness','model','effort'}, 'model/reset': {'segment'}, 'model/defaults': {'force'},
    'parallel/set': {'segment','mode'}, 'parallel/scope': {'scope'}, 'model/chain_set': {'segment','links'}, 'model/chain_reset': {'segment'},
    # Stage E API writes (ui/parallel_api.action); same request_id / expected_ui_rev / event contract.
    'parallel/judge': {'harness','targets'}, 'parallel/retry': {'judge_request'},
    'parallel/manual': {'peers','verdict','reasons'}, 'spec/ready': {'expect_rev'},
}
PARALLEL_SET_MODES = ('parallel', 'serial', 'auto', 'inherit')
SRC = {'ui': 'ui', 'track-ui': 'cli', 'tt-default': 'tt-default'}
ROUTE_KEYS = ('harness','model','effort','label','origin','default_rule','updated_at','selectable','blocked_code',
              'locked','snapshot','claim_error')
CONFLICT = '其他操作已更新此任務，請重新整理'


class Error(Exception):
    def __init__(self, status, code, message, **fields):
        super().__init__(message)
        self.status = status
        self.payload = dict(code=code, message=message, **fields)


def require(condition, status=400, code='invalid', message='欄位格式錯誤', **fields):
    if not condition:
        raise Error(status, code, message, **fields)


def digest(value):
    return hashlib.sha256(value.encode('utf-8')).hexdigest()


SHORT_HEX = r'(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}'
HEX_ID = r'[0-9a-f]{40}|[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}'
SLUG = r'(?=[\w-]*[A-Za-z])(?:[a-z]+|[A-Z]+|\d+)(?:[-_](?:[a-z]+|[A-Z]+|\d+)){2,}'
PHONE_SAFE = re.compile(r'(?<![\w-])(?:' + HEX_ID + '|' + SHORT_HEX + r')(?![\w-])')
TOKEN_SAFE = re.compile(r'(?<![\w-])(?:' + HEX_ID + '|' + SLUG + r')(?![\w-])')
EMAIL = re.compile(r"[\w.!#$%&'*+/=?^_\x60{|}~-]+@[\w.-]+\.[A-Za-z]{2,}")
NOT_MAIL = re.compile(r'\.(?:png|jpe?g|gif|svg|webp)$', re.I)
PHONE = re.compile(r'(?<!\d)(?:\+(?:[ ()-]*\d){8,15}|0(?:[ ()-]*\d){8,9})(?!\d)')
KEY = re.compile(r'-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:sk-|ghp_|github_pat_)[\w-]{12,}'
                 r'|(?<![A-Za-z0-9])(?:[A-Za-z0-9]+[_-]){0,3}(?:token|secret|password|passwd|api[_-]?key)["\']?\s*[:=]\s*\S', re.I)
BEARER = re.compile(r'\b(?i:bearer|basic)\s+(?=[A-Za-z0-9._~+/-][A-Za-z0-9._~+/-]*[0-9A-Z])[A-Za-z0-9._~+/-]{12,}')
URL_KEY = re.compile(r'token(?!s)|secret|password|passwd|api_?key|^(?:key|sig|signature|auth)$')


def scan(value):
    issues = []
    for line, s in enumerate(value.splitlines(), 1):
        kinds = []
        if any(not ((re.search(r'(?<![\w.%+-])git@', m.group()) and re.match(r':[A-Za-z0-9._~-]*/', s[m.end():])) or NOT_MAIL.search(m.group())) for m in EMAIL.finditer(s)):
            kinds.append('email')
        if PHONE.search(PHONE_SAFE.sub(lambda m: ' ' * len(m.group()), s)):
            kinds.append('電話')
        masked = TOKEN_SAFE.sub(lambda m: ' ' * len(m.group()), s)
        if KEY.search(s) or BEARER.search(s) or any(
                re.search('[a-zA-Z]', m.group()) and re.search('[0-9]', m.group())
                and not re.match(r'\.md(?![\w.])', s[m.end():])  # a file name such as x-20261211.md
                for m in re.finditer(r'[a-zA-Z0-9_-]{32,}', masked)):
            kinds.append('金鑰／長 token')
        for url in re.findall(r'https?://[^\s<>]+', s, re.I):
            try:
                parts = urlsplit(url)
                params = parse_qsl(parts.query) + parse_qsl(parts.fragment)
                if parts.username is not None or any(URL_KEY.search(k.lower().replace('-', '_')) and v for k, v in params):
                    kinds.append('帶憑證 URL')
                    break
            except ValueError:
                continue
        issues.extend(dict(line=line, type=kind) for kind in kinds)
    return issues


def connection(path, readonly=False):
    if readonly:
        db = dbconn.reader(path, isolation_level=None)  # never mode=ro beside in-process writers: see dbconn
    else:
        db = sqlite3.connect(Path(path).resolve().as_uri() + '?mode=rw', uri=True,
                             isolation_level=None, timeout=.25)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA foreign_keys=ON')
    return db


SUMMARY = """SELECT t.id,t.project,t.title,t.state,t.priority,t.sort_key,t.paused,t.paused_at,
 t.driver,t.term,t.wait_for,t.last_at,t.last_action,t.next_action,t.ui_rev,d.status AS draft_status,
 coalesce(w.attempts>0 OR w.batch_id IS NOT NULL,0) AS claimed,t.segment
 FROM task t LEFT JOIN task_draft d ON d.task_id=t.id LEFT JOIN wake w ON
 w.task_id=t.id AND w.reason='DRAFT_READY' AND w.condition_key='draft:v'||d.ready_version"""


def rows(db, sql, args=()):
    return [dict(r) for r in db.execute(sql, args)]


def load_catalog(path):
    """Catalog dict, or the CatalogError raised while reading it."""
    try:
        return catalog['load'](path)
    except catalog['CatalogError'] as exc:
        return exc


def catalog_failure(exc):
    return Error(503, exc.code, exc.message, detail=exc.detail)


def label(cat, harness, model, effort):
    return catalog['label'](cat if isinstance(cat, dict) else None, harness, model, effort)


def snapshot_view(cat, c):
    return dict(harness=c['harness'], model=c['model'], effort=c['effort'], label=label(cat, c['harness'], c['model'], c['effort']),
                cli_model=c['cli_model'], catalog_version=c['catalog_version'], locked_at=c['locked_at'], run_id=c['run_id'])


def segment_locked(db, task, segment, snap, leased_wakes=None):
    """§4.7: leased and not yet dispatched, or the dispatched run is still this segment's live run."""
    if snap is None:
        return False
    if snap['run_id'] is None:
        if leased_wakes is not None:
            return (snap['task_id'], snap['reason'], snap['condition_key']) in leased_wakes
        return bool(db.execute("""SELECT 1 FROM wake WHERE task_id=? AND reason=? AND condition_key=? AND delivery='leased'""",
                               (snap['task_id'], snap['reason'], snap['condition_key'])).fetchone())
    return (snap['run_id'] == task['run_id'] and task['state'] != 'closed'
            and (task['segment'] or 'dev') == segment)


def _preload_task_context(db, key):
    """Batch-load routing, claim, wake, parallel, and dependency counts in O(1) SQL queries."""
    args = (key,) if key else ()
    w_tid = ' WHERE task_id=?' if key else ''
    and_tid = ' AND task_id=?' if key else ''
    model_settings = {}
    for r in db.execute('SELECT * FROM task_model' + w_tid, args):
        model_settings.setdefault(r['task_id'], {})[r['segment']] = r
    locked_claims = {}
    for r in db.execute(
        "SELECT * FROM (SELECT *, row_number() OVER ("
        "PARTITION BY task_id, segment ORDER BY locked_at DESC, rowid DESC) AS _rn "
        "FROM model_claim WHERE status='locked'" + and_tid + ") WHERE _rn=1",
        args,
    ):
        locked_claims[(r['task_id'], r['segment'])] = r
    blocked_claims = {}
    for r in db.execute(
        "SELECT task_id, segment, error_code FROM ("
        "SELECT c.task_id, c.segment, c.error_code, row_number() OVER ("
        "PARTITION BY c.task_id, c.segment ORDER BY c.claimed_at DESC, c.rowid DESC) AS _rn "
        "FROM model_claim c JOIN wake w USING (task_id, reason, condition_key) "
        "WHERE c.status='blocked' AND w.delivery='leased'" + (' AND c.task_id=?' if key else '') +
        ") WHERE _rn=1",
        args,
    ):
        blocked_claims[(r['task_id'], r['segment'])] = r['error_code']
    leased_wakes = (
        {(r[0], r[1], r[2]) for r in db.execute(
            "SELECT task_id, reason, condition_key FROM wake WHERE delivery='leased'" + and_tid,
            args,
        )}
        if any(s['run_id'] is None for s in locked_claims.values()) else set()
    )
    seg_parallel = {
        (r[0], r[1]): r[2]
        for r in db.execute('SELECT task_id, segment, mode FROM task_parallel' + w_tid, args)
    }
    dep_total = dict(db.execute(
        'SELECT child, count(*) FROM dep' + (' WHERE child=?' if key else '') + ' GROUP BY child',
        args,
    ))
    return dict(
        model_settings=model_settings,
        locked_claims=locked_claims,
        blocked_claims=blocked_claims,
        leased_wakes=leased_wakes,
        seg_parallel=seg_parallel,
        dep_total=dep_total,
        selectable_cache={},
    )


def _parallel_effective_batch(task, cat, seg_parallel, dep_total, unmet_count):
    """Batched equivalent of parallel_effective() using preloaded maps (0 SQL)."""
    raw = (catalog['_raw_routing'](cat) if isinstance(cat, dict) else {}).get('parallel') or {}
    tid, task_mode = task['id'], task['parallel_mode']
    out = {}
    for seg in SEGMENTS:
        seg_mode = seg_parallel.get((tid, seg))
        if seg_mode is not None:
            mode, source = seg_mode, 'segment'
        elif task_mode is not None:
            mode, source = task_mode, 'task'
        elif raw.get(seg) is not None:
            mode, source = raw[seg], 'catalog'
        else:
            mode, source = catalog['BUILTIN_PARALLEL'][seg], 'builtin'
        if mode == 'auto':
            value, reason = ('serial', 'auto_has_depends_on') if dep_total > 0 else ('parallel', 'auto_no_depends_on')
        else:
            value, reason = mode, 'explicit'
        out[seg] = dict(value=value, mode=mode, source=source, reason=reason,
                        depends_on=dict(total=dep_total, unmet=unmet_count))
    return out


def routes(db, task, cat, now, history=False, ctx=None):
    """The 12-key route object per segment (§5.3) for one task row (id, project, state, run_id, segment)."""
    tid = task['id']
    if ctx is None:
        settings = {r['segment']: r for r in db.execute('SELECT * FROM task_model WHERE task_id=?', (tid,))}
        leased_wakes = None
        sel_cache = None
    else:
        settings = ctx['model_settings'].get(tid, {})
        leased_wakes = ctx['leased_wakes']
        sel_cache = ctx['selectable_cache']
    out = {}
    for seg in SEGMENTS:
        r = settings.get(seg)
        if ctx is None:
            snap = db.execute("""SELECT * FROM model_claim WHERE task_id=? AND segment=? AND status='locked'
                ORDER BY locked_at DESC, rowid DESC LIMIT 1""", (tid, seg)).fetchone()
            blocked = db.execute("""SELECT c.error_code FROM model_claim c JOIN wake w USING (task_id,reason,condition_key)
                WHERE c.task_id=? AND c.segment=? AND c.status='blocked' AND w.delivery='leased'
                ORDER BY c.claimed_at DESC, c.rowid DESC LIMIT 1""", (tid, seg)).fetchone()
            claim_error = blocked[0] if blocked else None
        else:
            snap = ctx['locked_claims'].get((tid, seg))
            claim_error = ctx['blocked_claims'].get((tid, seg))
        view = dict.fromkeys(ROUTE_KEYS)
        view.update(label='未設定', locked=segment_locked(db, task, seg, snap, leased_wakes=leased_wakes),
                    snapshot=snapshot_view(cat, snap) if snap else None, claim_error=claim_error)
        if r:
            view.update(harness=r['harness'], model=r['model'], effort=r['effort'], origin=catalog['effective_origin'](r),
                        default_rule=r['default_rule'], updated_at=r['updated_at'],
                        label=label(cat, r['harness'], r['model'], r['effort']))
            if isinstance(cat, dict):
                if sel_cache is not None:
                    sk = (r['harness'], r['model'], r['effort'], task['project'])
                    pair = sel_cache.get(sk)
                    if pair is None:
                        check = catalog['selectable'](cat, r['harness'], r['model'], r['effort'], task['project'], now)
                        pair = (check['selectable'], check['code'])
                        sel_cache[sk] = pair
                    view.update(selectable=pair[0], blocked_code=pair[1])
                else:
                    check = catalog['selectable'](cat, r['harness'], r['model'], r['effort'], task['project'], now)
                    view.update(selectable=check['selectable'], blocked_code=check['code'])
        if history:
            view['history'] = [dict(status=c['status'], reason=c['reason'], condition_key=c['condition_key'],
                                    harness=c['harness'], model=c['model'], effort=c['effort'],
                                    label=label(cat, c['harness'], c['model'], c['effort']) if c['harness'] else None,
                                    cli_model=c['cli_model'], catalog_version=c['catalog_version'], error_code=c['error_code'],
                                    claimed_at=c['claimed_at'], locked_at=c['locked_at'], run_id=c['run_id'])
                               for c in db.execute("""SELECT * FROM model_claim WHERE task_id=? AND segment=?
                                   ORDER BY claimed_at DESC, rowid DESC LIMIT 5""", (tid, seg))]
        out[seg] = view
    return out


def _project_roster(db, task_projects=(), has_project=None):
    if has_project is None:
        has_project = db.execute(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project'"
        ).fetchone() is not None
    archived = []
    meta = {}
    if has_project:
        for r in db.execute('SELECT id, label, description, archived FROM project ORDER BY id'):
            pid = r['id']
            is_arch = bool(r['archived'])
            if is_arch:
                archived.append(pid)
            lbl = (r['label'] or '').strip()
            meta[pid] = dict(
                id=pid,
                label=lbl or pid,
                description=r['description'] or '',
                archived=is_arch,
            )
    for pid in sorted({p for p in task_projects if p}):
        if pid not in meta:
            meta[pid] = dict(id=pid, label=pid, description='', archived=False)
    return archived, {k: meta[k] for k in sorted(meta)}


def _archived_projects(db, has_project=None):
    return _project_roster(db, (), has_project)[0]


def _load_formal_groups_for_ids(db, task_ids=None, group_ids=None):
    """Read-only batch loader for req_group_task + req_group metadata."""
    gmap = {}
    formal_groups = {}
    if task_ids is None and group_ids is None:
        for r in db.execute(
            """SELECT r.task_id, r.group_id, g.title AS group_title, g.project AS group_project,
                      g.status AS group_status, g.priority AS group_priority, g.rev AS group_rev,
                      g.refined_spec, g.original_quote, g.split_criteria,
                      r.split_rationale, r.pr_order, r.role, r.attached_at
               FROM req_group_task r JOIN req_group g ON g.id=r.group_id"""
        ):
            gmap[r['task_id']] = dict(r)
        for r in db.execute(
            """SELECT id, project, title, status, priority, rev,
                      refined_spec, original_quote, split_criteria
               FROM req_group"""
        ):
            formal_groups[r['id']] = dict(r)
        return gmap, formal_groups

    tids = sorted({str(t) for t in (task_ids or ()) if t})
    gids = {str(g) for g in (group_ids or ()) if g}
    if tids:
        for i in range(0, len(tids), 500):
            chunk = tids[i:i + 500]
            ph = ','.join('?' * len(chunk))
            for r in db.execute(
                f"""SELECT r.task_id, r.group_id, g.title AS group_title, g.project AS group_project,
                           g.status AS group_status, g.priority AS group_priority, g.rev AS group_rev,
                           g.refined_spec, g.original_quote, g.split_criteria,
                           r.split_rationale, r.pr_order, r.role, r.attached_at
                    FROM req_group_task r JOIN req_group g ON g.id=r.group_id
                    WHERE r.task_id IN ({ph})""",
                tuple(chunk),
            ):
                row_d = dict(r)
                gmap[row_d['task_id']] = row_d
                gids.add(row_d['group_id'])
    if gids:
        sorted_gids = sorted(gids)
        for i in range(0, len(sorted_gids), 500):
            chunk = sorted_gids[i:i + 500]
            ph = ','.join('?' * len(chunk))
            for r in db.execute(
                f"""SELECT r.task_id, r.group_id, g.title AS group_title, g.project AS group_project,
                           g.status AS group_status, g.priority AS group_priority, g.rev AS group_rev,
                           g.refined_spec, g.original_quote, g.split_criteria,
                           r.split_rationale, r.pr_order, r.role, r.attached_at
                    FROM req_group_task r JOIN req_group g ON g.id=r.group_id
                    WHERE r.group_id IN ({ph})""",
                tuple(chunk),
            ):
                gmap[r['task_id']] = dict(r)
            for r in db.execute(
                f"""SELECT id, project, title, status, priority, rev,
                           refined_spec, original_quote, split_criteria
                    FROM req_group WHERE id IN ({ph})""",
                tuple(chunk),
            ):
                formal_groups[r['id']] = dict(r)
    return gmap, formal_groups


def _has_scan_issues(text, chunk=640, overlap=256):
    """Run ``scan`` in fixed sliding windows so long single lines stay strictly O(N)."""
    n = len(text)
    if n <= chunk:
        return bool(scan(text))
    step = chunk - overlap
    pos = 0
    while pos < n:
        if scan(text[pos:pos + chunk]):
            return True
        if pos + chunk >= n:
            break
        pos += step
    return False


def _scrub_card_block(value, limit):
    """Scrub secrets and home paths via shared ``sense.scrub_line`` before bounding multiline card text."""
    if not isinstance(value, str) or limit <= 0:
        return ''
    out = []
    total = 0
    for raw_ln in value.replace('\r\n', '\n').replace('\r', '\n').splitlines():
        clean_ln = sense.scrub_line(' '.join(raw_ln.split()))
        if not clean_ln:
            if out and out[-1] != '':
                out.append('')
                total += 1
            continue
        rem = max(0, limit - total)
        if rem <= 0:
            break
        bounded = clean_ln[:rem + 256] if len(clean_ln) > rem + 256 else clean_ln
        if bounded and _has_scan_issues(bounded):
            clean_ln = '[redacted]'
        if len(clean_ln) > rem:
            out.append(clean_ln[:rem].rstrip())
            break
        out.append(clean_ln)
        total += len(clean_ln) + 1
    return '\n'.join(out).strip()


def _load_open_cards(db, task_id, has_card_table, *, task_state=None):
    """Read-only loader for scrubbed open decision/confirmation cards on single-task detail."""
    if not has_card_table or not task_id or task_state == 'closed':
        return []
    in_decision = task_state in ('decision', 'needs-you', 'needs_you') or task_state is None
    scope_sql = '' if in_decision else " AND action_scope != 'decision'"
    out = []
    for r in db.execute(
        f"""SELECT id, action_scope, question, options, advice, reason, fallback, due_at, rev
           FROM card WHERE task_id=? AND status='open'{scope_sql} ORDER BY due_at ASC, id ASC LIMIT 20""",
        (task_id,),
    ):
        advice = _scrub_card_block(r['advice'] or '', 400)
        raw_opts = r['options']
        parsed_opts = []
        if isinstance(raw_opts, str) and raw_opts.strip():
            try:
                parsed_opts = json.loads(raw_opts)
            except ValueError:
                parsed_opts = []
        elif isinstance(raw_opts, list):
            parsed_opts = raw_opts
        clean_opts = []
        if isinstance(parsed_opts, list):
            for item in parsed_opts[:12]:
                if isinstance(item, str):
                    lbl = _scrub_card_block(item, 160)
                    if lbl:
                        clean_opts.append({'label': lbl, 'detail': '', 'recommended': bool(advice and lbl == advice)})
                elif isinstance(item, dict):
                    lbl = _scrub_card_block(str(item.get('label') or item.get('value') or item.get('id') or item.get('title') or ''), 160)
                    if not lbl:
                        continue
                    det = _scrub_card_block(str(item.get('detail') or item.get('description') or item.get('summary') or ''), 800)
                    rec = item.get('recommended') is True or bool(advice and lbl == advice)
                    clean_opts.append({'label': lbl, 'detail': det, 'recommended': rec})
        out.append({
            'id': r['id'],
            'action_scope': r['action_scope'] or '',
            'question': _scrub_card_block(r['question'] or '', 1600),
            'reason': _scrub_card_block(r['reason'] or '', 1600),
            'advice': advice,
            'fallback': _scrub_card_block(r['fallback'] or '', 400),
            'options': clean_opts,
            'due_at': r['due_at'],
            'rev': int(r['rev'] or 0),
        })
    return out


def read(db, key=None, view='tasks', catalog_path=None, now=None, *, full_requirement=False, full_model=False, model_options=None):
    if view == 'drafts':
        return rows(db, """SELECT t.id,t.project,d.status,d.ready_version,d.updated_at
            FROM task_draft d JOIN task t ON t.id=d.task_id ORDER BY updated_at DESC,t.id""")
    if view == 'draft':
        row = db.execute("""SELECT d.*,t.ui_rev,coalesce(w.attempts>0 OR w.batch_id IS NOT NULL,0) AS claimed
          FROM task_draft d JOIN task t ON t.id=d.task_id LEFT JOIN wake w ON w.task_id=t.id AND
          w.reason='DRAFT_READY' AND w.condition_key='draft:v'||d.ready_version WHERE d.task_id=?""", (key,)).fetchone()
        require(row,404,'missing','無草稿')
        return dict(row, body_hash=digest(row['body']))
    now = int(time.time()) if now is None else now
    tasks = rows(db, SUMMARY + (' WHERE t.id=?' if key else '') + ' ORDER BY priority,sort_key,t.id', (key,) if key else ())
    if not tasks:
        if key is None:
            archived_projects, project_meta = _project_roster(db)
            return dict(tasks=[], projects=[], archived_projects=archived_projects, project_meta=project_meta)
        require(tasks,404,'missing','找不到任務')
    unmet = {}
    for u in db.execute('SELECT * FROM unmet' + (' WHERE child=?' if key else ''), (key,) if key else ()):
        unmet.setdefault(u['child'], []).append(dict(u))
    cat = load_catalog(catalog_path)
    live = {r['id']: r for r in db.execute(
        'SELECT id,project,title,state,run_id,segment,paused,handoff_ref,parallel_mode,runner,last_at,sort_key,term FROM task' + (' WHERE id=?' if key else ''),
        (key,) if key else ())}
    opt_tables = {r[0] for r in db.execute(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('req_group','req_group_task','harness_session','project','card')"
    )}
    has_groups = {'req_group', 'req_group_task'} <= opt_tables
    has_hs = 'harness_session' in opt_tables
    # Read-only split-PR & formal requirement index (single pass, zero DB writes).
    if key is None:
        gmap, formal_groups = _load_formal_groups_for_ids(db) if has_groups else ({}, {})
        split_rows_by_id = live
        split_rows = list(live.values())
    else:
        split_rows_by_id = {key: live[key]}
        # Batch-load all split-linked tasks in one O(1) query so ancestor traversal happens purely in memory.
        for srow in db.execute(
            "SELECT id,project,title,state,sort_key,last_at,handoff_ref FROM task "
            "WHERE handoff_ref IS NOT NULL AND (handoff_ref LIKE '%parent=%' OR handoff_ref LIKE '%group_id=%')"
        ):
            split_rows_by_id.setdefault(srow['id'], srow)
        meta_cache = {tid: split_groups.parse_meta(r['handoff_ref']) for tid, r in split_rows_by_id.items()}
        cand_gids = set()
        extra_parents = set()
        visited_anc = {key}
        cur = key
        while cur:
            cmeta = meta_cache.get(cur) or {}
            cg = (cmeta.get('group_id') or '').strip()
            if cg:
                cand_gids.add(cg)
            nxt = split_groups.clean_parent_id(cmeta.get('parent'))
            if not nxt or nxt in visited_anc:
                break
            visited_anc.add(nxt)
            if nxt not in split_rows_by_id:
                extra_parents.add(nxt)
                break
            cur = nxt
        for smeta in meta_cache.values():
            sp = split_groups.clean_parent_id(smeta.get('parent'))
            if sp and sp not in split_rows_by_id:
                extra_parents.add(sp)
            sg = (smeta.get('group_id') or '').strip()
            if sg and sg not in split_rows_by_id:
                extra_parents.add(sg)
        if extra_parents:
            sorted_ep = sorted(extra_parents)
            for i in range(0, len(sorted_ep), 500):
                chunk = sorted_ep[i:i + 500]
                ph = ','.join('?' * len(chunk))
                for prow in db.execute(
                    f'SELECT id,project,title,state,sort_key,last_at,handoff_ref FROM task WHERE id IN ({ph})',
                    tuple(chunk),
                ):
                    split_rows_by_id.setdefault(prow['id'], prow)
                    pmeta = split_groups.parse_meta(prow['handoff_ref'])
                    pg = (pmeta.get('group_id') or '').strip()
                    if pg and prow['id'] in visited_anc:
                        cand_gids.add(pg)
        if has_groups:
            gmap, formal_groups = _load_formal_groups_for_ids(
                db, task_ids=list(split_rows_by_id.keys()), group_ids=cand_gids,
            )
            missing_member_ids = [mid for mid in gmap if mid not in split_rows_by_id]
            if missing_member_ids:
                sorted_mm = sorted(missing_member_ids)
                for i in range(0, len(sorted_mm), 500):
                    chunk = sorted_mm[i:i + 500]
                    ph = ','.join('?' * len(chunk))
                    for mrow in db.execute(
                        f'SELECT id,project,title,state,sort_key,last_at,handoff_ref FROM task WHERE id IN ({ph})',
                        tuple(chunk),
                    ):
                        split_rows_by_id.setdefault(mrow['id'], mrow)
        else:
            gmap, formal_groups = {}, {}
        split_rows = list(split_rows_by_id.values())
    req_index = split_groups.build_requirement_index(
        split_rows,
        formal_group_map=gmap,
        formal_groups=formal_groups,
        detail_ids=(key,) if key is not None else None,
    )
    split_map = req_index['split_map']
    models = ModelSnapshot(db, task_id=key, **(model_options or {}))
    ctx = _preload_task_context(db, key)
    sctx = sense.preload_sense_context(db, key, has_harness_session=has_hs)
    all_states = {r_id: r['state'] for r_id, r in live.items()} if key is None else None
    for t in tasks:
        tid = t['id']
        u_list = unmet.get(tid, [])
        t['unmet'] = u_list
        if not full_model or key is None:
            t['effective_model_config'] = models.resolve(live[tid])
        else:
            t.update(models.resolve(live[tid], detail=True))
        t['routes'] = routes(db, live[tid], cat, now, history=key is not None, ctx=ctx)
        # Stage C (§5.3): new keys beside `routes`; the 12-key segment views stay unchanged.
        t['parallel'] = _parallel_effective_batch(live[tid], cat, ctx['seg_parallel'], ctx['dep_total'].get(tid, 0), len(u_list))
        t['route_fallback'] = {seg: route_fallback(cat, ctx['locked_claims'].get((tid, seg))) for seg in SEGMENTS}
        t.update(sense.enrich_task(
            live[tid], now,
            dep_unmet=sctx['dep_unmet'].get(tid, ()),
            session=sctx['sessions'].get(tid),
            task_states=all_states,
            db=None if key is None else db,
        ))
        sinfo = split_map.get(tid)
        if has_groups or (sinfo and sinfo.get('group_id')):
            t['group_id'] = sinfo['group_id'] if sinfo else None
            t['group_title'] = sinfo['group_title'] if sinfo else None
            t['split_rationale'] = sinfo['split_rationale'] if sinfo else ''
            t['pr_order'] = sinfo['pr_order'] if sinfo else None
        if sinfo:
            if sinfo.get('pr'):
                t['pr'] = sinfo['pr']
            if sinfo.get('merge_sha'):
                t['merge_sha'] = sinfo['merge_sha']
            if sinfo.get('group_source'):
                t['group_source'] = sinfo['group_source']
            if sinfo.get('split_children_count'):
                t['split_children_count'] = sinfo['split_children_count']
        t['requirement'] = (
            req_index['detail_by_id'].get(tid)
            if (key is not None and full_requirement)
            else req_index['summary_by_id'].get(tid)
        )
    if key is None:
        task_projects = sorted({t['project'] for t in tasks})
        archived_projects, project_meta = _project_roster(db, task_projects, 'project' in opt_tables)
        return dict(
            tasks=tasks,
            projects=task_projects,
            archived_projects=archived_projects,
            project_meta=project_meta,
        )
    ok = isinstance(cat, dict)
    summarized = ('ui', 'track-ui', *paths.source_aliases('tt-default'), *paths.source_aliases('tt-model-fallback'))
    g = gmap.get(key) if has_groups else None
    s_cur = split_map.get(key)
    req_full = req_index['detail_by_id'].get(key)
    if g:
        group_info = dict(
            id=g['group_id'], project=g['group_project'], title=g['group_title'], status=g['group_status'],
            priority=g['group_priority'], rev=g['group_rev'], refined_spec=g['refined_spec'],
            original_quote=g['original_quote'], split_criteria=g['split_criteria'],
            split_rationale=g['split_rationale'], pr_order=g['pr_order'], role=g['role'],
            attached_at=g['attached_at'], source='formal',
        )
        if req_full:
            group_info.update(
                parent_id=req_full['parent_id'],
                parent_title=req_full['parent_title'],
                parent_exists=req_full['parent_exists'],
                root_task_id=req_full['root_task_id'],
                root_task_title=req_full['root_task_title'],
                root_exists=req_full['root_exists'],
                has_original_quote=req_full['has_original_quote'],
                order_index=req_full['order_index'],
                order_total=req_full['order_total'],
                order_label=req_full['order_label'],
                completed_count=req_full['completed_count'],
                direct_order_index=req_full['direct_order_index'],
                direct_order_total=req_full['direct_order_total'],
                members=req_full['members'],
            )
    elif s_cur and s_cur.get('group_id'):
        fg_meta = req_index['formal_meta_by_gid'].get(str(s_cur['group_id']))
        root_id = req_full['root_task_id'] if req_full else (s_cur['parent'] or None)
        parent_row = (
            split_rows_by_id.get(root_id) if root_id else None
        ) or split_rows_by_id.get(s_cur['parent']) or split_rows_by_id.get(s_cur['group_id'])
        group_info = {
            'id': s_cur['group_id'],
            'project': (fg_meta['project'] if fg_meta and fg_meta.get('project') else None)
            or (parent_row['project'] if parent_row else tasks[0]['project']),
            'title': s_cur['group_title'] or s_cur['group_id'],
            'status': (fg_meta['status'] if fg_meta and fg_meta.get('status') else None)
            or ('done' if (parent_row and parent_row['state'] == 'closed') else 'active'),
            'priority': (fg_meta['priority'] if fg_meta and fg_meta.get('priority') is not None else tasks[0]['priority']),
            'rev': (fg_meta['rev'] if fg_meta and fg_meta.get('rev') is not None else 1),
            'refined_spec': req_full['refined_spec'] if req_full else '',
            'original_quote': req_full['original_quote'] if req_full else '',
            'split_criteria': req_full['split_criteria'] if req_full else '',
            'split_rationale': s_cur['split_rationale'] or '',
            'pr_order': s_cur['pr_order'],
            'role': None,
            'attached_at': None,
            'parent_id': req_full['parent_id'] if req_full else (s_cur['parent'] or None),
            'parent_title': req_full['parent_title'] if req_full else '',
            'parent_exists': req_full['parent_exists'] if req_full else False,
            'root_task_id': req_full['root_task_id'] if req_full else (s_cur['parent'] or None),
            'root_task_title': req_full['root_task_title'] if req_full else '',
            'root_exists': req_full['root_exists'] if req_full else False,
            'has_original_quote': req_full['has_original_quote'] if req_full else False,
            'order_index': req_full['order_index'] if req_full else None,
            'order_total': req_full['order_total'] if req_full else 0,
            'order_label': req_full['order_label'] if req_full else '',
            'completed_count': req_full['completed_count'] if req_full else 0,
            'direct_order_index': req_full['direct_order_index'] if req_full else None,
            'direct_order_total': req_full['direct_order_total'] if req_full else None,
            'members': req_full['members'] if req_full else [],
            'source': 'split',
        }
    else:
        group_info = None
    task_metrics = metrics.task_metrics_view(db, dict(live[key]), now=now) if metrics.supported(db) else None
    out = dict(tasks[0], dependencies=rows(db, """SELECT d.*, m.name IS NOT NULL AS met FROM dep d
        LEFT JOIN milestone m ON (m.task_id,m.name,m.scope)=(d.parent,d.needs,d.scope)
        WHERE d.parent=? OR d.child=?""", (key,key)), events=rows(db, """SELECT source,kind,happened_at,
        CASE WHEN source IN ("""+','.join('?'*len(summarized))+""") THEN evidence_ref END AS summary FROM event
        WHERE task_id=? ORDER BY happened_at DESC,rowid DESC LIMIT 30""", (*summarized, key)),
        catalog_status='ok' if ok else cat.code,
        catalog_message=None if ok else cat.message,
        route_defaults={seg: catalog['default_view'](cat, tasks[0]['project'], seg, now) for seg in SEGMENTS} if ok else None,
        parallel_settings=parallel_settings(db, key), fallback=fallback_detail(db, live[key], cat, now),
        group=group_info, metrics=task_metrics,
        open_cards=_load_open_cards(db, key, 'card' in opt_tables, task_state=tasks[0]['state']))
    if not full_requirement:
        out['requirement_detail'] = req_full
    return out


def move(db, task, priority, before, action):
    require(type(priority) is int and 0 <= priority <= 3)
    old = task['priority']
    if action == 'priority' and old == priority:
        return
    def group(p):
        return list(db.execute('SELECT id,sort_key FROM task WHERE priority=? ORDER BY sort_key,id',(p,)))
    old_ids = [r['id'] for r in group(old)]
    src = old_ids.index(task['id'])
    target = [r for r in group(priority) if r['id'] != task['id']]
    ids = [r['id'] for r in target]
    require(before is None or before in ids,409,'position',CONFLICT)
    pos = ids.index(before) if before else len(ids)
    if old == priority and src == pos:
        return
    def midpoint(keys):
        if not keys:
            return 0
        if pos == 0:
            v = keys[0] - 1024
        elif pos == len(keys):
            v = keys[-1] + 1024
        else:
            v = keys[pos-1]/2 + keys[pos]/2
        if math.isfinite(v) and (not pos or keys[pos-1]<v) and (pos==len(keys) or v<keys[pos]):
            return v
    sort = midpoint([r['sort_key'] for r in target])
    if sort is None:
        keys = [1024*i for i in range(len(target))]
        db.executemany('UPDATE task SET sort_key=? WHERE id=?', zip(keys,ids))
        sort = midpoint(keys)
    db.execute('UPDATE task SET priority=?,sort_key=? WHERE id=?',(priority,sort,task['id']))
    return f'P{old} → P{priority}' if action=='priority' else f'P{old}/{src+1} → P{priority}/{pos+1}'


def enqueue_wake(db, key, reason, condition_key, now):
    """Idempotent local enqueue shared by draft hand-in (DRAFT_READY, draft:vN) and the spec hand-off
    (ready, decimal new rev). The first insert for a key wins; later calls are no-ops."""
    return db.execute("""INSERT OR IGNORE INTO wake(task_id,reason,condition_key,delivery,retry_at)
        VALUES (?,?,?,'pending',?)""", (key, reason, condition_key, now)).rowcount


def insert_wake(db, key, version, now):
    enqueue_wake(db, key, 'DRAFT_READY', f'draft:v{version}', now)


def repair(db, now):
    if db.execute("""SELECT 1 FROM task_draft d JOIN wake w ON w.task_id=d.task_id
      AND w.reason='DRAFT_READY' AND w.condition_key='draft:v'||d.ready_version
      WHERE d.status='ready' AND w.delivery IN ('acked','obsolete') LIMIT 1""").fetchone():
        raise ValueError('交稿狀態與既有回執不符')
    for row in db.execute("SELECT task_id,ready_version FROM task_draft WHERE status='ready'"):
        insert_wake(db, *row, now)


def register(db, key, d, version, now):
    """§4.8 draft → ready. Never reads the model catalog."""
    require(type(version) is int)
    evidence = f'draft → ready v{version}'
    if db.execute("SELECT 1 FROM event WHERE task_id=? AND kind='ui_draft_register' AND evidence_ref=?",
                  (key, evidence)).fetchone():
        return None
    row = db.execute('SELECT state, paused FROM task WHERE id=?', (key,)).fetchone()
    require(row['state'] == 'draft', 409, 'register_invalid', '任務不在草稿狀態')
    require(d['status'] == 'consumed' and d['ready_hash'] == d['body_hash'], 409, 'not_consumed', '草稿尚未由派工者確認領取')
    require(version == d['ready_version'], 409, 'version', '版本不符')
    require(not db.execute('SELECT 1 FROM unmet WHERE child=?', (key,)).fetchone(), 409, 'unmet_dependency', '尚有未達成的前置依賴')
    require(db.execute("""UPDATE task SET state='ready', segment='spec', rev=rev+1, wait_for=NULL,
        next_action='派工規格段', last_action='draft-register', last_at=?, check_at=? WHERE id=? AND state='draft'""",
                       (now, now, key)).rowcount == 1, 409, 'register_invalid', '任務不在草稿狀態')
    metrics.on_transition(db, key, event_kind='ui_draft_register', prev_state='draft', new_state='ready',
                          prev_paused=row['paused'], new_paused=row['paused'], now=now)
    return evidence


def draft_action(db, key, action, params, now):
    d = read(db,key,'draft')
    status, version = d['status'], d['ready_version']
    wake_args = (key, f'draft:v{version}')
    wake_filter = " WHERE task_id=? AND reason='DRAFT_READY' AND condition_key=?"
    if action == 'draft/save':
        body = params['body']
        require(isinstance(body,str))
        size = len(body.encode())
        require(size <= 120*1024,413,'too_large','草稿超過大小限制')
        if body == d['body']:
            return
        require(status != 'ready',409,'locked','已交稿，無法變更')
        db.execute("""UPDATE task_draft SET body=?,draft_rev=draft_rev+1,status='editing',
            updated_at=? WHERE task_id=?""", (body,now,key))
        return f'sha256:{digest(body)} bytes:{size}'
    if action == 'draft/ready':
        require(type(params['draft_rev']) is int and isinstance(params['body_hash'], str))
        require(params['draft_rev']==d['draft_rev'] and params['body_hash']==d['body_hash'],409,'revision',CONFLICT)
        if status in ('ready','consumed'):
            return
        task = db.execute('SELECT title,project FROM task WHERE id=?',(key,)).fetchone()
        issues = scan(d['body'])
        for field in ('title','project'):
            issues.extend(dict(hit,field=field) for hit in scan(task[field]))
        require(not issues,422,'sensitive','請移除敏感資料再交稿', issues=issues)
        require(any(s.strip() and s.strip() not in TEMPLATE.splitlines() for s in d['body'].splitlines()),
                422,'empty','請先填寫草稿內容')
        version += d['ready_hash'] != d['body_hash']
        args = (key, f'draft:v{version}')
        insert_wake(db,key,version,now)
        wake = db.execute('SELECT * FROM wake'+wake_filter,args).fetchone()
        consumed = wake['delivery']=='acked'
        if not consumed:
            require(wake['delivery'] in ('pending','obsolete') and not wake['attempts'] and not wake['batch_id'],409,'locked',CONFLICT)
            db.execute("UPDATE wake SET delivery='pending',retry_at=?"+wake_filter,(now,*args))
        db.execute("""UPDATE task_draft SET status=?,ready_version=?,ready_hash=?,ready_at=?,
          consumed_at=?,updated_at=? WHERE task_id=?""", ('consumed' if consumed else 'ready',version,
          d['body_hash'],now,d['consumed_at'] if consumed else None,now,key))
    elif action == 'draft/unready':
        if status == 'editing':
            return
        require(status=='ready' and db.execute("UPDATE wake SET delivery='obsolete'"+wake_filter+
            " AND delivery='pending' AND attempts=0 AND batch_id IS NULL",wake_args).rowcount,409,'locked','派工者已接手')
        db.execute("UPDATE task_draft SET status='editing',updated_at=? WHERE task_id=?",(now,key))
    elif action == 'draft/register':
        return register(db, key, d, params['version'], now)
    elif action == 'draft/ack':
        require(type(params['version']) is int)
        require(version==params['version'],409,'version','版本不符')
        if status == 'consumed':
            return
        require(status=='ready' and db.execute("UPDATE wake SET delivery='acked'"+wake_filter+
            " AND delivery='leased' AND attempts>0 AND batch_id IS NOT NULL",wake_args).rowcount,409,'unclaimed','草稿尚未領取')
        db.execute("UPDATE task_draft SET status='consumed',consumed_at=?,updated_at=? WHERE task_id=?",(now,now,key))
    return f'{status} → v{version}'


def model_event(db, source, key, task, signature, kind, now, evidence):
    db.execute('INSERT INTO event(source,event_key,task_id,run_id,kind,happened_at,seen_at,evidence_ref) VALUES (?,?,?,?,?,?,?,?)',
               (source,key,task,signature,kind,now,now,evidence))


def change_text(changes, src):
    """`<段> <舊標籤或∅> → <新標籤>[（<rule>）]`，多段以；分隔，末尾 src=…"""
    return '；'.join(f"{seg} {old or '∅'} → {new}" + (f'（{rule}）' if rule else '')
                    for seg, old, new, rule in changes) + ' src=' + src


def upsert_model(db, task, segment, harness, model, effort, origin, rule, version, now):
    db.execute("""INSERT INTO task_model(task_id,segment,harness,model,effort,origin,default_rule,catalog_version,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id,segment) DO UPDATE SET harness=excluded.harness,model=excluded.model,
        effort=excluded.effort,origin=excluded.origin,default_rule=excluded.default_rule,
        catalog_version=excluded.catalog_version,updated_at=excluded.updated_at""",
               (task,segment,harness,model,effort,origin,rule,version,now))


def ready_catalog(cat):
    value = cat()
    if not isinstance(value, dict):
        raise catalog_failure(value)
    return value


def unselectable(check):
    extra = dict(until=check['until']) if check['until'] else {}
    return Error(422, check['code'], check['message'], **extra)


def no_default(failures):
    return Error(422, 'no_valid_default', '；'.join(f['message'] for f in failures.values()),
                 segments=sorted(failures, key=SEGMENTS.index),
                 skipped={seg: f['skipped'] for seg, f in failures.items()})


def model_action(db, task, action, data, source, now, cat):
    """model/set, model/reset, model/defaults (§5.2). Returns evidence, or None when nothing changed."""
    key, project = task['id'], task['project']
    if action == 'model/defaults':
        require(type(data['force']) is bool)
    else:
        require(data['segment'] in SEGMENTS)
    if action == 'model/set':
        require(all(isinstance(data[k], str) and data[k] for k in ('harness','model','effort')))
    c = ready_catalog(cat)
    current = {r['segment']: r for r in db.execute('SELECT * FROM task_model WHERE task_id=?', (key,))}
    def old(seg):
        return label(c, current[seg]['harness'], current[seg]['model'], current[seg]['effort']) if seg in current else None
    src = SRC.get(source, source)
    if action == 'model/set':
        seg = data['segment']
        check = catalog['selectable'](c, data['harness'], data['model'], data['effort'], project, now)
        if not check['selectable']:
            raise unselectable(check)
        r = current.get(seg)
        if r and (r['harness'], r['model'], r['effort']) == (data['harness'], data['model'], data['effort']):
            return None
        upsert_model(db, key, seg, data['harness'], data['model'], data['effort'], 'ui' if source == 'ui' else 'cli',
                     None, c['catalog_version'], now)
        return change_text([(seg, old(seg), label(c, data['harness'], data['model'], data['effort']), None)], src)
    targets = [data['segment']] if action == 'model/reset' else [
        seg for seg in SEGMENTS if data['force'] or seg not in current]
    resolved, failures = {}, {}
    for seg in targets:
        d = catalog['resolve_default'](c, project, seg, now)
        (failures if 'error' in d else resolved)[seg] = d
    if failures:
        raise no_default(failures)
    changes = []
    for seg in targets:
        d, r = resolved[seg], current.get(seg)
        if r and r['origin'] == 'default' and (r['harness'], r['model'], r['effort'], r['default_rule']) == (
                d['harness'], d['model'], d['effort'], d['rule']):
            continue
        upsert_model(db, key, seg, d['harness'], d['model'], d['effort'], 'default', d['rule'], c['catalog_version'], now)
        changes.append((seg, old(seg), label(c, d['harness'], d['model'], d['effort']), d['rule']))
    return change_text(changes, src) if changes else None


def create_routes(routes):
    """Validate the optional `routes` field of create. None means all defaults."""
    if routes is None:
        return None
    require(isinstance(routes, dict) and set(routes) == set(SEGMENTS))
    for value in routes.values():
        require(value is None or (isinstance(value, dict) and set(value) == {'harness','model','effort'} and
                                  all(isinstance(value[k], str) and value[k] for k in value)))
    return routes if any(v is not None for v in routes.values()) else None


def create_models(db, key, project, chosen, request, signature, now, cat):
    """§5.2 create: all-default degrades silently; any explicit segment makes the whole create strict."""
    if chosen is None:
        c = cat()
        if not isinstance(c, dict):
            return
        resolved = {seg: catalog['resolve_default'](c, project, seg, now) for seg in SEGMENTS}
        if any('error' in d for d in resolved.values()):
            return
        for seg, d in resolved.items():
            upsert_model(db, key, seg, d['harness'], d['model'], d['effort'], 'default', d['rule'], c['catalog_version'], now)
        model_event(db, 'tt-default', request+':model', key, signature, 'ui_model_defaults', now,
                    change_text([(seg, None, label(c, d['harness'], d['model'], d['effort']), d['rule'])
                                 for seg, d in resolved.items()], 'tt-default'))
        return
    c = ready_catalog(cat)
    rows_, failures = {}, {}
    for seg in SEGMENTS:
        value = chosen[seg]
        if value is None:
            d = catalog['resolve_default'](c, project, seg, now)
            if 'error' in d:
                failures[seg] = d
            else:
                rows_[seg] = (d['harness'], d['model'], d['effort'], 'default', d['rule'])
        else:
            check = catalog['selectable'](c, value['harness'], value['model'], value['effort'], project, now)
            if not check['selectable']:
                raise unselectable(check)
            rows_[seg] = (value['harness'], value['model'], value['effort'], 'ui', None)
    if failures:
        raise no_default(failures)
    for seg, (h, m, e, origin, rule) in rows_.items():
        upsert_model(db, key, seg, h, m, e, origin, rule, c['catalog_version'], now)
    db.execute('UPDATE task SET ui_rev=ui_rev+1 WHERE id=?', (key,))
    model_event(db, 'ui', request+':model', key, signature, 'ui_model_set', now,
                change_text([(seg, None, label(c, h, m, e), rule) for seg, (h, m, e, origin, rule) in rows_.items()], 'ui'))


# ---------------------------------------------------------------- Stage C: parallel and fallback chains

def parallel_action(db, task, data, source, now):
    """parallel/set (§5.2): task level (segment null) or one segment; inherit clears. No catalog."""
    seg, mode = data['segment'], data['mode']
    require(seg is None or seg in SEGMENTS)
    require(isinstance(mode, str) and mode in PARALLEL_SET_MODES, 422, 'parallel_invalid',
            '平行模式須為 parallel、serial、auto 或 inherit')
    new = None if mode == 'inherit' else mode
    if seg is None:
        old = task['parallel_mode']
        if old == new:
            return None
        db.execute('UPDATE task SET parallel_mode=? WHERE id=?', (new, task['id']))
    else:
        row = db.execute('SELECT mode FROM task_parallel WHERE task_id=? AND segment=?', (task['id'], seg)).fetchone()
        old = row[0] if row else None
        if old == new:
            return None
        if new is None:
            db.execute('DELETE FROM task_parallel WHERE task_id=? AND segment=?', (task['id'], seg))
        else:
            db.execute("""INSERT INTO task_parallel(task_id,segment,mode,updated_at) VALUES (?,?,?,?)
                ON CONFLICT(task_id,segment) DO UPDATE SET mode=excluded.mode,updated_at=excluded.updated_at""",
                       (task['id'], seg, new, now))
    return f"{seg or 'task'} {old or '∅'} → {new or '∅'} src={SRC.get(source, source)}"


def chain_text(cat, links):
    """`Codex>agy>Grok`; a link without a model is the harness short name; ∅ for no or an empty chain."""
    if not links:
        return '∅'
    out = []
    for link in links:
        h = catalog['harness'](cat, link['harness']) if isinstance(cat, dict) else None
        short = h['short'] if h else link['harness']
        if link.get('model') is None:
            out.append(short)
        elif link.get('effort') is None:
            out.append(short+'·'+link['model'])
        else:
            out.append(label(cat, link['harness'], link['model'], link['effort']))
    return '>'.join(out)


def chain_links(links):
    """Validate the shape of model/chain_set links (0–8 {harness, model, effort}); returns normalized copies."""
    require(isinstance(links, list), 422, 'chain_invalid', '備援鏈須為陣列', detail=dict(index=None))
    require(len(links) <= catalog['MAX_CHAIN'], 422, 'chain_invalid', '備援鏈最多 8 個環節', detail=dict(index=None))
    out = []
    for i, link in enumerate(links):
        require(isinstance(link, dict) and set(link) == {'harness', 'model', 'effort'}
                and isinstance(link['harness'], str)
                and all(link[k] is None or isinstance(link[k], str) for k in ('model', 'effort')),
                422, 'chain_invalid', '環節須為 {harness, model, effort}', detail=dict(index=i))
        out.append(dict(harness=link['harness'], model=link['model'], effort=link['effort']))
    return out


def chain_action(db, task, action, data, source, now, cat):
    """model/chain_set, model/chain_reset (§5.2). Checks existence and duplicate harnesses, not selectability."""
    seg = data['segment']
    require(seg in SEGMENTS)
    row = db.execute('SELECT links FROM task_fallback WHERE task_id=? AND segment=?', (task['id'], seg)).fetchone()
    old = json.loads(row[0]) if row else None
    src = SRC.get(source, source)
    if action == 'model/chain_reset':
        if row is None:
            return None
        db.execute('DELETE FROM task_fallback WHERE task_id=? AND segment=?', (task['id'], seg))
        c = cat()
        return f'{seg} {chain_text(c, old)} → ∅ src={src}'
    links = chain_links(data['links'])
    c = ready_catalog(cat)
    try:
        catalog['_chain'](c['data'], links, '')
    except catalog['_Invalid'] as exc:
        parts = exc.path.split('/')
        index = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else None
        raise Error(422, 'chain_invalid', exc.reason, detail=dict(index=index, path=exc.path))
    if row is not None and old == links:
        return None
    db.execute("""INSERT INTO task_fallback(task_id,segment,links,origin,catalog_version,updated_at) VALUES (?,?,?,?,?,?)
        ON CONFLICT(task_id,segment) DO UPDATE SET links=excluded.links,origin=excluded.origin,
        catalog_version=excluded.catalog_version,updated_at=excluded.updated_at""",
               (task['id'], seg, json.dumps(links, ensure_ascii=False), 'ui' if source == 'ui' else 'cli',
                c['catalog_version'], now))
    return f'{seg} {chain_text(c, old)} → {chain_text(c, links)} src={src}'


def latest_locked(db, task_id, segment):
    """The segment's latest locked snapshot (§4.7), or None."""
    return db.execute("""SELECT * FROM model_claim WHERE task_id=? AND segment=? AND status='locked'
        ORDER BY locked_at DESC, rowid DESC LIMIT 1""", (task_id, segment)).fetchone()


def quota_rows(db, now, catalog_path=None):
    """GET /api/quota body (§5.3): every cached quota_snapshot row with its read-time state. DB reads only;
    an unreadable catalog falls back to the built-in quota thresholds."""
    cat = load_catalog(catalog_path)
    cfg = catalog['routing_config'](cat if isinstance(cat, dict) else None)['quota']
    entries = [catalog['quota_view'](r, now, cfg)
               for r in db.execute('SELECT * FROM quota_snapshot ORDER BY harness, pool, origin')]
    return dict(ttl_seconds=cfg['ttl_seconds'], now=now, entries=entries)


def route_fallback(cat, snap):
    """§5.3 route_fallback of one segment from its latest locked snapshot; None when no fallback was used."""
    if snap is None or snap['requested_harness'] is None or (not snap['fallback_index'] and not snap['needs_manual']):
        return None
    return dict(used=snap['fallback_index'] > 0, needs_manual=bool(snap['needs_manual']), index=snap['fallback_index'],
                reason=snap['fallback_reason'],
                requested_label=label(cat, snap['requested_harness'], snap['requested_model'], snap['requested_effort']),
                effective_label=label(cat, snap['harness'], snap['model'], snap['effort']),
                quota_state=snap['quota_state'], quota_source=snap['quota_source'], quota_checked_at=snap['quota_checked_at'])


def fallback_detail(db, task, cat, now):
    """§5.3 task-detail `fallback`: the configured chain per segment (shown as configured, regardless of
    --extended), each link resolved and with its cached quota, plus the latest locked snapshot's fallback."""
    ok = isinstance(cat, dict)
    cfg = catalog['routing_config'](cat)['quota'] if ok else None
    out = {}
    for seg in SEGMENTS:
        chain = catalog['chain_for'](db, cat if ok else None, task['id'], task['project'], seg)
        links = []
        for link in chain['links']:
            item = dict(harness=link['harness'], model=link.get('model'), effort=link.get('effort'),
                        label=chain_text(cat, [link]), resolved=None, selectable=None, blocked_code=None, quota=None)
            if ok:
                r = catalog['resolve_link'](cat, link, seg, task['project'], now)
                if r['model'] is not None and r['effort'] is not None:
                    item['resolved'] = dict(model=r['model'], effort=r['effort'],
                                            label=label(cat, r['harness'], r['model'], r['effort']))
                item.update(selectable=r['code'] is None, blocked_code=r['code'])
                if r['code'] is None:
                    q = catalog['candidate_quota'](db, cfg, r['harness'], r['model'], now)
                    item['quota'] = dict(state=q['stored_state'], effective_state=q['state'], source=q['source'],
                                         checked_at=q['checked_at'])
            links.append(item)
        snap = latest_locked(db, task['id'], seg)
        out[seg] = dict(chain_source=chain['chain_source'], links=links, last=route_fallback(cat, snap),
                        last_eval=json.loads(snap['fallback_eval']) if snap and snap['fallback_eval'] else None)
    return out


# Milestone kinds track writes (consume: DONE/PLAN-READY/READY-LOCAL; merged: MERGED).
MILESTONE_KINDS = ('MERGED', 'DONE', 'PLAN-READY', 'READY-LOCAL')
UNAVAILABLE = '尚未安裝平行判斷資料表，請先執行 track migrate --task-parallel'


def scope_supported(db):
    require(migrate.task_parallel_supported(db), 409, 'task_parallel_unavailable', UNAVAILABLE)


def scope_read(db, task_id):
    """Work scope of one task (spec §2): depends_on/touches/resources with null = not yet checked."""
    require(db.execute('SELECT 1 FROM task WHERE id=?', (task_id,)).fetchone(), 404, 'missing', '找不到任務')
    scope_supported(db)
    row = db.execute('SELECT * FROM task_work_scope WHERE task_id=?', (task_id,)).fetchone()
    edges = [dict(parent=r[0], needs=r[1], scope=r[2], met=bool(r[3])) for r in db.execute(
        """SELECT d.parent,d.needs,d.scope,EXISTS(SELECT 1 FROM milestone m WHERE m.task_id=d.parent
           AND m.name=d.needs AND m.scope=d.scope) FROM dep d WHERE d.child=? ORDER BY d.parent,d.needs,d.scope""",
        (task_id,))]
    return scope_module.view(task_id, row, [e['parent'] for e in edges], edges)


def scope_write(db, task, data, now):
    """parallel/scope: one edit of the work scope inside the caller's transaction. Validates everything,
    then writes dep edges and task_work_scope; a dependency change that alters ready eligibility CASes
    task.rev so the old ready/<rev> wake goes obsolete on the next refresh. Returns evidence or None."""
    scope_supported(db)
    key = task['id']
    try:
        change = scope_module.edit(data, paths.task_parallel_config())
    except scope_module.ScopeError as exc:
        raise Error(422, 'scope_invalid', exc.message, field=exc.field)
    row = db.execute('SELECT * FROM task_work_scope WHERE task_id=?', (key,)).fetchone()
    current = row['revision'] if row else 0
    require(change['revision'] == current, 409, 'scope_revision', '工作範圍已被其他操作更新，請重新讀取', revision=current)
    adds, removes = change.get('add_edges', []), change.get('remove_edges', [])
    edge = 'SELECT 1 FROM dep WHERE child=? AND parent=? AND needs=? AND scope=?'
    adds = [e for e in adds if not db.execute(edge, (key, e['parent'], e['needs'], e['scope'])).fetchone()]
    for e in removes:
        require(db.execute(edge, (key, e['parent'], e['needs'], e['scope'])).fetchone(), 422, 'scope_invalid',
                '要刪除的依賴邊不存在', field='remove_edges')
    for field, ids in (('add_edges', [e['parent'] for e in adds]), ('pending_parents', change.get('pending_parents', []))):
        for parent in ids:
            require(parent != key, 422, 'scope_invalid', '任務不能依賴自己', field=field)
            require(db.execute('SELECT 1 FROM task WHERE id=?', (parent,)).fetchone(), 422, 'scope_invalid',
                    '前置任務不存在', field=field)
    # PR-2 F-2: an edge must name a milestone that can actually be written (kind + the parent's run), or it
    # would never be met. remove_edges is not checked: it is how an old bad edge gets removed.
    for e in adds:
        run = db.execute('SELECT run_id FROM task WHERE id=?', (e['parent'],)).fetchone()[0]
        require(e['needs'] in MILESTONE_KINDS, 422, 'scope_invalid',
                'needs 只能是 ' + '／'.join(MILESTONE_KINDS), field='add_edges')
        require(run is not None, 422, 'scope_invalid', '前置任務還沒登錄（沒有 run_id）', field='add_edges')
        require(e['scope'] == run or db.execute('SELECT 1 FROM milestone WHERE task_id=? AND name=? AND scope=?',
                (e['parent'], e['needs'], e['scope'])).fetchone(), 422, 'scope_invalid',
                'scope 須為前置任務目前的 run（' + run + '）', field='add_edges')
    if adds or removes:
        require(task['state'] not in ('claiming', 'running', 'saved'), 409, 'scope_active', '任務已領取或執行中，不能改依賴')
    old = (bool(row['depends_known']), row['pending_parents'], row['touches'], row['resources']) if row else (False, '[]', None, None)
    def text(name, index):
        return (old[index] if name not in change else
                None if change[name] is None else scope_module.canonical(change[name]))
    new = (change.get('depends_known', old[0]), text('pending_parents', 1), text('touches', 2), text('resources', 3))
    require(not (new[0] and new[1] != '[]'), 422, 'scope_invalid', '還有待補的前置任務，不能標成依賴已確認',
            field='depends_known')
    if new == old and not adds and not removes:
        return None
    def blocked():
        return bool(db.execute('SELECT 1 FROM unmet WHERE child=?', (key,)).fetchone())
    before = blocked()
    for e in removes:
        db.execute('DELETE FROM dep WHERE child=? AND parent=? AND needs=? AND scope=?', (key, e['parent'], e['needs'], e['scope']))
    for e in adds:
        try:
            db.execute('INSERT INTO dep VALUES (?,?,?,?)', (key, e['parent'], e['needs'], e['scope']))
        except sqlite3.IntegrityError as exc:
            require('cyclic' not in str(exc), 422, 'scope_invalid', '新增的依賴會形成環', field='add_edges')
            raise
    after = blocked()
    state = {('ready', True): 'waiting', ('waiting', False): 'ready'}.get((task['state'], after))
    if before != after and task['state'] in ('ready', 'waiting'):
        ready = state == 'ready'
        moved = db.execute("""UPDATE task SET rev=rev+1,state=?,last_action='依賴變更',last_at=?,
            wait_for=CASE WHEN ? THEN NULL ELSE wait_for END,check_at=CASE WHEN ? THEN ? ELSE check_at END
            WHERE id=? AND rev=?""", (state or task['state'], now, ready, ready, now, key, task['rev'])).rowcount
        require(moved == 1, 409, 'revision', CONFLICT)
        metrics.on_transition(db, key, event_kind='ui_parallel_scope', prev_state=task['state'],
                              new_state=state or task['state'], prev_paused=task['paused'], new_paused=task['paused'], now=now)
    db.execute("""INSERT INTO task_work_scope(task_id,depends_known,pending_parents,touches,resources,revision,updated_at)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET depends_known=excluded.depends_known,
        pending_parents=excluded.pending_parents,touches=excluded.touches,resources=excluded.resources,
        revision=excluded.revision,updated_at=excluded.updated_at""", (key, int(new[0]), *new[1:], current + 1, now))
    fields = [n for n, i in (('depends_known', 0), ('pending_parents', 1), ('touches', 2), ('resources', 3)) if new[i] != old[i]]
    fields += ['edges'] if adds or removes else []
    return f"scope r{current} → r{current + 1} {','.join(fields)}"


def parallel_settings(db, task_id):
    """§5.3 parallel_settings: what the user stored (None = inherit)."""
    row = db.execute('SELECT parallel_mode FROM task WHERE id=?', (task_id,)).fetchone()
    out = dict(task=row[0] if row else None, spec=None, dev=None, ship=None)
    for seg, mode in db.execute('SELECT segment, mode FROM task_parallel WHERE task_id=?', (task_id,)):
        out[seg] = mode
    return out


def parallel_effective(db, task_id, cat):
    """{'spec','dev','ship'} → effective_parallel objects (§2.6.2); an unreadable catalog uses built-ins."""
    return {seg: catalog['effective_parallel'](db, task_id, seg, cat if isinstance(cat, dict) else None) for seg in SEGMENTS}


def mutate(db, key, action, data, source, now, catalog_path=None, *, model_options=None):
    require(action in FIELDS and isinstance(data,dict))
    expected = {'request_id'} | FIELDS[action]
    if action=='create' and 'routes' in data:
        expected.add('routes')
    if action!='create' and (source=='ui' or 'expected_ui_rev' in data):
        expected.add('expected_ui_rev')
        require(type(data.get('expected_ui_rev')) is int)
    require(set(data)==expected)
    request = data['request_id']
    try:
        require(isinstance(request,str) and str(uuid.UUID(request))==request)
    except ValueError:
        raise Error(400,'invalid','請求識別碼格式錯誤')
    data = dict(data)
    if 'body' in data:
        require(isinstance(data['body'],str))
        data['body'] = data['body'].replace('\r\n','\n').replace('\r','\n')
    fingerprint = dict(data)
    if 'body' in data:
        fingerprint['body'] = digest(data['body'])
    signature = digest(json.dumps([key,action,fingerprint],sort_keys=True,ensure_ascii=False))
    if action=='create':
        key = 'draft-'+request
    loaded = []
    def cat():
        # Loaded at most once per call, and only when an action needs it.
        if not loaded:
            loaded.append(load_catalog(catalog_path))
        return loaded[0]
    def snapshot(snap_now=None):
        if action=='create' or action.startswith('draft/'):
            return dict(read(db,key,'draft'),id=key)
        return read(db,key,catalog_path=catalog_path,now=now if snap_now is None else snap_now,
                    model_options=model_options)
    aliases = paths.source_aliases(source)
    previous = db.execute(f"SELECT run_id, happened_at FROM event WHERE source IN ({','.join('?'*len(aliases))}) AND event_key=?",
                          (*aliases,request)).fetchone()
    if previous:
        require(previous[0]==signature,409,'request_reused','操作識別碼已使用')
        return snapshot(previous[1])
    if action=='create':
        project,title = data['project'],data['title']
        require(isinstance(project,str) and isinstance(title,str))
        title = title.strip()
        require(re.fullmatch(r'[A-Za-z0-9_-]{1,64}',project) and 1<=len(title)<=120 and
                not any(unicodedata.category(c)=='Cc' for c in title),422,'invalid_title','專案或標題格式不符')
        require(not (scan(project) or scan(title)),422,'sensitive','專案或標題含敏感資料')
        chosen = create_routes(data.get('routes'))
        db.execute("""INSERT INTO task(id,project,title,state,driver,next_action,last_action,last_at,check_at,segment)
            VALUES (?,?,?,'draft',?,'等待草稿完成','建立草稿',?,?,'spec')""",(key,project,title,paths.driver,now,now))
        db.execute("""INSERT INTO task_draft(task_id,body,status,draft_rev,updated_at)
            VALUES (?,?,'editing',1,?)""",(key,TEMPLATE,now))
        metrics.on_transition(db,key,event_kind='ui_draft_create',prev_state=None,new_state='draft',
                              prev_paused=0,new_paused=0,now=now)
        evidence = 'editing v1'
    else:
        task = db.execute('SELECT * FROM task WHERE id=?',(key,)).fetchone()
        require(task,404,'missing','找不到任務')
        require(task['ui_rev']==data.get('expected_ui_rev',task['ui_rev']),409,'revision',CONFLICT,ui_rev=task['ui_rev'])
        if action in ('model/chain_set','model/chain_reset'):
            evidence = chain_action(db,task,action,data,source,now,cat)
        elif action.startswith('model/'):
            evidence = model_action(db,task,action,data,source,now,cat)
        elif action=='parallel/set':
            evidence = parallel_action(db,task,data,source,now)
        elif action=='parallel/scope':
            evidence = scope_write(db,task,data['scope'],now)
        elif action in ('parallel/judge','parallel/retry','parallel/manual','spec/ready'):
            from . import parallel_api  # lazy: parallel_api → spec_delivery → store
            loaded = cat()
            evidence = parallel_api.action(db,task,action,data,now,loaded if isinstance(loaded,dict) else None)
        elif action in ('priority','move'):
            evidence = move(db,task,data['priority'],data.get('before_id'),action)
        elif action in ('pause','resume'):
            paused = int(action=='pause')
            if task['paused']==paused:
                return snapshot()
            db.execute("""UPDATE task SET paused=?,paused_at=?,check_at=CASE WHEN ?=0 THEN ? ELSE check_at END
                WHERE id=?""",(paused,now if paused else None,paused,now,key))
            metrics.on_transition(db,key,event_kind='ui_'+action,prev_state=task['state'],new_state=task['state'],
                                  prev_paused=task['paused'],new_paused=paused,now=now)
            evidence = f'{1-paused} → {paused}'
        else:
            evidence = draft_action(db,key,action,data,now)
    if evidence is not None:
        db.execute('UPDATE task SET ui_rev=ui_rev+1 WHERE id=?',(key,))
        kind = 'ui_draft_create' if action=='create' else 'ui_'+action.replace('/','_')
        db.execute('INSERT INTO event(source,event_key,task_id,run_id,kind,happened_at,seen_at,evidence_ref) VALUES (?,?,?,?,?,?,?,?)',
                   (source,request,key,signature,kind,now,now,evidence))
    if action=='create':
        create_models(db,key,project,chosen,request,signature,now,cat)
    return snapshot()


def write(path, key, action, data, source='ui', catalog_path=None, after=None, *, model_options=None):
    """after(db, now, result) -> response: optional extra read in the same transaction (Stage E routes)."""
    for delay in (0,.05,.1,.2,.4):
        time.sleep(delay)
        db = connection(path)
        try:
            db.execute('BEGIN IMMEDIATE')
            now = int(time.time())
            result = mutate(db,key,action,data,source,now,catalog_path=catalog_path,model_options=model_options)
            if after:
                result = after(db,now,result)
            db.commit()
            return result
        except sqlite3.OperationalError as exc:
            if not dbconn.busy(exc):
                raise
        finally:
            db.close()
    raise Error(503,'busy','資料庫忙碌，請重試')
