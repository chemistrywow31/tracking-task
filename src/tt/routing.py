"""Model routing at claim time: snapshots, previews and run binding (§4); Stage C fallback (§2.7, §4.9).

Loaded by track with runpy. `cat_mod` is ui['catalog'] and `cat` a loaded catalog (or None);
this file never loads catalog.py itself.
"""
import hashlib
import json
import uuid

from . import paths

MODEL_KEYS = ('status','harness','model','effort','label','resolved_model','cli_model','launch_args',
              'catalog_version','origin','error')
# The 11 Stage C columns of model_claim (§3.1); all NULL (needs_manual=0) when the chain is skipped.
FALLBACK_COLUMNS = ('requested_harness','requested_model','requested_effort','fallback_index','fallback_reason',
                    'fallback_eval','on_unknown','quota_state','quota_source','quota_checked_at','needs_manual')
NO_FALLBACK = dict(dict.fromkeys(FALLBACK_COLUMNS), needs_manual=0)


def empty_route(mode, segment, extended=False):
    """mode none/legacy: only mode and segment carry values."""
    route = dict(mode=mode, segment=segment)
    route.update(dict.fromkeys(MODEL_KEYS))
    route['error_changed'] = False
    if extended:
        route.update(fallback=None, warnings=[])
    return route


def handoff_first(status, fallback_index):
    """Derived flag (single definition): the locked route is a fallback, so the dispatcher has the previous session save a
    handoff before opening the next harness."""
    return status == 'locked' and fallback_index is not None and fallback_index > 0


def link_label(cat_mod, cat, harness_id, model, effort):
    """Label of a chain link or candidate; a link without a model shows only the harness short name."""
    if model is None:
        h = cat_mod['harness'](cat, harness_id) if cat else None
        return h['short'] if h else harness_id
    if effort is None:
        h = cat_mod['harness'](cat, harness_id) if cat else None
        return '·'.join(((h['short'] if h else harness_id), model))
    return cat_mod['label'](cat, harness_id, model, effort)


def fallback_view(cat_mod, cat, c, changed=False):
    """§5.5 route.fallback for a model_claim row (or in-memory equivalent); None without fallback columns."""
    if c['requested_harness'] is None:
        return None
    ev = json.loads(c['fallback_eval']) if isinstance(c['fallback_eval'], str) else c['fallback_eval']
    index = c['fallback_index'] if c['status'] == 'locked' else None
    return dict(used=bool(index), index=index, reason=c['fallback_reason'], needs_manual=bool(c['needs_manual']),
                changed=bool(changed), on_unknown=c['on_unknown'],
                requested=dict(harness=c['requested_harness'], model=c['requested_model'], effort=c['requested_effort'],
                               label=cat_mod['label'](cat, c['requested_harness'], c['requested_model'], c['requested_effort'])),
                quota=dict(state=c['quota_state'], source=c['quota_source'], checked_at=c['quota_checked_at']),
                chain=[{'index': x['index'], 'label': x['label'], 'class': x['class'], 'code': x['code'],
                        'quota_state': x['quota']['state'] if x.get('quota') else None} for x in ev['candidates']],
                handoff_first=handoff_first(c['status'], index))


def warnings_for(cat_mod, cat, c):
    """Deprecation warnings of the effective model, recomputed from the current catalog ([] when unreadable)."""
    if not cat or c['status'] != 'locked':
        return []
    h, m, e = cat_mod['lookup'](cat, c['harness'], c['model'], c['effort'])
    return cat_mod['deprecation_warnings'](m)


def claim_view(cat_mod, cat, c, mode, error_changed=False, extended=False, changed=False):
    """§5.5 route object for one model_claim row (or an equivalent in-memory dict)."""
    route = empty_route(mode, c['segment'])
    if c['status'] == 'locked':
        route.update(status='locked', harness=c['harness'], model=c['model'], effort=c['effort'],
                     label=cat_mod['label'](cat, c['harness'], c['model'], c['effort']),
                     resolved_model=c['resolved_model'], cli_model=c['cli_model'],
                     launch_args=json.loads(c['launch_args']) if isinstance(c['launch_args'], str) else c['launch_args'],
                     catalog_version=c['catalog_version'], origin=c['origin'])
    else:
        route.update(status='blocked', error=c['error_code'], error_changed=bool(error_changed))
    if extended:
        route.update(fallback=fallback_view(cat_mod, cat, c, changed), warnings=warnings_for(cat_mod, cat, c))
    return route


def catalog_for(cat_mod, state):
    """Load the catalog at most once per claim: state = {'path': …}. Returns (catalog, error_code)."""
    if 'value' not in state:
        try:
            state['value'] = cat_mod['load'](state.get('path'))
        except cat_mod['CatalogError'] as exc:
            state['value'] = exc
    value = state['value']
    return (value, None) if isinstance(value, dict) else (None, value.code)


def segment_of(task_row):
    return task_row['segment'] or 'dev'


def task_setting(db, task_id, segment):
    return db.execute('SELECT * FROM task_model WHERE task_id=? AND segment=?', (task_id, segment)).fetchone()


# ---------------------------------------------------------------- §2.7.4 fallback decision

def classify(candidate, switch_on):
    """(class, skip code) of one evaluated candidate (§2.7.4 table)."""
    if candidate['code'] is not None:
        return 'catalog', candidate['code']
    state = candidate['quota']['state']
    if state in switch_on:
        return 'exhausted', 'quota_'+state
    if state in ('ok', 'low'):
        return 'usable', None
    if candidate['policy'] == 'keep':
        return 'keep_unknown', None
    return 'unknown', 'quota_unknown'


def pick_route(candidates, switch_on):
    """§2.7.4 algorithm, pure in-memory. candidates[0] is the primary; each has code, quota (or None) and policy.

    Returns {status, index, needs_manual, reason, error_code, classes, codes}; candidates not reached are not_tried.
    """
    cls = [classify(c, switch_on) for c in candidates]
    n = len(candidates)
    p_class, p_code = cls[0]

    def result(status, index, needs_manual, tried, error=None):
        primary_ok = status == 'locked' and index == 0 and p_class in ('usable', 'keep_unknown')
        return dict(status=status, index=index, needs_manual=needs_manual, error_code=error,
                    reason='primary_ok' if primary_ok else p_code,
                    classes=[cls[i][0] if i < tried else 'not_tried' for i in range(n)],
                    codes=[cls[i][1] if i < tried else None for i in range(n)])
    if p_class == 'unknown' and candidates[0]['policy'] == 'ask':                        # step 1
        return result('blocked', None, 1, 1, 'quota_unknown')
    if p_class in ('usable', 'keep_unknown'):                                             # step 2
        return result('locked', 0, 0, 1)
    for i in range(1, n):                                                                 # step 3
        if cls[i][0] == 'usable':
            return result('locked', i, 0, i+1)
    for i in range(1, n):                                                                 # step 4
        if cls[i][0] == 'keep_unknown':
            return result('locked', i, 0, n)
    for i in range(n):                                                                    # step 5
        if cls[i][0] == 'unknown' and candidates[i]['policy'] == 'switch':
            return result('locked', i, 1, n)
    if any(c == 'unknown' for c, _ in cls):                                               # step 6
        return result('blocked', None, 1, n, 'quota_unknown')
    return result('blocked', None, 0, n, 'fallback_exhausted')                            # step 7


def gather(db, cat_mod, cat, task_row, segment, setting, primary_check, links, now):
    """Candidate list for pick_route: [primary] + chain links of another harness; DB reads only."""
    cfg = cat_mod['routing_config'](cat)['quota']
    project = task_row['project']
    primary = dict(index=0, harness=setting['harness'], model=setting['model'], effort=setting['effort'],
                   code=primary_check['code'], link=None)
    cands = [primary]
    for link in links:
        if link.get('harness') == setting['harness'] or len(cands) >= 9:
            continue
        r = cat_mod['resolve_link'](cat, link, segment, project, now)
        code = r['code']
        if code is None and any((c['harness'], c['model'], c['effort']) == (r['harness'], r['model'], r['effort'])
                                for c in cands):
            code = 'duplicate'
        cands.append(dict(index=len(cands), harness=r['harness'], model=r['model'], effort=r['effort'], code=code,
                          link=dict(harness=link.get('harness'), model=link.get('model'), effort=link.get('effort'))))
    for c in cands:
        c['label'] = link_label(cat_mod, cat, c['harness'], c['model'], c['effort'])
        c['policy'] = cat_mod['on_unknown_policy'](cfg, c['harness'])
        c['quota'] = None
        if c['code'] is None:
            q = cat_mod['candidate_quota'](db, cfg, c['harness'], c['model'], now)
            c['quota'] = {k: q[k] for k in ('state', 'pool', 'source', 'checked_at', 'detail_code')}
    return cands, cfg


def fallback_decision(db, cat_mod, cat, task_row, segment, setting, primary_check, chain, now):
    """Run §2.7.4 and return ('locked', values, columns) or ('blocked', code, columns)."""
    cands, cfg = gather(db, cat_mod, cat, task_row, segment, setting, primary_check, chain['links'], now)
    pick = pick_route(cands, cfg['switch_on'])
    evaluated = []
    for c, cls, code in zip(cands, pick['classes'], pick['codes']):
        if cls == 'not_tried':
            link = c['link'] or c
            evaluated.append(dict(index=c['index'], harness=link['harness'], model=link['model'], effort=link['effort'],
                                  label=link_label(cat_mod, cat, link['harness'], link['model'], link['effort']),
                                  **{'class': 'not_tried'}, code=None, quota=None))
        else:
            evaluated.append(dict(index=c['index'], harness=c['harness'], model=c['model'], effort=c['effort'],
                                  label=c['label'], **{'class': cls}, code=code,
                                  quota=c['quota'] if cls != 'catalog' else None))
    primary = cands[0]
    status, index = pick['status'], pick['index']
    effective = cands[index] if status == 'locked' else None
    ev = dict(chain_source=chain['chain_source'], on_unknown=primary['policy'], switch_on=list(cfg['switch_on']),
              requested=dict(harness=primary['harness'], model=primary['model'], effort=primary['effort'],
                             label=primary['label']),
              candidates=evaluated, handoff_first=handoff_first(status, index))
    q = effective['quota'] if effective else None
    columns = dict(requested_harness=primary['harness'], requested_model=primary['model'], requested_effort=primary['effort'],
                   fallback_index=index, fallback_reason=pick['reason'], fallback_eval=json.dumps(ev, ensure_ascii=False),
                   on_unknown=primary['policy'], quota_state=q['state'] if q else None,
                   quota_source=q['source'] if q else None, quota_checked_at=q['checked_at'] if q else None,
                   needs_manual=pick['needs_manual'])
    if status == 'blocked':
        return 'blocked', pick['error_code'], columns
    return 'locked', locked_values(cat_mod, cat, segment, effective['harness'], effective['model'], effective['effort'],
                                   setting['origin']), columns


def locked_values(cat_mod, cat, segment, harness_id, model, effort, origin):
    h, m, e = cat_mod['lookup'](cat, harness_id, model, effort)
    return dict(segment=segment, harness=harness_id, model=model, effort=effort,
                resolved_model=m.get('resolves_to'), cli_model=e['cli_model'],
                launch_args=json.dumps(cat_mod['launch_args'](cat, harness_id, model, effort)),
                origin=origin, catalog_version=cat['catalog_version'], catalog_sha256=cat['sha256'])


def evaluate(db, cat_mod, task_row, segment, now, state, fill, extended=False):
    """Resolve the segment's setting and check it. Returns (status, values-or-code, fallback columns).

    fill=True writes a missing segment's default (§3.3) with a tt-default event; fill=False only computes it.
    Catalog errors and no_valid_default stay first-round blocks (§2.7.4 row 11). The chain is only evaluated
    with extended=True and a non-empty chain; otherwise the fallback columns are all NULL (row 10).
    """
    cat, error = catalog_for(cat_mod, state)
    if error:
        return 'blocked', error, NO_FALLBACK
    setting = task_setting(db, task_row['id'], segment)
    if setting is not None:
        setting = dict(setting, origin=cat_mod['effective_origin'](setting))
    else:
        d = cat_mod['resolve_default'](cat, task_row['project'], segment, now)
        if 'error' in d:
            return 'blocked', d['error'], NO_FALLBACK
        setting = dict(harness=d['harness'], model=d['model'], effort=d['effort'], origin='default')
        if fill:
            db.execute("""INSERT INTO task_model(task_id,segment,harness,model,effort,origin,default_rule,catalog_version,updated_at)
                VALUES (?,?,?,?,?,'default',?,?,?)""", (task_row['id'], segment, d['harness'], d['model'], d['effort'],
                                                      d['rule'], cat['catalog_version'], now))
            evidence = (f"{segment} ∅ → {cat_mod['label'](cat, d['harness'], d['model'], d['effort'])}（{d['rule']}）"
                        ' src=tt-default')
            fingerprint = hashlib.sha256(json.dumps([task_row['id'], 'claim-default', segment, d['rule']]).encode()).hexdigest()
            db.execute("""INSERT INTO event(source,event_key,task_id,run_id,kind,happened_at,seen_at,evidence_ref)
                VALUES ('tt-default',?,?,?,'ui_model_defaults',?,?,?)""",
                       (str(uuid.uuid4()), task_row['id'], fingerprint, now, now, evidence))
    check = cat_mod['selectable'](cat, setting['harness'], setting['model'], setting['effort'], task_row['project'], now)
    if extended:
        chain = cat_mod['chain_for'](db, cat, task_row['id'], task_row['project'], segment)
        if chain['links']:
            return fallback_decision(db, cat_mod, cat, task_row, segment, dict(setting), check, chain, now)
    if not check['selectable']:
        return 'blocked', check['code'], NO_FALLBACK
    return 'locked', locked_values(cat_mod, cat, segment, setting['harness'], setting['model'], setting['effort'],
                                   setting['origin']), NO_FALLBACK


def fallback_evidence(cat_mod, cat, segment, values, columns):
    """§4.9 event evidence for a locked fallback / needs_manual row."""
    requested = cat_mod['label'](cat, columns['requested_harness'], columns['requested_model'], columns['requested_effort'])
    effective = cat_mod['label'](cat, values['harness'], values['model'], values['effort'])
    return (f"{segment} {requested} → {effective} reason={columns['fallback_reason']} "
            f"quota={columns['quota_state'] or 'unknown'}@{columns['quota_source'] or 'none'} idx={columns['fallback_index']}"
            + (' needs_manual' if columns['needs_manual'] else ''))


def snapshot(db, cat, wake_row, task_row, batch, now, catalog_state, extended=False):
    """§4.2 for one writable `ready` row, inside claim's transaction. Returns the route object.

    `cat` is ui['catalog']; wake_row carries the attempts value from before this claim's increment.
    """
    key = (wake_row['task_id'], wake_row['reason'], wake_row['condition_key'])
    segment = segment_of(task_row)
    existing = db.execute('SELECT * FROM model_claim WHERE task_id=? AND reason=? AND condition_key=?', key).fetchone()
    if existing is not None and existing['status'] == 'locked':
        view = claim_view(cat, catalog_for(cat, catalog_state)[0], existing, 'new', extended=extended)
    elif existing is None and wake_row['attempts'] > 0:
        return empty_route('legacy', segment, extended)
    else:
        try:
            status, value, columns = evaluate(db, cat, task_row, segment, now, catalog_state, fill=True, extended=extended)
        except cat['CatalogError'] as exc:
            status, value, columns = 'blocked', exc.code, NO_FALLBACK
        fb_names = ','.join(FALLBACK_COLUMNS)
        fb_values = tuple(columns[c] for c in FALLBACK_COLUMNS)
        fb_set = ','.join(c+'=?' for c in FALLBACK_COLUMNS)
        if status == 'locked':
            if existing is None:
                db.execute(f"""INSERT INTO model_claim(task_id,reason,condition_key,segment,status,harness,model,effort,
                    resolved_model,cli_model,launch_args,origin,catalog_version,catalog_sha256,first_batch_id,claimed_at,locked_at,
                    {fb_names}) VALUES (?,?,?,?,'locked',?,?,?,?,?,?,?,?,?,?,?,?,{','.join('?'*len(FALLBACK_COLUMNS))})""",
                           (*key, segment, value['harness'], value['model'], value['effort'], value['resolved_model'],
                            value['cli_model'], value['launch_args'], value['origin'], value['catalog_version'],
                            value['catalog_sha256'], batch, now, now, *fb_values))
            else:
                db.execute(f"""UPDATE model_claim SET segment=?,status='locked',harness=?,model=?,effort=?,resolved_model=?,
                    cli_model=?,launch_args=?,origin=?,catalog_version=?,catalog_sha256=?,error_code=NULL,locked_at=?,{fb_set}
                    WHERE task_id=? AND reason=? AND condition_key=? AND status='blocked'""",
                           (segment, value['harness'], value['model'], value['effort'], value['resolved_model'],
                            value['cli_model'], value['launch_args'], value['origin'], value['catalog_version'],
                            value['catalog_sha256'], now, *fb_values, *key))
            changed = columns['fallback_index'] is not None and (columns['fallback_index'] > 0 or columns['needs_manual'] == 1)
            aliases = paths.source_aliases('tt-model-fallback')
            if changed and not db.execute(f"SELECT 1 FROM event WHERE source IN ({','.join('?'*len(aliases))}) AND event_key=?",
                                          (*aliases, ':'.join(key))).fetchone():
                db.execute("""INSERT OR IGNORE INTO event(source,event_key,task_id,run_id,kind,happened_at,seen_at,evidence_ref)
                    VALUES ('tt-model-fallback',?,?,NULL,'ui_model_fallback',?,?,?)""",
                           (':'.join(key), key[0], now, now,
                            fallback_evidence(cat, catalog_for(cat, catalog_state)[0], segment, value, columns)))
            row = db.execute('SELECT * FROM model_claim WHERE task_id=? AND reason=? AND condition_key=?', key).fetchone()
            view = claim_view(cat, catalog_for(cat, catalog_state)[0], row, 'new', extended=extended, changed=changed)
        else:
            changed = existing is None or existing['error_code'] != value
            if existing is None:
                db.execute(f"""INSERT INTO model_claim(task_id,reason,condition_key,segment,status,error_code,first_batch_id,
                    claimed_at,{fb_names}) VALUES (?,?,?,?,'blocked',?,?,?,{','.join('?'*len(FALLBACK_COLUMNS))})""",
                           (*key, segment, value, batch, now, *fb_values))
            else:
                db.execute(f"""UPDATE model_claim SET segment=?,error_code=?,{fb_set}
                    WHERE task_id=? AND reason=? AND condition_key=?""", (segment, value, *fb_values, *key))
            row = db.execute('SELECT * FROM model_claim WHERE task_id=? AND reason=? AND condition_key=?', key).fetchone()
            view = claim_view(cat, catalog_for(cat, catalog_state)[0], row, 'blocked', error_changed=changed,
                              extended=extended)
    row = db.execute('SELECT status FROM model_claim WHERE task_id=? AND reason=? AND condition_key=?', key).fetchone()
    db.execute('INSERT INTO model_claim_batch VALUES (?,?,?,?,?,?)', (batch, *key, row['status'], now))
    return view


def preview(db, cat, row, now, catalog_state=None, extended=False):
    """§4.3 read-only preview of a `ready` row: no writes, error_changed and fallback.changed always false."""
    catalog_state = {} if catalog_state is None else catalog_state
    task_row = db.execute('SELECT id,project,segment,run_id FROM task WHERE id=?', (row['task_id'],)).fetchone()
    segment = segment_of(task_row)
    existing = db.execute('SELECT * FROM model_claim WHERE task_id=? AND reason=? AND condition_key=?',
                          (row['task_id'], row['reason'], row['condition_key'])).fetchone()
    if existing is not None and existing['status'] == 'locked':
        return claim_view(cat, catalog_for(cat, catalog_state)[0], existing, 'preview', extended=extended)
    if existing is None and row['attempts'] > 0:
        return empty_route('legacy', segment, extended)
    try:
        status, value, columns = evaluate(db, cat, task_row, segment, now, catalog_state, fill=False, extended=extended)
    except cat['CatalogError'] as exc:
        status, value, columns = 'blocked', exc.code, NO_FALLBACK
    if status == 'locked':
        return claim_view(cat, catalog_for(cat, catalog_state)[0], dict(value, status='locked', **columns), 'preview',
                          extended=extended)
    return claim_view(cat, catalog_for(cat, catalog_state)[0],
                      dict(segment=segment, status='blocked', error_code=value, **columns), 'preview', extended=extended)


def route_for(db, cat, row, mode, now, catalog_state=None, extended=False):
    """Route object for a non-`ready` row (§4.1): run / legacy / none. Read-only. `run` never repeats the fallback."""
    catalog_state = {} if catalog_state is None else catalog_state
    reason = row['reason']
    if reason not in ('resume', 'verify-handoff', 'claiming', 'running', 'blocked'):
        return empty_route('none', None, extended)
    task_row = db.execute('SELECT run_id FROM task WHERE id=?', (row['task_id'],)).fetchone()
    run_id = task_row['run_id'] if task_row else None
    if run_id is None:
        return empty_route('none' if reason == 'blocked' else 'legacy', None, extended)
    snap = db.execute("SELECT * FROM model_claim WHERE run_id=? AND status='locked'", (run_id,)).fetchone()
    if snap is None:
        return empty_route('legacy', None, extended)
    route = claim_view(cat, catalog_for(cat, catalog_state)[0], snap, 'run', extended=extended)
    if extended:
        route['fallback'] = None
    return route


def parallel_for(db, cat, task_id, segment, catalog_state):
    """Top-level `parallel` of an extended row (§5.5): None when the route has no segment."""
    if segment is None:
        return None
    return cat['effective_parallel'](db, task_id, segment, catalog_for(cat, catalog_state)[0])


def has_locked(db, task, rev):
    return db.execute("""SELECT 1 FROM model_claim WHERE task_id=? AND reason='ready' AND condition_key=?
        AND status='locked'""", (task, str(rev))).fetchone() is not None


def bind_run(db, task, rev, request):
    """§4.5: write run_id once on the matching locked snapshot."""
    return db.execute("""UPDATE model_claim SET run_id=? WHERE task_id=? AND reason='ready' AND condition_key=?
        AND status='locked' AND run_id IS NULL""", (request, task, str(rev))).rowcount
