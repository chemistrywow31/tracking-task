"""`track set-term --session`: rebind a running task to a new cc session so its hook events are received again."""
import datetime as dt
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest
from ttenv import BIN, load  # noqa: E402

core = load('track')
OLD_TERM = 'term_' + '-'.join(('00001111', '2222', '4333', '8444', '555566667777'))
NEW_TERM = 'term_' + '-'.join(('00002222', '3333', '4444', '8555', '666677778888'))
HELD_TERM = 'term_a53c4a51'
OLD_SESSION = '-'.join(('11111111', '1111', '4111', '8111', '111111111111'))
NEW_SESSION = '-'.join(('22222222', '2222', '4222', '8222', '222222222222'))


class SetTermSession(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.db_path = self.root/'tasks.sqlite3'
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            for key, state, term, session in (('t-run', 'running', OLD_TERM, core['digest'](OLD_SESSION)),
                                              ('t-held', 'running', HELD_TERM, None)):
                db.execute("""INSERT INTO task(id,project,title,state,driver,term,session,run_id,next_action,last_action,
                    last_at,check_at,runner,term_idle) VALUES (?,'norepo',?,?,'dispatcher',?,?,?,'x','fixture',100,100,
                    'idle',1)""", (key, key, state, term, session, key+'-r1'))
        db.close()
        self.profile = self.root/'profile.json'
        self.profile.write_text('{}')
        self.profile.chmod(0o600)

    def track(self, *args):
        env = dict(os.environ, GG_TRACKING_PROFILE=str(self.profile))
        return subprocess.run([str(BIN/'track'), '--db', str(self.db_path), '--watch', str(self.root/'watch'), *args],
                              capture_output=True, text=True, env=env)

    def set_term(self, rev, *args):
        return self.track('set-term', '--task', 't-run', '--expect-rev', str(rev), *args)

    def task(self):
        with sqlite3.connect(self.db_path) as db:
            db.row_factory = sqlite3.Row
            return dict(db.execute("SELECT * FROM task WHERE id='t-run'").fetchone())

    def stop(self, term, session, line):
        at = self.task()['last_at']+5
        data = dict(hook='Stop', ts=dt.datetime.fromtimestamp(at, dt.timezone.utc).isoformat(), eid=f'{at}{session}',
                    handle=term, session=session, extra=dict(bg=0), kw_lines=[line])
        db = core['connect'](self.db_path)
        try:
            with core['transaction'](db):
                core['consume'](db, data, 'hook-20261211.jsonl')
        finally:
            db.close()

    def test_new_session_stop_reaches_task_after_rebind(self):
        # Before: the new session's DONE is dropped (session mismatch), the run stays running.
        self.stop(OLD_TERM, NEW_SESSION, 'DONE t-run 41')
        self.assertEqual(self.task()['state'], 'running')
        rev = self.task()['rev']
        result = self.set_term(rev, '--term', OLD_TERM, '--session', NEW_SESSION)
        self.assertEqual(result.returncode, 0, result.stderr)
        t = self.task()
        self.assertEqual((t['state'], t['term'], t['session'], t['rev']),
                         ('running', OLD_TERM, core['digest'](NEW_SESSION), rev+1))
        self.assertEqual((t['runner'], t['term_idle']), ('unknown', 0))
        self.stop(OLD_TERM, NEW_SESSION, 'DONE t-run 42')
        self.assertEqual(self.task()['state'], 'review')

    def test_new_term_and_session_then_old_session_ignored(self):
        self.assertEqual(self.set_term(1, '--term', NEW_TERM, '--session', NEW_SESSION).returncode, 0)
        self.stop(NEW_TERM, OLD_SESSION, 'DONE t-run 40')
        self.assertEqual(self.task()['state'], 'running')
        self.stop(NEW_TERM, NEW_SESSION, 'DONE t-run 41')
        self.assertEqual(self.task()['state'], 'review')

    def test_progress_still_accepted_after_rebind(self):
        self.assertEqual(self.set_term(1, '--term', NEW_TERM, '--session', NEW_SESSION).returncode, 0)
        result = self.track('progress', '--task', 't-run', '--expect-rev', '2', '--request', 't-run-r1',
                            '--evidence', 'p1', '--handle', NEW_TERM)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_refusals_leave_session_unchanged(self):
        before = self.task()
        held = self.set_term(1, '--term', HELD_TERM, '--session', NEW_SESSION)
        self.assertEqual(held.returncode, 5, held.stderr)
        self.assertEqual(json.loads(held.stderr)['error'], 'term_in_use')
        self.assertEqual(self.set_term(9, '--term', NEW_TERM, '--session', NEW_SESSION).returncode, 5)
        self.assertNotEqual(self.set_term(1, '--clear', '--session', NEW_SESSION).returncode, 0)
        self.assertNotEqual(self.set_term(1, '--term', NEW_TERM, '--session', 'bad session;').returncode, 0)
        self.assertEqual(self.task(), before)

    def test_without_session_behaviour_unchanged(self):
        self.assertEqual(self.set_term(1, '--term', NEW_TERM).returncode, 0)
        t = self.task()
        self.assertEqual((t['session'], t['runner'], t['term_idle']), (core['digest'](OLD_SESSION), 'idle', 1))


if __name__ == '__main__':
    unittest.main()
