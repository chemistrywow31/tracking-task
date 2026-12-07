"""§8 P series (Stage C): parallel/serial attribute — resolution, CLI, store action and claim output."""
import json
from pathlib import Path
import sqlite3
import sys
import unittest
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))
from stagec_helpers import FIXTURE, StageCBase, core, store  # noqa: E402
from ttenv import BIN, EXAMPLES, FIXTURES, load  # noqa: E402,F401


class ParallelTests(StageCBase):
    def plain(self):
        self.catalog = self.write_catalog('plain.json', json.loads(FIXTURE.read_text()))

    def show(self, key):
        return self.ok('parallel', 'show', key)

    def brief(self, effective):
        return {seg: (e['value'], e['source']) for seg, e in effective.items()}

    def legacy_task(self, key, state='ready'):
        self.db.execute("""INSERT INTO task(id,project,title,state,driver,next_action,last_action,last_at,check_at)
            VALUES (?,'demo',?,?,'dispatcher','派工','fixture',100,100)""", (key, key, state))

    def test_p1_builtin(self):
        self.plain()
        key = self.registered('demo')
        shown = self.show(key)
        self.assertEqual(set(shown), {'id', 'project', 'segment', 'settings', 'effective'})
        self.assertEqual(shown['settings'], dict(task=None, spec=None, dev=None, ship=None))
        e = shown['effective']
        self.assertEqual((e['spec']['value'], e['spec']['source'], e['spec']['reason']), ('parallel', 'builtin', 'explicit'))
        self.assertEqual((e['dev']['value'], e['dev']['mode'], e['dev']['reason']), ('parallel', 'auto', 'auto_no_depends_on'))
        self.assertEqual((e['ship']['value'], e['ship']['source']), ('serial', 'builtin'))

    def test_p2_auto_counts_dep_rows(self):
        self.plain()
        key = self.registered('demo')
        self.legacy_task('parent-p2', state='running')
        self.db.execute("INSERT INTO dep VALUES (?,'parent-p2','DONE','run-p2')", (key,))
        first = self.show(key)['effective']['dev']
        self.db.execute("INSERT INTO milestone VALUES ('parent-p2','DONE','run-p2','fixture',100)")
        second = self.show(key)['effective']['dev']
        for dev in (first, second):
            self.assertEqual((dev['value'], dev['reason']), ('serial', 'auto_has_depends_on'))
        self.assertEqual((first['depends_on'], second['depends_on']), (dict(total=1, unmet=1), dict(total=1, unmet=0)))

    def test_p3_sources(self):
        self.variant(lambda d: d['routing']['parallel'].__setitem__('dev', 'parallel'))
        key = self.registered('demo')
        self.assertEqual(self.show(key)['effective']['dev']['source'], 'catalog')
        out = self.ok('parallel', 'set', key, 'serial')
        self.assertEqual((out['target'], out['mode'], out['changed']), ('task', 'serial', True))
        self.assertEqual(self.brief(out['effective']), {seg: ('serial', 'task') for seg in ('spec', 'dev', 'ship')})
        out = self.ok('parallel', 'set', key, '--segment', 'spec', 'parallel')
        self.assertEqual(out['target'], 'spec')
        self.assertEqual(self.brief(out['effective']),
                         dict(spec=('parallel', 'segment'), dev=('serial', 'task'), ship=('serial', 'task')))
        out = self.ok('parallel', 'set', key, 'inherit')
        self.assertEqual(self.brief(out['effective']),
                         dict(spec=('parallel', 'segment'), dev=('parallel', 'catalog'), ship=('serial', 'catalog')))
        self.assertEqual(self.show(key)['settings'], dict(task=None, spec='parallel', dev=None, ship=None))

    def test_p4_cli_and_store(self):
        key = self.registered('demo')
        ui_rev = self.task(key)['ui_rev']
        first = self.ok('parallel', 'set', key, 'serial')
        self.assertEqual((first['changed'], first['ui_rev']), (True, ui_rev+1))
        events = self.db.execute("SELECT source,evidence_ref FROM event WHERE task_id=? AND kind='ui_parallel_set'", (key,)).fetchall()
        self.assertEqual([tuple(e) for e in events], [('track-ui', 'task ∅ → serial src=cli')])
        second = self.ok('parallel', 'set', key, 'serial')
        self.assertEqual((second['changed'], second['ui_rev']), (False, ui_rev+1))
        bad = self.cli('track', 'parallel', 'set', key, 'bogus')
        self.assertEqual((bad.returncode, bad.stdout), (2, b''))
        with self.assertRaises(store['Error']) as caught:
            self.mut(key, 'parallel/set', dict(segment=None, mode='bogus'))
        self.assertEqual((caught.exception.status, caught.exception.payload['code']), (422, 'parallel_invalid'))
        self.assertEqual(self.task(key)['ui_rev'], ui_rev+1)

    def test_p5_serial_does_not_gate_claims(self):
        fresh = self.root/'fresh.db'
        core['connect'](fresh, migrate=False).close()
        con = sqlite3.connect(fresh)
        before = con.execute("SELECT sql FROM sqlite_schema WHERE name='live_term'").fetchone()
        con.close()
        a, b = self.registered('demo', 'demo')
        for key in (a, b):
            self.mut(key, 'parallel/set', dict(segment=None, mode='serial'))
        rows = self.claim(extended=False)
        self.assertEqual({(r['task'], r['route']['status']) for r in rows if r['reason'] == 'ready'},
                         {(a, 'locked'), (b, 'locked')})
        self.assertIsNotNone(before)
        self.assertEqual(self.db.execute("SELECT sql FROM sqlite_schema WHERE name='live_term'").fetchone()[0], before[0])

    def test_p6_unlabeled_is_dev(self):
        review = self.registered('demo')
        self.to_review(review)
        self.legacy_task('old-p6')
        shown = self.show('old-p6')
        self.assertIsNone(shown['segment'])
        rows = self.claim()
        old = self.row(rows, 'old-p6')
        self.assertEqual(old['route']['segment'], 'dev')
        self.assertEqual(old['parallel'], shown['effective']['dev'])
        r = self.row(rows, review, 'review')
        self.assertEqual((r['route']['mode'], r['parallel']), ('none', None))


if __name__ == '__main__':
    unittest.main()
