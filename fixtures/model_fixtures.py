"""Add synthetic model-routing demo rows to a database made by make_fixture_db (§7.2). Adds no tasks."""
import hashlib
import json
from pathlib import Path
import sqlite3
import sys

FIXTURE_CATALOG = Path(__file__).resolve().with_name('catalog.sample.json')
ROUTING_CATALOG = Path(__file__).resolve().with_name('model-catalog-routing.json')
VERSION = '2026-12-06.1'
DEFAULTS = {'spec': ('claude-code', 'opus', 'high'), 'dev': ('claude-code', 'opus', 'medium'),
            'ship': ('claude-code', 'opus', 'medium')}


def is_routing_catalog(catalog_path):
    """True when catalog_path holds the routing fixture's exact bytes (a temp copy counts)."""
    if not catalog_path:
        return False
    try:
        return Path(catalog_path).read_bytes() == ROUTING_CATALOG.read_bytes()
    except OSError:
        return False


def add_model_fixtures(path, now, catalog_path=None):
    """Stage A/B demo rows; the Stage C demo is added only when catalog_path is the routing fixture (§7.2)."""
    stage_c = is_routing_catalog(catalog_path)
    sha = hashlib.sha256((ROUTING_CATALOG if stage_c else FIXTURE_CATALOG).read_bytes()).hexdigest()
    db = sqlite3.connect(path)
    db.row_factory = sqlite3.Row
    try:
        def setting(task, segment, harness, model, effort, origin='default', rule='global#1', at=now):
            db.execute('INSERT OR REPLACE INTO task_model VALUES (?,?,?,?,?,?,?,?,?)',
                       (task, segment, harness, model, effort, origin, rule if origin == 'default' else None, VERSION, at))
        # LAB-01: a UI-created draft with all three defaults.
        db.execute("UPDATE task SET segment='spec' WHERE id='LAB-01'")
        for seg, value in DEFAULTS.items():
            setting('LAB-01', seg, *value)
        # LAB-03: the dev ready wake is leased with a locked snapshot.
        for seg, value in DEFAULTS.items():
            setting('LAB-03', seg, *value, at=now-3600)
        setting('LAB-03', 'dev', 'claude-code', 'sonnet', 'high', origin='ui', at=now-600)
        db.execute("""INSERT INTO wake(task_id,reason,condition_key,delivery,batch_id,leased_at,lease_until,retry_at,attempts)
            VALUES ('LAB-03','ready','1','leased','demo-route',?,?,?,1)""", (now-1200, now+3600, now+3600))
        db.execute("""INSERT INTO model_claim(task_id,reason,condition_key,segment,status,harness,model,effort,resolved_model,
            cli_model,launch_args,origin,catalog_version,catalog_sha256,first_batch_id,claimed_at,locked_at)
            VALUES ('LAB-03','ready','1','dev','locked','claude-code','opus','medium',NULL,'opus',?,'default',?,?,
            'demo-route',?,?)""", (json.dumps(['--model', 'opus', '--effort', 'medium']), VERSION, sha, now-1200, now-1200))
        db.execute("INSERT INTO model_claim_batch VALUES ('demo-route','LAB-03','ready','1','locked',?)", (now-1200,))
        # LAB-06: dev changed by the operator.
        for seg, value in DEFAULTS.items():
            setting('LAB-06', seg, *value)
        setting('LAB-06', 'dev', 'claude-code', 'sonnet', 'high', origin='ui')
        # LAB-07: ship points at Gemini 2.5 Pro, unavailable until 2099 in the fixture catalog.
        setting('LAB-07', 'spec', *DEFAULTS['spec'])
        setting('LAB-07', 'ship', 'agy', 'gemini-2.5-pro', 'high', origin='ui')
        if stage_c:
            add_stage_c(db, catalog_path, now)
        db.commit()
    finally:
        db.close()


QUOTA_COLUMNS = ('harness', 'pool', 'origin', 'state', 'remaining_fraction', 'resets_at', 'window_label', 'windows',
                 'source', 'detail_code', 'observed_at', 'checked_at', 'expires_at', 'note')


def quota_row(db, harness, pool, state, remaining, windows, source, detail, checked, expires):
    db.execute('INSERT OR REPLACE INTO quota_snapshot (' + ','.join(QUOTA_COLUMNS) + ') VALUES (' +
               ','.join('?' * len(QUOTA_COLUMNS)) + ')',
               (harness, pool, 'adapter', state, remaining, None, '7d' if windows else None,
                json.dumps([dict(window=w, remaining_fraction=r, resets_at=None) for w, r in windows]),
                source, detail, checked if windows else None, checked, expires, None))


def add_stage_c(db, catalog_path, now):
    """§7.2 Stage C demo. LAB-03's fallback snapshot is produced by routing.py's own decision code, so its
    columns and fallback_eval have exactly the shape a real `claim --route --extended` writes."""
    src = Path(__file__).resolve().parents[1]/'src'
    if str(src) not in sys.path:
        sys.path.insert(0, str(src))
    from tt import catalog as catalog_module, routing as routing_module
    cat_mod = vars(catalog_module)
    routing = vars(routing_module)
    cat = cat_mod['load'](catalog_path)
    claimed = now - 1200
    # Quota at claim time: Claude used up, agy's Claude/GPT pool fine.
    quota_row(db, 'claude-code', 'default', 'exhausted', 0.04, [('5h', 0.04)], 'claude-statusline', None,
              claimed - 60, claimed + 840)
    quota_row(db, 'agy', 'claude-gpt', 'ok', 1.0, [('7d', 1.0), ('5h', 1.0)], 'agy-usage', 'reset_unverified',
              claimed - 60, claimed + 840)
    task_row = dict(id='LAB-03', project=db.execute("SELECT project FROM task WHERE id='LAB-03'").fetchone()[0])
    setting = dict(harness='claude-code', model='opus', effort='medium', origin='default')
    primary = cat_mod['selectable'](cat, 'claude-code', 'opus', 'medium', task_row['project'], claimed)
    chain = cat_mod['chain_for'](db, cat, 'LAB-03', task_row['project'], 'dev')
    status, values, columns = routing['fallback_decision'](db, cat_mod, cat, task_row, 'dev', setting, primary, chain, claimed)
    assert status == 'locked' and columns['fallback_index'] == 2, (status, columns)
    names = routing['FALLBACK_COLUMNS']
    db.execute('UPDATE model_claim SET harness=?,model=?,effort=?,resolved_model=?,cli_model=?,launch_args=?,origin=?,'
               'catalog_version=?,catalog_sha256=?,' + ','.join(c + '=?' for c in names) +
               " WHERE task_id='LAB-03' AND reason='ready' AND condition_key='1'",
               (values['harness'], values['model'], values['effort'], values['resolved_model'], values['cli_model'],
                values['launch_args'], values['origin'], values['catalog_version'], values['catalog_sha256'],
                *(columns[c] for c in names)))
    db.execute("""INSERT OR IGNORE INTO event(source,event_key,task_id,run_id,kind,happened_at,seen_at,evidence_ref)
        VALUES ('tt-model-fallback','LAB-03:ready:1','LAB-03',NULL,'ui_model_fallback',?,?,?)""",
               (claimed, claimed, routing['fallback_evidence'](cat_mod, cat, 'dev', values, columns)))
    db.execute('DELETE FROM quota_snapshot')
    # Current cache, one row per harness/pool. Long expiry so the demo does not go stale while it is open.
    checked, expires = now - 120, now + 12 * 3600
    quota_row(db, 'claude-code', 'default', 'unknown', None, [], 'claude-statusline', 'no_source', checked, expires)
    quota_row(db, 'codex', 'default', 'ok', 0.82, [('5h', 0.9), ('7d', 0.82)], 'codex-rollout', None, checked, expires)
    quota_row(db, 'agy', 'gemini', 'ok', 1.0, [('7d', 1.0), ('5h', 1.0)], 'agy-usage', None, checked, expires)
    quota_row(db, 'agy', 'claude-gpt', 'ok', 1.0, [('7d', 1.0), ('5h', 1.0)], 'agy-usage', 'reset_unverified',
              checked, expires)
    quota_row(db, 'grok', 'default', 'unknown', None, [], 'grok-usage', 'leader_not_running', checked, expires)
    # LAB-06: a task-level dev chain (agy, then Codex, which atlas may not use).
    db.execute("""INSERT OR REPLACE INTO task_fallback(task_id,segment,links,origin,catalog_version,updated_at)
        VALUES ('LAB-06','dev',?,'ui',?,?)""",
               (json.dumps([dict(harness='agy', model=None, effort=None), dict(harness='codex', model=None, effort=None)]),
                cat['catalog_version'], now))
    # LAB-01: the whole task marked serial.
    db.execute("UPDATE task SET parallel_mode='serial' WHERE id='LAB-01'")
