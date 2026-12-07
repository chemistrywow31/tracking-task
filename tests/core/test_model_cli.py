"""§8 L series: `track model …` commands, JSON errors and exit codes."""
import json
import os
from pathlib import Path
import runpy
import sqlite3
import stat
import subprocess
import tempfile
import unittest
import uuid
from ttenv import BIN, EXAMPLES, FIXTURES, load  # noqa: E402,F401

HERE = Path(__file__).resolve().parents[1]
core = load('track')
store = core['ui']
FIXTURE = FIXTURES/'catalog.sample.json'


class ModelCliTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root/'tasks.db'
        core['connect'](self.path).close()
        self.catalog = self.root/'catalog.json'
        self.catalog.write_bytes(FIXTURE.read_bytes())
        os.chmod(self.catalog, 0o600)
        self.missing = self.root/'absent.json'

    def run_track(self, *args, catalog=None):
        return subprocess.run([str(BIN/'track'), '--db', str(self.path), '--watch', str(self.root/'watch'),
                               '--catalog', str(catalog or self.catalog), *args], capture_output=True)

    def ok(self, *args, **kw):
        result = self.run_track(*args, **kw)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, b'')
        return json.loads(result.stdout)

    def refused(self, code, exit_code, *args, **kw):
        result = self.run_track(*args, **kw)
        self.assertEqual((result.returncode, result.stdout), (exit_code, b''), result.stderr)
        error = json.loads(result.stderr)
        self.assertEqual(error['error'], code)
        self.assertEqual(set(error), {'error', 'message', 'detail'})
        return error

    def create(self, project='demo'):
        return store['write'](self.path, None, 'create', dict(request_id=str(uuid.uuid4()), project=project, title='CLI'),
                              catalog_path=self.missing)['id']

    def test_l1_catalog(self):
        out = self.ok('model', 'catalog')
        self.assertEqual(out['catalog_version'], '2026-12-06.1')
        self.assertEqual(out['path'], str(self.catalog))
        self.refused('catalog_missing', 3, 'model', 'catalog', catalog=self.missing)

    def test_l2_show_set_reset_defaults(self):
        key = self.create()
        show = self.ok('model', 'show', key)
        self.assertEqual(set(show), {'id', 'project', 'segment', 'state', 'ui_rev', 'catalog_status', 'routes', 'defaults'})
        for route in show['routes'].values():
            self.assertEqual(len(set(route) - {'history'}), 12)
        first = self.ok('model', 'set', key, 'dev', '--harness', 'claude-code', '--model', 'sonnet', '--effort', 'medium')
        self.assertEqual((first['changed'], first['route']['label']), (True, 'Claude·sonnet·medium'))
        self.assertEqual(set(first), {'id', 'ui_rev', 'segment', 'route', 'changed'})
        same = self.ok('model', 'set', key, 'dev', '--harness', 'claude-code', '--model', 'sonnet', '--effort', 'medium')
        self.assertFalse(same['changed'])
        reset = self.ok('model', 'reset', key, 'dev')
        self.assertEqual(reset['route']['origin'], 'default')
        applied = self.ok('model', 'defaults', 'apply', key)
        self.assertEqual(set(applied), {'id', 'ui_rev', 'applied', 'skipped'})
        self.assertEqual(set(applied['applied']), {'spec', 'ship'})
        self.assertEqual(applied['skipped'], ['dev'])
        self.refused('harness_not_allowed', 4, 'model', 'set', key, 'dev', '--harness', 'codex', '--model', 'gpt-6.2-sol',
                     '--effort', 'medium')
        error = self.refused('revision', 5, 'model', 'set', key, 'dev', '--harness', 'claude-code', '--model', 'opus',
                             '--effort', 'low', '--expect-ui-rev', '0')
        self.assertIn('ui_rev', error['detail'])
        self.refused('catalog_missing', 3, 'model', 'set', key, 'dev', '--harness', 'claude-code', '--model', 'opus',
                     '--effort', 'low', catalog=self.missing)
        db = sqlite3.connect(self.path)
        events = db.execute(
            "SELECT source,kind,evidence_ref FROM event WHERE task_id=? AND kind LIKE 'ui_model_%' ORDER BY rowid", (key,)).fetchall()
        db.close()
        self.assertEqual([e[:2] for e in events], [('track-ui', 'ui_model_set'), ('track-ui', 'ui_model_reset'),
                                                     ('tt-default', 'ui_model_defaults')])
        self.assertTrue(events[0][2].endswith(' src=cli'))
        self.assertTrue(events[2][2].endswith(' src=tt-default'))

    def test_l3_missing(self):
        db = sqlite3.connect(self.path)
        for key, state in (('old-a', 'ready'), ('old-b', 'running'), ('old-c', 'closed')):
            db.execute("""INSERT INTO task(id,project,title,state,driver,next_action,last_action,last_at,check_at)
                VALUES (?,'demo',?,?,'dispatcher','x','fixture',1,1)""", (key, key, state))
        db.commit()
        out = self.ok('model', 'defaults', 'apply', '--missing')
        self.assertEqual(sorted(r['id'] for r in out), ['old-a', 'old-b'])
        counts = dict(db.execute('SELECT task_id,count(*) FROM task_model GROUP BY task_id'))
        self.assertEqual(counts, {'old-a': 3, 'old-b': 3})
        keys = db.execute("SELECT task_id,event_key FROM event WHERE source='tt-default'").fetchall()
        self.assertEqual(sorted(k[0] for k in keys), ['old-a', 'old-b'])
        self.assertEqual(len({k[1] for k in keys}), 2)
        db.close()
        self.assertEqual(self.ok('model', 'defaults', 'apply', '--missing'), [])

    def test_l4_init_catalog(self):
        target = self.root/'conf'/'c.json'
        first = self.ok('model', 'init-catalog', catalog=target)
        self.assertEqual(first, {'path': str(target), 'status': 'created'})
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(target.parent.stat().st_mode), 0o700)
        self.assertEqual(target.read_bytes(), (EXAMPLES/'model-catalog.example.json').read_bytes())
        self.refused('catalog_exists', 3, 'model', 'init-catalog', catalog=target)

    def test_history_and_migrate_output(self):
        key = self.create()
        self.assertEqual(self.ok('model', 'history', key), [])
        self.refused('missing', 1, 'model', 'history', 'nope')
        out = subprocess.run([str(BIN/'track'), '--db', str(self.path), 'migrate'], capture_output=True)
        self.assertEqual(json.loads(out.stdout), {'name': '002_model_routing', 'status': 'already_applied',
                                                  'applied': ['001_ui_controls', '002_model_routing']})


if __name__ == '__main__':
    unittest.main()
