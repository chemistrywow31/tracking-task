from datetime import date
import json
from pathlib import Path
import runpy
import sqlite3
import tempfile
import unittest
from ttenv import BIN, EXAMPLES, FIXTURES, load  # noqa: E402,F401

HERE = Path(__file__).resolve().parents[1]
importer = load('legacy')


class LegacyReceipts(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.watch = self.root/'watch'
        (self.watch/'ledger').mkdir(parents=True)
        (self.watch/'events').mkdir()
        (self.watch/'cc-watch.sh').mkdir()
        self.log = self.watch/'cc-watch.log'
        with sqlite3.connect(self.root/'tasks.sqlite3') as db:
            db.execute('CREATE TABLE task(id,term,run_id,baseline)')
            db.execute("INSERT INTO task VALUES ('job-a','term_12345678-abcd','round-1',0)")
        self.out = self.root/'shadow/legacy.jsonl'

    def run_day(self,dry=False):
        return importer['run'](self.watch,self.root,date(2026,12,5),dry)

    def test_incomplete_sources(self):
        (self.watch/'ledger/dispatch.jsonl').touch()
        (self.watch/'events/hook-20261205.jsonl').write_text('{"hook":"Stop","kw_lines":["DONE job-a"]}\n')
        with self.assertRaises(ValueError):
            self.run_day()
        self.assertFalse(self.out.exists())

    def test_real_posts_and_replay(self):
        self.log.write_text('2026-12-05 00:00:00 12345678 DONE job-a cc http=204\n'
                            '2026-12-05 00:00:00 12345678 DONE job-a cc http=204\n'
                            '2026-12-05 00:01:00 12345678 SAVED job-a cc http=500\n'
                            '2026-12-05 00:02:00 v4 P2 queued done log-only\n'
                            '2026-12-05 23:59:59 v4 P0 87654321 done n0=2 n1=0 http=200\n'
                            '2026-12-06 00:00:00 12345678 stall-20m cc http=204\n')
        self.assertEqual(self.run_day(True)['added'],2)
        self.assertFalse(self.out.exists())
        self.assertEqual(self.run_day()['added'],2)
        before=self.out.read_bytes()
        self.assertEqual(self.run_day()['added'],0)
        self.assertEqual(self.out.read_bytes(),before)
        a,b=map(json.loads,before.splitlines())
        self.assertEqual(a['items'],[dict(task='job-a',reason='review')])
        self.assertEqual(a['at'],1796400000)
        self.assertTrue(b['items'][0]['task'].startswith('unmapped:'))

    def test_shared_terminal(self):
        with sqlite3.connect(self.root/'tasks.sqlite3') as db:
            db.execute("INSERT INTO task VALUES ('job-b','term_12345678-abcd','round-2',0)")
        self.log.write_text('2026-12-05 10:00:00 12345678 DONE round-2 cc http=201\n'
                            '2026-12-05 11:00:00 12345678 stall-20m cc http=202\n')
        self.run_day()
        a,b=map(json.loads,self.out.read_text().splitlines())
        self.assertEqual(a['items'][0]['task'],'job-b')
        self.assertTrue(b['items'][0]['task'].startswith('unmapped:'))

    def test_receipt_type(self):
        self.log.symlink_to(self.root/'tasks.sqlite3')
        with self.assertRaises(ValueError):
            self.run_day()
        self.log.unlink()
        self.log.mkdir()
        with self.assertRaises(ValueError):
            self.run_day()

    def test_private_payload(self):
        import os
        import subprocess
        state = self.root/'.local/state/tt'
        state.mkdir(parents=True)
        self.watch.rename(state/'watch')
        (self.root/'tasks.sqlite3').rename(state/'tasks.sqlite3')
        (state/'watch/cc-watch.log').write_text(
            '2026-12-05 01:00:00 anonymous DONE https://example.invalid PRIVATE_BODY http=200\n'
            '2026-12-05 01:00:01 anonymous DONE https://example.invalid PRIVATE_BODY http=302\n')
        for flags in (['--dry-run'],[]):
            result=subprocess.run([BIN/'legacy-from-ccwatch','--day','2026-12-05',*flags],
                                  env=dict(os.environ,HOME=str(self.root)),capture_output=True)
            self.assertEqual(result.returncode,0)
            self.assertEqual(result.stderr,b'')
            self.assertEqual(json.loads(result.stdout)['by_reason'],{'review':1})
            blobs=[result.stdout]
            if not flags:
                blobs.append((state/'shadow/legacy.jsonl').read_bytes())
            for blob in blobs:
                self.assertTrue(all(marker not in blob for marker in
                                    (b'http',b'://',b'PRIVATE_BODY',b'anonymous',b'example.invalid')))
