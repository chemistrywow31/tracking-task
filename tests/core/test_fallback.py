"""§8 F series (Stage C): harness fallback chains at claim time, records, previews and outputs."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import hashlib
import hmac
import json
from pathlib import Path
import sys
import threading
import unittest
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
from stagec_helpers import (EXAMPLE, FIXTURE, StageCBase, T0, T_AFTER, core, store)  # noqa: E402
from ttenv import BIN, EXAMPLES, FIXTURES, load  # noqa: E402,F401

STAGE_B_ROUTE = ['mode', 'segment', 'status', 'harness', 'model', 'effort', 'label', 'resolved_model', 'cli_model',
                 'launch_args', 'catalog_version', 'origin', 'error', 'error_changed']
SEVEN = ['batch', 'task', 'project', 'rev', 'reason', 'next', 'evidence']


class FallbackTests(StageCBase):
    def dev_claim(self, key):
        """Claim the dev ready wake of `key` (extended) and return (route row, model_claim row)."""
        row = self.row(self.claim(), key)
        claim = next(c for c in self.claims(key) if c['segment'] == 'dev')
        return row, claim

    def f3_setup(self, *projects):
        """F3 precondition: spec claimed while claude-code is ok, advanced to dev, then claude-code exhausted
        and agy claude-gpt ok. Returns the key(s)."""
        keys = self.registered(*(projects or ('demo',)))
        keys = keys if isinstance(keys, list) else [keys]
        self.quota('claude-code', 'ok')
        for key in keys:
            self.to_dev(key)
        self.quota('claude-code', 'exhausted', now=T0+1)
        self.quota('agy', 'ok', pool='claude-gpt')
        return keys if len(keys) > 1 else keys[0]

    def eval_of(self, claim):
        return json.loads(claim['fallback_eval'])

    # ---- F1–F21 ----------------------------------------------------------
    def test_f1_no_routing_is_first_round(self):
        self.catalog = self.write_catalog('plain.json', json.loads(FIXTURE.read_text()))
        key = self.registered('demo')
        route = self.row(self.claim(), key)['route']
        self.assertEqual((route['mode'], route['segment'], route['status'], route['label']), ('new', 'spec', 'locked', 'Claude·opus·high'))
        claim, = self.claims(key)
        self.assert_no_fallback(claim)
        self.assertIsNone(route['fallback'])
        self.assertEqual(self.fallback_events(), [])

    def test_f2_primary_ok(self):
        key = self.registered('demo')
        self.quota('claude-code', 'ok')
        route = self.row(self.claim(), key)['route']
        self.assertEqual((route['status'], route['label']), ('locked', 'Claude·opus·high'))
        claim, = self.claims(key)
        self.assertEqual((claim['fallback_index'], claim['fallback_reason'], claim['needs_manual']), (0, 'primary_ok', 0))
        self.assertEqual((claim['requested_harness'], claim['requested_model'], claim['requested_effort']),
                         (claim['harness'], claim['model'], claim['effort']))
        ev = self.eval_of(claim)
        self.assertEqual([c['class'] for c in ev['candidates']], ['usable', 'not_tried', 'not_tried', 'not_tried'])
        self.assertFalse(ev['handoff_first'])
        self.assertEqual(self.fallback_events(), [])
        self.assertEqual((route['fallback']['used'], route['fallback']['changed'], route['fallback']['handoff_first']),
                         (False, False, False))

    def test_f3_switch_on_exhausted_and_resend(self):
        key = self.f3_setup()
        row, claim = self.dev_claim(key)
        route = row['route']
        self.assertEqual((route['status'], route['label'], route['launch_args']),
                         ('locked', 'agy·claude-opus-4-6·medium', ['--model', 'claude-opus-4-6-medium']))
        self.assertEqual((claim['fallback_index'], claim['fallback_reason']), (2, 'quota_exhausted'))
        cand = self.eval_of(claim)['candidates'][1]
        self.assertEqual((cand['class'], cand['code']), ('catalog', 'harness_not_allowed'))
        dev = self.db.execute("SELECT harness,model,effort FROM task_model WHERE task_id=? AND segment='dev'", (key,)).fetchone()
        self.assertEqual(tuple(dev), ('claude-code', 'opus', 'medium'))
        events = self.fallback_events(key)
        self.assertEqual([e['evidence_ref'] for e in events],
                         ['dev Claude·opus·medium → agy·claude-opus-4-6·medium reason=quota_exhausted quota=ok@manual idx=2'])
        self.assertEqual((events[0]['kind'], events[0]['run_id']), ('ui_model_fallback', None))
        self.assertTrue(route['fallback']['changed'])
        self.assertTrue(route['fallback']['handoff_first'])
        # resend: snapshot unchanged, changed=false, still one event.
        before = self.claims(key)
        self.expire(key)
        again = self.row(self.claim(), key)['route']
        self.assertEqual(self.claims(key), before)
        self.assertEqual((again['label'], again['fallback']['changed'], again['fallback']['index']),
                         ('agy·claude-opus-4-6·medium', False, 2))
        self.assertEqual(len(self.fallback_events(key)), 1)

    def test_f4_primary_unavailable(self):
        key = self.registered('demo')
        self.set_route(key, 'spec', 'agy', 'gemini-2.5-pro', 'high', now=T_AFTER)
        self.quota('claude-code', 'ok')
        route = self.row(self.claim(now=T0+100), key)['route']
        claim, = self.claims(key)
        self.assertEqual((route['status'], route['label']), ('locked', 'Claude·opus·high'))
        self.assertEqual((claim['fallback_reason'], claim['fallback_index']), ('unavailable', 1))

    def test_f5_primary_unknown_switch(self):
        key = self.registered('demo')
        self.quota('agy', 'ok', pool='claude-gpt')
        route = self.row(self.claim(), key)['route']
        claim, = self.claims(key)
        self.assertEqual((route['harness'], claim['fallback_reason'], claim['fallback_index']), ('agy', 'quota_unknown', 2))

    def test_f5_nothing_known_keeps_primary(self):
        key = self.registered('demo')
        route = self.row(self.claim(), key)['route']
        claim, = self.claims(key)
        self.assertEqual((route['label'], claim['fallback_index'], claim['needs_manual']), ('Claude·opus·high', 0, 1))
        events = self.fallback_events(key)
        self.assertEqual(len(events), 1)
        self.assertTrue(events[0]['evidence_ref'].endswith('quota=unknown@none idx=0 needs_manual'), events[0]['evidence_ref'])
        self.assertTrue(route['fallback']['changed'])
        self.assertFalse(route['fallback']['handoff_first'])

    def test_f6_keep_by_harness(self):
        self.variant(lambda d: d['routing']['quota'].__setitem__('on_unknown_by_harness', {'claude-code': 'keep'}))
        key = self.registered('demo')
        self.quota('agy', 'ok', pool='claude-gpt')
        route = self.row(self.claim(), key)['route']
        claim, = self.claims(key)
        self.assertEqual((route['harness'], claim['needs_manual'], claim['fallback_index']), ('claude-code', 0, 0))
        self.assertEqual(self.fallback_events(), [])

    def test_f7_ask_blocks_then_locks(self):
        self.variant(lambda d: d['routing']['quota'].__setitem__('on_unknown', 'ask'))
        key = self.registered('demo')
        self.quota('agy', 'ok', pool='claude-gpt')
        route = self.row(self.claim(), key)['route']
        claim, = self.claims(key)
        self.assertEqual((route['status'], route['error'], route['error_changed']), ('blocked', 'quota_unknown', True))
        self.assertEqual(claim['needs_manual'], 1)
        self.assertEqual([c['class'] for c in self.eval_of(claim)['candidates'][1:]], ['not_tried']*3)
        self.assertEqual((route['fallback']['used'], route['fallback']['index']), (False, None))
        self.quota('claude-code', 'ok', now=T0+10)
        self.expire(key)
        again = self.row(self.claim(), key)['route']
        self.assertEqual((again['status'], again['label']), ('locked', 'Claude·opus·high'))

    def test_f8_all_exhausted(self):
        self.variant(lambda d: next(h for h in d['harnesses'] if h['id'] == 'grok').__setitem__('models', []))
        key = self.registered('demo')
        self.quota('claude-code', 'exhausted')
        self.quota('agy', 'exhausted', pool='claude-gpt')
        self.quota('agy', 'exhausted', pool='gemini')
        route = self.row(self.claim(), key)['route']
        self.assertEqual((route['status'], route['error']), ('blocked', 'fallback_exhausted'))
        self.assertEqual([c['code'] for c in route['fallback']['chain']],
                         ['quota_exhausted', 'harness_not_allowed', 'quota_exhausted', 'no_models'])

    def test_f9_unknown_link_switch(self):
        key = self.registered('demo')
        self.quota('claude-code', 'exhausted')
        route = self.row(self.claim(), key)['route']
        claim, = self.claims(key)
        self.assertEqual((route['harness'], claim['needs_manual'], claim['fallback_reason']), ('agy', 1, 'quota_exhausted'))

    def test_f10_tracking_primary_codex(self):
        key = self.registered('tracking')
        self.to_dev(key)
        self.quota('codex', 'exhausted')
        self.quota('claude-code', 'ok')
        row, claim = self.dev_claim(key)
        self.assertEqual((row['route']['label'], claim['fallback_index']), ('Claude·opus·medium', 1))

    def test_f10_demo_never_codex(self):
        self.variant(lambda d: next(h for h in d['harnesses'] if h['id'] == 'grok').__setitem__('models', []))
        key = self.registered('demo')
        self.quota('claude-code', 'ok')
        self.to_dev(key)
        self.quota('claude-code', 'exhausted', now=T0+1)
        self.quota('codex', 'ok')
        self.quota('agy', 'exhausted', pool='claude-gpt')
        row, claim = self.dev_claim(key)
        self.assertEqual((row['route']['status'], row['route']['error']), ('blocked', 'fallback_exhausted'))
        self.assertNotIn('codex', {row['route']['harness'], claim['harness']})

    def test_f11_task_chain_override(self):
        self.variant(lambda d: next(h for h in d['harnesses'] if h['id'] == 'grok').__setitem__('models', []))
        a, b = self.f3_setup('demo', 'demo')
        out = self.ok('model', 'chain', 'set', a, 'dev', '--links', 'grok,agy')
        self.assertEqual((out['links'], out['changed']), ([dict(harness='grok', model=None, effort=None),
                                                           dict(harness='agy', model=None, effort=None)], True))
        empty = self.ok('model', 'chain', 'set', b, 'dev', '--links', '')
        self.assertEqual((empty['links'], empty['changed']), ([], True))
        rows = self.claim()
        ra, rb = self.row(rows, a)['route'], self.row(rows, b)['route']
        ca = next(c for c in self.claims(a) if c['segment'] == 'dev')
        ev = self.eval_of(ca)
        self.assertEqual([(c['harness'], c['code']) for c in ev['candidates']],
                         [('claude-code', 'quota_exhausted'), ('grok', 'no_models'), ('agy', None)])
        self.assertEqual((ra['harness'], ca['fallback_index'], ev['chain_source']), ('agy', 2, 'task'))
        cb = next(c for c in self.claims(b) if c['segment'] == 'dev')
        self.assertEqual(rb['label'], 'Claude·opus·medium')
        self.assert_no_fallback(cb)
        reset = self.ok('model', 'chain', 'reset', a, 'dev')
        self.assertEqual((reset['chain_source'], reset['changed']), ('global', True))
        shown = self.ok('model', 'chain', 'show', a)
        self.assertEqual(shown['chains']['dev']['chain_source'], 'global')

    def test_f11_segmented_project_chain(self):
        agy = dict(harness='agy', model=None, effort=None)
        self.variant(lambda d: d['routing']['fallback'].__setitem__('projects', {'demo': {'spec': [agy]}}))
        key = self.f3_setup()
        row, claim = self.dev_claim(key)
        self.assertEqual(row['route']['label'], 'Claude·opus·medium')
        self.assert_no_fallback(claim)
        self.assertEqual(self.fallback_events(), [])
        shown = self.ok('model', 'chain', 'show', key)['chains']
        self.assertEqual(shown['dev']['chain_source'], 'project')
        self.assertEqual([(lnk['harness'], lnk['model'], lnk['effort']) for lnk in shown['spec']['links']], [('agy', None, None)])
        self.assertEqual((shown['dev']['links'], shown['ship']['links']), ([], []))

    def test_f12_expired_quota_is_unknown(self):
        key = self.registered('demo')
        self.quota('claude-code', 'exhausted', origin='adapter', now=T0-2000, expires_at=T0-1000)
        self.quota('agy', 'ok', pool='claude-gpt')
        route = self.row(self.claim(), key)['route']
        claim, = self.claims(key)
        self.assertEqual((route['harness'], claim['fallback_reason']), ('agy', 'quota_unknown'))
        self.assertEqual(self.eval_of(claim)['candidates'][0]['quota']['detail_code'], 'stale')

    def test_f13_low_default(self):
        key = self.registered('demo')
        self.quota('claude-code', 'low', remaining=0.2)
        self.quota('agy', 'ok', pool='claude-gpt')
        route = self.row(self.claim(), key)['route']
        claim, = self.claims(key)
        self.assertEqual((route['harness'], claim['quota_state']), ('claude-code', 'low'))

    def test_f13_low_switch_variant(self):
        self.variant(lambda d: d['routing']['quota'].__setitem__('switch_on', ['exhausted', 'low']))
        key = self.registered('demo')
        self.quota('claude-code', 'low', remaining=0.2)
        self.quota('agy', 'ok', pool='claude-gpt')
        route = self.row(self.claim(), key)['route']
        claim, = self.claims(key)
        self.assertEqual((route['harness'], claim['fallback_reason']), ('agy', 'quota_low'))

    def test_f14_frozen_history_batch(self):
        key = self.f3_setup()
        self.dev_claim(key)
        before = [c for c in self.claims(key) if c['segment'] == 'dev']
        self.ok('model', 'chain', 'set', key, 'dev', '--links', 'grok')
        self.quota('claude-code', 'ok', now=T0+5)
        self.expire(key)
        second = self.row(self.claim(), key)
        self.assertEqual([c for c in self.claims(key) if c['segment'] == 'dev'], before)
        history = self.ok('model', 'history', key)
        dev = next(h for h in history if h['segment'] == 'dev')
        self.assertEqual((dev['fallback']['index'], dev['fallback']['requested']['label']), (2, 'Claude·opus·medium'))
        self.assertTrue(dev['fallback']['handoff_first'])
        spec = next(h for h in history if h['segment'] == 'spec')['fallback']
        self.assertEqual((spec['index'], spec['reason'], spec['handoff_first']), (0, 'primary_ok', False))
        batch = self.ok('model', 'batch', second['batch'])
        route = next(r for r in batch if r['task'] == key)['route']
        self.assertIn('fallback', route)
        self.assertIn('warnings', route)
        self.assertEqual((route['fallback']['index'], route['fallback']['changed']), (2, False))

    def test_f15_readonly_preview(self):
        key = self.f3_setup()
        with core['transaction'](self.db):
            core['refresh'](self.db, self.tick())
        dump = list(self.db.iterdump())
        result = self.cli('event-source', '--readonly', '--route', '--extended')
        self.assertEqual(result.returncode, 0, result.stderr)
        route = self.row(json.loads(result.stdout), key)['route']
        self.assertEqual((route['mode'], route['fallback']['index'], route['fallback']['changed']), ('preview', 2, False))
        self.assertEqual(dump, list(self.db.iterdump()))

    def test_f16_outputs_and_flags(self):
        a = self.registered('demo')
        self.quota('claude-code', 'ok')
        ext = self.cli('event-source', '--route', '--extended')
        self.assertEqual(ext.returncode, 0, ext.stderr)
        row = self.row(json.loads(ext.stdout), a)
        self.assertEqual(list(row), SEVEN+['route', 'parallel'])
        self.assertEqual(list(row['route']), STAGE_B_ROUTE+['fallback', 'warnings'])
        self.assertEqual(row['parallel']['value'], 'parallel')
        b = self.registered('demo')
        plain = self.cli('event-source', '--route')
        self.assertEqual(plain.returncode, 0, plain.stderr)
        row = self.row(json.loads(plain.stdout), b)
        self.assertEqual(list(row), SEVEN+['route'])
        self.assertEqual(list(row['route']), STAGE_B_ROUTE)
        for args in (('--extended',), ('--extended', '--shadow')):
            bad = self.cli('event-source', *args)
            self.assertEqual((bad.returncode, bad.stdout), (2, b''))
        claim_bad = self.cli('track', 'claim', '--extended')
        self.assertEqual((claim_bad.returncode, claim_bad.stdout), (2, b''))
        # webhook items carry route (with fallback, warnings) and parallel; HMAC unchanged.
        c = self.registered('demo')
        received = {}

        class Hook(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                received['body'] = self.rfile.read(int(self.headers['Content-Length']))
                received['signature'] = self.headers['X-Tracker-Signature']
                self.send_response(204)
                self.end_headers()
        server = HTTPServer(('127.0.0.1', 0), Hook)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        delivery = load('delivery')
        secret = b'fixture-secret-not-real'
        config = (urlsplit(f'http://127.0.0.1:{server.server_port}/hook'), secret)
        delivery['post'](self.db, core, config, self.tick(), route=True, catalog=str(self.catalog), extended=True)
        payload = json.loads(received['body'])
        item = next(i for i in payload['items'] if i['task'] == c)
        self.assertIn('parallel', item)
        self.assertTrue({'fallback', 'warnings'} <= set(item['route']))
        expected = 'sha256='+hmac.new(secret, received['body'], hashlib.sha256).hexdigest()
        self.assertTrue(hmac.compare_digest(received['signature'], expected))

    def test_f16_route_only_never_switches(self):
        key = self.registered('demo')
        self.quota('claude-code', 'exhausted')
        self.quota('agy', 'ok', pool='claude-gpt')
        out = self.cli('event-source', '--route')
        self.assertEqual(out.returncode, 0, out.stderr)
        route = self.row(json.loads(out.stdout), key)['route']
        self.assertEqual((route['label'], route['launch_args']), ('Claude·opus·high', ['--model', 'opus', '--effort', 'high']))
        claim, = self.claims(key)
        self.assert_no_fallback(claim)
        self.assertEqual(self.fallback_events(), [])
        self.expire(key)
        again = self.cli('event-source', '--route', '--extended')
        self.assertEqual(again.returncode, 0, again.stderr)
        route = self.row(json.loads(again.stdout), key)['route']
        self.assertEqual((route['status'], route['label'], route['fallback']), ('locked', 'Claude·opus·high', None))
        self.assertEqual(self.claims(key), [claim])

    def test_f17_dispatch_binds_fallback_snapshot(self):
        key = self.f3_setup()
        self.dev_claim(key)
        rev = self.task(key)['rev']
        done = self.cli('track', 'dispatch', '--task', key, '--expect-rev', str(rev), '--request', 'req-f17', '--require-route')
        self.assertEqual(done.returncode, 0, done.stderr)
        dev = next(c for c in self.claims(key) if c['segment'] == 'dev')
        self.assertEqual((dev['run_id'], dev['harness']), ('req-f17', 'agy'))

    def test_f18_deprecated_warning(self):
        def change(d):
            opus = next(m for h in d['harnesses'] if h['id'] == 'claude-code' for m in h['models'] if m['id'] == 'opus')
            opus.update(deprecated=True, replaced_by='sonnet')
        self.variant(change)
        key = self.registered('demo')
        self.quota('claude-code', 'ok')
        route = self.row(self.claim(), key)['route']
        self.assertEqual((route['status'], route['model']), ('locked', 'opus'))
        self.assertEqual(route['warnings'], [{'code': 'deprecated', 'model': 'opus', 'replaced_by': 'sonnet'}])

    def test_f19_factory_never_switches(self):
        self.factory()
        a, b = self.registered('demo', 'demo')
        self.quota('claude-code', 'exhausted')
        self.quota('agy', 'ok', pool='claude-gpt')
        self.quota('agy', 'ok', pool='gemini')
        rows = self.claim()
        self.to_dev(b)
        rows += self.claim()
        spec = self.row(rows, a)['route']
        dev = [r for r in rows if r['task'] == b and r['route']['segment'] == 'dev'][0]['route']
        self.assertEqual((spec['label'], dev['label']), ('Claude·opus·high', 'Claude·opus·medium'))
        self.assertEqual((spec['fallback'], dev['fallback']), (None, None))
        for c in self.claims():
            self.assertEqual(c['status'], 'locked')
            self.assert_no_fallback(c)
        self.assertEqual(self.fallback_events(), [])

    def test_f20_usable_beats_keep_unknown(self):
        self.variant(lambda d: d['routing']['quota'].__setitem__('on_unknown_by_harness', {'claude-code': 'keep'}))
        key = self.registered('tracking')
        self.to_dev(key)
        self.quota('codex', 'exhausted')
        self.quota('agy', 'ok', pool='claude-gpt')
        row, claim = self.dev_claim(key)
        self.assertEqual((row['route']['label'], claim['fallback_index'], claim['needs_manual']),
                         ('agy·claude-opus-4-6·medium', 2, 0))
        self.assertEqual(self.eval_of(claim)['candidates'][1]['class'], 'keep_unknown')

    def test_f20_keep_unknown_link(self):
        self.variant(lambda d: d['routing']['quota'].__setitem__('on_unknown_by_harness', {'claude-code': 'keep'}))
        key = self.registered('tracking')
        self.to_dev(key)
        self.quota('codex', 'exhausted')
        self.quota('agy', 'exhausted', pool='claude-gpt')
        row, claim = self.dev_claim(key)
        self.assertEqual((row['route']['label'], claim['fallback_index'], claim['needs_manual'], claim['fallback_reason']),
                         ('Claude·opus·medium', 1, 0, 'quota_exhausted'))
        self.assertEqual(len(self.fallback_events(key)), 1)
        self.assertTrue(row['route']['fallback']['changed'])

    def test_f21_blocked_then_first_round(self):
        self.variant(lambda d: next(h for h in d['harnesses'] if h['id'] == 'grok').__setitem__('models', []))
        key = self.registered('demo')
        self.quota('claude-code', 'exhausted')
        self.quota('agy', 'exhausted', pool='claude-gpt')
        self.quota('agy', 'exhausted', pool='gemini')
        route = self.row(self.claim(), key)['route']
        self.assertEqual((route['status'], route['error']), ('blocked', 'fallback_exhausted'))
        claim, = self.claims(key)
        self.assertEqual((claim['requested_harness'], claim['fallback_index']), ('claude-code', None))
        self.assertIsNotNone(claim['fallback_eval'])
        self.expire(key)
        again = self.row(self.claim(extended=False), key)['route']
        self.assertEqual((again['status'], again['label']), ('locked', 'Claude·opus·high'))
        claim, = self.claims(key)
        self.assert_no_fallback(claim)

    def test_example_catalog_only_dev_switches(self):
        """Brief values: the example's chain covers dev only; spec and ship stay first-round."""
        self.variant(lambda d: None, base=EXAMPLE)
        key = self.registered('demo')
        self.quota('claude-code', 'exhausted')
        self.quota('agy', 'ok', pool='claude-gpt')
        spec = self.row(self.claim(), key)['route']
        self.assertEqual((spec['harness'], spec['fallback']), ('claude-code', None))
        self.to_dev(key)
        dev = self.row(self.claim(), key)['route']
        self.assertEqual((dev['harness'], dev['fallback']['used'], dev['fallback']['handoff_first']), ('agy', True, True))
        self.to_review(key)
        self.advance(key, 'ship')
        ship = self.row(self.claim(), key)['route']
        self.assertEqual((ship['harness'], ship['fallback']), ('claude-code', None))
        by_seg = {c['segment']: c for c in self.claims(key)}
        self.assert_no_fallback(by_seg['spec'])
        self.assert_no_fallback(by_seg['ship'])
        self.assertEqual(by_seg['dev']['fallback_index'], 2)


    # ---- extra: store chain actions and retarget ---------------------------
    def test_chain_set_store_actions(self):
        key = self.registered('demo')
        store = core['ui']
        nope = [dict(harness='nope', model=None, effort=None)]
        with self.assertRaises(store['Error']) as caught:
            self.mut(key, 'model/chain_set', dict(segment='dev', links=nope))
        self.assertEqual((caught.exception.status, caught.exception.payload['code'], caught.exception.payload['detail']['index']),
                         (422, 'chain_invalid', 0))
        dup = [dict(harness='agy', model=None, effort=None), dict(harness='agy', model='claude-opus-4-6', effort=None)]
        with self.assertRaises(store['Error']) as caught:
            self.mut(key, 'model/chain_set', dict(segment='dev', links=dup))
        self.assertEqual(caught.exception.payload['detail']['index'], 1)
        ui_rev = self.task(key)['ui_rev']
        links = [dict(harness=h, model=None, effort=None) for h in ('codex', 'agy', 'grok')]
        self.mut(key, 'model/chain_set', dict(segment='dev', links=links))
        self.mut(key, 'model/chain_set', dict(segment='dev', links=links))
        self.mut(key, 'model/chain_reset', dict(segment='dev'))
        self.mut(key, 'model/chain_reset', dict(segment='dev'))
        events = self.db.execute("""SELECT kind,evidence_ref FROM event WHERE task_id=? AND kind LIKE 'ui_model_chain_%'
            ORDER BY rowid""", (key,)).fetchall()
        self.assertEqual([tuple(e) for e in events], [('ui_model_chain_set', 'dev ∅ → Codex>agy>Grok src=ui'),
                                                      ('ui_model_chain_reset', 'dev Codex>agy>Grok → ∅ src=ui')])
        self.assertEqual(self.task(key)['ui_rev'], ui_rev+2)

    def test_retarget(self):
        self.variant(lambda d: next(
            m for m in next(h for h in d['harnesses'] if h['id'] == 'agy')['models']
            if m['id'] == 'gemini-2.5-flash'
        ).__setitem__('efforts', [
            e for e in next(
                m for m in next(h for h in d['harnesses'] if h['id'] == 'agy')['models']
                if m['id'] == 'gemini-2.5-flash'
            )['efforts'] if e['id'] != 'high'
        ]))
        a = self.registered('demo')
        self.set_route(a, 'ship', 'agy', 'claude-opus-4-6', 'high')
        self.ok('model', 'chain', 'set', a, 'dev', '--links', 'agy:claude-opus-4-6')
        ui_rev = self.task(a)['ui_rev']
        dump = list(self.db.iterdump())
        dry = self.ok('model', 'retarget', 'claude-code', 'opus', '--to', 'sonnet', '--dry-run')
        self.assertEqual(sorted((r['segment'], r['table'], r['status']) for r in dry),
                         [('dev', 'task_model', 'would_change'), ('spec', 'task_model', 'would_change')])
        self.assertEqual(dump, list(self.db.iterdump()))
        done = self.ok('model', 'retarget', 'claude-code', 'opus', '--to', 'sonnet')
        self.assertEqual({r['status'] for r in done}, {'changed'})
        models = dict(self.db.execute('SELECT segment, model FROM task_model WHERE task_id=?', (a,)).fetchall())
        self.assertEqual((models['spec'], models['dev']), ('sonnet', 'sonnet'))
        self.assertEqual(self.task(a)['ui_rev'], ui_rev+1)
        event = self.db.execute("SELECT source,evidence_ref FROM event WHERE task_id=? AND kind='ui_model_set' ORDER BY rowid DESC",
                                (a,)).fetchone()
        self.assertEqual(event['source'], 'track-ui')
        self.assertTrue(event['evidence_ref'].endswith('src=cli'), event['evidence_ref'])
        # gemini-2.5-flash has no high in this variant: task_model errors (exit 4); effort-less chain link still moves.
        result = self.cli('track', 'model', 'retarget', 'agy', 'claude-opus-4-6', '--to', 'gemini-2.5-flash')
        self.assertEqual(result.returncode, 4, result.stderr)
        rows = json.loads(result.stdout)
        self.assertEqual(sorted((r['table'], r['status'], r['error']) for r in rows),
                         [('task_fallback', 'changed', None), ('task_model', 'error', 'effort_unknown')])
        self.assertEqual(self.db.execute("SELECT model FROM task_model WHERE task_id=? AND segment='ship'", (a,)).fetchone()[0],
                         'claude-opus-4-6')

    def test_retarget_keeps_default_origin(self):
        """PR-1B fix1: a retarget moves the model but a default row stays default, so rule 3 still ignores it."""
        a = self.registered('demo')
        def spec():
            return self.db.execute(
                "SELECT model,origin,default_rule FROM task_model WHERE task_id=? AND segment='spec'",
                (a,),
            ).fetchone()
        before = spec()
        self.assertEqual((before['model'], before['origin']), ('opus', 'default'))
        self.ok('model', 'retarget', 'claude-code', 'opus', '--to', 'sonnet')
        self.assertEqual(tuple(spec()), ('sonnet', 'default', 'retarget:'+before['default_rule']))
        from tt import deps
        self.db.execute('UPDATE task SET segment=NULL WHERE id=?', (a,))
        row = self.db.execute('SELECT * FROM task WHERE id=?', (a,)).fetchone()
        self.assertEqual(deps.derive(self.db, row, {}), ('MERGED', 'default-null-segment'))

    def test_retarget_marks_default_provenance(self):
        """Retarget follow-up: a retargeted default row keeps origin='default' (rule 3) but its rule says it was
        retargeted, and the UI view and the claim stop calling it the default rule's pick."""
        a = self.registered('demo')
        rule = self.db.execute("SELECT default_rule FROM task_model WHERE task_id=? AND segment='spec'", (a,)).fetchone()[0]
        self.ok('model', 'retarget', 'claude-code', 'opus', '--to', 'sonnet')
        self.ok('model', 'retarget', 'claude-code', 'sonnet', '--to', 'opus')
        row = self.db.execute("SELECT model,origin,default_rule FROM task_model WHERE task_id=? AND segment='spec'",
                              (a,)).fetchone()
        self.assertEqual(tuple(row), ('opus', 'default', 'retarget:'+rule))
        view = store['read'](self.db, a, catalog_path=self.catalog)['routes']['spec']
        self.assertEqual((view['origin'], view['default_rule']), ('cli', 'retarget:'+rule))
        self.claim()
        claim = next(c for c in self.claims(a) if c['segment'] == 'spec')
        self.assertEqual(claim['origin'], 'cli')
        # model/reset rewrites the row from the rule again: a plain default.
        self.mut(a, 'model/reset', dict(segment='spec'))
        self.assertEqual(self.db.execute("SELECT origin,default_rule FROM task_model WHERE task_id=? AND segment='spec'",
                                         (a,)).fetchone()[:], ('default', rule))

    def test_retarget_pins_catalog_version_and_updated_at(self):
        """Review follow-up: the retarget UPDATE binds catalog_version=?3 and updated_at=?4; pin both on a changed row."""
        a = self.registered('demo')
        old = self.db.execute("SELECT catalog_version,updated_at FROM task_model WHERE task_id=? AND segment='spec'",
                              (a,)).fetchone()
        self.variant(lambda d: d.__setitem__('catalog_version', 'retarget-pin-v2'))
        at = self.clock + 1000
        a_ = core['parser']().parse_args(['--db', str(self.path), '--catalog', str(self.catalog),
                                          'model', 'retarget', 'claude-code', 'opus', '--to', 'sonnet'])
        _, failed = core['retarget'](a_, store['load_catalog'](a_.catalog), at)
        self.assertFalse(failed)
        row = self.db.execute("SELECT model,catalog_version,updated_at FROM task_model WHERE task_id=? AND segment='spec'",
                              (a,)).fetchone()
        self.assertNotEqual(tuple(old), ('retarget-pin-v2', at))
        self.assertEqual(tuple(row), ('sonnet', 'retarget-pin-v2', at))

    def test_ui_undo_after_retarget_restores_default(self):
        """Review follow-up: restoring default after a retargeted row preserves default_rule on legacy model/reset
        so rule 3 ignores it, and the refactored Task model tab (model-settings.js) restores via model/inherit
        so external resolution suppresses any legacy manual row and follows Global."""
        a = self.registered('demo')
        rule = self.db.execute("SELECT default_rule FROM task_model WHERE task_id=? AND segment='spec'", (a,)).fetchone()[0]
        self.ok('model', 'retarget', 'claude-code', 'opus', '--to', 'sonnet')
        before = store['read'](self.db, a, catalog_path=self.catalog)['routes']['spec']
        self.assertEqual((before.get('origin'), before.get('default_rule')), ('cli', 'retarget:' + rule))
        self.mut(a, 'model/set', dict(segment='spec', harness=before['harness'], model='opus', effort=before['effort']))

        # Verify the refactored frontend Task model tab mounts createTaskModelTabController and restores via model/inherit.
        static_dir = Path(core['__file__']).resolve().parent / 'ui' / 'static'
        app_js = (static_dir / 'app.js').read_text(encoding='utf-8')
        model_js = (static_dir / 'model-settings.js').read_text(encoding='utf-8')
        self.assertIn('createTaskModelTabController', app_js)
        self.assertIn('/model/inherit', model_js)
        self.assertIn("effective_model_config?.source === 'task_override'", model_js)

        # Verify model_config resolution with explicit inherit suppresses a legacy retarget/ui row cleanly.
        from tt import deps, model_config
        from tt.ui import pipelines as ui_pipelines
        builtin_pipes = {'pipelines': ui_pipelines.BUILTIN_PIPELINES}
        resolved_before = model_config.resolve_effective_model_config(
            model_config.default_model_config(),
            pipelines=builtin_pipes,
            stage_key='spec',
            legacy_model={'origin': 'ui', 'harness': before['harness'], 'model': 'opus', 'effort': before['effort']},
        )
        self.assertEqual(resolved_before['source'], 'task_override')
        resolved_inherited = model_config.resolve_effective_model_config(
            model_config.default_model_config(),
            pipelines=builtin_pipes,
            stage_key='spec',
            task_override={'mode': 'inherit'},
            legacy_model={'origin': 'ui', 'harness': before['harness'], 'model': 'opus', 'effort': before['effort']},
        )
        self.assertEqual(resolved_inherited['source'], 'global')

        # Verify legacy backend model/reset still restores origin='default' and rule 3 still ignores it.
        self.mut(a, 'model/reset', dict(segment='spec'))
        self.assertEqual(self.db.execute("SELECT origin,default_rule FROM task_model WHERE task_id=? AND segment='spec'",
                                         (a,)).fetchone()[:], ('default', rule))
        self.db.execute('UPDATE task SET segment=NULL WHERE id=?', (a,))
        row = self.db.execute('SELECT * FROM task WHERE id=?', (a,)).fetchone()
        self.assertEqual(deps.derive(self.db, row, {}), ('MERGED', 'default-null-segment'))

    def test_pick_route_table(self):
        pick = core['routing']['pick_route']

        def cand(code=None, state=None, policy='switch'):
            return dict(code=code, quota=None if code else dict(state=state), policy=policy)
        on = ['exhausted']
        self.assertEqual(pick([cand(state='unknown', policy='ask'), cand(state='ok')], on)['error_code'], 'quota_unknown')
        self.assertEqual(pick([cand(state='unknown', policy='keep'), cand(state='ok')], on)['index'], 0)
        r = pick([cand(code='unavailable'), cand(state='unknown'), cand(state='ok')], on)
        self.assertEqual((r['index'], r['reason'], r['classes']), (2, 'unavailable', ['catalog', 'unknown', 'usable']))
        r = pick([cand(state='exhausted'), cand(state='unknown', policy='ask')], on)
        self.assertEqual((r['status'], r['error_code'], r['needs_manual']), ('blocked', 'quota_unknown', 1))
        r = pick([cand(state='exhausted'), cand(code='no_models')], on)
        self.assertEqual((r['status'], r['error_code'], r['needs_manual']), ('blocked', 'fallback_exhausted', 0))

if __name__ == '__main__':
    unittest.main()
