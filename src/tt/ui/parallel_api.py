"""task-parallel Stage E back end (spec §6): the live grouping read, the per-task summary used by
`track show --task-parallel`, `event-source --task-parallel` and /api/parallel/*, and the write actions that
store.mutate runs for the HTTP routes (judge, retry, manual, spec-ready).

store.py must not import this module at top level (spec_delivery imports store); store.mutate imports it
lazily, so there is no import cycle. Nothing here starts a process: judge/retry only queue a request, and
only `track parallel judge-work` (or the reconcile hook) ever runs an adapter.
"""
import uuid

from .. import migrate, parallel_judge as judges, paths, spec_delivery as specs, task_parallel as rules
from . import store

# PR-3 F-2 (coordinator ruling): live mode has no source for occupancy outside tt. Only tt's own active
# tasks (claiming/running/saved) count; say so in every live answer instead of pretending.
EXTERNAL = dict(tracked=False, counted='tt_active_tasks',
                note='只計 tt 內的活動任務（claiming／running／saved）；tt 以外的占用未追蹤')
ACTIONS = ('parallel/judge', 'parallel/retry', 'parallel/manual', 'spec/ready')
JUDGE_STATUS = dict(judge_invalid=422, input_limit=422, missing=404)
GATE_ONLY_CLI = 'gate 解除需要擁有者本人：請用 track spec gate resolve（附擁有者原話位置）；簽核通道尚未設定'


def supported(db):
    return migrate.task_parallel_supported(db)


def live_snapshot(db, cat):
    """The one live snapshot definition (track parallel groups/judge, the HTTP API, show, event-source)."""
    return rules.snapshot_from_db(db, paths.task_parallel_config(), lambda task, segment:
                                  store.catalog['effective_parallel'](db, task, segment, cat)['value'])


def live_groups(db, now, cat):
    """Rule baseline plus stored manual/external limits for the current snapshot. Read only."""
    snap = live_snapshot(db, cat)
    result = judges.evaluate(snap, now, judges.latest(db, rules.snapshot_hash(snap)))
    result['external_occupancy'] = dict(EXTERNAL)
    return result


def gate_public(db, task_id):
    """gate_view without the challenge: a GET (no CSRF) must not hand out the owner release token."""
    view = specs.gate_view(db, task_id)
    if view['gate']:
        view['gate'] = {k: v for k, v in view['gate'].items() if k != 'challenge'}
    return view


def task_summary(db, evaluated, task_id):
    """§6 task_parallel block: ready eligibility, gate, judgment sources and blockers (reason codes of the
    effective verdict; empty when eligible) for one task. None when the task is neither listed (ready/waiting)
    nor gated, e.g. running or closed."""
    gate = gate_public(db, task_id)['gate']
    entry = evaluated['tasks'].get(task_id)
    if entry is None and gate is None:
        return None
    out = dict(snapshot_hash=evaluated['snapshot_hash'], listed=entry is not None, gate=gate,
               external_occupancy=evaluated.get('external_occupancy', dict(EXTERNAL)))
    if entry is None:
        return dict(out, eligible=False, verdict=None, sources=[], blockers=[], missing_fields=[])
    effective = entry['effective']
    sources = ['rule'] + [s for s in ('external', 'manual') if entry.get(s)]
    return dict(out, eligible=entry['eligible'], verdict=effective['verdict'], sources=sources,
                blockers=[] if entry['eligible'] else [r['code'] for r in effective['reason']],
                missing_fields=entry['missing_fields'])


def summaries(db, now, cat, task_ids):
    """One evaluation for many rows (same read transaction); {task_id: summary or None}."""
    if not supported(db):
        return {t: None for t in task_ids}
    evaluated = live_groups(db, now, cat)
    return {t: task_summary(db, evaluated, t) for t in task_ids}


def _judge_error(exc):
    return store.Error(JUDGE_STATUS.get(exc.code, 409), exc.code, exc.message)


def _ids(value, field, allow_empty=True):
    store.require(isinstance(value, list) and len(value) <= rules.MAX_ITEMS and (allow_empty or value), 422,
                  'judge_invalid', field + ' 須為任務 ID 陣列', field=field)
    for item in value:
        store.require(isinstance(item, str) and rules.ID.fullmatch(item), 422, 'judge_invalid', '任務 ID 格式不符',
                      field=field)
    return sorted(set(value))


def action(db, task, name, data, now, cat):
    """Run one API write inside store.mutate's transaction (after its request_id / expected_ui_rev checks).
    Returns the evidence for the ui_* event; the id it names (request/assessment) is what the route echoes."""
    store.scope_supported(db)
    key = task['id']
    try:
        if name == 'spec/ready':
            store.require(type(data['expect_rev']) is int, 422, 'invalid', 'expect_rev 須為整數', field='expect_rev')
            out = specs.handoff(db, key, 'ui', now, 'ui-' + data['request_id'], expect_rev=data['expect_rev'])
            return 'spec-ready v%d %s' % (out['version'], out['status']) if out['changed'] else None
        if name == 'parallel/retry':
            rid = data['judge_request']
            try:
                store.require(isinstance(rid, str) and str(uuid.UUID(rid)) == rid)
            except ValueError:
                raise store.Error(422, 'judge_invalid', '請求識別碼格式錯誤', field='judge_request')
            old = db.execute('SELECT * FROM parallel_request WHERE request_id=?', (rid,)).fetchone()
            store.require(old is not None and key in judges.targets_of(old), 404, 'missing', '這個任務沒有該筆送審請求')
            row = judges.retry(db, rid, now, paths.judge_config()['adapters'])
            return 'retry ' + row['request_id']
        snap = live_snapshot(db, cat)
        result = rules.judge(snap, now)  # rule baseline: same request key as the CLI and the reconcile hook
        if name == 'parallel/manual':
            store.require(data['verdict'] in judges.VERDICTS, 422, 'judge_invalid', 'verdict 不合法', field='verdict')
            reasons = data['reasons']
            store.require(isinstance(reasons, list) and reasons and all(r in judges.CODES for r in reasons), 422,
                          'judge_invalid', 'reasons 不合法', field='reasons')
            assessment = judges.manual(db, result, key, _ids(data['peers'], 'peers'), data['verdict'], reasons, now)
            return 'manual ' + assessment
        harness = data['harness']
        store.require(isinstance(harness, str) and harness not in paths.RESERVED_JUDGES and paths._KEY.fullmatch(harness),
                      422, 'judge_invalid', '只接受已登錄的 harness ID', field='harness')
        targets = data['targets']
        if targets == 'unknown':
            targets = [u['task_id'] for u in result['unknown']]
        else:
            targets = _ids(targets, 'targets', allow_empty=False)
            store.require(key in targets, 422, 'judge_invalid', 'targets 須包含這個任務', field='targets')
        row, created = judges.enqueue(db, snap, result, targets, harness, 'ui', now, paths.judge_config()['adapters'])
        return 'judge %s %s' % (row['request_id'], 'created' if created else 'existing')
    except judges.JudgeError as exc:
        raise _judge_error(exc)


def echoed(db, request_id, source='ui'):
    """The id an earlier API write recorded (judge/retry → request row, manual → assessment id)."""
    aliases = paths.source_aliases(source)
    row = db.execute(f"SELECT evidence_ref FROM event WHERE source IN ({','.join('?' * len(aliases))}) AND event_key=?",
                     (*aliases, request_id)).fetchone()
    if not row or not row[0]:
        return {}
    kind, _, rest = row[0].partition(' ')
    ref = rest.split(' ')[0]
    if kind in ('judge', 'retry'):
        return dict(request=judges.request_row(db, ref))
    if kind == 'manual':
        return dict(assessment_id=ref)
    return {}
