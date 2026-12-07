"""§8 Q series: quota adapters, `track quota …` and the quota_snapshot cache (Stage C).

Every test uses a temp HOME, fake CLIs at the front of PATH and GG_TRACKING_QUOTA_SEARCH_DIRS='' (or a temp
dir); real agy/grok/claude/codex never run and the real home is never searched.
"""
import contextlib
import copy
import datetime as dt
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock
from ttenv import BIN, EXAMPLES, FIXTURES, load  # noqa: E402,F401

HERE = Path(__file__).resolve().parents[1]
TRACK = BIN/'track'
core = load('track')
G = core['main'].__globals__          # the live globals main() resolves names in
cat_mod = core['ui']['catalog']
quota = load('quota')
QUOTA_FIXTURES = FIXTURES/'quota'
ROUTING_FIXTURE = FIXTURES/'model-catalog-routing.json'
T0 = int(dt.datetime.fromisoformat('2026-12-06T18:00:00+08:00').timestamp())
CLI = {'claude-code': 'claude', 'codex': 'codex', 'agy': 'agy', 'grok': 'grok'}

# Spec §2.2 routing block verbatim: the safe factory values ("出廠變體"), built literally.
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


def iso(epoch):
    return dt.datetime.fromtimestamp(epoch, dt.timezone(dt.timedelta(hours=8))).isoformat(timespec='seconds')


class QuotaTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.home = self.root/'home'
        self.home.mkdir()
        self.bin = self.root/'bin'
        self.bin.mkdir()
        self.db = self.root/'tasks.db'
        core['connect'](self.db).close()
        self.catalog = self.write_catalog('routing.json', json.loads(ROUTING_FIXTURE.read_text()))
        factory = json.loads(ROUTING_FIXTURE.read_text())
        factory['routing'] = copy.deepcopy(SAFE_ROUTING)
        self.factory = self.write_catalog('factory.json', factory)
        self.marker = self.root/'grok-called'
        self.env = {'HOME': str(self.home), 'PATH': f'{self.bin}:/usr/bin:/bin', 'GG_TRACKING_QUOTA_SEARCH_DIRS': '',
                    'LANG': 'en_US.UTF-8'}
        self.sockets = []

    def tearDown(self):
        for s in self.sockets:
            s.close()

    def write_catalog(self, name, data):
        path = self.root/name
        path.write_text(json.dumps(data, ensure_ascii=False))
        os.chmod(path, 0o600)
        return path

    # ---- helpers

    def fake(self, name, body, folder=None):
        path = (folder or self.bin)/name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('#!/bin/sh\n'+body)
        os.chmod(path, 0o755)
        return path

    def fake_agy(self, text=None, extra='', folder=None):
        sample = QUOTA_FIXTURES/'agy-usage.txt'
        if text is not None:
            sample = self.root/'agy-out.txt'
            sample.write_text(text)
        return self.fake('agy', f'{extra}cat "{sample}"\n', folder)

    def fake_grok(self, body):
        return self.fake('grok', f'touch "{self.marker}"\n{body}')

    def leader_socket(self):
        folder = self.home/'.grok'
        folder.mkdir(exist_ok=True)
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        cwd = os.getcwd()
        os.chdir(folder)            # relative bind keeps the AF_UNIX path short
        try:
            s.bind('leader.sock')
        finally:
            os.chdir(cwd)
        self.sockets.append(s)

    def cfg(self, catalog=None, **changes):
        cfg = cat_mod['routing_config'](cat_mod['load'](catalog or self.catalog))['quota']
        cfg.update(changes)
        return cfg

    def ctx(self, cfg=None, now=T0, timeout=20, search_dirs=()):
        return dict(now=now, timeout=timeout, home=self.home, search_dirs=list(search_dirs), cfg=cfg or self.cfg(),
                    catalog=cat_mod, cli=CLI)

    def adapter(self, harness, cfg=None, **kw):
        with mock.patch.dict(os.environ, self.env):
            return quota['run']([harness], self.ctx(cfg, **kw))

    def one(self, harness, **kw):
        entries = self.adapter(harness, **kw)
        self.assertEqual(len(entries), 1, entries)
        return entries[0]

    def connect(self):
        return core['connect'](self.db)

    def upsert(self, entries, origin='adapter', now=T0, ttl=900, expires_at=None):
        db = self.connect()
        try:
            with core['transaction'](db):
                return [core['quota_upsert'](db, e, origin, now,
                                             expires_at=expires_at or e.get('checked_at', now)+ttl) for e in entries]
        finally:
            db.close()

    def dump(self):
        db = sqlite3.connect(self.db)
        try:
            rows = db.execute('SELECT * FROM quota_snapshot').fetchall()
            events = db.execute("SELECT * FROM event WHERE source='tt-quota'").fetchall()
        finally:
            db.close()
        return json.dumps([rows, events], ensure_ascii=False, default=str)

    def rows(self, sql='SELECT * FROM quota_snapshot ORDER BY harness, pool, origin', args=()):
        db = sqlite3.connect(self.db)
        db.row_factory = sqlite3.Row
        try:
            return [dict(r) for r in db.execute(sql, args)]
        finally:
            db.close()

    def track(self, *args, catalog=None, env=None):
        return subprocess.run([sys.executable, '-I', str(TRACK), '--db', str(self.db), '--watch', str(self.root/'watch'),
                               '--catalog', str(catalog or self.catalog), *args], capture_output=True,
                              env=dict(self.env, **(env or {})))

    def ok(self, *args, **kw):
        result = self.track(*args, **kw)
        self.assertEqual((result.returncode, result.stderr), (0, b''))
        return json.loads(result.stdout)

    def refused(self, code, exit_code, *args, **kw):
        result = self.track(*args, **kw)
        self.assertEqual((result.returncode, result.stdout), (exit_code, b''), result.stderr)
        self.assertEqual(json.loads(result.stderr)['error'], code)

    def in_process(self, *args, catalog=None):
        """Run track's main() in this process (so patches apply); returns (exit code, stdout)."""
        out = io.StringIO()
        argv = ['track', '--db', str(self.db), '--watch', str(self.root/'watch'), '--catalog', str(catalog or self.catalog),
                *args]
        code = 0
        with mock.patch.object(sys, 'argv', argv), mock.patch.dict(os.environ, self.env), \
                contextlib.redirect_stdout(out):
            try:
                G['main']()
            except SystemExit as exc:
                code = exc.code
        return code, out.getvalue()

    def codex_file(self, name, lines, mtime, day='06'):
        path = self.home/'.codex/sessions/2026/12'/day/name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(''.join(json.dumps(line)+'\n' for line in lines))
        os.utime(path, (mtime, mtime))
        return path

    @staticmethod
    def limits_line(stamp, primary, secondary, **extra):
        limits = dict(primary=dict(used_percent=primary, window_minutes=300, resets_at=T0+3600),
                      secondary=dict(used_percent=secondary, window_minutes=10080, resets_at=T0+86400),
                      rate_limit_reached_type=None, **extra)
        return dict(timestamp=stamp, type='event_msg', payload=dict(type='token_count', rate_limits=limits))

    # ---- Q1 codex

    def test_q1_codex_rollout(self):
        path = self.home/'.codex/sessions/2026/12/06/rollout-x.jsonl'
        path.parent.mkdir(parents=True)
        shutil.copy(QUOTA_FIXTURES/'codex-rollout.jsonl', path)
        os.utime(path, (T0-60, T0-60))
        e = self.one('codex')
        self.assertEqual((e['state'], e['window'], e['remaining_fraction'], e['source']), ('low', '7d', 0.15, 'codex-rollout'))
        self.assertEqual({w['window']: round(w['remaining_fraction'], 6) for w in e['windows']}, {'5h': 0.8, '7d': 0.15})
        self.assertEqual(e['observed_at'], int(dt.datetime.fromisoformat('2026-12-06T09:17:00+00:00').timestamp()))
        self.assertEqual((e['checked_at'], e['detail_code']), (T0, None))
        self.upsert([e])
        self.assertNotIn('SECRET-PROMPT', json.dumps(e))
        self.assertNotIn('SECRET-PROMPT', self.dump())
        path.unlink()

        cases = [(dict(rate_limit_reached_type='primary'), 10, 10, 'exhausted'),
                 (dict(spend_control_reached=True), 10, 10, 'exhausted'),
                 (dict(spend_control_reached=False), 20, 85, 'low')]
        for extra, p, s, state in cases:
            line = self.limits_line('2026-12-06T09:30:00Z', p, s)
            line['payload']['rate_limits'].update(extra)
            f = self.codex_file('rollout-case.jsonl', [line], T0-60)
            self.assertEqual(self.one('codex')['state'], state, extra)
            f.unlink()

        newest = self.codex_file('rollout-new.jsonl', [dict(timestamp='2026-12-06T09:40:00Z', type='session_meta')], T0-10)
        second = self.codex_file('rollout-second.jsonl', [self.limits_line('2026-12-06T09:20:00Z', 5, 50)], T0-100)
        e = self.one('codex')
        self.assertEqual((e['state'], e['window'], e['remaining_fraction']), ('ok', '7d', 0.5))
        newest.unlink()
        second.unlink()

        files = [self.codex_file(f'rollout-{i}.jsonl', [dict(timestamp='2026-12-06T09:00:00Z', type='x')], T0-100*(i+1))
                 for i in range(5)]
        files.append(self.codex_file('rollout-oldest.jsonl', [self.limits_line('2026-12-06T08:00:00Z', 5, 5)], T0-1000))
        e = self.one('codex')
        self.assertEqual((e['state'], e['detail_code']), ('unknown', 'no_source'))
        for f in files:
            f.unlink()

        self.codex_file('rollout-old.jsonl', [self.limits_line('2026-11-28T08:00:00Z', 5, 5)], T0-8*86400)
        e = self.one('codex')
        self.assertEqual((e['state'], e['detail_code']), ('unknown', 'no_source'))

    # ---- Q2 claude

    def test_q2_claude_sink(self):
        sink = self.home/'.local/state/tt/quota/claude-statusline.json'
        with mock.patch.object(subprocess, 'run', side_effect=AssertionError('no subprocess')) as run, \
                mock.patch.object(subprocess, 'Popen', side_effect=AssertionError('no subprocess')) as popen:
            e = self.one('claude-code')
            self.assertEqual((e['harness'], e['state'], e['detail_code']), ('claude-code', 'unknown', 'no_source'))

            sink.parent.mkdir(parents=True)
            shutil.copy(QUOTA_FIXTURES/'claude-statusline.json', sink)
            e = self.one('claude-code')
            self.assertEqual((e['state'], e['window'], round(e['remaining_fraction'], 6)), ('exhausted', '7d', 0.05))
            self.assertEqual({w['window'] for w in e['windows']}, {'5h', '7d'})

            data = json.loads(sink.read_text())
            data['captured_at'] = T0-7*3600
            sink.write_text(json.dumps(data))
            e = self.one('claude-code')
            self.assertEqual((e['state'], e['detail_code']), ('unknown', 'stale_source'))

            real = self.root/'real-sink.json'
            shutil.copy(QUOTA_FIXTURES/'claude-statusline.json', real)
            sink.unlink()
            sink.symlink_to(real)
            e = self.one('claude-code')
            self.assertEqual((e['state'], e['detail_code']), ('unknown', 'no_source'))
        self.assertFalse(run.called or popen.called)

    # ---- Q3 agy

    def test_q3_agy(self):
        sample = (QUOTA_FIXTURES/'agy-usage.txt').read_text()
        self.assertEqual(len(sample.splitlines()), 5)
        self.assertEqual(sample.count('\t'), 12)
        self.fake_agy()
        entries = {e['pool']: e for e in self.adapter('agy')}
        g, c = entries['gemini'], entries['claude-gpt']
        self.assertEqual(g['windows'], [dict(window='7d', remaining_fraction=0.40, resets_at=1797153540),
                                        dict(window='5h', remaining_fraction=0.08, resets_at=1796566740)])
        self.assertEqual((g['remaining_fraction'], g['window'], g['state'], g['detail_code']), (0.08, '5h', 'exhausted', None))
        self.assertEqual(c['windows'], [dict(window='7d', remaining_fraction=1.0, resets_at=None),
                                        dict(window='5h', remaining_fraction=1.0, resets_at=None)])
        self.assertEqual((c['remaining_fraction'], c['window'], c['state'], c['detail_code']),
                         (1.0, '7d', 'ok', 'reset_unverified'))
        self.assertEqual({g['source'], c['source']}, {'agy-usage'})
        self.upsert(entries.values())
        self.assertNotIn('example.com', json.dumps(list(entries.values())))
        self.assertNotIn('example.com', self.dump())

        self.fake_agy('\x00\x01garbage %%% ???\nnot\ta\tvalid\n')
        for e in self.adapter('agy'):
            self.assertEqual((e['state'], e['detail_code']), ('unknown', 'adapter_bad_output'))

        pids = self.root/'pids'
        self.fake('agy', f'sleep 30 &\necho $! > "{pids}.grandchild"\necho $$ > "{pids}.child"\nsleep 30\n')
        started = time.monotonic()
        entries = self.adapter('agy', timeout=1)
        self.assertLess(time.monotonic()-started, 5)
        self.assertEqual({(e['pool'], e['state'], e['detail_code']) for e in entries},
                         {('gemini', 'unknown', 'adapter_timeout'), ('claude-gpt', 'unknown', 'adapter_timeout')})
        for suffix in ('.grandchild', '.child'):
            pid = int(Path(f'{pids}{suffix}').read_text())
            deadline = time.monotonic()+2
            while True:
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    break
                self.assertLess(time.monotonic(), deadline, f'{suffix} {pid} still alive')
                time.sleep(0.05)

        self.fake_agy(sample.replace('Five Hour Limit Remaining\t8%', 'Five Hour Limit Remaining\t120%'))
        entries = {e['pool']: e for e in self.adapter('agy')}
        self.assertEqual((entries['gemini']['state'], entries['gemini']['detail_code']), ('unknown', 'adapter_bad_output'))
        self.assertEqual(entries['claude-gpt'], c)

    # ---- Q4 grok

    def test_q4_grok_factory_disabled(self):
        self.leader_socket()
        self.fake_agy()
        self.fake_grok('exit 0\n')
        out = self.ok('quota', 'check', catalog=self.factory)
        self.assertEqual({e['harness'] for e in out}, {'claude-code', 'codex', 'agy'})
        self.assertEqual(self.ok('quota', 'check', '--harness', 'grok', catalog=self.factory), [])
        self.assertFalse(self.marker.exists())
        self.assertEqual(self.rows("SELECT * FROM quota_snapshot WHERE harness='grok'"), [])
        cfg = self.cfg(self.factory)
        db = self.connect()
        try:
            q = cat_mod['candidate_quota'](db, cfg, 'grok', None, int(time.time()))
            self.assertEqual((q['state'], q['detail_code']), ('unknown', 'no_adapter'))
        finally:
            db.close()
        self.ok('quota', 'set', 'grok', '--state', 'ok', '--until', iso(int(time.time())+3600), catalog=self.factory)
        db = self.connect()
        try:
            q = cat_mod['candidate_quota'](db, cfg, 'grok', None, int(time.time()))
            self.assertEqual((q['state'], q['origin'], q['source']), ('ok', 'manual', 'manual'))
        finally:
            db.close()
        self.assertFalse(self.marker.exists())

    def test_q4_grok_enabled(self):
        self.fake_grok('exit 0\n')
        e = self.one('grok')
        self.assertEqual((e['state'], e['detail_code']), ('unknown', 'leader_not_running'))
        self.assertFalse(self.marker.exists())
        self.leader_socket()
        self.fake_grok('echo "Error: You are not signed in" >&2\nexit 1\n')
        self.assertEqual(self.one('grok')['detail_code'], 'not_signed_in')
        self.assertTrue(self.marker.exists())
        self.fake_grok('echo "Usage limits are managed by your team."\nexit 0\n')
        self.assertEqual(self.one('grok')['detail_code'], 'team_managed')
        self.fake_grok(f'cat "{QUOTA_FIXTURES/"grok-usage.json"}"\n')
        e = self.one('grok')
        self.assertGreaterEqual(len(e['windows']), 1)
        self.assertEqual({w['window']: w['remaining_fraction'] for w in e['windows']}, {'5h': 0.7, '7d': 0.6})
        self.assertEqual((e['state'], e['window'], e['detail_code']), ('ok', '7d', None))
        self.assertNotIn('account', (QUOTA_FIXTURES/'grok-usage.json').read_text().lower())

    # ---- Q5 isolation and one transaction

    def test_q5_isolation_single_transaction(self):
        self.leader_socket()
        self.fake_agy()
        self.fake_grok(f'cat "{QUOTA_FIXTURES/"grok-usage.json"}"\n')
        statements = []
        real_connect = G['connect']

        def traced(*args, **kw):
            db = real_connect(*args, **kw)
            db.set_trace_callback(statements.append)
            return db

        def boom(ctx):
            raise RuntimeError('codex adapter broke')

        with mock.patch.dict(G, connect=traced), mock.patch.dict(quota['ADAPTERS'], codex=boom):
            code, out = self.in_process('quota', 'check')
        self.assertEqual(code, 0)
        out = {(e['harness'], e['pool']): e for e in json.loads(out)}
        self.assertEqual(set(out), {('claude-code', 'default'), ('codex', 'default'), ('agy', 'gemini'),
                                    ('agy', 'claude-gpt'), ('grok', 'default')})
        self.assertEqual((out['codex', 'default']['state'], out['codex', 'default']['detail_code']),
                         ('unknown', 'adapter_error'))
        self.assertEqual(out['claude-code', 'default']['detail_code'], 'no_source')
        self.assertEqual(out['agy', 'gemini']['state'], 'exhausted')
        self.assertEqual(out['grok', 'default']['state'], 'ok')
        self.assertEqual({e['origin'] for e in out.values()}, {'adapter'})
        self.assertEqual(sum(s.strip().upper().startswith('BEGIN IMMEDIATE') for s in statements), 1)
        self.assertEqual(len(self.rows()), 5)
        self.assertEqual(len({r['checked_at'] for r in self.rows()}), 1)
        self.assertNotIn('codex adapter broke', self.dump())

    # ---- Q6 environment and output filter

    def test_q6_minimal_env_and_filter(self):
        envfile = self.root/'agy-env.txt'
        sample = (QUOTA_FIXTURES/'agy-usage.txt').read_text()+'user@example.com /Users/someone/x\n'
        self.fake_agy(sample, extra=f'env > "{envfile}"\necho "user@example.com /Users/someone/x" >&2\n')
        result = self.track('quota', 'check', '--harness', 'agy', env=dict(GG_SECRET_TEST='x', OPENAI_API_KEY='y'))
        self.assertEqual(result.returncode, 0, result.stderr)
        env = dict(line.split('=', 1) for line in envfile.read_text().splitlines() if '=' in line)
        self.assertNotIn('GG_SECRET_TEST', env)
        self.assertNotIn('OPENAI_API_KEY', env)
        self.assertTrue({'PATH', 'HOME', 'LANG', 'TERM', 'NO_COLOR'} <= set(env))
        self.assertEqual(env['HOME'], str(self.home))
        self.assertEqual((env['LANG'], env['TERM'], env['NO_COLOR']), ('en_US.UTF-8', 'dumb', '1'))
        self.assertTrue(env['PATH'].startswith('/usr/bin:/bin:'))
        for text in (result.stdout.decode(), result.stderr.decode(), self.dump()):
            self.assertNotIn('@example.com', text)
            self.assertNotIn('/Users/someone', text)
        self.assertEqual(len(self.rows()), 2)
        s = quota['sanitize']('mail user@example.com at /Users/someone/x and '+str(self.home)+'/y '+'z'*300, self.home)
        self.assertTrue(s.startswith('mail <email> at /Users/<user>/x and ~/y '))
        self.assertEqual(len(s), 200)

    # ---- Q7 cache reads

    def test_q7_lookup_and_if_stale(self):
        cfg = self.cfg()
        adapter_row = dict(harness='codex', pool='default', state='ok', remaining_fraction=0.8, resets_at=None, window='7d',
                           windows=[dict(window='7d', remaining_fraction=0.8, resets_at=None)], source='codex-rollout',
                           detail_code=None, observed_at=T0, checked_at=T0)
        self.upsert([adapter_row], expires_at=T0+900)
        self.upsert([dict(harness='codex', pool='default', state='exhausted', windows=[], source='manual', checked_at=T0)],
                    origin='manual', expires_at=T0+3600)
        db = self.connect()
        try:
            look = lambda now, h='codex': cat_mod['quota_lookup'](db, h, 'default', now, cfg)
            self.assertEqual((look(T0)['origin'], look(T0)['effective_state']), ('manual', 'exhausted'))
            self.assertEqual((look(T0+1000)['origin'], look(T0+1000)['effective_state']), ('manual', 'exhausted'))
            stale = look(T0+4000)
            self.assertEqual((stale['state'], stale['detail_code'], stale['effective_state']), ('unknown', 'stale', 'unknown'))
            self.assertEqual(stale['checked_at'], T0)
            none = look(T0, 'agy')
            self.assertEqual((none['state'], none['detail_code']), ('unknown', 'no_data'))
        finally:
            db.close()
        reset = dict(harness='claude-code', pool='default', state='exhausted', remaining_fraction=0.05, resets_at=T0-10,
                     window='7d', windows=[dict(window='7d', remaining_fraction=0.05, resets_at=T0-10)],
                     source='claude-statusline', checked_at=T0-100)
        self.assertEqual(cat_mod['quota_state'](reset, T0, cfg)['state'], 'ok')
        self.assertEqual(cat_mod['quota_state'](reset, T0-20, cfg)['state'], 'exhausted')

        now = int(time.time())
        self.upsert([dict(adapter_row, harness='agy', pool='gemini', checked_at=now)], now=now, expires_at=now+900)
        self.fake('agy', f'touch "{self.marker}"\nexit 0\n')
        self.assertEqual(self.ok('quota', 'check', '--harness', 'agy', '--if-stale'), [])
        self.assertFalse(self.marker.exists())

    # ---- Q8 set / clear / repeated check

    def test_q8_set_clear_and_events(self):
        now = int(time.time())
        self.refused('quota_invalid', 4, 'quota', 'set', 'claude-code', '--state', 'ok', '--until', iso(now+8*86400))
        self.refused('quota_invalid', 4, 'quota', 'set', 'claude-code', '--state', 'ok', '--until', iso(now-60))
        self.refused('quota_invalid', 4, 'quota', 'set', 'claude-code', '--state', 'ok', '--until', '2026-12-07T10:00:00')
        row = self.ok('quota', 'set', 'claude-code', '--state', 'ok', '--until', iso(now+3600), '--note', '操作者確認')
        self.assertEqual((row['origin'], row['state'], row['source'], row['note']), ('manual', 'ok', 'manual', '操作者確認'))
        self.assertEqual(self.ok('quota', 'clear', 'claude-code'), dict(harness='claude-code', pool='default', deleted=True))
        self.assertEqual(self.ok('quota', 'clear', 'claude-code'), dict(harness='claude-code', pool='default', deleted=False))
        self.assertEqual(self.rows(), [])

        count = lambda: len(self.rows("SELECT * FROM event WHERE source='tt-quota' AND kind='quota_state'"))
        self.fake_agy()
        first = self.ok('quota', 'check', '--harness', 'agy')
        after_first = count()
        time.sleep(1.1)
        second = self.ok('quota', 'check', '--harness', 'agy')
        self.assertEqual([e['state'] for e in first], [e['state'] for e in second])
        self.assertEqual(count(), after_first)
        evidence = self.rows("SELECT evidence_ref FROM event WHERE source='tt-quota' AND kind='quota_state'"
                             " AND evidence_ref LIKE 'agy/%' ORDER BY evidence_ref")
        self.assertEqual([e['evidence_ref'] for e in evidence],
                         ['agy/claude-gpt ∅ → ok src=agy-usage detail=reset_unverified',
                          'agy/gemini ∅ → exhausted src=agy-usage'])
        show = self.ok('quota', 'show', '--harness', 'agy')
        self.assertEqual(set(show), {'ttl_seconds', 'now', 'entries'})
        self.assertEqual(set(show['entries'][0]), set(cat_mod['QUOTA_FIELDS']))

    def test_quota_upsert_requires_transaction(self):
        db = self.connect()
        try:
            with self.assertRaises(RuntimeError):
                core['quota_upsert'](db, dict(harness='codex', pool='default', state='ok', source='x'), 'adapter', T0,
                                     expires_at=T0+1)
        finally:
            db.close()

    def test_null_adapter_harness_outputs_empty(self):
        self.assertEqual(self.ok('quota', 'check', '--harness', 'gemini-cli'), [])
        self.assertEqual(self.rows(), [])

    # ---- Q9 read paths never start a subprocess

    def test_q9_no_subprocess_in_read_paths(self):
        db = self.connect()
        try:
            db.execute("""INSERT INTO task(id,project,title,state,driver,next_action,last_action,last_at,check_at)
                VALUES ('q9-task','demo','q9','ready','dispatcher','派工','fixture',100,100)""")
        finally:
            db.close()
        calls = []

        def refuse(*args, **kw):
            calls.append(args)
            raise AssertionError('subprocess started')
        with mock.patch('subprocess.run', side_effect=refuse), mock.patch('subprocess.Popen', side_effect=refuse):
            code, out = self.in_process('claim', '--route', '--extended')
            self.assertEqual(code, 0)
            row = next(r for r in json.loads(out) if r['task'] == 'q9-task')
            # The routing fixture's chain is non-empty, so pick_route ran (no quota rows: primary kept, needs_manual).
            self.assertEqual((row['route']['status'], row['route']['fallback']['needs_manual']), ('locked', True))
            self.assertEqual(row['parallel']['value'], 'parallel')
            for args in (('quota', 'show'), ('parallel', 'show', 'q9-task'), ('model', 'chain', 'show', 'q9-task')):
                code, out = self.in_process(*args)
                self.assertEqual(code, 0, args)
                json.loads(out)
        self.assertEqual(calls, [])

    # ---- Q10 CLI path resolution under a lean PATH

    def test_q10_cli_paths_and_search_dirs(self):
        lean = dict(self.env, PATH='/usr/bin:/bin')
        x = self.root/'x'
        envfile = self.root/'agy-env.txt'
        self.fake_agy(extra=f'env > "{envfile}"\n', folder=x)
        cfg = self.cfg(cli_paths={'agy': str(x/'agy')})
        with mock.patch.dict(os.environ, lean):
            entries = {e['pool']: e for e in quota['run'](['agy'], self.ctx(cfg))}
        self.assertEqual((entries['gemini']['state'], entries['claude-gpt']['state']), ('exhausted', 'ok'))
        env = dict(line.split('=', 1) for line in envfile.read_text().splitlines() if '=' in line)
        self.assertIn(str(x), env['PATH'].split(':'))

        self.fake_agy(folder=self.bin)        # on the search path, but cli_paths wins and is not followed by a search
        cfg = self.cfg(cli_paths={'agy': str(x/'nope')})
        with mock.patch.dict(os.environ, dict(self.env)):
            entries = quota['run'](['agy'], self.ctx(cfg, search_dirs=[str(self.bin)]))
        self.assertEqual({(e['state'], e['detail_code']) for e in entries}, {('unknown', 'adapter_not_installed')})

        self.leader_socket()
        self.fake('grok', f'touch "{self.marker}"\ncat "{QUOTA_FIXTURES/"grok-usage.json"}"\n', self.home/'.grok/bin')
        env = {k: v for k, v in lean.items() if k != 'GG_TRACKING_QUOTA_SEARCH_DIRS'}
        with mock.patch.dict(os.environ, env, clear=True):
            defaults = quota['default_search_dirs'](self.home)
            self.assertEqual(defaults, ['/opt/homebrew/bin', '/usr/local/bin', str(self.home/'.local/bin'),
                                        str(self.home/'.grok/bin')])
            # only the home-relative default dirs: the test never searches the real /opt/homebrew/bin or /usr/local/bin
            mine = [d for d in defaults if d.startswith(str(self.home))]
            entries = quota['run'](['grok'], self.ctx(search_dirs=mine))
        self.assertTrue(self.marker.exists())
        self.assertEqual(entries[0]['state'], 'ok')


if __name__ == '__main__':
    unittest.main()
