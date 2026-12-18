"""Parent→child dependency needs (spec §2.1 M2, N-f, n5-8): the five kinds, the default a child gets from its
parent when no --needs is given, and the `track dep set-needs` rewrite. Imports only paths (no cli cycle)."""
import hashlib
import json
import re
from pathlib import PurePath
from . import paths

NEEDS = ('MERGED', 'SPEC-READY', 'PLAN-READY', 'READY-LOCAL', 'DONE')
SPEC_ID = re.compile(r'-(spec|plan)(-v\d+)?$|-(spec|plan)-')
SPEC_BRIEF = re.compile(r'.*(spec|plan).*\.md')


def spec_metadata(db, task):
    """Rule 3: an open spec_delivery row (003 only; status != 'superseded') or a task_model 'spec' row a person chose
    (origin ui/cli; origin='default' rows are written for every segment and say nothing). The only reader of the raw
    task_model origin: the UI and the claim go through catalog.effective_origin."""
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='spec_delivery'").fetchone() and db.execute(
            "SELECT 1 FROM spec_delivery WHERE task_id=? AND status!='superseded' LIMIT 1", (task,)).fetchone():
        return True
    return bool(db.execute("SELECT 1 FROM task_model WHERE task_id=? AND segment='spec' AND origin IN ('ui','cli')", (task,)).fetchone())


def spec_named(db, task):
    """Rule 4: id naming, or an attached brief/source file named *(spec|plan)*.md."""
    if SPEC_ID.search(task):
        return True
    return any(SPEC_BRIEF.fullmatch(PurePath(r[0]).name)
               for r in db.execute('SELECT source FROM source_ref WHERE task_id=?', (task,)))


def derive(db, parent, source=None):
    """(needs, derived_from) for a child of parent row (id, project, segment), strictly in the spec's order."""
    segment = parent['segment']
    if segment is not None:
        return ('SPEC-READY' if segment == 'spec' else 'MERGED'), 'parent-segment'
    try:
        repo = paths.repository(parent['project'], source)
    except ValueError:  # malformed entry: merge commands refuse it; here it just gives no artifact signal
        repo = None
    if repo and repo['target_kind'] == 'artifact':
        return 'SPEC-READY', 'target-kind-artifact'
    if spec_metadata(db, parent['id']):
        return 'SPEC-READY', 'spec-metadata'
    if spec_named(db, parent['id']):
        return 'SPEC-READY', 'spec-naming'
    return 'MERGED', 'default-null-segment'


class DepError(Exception):
    """Refusal raised by set_needs; cli maps it to Refusal(code, message, detail)."""
    def __init__(self, code, message, detail):
        super().__init__(message)
        self.code, self.message, self.detail = code, message, detail


def closed(task):
    """The one refusal for writes on a closed task (dep set-needs, unlink, close, set-term): exit 4."""
    return DepError('task_closed', '任務已關閉 (task already closed)', dict(task=task, state='closed'))


def unlink_parent(db, child, parent, reason, now):
    """track unlink core, shared with `track close --cascade-children ready` (NM1.4): drop every child->parent dep row,
    record an 'unlinked' action event, and move waiting (or blocked:parent-closed by this parent) -> ready once nothing
    is left in unmet (an already-met sibling does not hold the child back). Run inside BEGIN IMMEDIATE; the caller has
    checked the child's rev."""
    t = db.execute('SELECT state,rev,run_id,wait_for FROM task WHERE id=?', (child,)).fetchone()
    if not t:
        raise ValueError('unknown task')
    if t['state'] == 'closed':
        raise closed(child)
    if db.execute('DELETE FROM dep WHERE child=? AND parent=?', (child, parent)).rowcount < 1:
        raise ValueError('no such dependency')
    key = hashlib.sha256(json.dumps([child, t['rev'], 'unlink', parent], ensure_ascii=False).encode()).hexdigest()
    if not db.execute('INSERT OR IGNORE INTO event VALUES (?,?,?,?,?,?,?,?)',
                      ('action', key, child, t['run_id'], 'unlinked', now, now, reason)).rowcount:
        raise ValueError('receipt already used')
    parked = t['state'] == 'blocked' and (t['wait_for'] or '').startswith('parent-closed:%s:' % parent)
    unlock = (t['state'] == 'waiting' or parked) and not db.execute('SELECT 1 FROM unmet WHERE child=?', (child,)).fetchone()
    state = 'ready' if unlock else 'waiting' if parked else t['state']  # parked + unmet left: back to the waiting path
    wait = None if unlock else 'dependency' if parked else t['wait_for']
    note = ('前置已解除，可開工' if unlock else '等待其他前置完成') if parked else None
    if db.execute("""UPDATE task SET state=?,wait_for=?,next_action=COALESCE(?,next_action),last_action='unlink',
        last_at=?,check_at=?,rev=rev+1 WHERE id=? AND rev=?""", (state, wait, note, now, now, child,
                                                         t['rev'])).rowcount != 1:
        raise ValueError('task revision changed')
    return state


def set_needs(db, child, parent, kind, expect_rev, scope, now):
    """track dep set-needs: rewrite dep.needs for (child, parent[, scope]), bump child.rev, record a dep event,
    and move child waiting -> ready when nothing is unmet any more. Run inside BEGIN IMMEDIATE."""
    t = db.execute('SELECT state,rev,run_id FROM task WHERE id=?', (child,)).fetchone()
    if not t:
        raise ValueError('unknown task')
    if t['rev'] != expect_rev:
        raise ValueError('task revision changed')
    if t['state'] == 'closed':
        raise closed(child)  # same refusal as track unlink (exit 4)
    rows = db.execute('SELECT needs,scope FROM dep WHERE child=? AND parent=? AND (? IS NULL OR scope=?) ORDER BY scope',
                      (child, parent, scope, scope)).fetchall()
    where = dict(child=child, parent=parent, scope=scope)
    if not rows:
        raise DepError('dep_missing', '找不到這組前置關係 (no such dependency)', where)
    scopes = sorted({r['scope'] for r in rows})
    if len(scopes) > 1:
        raise DepError('dep_ambiguous', '同一前置有多個 scope，請加 --scope 指定', dict(where, scopes=scopes))
    if len(rows) > 1:
        raise DepError('dep_ambiguous', '同一前置在此 scope 有多列 needs（several needs rows for this parent），'
                       '改寫無法挑選；請先人工清理多餘的 dep 列（PR-1D migrate-drift）', dict(where, scopes=scopes,
                       needs=sorted(r['needs'] for r in rows)))
    old, scope = rows[0]['needs'], rows[0]['scope']
    db.execute('UPDATE dep SET needs=? WHERE child=? AND parent=? AND scope=?', (kind, child, parent, scope))
    key = hashlib.sha256(json.dumps([child, expect_rev, 'dep-set-needs', parent, kind, scope]).encode()).hexdigest()
    db.execute('INSERT INTO event VALUES (?,?,?,?,?,?,?,?)', ('dep', key, child, t['run_id'], 'dep-set-needs', now, now,
                                                            f'{parent} {old} -> {kind} @{scope}'))
    unlock = t['state'] == 'waiting' and not db.execute('SELECT 1 FROM unmet WHERE child=?', (child,)).fetchone()
    state = 'ready' if unlock else t['state']
    if db.execute("""UPDATE task SET state=?,wait_for=CASE WHEN ? THEN NULL ELSE wait_for END,last_action='dep-set-needs',
        last_at=?,check_at=CASE WHEN ? THEN ? ELSE check_at END,rev=rev+1 WHERE id=? AND rev=?""",
                  (state, unlock, now, unlock, now, child, expect_rev)).rowcount != 1:
        raise ValueError('task revision changed')
    return dict(child=child, parent=parent, scope=scope, needs=kind, previous=[old], state=state, rev=expect_rev+1)
