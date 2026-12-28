"""Regression tests for UI server concurrency backlog, store.read N+1 elimination,
launchd ProcessType template, and real-Chrome 934-task rendering.

Runs strictly inside a temporary sandbox (temp HOME, temp SQLite DB, random loopback port).
Never touches production state, port 8764, or ~/Library/LaunchAgents.
"""
import base64
from concurrent.futures import ThreadPoolExecutor
import http.client
import json
import os
from pathlib import Path
import plistlib
import socket
import sqlite3
import struct
import subprocess
import tempfile
import threading
import time
import unittest
from urllib.parse import urlsplit
import uuid

from ttenv import FIXTURES, REPO, load
import ui_synth
from tt import groups, metrics

SERVER = load('server')
STORE = load('store')

CHROME_BIN = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
TASK_COUNT = 934


def _build_synth_934_db(folder, now):
    """Build a 934-task synthetic DB exercising groups, drafts, deps, models, claims, parallel, and quota."""
    db_path = ui_synth.new_db(folder, 'synth934.sqlite3')
    groups.apply_006(db_path)
    db = sqlite3.connect(db_path)
    db.execute('PRAGMA foreign_keys=ON')
    states = ('running', 'ready', 'waiting', 'blocked', 'review', 'decision', 'saved', 'draft')
    segs = ('spec', 'dev', 'ship', None)

    for i in range(TASK_COUNT):
        tid = f'T-{i:04d}'
        proj = ui_synth.PROJECTS[i % len(ui_synth.PROJECTS)]
        st = 'closed' if i >= 60 else states[i % len(states)]
        run_id = f'run-{i:04d}' if st in ('running', 'saved', 'review', 'blocked') else None
        seg = segs[i % len(segs)]
        pmode = ('parallel', 'serial', 'auto', None)[i % 4] if i < 24 else None
        ui_synth.add_task(
            db, tid, proj, st, now,
            title=f'合成效能測試任務 {i:04d}',
            priority=i % 4,
            sort_key=float(i),
            paused=1 if i in (5, 17) else 0,
            paused_at=(now - 300) if i in (5, 17) else None,
            run_id=run_id,
            segment=seg,
            parallel_mode=pmode,
            last_at=now - (i * 17) - 60,
        )

    # Drafts + DRAFT_READY wakes (editing, ready unclaimed, ready claimed, consumed).
    for tid, status, rv, attempts, batch in (
        ('T-0007', 'editing', 0, 0, None),
        ('T-0015', 'ready', 1, 0, None),
        ('T-0023', 'ready', 2, 1, 'batch-draft-1'),
        ('T-0031', 'consumed', 1, 1, 'batch-draft-2'),
    ):
        db.execute(
            'INSERT INTO task_draft(task_id,body,status,draft_rev,ready_version,updated_at) VALUES (?,?,?,1,?,?)',
            (tid, '## 目標\n\n測試草稿內容\n', status, rv, now - 120),
        )
        if rv > 0:
            db.execute(
                "INSERT INTO wake(task_id,reason,condition_key,delivery,batch_id,retry_at,attempts) "
                "VALUES (?,'DRAFT_READY',?,'pending',?,?,?)",
                (tid, f'draft:v{rv}', batch, now - 100, attempts),
            )

    # Dependencies: met milestone + unmet edges (exercises dep_total vs unmet_count and auto parallel).
    db.execute("INSERT INTO milestone VALUES ('T-0000','MERGED','main','abcdef1234567890',?)", (now - 1000,))
    db.execute("INSERT INTO milestone VALUES ('T-0060','MERGED','main','1234567890abcdef',?)", (now - 7200,))
    db.execute("INSERT INTO dep VALUES ('T-0001','T-0000','MERGED','main')")   # met dep only (total=1, unmet=0)
    db.execute("INSERT INTO dep VALUES ('T-0002','T-0001','DONE','run-0001')")  # unmet dep (total=1, unmet=1)
    db.execute("INSERT INTO dep VALUES ('T-0003','T-0000','MERGED','main')")   # met + unmet (total=2, unmet=1)
    db.execute("INSERT INTO dep VALUES ('T-0003','T-0002','DONE','run-0002')")

    # Segment-level parallel overrides.
    db.execute("INSERT INTO task_parallel VALUES ('T-0001','dev','parallel',?)", (now - 500,))
    db.execute("INSERT INTO task_parallel VALUES ('T-0002','spec','serial',?)", (now - 500,))
    db.execute("INSERT INTO task_parallel VALUES ('T-0004','ship','auto',?)", (now - 500,))

    # Task models: default, retargeted default (effective_origin='cli'), ui, cli, and unselectable harness.
    model_rows = [
        ('T-0000', 'spec', 'claude-code', 'opus', 'high', 'default', 'global#1'),
        ('T-0000', 'dev', 'claude-code', 'opus', 'medium', 'default', 'retarget:global#1'),
        ('T-0000', 'ship', 'claude-code', 'sonnet', 'medium', 'ui', None),
        ('T-0001', 'dev', 'codex', 'gpt-6.2-sol', 'high', 'cli', None),
        ('T-0002', 'dev', 'agy', 'claude-opus-5-5', 'medium', 'ui', None),
        ('T-0003', 'spec', 'unknown-harness', 'm1', 'high', 'cli', None),
        ('T-0004', 'dev', 'claude-code', 'opus', 'medium', 'default', 'global#1'),
        ('T-0005', 'dev', 'claude-code', 'opus', 'medium', 'ui', None),
        ('T-0006', 'dev', 'claude-code', 'opus', 'medium', 'ui', None),
        ('T-0008', 'dev', 'claude-code', 'opus', 'medium', 'ui', None),
    ]
    for tid, seg, h, m, e, origin, rule in model_rows:
        db.execute(
            "INSERT INTO task_model VALUES (?,?,?,?,?,?,?,'2026-12-06.1',?)",
            (tid, seg, h, m, e, origin, rule, now - 400),
        )

    # Locked model_claim rows:
    # 1) T-0000 spec: active run match (segment='spec', run_id='run-0000') + tie-breaker on identical locked_at!
    def add_locked(tid, reason, ckey, seg, h, m, e, locked_at, run_id, **extra):
        cols = dict(
            task_id=tid, reason=reason, condition_key=ckey, segment=seg, status='locked',
            harness=h, model=m, effort=e, resolved_model=m, cli_model=m, launch_args='[]',
            origin='ui', catalog_version='2026-12-06.1', catalog_sha256='0' * 64,
            error_code=None, first_batch_id='b0', claimed_at=locked_at - 10,
            locked_at=locked_at, run_id=run_id, needs_manual=0,
        )
        cols.update(extra)
        keys = ','.join(cols)
        db.execute(f'INSERT INTO model_claim({keys}) VALUES ({",".join("?" * len(cols))})', tuple(cols.values()))

    # Tie-breaker: two locked claims with identical locked_at -> higher rowid wins!
    add_locked('T-0000', 'ready', 'r1', 'spec', 'claude-code', 'sonnet', 'low', now - 200, 'run-0000')
    add_locked('T-0000', 'ready', 'r2', 'spec', 'claude-code', 'opus', 'high', now - 200, 'run-0000')

    # T-0004 dev: run_id IS NULL + leased wake -> locked=True!
    db.execute(
        "INSERT INTO wake(task_id,reason,condition_key,delivery,batch_id,retry_at,attempts) "
        "VALUES ('T-0004','ready','c-leased','leased','b-lease',?,1)",
        (now - 50,),
    )
    add_locked('T-0004', 'ready', 'c-leased', 'dev', 'claude-code', 'opus', 'medium', now - 50, None)

    # T-0005 dev: run_id IS NULL + pending wake -> locked=False!
    db.execute(
        "INSERT INTO wake(task_id,reason,condition_key,delivery,batch_id,retry_at,attempts) "
        "VALUES ('T-0005','ready','c-pend','pending',NULL,?,0)",
        (now - 50,),
    )
    add_locked('T-0005', 'ready', 'c-pend', 'dev', 'claude-code', 'opus', 'medium', now - 50, None)

    # T-0006 dev: fallback used (fallback_index=1)!
    add_locked(
        'T-0006', 'ready', 'c-fb', 'dev', 'agy', 'claude-opus-5-5', 'medium', now - 80, 'run-0006',
        requested_harness='claude-code', requested_model='opus', requested_effort='medium',
        fallback_index=1, fallback_reason='quota_exhausted', fallback_eval='{"candidates":[]}',
        quota_state='exhausted', quota_source='manual', quota_checked_at=now - 90, needs_manual=0,
    )

    # T-0008 dev: fallback needs_manual=1 (fallback_index=0)!
    add_locked(
        'T-0008', 'ready', 'c-man', 'dev', 'claude-code', 'opus', 'medium', now - 70, 'run-0008',
        requested_harness='claude-code', requested_model='opus', requested_effort='medium',
        fallback_index=0, fallback_reason='quota_unknown', fallback_eval='{"candidates":[]}',
        quota_state='unknown', quota_source='manual', quota_checked_at=now - 75, needs_manual=1,
    )

    # Blocked claims joined with wake:
    # T-0002 dev: two leased blocked claims with identical claimed_at -> higher rowid wins!
    for ckey, err in (('blk-1', 'unavailable'), ('blk-2', 'quota_exhausted')):
        db.execute(
            "INSERT INTO wake(task_id,reason,condition_key,delivery,batch_id,retry_at,attempts) "
            "VALUES ('T-0002','ready',?,'leased','b-blk',?,1)",
            (ckey, now - 40),
        )
        db.execute(
            "INSERT INTO model_claim(task_id,reason,condition_key,segment,status,error_code,first_batch_id,claimed_at) "
            "VALUES ('T-0002','ready',?,'dev','blocked',?,'b-blk',?)",
            (ckey, err, now - 40),
        )
    # T-0003 dev: blocked claim with non-leased wake -> must NOT appear as claim_error!
    db.execute(
        "INSERT INTO wake(task_id,reason,condition_key,delivery,batch_id,retry_at,attempts) "
        "VALUES ('T-0003','ready','blk-ack','acked','b-ack',?,1)",
        (now - 40,),
    )
    db.execute(
        "INSERT INTO model_claim(task_id,reason,condition_key,segment,status,error_code,first_batch_id,claimed_at) "
        "VALUES ('T-0003','ready','blk-ack','dev','blocked','unverified','b-ack',?)",
        (now - 40,),
    )

    # Formal requirement groups so /?view=list renders real group cards.
    groups.create_group(
        db, group_id='grp-perf-alpha', project='alpha',
        title='效能回歸測試群組 Alpha',
        refined_spec='驗證 934 筆任務下群組畫面與額度列於 3 秒內完成渲染。',
        original_quote='確保大量歷史任務下畫面不卡頓。',
        split_criteria='先修連線佇列，再消除 N+1 查詢。',
        priority=1, status='active', source='fixture', now=now - 5000,
    )
    groups.attach_tasks(db, 'grp-perf-alpha', ['T-0000', 'T-0005', 'T-0010'],
                        split_rationale='核心效能驗證任務', pr_order=10, role='impl',
                        source='fixture', now=now - 4900)
    groups.create_group(
        db, group_id='grp-perf-beta', project='beta',
        title='效能回歸測試群組 Beta',
        refined_spec='驗證多群組併發讀取流暢。',
        priority=2, status='active', source='fixture', now=now - 4800,
    )
    groups.attach_tasks(db, 'grp-perf-beta', ['T-0001', 'T-0006'],
                        split_rationale='第二群組驗證', pr_order=10, role='impl',
                        source='fixture', now=now - 4700)

    # Cached quota rows so #quota finishes loading with real entries.
    db.execute(
        "INSERT INTO quota_snapshot(harness,pool,origin,state,remaining_fraction,resets_at,window_label,"
        "windows,source,detail_code,observed_at,checked_at,expires_at,note) "
        "VALUES ('claude-code','default','manual','ok',0.85,?,'5h','[]','manual',NULL,?,?,?,NULL)",
        (now + 3600, now - 30, now - 30, now + 870),
    )
    db.execute(
        "INSERT INTO quota_snapshot(harness,pool,origin,state,remaining_fraction,resets_at,window_label,"
        "windows,source,detail_code,observed_at,checked_at,expires_at,note) "
        "VALUES ('codex','default','manual','ok',0.92,?,'5h','[]','manual',NULL,?,?,?,NULL)",
        (now + 3600, now - 30, now - 30, now + 870),
    )

    metrics.backfill_all(db, now=now)
    db.commit()
    db.close()
    return db_path


class _CDPClient:
    """Minimal stdlib RFC 6455 WebSocket client for headless Chrome CDP on loopback."""

    def __init__(self, ws_url, timeout=10.0):
        parts = urlsplit(ws_url)
        host, port = parts.hostname, parts.port
        path = parts.path + (('?' + parts.query) if parts.query else '')
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.settimeout(timeout)
        key = base64.b64encode(os.urandom(16)).decode('ascii')
        req = (
            f'GET {path} HTTP/1.1\r\n'
            f'Host: {host}:{port}\r\n'
            f'Upgrade: websocket\r\n'
            f'Connection: Upgrade\r\n'
            f'Sec-WebSocket-Key: {key}\r\n'
            f'Sec-WebSocket-Version: 13\r\n\r\n'
        ).encode('ascii')
        self.sock.sendall(req)
        buf = b''
        while b'\r\n\r\n' not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError('CDP websocket handshake EOF')
            buf += chunk
        head, self._buf = buf.split(b'\r\n\r\n', 1)
        if b' 101 ' not in head.splitlines()[0]:
            raise RuntimeError(f'CDP websocket upgrade failed: {head[:200]!r}')
        self._id = 0
        self.events = []

    def _read_exact(self, n):
        while len(self._buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError('CDP websocket EOF')
            self._buf += chunk
        out, self._buf = self._buf[:n], self._buf[n:]
        return out

    def _send_frame(self, payload, opcode=0x1):
        data = payload.encode('utf-8') if isinstance(payload, str) else payload
        mask = os.urandom(4)
        header = bytearray([0x80 | opcode])
        n = len(data)
        if n < 126:
            header.append(0x80 | n)
        elif n < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack('!H', n))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack('!Q', n))
        header.extend(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(data))
        self.sock.sendall(bytes(header) + masked)

    def _recv_message(self):
        chunks = []
        while True:
            b1, b2 = self._read_exact(2)
            fin = bool(b1 & 0x80)
            opcode = b1 & 0x0F
            masked = bool(b2 & 0x80)
            length = b2 & 0x7F
            if length == 126:
                length = struct.unpack('!H', self._read_exact(2))[0]
            elif length == 127:
                length = struct.unpack('!Q', self._read_exact(8))[0]
            mask = self._read_exact(4) if masked else None
            payload = self._read_exact(length)
            if mask is not None:
                payload = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
            if opcode == 0x9:  # ping -> pong
                self._send_frame(payload, opcode=0xA)
                continue
            if opcode == 0xA:  # pong
                continue
            if opcode == 0x8:  # close
                raise RuntimeError('CDP websocket closed')
            chunks.append(payload)
            if fin:
                return json.loads(b''.join(chunks).decode('utf-8'))

    def send(self, method, params=None):
        self._id += 1
        req_id = self._id
        self._send_frame(json.dumps({'id': req_id, 'method': method, 'params': params or {}}))
        while True:
            msg = self._recv_message()
            if msg.get('id') == req_id:
                return msg
            self.events.append(msg)

    def evaluate(self, expr):
        resp = self.send('Runtime.evaluate', {'expression': expr, 'awaitPromise': True, 'returnByValue': True})
        return resp.get('result', {}).get('result', {}).get('value')

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


class ServerConcurrencyAndNPlus1Tests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.folder = tempfile.TemporaryDirectory(prefix='tt-perf934-')
        cls.now = int(time.time())
        cls.db_path = _build_synth_934_db(cls.folder.name, cls.now)
        cls.catalog_path = str(FIXTURES / 'model-catalog-routing.json')

    @classmethod
    def tearDownClass(cls):
        cls.folder.cleanup()

    def _start_server(self):
        srv = SERVER['bind']()
        srv.database = str(self.db_path)
        srv.csrf = 'csrf-' + uuid.uuid4().hex
        srv.catalog_path = self.catalog_path
        SERVER['live'](srv)
        threading.Thread(target=srv.serve_forever, kwargs=dict(poll_interval=.05), daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.addCleanup(SERVER['stop_live'], srv)
        return srv

    def test_a_server_bind_backlog_and_16_concurrent_requests(self):
        # Verify both random-port bind(0) and fixed-port bind(port).
        srv = SERVER['bind']()
        try:
            self.assertGreaterEqual(srv.request_queue_size, 128)
            self.assertIs(srv.daemon_threads, True)
            self.assertTrue(srv.allow_reuse_address)
        finally:
            srv.server_close()

        # Find an ephemeral free loopback port, close probe, and verify bind(fixed_port).
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.bind(('127.0.0.1', 0))
            free_port = probe.getsockname()[1]
        if free_port not in SERVER['BANNED']:
            fixed = SERVER['bind'](free_port)
            try:
                self.assertEqual(fixed.server_port, free_port)
                self.assertGreaterEqual(fixed.request_queue_size, 128)
                self.assertIs(fixed.daemon_threads, True)
                self.assertTrue(fixed.allow_reuse_address)
            finally:
                fixed.server_close()

        # Concurrent 16-request burst (static assets + APIs) while an SSE stream is open.
        http_srv = self._start_server()
        port = http_srv.server_port
        host = f'127.0.0.1:{port}'

        # Open a live SSE stream first to verify it never blocks static assets or APIs.
        sse_conn = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
        sse_conn.request('GET', '/api/events', headers={'Host': host})
        sse_resp = sse_conn.getresponse()
        self.assertEqual(sse_resp.status, 200)
        first_line = sse_resp.readline()
        self.assertTrue(first_line.startswith(b'retry:'), first_line)
        self.addCleanup(sse_conn.close)

        paths_16 = [
            '/?view=list',
            '/app.css',
            '/dashboard.css',
            '/groups.css',
            '/app.js',
            '/md.js',
            '/router.js',
            '/live.js',
            '/dashboard.js',
            '/projects.js',
            '/groups.js',
            '/api/tasks',
            '/api/groups?status=active,draft&include_closed=0&infer_legacy=1',
            '/api/quota',
            '/api/catalog',
            '/api/parallel/capabilities',
        ]
        self.assertEqual(len(paths_16), 16)
        barrier = threading.Barrier(len(paths_16))

        def fetch_one(path):
            barrier.wait(timeout=5)
            conn = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
            try:
                conn.request('GET', path, headers={'Host': host})
                resp = conn.getresponse()
                body = resp.read()
                return path, resp.status, len(body)
            finally:
                conn.close()

        t0 = time.monotonic()
        with ThreadPoolExecutor(max_workers=len(paths_16)) as pool:
            results = list(pool.map(fetch_one, paths_16))
        elapsed = time.monotonic() - t0

        for path, status, size in results:
            self.assertEqual(status, 200, f'{path} returned {status}')
            self.assertGreater(size, 0, f'{path} returned empty body')
        self.assertLess(elapsed, 3.0, f'16 concurrent requests took too long: {elapsed:.2f}s')

    def test_b_store_read_934_tasks_sql_budget_and_single_task_parity(self):
        route_keys = STORE['ROUTE_KEYS']
        segments = STORE['SEGMENTS']

        for label_name, cat_path in (
            ('routing_catalog', self.catalog_path),
            ('sample_catalog', str(FIXTURES / 'catalog.sample.json')),
            ('missing_catalog', str(Path(self.folder.name) / 'missing-catalog.json')),
        ):
            with self.subTest(catalog=label_name):
                db = STORE['connection'](self.db_path, True)
                self.addCleanup(db.close)
                sqls = []
                db.set_trace_callback(sqls.append)
                db.execute('BEGIN')
                listed = STORE['read'](db, None, 'tasks', catalog_path=cat_path, now=self.now)
                db.set_trace_callback(None)

                self.assertEqual(len(listed['tasks']), TASK_COUNT)
                self.assertLessEqual(
                    len(sqls), 25,
                    f'Expected <= 25 SQL statements on {TASK_COUNT} tasks ({label_name}), got {len(sqls)}',
                )

                by_id = {t['id']: t for t in listed['tasks']}
                # Spot-check every seeded edge case + boundary tasks against single-task store.read(db, tid, "tasks").
                sample_ids = [
                    'T-0000', 'T-0001', 'T-0002', 'T-0003', 'T-0004', 'T-0005',
                    'T-0006', 'T-0007', 'T-0008', 'T-0010', 'T-0015', 'T-0017',
                    'T-0023', 'T-0031', 'T-0060', 'T-0500', 'T-0933',
                ]
                cat_loaded = STORE['load_catalog'](cat_path)
                for tid in sample_ids:
                    item = by_id[tid]
                    single = STORE['read'](db, tid, 'tasks', catalog_path=cat_path, now=self.now)
                    for k, val in item.items():
                        if k == 'routes':
                            for seg in segments:
                                single_seg = {rk: single['routes'][seg][rk] for rk in route_keys}
                                self.assertEqual(val[seg], single_seg, f'{label_name} {tid} routes[{seg}] mismatch')
                        else:
                            self.assertEqual(val, single[k], f'{label_name} {tid} field {k!r} mismatch')
                    # Also cross-check direct unbatched helpers for exact equivalence.
                    live_row = db.execute(
                        'SELECT id,project,state,run_id,segment,paused,handoff_ref,parallel_mode FROM task WHERE id=?',
                        (tid,),
                    ).fetchone()
                    self.assertEqual(item['routes'], STORE['routes'](db, live_row, cat_loaded, self.now, history=False))
                    self.assertEqual(item['parallel'], STORE['parallel_effective'](db, tid, cat_loaded))
                    expected_fb = {
                        seg: STORE['route_fallback'](cat_loaded, STORE['latest_locked'](db, tid, seg))
                        for seg in segments
                    }
                    self.assertEqual(item['route_fallback'], expected_fb)

                # Explicit semantic assertions on key edge cases.
                self.assertTrue(by_id['T-0000']['routes']['spec']['locked'])
                self.assertEqual(by_id['T-0000']['routes']['spec']['snapshot']['model'], 'opus')  # rowid tie-breaker
                self.assertEqual(by_id['T-0000']['routes']['dev']['origin'], 'cli')  # retargeted default
                self.assertTrue(by_id['T-0004']['routes']['dev']['locked'])   # run_id=None + leased wake
                self.assertFalse(by_id['T-0005']['routes']['dev']['locked'])  # run_id=None + pending wake
                self.assertEqual(by_id['T-0002']['routes']['dev']['claim_error'], 'quota_exhausted')  # rowid tie-breaker
                self.assertIsNone(by_id['T-0003']['routes']['dev']['claim_error'])  # acked wake ignored
                self.assertTrue(by_id['T-0006']['route_fallback']['dev']['used'])
                self.assertTrue(by_id['T-0008']['route_fallback']['dev']['needs_manual'])
                self.assertEqual(by_id['T-0001']['parallel']['dev']['source'], 'segment')
                self.assertEqual(by_id['T-0001']['parallel']['dev']['depends_on'], {'total': 1, 'unmet': 0})
                self.assertEqual(by_id['T-0003']['parallel']['dev']['depends_on'], {'total': 2, 'unmet': 1})
                self.assertEqual(by_id['T-0000']['group_id'], 'grp-perf-alpha')
                self.assertIsNone(by_id['T-0933']['group_id'])

    def test_c_real_chrome_934_tasks_list_renders_under_3s(self):
        self.assertTrue(os.path.exists(CHROME_BIN), f'Chrome binary not found at {CHROME_BIN}')
        http_srv = self._start_server()
        base_url = f'http://127.0.0.1:{http_srv.server_port}'
        profile_dir = tempfile.TemporaryDirectory(prefix='tt-chrome-')
        self.addCleanup(profile_dir.cleanup)

        chrome = subprocess.Popen(
            [
                CHROME_BIN,
                '--headless=new',
                '--disable-gpu',
                '--no-first-run',
                '--hide-scrollbars',
                '--disable-background-networking',
                '--disable-component-update',
                '--disable-sync',
                '--no-default-browser-check',
                '--use-mock-keychain',
                '--no-proxy-server',
                '--disable-extensions',
                f'--user-data-dir={profile_dir.name}',
                '--remote-debugging-port=0',
                'about:blank',
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

        def stop_chrome():
            if chrome.poll() is None:
                chrome.terminate()
                try:
                    chrome.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    chrome.kill()
                    chrome.wait(timeout=5)

        self.addCleanup(stop_chrome)

        active_port_file = Path(profile_dir.name) / 'DevToolsActivePort'
        deadline = time.monotonic() + 15.0
        while not active_port_file.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertTrue(active_port_file.exists(), 'Chrome DevToolsActivePort did not appear')
        cdp_port = int(active_port_file.read_text().splitlines()[0])

        conn = http.client.HTTPConnection('127.0.0.1', cdp_port, timeout=5)
        try:
            conn.request('GET', '/json/list')
            targets = json.loads(conn.getresponse().read().decode('utf-8'))
        finally:
            conn.close()
        page_ws = next(t['webSocketDebuggerUrl'] for t in targets if t.get('type') == 'page')

        cdp = _CDPClient(page_ws, timeout=10.0)
        self.addCleanup(cdp.close)
        for domain in ('Page', 'Runtime', 'Log', 'Network'):
            cdp.send(f'{domain}.enable')

        t0 = time.monotonic()
        cdp.send('Page.navigate', {'url': f'{base_url}/?view=list'})

        rendered = False
        while time.monotonic() - t0 < 3.0:
            state = cdp.evaluate("""(() => {
                const work = document.getElementById('work');
                const quota = document.getElementById('quota');
                const cards = document.querySelectorAll('.grp-card').length;
                const workText = work ? work.textContent : '';
                const quotaText = quota ? quota.textContent : '';
                return {
                    cards,
                    workLoading: workText.includes('正在載入任務'),
                    quotaLoading: quotaText.includes('讀取中'),
                    quotaText,
                    hasAlpha: !!document.querySelector('.grp-card[data-group-id="grp-perf-alpha"]'),
                };
            })()""")
            if (isinstance(state, dict) and state.get('cards', 0) >= 2 and state.get('hasAlpha')
                    and not state.get('workLoading') and not state.get('quotaLoading')):
                rendered = True
                break
            time.sleep(0.05)
        list_elapsed = time.monotonic() - t0

        self.assertTrue(rendered, f'/?view=list did not finish rendering groups + quota within 3s: last={state!r}')
        self.assertLess(list_elapsed, 3.0, f'/?view=list render took {list_elapsed:.2f}s')

        # Also verify flat layout (?view=list&layout=flat -> hits GET /api/tasks on all 934 tasks) renders fast.
        t1 = time.monotonic()
        cdp.send('Page.navigate', {'url': f'{base_url}/?view=list&layout=flat'})
        flat_rendered = False
        while time.monotonic() - t1 < 3.0:
            fstate = cdp.evaluate("""(() => {
                const lanes = document.querySelectorAll('#work .lane').length;
                const tasks = document.querySelectorAll('#work .task').length;
                const workText = document.getElementById('work')?.textContent || '';
                const quotaText = document.getElementById('quota')?.textContent || '';
                return { lanes, tasks, workLoading: workText.includes('正在載入任務'), quotaLoading: quotaText.includes('讀取中') };
            })()""")
            if (isinstance(fstate, dict) and fstate.get('lanes') == 4 and fstate.get('tasks', 0) > 0
                    and not fstate.get('workLoading') and not fstate.get('quotaLoading')):
                flat_rendered = True
                break
            time.sleep(0.05)
        flat_elapsed = time.monotonic() - t1

        self.assertTrue(flat_rendered, f'/?view=list&layout=flat did not render within 3s: last={fstate!r}')
        self.assertLess(flat_elapsed, 3.0, f'flat list render took {flat_elapsed:.2f}s')

        # Assert zero JS runtime exceptions or failed asset loads.
        errors = []
        for ev in cdp.events:
            m = ev.get('method')
            if m == 'Runtime.exceptionThrown':
                errors.append(str(ev.get('params', {}).get('exceptionDetails', {}).get('text')))
            elif m == 'Runtime.consoleAPICalled' and ev.get('params', {}).get('type') == 'error':
                errors.append(' '.join(str(a.get('value', '')) for a in ev['params'].get('args', [])))
            elif m == 'Network.loadingFailed' and not ev.get('params', {}).get('canceled'):
                errors.append(f"network_failed:{ev.get('params', {}).get('errorText')}")
        self.assertEqual(errors, [], f'Chrome reported errors: {errors}')

    def test_d_render_ui_plist_uses_non_background_process_type(self):
        state_dir = Path(self.folder.name) / 'plist-state'
        fake_home = Path(self.folder.name) / 'plist-home'
        fake_home.mkdir()
        plist_env = {**os.environ, 'HOME': str(fake_home)}
        res = subprocess.run(
            [
                str(REPO / 'scripts' / 'render-ui-plist'),
                '--python', '/usr/bin/python3',
                '--port', '18764',
                '--state-root', str(state_dir),
            ],
            env=plist_env,
            capture_output=True,
            check=False,
        )
        self.assertEqual(res.returncode, 0, res.stderr.decode('utf-8', 'replace'))
        plist = plistlib.loads(res.stdout)
        self.assertIn(plist.get('ProcessType'), ('Interactive', 'Standard'))
        self.assertEqual(plist.get('ProcessType'), 'Interactive')
        env_vars = plist.get('EnvironmentVariables') or {}
        path_parts = env_vars.get('PATH', '').split(':')
        self.assertEqual(path_parts[0], str(fake_home / '.local' / 'bin'))
        for std_dir in ('/usr/bin', '/bin', '/usr/sbin', '/sbin'):
            self.assertIn(std_dir, path_parts)
        lint = subprocess.run(['/usr/bin/plutil', '-lint', '-'], input=res.stdout, capture_output=True)
        self.assertEqual(lint.returncode, 0, lint.stderr.decode('utf-8', 'replace'))

        # Custom --bin-dir override is respected cleanly
        custom_bin = Path(self.folder.name) / 'custom-bin'
        res_custom = subprocess.run(
            [
                str(REPO / 'scripts' / 'render-ui-plist'),
                '--python', '/usr/bin/python3',
                '--port', '18764',
                '--state-root', str(state_dir),
                '--bin-dir', str(custom_bin),
            ],
            env=plist_env,
            capture_output=True,
            check=False,
        )
        self.assertEqual(res_custom.returncode, 0, res_custom.stderr.decode('utf-8', 'replace'))
        custom_plist = plistlib.loads(res_custom.stdout)
        self.assertEqual(
            (custom_plist.get('EnvironmentVariables') or {}).get('PATH', '').split(':')[0],
            str(custom_bin),
        )

        # M2: Single --bin-dir containing path separator ':' must be rejected
        res_bad_bin = subprocess.run(
            [
                str(REPO / 'scripts' / 'render-ui-plist'),
                '--python', '/usr/bin/python3',
                '--port', '18764',
                '--state-root', str(state_dir),
                '--bin-dir', f'{custom_bin}{os.pathsep}relative',
            ],
            env=plist_env,
            capture_output=True,
            check=False,
        )
        self.assertNotEqual(res_bad_bin.returncode, 0)
        self.assertEqual(res_bad_bin.stdout, b'')


if __name__ == '__main__':
    unittest.main()
