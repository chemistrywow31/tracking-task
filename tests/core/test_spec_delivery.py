"""task-parallel spec delivery (PR-5, spec §5 / §10 S01, S02, S05, G01 and the switch-off case).
Temporary DB with 003, synthetic profile and work root only."""
import importlib
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from ttenv import BIN, load  # noqa: E402

core = load('track')
migrate = load('migrate')
paths = load('paths')
specs = vars(importlib.import_module('tt.spec_delivery'))  # ttenv put src/ on sys.path

SAFE_SPEC = 'synthetic spec\n\nnext-actions: code, test, local-commit\ntargets: repo-a\n'
DEPLOY_SPEC = 'synthetic spec\n\nnext-actions: code, deploy\ntargets: repo-a\n'


class SpecDeliveryTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        self.root = self.dir/'work'
        (self.root/'specs').mkdir(parents=True)
        self.path = self.dir/'tasks.sqlite3'
        core['connect'](self.path).close()
        migrate['ensure_task_parallel'](self.path)
        self.db = core['connect'](self.path)
        self.addCleanup(self.db.close)
        self.profile(auto=True)

    def profile(self, auto):
        tp = {'spec_auto_ready': auto, 'spec_delivery': {
            'work_roots': {'main': str(self.root)}, 'path_template': 'specs/{slug}.md', 'protected_targets': ['repo-main']}}
        f = self.dir/'local.json'
        f.write_text(json.dumps({'task_parallel': tp}))
        f.chmod(0o600)
        self.env = dict(os.environ, GG_TRACKING_PROFILE=str(f))
        self.config = paths['spec_config']({'task_parallel': tp})

    def track(self, *args, stdin=None):
        return subprocess.run([str(BIN/'track'), '--db', str(self.path), *args], input=stdin,
                              capture_output=True, text=True, env=self.env)

    def ok(self, r):
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout) if r.stdout.strip() else None

    def task(self, key):
        return self.db.execute('SELECT * FROM task WHERE id=?', (key,)).fetchall()[0]

    def start(self, key='t1'):
        """A spec-segment task dispatched (binds the delivery) and running on a term."""
        self.db.execute("""INSERT INTO task(id,project,title,state,segment,driver,run_id,next_action,last_action,last_at,check_at)
            VALUES (?,'demo','合成規格任務','ready','spec','dispatcher','r0','派規格段','fixture',100,100)""", (key,))
        self.ok(self.track('dispatch', '--task', key, '--expect-rev', '1', '--request', key+'-run1'))
        self.ok(self.track('receipt', '--task', key, '--expect-rev', '2', '--request', key+'-run1',
                           '--term', 'term1', '--session', 'sess1'))
        self.assertEqual(self.task(key)['state'], 'running')

    def write(self, key, body):
        (self.root/'specs'/(key+'.md')).write_text(body)

    def report(self, key='t1', event='e1', reply=None):
        return self.ok(self.track('spec', 'report', '--task', key, '--run', key+'-run1', '--term', 'term1',
                                  '--session', 'sess1', '--event-id', event,
                                  stdin=reply or 'Spec written.\n\nPLAN %s\n' % key))

    def wakes(self, key):
        return self.db.execute("SELECT reason,condition_key FROM wake WHERE task_id=? AND reason!='DRAFT_READY'",
                               (key,)).fetchall()

    def test_s01_plan_hands_off_to_dev_with_one_ready_wake(self):
        self.start()
        self.write('t1', SAFE_SPEC)
        before = self.task('t1')['rev']
        out = self.report()
        self.assertEqual(out['status'], 'verified')
        self.assertEqual(out['handoff']['status'], 'ready')
        t = self.task('t1')
        self.assertEqual((t['state'], t['segment'], t['wait_for'], t['rev']), ('ready', 'dev', None, before+1))
        self.assertEqual([tuple(w) for w in self.wakes('t1')], [('ready', str(before+1))])
        # The old dispatcher flow continues unchanged: claim, dispatch, ack.
        batch = self.ok(self.track('claim'))
        self.assertEqual([(b['task'], b['reason']) for b in batch], [('t1', 'ready')])
        self.ok(self.track('dispatch', '--task', 't1', '--expect-rev', str(before+1), '--request', 't1-run2'))
        self.ok(self.track('ack', '--batch', batch[0]['batch'], '--task', 't1', '--result', 't1-run2'))
        self.assertEqual(self.task('t1')['state'], 'claiming')

    def test_s02_replay_and_second_receipt_hand_off_once(self):
        self.start()
        self.write('t1', SAFE_SPEC)
        self.report()
        rev = self.task('t1')['rev']
        self.assertTrue(self.report()['replay'])
        self.assertEqual(self.ok(self.track('spec', 'report', '--task', 't1', '--run', 't1-run1', '--term', 'term1',
                                            '--session', 'sess1', '--event-id', 'e2', stdin='PLAN t1\n'))['status'],
                         'rejected')  # the run already left the spec segment
        self.ok(self.track('claim'))
        self.assertEqual(self.task('t1')['rev'], rev)
        self.assertEqual(len(self.wakes('t1')), 1)
        kinds = [r[0] for r in self.db.execute("SELECT kind FROM event WHERE source='tt-spec' AND task_id='t1'")]
        self.assertEqual(sorted(kinds), ['spec_completed', 'spec_ready'])

    def test_s05_manual_and_auto_race_one_wake(self):
        for first in ('manual', 'auto'):
            key = 'race-' + first
            self.profile(auto=False)
            self.start(key)
            self.write(key, SAFE_SPEC)
            self.assertEqual(self.report(key, event=key+'-e1')['status'], 'verified')   # switch off: no hand-off yet
            rev = self.task(key)['rev']
            order = ('manual', 'auto') if first == 'manual' else ('auto', 'manual')
            results = []
            for source in order:
                with core['transaction'](self.db):
                    results.append(specs['handoff'](self.db, key, source, 200, source+'-1', config=self.config))
            self.assertEqual([r['changed'] for r in results], [True, False])
            self.assertEqual(self.task(key)['rev'], rev+1)
            self.assertEqual(len(self.wakes(key)), 1)
            noop = self.db.execute("SELECT count(*) FROM event WHERE task_id=? AND kind='spec_ready_noop'", (key,)).fetchall()[0][0]
            self.assertEqual(noop, 1)

    def test_switch_off_keeps_task_and_manual_ready_hands_off(self):
        self.profile(auto=False)
        self.start()
        self.write('t1', SAFE_SPEC)
        t = self.task('t1')
        self.assertEqual(self.report()['status'], 'verified')
        after = self.task('t1')
        self.assertEqual((after['state'], after['segment'], after['rev']), ('running', 'spec', t['rev']))
        self.assertEqual(self.wakes('t1'), [])
        out = self.ok(self.track('spec', 'ready', 't1', '--expect-rev', str(t['rev'])))
        self.assertEqual((out['status'], out['rev']), ('ready', t['rev']+1))

    def test_bound_run_keeps_old_review_advance(self):
        self.profile(auto=False)
        self.start()
        rev = self.task('t1')['rev']
        self.db.execute("UPDATE task SET state='review',rev=rev+1 WHERE id='t1'")  # old PLAN-READY path
        out = self.ok(self.track('model', 'advance', 't1', '--to', 'dev', '--expect-rev', str(rev+1)))
        self.assertEqual((out['segment'], out['state']), ('dev', 'ready'))

    def test_g01_gate_holds_until_owner_resolve(self):
        self.start()
        self.write('t1', DEPLOY_SPEC)
        out = self.report()
        self.assertEqual(out['handoff']['gate_codes'], ['production-deploy'])
        t = self.task('t1')
        self.assertEqual((t['state'], t['segment'], t['wait_for']), ('decision', 'spec', 'owner'))
        self.ok(self.track('claim'))
        self.assertEqual(self.wakes('t1'), [])
        # Nothing bypasses the open gate: dispatch is refused even after another flow changes the state.
        self.db.execute("UPDATE task SET state='ready' WHERE id='t1'")
        self.assertEqual(self.track('dispatch', '--task', 't1', '--expect-rev', str(t['rev']), '--request', 'x').returncode, 4)
        self.ok(self.track('claim'))
        self.assertEqual(self.db.execute("SELECT count(*) FROM wake WHERE task_id='t1' AND delivery='pending'").fetchall()[0][0], 0)
        self.db.execute("UPDATE task SET state='decision' WHERE id='t1'")
        gate = self.ok(self.track('spec', 'gate', 'show', 't1'))['gate']
        self.assertEqual((gate['codes'], gate['version']), (['production-deploy'], 1))
        bad = self.track('spec', 'gate', 'resolve', 't1', '--challenge', 'wrong', '--decision', 'approve', '--owner-ref', 'chat@1')
        self.assertEqual(bad.returncode, 4)
        res = self.ok(self.track('spec', 'gate', 'resolve', 't1', '--challenge', gate['challenge'], '--decision', 'approve',
                                 '--owner-ref', 'chat@1'))
        self.assertEqual(res['status'], 'ready')
        self.assertEqual((self.task('t1')['state'], self.task('t1')['segment']), ('ready', 'dev'))
        self.assertEqual(len(self.wakes('t1')), 1)


    def test_hand_off_records_plan_milestone_for_waiting_children(self):
        self.db.execute("""INSERT INTO task(id,project,title,state,driver,run_id,next_action,last_action,last_at,check_at)
            VALUES ('c1','demo','合成子任務','waiting','dispatcher','c1-r0','等前置','fixture',100,100)""")
        self.db.execute("""INSERT INTO task(id,project,title,state,segment,driver,run_id,next_action,last_action,last_at,check_at)
            VALUES ('t1','demo','合成規格任務','ready','spec','dispatcher','r0','派規格段','fixture',100,100)""")
        self.db.execute("INSERT INTO dep VALUES ('c1','t1','PLAN-READY','r0')")
        self.ok(self.track('dispatch', '--task', 't1', '--expect-rev', '1', '--request', 't1-run1'))
        self.ok(self.track('receipt', '--task', 't1', '--expect-rev', '2', '--request', 't1-run1',
                           '--term', 'term1', '--session', 'sess1'))
        self.write('t1', SAFE_SPEC)
        self.assertEqual(self.report()['handoff']['status'], 'ready')
        self.assertEqual(self.task('c1')['state'], 'ready')

    def test_reopen_after_deny_opens_a_new_run_and_gate(self):
        self.start()
        self.write('t1', DEPLOY_SPEC)
        self.report()
        old = self.ok(self.track('spec', 'gate', 'show', 't1'))['gate']['challenge']
        self.ok(self.track('spec', 'gate', 'resolve', 't1', '--challenge', old, '--decision', 'deny', '--owner-ref', 'chat@1'))
        t = self.task('t1')
        out = self.ok(self.track('spec', 'reopen', 't1', '--expect-rev', str(t['rev'])))
        t2 = self.task('t1')
        self.assertEqual((out['rev'], t2['state'], t2['segment'], t2['ui_rev']), (t['rev']+1, 'ready', 'spec', t['ui_rev']+1))
        self.ok(self.track('dispatch', '--task', 't1', '--expect-rev', str(t2['rev']), '--request', 't1-run2'))
        self.ok(self.track('receipt', '--task', 't1', '--expect-rev', str(t2['rev']+1), '--request', 't1-run2',
                           '--term', 'term1', '--session', 'sess1'))
        self.write('t1', DEPLOY_SPEC + '\nsecond round\n')
        r = self.ok(self.track('spec', 'report', '--task', 't1', '--run', 't1-run2', '--term', 'term1',
                               '--session', 'sess1', '--event-id', 'e2', stdin='PLAN t1\n'))
        self.assertEqual(r['handoff']['status'], 'gated')
        new = self.ok(self.track('spec', 'gate', 'show', 't1'))['gate']['challenge']
        self.assertNotEqual(new, old)
        stale = self.track('spec', 'gate', 'resolve', 't1', '--challenge', old, '--decision', 'approve', '--owner-ref', 'chat@2')
        self.assertEqual(json.loads(stale.stderr)['error'], 'gate_invalid')

if __name__ == '__main__':
    unittest.main()
