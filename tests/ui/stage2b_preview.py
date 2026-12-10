"""Test-only preview of the main page on the real UI server: overview, lists, parallel tab, live updates.

The database is synthetic and lives in a temporary folder: the overview data of the Stage 2a stub, migration 004
(projects) and migration 003 (task parallel). ``--serve`` binds the real request handler on 127.0.0.1 with a
random port in this process and prints its URL. Run it inside the scripts/test sandbox (temporary HOME).
"""
import argparse
import sys
import tempfile
import time

from ttenv import load
import parallel_preview
import stage2a_stub

migrate = load('migrate')


def seed(folder):
    path = stage2a_stub.seed(folder)
    assert migrate['ensure_task_parallel'](path) == 'applied'
    return path


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--serve', action='store_true', required=True)
    parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='tt-stage2b-preview-') as folder:
        preview = parallel_preview.Preview(seed(folder)).start()
        print(preview.url, flush=True)
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            preview.stop()
            sys.exit(0)
