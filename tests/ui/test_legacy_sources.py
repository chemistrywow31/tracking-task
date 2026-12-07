"""Event sources stored under former names (profile legacy_sources) still load; new writes use current names."""
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
import uuid
from ttenv import FIXTURES, SRC, load  # noqa: E402

ROOT = SRC/'tt'
store = load('store')
migrate = load('migrate')
paths = load('paths')
LEGACY = {'tt-default': ['old-default'], 'tt-model-fallback': ['old-model-fallback']}


class LegacySourceTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        self.path = self.dir/'tasks.sqlite3'
        db = sqlite3.connect(self.path)
        db.executescript((ROOT/'schema.sql').read_text())
        db.commit()
        db.close()
        migrate['ensure_migrated'](self.path)
        self.catalog = self.dir/'catalog.json'
        self.catalog.write_text((FIXTURES/'catalog.sample.json').read_text())
        os.chmod(self.catalog, 0o600)
        saved = paths['legacy_sources']
        self.addCleanup(paths.__setitem__, 'legacy_sources', saved)
        paths['legacy_sources'] = LEGACY
        self.key = store['write'](self.path, None, 'create', dict(request_id=str(uuid.uuid4()), project='demo',
                                  title='舊來源'), catalog_path=self.catalog)['id']

    def insert(self, source, event_key, run_id, evidence, at=10**10):
        db = sqlite3.connect(self.path)
        db.execute('INSERT INTO event VALUES (?,?,?,?,?,?,?,?)',
                   (source, event_key, self.key, run_id, 'ui_model_defaults', at, at, evidence))
        db.commit()
        db.close()

    def summaries(self):
        db = store['connection'](self.path)
        try:
            detail = store['read'](db, self.key, catalog_path=self.catalog)
        finally:
            db.close()
        return {e['source']: e['summary'] for e in detail['events']}

    def test_aliases(self):
        self.assertEqual(paths['source_aliases']('tt-default'), ('tt-default', 'old-default'))
        self.assertEqual(paths['source_aliases']('tt-quota'), ('tt-quota',))
        paths['legacy_sources'] = {'tt-default': ['tt-default', '', 3, 'old-default']}
        self.assertEqual(paths['source_aliases']('tt-default'), ('tt-default', 'old-default'))
        paths['legacy_sources'] = ['not', 'a', 'mapping']
        self.assertEqual(paths['source_aliases']('tt-default'), ('tt-default',))

    def test_new_writes_use_current_name(self):
        db = sqlite3.connect(self.path)
        sources = {r[0] for r in db.execute("SELECT source FROM event WHERE task_id=? AND kind='ui_model_defaults'",
                                            (self.key,))}
        db.close()
        self.assertEqual(sources, {'tt-default'})

    def test_stored_legacy_events_load_with_summary(self):
        self.insert('old-default', 'legacy-1', None, 'spec ∅ → 舊預設 src=old-default')
        self.insert('old-model-fallback', 'legacy-2', None, '舊 fallback 摘要')
        self.insert('unrelated', 'legacy-3', None, 'hidden')
        got = self.summaries()
        self.assertEqual(got['old-default'], 'spec ∅ → 舊預設 src=old-default')
        self.assertEqual(got['old-model-fallback'], '舊 fallback 摘要')
        self.assertIsNone(got['unrelated'])
        self.assertIsNotNone(got['tt-default'])

    def test_without_profile_mapping_legacy_rows_are_plain_events(self):
        self.insert('old-default', 'legacy-1', None, 'x')
        paths['legacy_sources'] = {}
        got = self.summaries()
        self.assertIn('old-default', got)
        self.assertIsNone(got['old-default'])

    def test_legacy_request_id_still_counts_as_used(self):
        request = str(uuid.uuid4())
        self.insert('old-default', request+':model', 'other-signature', 'x')
        self.insert('old-default', request, 'other-signature', 'x')
        rev = sqlite3.connect(self.path).execute('SELECT ui_rev FROM task WHERE id=?', (self.key,)).fetchone()[0]
        with self.assertRaises(store['Error']) as failure:
            store['write'](self.path, self.key, 'model/defaults', dict(request_id=request, force=True, expected_ui_rev=rev),
                           'tt-default', catalog_path=self.catalog)
        self.assertEqual(failure.exception.status, 409)
        self.assertEqual(failure.exception.payload['code'], 'request_reused')


if __name__ == '__main__':
    unittest.main()
