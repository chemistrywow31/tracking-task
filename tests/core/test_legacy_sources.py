"""Quota events stored under a former source name (profile legacy_sources) are honoured; new ones use tt-quota."""
from pathlib import Path
import sqlite3
import tempfile
import unittest
from ttenv import SRC, load  # noqa: E402

core = load('track')
paths = load('paths')
migrate = load('migrate')


class LegacyQuotaSourceTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = Path(folder.name)/'tasks.sqlite3'
        db = sqlite3.connect(str(path))
        db.executescript((SRC/'tt'/'schema.sql').read_text())
        db.commit()
        db.close()
        migrate['ensure_migrated'](path)
        self.db = sqlite3.connect(str(path))
        self.addCleanup(self.db.close)
        saved = paths['legacy_sources']
        self.addCleanup(paths.__setitem__, 'legacy_sources', saved)
        paths['legacy_sources'] = {'tt-quota': ['old-quota']}

    def events(self):
        return sorted(self.db.execute('SELECT source,event_key FROM event').fetchall())

    def test_new_event_uses_current_name(self):
        core['quota_event'](self.db, 'codex', 'default', 'manual', 100, None, 'ok', 'manual', None, 100)
        self.assertEqual(self.events(), [('tt-quota', 'codex:default:manual:100')])

    def test_stored_legacy_event_is_not_duplicated(self):
        self.db.execute("INSERT INTO event VALUES ('old-quota','codex:default:manual:100',NULL,NULL,'quota_state',100,100,'x')")
        core['quota_event'](self.db, 'codex', 'default', 'manual', 100, None, 'ok', 'manual', None, 100)
        self.assertEqual(self.events(), [('old-quota', 'codex:default:manual:100')])
        core['quota_event'](self.db, 'codex', 'default', 'manual', 200, 'ok', 'low', 'manual', None, 200)
        self.assertEqual(self.events(), [('old-quota', 'codex:default:manual:100'), ('tt-quota', 'codex:default:manual:200')])


if __name__ == '__main__':
    unittest.main()
