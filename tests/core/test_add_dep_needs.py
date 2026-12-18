"""PR-1B: required --segment, --needs / --parent id:needs, NULL-segment derivation, dep set-needs (AT-F2b (1)(2)(3)).
Temporary DB only."""
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from ttenv import BIN, load  # noqa: E402
try:
    import tt.deps as deps  # noqa: E402  (ttenv puts src/ on sys.path)
except ImportError:  # red phase: the module does not exist yet
    deps = None

core = load('track')


class AddDepNeedsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)/'tasks.sqlite3'
        self.db = core['connect'](self.path)
        self.addCleanup(self.db.close)

    def track(self, *args):
        return subprocess.run([str(BIN/'track'), '--db', str(self.path), *args], capture_output=True, text=True)

    def add(self, task, *extra, segment='dev', state='ready'):
        seg = ('--segment', segment) if segment else ()
        return self.track('add', '--task', task, '--project', 'demo', '--title', '標題', '--state', state,
                          '--next-action', '下一步', *seg, *extra)

    def ok(self, r):
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)

    def refused(self, r, code, error):
        self.assertEqual((r.returncode, r.stdout), (code, ''), r.stderr)
        payload = json.loads(r.stderr)
        self.assertEqual(payload['error'], error)
        return payload

    def legacy(self, task, project='demo'):
        """A pre-v2 row: segment IS NULL, registered run."""
        self.db.execute("""INSERT INTO task(id,project,title,state,driver,run_id,next_action,last_action,last_at,check_at)
            VALUES (?,?,'舊','running','cc',?,'x','fixture',1,1)""", (task, project, task+'-r1'))

    def needs(self, child, parent):
        return [r[0] for r in self.db.execute('SELECT needs FROM dep WHERE child=? AND parent=?', (child, parent))]

    def row(self, task):
        return self.db.execute('SELECT state,rev,segment FROM task WHERE id=?', (task,)).fetchone()

    # AT-F2b (1)
    def test_missing_segment_is_usage_error(self):
        payload = self.refused(self.add('demo-1', '--new-project', segment=None), 2, 'usage_error')
        self.assertIn('--segment', payload['message'])
        self.assertEqual(payload['detail']['command'], 'add')
        self.assertEqual(self.db.execute('SELECT count(*) FROM task').fetchone()[0], 0)
        self.refused(self.add('demo-1', '--new-project', segment='review'), 2, 'usage_error')

    def test_spec_parent_children_needs(self):
        self.ok(self.add('P', '--new-project', segment='spec'))
        self.assertEqual(self.row('P')['segment'], 'spec')
        out = self.ok(self.add('C1', '--parent', 'P', state='waiting'))
        self.assertEqual(out['parents'], ['P'])
        self.assertEqual(out['deps'], [dict(parent='P', needs='SPEC-READY', needs_derived_from='parent-segment')])
        self.assertEqual(self.needs('C1', 'P'), ['SPEC-READY'])
        out = self.ok(self.add('C2', '--parent', 'P', '--needs', 'PLAN-READY', state='waiting'))
        self.assertEqual(out['deps'][0]['needs_derived_from'], 'explicit')
        self.assertEqual(self.needs('C2', 'P'), ['PLAN-READY'])
        self.ok(self.add('C_done', '--parent', 'P', '--needs', 'DONE', state='waiting'))
        self.assertEqual(self.needs('C_done', 'P'), ['DONE'])
        self.ok(self.add('C4', '--parent', 'P:READY-LOCAL', '--needs', 'DONE', state='waiting'))
        self.assertEqual(self.needs('C4', 'P'), ['READY-LOCAL'])
        self.refused(self.add('C5', '--parent', 'P', '--needs', 'NOPE', state='waiting'), 2, 'usage_error')
        self.refused(self.add('C6', '--parent', 'P:NOPE', state='waiting'), 2, 'usage_error')
        self.refused(self.add('C7', '--parent', 'P:DONE', '--parent', 'P:MERGED', state='waiting'), 4, 'add_invalid')
        with core['transaction'](self.db):
            core['milestone'](self.db, 'P', 'SPEC-READY', 'P-r1', 300, 'review PASS')
        self.assertEqual(self.row('C1')['state'], 'ready')
        self.assertEqual(self.row('C2')['state'], 'waiting')

    def test_dev_parent_defaults_to_merged(self):
        self.ok(self.add('base', '--new-project', segment='ship'))
        out = self.ok(self.add('child', '--parent', 'base', state='waiting'))
        self.assertEqual(out['deps'], [dict(parent='base', needs='MERGED', needs_derived_from='parent-segment')])

    # AT-F2b (2)
    def test_legacy_null_segment_parent_derivation(self):
        self.ok(self.add('demo-0', '--new-project'))
        self.legacy('demo-foo-spec')
        self.legacy('demo-plan-v2-x')
        self.legacy('demo-routed')
        self.legacy('demo-plain')
        self.db.execute("""INSERT INTO task_model VALUES ('demo-routed','spec','agy','m','high','ui',NULL,'v1',1)""")
        cases = {'demo-foo-spec': ('SPEC-READY', 'spec-naming'), 'demo-plan-v2-x': ('SPEC-READY', 'spec-naming'),
                 'demo-routed': ('SPEC-READY', 'spec-metadata'), 'demo-plain': ('MERGED', 'default-null-segment')}
        for n, (parent, (needs, why)) in enumerate(cases.items()):
            out = self.ok(self.add(f'C3-{n}', '--parent', parent, state='waiting'))
            self.assertEqual(out['deps'], [dict(parent=parent, needs=needs, needs_derived_from=why)])
            self.assertEqual(self.needs(f'C3-{n}', parent), [needs])

    def test_legacy_derivation_order_in_process(self):
        self.legacy('art-1', project='art')
        self.legacy('code-1', project='code')
        self.db.execute("INSERT INTO source_ref VALUES ('briefs/x/cc-dev-foo-plan-20261211.md','a','code-1','f')")
        profile = {'repositories': {'art': {'path': '/nowhere', 'target_kind': 'artifact'},
                                    'code': {'path': '/nowhere', 'target_kind': 'local'}}}
        parent = lambda t: self.db.execute('SELECT * FROM task WHERE id=?', (t,)).fetchone()
        self.assertEqual(deps.derive(self.db, parent('art-1'), profile), ('SPEC-READY', 'target-kind-artifact'))
        self.assertEqual(deps.derive(self.db, parent('code-1'), profile), ('SPEC-READY', 'spec-naming'))
        self.db.execute("DELETE FROM source_ref")
        self.assertEqual(deps.derive(self.db, parent('code-1'), profile), ('MERGED', 'default-null-segment'))
        self.db.execute("UPDATE task SET segment='dev' WHERE id='art-1'")
        self.assertEqual(deps.derive(self.db, parent('art-1'), profile), ('MERGED', 'parent-segment'))

    # AT-F2b (3)
    def test_set_needs_rewrites_and_unlocks(self):
        self.ok(self.add('demo-0', '--new-project'))
        self.legacy('demo-old')
        self.ok(self.add('kid', '--parent', 'demo-old', state='waiting'))
        self.assertEqual(self.needs('kid', 'demo-old'), ['MERGED'])
        # milestone absent: rewrite only, child stays waiting, rev bumps
        out = self.ok(self.track('dep', 'set-needs', 'kid', 'demo-old', 'SPEC-READY', '--expect-rev', '1'))
        self.assertEqual((out['needs'], out['previous'], out['state'], out['rev']), ('SPEC-READY', ['MERGED'], 'waiting', 2))
        self.assertEqual(self.needs('kid', 'demo-old'), ['SPEC-READY'])
        self.assertEqual(tuple(self.row('kid'))[:2], ('waiting', 2))
        # stale rev refused, nothing changes
        self.refused(self.track('dep', 'set-needs', 'kid', 'demo-old', 'DONE', '--expect-rev', '1'), 5,
                     'task revision changed')
        self.assertEqual(self.needs('kid', 'demo-old'), ['SPEC-READY'])
        # milestone present: rewrite to DONE unlocks in the same transaction
        self.db.execute("INSERT INTO milestone VALUES ('demo-old','DONE','demo-old-r1','DONE demo-old',5)")
        out = self.ok(self.track('dep', 'set-needs', 'kid', 'demo-old', 'DONE', '--expect-rev', '2'))
        self.assertEqual((out['state'], out['rev']), ('ready', 3))
        self.assertEqual(self.needs('kid', 'demo-old'), ['DONE'])
        self.assertEqual(self.db.execute("""SELECT count(*) FROM event WHERE source='dep' AND kind='dep-set-needs'
            AND task_id='kid'""").fetchone()[0], 2)
        # a repeat rewrite back and forth is recorded each time
        self.ok(self.track('dep', 'set-needs', 'kid', 'demo-old', 'MERGED', '--expect-rev', '3'))
        self.ok(self.track('dep', 'set-needs', 'kid', 'demo-old', 'DONE', '--expect-rev', '4'))
        self.assertEqual(self.db.execute("SELECT count(*) FROM event WHERE kind='dep-set-needs'").fetchone()[0], 4)

    def test_set_needs_refusals(self):
        self.ok(self.add('demo-0', '--new-project'))
        self.ok(self.add('kid', '--parent', 'demo-0', state='waiting'))
        self.refused(self.track('dep', 'set-needs', 'kid', 'demo-0', 'NOPE', '--expect-rev', '1'), 2, 'usage_error')
        self.refused(self.track('dep', 'set-needs', 'kid', 'demo-0', 'DONE'), 2, 'usage_error')
        self.refused(self.track('dep', 'set-needs', 'kid', 'nobody', 'DONE', '--expect-rev', '1'), 4, 'dep_missing')
        self.refused(self.track('dep', 'set-needs', 'ghost', 'demo-0', 'DONE', '--expect-rev', '1'), 1, 'missing')
        self.refused(self.track('dep', 'set-needs', 'kid', 'demo-0', 'DONE', '--expect-rev', '1',
                                '--scope', 'other-r9'), 4, 'dep_missing')
        self.assertEqual(self.needs('kid', 'demo-0'), ['MERGED'])
        self.assertEqual(self.row('kid')['rev'], 1)
        self.assertEqual(core['EXIT']['dep_missing'], 4)


    # fix1 — Major 1: only spec rows a person chose count for rule 3
    def test_default_origin_spec_row_is_not_a_signal(self):
        self.ok(self.add('demo-0', '--new-project'))
        self.legacy('demo-dflt')
        self.legacy('demo-chosen')
        self.db.execute("INSERT INTO task_model VALUES ('demo-dflt','spec','agy','m','high','default','rule','v1',1)")
        self.db.execute("INSERT INTO task_model VALUES ('demo-chosen','spec','agy','m','high','cli',NULL,'v1',1)")
        out = self.ok(self.add('k-dflt', '--parent', 'demo-dflt', state='waiting'))
        self.assertEqual(out['deps'][0], dict(parent='demo-dflt', needs='MERGED', needs_derived_from='default-null-segment'))
        out = self.ok(self.add('k-chosen', '--parent', 'demo-chosen', state='waiting'))
        self.assertEqual(out['deps'][0], dict(parent='demo-chosen', needs='SPEC-READY', needs_derived_from='spec-metadata'))

    # fix1 — Nit 2: spec_delivery-only signal, and rule 3 outranks rule 4
    def test_spec_delivery_signal_and_rule_order(self):
        self.db.close()
        core['migration']['ensure_task_parallel'](self.path)
        self.db = core['connect'](self.path)
        self.addCleanup(self.db.close)
        self.legacy('demo-sd')
        self.legacy('demo-gone')
        self.legacy('demo-both-spec')
        sd = """INSERT INTO spec_delivery(task_id,spec_run_id,version,slug,spec_path,work_root,input_rev,status,created_at,updated_at)
            VALUES (?,?,1,'s','docs/x.md','w',0,?,1,1)"""
        self.db.execute(sd, ('demo-sd', 'demo-sd-r1', 'bound'))
        self.db.execute(sd, ('demo-gone', 'demo-gone-r1', 'superseded'))
        self.db.execute("INSERT INTO task_model VALUES ('demo-both-spec','spec','agy','m','high','ui',NULL,'v1',1)")
        parent = lambda t: self.db.execute('SELECT * FROM task WHERE id=?', (t,)).fetchone()
        self.assertEqual(deps.derive(self.db, parent('demo-sd'), {}), ('SPEC-READY', 'spec-metadata'))
        self.assertEqual(deps.derive(self.db, parent('demo-gone'), {}), ('MERGED', 'default-null-segment'))
        self.assertEqual(deps.derive(self.db, parent('demo-both-spec'), {}), ('SPEC-READY', 'spec-metadata'))

    # fix1 — Nit 3: dep_ambiguous, both shapes
    def test_set_needs_ambiguous(self):
        self.ok(self.add('demo-0', '--new-project'))
        self.ok(self.add('kid', '--parent', 'demo-0', state='waiting'))
        self.db.execute("INSERT INTO dep VALUES ('kid','demo-0','DONE','demo-0-r1')")
        for extra in ((), ('--scope', 'demo-0-r1')):
            payload = self.refused(self.track('dep', 'set-needs', 'kid', 'demo-0', 'SPEC-READY', '--expect-rev', '1', *extra),
                                   4, 'dep_ambiguous')
            self.assertNotIn('--scope', payload['message'])
            self.assertIn('needs', payload['message'])
            self.assertEqual(payload['detail']['needs'], ['DONE', 'MERGED'])
        self.db.execute("DELETE FROM dep WHERE needs='DONE'")
        self.db.execute("INSERT INTO dep VALUES ('kid','demo-0','MERGED','demo-0-r9')")
        payload = self.refused(self.track('dep', 'set-needs', 'kid', 'demo-0', 'DONE', '--expect-rev', '1'), 4, 'dep_ambiguous')
        self.assertIn('--scope', payload['message'])
        self.assertEqual(payload['detail']['scopes'], ['demo-0-r1', 'demo-0-r9'])
        self.ok(self.track('dep', 'set-needs', 'kid', 'demo-0', 'DONE', '--expect-rev', '1', '--scope', 'demo-0-r9'))

    # fix1 — Nit 4: check_at moves only on waiting -> ready
    def test_set_needs_check_at(self):
        self.ok(self.add('demo-0', '--new-project'))
        self.ok(self.add('blk', '--parent', 'demo-0', state='blocked'))
        self.ok(self.add('wt', '--parent', 'demo-0', state='waiting'))
        self.db.execute("UPDATE task SET check_at=7 WHERE id='wt'")
        check = lambda t: self.db.execute('SELECT check_at FROM task WHERE id=?', (t,)).fetchone()[0]
        scheduled = check('blk')
        self.ok(self.track('dep', 'set-needs', 'blk', 'demo-0', 'DONE', '--expect-rev', '1'))
        self.assertEqual(check('blk'), scheduled)
        self.ok(self.track('dep', 'set-needs', 'wt', 'demo-0', 'DONE', '--expect-rev', '1'))
        self.assertEqual((self.row('wt')['state'], check('wt')), ('waiting', 7))
        self.db.execute("INSERT INTO milestone VALUES ('demo-0','PLAN-READY','demo-0-r1','x',5)")
        out = self.ok(self.track('dep', 'set-needs', 'wt', 'demo-0', 'PLAN-READY', '--expect-rev', '2'))
        self.assertEqual(out['state'], 'ready')
        self.assertGreater(check('wt'), 7)

    # fix1 — Nit 6 and closed child
    def test_empty_parent_kind_and_closed_child(self):
        self.ok(self.add('demo-0', '--new-project'))
        self.refused(self.add('c', '--parent', 'demo-0:', state='waiting'), 2, 'usage_error')
        self.ok(self.add('kid', '--parent', 'demo-0', state='waiting'))
        self.db.execute("UPDATE task SET state='closed' WHERE id='kid'")
        r = self.track('dep', 'set-needs', 'kid', 'demo-0', 'DONE', '--expect-rev', '1')
        self.assertEqual((r.returncode, r.stdout), (4, ''), r.stderr)
        self.assertEqual(json.loads(r.stderr)['error'], 'task_closed')  # PR-1C: shared with track unlink
        self.assertIn('task already closed', r.stderr)
        self.assertEqual(self.needs('kid', 'demo-0'), ['MERGED'])
        self.assertEqual(self.row('kid')['rev'], 1)

if __name__ == '__main__':
    unittest.main()
