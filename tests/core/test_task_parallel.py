"""task-parallel work scope (PR-2, spec §2 / §10 I01, I02 main flow). Temporary DB and profile only."""
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from ttenv import BIN, FIXTURES, load  # noqa: E402

core = load('track')
migrate = load('migrate')
PROFILE = {'task_parallel': {'domains': {'repo-a': {}}, 'areas': {'ui-area': {'domain': 'repo-a'}},
                             'resources': {'full-suite-queue': {'capacity': 1}, 'gpu-pool': {'capacity': 2}}}}


class WorkScopeTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        self.path = self.dir/'tasks.sqlite3'
        profile = self.dir/'local.json'
        profile.write_text(json.dumps(PROFILE))
        profile.chmod(0o600)
        self.env = dict(os.environ, GG_TRACKING_PROFILE=str(profile))
        self.db = core['connect'](self.path)
        self.addCleanup(self.db.close)
        for task, run in (('base', 'base-r1'), ('child', 'child-r1')):
            self.db.execute("""INSERT INTO task(id,project,title,state,driver,run_id,next_action,last_action,last_at,check_at)
                VALUES (?,'demo','合成任務','ready','cc',?,'派開發','fixture',100,100)""", (task, run))

    def track(self, *args):
        return subprocess.run([str(BIN/'track'), '--db', str(self.path), 'parallel', *args],
                              capture_output=True, text=True, env=self.env)

    def edit(self, task, body):
        f = self.dir/'edit.json'
        f.write_text(json.dumps(body))
        return self.track('edit', task, '--file', str(f))

    def ok(self, r):
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)

    def refused(self, r, code, exit_code):
        self.assertEqual((r.returncode, r.stdout), (exit_code, ''), r.stderr)
        self.assertEqual(json.loads(r.stderr)['error'], code)
        return json.loads(r.stderr)

    def install(self):
        self.assertEqual(migrate['ensure_task_parallel'](self.path), 'applied')

    def test_without_003_old_flow_works_and_scope_is_refused(self):
        self.refused(self.track('inputs', 'child'), 'task_parallel_unavailable', 4)
        self.refused(self.edit('child', {'revision': 0, 'touches': []}), 'task_parallel_unavailable', 4)
        self.assertEqual(self.ok(self.track('show', 'child'))['id'], 'child')

    def test_i01_unknown_until_confirmed(self):
        self.install()
        scope = self.ok(self.track('inputs', 'child'))
        self.assertEqual((scope['missing_fields'], scope['complete'], scope['revision']),
                         (['depends_on', 'touches', 'resources'], False, 0))
        self.assertEqual((scope['depends_on'], scope['touches'], scope['resources']), (None, None, None))
        scope = self.ok(self.edit('child', {'revision': 0, 'depends_known': True, 'touches': [], 'resources': []}))
        self.assertEqual((scope['depends_on'], scope['touches'], scope['resources']), ([], [], []))
        self.assertEqual((scope['missing_fields'], scope['complete'], scope['revision']), ([], True, 1))
        for field in ('touches', 'resources'):
            with self.subTest(field=field):
                rev = scope['revision']
                scope = self.ok(self.edit('child', {'revision': rev, field: None}))
                self.assertEqual((scope['missing_fields'], scope['complete']), ([field], False))
                scope = self.ok(self.edit('child', {'revision': rev + 1, field: []}))
                self.assertTrue(scope['complete'])
        scope = self.ok(self.edit('child', {'revision': scope['revision'], 'touches': [
            {'kind': 'path', 'domain': 'repo-a', 'pattern': 'src/**/*.py'}, {'kind': 'area', 'key': 'ui-area'},
            {'kind': 'path', 'domain': 'repo-a', 'pattern': 'docs/'}],
            'resources': [{'key': 'gpu-pool', 'mode': 'shared', 'units': 2},
                          {'key': 'full-suite-queue', 'mode': 'exclusive', 'units': 1}]}))
        self.assertEqual([t.get('pattern', t.get('key')) for t in scope['touches']], ['docs/', 'src/**/*.py', 'ui-area'])
        self.assertEqual([r['key'] for r in scope['resources']], ['full-suite-queue', 'gpu-pool'])
        self.assertEqual(self.db.execute("SELECT count(*) FROM event WHERE kind='ui_parallel_scope' AND task_id='child'")
                         .fetchone()[0], 6)
        rev = scope['revision']
        for bad in ({'kind': 'path', 'domain': 'repo-a', 'pattern': '/abs'},
                    {'kind': 'path', 'domain': 'repo-a', 'pattern': 'a/../b'},
                    {'kind': 'path', 'domain': 'other', 'pattern': 'a'}):
            self.assertEqual(self.refused(self.edit('child', {'revision': rev, 'touches': [bad]}), 'scope_invalid', 4)
                             ['detail']['field'], 'touches')
        self.refused(self.edit('child', {'revision': rev, 'resources': [{'key': 'gpu-pool', 'mode': 'shared', 'units': 3}]}),
                     'scope_invalid', 4)
        self.refused(self.edit('child', {'revision': rev, 'colour': []}), 'scope_invalid', 4)
        self.refused(self.edit('child', {'revision': rev - 1, 'touches': []}), 'scope_revision', 5)
        self.assertEqual(self.ok(self.track('inputs', 'child'))['revision'], rev)

    def test_i02_add_parent_edge_and_refuse_self_or_cycle(self):
        self.install()
        rev_before = self.db.execute("SELECT rev FROM task WHERE id='child'").fetchone()[0]
        scope = self.ok(self.edit('child', {'revision': 0, 'depends_known': True,
                                            'add_edges': [{'parent': 'base', 'needs': 'MERGED', 'scope': 'base-r1'}]}))
        self.assertEqual(scope['depends_on'], ['base'])
        self.assertEqual(scope['edges'], [dict(parent='base', needs='MERGED', scope='base-r1', met=False)])
        state, rev = self.db.execute("SELECT state,rev FROM task WHERE id='child'").fetchone()
        self.assertEqual((state, rev), ('waiting', rev_before + 1))
        before = self.db.execute('SELECT * FROM dep').fetchall(), self.db.execute('SELECT * FROM task_work_scope').fetchall()
        self.refused(self.edit('child', {'revision': 1, 'add_edges': [{'parent': 'child', 'needs': 'MERGED', 'scope': 'x'}]}),
                     'scope_invalid', 4)
        self.refused(self.edit('base', {'revision': 0, 'touches': [],
                                        'add_edges': [{'parent': 'child', 'needs': 'MERGED', 'scope': 'child-r1'}]}),
                     'scope_invalid', 4)
        self.refused(self.edit('child', {'revision': 1, 'depends_known': True, 'pending_parents': ['base']}),
                     'scope_invalid', 4)
        self.assertEqual((self.db.execute('SELECT * FROM dep').fetchall(),
                          self.db.execute('SELECT * FROM task_work_scope').fetchall()), before)
        with core['transaction'](self.db):
            core['milestone'](self.db, 'base', 'MERGED', 'base-r1', 300, 'abc1234')
        self.assertEqual(self.db.execute("SELECT state FROM task WHERE id='child'").fetchone()[0], 'ready')
        self.assertEqual(self.ok(self.track('inputs', 'child'))['edges'][0]['met'], True)

    def test_groups_live_refused_without_003_and_read_only(self):
        self.refused(self.track('groups'), 'task_parallel_unavailable', 4)
        self.install()
        self.ok(self.edit('base', {'revision': 0, 'depends_known': True, 'resources': [],
                                   'touches': [{'kind': 'path', 'domain': 'repo-a', 'pattern': 'a/'}]}))
        self.ok(self.edit('child', {'revision': 0, 'depends_known': True, 'resources': [],
                                    'touches': [{'kind': 'path', 'domain': 'repo-a', 'pattern': 'b/'}]}))
        before = self.path.read_bytes()
        out = self.ok(self.track('groups'))
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(out['groups'][0]['members'], ['base', 'child'])
        self.assertEqual(out['tasks']['child']['segment_setting'], dict(segment='dev', value='parallel'))


class RulesTest(unittest.TestCase):
    """PR-3 built-in rules (spec §3, §10 R01, R02, R05, R07, D01) on the synthetic overlay."""
    def setUp(self):
        import importlib
        self.rules = importlib.import_module('tt.task_parallel')
        self.paths = importlib.import_module('tt.paths')
        self.data = json.loads((FIXTURES/'task-parallel.synthetic.json').read_text())

    def run_rules(self, data):
        as_of = self.rules.as_of_seconds(data['as_of'])
        snap = self.rules.snapshot_from_overlay(
            data, as_of, lambda raw: self.paths.task_parallel_config(dict(task_parallel=raw)))
        return self.rules.judge(snap, as_of)

    def where(self, out, task):
        return [g['group'] for g in out['groups'] if task in g['members']]

    def test_r01_shuffled_input_same_result(self):
        first = self.run_rules(self.data)
        shuffled = dict(self.data, tasks=self.data['tasks'][::-1], edges=self.data['edges'][::-1],
                        milestones=self.data['milestones'][::-1])
        second = self.run_rules(shuffled)
        self.assertEqual(first, second)
        self.assertEqual(len(first['snapshot_hash']), 64)
        # same priority and sort_key: the ID decides, byte order
        self.assertEqual(self.where(first, 'fan-1'), [2])
        self.assertEqual(self.where(first, 'fan-2'), [3])

    def test_r02_chain_and_fan_out_blockers(self):
        out = self.run_rules(self.data)
        blocked = {b['task_id']: b['reasons'] for b in out['blocked']}
        self.assertEqual(blocked['chain-2'][0], dict(code='unmet_dependency', category='dependency',
                                                     parent='chain-1', needs='MERGED', scope='run-chain-1'))
        self.assertEqual(blocked['chain-3'][0]['parent'], 'chain-2')
        self.assertEqual(blocked['fan-3'][0]['scope'], 'run-other')   # parent merged, but another run
        self.assertTrue(self.where(out, 'fan-1') and self.where(out, 'fan-2'))
        self.assertEqual(out['tasks']['chain-2']['eligible'], False)
        # the chain-1 milestone exists but is later than as_of; moving as_of past it unlocks only chain-2
        later = dict(self.data, as_of='2026-02-01T00:00:00+00:00')
        later['tasks'] = [dict(t, state='ready') if t['id'] == 'chain-2' else t for t in self.data['tasks']]
        out = self.run_rules(later)
        blocked = {b['task_id'] for b in out['blocked']}
        self.assertNotIn('chain-2', blocked)
        self.assertIn('chain-3', blocked)

    def test_r05_exclusive_and_shared_capacity(self):
        out = self.run_rules(self.data)
        self.assertNotEqual(self.where(out, 'suite-1'), self.where(out, 'suite-2'))
        self.assertIn(dict(tasks=['suite-1', 'suite-2'], reasons=[dict(
            code='resource', category='resource', key='full-suite-queue', used=0, need=2, capacity=1)]),
            out['pair_conflicts'])
        worker = next(b for b in out['blocked'] if b['task_id'] == 'worker-1')   # single worker held by active-1
        self.assertEqual(worker['reasons'][0]['key'], 'single-cc-worker')
        gpu = [t for t in self.data['tasks'] if t['id'].startswith('gpu-')]
        small = dict(self.data, tasks=gpu, edges=[], milestones=[],
                     policy=dict(self.data['policy'], max_parallel=5))
        out = self.run_rules(small)
        self.assertEqual([g['members'] for g in out['groups']], [['gpu-1', 'gpu-2'], ['gpu-3']])
        self.assertIn(dict(task_id='gpu-3', group=1, code='resource', key='gpu-pool', used=2, need=1, capacity=2),
                      out['group_capacity_rejections'])

    def test_r07_pair_groups_serial_splits_single_alone(self):
        out = self.run_rules(self.data)
        self.assertEqual(out['groups'][0]['members'], ['pair-a', 'pair-b'])
        self.assertEqual(out['tasks']['pair-a']['rule']['verdict'], 'can_parallel')
        self.assertEqual(out['tasks']['missing-1']['rule']['verdict'], 'unknown')
        self.assertEqual(out['unknown'][0]['missing_fields'], ['touches'])
        pair = [dict(t, project='same', parallel='serial' if t['id'] == 'pair-a' else 'parallel')
                for t in self.data['tasks'] if t['id'].startswith('pair-')]
        out = self.run_rules(dict(self.data, tasks=pair, edges=[], milestones=[]))
        self.assertEqual([g['members'] for g in out['groups']], [['pair-a'], ['pair-b']])
        self.assertEqual(out['pair_conflicts'][0]['reasons'][0]['code'], 'segment_serial')
        self.assertEqual(out['tasks']['pair-b']['rule']['reason'][0]['code'], 'no_companion')
        self.assertEqual(out['tasks']['pair-b']['rule']['verdict'], 'must_serial')

    def test_d01_dry_run_cli_has_no_side_effects(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        db = root/'tasks.sqlite3'
        conn = core['connect'](db)
        conn.close()
        before = db.read_bytes()
        names = sorted(p.name for p in root.iterdir())
        args = [str(BIN/'track'), '--db', str(db), 'parallel', 'groups', '--dry-run',
                '--overlay', str(FIXTURES/'task-parallel.synthetic.json'), '--as-of', '2026-01-15T00:00:00Z']
        runs = [subprocess.run(args, capture_output=True, text=True) for _ in range(2)]
        for r in runs:
            self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(runs[0].stdout, runs[1].stdout)
        out = json.loads(runs[0].stdout)
        self.assertEqual((out['dry_run'], out['observed_at']), (True, 1768435200))
        self.assertEqual((db.read_bytes(), sorted(p.name for p in root.iterdir())), (before, names))
        missing = root/'none.sqlite3'
        r = subprocess.run([*args[:2], str(missing), *args[3:]], capture_output=True, text=True)
        self.assertEqual(r.stdout, runs[0].stdout)
        self.assertFalse(missing.exists())
        r = subprocess.run(args[:-1] + ['2026-01-16T00:00:00Z'], capture_output=True, text=True)
        self.assertEqual((r.returncode, json.loads(r.stderr)['error']), (4, 'overlay_invalid'))


if __name__ == '__main__':
    unittest.main()
