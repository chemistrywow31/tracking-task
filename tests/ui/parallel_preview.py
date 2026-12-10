"""Test-only preview for the task-parallel tab: the real UI server on 127.0.0.1 with a synthetic database.

seed(folder) builds a temporary database with migration 003 and a handful of synthetic tasks that cover the
tab's main cases (a group, overlap, an unmet dependency, missing scope, a gate, a manual limit and a failed
external request). ``--serve`` starts the real request handler in this process on a random port and prints
its URL; ``--serve --plain`` serves the same tasks without 003 (the tab must stay hidden). Run it inside the
scripts/test sandbox (temporary HOME). Nothing here reads or writes the real state root.
"""
import argparse
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
from unittest import mock
import uuid

from ttenv import FIXTURES, load  # noqa: E402  (also enforces the sandbox)

SERVER = load('server')
track = load('track')
migrate = load('migrate')
paths = load('paths')
judges = vars(__import__('tt.parallel_judge', fromlist=['x']))
api = vars(__import__('tt.ui.parallel_api', fromlist=['x']))

SEEDED = {}  # ids the browser walk-through needs (the failed request it restores from local storage)
PROFILE = {'task_parallel': {
    'domains': {'app': {'isolated': True}, 'docs': {'isolated': True}},
    'areas': {'handbook': {'domain': 'docs', 'paths': ['handbook/']}},
    'resources': {'full-suite': {'capacity': 1}, 'shared-runner': {'capacity': 2}},
    'max_parallel': 3,
    'adapters': {'offline-check': {'argv': ['/usr/bin/false'], 'timeout': 5}},
}}

TASKS = (  # id, project, state, title, run_id
    ('demo-run', 'alpha', 'running', '整理匯出格式', 'demo-run-r1'),
    ('demo-ui', 'beta', 'ready', '調整設定頁版面', 'demo-ui-r1'),
    ('demo-docs', 'gamma', 'ready', '補寫操作手冊', 'demo-docs-r1'),
    ('demo-suite', 'delta', 'ready', '跑完整測試並修正', 'demo-suite-r1'),
    ('demo-api', 'epsilon', 'ready', '擴充匯出 API 的錯誤碼', 'demo-api-r1'),
    ('demo-next', 'zeta', 'waiting', '設定頁加上鍵盤捷徑', 'demo-next-r1'),
    ('demo-new', 'eta', 'ready', '新的整理工作（範圍還沒填）', 'demo-new-r1'),
    ('demo-spec', 'theta', 'ready', '發布前的規格確認', 'demo-spec-r1'),
)
SCOPES = {
    'demo-run': ([{'kind': 'path', 'domain': 'app', 'pattern': 'src/export/'}], [{'key': 'full-suite', 'mode': 'exclusive', 'units': 1}]),
    'demo-ui': ([{'kind': 'path', 'domain': 'app', 'pattern': 'src/settings/'}], []),
    'demo-docs': ([{'kind': 'area', 'key': 'handbook'}], [{'key': 'shared-runner', 'mode': 'shared', 'units': 1}]),
    'demo-suite': ([{'kind': 'path', 'domain': 'app', 'pattern': 'tests/'}], [{'key': 'full-suite', 'mode': 'exclusive', 'units': 1}]),
    'demo-api': ([{'kind': 'path', 'domain': 'app', 'pattern': 'src/export/errors.py'}], []),
    'demo-next': ([{'kind': 'path', 'domain': 'app', 'pattern': 'src/settings/keys.py'}], []),
    'demo-spec': ([{'kind': 'path', 'domain': 'docs', 'pattern': 'release/'}], []),
}


def seed(folder, install=True):
    """Synthetic database in folder; returns its path."""
    path = Path(folder)/'tasks.sqlite3'
    db = track['connect'](path)
    now = int(time.time())
    for i, (tid, project, state, title, run) in enumerate(TASKS):
        db.execute("""INSERT INTO task(id,project,title,state,driver,run_id,next_action,last_action,last_at,check_at,priority,sort_key)
            VALUES (?,?,?,?,'cc',?,'派開發','fixture',?,?,?,?)""", (tid, project, title, state, run, now - 600, now, i % 3, i))
    db.close()
    if not install:
        return path
    assert migrate['ensure_task_parallel'](path) == 'applied'
    db = track['connect'](path)
    with track['transaction'](db):
        for tid, (touches, resources) in SCOPES.items():
            db.execute('INSERT INTO task_work_scope VALUES (?,1,?,?,?,1,?)',
                       (tid, '[]', json.dumps(touches), json.dumps(resources), now - 300))
        db.execute("INSERT INTO dep(child,parent,needs,scope) VALUES ('demo-next','demo-ui','MERGED','demo-ui-r1')")
        db.execute("""INSERT INTO spec_delivery(task_id,spec_run_id,version,slug,spec_path,work_root,input_rev,artifact_hash,
            gate_input,policy_hash,gate_codes,status,gate_challenge,created_at,updated_at)
            VALUES ('demo-spec','demo-spec-s1',2,'demo-spec','specs/demo-spec.md','main',1,?,?,'p1',?,'gated','c-synthetic',?,?)""",
                   ('a' * 64, json.dumps({'next_actions': ['publish'], 'targets': ['site']}),
                    json.dumps(['external-publication']), now - 900, now - 900))
    with mock.patch.dict(paths['profile'], PROFILE):
        with track['transaction'](db):
            snap = api['live_snapshot'](db, None)
            from tt import task_parallel as rules
            result = rules.judge(snap, now)
            judges['manual'](db, result, 'demo-suite', [], 'must_serial', ['serial_policy'], now - 120)
            adapters = paths['judge_config']()['adapters']
            row, _ = judges['enqueue'](db, snap, result, ['demo-new'], 'offline-check', 'ui', now - 60, adapters)
            db.execute("UPDATE parallel_request SET status='failed',error_code='timeout',completed_at=? WHERE request_id=?",
                       (now - 30, row['request_id']))
    db.close()
    SEEDED['timeout_request'] = row['request_id']
    return path


class Preview:
    def __init__(self, database):
        self.patch = mock.patch.dict(paths['profile'], PROFILE)
        self.server = SERVER['bind']()
        self.server.database, self.server.csrf = database, 'csrf-' + uuid.uuid4().hex
        self.server.catalog_path = str(FIXTURES/'catalog.sample.json')

    def start(self):
        self.patch.start()
        threading.Thread(target=self.server.serve_forever, kwargs=dict(poll_interval=.05), daemon=True).start()
        return self

    def stop(self):
        self.server.shutdown()
        self.server.server_close()
        self.patch.stop()

    @property
    def url(self):
        return f'http://127.0.0.1:{self.server.server_port}/'


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--serve', action='store_true', required=True)
    parser.add_argument('--plain', action='store_true', help='without migration 003')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='tt-parallel-preview-') as folder:
        preview = Preview(seed(folder, install=not args.plain)).start()
        print(preview.url, json.dumps(SEEDED), flush=True)
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            preview.stop()
            sys.exit(0)
