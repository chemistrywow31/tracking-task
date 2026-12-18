"""Shared Stage C test base (F and P series): the §8 R-series helpers registered / to_review / set_route,
copied from tests/test_model_routing.py, plus routing-fixture catalogs and quota rows written with quota_upsert.

Not a test module (no test_ prefix). Every catalog is a 0600 copy in a temp dir; CLI calls get a temp HOME.
"""
import copy
import datetime as dt
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
from ttenv import BIN, EXAMPLES, FIXTURES, load  # noqa: E402,F401

HERE = Path(__file__).resolve().parents[1]
core = load('track')
store = core['ui']
FIXTURE = FIXTURES/'catalog.sample.json'
ROUTING_FIXTURE = FIXTURES/'model-catalog-routing.json'
EXAMPLE = EXAMPLES/'model-catalog.example.json'
FALLBACK_COLUMNS = ('requested_harness', 'requested_model', 'requested_effort', 'fallback_index', 'fallback_reason',
                    'fallback_eval', 'on_unknown', 'quota_state', 'quota_source', 'quota_checked_at')


def epoch(text):
    return int(dt.datetime.fromisoformat(text).timestamp())


T0 = epoch('2026-12-06T18:00:00+08:00')
T_AFTER = epoch('2099-01-01T00:00:00+08:00')

# Spec §2.2 routing block verbatim: the safe factory values ("出廠變體"), built literally (not from the example).
SAFE_ROUTING = {
    "parallel": {"spec": "parallel", "dev": "auto", "ship": "serial"},
    "fallback": {"global": {"spec": [], "dev": [], "ship": []}, "projects": {}},
    "link_defaults": {
        "claude-code": {"spec": {"model": "opus", "effort": "high"}, "dev": {"model": "opus", "effort": "medium"},
                        "ship": {"model": "opus", "effort": "medium"}},
        "codex": {"spec": {"model": "gpt-6.2-sol", "effort": "high"}, "dev": {"model": "gpt-6.2-sol", "effort": "medium"},
                  "ship": {"model": "gpt-6.2-sol", "effort": "medium"}},
        "agy": {"spec": {"model": "claude-opus-5-5", "effort": "high"}, "dev": {"model": "claude-opus-5-5", "effort": "medium"},
                "ship": {"model": "claude-opus-5-5", "effort": "medium"}},
    },
    "quota": {
        "ttl_seconds": 900, "timeout_seconds": 20, "low_below": 0.25, "exhausted_below": 0.10,
        "switch_on": ["exhausted"], "on_unknown": "switch", "on_unknown_by_harness": {},
        "adapters": {"claude-code": "claude", "codex": "codex", "agy": "agy", "grok": None, "gemini-cli": None},
        "cli_paths": {},
        "pools": {"agy": {
            "gemini-4-neon": "gemini", "gemini-4-carbon": "gemini", "gemini-4-hydrogen": "gemini",
            "gemini-pro-orchestrator-neon": "gemini", "gemini-pro-orchestrator": "gemini",
            "gemini-pro-orchestrator-argon": "gemini", "claude-opus-5-5": "claude-gpt", "claude-sonnet-5-5": "claude-gpt"}},
    },
}


class StageCBase(unittest.TestCase):
    """Temp DB + routing-fixture catalog; claim() defaults to route=True, extended=True."""
    base_catalog = ROUTING_FIXTURE

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.home = self.root/'home'
        self.home.mkdir()
        self.path = self.root/'tasks.db'
        self.db = core['connect'](self.path)
        self.addCleanup(self.db.close)
        self.watch = self.root/'watch'
        (self.watch/'ledger').mkdir(parents=True)
        (self.watch/'events').mkdir()
        (self.watch/'ledger/dispatch.jsonl').touch()
        self.catalog = self.write_catalog('catalog.json', json.loads(Path(self.base_catalog).read_text()))
        self.clock = T0

    # ---- catalogs ------------------------------------------------------
    def write_catalog(self, name, data):
        path = self.root/name
        path.write_text(json.dumps(data, ensure_ascii=False))
        os.chmod(path, 0o600)
        return path

    def variant(self, change, name=None, base=None):
        """A copy of the routing fixture (or `base`) changed by `change(data)`; becomes self.catalog."""
        data = json.loads(Path(base or ROUTING_FIXTURE).read_text())
        change(data)
        self.catalog = self.write_catalog(name or f'variant-{uuid.uuid4().hex[:6]}.json', data)
        return self.catalog

    def factory(self):
        return self.variant(lambda d: d.__setitem__('routing', copy.deepcopy(SAFE_ROUTING)), 'factory.json')

    # ---- helpers copied from the R series -------------------------------
    def tick(self):
        self.clock += 1
        return self.clock

    def mut(self, key, action, data, source='ui', now=None, catalog=None):
        db = store['connection'](self.path)
        try:
            db.execute('BEGIN IMMEDIATE')
            data = dict(data, request_id=str(uuid.uuid4()))
            if key and source == 'ui':
                data['expected_ui_rev'] = db.execute('SELECT ui_rev FROM task WHERE id=?', (key,)).fetchone()[0]
            result = store['mutate'](db, key, action, data, source, now or self.tick(), catalog_path=catalog or self.catalog)
            db.commit()
            return result
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    def claim(self, route=True, extended=True, now=None, catalog=None, readonly=False):
        with core['transaction'](self.db):
            return core['claim'](self.db, now or self.tick(), route=route, extended=extended,
                                 catalog=str(catalog or self.catalog), readonly=readonly)

    def drafts(self, *projects, routes=None, catalog=None):
        keys = []
        for project in projects:
            data = dict(project=project, title='模型路由')
            if routes is not None:
                data['routes'] = routes
            key = self.mut(None, 'create', data, catalog=catalog)['id']
            d = self.mut(key, 'draft/save', dict(body=store['TEMPLATE']+'虛構規格內容。\n'))
            self.mut(key, 'draft/ready', dict(draft_rev=d['draft_rev'], body_hash=d['body_hash']))
            keys.append(key)
        return keys

    def registered(self, *projects, routes=None, catalog=None):
        """create → save → ready → claim DRAFT_READY → ack → register (§8). Register several tasks in one call:
        the DRAFT_READY claim would otherwise lease earlier tasks' ready wakes without --extended."""
        keys = self.drafts(*projects, routes=routes, catalog=catalog)
        rows = self.claim(route=False, extended=False)
        self.assertTrue(set(keys) <= {r['task'] for r in rows if r['reason'] == 'DRAFT_READY'})
        for key in keys:
            self.mut(key, 'draft/ack', dict(version=1), source='track-ui')
            self.mut(key, 'draft/register', dict(version=1), source='track-ui')
        return keys if len(keys) > 1 else keys[0]

    def command(self, *args, now=None):
        a = core['parser']().parse_args(args)
        with core['transaction'](self.db):
            return core['handle_command'](self.db, a, now or self.tick())

    def cli(self, name, *args, catalog=None):
        env = dict(os.environ, HOME=str(self.home), GG_TRACKING_QUOTA_SEARCH_DIRS='')
        return subprocess.run([sys.executable, '-I', str(BIN/name), '--db', str(self.path), '--watch', str(self.watch),
                               '--catalog', str(catalog or self.catalog), *args], capture_output=True, env=env)

    def ok(self, *args, **kw):
        result = self.cli('track', *args, **kw)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def task(self, key):
        return core['one'](self.db, key)

    def expire(self, key):
        self.db.execute("UPDATE wake SET lease_until=0,retry_at=0 WHERE task_id=? AND delivery='leased'", (key,))

    def claims(self, key=None):
        return [dict(r) for r in self.db.execute('SELECT * FROM model_claim WHERE ? IS NULL OR task_id=? ORDER BY rowid', (key, key))]

    def set_route(self, key, seg, harness, model, effort, now=None):
        return self.mut(key, 'model/set', dict(segment=seg, harness=harness, model=model, effort=effort),
                        source='track-ui', now=now or self.tick())

    def hook(self, key, line, term, session, at, hook='Stop', extra=None):
        data = dict(hook=hook, ts=dt.datetime.fromtimestamp(at, dt.timezone.utc).isoformat(), eid=f'{at}{hook}',
                    handle=term, session=session, extra=extra or dict(bg=0), kw_lines=[line] if line else [])
        with core['transaction'](self.db):
            core['consume'](self.db, data, 'hook-20261206.jsonl')

    def dispatch(self, key, require=True):
        rev = self.task(key)['rev']
        request = 'req-'+uuid.uuid4().hex[:10]
        self.command('dispatch', '--task', key, '--expect-rev', str(rev), '--request', request, *(['--require-route'] if require else []))
        term, session = 'term-'+uuid.uuid4().hex[:8], 'sess-'+uuid.uuid4().hex[:8]
        self.command('receipt', '--task', key, '--expect-rev', str(rev+1), '--request', request, '--term', term, '--session', session)
        return request, term, session

    def to_review(self, key):
        rev = self.task(key)['rev']
        leased = self.db.execute("SELECT 1 FROM wake WHERE task_id=? AND reason='ready' AND condition_key=? AND delivery='leased'",
                                 (key, str(rev))).fetchone()
        if not leased:
            self.claim()
        request, term, session = self.dispatch(key)
        self.hook(key, 'DONE '+key, term, session, self.tick())
        self.assertEqual(self.task(key)['state'], 'review')
        return request, term, session

    def advance(self, key, to):
        with core['transaction'](self.db):
            return core['segment_advance'](self.db, key, self.task(key)['rev'], to, self.tick())

    def to_dev(self, key):
        """spec segment claimed, dispatched, DONE, advanced to dev (the dev ready wake is not yet claimed)."""
        self.to_review(key)
        self.advance(key, 'dev')

    def row(self, rows, key, reason='ready'):
        return next(r for r in rows if r['task'] == key and r['reason'] == reason)

    # ---- quota cache ----------------------------------------------------
    def quota(self, harness, state, pool='default', origin='manual', remaining=None, now=T0, expires_at=None):
        entry = dict(harness=harness, pool=pool, state=state, remaining_fraction=remaining, windows=[],
                     source='manual' if origin == 'manual' else harness+'-test', checked_at=now, observed_at=now)
        with core['transaction'](self.db):
            core['quota_upsert'](
                self.db, entry, origin, now,
                expires_at=expires_at if expires_at is not None else max(now, int(time.time())) + 7*86400,
            )

    def fallback_columns(self, claim):
        return {k: claim[k] for k in FALLBACK_COLUMNS}

    def fallback_events(self, key=None):
        return [dict(r) for r in self.db.execute(
            "SELECT * FROM event WHERE source='tt-model-fallback' AND (? IS NULL OR task_id=?) ORDER BY rowid", (key, key))]

    def assert_no_fallback(self, claim):
        self.assertEqual(self.fallback_columns(claim), dict.fromkeys(FALLBACK_COLUMNS))
        self.assertEqual(claim['needs_manual'], 0)
