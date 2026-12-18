"""Read routes while another process holds the database lock: 503 busy, never 500 internal.

tt-panel-api-internal-error: the live DB is journal_mode=delete and the panel reads with a 0.25 s busy timeout,
so a writer holding PENDING/EXCLUSIVE (a commit, a spilled transaction, a CLI writer waiting to commit) made every
read raise sqlite3.OperationalError('database is locked'), which do_GET answered as {"code": "internal"}."""
import contextlib
import http.client
import io
import json
from pathlib import Path
import runpy
import sqlite3
import tempfile
import threading
import unittest
from unittest import mock
import uuid
from ttenv import FIXTURES, load  # noqa: E402

SERVER = load('server')
fixture = runpy.run_path(str(FIXTURES/'make_fixture_db.py'))

READS = ('/api/tasks', '/api/dashboard', '/api/quota', '/api/projects', '/api/events/poll?since=x')


class BusyTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = fixture['make_fixture_db'](Path(folder.name))
        server = SERVER['bind']()
        server.database, server.csrf, server.catalog_path = self.path, 'csrf-'+uuid.uuid4().hex, None
        threading.Thread(target=server.serve_forever, kwargs=dict(poll_interval=.05), daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(SERVER['stop_live'], server)
        self.port = server.server_port

    def get(self, path):
        client = http.client.HTTPConnection('127.0.0.1', self.port, timeout=4)
        try:
            client.putrequest('GET', path, skip_host=True)
            client.putheader('Host', f'127.0.0.1:{self.port}')
            client.endheaders()
            r = client.getresponse()
            return r.status, json.loads(r.read()), r.getheader('Retry-After')
        finally:
            client.close()

    @contextlib.contextmanager
    def locked(self):
        """Hold an EXCLUSIVE lock from another connection, as a committing writer does; readers are shut out."""
        db = sqlite3.connect(self.path, isolation_level=None)
        try:
            db.execute('BEGIN EXCLUSIVE')
            yield
        finally:
            db.rollback()
            db.close()

    def test_reads_answer_busy_while_locked(self):
        key = sqlite3.connect(self.path).execute('SELECT id FROM task ORDER BY id LIMIT 1').fetchone()[0]
        with self.locked():
            for path in READS + ('/api/tasks/'+key,):
                with self.subTest(path=path):
                    err = io.StringIO()
                    with mock.patch('sys.stderr', err):
                        status, body, retry = self.get(path)
                    self.assertEqual((status, body.get('code')), (503, 'busy'), body)
                    self.assertEqual(body['message'], '資料庫忙碌，請重試')
                    self.assertEqual(retry, '1')
                    lines = err.getvalue().splitlines()
                    self.assertEqual(len(lines), 1, err.getvalue())
                    self.assertIn(repr(path), lines[0])
                    self.assertIn('database is locked', lines[0])
        for path in ('/api/tasks', '/api/dashboard'):
            with self.subTest(after=path):
                self.assertEqual(self.get(path)[0], 200)

    def test_other_operational_error_stays_internal_and_is_logged(self):
        err = io.StringIO()
        boom = mock.patch.dict(SERVER['store'], read=mock.Mock(side_effect=sqlite3.OperationalError('no such column: x')))
        with boom, mock.patch('sys.stderr', err):
            status, body, _ = self.get('/api/tasks')
        self.assertEqual((status, body['code']), (500, 'internal'))
        self.assertIn('no such column: x', err.getvalue())


if __name__ == '__main__':
    unittest.main()
