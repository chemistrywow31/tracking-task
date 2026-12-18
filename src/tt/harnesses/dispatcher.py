"""Cross-harness router and controlled dispatcher (routing + quota + task_parallel + slots + handoff).

Pipeline:
  1. Role policy & distinct_from_roles filtering (e.g., non-author review excludes author harness family;
     graceful single_harness_fallback warning when only one harness is configured/enabled).
  2. Model & quota decision reusing routing.pick_route() and quota_snapshot / catalog.py; automatic
     fallback on quota exhaustion with handoff_first=True and tt.handoff.v1 auto-generation.
  3. Parallel conflict verification reusing task_parallel.py (path overlap, resources, deps, gates).
  4. Slot pool budget check via SubstrateAdapter.probe_occupancy() (including reserved pools and
     automatic Orca -> local-process degradation when Orca is absent).
  5. Dispatch mode guardrails: manual | propose (default) | auto; never spawns external subprocesses
     unless explicitly authorized, and strictly outside BEGIN IMMEDIATE.
"""
from __future__ import annotations

from contextlib import contextmanager
import json
import os
from pathlib import Path
import sqlite3
import time
import uuid
from typing import Any, Dict, List, Mapping, Optional, Sequence, Set, Tuple

from .. import core_ops, handoff as handoff_mod, migrate, paths, quota as quota_mod, routing
from ..ui import parallel_api, store
from . import adapters as adapters_mod, hooks as hooks_mod, notifiers, registry as registry_mod, spi

ACTIONS = ('plan', 'propose', 'dispatch', 'execute', 'run')
HARD_PARALLEL_BLOCKERS = frozenset((
    'overlap', 'resource', 'unmet_dependency', 'cycle', 'paused', 'gate',
    'segment_serial', 'judged_serial', 'capacity', 'waiting',
))
_ROLE_POLICY_ALIASES = {'review': 'reviewer', 'dev': 'author'}
_ROLE_TO_POOL = {'reviewer': 'review', 'review': 'review', 'spec': 'spec', 'ship': 'ship',
                 'author': 'dev', 'fixer': 'dev', 'dev': 'dev'}
_ROLE_EQUIV = {
    'author': frozenset(('author', 'dev')),
    'dev': frozenset(('author', 'dev')),
    'reviewer': frozenset(('reviewer', 'review')),
    'review': frozenset(('reviewer', 'review')),
}


def _now(now: Optional[int]) -> int:
    return int(time.time()) if now is None else int(now)


def _has_table(db: sqlite3.Connection, name: str) -> bool:
    return db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", (name,)).fetchone() is not None


@contextmanager
def _write_tx(db: sqlite3.Connection):
    if db.in_transaction:
        yield
        return
    db.execute('BEGIN IMMEDIATE')
    try:
        yield
        db.commit()
    except BaseException:
        if db.in_transaction:
            db.rollback()
        raise


def _wrap_err(exc: Exception) -> core_ops.OpError:
    if isinstance(exc, core_ops.OpError):
        return exc
    if isinstance(exc, (spi.SpiError, handoff_mod.HandoffError)):
        msg = exc.safe_message() if isinstance(exc, spi.SpiError) else exc.message
        det = exc.safe_detail() if isinstance(exc, spi.SpiError) else exc.detail
        return core_ops.OpError('route', exc.code, msg, exit_code=exc.exit_code, detail=det)
    raise exc


def _role_policy(cfg: Mapping[str, Any], role: str) -> dict:
    policies = cfg.get('role_policies') or {}
    if role in policies and isinstance(policies[role], Mapping):
        return dict(policies[role])
    alias = _ROLE_POLICY_ALIASES.get(role)
    if alias and alias in policies and isinstance(policies[alias], Mapping):
        return dict(policies[alias])
    return {}


def _role_pool(role: str, policy: Mapping[str, Any]) -> str:
    if isinstance(policy.get('slot_pool'), str) and policy['slot_pool']:
        return policy['slot_pool']
    if role in _ROLE_TO_POOL:
        return _ROLE_TO_POOL[role]
    pref_seg = policy.get('prefer_segment')
    if isinstance(pref_seg, str) and pref_seg:
        return pref_seg
    return 'dev'


def _role_harnesses_used(
    db: sqlite3.Connection,
    task_id: str,
    distinct_roles: Sequence[str],
    packet: Optional[Mapping[str, Any]] = None,
) -> Tuple[List[str], Set[str]]:
    """Find harnesses historically used by distinct_roles (e.g. ['author']) on task_id + alias family."""
    if not distinct_roles:
        return [], set()
    wanted: Set[str] = set()
    for r in distinct_roles:
        wanted.add(r)
        wanted.update(_ROLE_EQUIV.get(r, ()))
    is_author_check = bool(wanted & {'author', 'dev'})
    found: List[str] = []

    def add(h: Optional[str]) -> None:
        if isinstance(h, str) and h and spi.HARNESS_ID.fullmatch(h) and h not in found:
            found.append(h)

    if isinstance(packet, Mapping):
        frm = packet.get('from') if isinstance(packet.get('from'), Mapping) else {}
        frole = frm.get('role')
        if frm.get('harness') and (frole in wanted or (frole is None and is_author_check)):
            add(frm['harness'])

    if _has_table(db, 'harness_session'):
        rows = db.execute(
            'SELECT harness, role FROM harness_session WHERE task_id=? ORDER BY started_at ASC, rowid ASC',
            (task_id,),
        ).fetchall()
        for row in rows:
            if row['role'] in wanted:
                add(row['harness'])
        if not found and is_author_check:
            for row in rows:
                if row['role'] is None:
                    add(row['harness'])
                    break

    if _has_table(db, 'handoff_packet'):
        rows = db.execute(
            'SELECT from_harness, from_role, to_role FROM handoff_packet WHERE task_id=? ORDER BY created_at ASC, rowid ASC',
            (task_id,),
        ).fetchall()
        for row in rows:
            if row['from_harness'] and (
                row['from_role'] in wanted
                or (row['from_role'] is None and is_author_check and row['to_role'] in ('reviewer', 'review'))
            ):
                add(row['from_harness'])

    if not found and is_author_check and _has_table(db, 'harness_task_metrics'):
        mrow = db.execute(
            'SELECT last_harness, harnesses_used_json FROM harness_task_metrics WHERE task_id=?',
            (task_id,),
        ).fetchone()
        if mrow is not None:
            try:
                used = json.loads(mrow['harnesses_used_json'] or '[]')
            except ValueError:
                used = []
            if isinstance(used, list) and used:
                add(used[0])
            elif mrow['last_harness']:
                add(mrow['last_harness'])

    if not found and is_author_check and _has_table(db, 'model_claim'):
        crow = db.execute(
            "SELECT harness FROM model_claim WHERE task_id=? AND status='locked' ORDER BY locked_at ASC LIMIT 1",
            (task_id,),
        ).fetchone()
        if crow is not None:
            add(crow['harness'])

    family: Set[str] = set()
    for h in found:
        family.update(adapters_mod.harness_family(h))
    return found, family


def _last_task_harness(db: sqlite3.Connection, task_id: str) -> Optional[str]:
    if _has_table(db, 'harness_session'):
        row = db.execute(
            'SELECT harness FROM harness_session WHERE task_id=? ORDER BY started_at DESC, rowid DESC LIMIT 1',
            (task_id,),
        ).fetchone()
        if row is not None and row['harness']:
            return row['harness']
    if _has_table(db, 'harness_task_metrics'):
        row = db.execute('SELECT last_harness FROM harness_task_metrics WHERE task_id=?', (task_id,)).fetchone()
        if row is not None and row['last_harness']:
            return row['last_harness']
    if _has_table(db, 'model_claim'):
        row = db.execute(
            "SELECT harness FROM model_claim WHERE task_id=? AND status='locked' ORDER BY locked_at DESC LIMIT 1",
            (task_id,),
        ).fetchone()
        if row is not None and row['harness']:
            return row['harness']
    return None


def _available_harnesses(reg: registry_mod.HarnessRegistry, cat: Optional[dict],
                         preferred_harness: Optional[str], policy: Mapping[str, Any]) -> List[str]:
    """Return ordered dispatchable harness IDs from harnesses config, catalog, or policy."""
    cfg_adapters = reg.config.get('adapters') or {}
    out: List[str] = []

    def is_dispatchable(hid: str, entry: Optional[Mapping[str, Any]] = None) -> bool:
        if entry is not None and not entry.get('enabled', True):
            return False
        preset_ref = (entry or {}).get('preset') or hid
        preset = adapters_mod.get_preset(preset_ref)
        if preset is not None:
            if not preset.get('supports_dispatch', True):
                return False
            if entry is None and preset.get('default_enabled') is False:
                return False
        return True

    if cfg_adapters:
        for hid, entry in cfg_adapters.items():
            if is_dispatchable(hid, entry):
                out.append(hid)
        return out

    if cat is not None:
        for h in cat['data'].get('harnesses') or []:
            hid = h.get('id')
            if isinstance(hid, str) and is_dispatchable(hid):
                out.append(hid)
        if out:
            return out

    for cand in ([preferred_harness] if preferred_harness else []) + list(policy.get('preferred_harnesses') or []):
        if isinstance(cand, str) and spi.HARNESS_ID.fullmatch(cand) and is_dispatchable(cand) and cand not in out:
            out.append(cand)
    return out or ['claude-code', 'codex', 'agy']


def _match_in_pool(target: str, pool: Sequence[str]) -> Optional[str]:
    if target in pool:
        return target
    fam = adapters_mod.harness_family(target)
    for item in pool:
        if item in fam:
            return item
    return None


def _catalog_harness_id(cat: dict, hid: str) -> Optional[str]:
    cat_ids = [h['id'] for h in cat['data'].get('harnesses') or [] if isinstance(h.get('id'), str)]
    return _match_in_pool(hid, cat_ids)


def _lookup_quota_for_harness(db: sqlite3.Connection, hid: str, cat_hid: Optional[str], model: Optional[str],
                              qcfg: Optional[dict], now: int) -> dict:
    """Resolve effective quota state via catalog.candidate_quota + quota.POOLS + hook-written adapter rows."""
    if qcfg is not None and cat_hid is not None:
        q = store.catalog['candidate_quota'](db, qcfg, cat_hid, model, now)
        if q['state'] != 'unknown':
            return {k: q[k] for k in ('state', 'pool', 'source', 'checked_at', 'detail_code')}
    if not _has_table(db, 'quota_snapshot'):
        return dict(state='unknown', pool='default', source=None, checked_at=None, detail_code='no_data')
    pool = ((qcfg or {}).get('pools') or {}).get(cat_hid or hid, {}).get(model, 'default') if model else 'default'
    pools_to_check = [pool]
    canon = adapters_mod.canonical_preset_id(hid)
    if not model and canon in quota_mod.POOLS:
        pools_to_check.extend(p for p in quota_mod.POOLS[canon] if p not in pools_to_check)
    names = list(dict.fromkeys([hid, *([cat_hid] if cat_hid else []), *sorted(adapters_mod.harness_family(hid))]))
    best = dict(state='unknown', pool=pool, source=None, checked_at=None, detail_code='no_data')
    rank = {'exhausted': 3, 'low': 2, 'ok': 1, 'unknown': 0}
    for name in names:
        for pname in pools_to_check:
            look = store.catalog['quota_lookup'](db, name, pname, now, qcfg, origins=('manual', 'adapter'))
            eff = look['effective_state']
            if rank.get(eff, 0) > rank.get(best['state'], 0):
                best = dict(state=eff, pool=pname, source=look['source'], checked_at=look['checked_at'],
                            detail_code=look['detail_code'])
    return best


def _first_selectable_pair(cat: dict, cat_hid: str, project: str, now: int) -> Tuple[Optional[str], Optional[str], Optional[str]]:
    h = store.catalog['harness'](cat, cat_hid)
    if h is None:
        return None, None, 'harness_unknown'
    for m in h.get('models') or []:
        for e in m.get('efforts') or []:
            chk = store.catalog['selectable'](cat, cat_hid, m['id'], e['id'], project, now)
            if chk['selectable']:
                return m['id'], e['id'], None
    return None, None, 'no_selectable_model'


def _evaluate_route(
    db: sqlite3.Connection,
    reg: registry_mod.HarnessRegistry,
    task_row: sqlite3.Row,
    target_role: str,
    *,
    preferred_harness: Optional[str],
    explicit_excludes: Sequence[str],
    packet: Optional[Mapping[str, Any]],
    cat: Optional[dict],
    now: int,
) -> dict:
    """Pure read-only route decision pipeline using role_policies, distinct_from_roles, and routing.pick_route()."""
    policy = _role_policy(reg.config, target_role)
    segment = policy.get('prefer_segment') or task_row['segment'] or 'dev'
    if segment not in core_ops.SEGMENTS:
        segment = task_row['segment'] or 'dev'
    warnings: List[str] = []

    distinct_roles = list(policy.get('distinct_from_roles') or [])
    distinct_direct, distinct_family = _role_harnesses_used(db, task_row['id'], distinct_roles, packet)
    explicit_family: Set[str] = set()
    for ex in explicit_excludes:
        explicit_family.update(adapters_mod.harness_family(ex))

    pool = _available_harnesses(reg, cat, preferred_harness, policy)
    after_explicit = [h for h in pool if h not in explicit_family]
    eligible = [h for h in after_explicit if h not in distinct_family]

    degraded = False
    degraded_reason = None
    if not eligible and after_explicit and distinct_family and policy.get('allow_single_harness_fallback', True):
        eligible = list(after_explicit)
        degraded = True
        degraded_reason = 'only_author_harness_available'
        warnings.append('single_harness_fallback')

    if not eligible:
        return dict(
            status='blocked',
            error_code='no_eligible_harness',
            segment=segment,
            target_role=target_role,
            harness=None,
            model=None,
            effort=None,
            cli_model=None,
            launch_args=[],
            fallback_used=False,
            fallback_index=None,
            fallback_reason='no_eligible_harness',
            quota_switched=False,
            handoff_first=False,
            needs_manual=False,
            degraded=degraded,
            degraded_reason=degraded_reason,
            excluded_by_distinct_role=distinct_direct,
            excluded_explicit=list(explicit_excludes),
            candidates=[],
            warnings=warnings,
        )

    # Order eligible harnesses: preferred_harness -> role_policy.preferred_harnesses -> task_model/default/chain -> rest.
    ordered: List[str] = []

    def push(hid: Optional[str]) -> None:
        if not hid:
            return
        matched = _match_in_pool(hid, eligible)
        if matched and matched not in ordered:
            ordered.append(matched)

    push(preferred_harness)
    for ph in (policy.get('preferred_harnesses') or []):
        if isinstance(ph, str) and spi.HARNESS_ID.fullmatch(ph):
            push(ph)

    tm_row = routing.task_setting(db, task_row['id'], segment) if _has_table(db, 'task_model') else None
    chain_links: List[dict] = []
    if tm_row is not None:
        push(tm_row['harness'])
    if cat is not None:
        dflt = store.catalog['resolve_default'](cat, task_row['project'], segment, now)
        if 'error' not in dflt:
            push(dflt['harness'])
        chain = store.catalog['chain_for'](db, cat, task_row['id'], task_row['project'], segment)
        chain_links = list(chain.get('links') or [])
        for link in chain_links:
            push(link.get('harness'))
    for h in eligible:
        push(h)

    qcfg = store.catalog['routing_config'](cat)['quota'] if cat is not None else None
    switch_on = list(qcfg['switch_on']) if qcfg is not None else ['exhausted']
    cands: List[dict] = []

    for idx, hid in enumerate(ordered):
        if cat is not None:
            cat_hid = _catalog_harness_id(cat, hid)
            model = effort = code = None
            if cat_hid is None:
                # Harness exists in harnesses.json without catalog models: route without hardbound model/effort.
                q = _lookup_quota_for_harness(db, hid, None, None, qcfg, now)
                cands.append(dict(
                    index=idx, harness=hid, catalog_harness=None, model=None, effort=None,
                    cli_model=None, launch_args=[], code=None, policy='keep', quota=q,
                ))
                continue
            if tm_row is not None and _match_in_pool(tm_row['harness'], [hid, cat_hid]):
                model, effort = tm_row['model'], tm_row['effort']
                chk = store.catalog['selectable'](cat, cat_hid, model, effort, task_row['project'], now)
                code = chk['code']
            if model is None:
                for link in chain_links:
                    if link.get('harness') == cat_hid:
                        rl = store.catalog['resolve_link'](cat, link, segment, task_row['project'], now)
                        model, effort, code = rl['model'], rl['effort'], rl['code']
                        break
            if model is None:
                dflt = store.catalog['resolve_default'](cat, task_row['project'], segment, now)
                if 'error' not in dflt and dflt['harness'] == cat_hid:
                    model, effort = dflt['model'], dflt['effort']
                    code = store.catalog['selectable'](cat, cat_hid, model, effort, task_row['project'], now)['code']
            if model is None:
                model, effort, code = _first_selectable_pair(cat, cat_hid, task_row['project'], now)
            q = _lookup_quota_for_harness(db, hid, cat_hid, model, qcfg, now) if code is None else None
            pol_unk = store.catalog['on_unknown_policy'](qcfg, cat_hid)
            cli_model = None
            largs: List[str] = []
            if code is None and model is not None and effort is not None:
                _h, _m, e_obj = store.catalog['lookup'](cat, cat_hid, model, effort)
                cli_model = e_obj['cli_model']
                largs = store.catalog['launch_args'](cat, cat_hid, model, effort)
            cands.append(dict(
                index=idx, harness=hid, catalog_harness=cat_hid, model=model, effort=effort,
                cli_model=cli_model, launch_args=largs, code=code, policy=pol_unk, quota=q,
            ))
        else:
            q = _lookup_quota_for_harness(db, hid, None, None, None, now)
            cands.append(dict(
                index=idx, harness=hid, catalog_harness=None, model=None, effort=None,
                cli_model=None, launch_args=[], code=None, policy='keep', quota=q,
            ))

    pick = routing.pick_route(cands, switch_on)
    status = pick['status']
    winner = cands[pick['index']] if status == 'locked' else None
    fallback_used = status == 'locked' and pick['index'] is not None and pick['index'] > 0
    last_h = _last_task_harness(db, task_row['id'])
    switched_from_last = bool(
        winner is not None and last_h is not None and winner['harness'] not in adapters_mod.harness_family(last_h)
    )
    hf = routing.handoff_first(status, pick['index']) or switched_from_last
    quota_switched = fallback_used and pick['reason'] in ('quota_exhausted', 'quota_low')
    if quota_switched:
        warnings.append('quota_fallback_switched')

    cand_summary = [
        dict(
            index=c['index'],
            harness=c['harness'],
            model=c['model'],
            effort=c['effort'],
            class_name=cls,
            code=code,
            quota_state=(c['quota']['state'] if c.get('quota') else None),
        )
        for c, cls, code in zip(cands, pick['classes'], pick['codes'])
    ]

    return dict(
        status=status,
        error_code=pick['error_code'],
        segment=segment,
        target_role=target_role,
        harness=winner['harness'] if winner else None,
        model=winner['model'] if winner else None,
        effort=winner['effort'] if winner else None,
        cli_model=winner['cli_model'] if winner else None,
        launch_args=list(winner['launch_args']) if winner else [],
        fallback_used=fallback_used,
        fallback_index=pick['index'],
        fallback_reason=pick['reason'],
        quota_switched=quota_switched,
        handoff_first=hf,
        needs_manual=bool(pick['needs_manual']),
        degraded=degraded,
        degraded_reason=degraded_reason,
        excluded_by_distinct_role=distinct_direct,
        excluded_explicit=list(explicit_excludes),
        candidates=cand_summary,
        warnings=warnings,
    )


def _check_parallel(db: sqlite3.Connection, task_row: sqlite3.Row, cat: Optional[dict], now: int) -> Tuple[Optional[dict], bool, List[str], List[str]]:
    if not migrate.task_parallel_supported(db):
        return None, False, [], []
    par_map = parallel_api.summaries(db, now, cat, [task_row['id']])
    par = par_map.get(task_row['id'])
    if par is None:
        return None, False, [], []
    blockers = list(par.get('blockers') or [])
    hard = [b for b in blockers if b in HARD_PARALLEL_BLOCKERS]
    if par.get('gate') and 'gate' not in hard:
        hard.append('gate')
    warns: List[str] = []
    if not hard and par.get('missing_fields'):
        warns.append('parallel_scope_missing')
    return par, bool(hard), hard, warns


def _resolve_substrate(reg: registry_mod.HarnessRegistry, substrate_id: str) -> Tuple[spi.SubstrateAdapter, List[str]]:
    warns: List[str] = []
    sub = reg.get_substrate(substrate_id)
    if substrate_id == 'orca':
        if sub is None:
            orca_cfg = (reg.config.get('adapters') or {}).get('orca') or {}
            sub = adapters_mod.OrcaSubstrate(cli_path=orca_cfg.get('cli_path'), enabled=bool(orca_cfg.get('enabled', False)))
        if hasattr(sub, 'is_available') and not sub.is_available():
            warns.append('orca_substrate_unavailable_fallback_local')
            sub = reg.get_substrate('local-process') or adapters_mod.LocalProcessSubstrate()
    if sub is None:
        sub = adapters_mod.LocalProcessSubstrate()
    return sub, warns


def _check_slots(
    db: sqlite3.Connection,
    reg: registry_mod.HarnessRegistry,
    substrate: spi.SubstrateAdapter,
    target_role: str,
    policy: Mapping[str, Any],
    now: int,
) -> Tuple[dict, bool, List[str]]:
    """Probe substrate occupancy strictly outside BEGIN IMMEDIATE and apply slot_pools budget."""
    assert not db.in_transaction, 'substrate probe_occupancy must run outside BEGIN IMMEDIATE'
    warns: List[str] = []
    try:
        snap = substrate.probe_occupancy(now)
    except spi.SpiError:
        if substrate.substrate_id == 'orca':
            warns.append('orca_substrate_unavailable_fallback_local')
            fallback_sub = reg.get_substrate('local-process') or adapters_mod.LocalProcessSubstrate()
            snap = fallback_sub.probe_occupancy(now)
        else:
            raise

    sp_cfg = reg.config.get('slot_pools') or {}
    global_max = int(sp_cfg.get('global_max', 8))
    pools_cfg = sp_cfg.get('pools') if isinstance(sp_cfg.get('pools'), Mapping) else {}
    target_pool = _role_pool(target_role, policy)

    seen_handles: Set[str] = set()
    used_by_pool: Dict[str, int] = {}
    total_used = 0

    for item in snap.active_sessions:
        h = str(item.get('handle') or '')
        if h:
            seen_handles.add(h)
        p = _role_pool(str(item.get('role') or 'dev'), {})
        used_by_pool[p] = used_by_pool.get(p, 0) + 1
        total_used += 1

    if _has_table(db, 'harness_session'):
        rows = db.execute(
            "SELECT session_key, handle, role FROM harness_session WHERE state='active' AND (lease_until IS NULL OR lease_until>?)",
            (now,),
        ).fetchall()
        for row in rows:
            if row['handle'] and row['handle'] in seen_handles:
                continue
            p = _role_pool(str(row['role'] or 'dev'), {})
            used_by_pool[p] = used_by_pool.get(p, 0) + 1
            total_used += 1

    target_cfg = pools_cfg.get(target_pool) if isinstance(pools_cfg.get(target_pool), Mapping) else {}
    is_reserved_target = bool(target_cfg.get('reserved', False))
    unused_reserved = 0
    for pname, pcfg in pools_cfg.items():
        if pname != target_pool and isinstance(pcfg, Mapping) and pcfg.get('reserved'):
            cap_val = int(pcfg.get('cap', 0))
            unused_reserved += max(0, cap_val - used_by_pool.get(pname, 0))

    eff_global = global_max if is_reserved_target else max(0, global_max - unused_reserved)
    global_free = max(0, eff_global - total_used)
    pool_cap = int(target_cfg['cap']) if 'cap' in target_cfg and isinstance(target_cfg['cap'], int) else None
    pool_used = used_by_pool.get(target_pool, 0)
    pool_free = max(0, pool_cap - pool_used) if pool_cap is not None else None

    available = (global_free > 0) and (pool_free is None or pool_free > 0)
    reason = None if available else ('slot_pool_full' if (pool_free is not None and pool_free <= 0) else 'slot_global_full')
    info = dict(
        substrate=snap.substrate_id,
        pool=target_pool,
        global_max=global_max,
        effective_global_max=eff_global,
        total_used=total_used,
        global_free=global_free,
        pool_cap=pool_cap,
        pool_used=pool_used,
        pool_free=pool_free,
        reserved_other_unused=unused_reserved,
        available=available,
        reason=reason,
    )
    return info, available, warns


def _plan_dict(plan: spi.LaunchPlan) -> dict:
    return dict(
        harness=plan.harness,
        argv=list(plan.argv),
        env_allowlist=list(plan.env_allowlist),
        handoff_ref=plan.handoff_ref,
        timeout_sec=plan.timeout_sec,
        projection=plan.projection.to_dict() if plan.projection is not None else None,
    )


def _auto_create_handoff_packet(
    db: sqlite3.Connection,
    task_row: sqlite3.Row,
    route_eval: dict,
    *,
    target_role: str,
    run_id: Optional[str],
    next_instruction: Optional[Any],
    summary: Optional[str],
    idem: str,
    now: int,
) -> Tuple[dict, List[str]]:
    """Create and persist a tt.handoff.v1 packet (external Git I/O strictly outside BEGIN IMMEDIATE)."""
    assert not db.in_transaction, 'prepare_external_io must run outside BEGIN IMMEDIATE'
    winner_h = route_eval['harness']
    excl = list(dict.fromkeys(
        list(route_eval.get('excluded_by_distinct_role') or []) + list(route_eval.get('excluded_explicit') or [])
    ))
    # Never place the selected winner inside exclude_harnesses on degraded single-harness fallback.
    if route_eval.get('degraded') and winner_h:
        wfam = adapters_mod.harness_family(winner_h)
        excl = [h for h in excl if h not in wfam]

    if next_instruction is None:
        if route_eval.get('quota_switched'):
            obj = f"Continue task {task_row['id']} on fallback harness {winner_h} ({route_eval['fallback_reason']})."
        else:
            obj = f"Execute {target_role} step for task {task_row['id']} on {winner_h}."
        next_instr_param: Any = dict(objective=obj, constraints=['do not push', 'verify checks locally'])
    else:
        next_instr_param = next_instruction

    known_risks: List[str] = []
    if route_eval.get('degraded'):
        known_risks.append('Single-harness fallback active: author harness reused for review.')
    if route_eval.get('quota_switched'):
        known_risks.append(f"Primary harness switched due to {route_eval['fallback_reason']}.")

    eff_run = run_id if run_id is not None else (task_row['run_id'] if task_row['state'] == 'running' else None)
    create_params: Dict[str, Any] = dict(
        task_id=task_row['id'],
        expect_rev=task_row['rev'],
        run_id=eff_run,
        target_role=target_role,
        preferred_harness=winner_h,
        exclude_harnesses=excl,
        transition='stay',
        dispatch='propose',
        summary=summary,
        next_instruction=next_instr_param,
        open_items=dict(known_risks=known_risks) if known_risks else None,
    )
    parsed = handoff_mod.parse_create_params(create_params)
    git_ctx, artifacts, ext_warnings = handoff_mod.prepare_external_io(db, parsed)
    with _write_tx(db):
        fresh = db.execute('SELECT * FROM task WHERE id=?', (task_row['id'],)).fetchone()
        if fresh is None:
            raise core_ops.OpError('route', 'task_missing', f"Unknown task: {task_row['id']}", exit_code=4)
        pkt, warns, _ev_meta = handoff_mod.build_and_store(
            db, fresh, parsed, idem=f'route-pkt:{idem}', now=now,
            git_ctx=git_ctx, artifacts=artifacts, ext_warnings=ext_warnings,
            update_task_fn=lambda **kw: core_ops._update_task(db, 'route', fresh, **kw),
        )
    return pkt, warns


def route_task(
    db: sqlite3.Connection,
    params: Optional[Mapping[str, Any]] = None,
    *,
    now: Optional[int] = None,
    catalog_path: Optional[Any] = None,
    harnesses_path: Optional[Any] = None,
    registry: Optional[registry_mod.HarnessRegistry] = None,
    home: Optional[Any] = None,
) -> dict:
    """Cross-harness route calculation, proposal (default), and controlled execution returning tt.ai.v1."""
    try:
        return _route_task_impl(
            db, params, now=now, catalog_path=catalog_path,
            harnesses_path=harnesses_path, registry=registry, home=home,
        )
    except (spi.SpiError, handoff_mod.HandoffError) as exc:
        raise _wrap_err(exc) from None


def _route_task_impl(
    db: sqlite3.Connection,
    params: Optional[Mapping[str, Any]],
    *,
    now: Optional[int],
    catalog_path: Optional[Any],
    harnesses_path: Optional[Any],
    registry: Optional[registry_mod.HarnessRegistry],
    home: Optional[Any],
) -> dict:
    if params is None:
        raw: Dict[str, Any] = {}
    elif isinstance(params, Mapping):
        raw = dict(params)
    else:
        raise core_ops.OpError('route', 'invalid_input', 'params must be an object.')

    # 1. Strip-before-full-scan EVERY input string before any DB access or subprocess.
    spi.scan_object_recursive(raw, 'route')
    ts = _now(now)

    req_action = raw.get('action')
    if req_action is not None:
        if not isinstance(req_action, str) or req_action not in ACTIONS:
            raise core_ops.OpError('route', 'invalid_input', 'action must be plan, propose, dispatch, execute or run.',
                                   detail=dict(field='action'))
        if req_action == 'run':
            req_action = 'execute'

    reg = registry if registry is not None else registry_mod.HarnessRegistry.from_environment(
        path=harnesses_path or raw.get('harnesses_config'), home=home,
    )
    mode_override = raw.get('dispatch_mode') or raw.get('mode')
    if mode_override is not None:
        if mode_override not in registry_mod.DISPATCH_MODES:
            raise core_ops.OpError('route', 'invalid_input', 'dispatch_mode must be manual, propose or auto.',
                                   detail=dict(field='dispatch_mode'))
        dispatch_mode = str(mode_override)
    else:
        dispatch_mode = str(reg.config.get('dispatch_mode', 'propose'))

    confirm = bool(raw.get('confirm', False))
    packet_id = spi.check_identifier(raw['packet_id'], 'packet_id', spi.IDENTIFIER) if raw.get('packet_id') is not None else None
    task_id = spi.check_identifier(raw['task_id'], 'task_id', spi.IDENTIFIER) if raw.get('task_id') is not None else None
    expect_rev = raw.get('expect_rev')
    if expect_rev is not None and (type(expect_rev) is not int or expect_rev < 1):
        raise core_ops.OpError('route', 'invalid_input', 'expect_rev must be an integer >= 1.', detail=dict(field='expect_rev'))
    run_id = spi.check_identifier(raw['run_id'], 'run_id', spi.RUN_ID_RE) if raw.get('run_id') is not None else None
    pref_h = spi.check_identifier(raw['preferred_harness'], 'preferred_harness', spi.HARNESS_ID) if raw.get('preferred_harness') is not None else None
    raw_excl = raw.get('exclude_harnesses') or []
    if not isinstance(raw_excl, list) or len(raw_excl) > 16:
        raise core_ops.OpError('route', 'invalid_input', 'exclude_harnesses must be a list <= 16.')
    excl = [spi.check_identifier(h, 'exclude_harnesses', spi.HARNESS_ID) for h in raw_excl]
    resume_session = spi.check_text(raw['resume_session'], 256, 'resume_session') if raw.get('resume_session') is not None else None
    summary = spi.check_text(raw['summary'], 200, 'summary') if raw.get('summary') is not None else None
    next_instruction = raw.get('next_instruction')
    timeout_sec = raw.get('timeout_sec')
    if timeout_sec is not None:
        if isinstance(timeout_sec, bool) or not isinstance(timeout_sec, (int, float)) or not (0 < float(timeout_sec) <= 86400):
            raise core_ops.OpError('route', 'invalid_input', 'timeout_sec must be in (0, 86400].', detail=dict(field='timeout_sec'))
    idem = spi.check_text(raw['idempotency_key'], 128, 'idempotency_key') if raw.get('idempotency_key') is not None else ('rt-' + uuid.uuid4().hex[:20])

    # Determine effective action respecting dispatch_mode guardrails.
    if req_action == 'plan':
        eff_action = 'plan'
    elif req_action == 'propose':
        eff_action = 'propose'
    elif req_action == 'execute':
        if packet_id is None and not confirm:
            raise core_ops.OpError(
                'route', 'confirmation_required',
                'Explicit execution requires an existing packet_id or confirm=true.',
                detail=dict(dispatch_mode=dispatch_mode),
            )
        eff_action = 'execute'
    else:
        # req_action is None or 'dispatch' -> strictly governed by dispatch_mode!
        eff_action = {'manual': 'plan', 'propose': 'propose', 'auto': 'execute'}[dispatch_mode]

    # 2. Load packet (if given) and task row.
    packet: Optional[dict] = None
    if packet_id is not None:
        if not migrate.ai_native_supported(db):
            raise core_ops.OpError('route', 'ai_native_unavailable', 'Packets require migration 005 (track migrate --ai-native).')
        packet, _meta = handoff_mod.get_packet(db, packet_id)
        pkt_tid = (packet.get('task') or {}).get('id')
        if task_id is None:
            task_id = pkt_tid
        elif pkt_tid and task_id != pkt_tid:
            raise core_ops.OpError('route', 'invalid_input', 'packet_id does not belong to task_id.')
        pkt_to = packet.get('to') if isinstance(packet.get('to'), Mapping) else {}
        if pref_h is None and pkt_to.get('preferred_harness'):
            pref_h = pkt_to['preferred_harness']
        for eh in (pkt_to.get('exclude_harnesses') or []):
            if eh not in excl:
                excl.append(eh)

    if task_id is None:
        raise core_ops.OpError('route', 'invalid_input', 'task_id or packet_id is required.', detail=dict(field='task_id'))

    task_row = db.execute('SELECT * FROM task WHERE id=?', (task_id,)).fetchone()
    if task_row is None:
        raise core_ops.OpError('route', 'task_missing', f'Unknown task: {task_id}', exit_code=4)
    if expect_rev is not None and task_row['rev'] != expect_rev:
        raise core_ops._rev_conflict('route', task_id, expect_rev, task_row)
    if task_row['state'] == 'closed':
        raise core_ops.OpError('route', 'task_closed', 'Task is already closed.', current=core_ops._current(task_row))

    role_raw = raw.get('role') or raw.get('target_role')
    if role_raw is None and isinstance(packet, Mapping):
        role_raw = (packet.get('to') or {}).get('role')
    if role_raw is None:
        role_raw = 'reviewer' if task_row['state'] == 'review' else (task_row['segment'] or 'dev')
    target_role = spi.check_identifier(role_raw, 'role', core_ops.ROLE_ID)

    # 3. Load optional model catalog (never mandatory for open-source harnesses.json usage).
    cat_state = dict(path=catalog_path)
    cat, _cat_err = routing.catalog_for(store.catalog, cat_state)

    # 4. Run routing decision pipeline (distinct_from_roles + routing.pick_route + quota).
    route_eval = _evaluate_route(
        db, reg, task_row, target_role,
        preferred_harness=pref_h, explicit_excludes=excl, packet=packet, cat=cat, now=ts,
    )
    warnings: List[str] = list(route_eval['warnings'])

    # 5. Parallel conflict check (task_parallel.py).
    par_summary, parallel_blocked, parallel_blockers, par_warns = _check_parallel(db, task_row, cat, ts)
    warnings.extend(w for w in par_warns if w not in warnings)

    # 6. Substrate resolution & slot budget check (strictly outside BEGIN IMMEDIATE).
    policy = _role_policy(reg.config, target_role)
    adapter_cfg = (reg.config.get('adapters') or {}).get(route_eval['harness'] or '') or {}
    sub_id = str(adapter_cfg.get('substrate') or reg.config.get('default_substrate', 'local-process'))
    substrate, sub_warns = _resolve_substrate(reg, sub_id)
    warnings.extend(w for w in sub_warns if w not in warnings)
    slots_info, slot_available, slot_warns = _check_slots(db, reg, substrate, target_role, policy, ts)
    warnings.extend(w for w in slot_warns if w not in warnings)

    # Resolve working directory for read-only projection & execution.
    cwd_raw = raw.get('cwd')
    if cwd_raw is not None:
        cwd = spi.check_text(cwd_raw, 1024, 'cwd')
    else:
        try:
            repo = paths.repository(task_row['project'])
        except ValueError:
            repo = None
        cwd = repo['path'] if (repo and repo.get('path') and Path(repo['path']).is_dir()) else os.getcwd()

    # Pre-check execution guardrails & executable availability BEFORE creating any handoff packet or mutating DB.
    if eff_action == 'execute':
        if route_eval['status'] != 'locked':
            raise core_ops.OpError(
                'route', route_eval['error_code'] or 'route_blocked',
                f"Cannot execute route: {route_eval['error_code'] or 'route_blocked'}.",
                detail=dict(route=route_eval),
            )
        if parallel_blocked:
            raise core_ops.OpError(
                'route', 'parallel_conflict',
                'Cannot execute route while task has parallel conflicts or open gates.',
                detail=dict(blockers=parallel_blockers, parallel=par_summary),
            )
        if not slot_available:
            raise core_ops.OpError(
                'route', slots_info['reason'] or 'slots_exhausted',
                'Cannot execute route: no free execution slot in pool.',
                detail=dict(slots=slots_info),
            )
        pre_adapter = reg.get_adapter(route_eval['harness'])
        pre_pkt = packet if packet is not None else dict(
            packet_id=packet_id or f'preview-{task_id}',
            task=dict(id=task_id, project=task_row['project'], title=task_row['title']),
        )
        pre_plan = pre_adapter.build_launch_plan(pre_pkt, route_eval, resume_session=resume_session)
        pre_argv = adapters_mod.validate_argv(pre_plan.argv)
        if isinstance(substrate, adapters_mod.LocalProcessSubstrate):
            pre_env = adapters_mod.build_clean_env(pre_plan.env_allowlist)
            adapters_mod.resolve_executable(pre_argv[0], pre_env.get('PATH'))

    # 7. Auto-generate tt.handoff.v1 packet when proposing/executing (if not supplied and 005 installed).
    packet_created = False
    if packet is None and route_eval['status'] == 'locked' and eff_action in ('propose', 'execute') and migrate.ai_native_supported(db):
        packet, pkt_warns = _auto_create_handoff_packet(
            db, task_row, route_eval, target_role=target_role, run_id=run_id,
            next_instruction=next_instruction, summary=summary, idem=idem, now=ts,
        )
        packet_id = packet['packet_id']
        packet_created = True
        warnings.extend(w for w in pkt_warns if w not in warnings)
        task_row = db.execute('SELECT * FROM task WHERE id=?', (task_id,)).fetchone()

    # 8. Build pure LaunchPlan (zero subprocesses).
    launch_plan: Optional[spi.LaunchPlan] = None
    adapter: Optional[spi.HarnessAdapter] = None
    plan_error: Optional[str] = None
    if route_eval['status'] == 'locked' and route_eval['harness']:
        adapter = reg.get_adapter(route_eval['harness'])
        plan_pkt = packet if packet is not None else dict(
            packet_id=packet_id or f'preview-{task_id}',
            task=dict(id=task_id, project=task_row['project'], title=task_row['title']),
        )
        ws_root = cwd if Path(cwd).is_dir() else None
        try:
            if isinstance(adapter, adapters_mod.PresetHarnessAdapter):
                launch_plan = adapter.build_launch_plan(
                    plan_pkt, route_eval, resume_session=resume_session, workspace_root=ws_root,
                )
            else:
                launch_plan = adapter.build_launch_plan(plan_pkt, route_eval, resume_session=resume_session)
        except spi.SpiError as exc:
            plan_error = exc.code
            if eff_action == 'execute':
                raise

    # 9. Mode-guarded behavior: plan vs propose vs execute.
    outbox_id: Optional[str] = None
    execution_result: Optional[dict] = None
    executed = False
    proposed = False

    if eff_action == 'propose':
        proposed = True
        if migrate.ai_native_supported(db):
            outbox_payload = dict(
                task_id=task_id,
                target_role=target_role,
                dispatch_mode=dispatch_mode,
                status=route_eval['status'],
                harness=route_eval['harness'],
                model=route_eval['model'],
                effort=route_eval['effort'],
                fallback_used=route_eval['fallback_used'],
                quota_switched=route_eval['quota_switched'],
                handoff_first=route_eval['handoff_first'],
                packet_id=packet_id,
                parallel_blocked=parallel_blocked,
                slot_available=slot_available,
                warnings=list(warnings),
            )
            with _write_tx(db):
                outbox_id, _ = notifiers.enqueue_notification(
                    db,
                    idempotency_key=f'route-propose:{idem}',
                    kind='route_proposal',
                    priority='P0' if route_eval['quota_switched'] else 'P1',
                    task_id=task_id,
                    run_id=task_row['run_id'],
                    packet_id=packet_id,
                    payload=outbox_payload,
                    now=ts,
                )
                ev_body = spi.canonical_json(dict(
                    action='propose', harness=route_eval['harness'], role=target_role,
                    packet_id=packet_id, outbox_id=outbox_id, fallback=route_eval['fallback_used'],
                ))
                if spi.has_sensitive_data(ev_body):
                    raise spi.SpiError('sensitive_input', 'Route proposal event contains sensitive data.', http_status=422)
                db.execute(
                    'INSERT OR IGNORE INTO event(source,event_key,task_id,run_id,kind,happened_at,seen_at,evidence_ref)'
                    ' VALUES (?,?,?,?,?,?,?,?)',
                    ('ai-op', f'route-propose:{idem}', task_id, task_row['run_id'], 'ai_route_propose', ts, ts, ev_body[:2000]),
                )

    elif eff_action == 'execute':
        if adapter is None or launch_plan is None:
            raise core_ops.OpError('route', plan_error or 'adapter_unavailable', 'No executable launch plan available.')

        assert not db.in_transaction, 'external harness execution must run outside BEGIN IMMEDIATE'
        if not isinstance(substrate, adapters_mod.LocalProcessSubstrate):
            started = substrate.start(launch_plan, cwd=cwd)
            execution_result = dict(
                substrate=started.substrate_id,
                handle=started.handle,
                pid=started.pid,
                external_session_id=started.external_session_id,
                timed_out=False,
                exit_code=0,
                outcome=None,
            )
            executed = True
        else:
            run_res = substrate.run_plan(
                launch_plan, cwd=cwd,
                handoff_text=handoff_mod.render_packet(packet, 'prompt') if packet is not None else launch_plan.prompt_text,
                timeout_sec=timeout_sec,
            )
            outcome = adapter.parse_output(run_res['stdout_bytes'], run_res['stderr_bytes'], run_res['exit_code'])
            if run_res['timed_out']:
                outcome = spi.RunOutcome(
                    canonical_event='blocked',
                    summary=outcome.summary or 'Execution timed out and process group was terminated.',
                    session_id=outcome.session_id,
                    quota_signal=outcome.quota_signal,
                    verification=outcome.verification,
                    guardrail=outcome.guardrail,
                    exit_code=run_res['exit_code'],
                )
            # Full scan outcome dict before ANY DB write.
            outcome_dict = outcome.to_dict()
            spi.scan_object_recursive(outcome_dict, 'execution.outcome')

            session_key = None
            with _write_tx(db):
                if migrate.ai_native_supported(db):
                    sess_state = 'completed' if outcome.canonical_event == 'completed' else 'blocked'
                    session_key = 'hs_' + spi.sha256_hex(spi.canonical_json([task_id, task_row['run_id'], route_eval['harness'], idem, ts]))[:12]
                    db.execute(
                        'INSERT OR REPLACE INTO harness_session('
                        'session_key,task_id,run_id,harness,model,effort,role,substrate,external_session_id,'
                        'handle,worktree_path,state,lease_until,started_at,last_seen_at,ended_at)'
                        ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                        (session_key, task_id, task_row['run_id'], route_eval['harness'],
                         route_eval['model'], route_eval['effort'], target_role, substrate.substrate_id,
                         outcome.session_id, f'pid-{run_res["pid"]}', cwd[:1024], sess_state,
                         ts, ts, ts, ts),
                    )
                    if packet_id is not None:
                        db.execute(
                            'UPDATE handoff_packet SET consumed_at=?, consumed_by_session=? WHERE packet_id=? AND consumed_at IS NULL',
                            (ts, session_key, packet_id),
                        )
                    if outcome.quota_signal is not None:
                        fake_ev = spi.CanonicalHookEvent(
                            harness=route_eval['harness'],
                            raw_event='quota_limited',
                            canonical_event='quota_limited',
                            summary=outcome.summary[:200] if outcome.summary else None,
                            quota_signal=outcome.quota_signal,
                        )
                        q_entry = hooks_mod._validate_quota_signal(fake_ev, ts, ts)
                        hooks_mod._upsert_quota_tx(db, q_entry, ts)
                    if run_res['timed_out'] or outcome.canonical_event in ('blocked', 'quota_limited') or outcome.verification.has_blocking_findings:
                        outbox_id, _ = notifiers.enqueue_notification(
                            db,
                            idempotency_key=f'route-exec:{idem}',
                            kind='route_execution_attention',
                            priority='P0',
                            task_id=task_id,
                            run_id=task_row['run_id'],
                            packet_id=packet_id,
                            now=ts,
                            payload=dict(
                                task_id=task_id, harness=route_eval['harness'], role=target_role,
                                timed_out=run_res['timed_out'], canonical_event=outcome.canonical_event,
                                blocking_findings=outcome.verification.has_blocking_findings,
                                not_run=outcome_dict['verification']['not_run'],
                                findings=outcome_dict['verification']['findings'],
                            ),
                        )
                ev_ref = spi.canonical_json(dict(
                    action='execute', harness=route_eval['harness'], role=target_role,
                    exit_code=run_res['exit_code'], timed_out=run_res['timed_out'],
                    canonical_event=outcome.canonical_event, packet_id=packet_id,
                    session_key=session_key,
                ))
                if spi.has_sensitive_data(ev_ref):
                    raise spi.SpiError('sensitive_input', 'Route execution event contains sensitive data.', http_status=422)
                db.execute(
                    'INSERT OR IGNORE INTO event(source,event_key,task_id,run_id,kind,happened_at,seen_at,evidence_ref)'
                    ' VALUES (?,?,?,?,?,?,?,?)',
                    ('ai-op', f'route-exec:{idem}', task_id, task_row['run_id'], 'ai_route_execute', ts, ts, ev_ref[:2000]),
                )
            execution_result = dict(
                substrate=substrate.substrate_id,
                pid=run_res['pid'],
                exit_code=run_res['exit_code'],
                timed_out=run_res['timed_out'],
                duration_ms=run_res['duration_ms'],
                handoff_file_used=run_res['handoff_file_used'],
                session_key=session_key,
                outcome=outcome_dict,
            )
            executed = True

    fresh_task = db.execute('SELECT * FROM task WHERE id=?', (task_id,)).fetchone()
    snap = core_ops.task_snapshot(db, fresh_task, ts)
    result = dict(
        action=eff_action,
        dispatch_mode=dispatch_mode,
        executed=executed,
        proposed=proposed,
        route=route_eval,
        parallel=par_summary,
        parallel_blocked=parallel_blocked,
        parallel_blockers=parallel_blockers,
        slots=slots_info,
        launch_plan=_plan_dict(launch_plan) if launch_plan is not None else None,
        handoff_packet_id=packet_id,
        handoff_packet_created=packet_created,
        handoff_packet=packet,
        outbox_id=outbox_id,
        execution=execution_result,
    )
    if eff_action == 'execute' and executed:
        hint = dict(op='checkpoint', why='review_execution_outcome', suggested_args=dict(task_id=task_id, expect_rev=fresh_task['rev']))
    elif route_eval['status'] == 'locked' and not parallel_blocked and slot_available:
        sargs = dict(action='execute', packet_id=packet_id) if packet_id else dict(action='execute', task_id=task_id, role=target_role, confirm=True)
        hint = dict(op='route', why='confirm_and_execute_route', suggested_args=sargs)
    else:
        hint = dict(op='next', why='resolve_route_blocker', suggested_args=dict(project=fresh_task['project']))

    return core_ops._envelope('route', idem if eff_action != 'plan' else None, False, snap, result, hint, warnings)
