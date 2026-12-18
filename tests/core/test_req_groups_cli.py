"""Requirement group CLI, backward compatibility without 006, add --group atomicity, show and suggest."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest
import uuid

from ttenv import BIN, load  # noqa: E402

core = load('track')
NOW = 1_800_000_000


def rid():
    return str(uuid.uuid4())


class BaseGroupCliTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        self.path = self.dir / 'tasks.sqlite3'
        db = core['connect'](self.path)
        db.close()

    def track(self, *args, stdin=None):
        return subprocess.run([str(BIN / 'track'), '--db', str(self.path), *args],
                              input=stdin, capture_output=True, text=True)

    def ok(self, *args, stdin=None):
        r = self.track(*args, stdin=stdin)
        self.assertEqual(r.returncode, 0, f'args={args}\nstderr={r.stderr}\nstdout={r.stdout}')
        self.assertEqual(r.stderr, '')
        return json.loads(r.stdout)

    def err(self, code_exit, error_code, *args, stdin=None):
        r = self.track(*args, stdin=stdin)
        self.assertEqual(r.returncode, code_exit, f'args={args}\nstderr={r.stderr}\nstdout={r.stdout}')
        self.assertEqual(r.stdout, '')
        lines = r.stderr.splitlines()
        self.assertEqual(len(lines), 1, r.stderr)
        payload = json.loads(lines[0])
        self.assertEqual(payload['error'], error_code, payload)
        return payload

    def add_task(self, tid, *extra, project='demo', title='任務標題', state='ready', step='下一步', segment='dev'):
        return self.track('add', '--task', tid, '--project', project, '--title', title,
                          '--state', state, '--next-action', step, '--segment', segment, *extra)

    def seed_task(self, tid, project='demo', state='ready', title=None):
        db = sqlite3.connect(self.path)
        try:
            db.execute("""INSERT INTO task(id,project,title,state,driver,run_id,next_action,last_action,
                last_at,check_at,baseline,segment) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
                (tid, project, title or f'標題 {tid}', state, 'dispatcher', f'{tid}-r1',
                 '下一步', 'seed', NOW, NOW, NOW, 'dev'))
            db.commit()
        finally:
            db.close()


class Without006CompatTests(BaseGroupCliTest):
    def test_existing_commands_unchanged_and_group_writes_refused(self):
        # Legacy track add without --group works identically.
        r = self.add_task('demo-1', '--new-project')
        self.assertEqual(r.returncode, 0, r.stderr)
        added = json.loads(r.stdout)
        self.assertNotIn('group', added)
        self.assertEqual((added['id'], added['rev']), ('demo-1', 1))

        # track show omits `group` without 006.
        shown = self.ok('show', '--task', 'demo-1')
        self.assertNotIn('group', shown)
        self.assertEqual(shown['id'], 'demo-1')

        # Existing claim, set-state, close remain unaffected.
        claimed = self.ok('claim')
        self.assertEqual([c['task'] for c in claimed], ['demo-1'])
        self.assertEqual(self.track('set-state', '--task', 'demo-1', '--expect-rev', '1',
                                    '--state', 'blocked', '--reason', '暫緩驗證').returncode, 0)
        self.assertEqual(self.track('close', '--task', 'demo-1', '--expect-rev', '2',
                                    '--evidence', 'done', '--reason', '完成收尾').returncode, 0)

        # add --group without 006 -> exit 4 req_groups_unavailable, nothing inserted.
        self.err(4, 'req_groups_unavailable', 'add', '--task', 'demo-2', '--project', 'demo', '--title', '新任務',
                 '--state', 'ready', '--next-action', '下一步', '--segment', 'dev', '--group', 'grp-1')
        db = sqlite3.connect(self.path)
        self.assertEqual(db.execute("SELECT count(*) FROM task WHERE id='demo-2'").fetchone()[0], 0)
        db.close()

        # add group sub-flags without --group -> exit 2 usage_error.
        for extra in (('--split-rationale', '理由'), ('--pr-order', '10'), ('--role', 'impl'), ('--allow-cross-project',)):
            self.err(2, 'usage_error', 'add', '--task', 'demo-2', '--project', 'demo', '--title', '新任務',
                     '--state', 'ready', '--next-action', '下一步', '--segment', 'dev', *extra)

        # Group writes & show refuse with exit 4 req_groups_unavailable (even on read-only DB).
        os.chmod(self.path, 0o400)
        try:
            self.err(4, 'req_groups_unavailable', 'group', 'create', '--id', 'grp-1', '--project', 'demo', '--title', '群組')
            self.err(4, 'req_groups_unavailable', 'group', 'show', 'grp-1')
            self.err(4, 'req_groups_unavailable', 'group', 'update', 'grp-1', '--expect-rev', '1', '--title', '改名')
            self.err(4, 'req_groups_unavailable', 'group', 'attach', 'grp-1', '--task', 'demo-1')
            self.err(4, 'req_groups_unavailable', 'group', 'detach', '--task', 'demo-1')
            self.err(4, 'req_groups_unavailable', 'group', 'reorder', 'grp-1', '--expect-rev', '1', '--order', 'demo-1')
            listing = self.ok('group', 'list')
            self.assertEqual(listing, dict(req_groups_table=False, total=0, truncated=False, groups=[]))
        finally:
            os.chmod(self.path, 0o600)

    def test_suggest_works_read_only_without_006(self):
        self.seed_task('demo-auth-pr1', 'demo', 'ready')
        self.seed_task('demo-auth-pr2', 'demo', 'waiting')
        self.seed_task('demo-bill-pr1', 'demo', 'ready')
        self.seed_task('demo-bill-pr2', 'demo', 'ready')
        self.seed_task('demo-lone', 'demo', 'ready')
        db = sqlite3.connect(self.path)
        db.execute("INSERT INTO dep VALUES ('demo-auth-pr2','demo-auth-pr1','MERGED','demo-auth-pr1-r1')")
        db.commit()
        db.close()

        os.chmod(self.path, 0o400)
        try:
            out = self.ok('group', 'suggest')
        finally:
            os.chmod(self.path, 0o600)
        self.assertFalse(out['req_groups_table'])
        self.assertEqual(out['total'], 2)
        self.assertEqual(out['standalone_count'], 1)
        by_conf = {s['confidence']: s for s in out['suggestions']}
        self.assertEqual([t['id'] for t in by_conf['dep']['tasks']], ['demo-auth-pr1', 'demo-auth-pr2'])
        self.assertEqual([t['pr_order'] for t in by_conf['dep']['tasks']], [10, 20])
        self.assertEqual([t['id'] for t in by_conf['prefix']['tasks']], ['demo-bill-pr1', 'demo-bill-pr2'])


class GroupCliContractTests(BaseGroupCliTest):
    def setUp(self):
        super().setUp()
        self.ok('migrate', '--req-groups')

    def test_crud_files_idempotency_list_show_and_optimistic_lock(self):
        spec_file = self.dir / 'spec.md'
        spec_file.write_text('第一行精煉摘要\r\n第二行細節\r\n', encoding='utf-8')
        req1 = rid()
        created = self.ok('group', 'create', '--id', 'grp-alpha', '--project', 'demo', '--title', '  核心群組  ',
                          '--refined-spec-file', str(spec_file), '--original-quote-file', '-',
                          '--split-criteria', '先資料層\r\n後介面', '--priority', '1', '--status', 'draft',
                          '--source-channel', 'cli', '--request-id', req1, stdin='原始需求原話\r\n換行內容')
        self.assertFalse(created['replayed'])
        self.assertEqual(created['title'], '核心群組')
        self.assertEqual(created['refined_spec'], '第一行精煉摘要\n第二行細節\n')
        self.assertEqual(created['original_quote'], '原始需求原話\n換行內容')
        self.assertEqual(created['split_criteria'], '先資料層\n後介面')
        self.assertEqual((created['priority'], created['status'], created['rev']), (1, 'draft', 1))

        # Same request_id + same payload -> idempotent replay.
        replayed = self.ok('group', 'create', '--id', 'grp-alpha', '--project', 'demo', '--title', '核心群組',
                           '--refined-spec-file', str(spec_file), '--original-quote-file', '-',
                           '--split-criteria', '先資料層\r\n後介面', '--priority', '1', '--status', 'draft',
                           '--source-channel', 'cli', '--request-id', req1, stdin='原始需求原話\r\n換行內容')
        self.assertTrue(replayed['replayed'])

        # Same request_id + different payload -> exit 5 request_reused.
        self.err(5, 'request_reused', 'group', 'create', '--id', 'grp-alpha', '--project', 'demo',
                 '--title', '不同標題', '--request-id', req1)

        # Duplicate group_id -> exit 5 group_exists.
        self.err(5, 'group_exists', 'group', 'create', '--id', 'grp-alpha', '--project', 'demo', '--title', '重複')

        # List hides empty groups by default, shows with --include-empty, omits long text unless --include-text.
        self.assertEqual(self.ok('group', 'list')['total'], 0)
        empty_list = self.ok('group', 'list', '--include-empty')
        self.assertTrue(empty_list['req_groups_table'])
        self.assertEqual(empty_list['total'], 1)
        item = empty_list['groups'][0]
        self.assertEqual(item['refined_summary'], '第一行精煉摘要')
        for long_key in ('refined_spec', 'original_quote', 'split_criteria', 'tasks'):
            self.assertNotIn(long_key, item)
        with_text = self.ok('group', 'list', '--include-empty', '--include-text')['groups'][0]
        self.assertEqual(with_text['original_quote'], '原始需求原話\n換行內容')

        # Update with expect_rev; wrong rev -> exit 5 revision; no field -> exit 4 group_invalid.
        self.err(4, 'group_invalid', 'group', 'update', 'grp-alpha', '--expect-rev', '1')
        self.err(5, 'revision', 'group', 'update', 'grp-alpha', '--expect-rev', '9', '--title', '過期')
        req_up = rid()
        updated = self.ok('group', 'update', 'grp-alpha', '--expect-rev', '1', '--status', 'active',
                          '--title', '核心群組 v2', '--request-id', req_up)
        self.assertEqual((updated['rev'], updated['status'], updated['title'], updated['replayed']),
                         (2, 'active', '核心群組 v2', False))
        # Replay update after rev bumped still succeeds idempotently.
        self.assertTrue(self.ok('group', 'update', 'grp-alpha', '--expect-rev', '1', '--status', 'active',
                                '--title', '核心群組 v2', '--request-id', req_up)['replayed'])

        # Show compact omits long text.
        compact = self.ok('group', 'show', 'grp-alpha', '--compact')
        self.assertNotIn('refined_spec', compact)
        self.assertNotIn('original_quote', compact)
        self.assertEqual(compact['refined_summary'], '第一行精煉摘要')
        self.err(4, 'group_missing', 'group', 'show', 'no-such-group')

    def test_validation_reserved_words_and_sensitive_scan(self):
        for bad_id in ('all', 'NONE', 'null', 'new', 'api', 'static', 'undefined', 'ungrouped',
                       'legacy', 'inferred', '-leading', '_under', 'bad/id', 'x' * 65):
            self.err(4, 'group_invalid', 'group', 'create', '--id=' + bad_id, '--project', 'demo', '--title', '有效標題')

        for bad_title in ('', '   ', 'a\nb', 'a\x1bb', 'a\u200bb', 'a\u2028b', 'x' * 121):
            self.err(4, 'group_invalid', 'group', 'create', '--id', 'grp-val', '--project', 'demo', '--title=' + bad_title)

        # Two stdin files in one call refused cleanly.
        self.err(4, 'group_invalid', 'group', 'create', '--id', 'grp-stdin', '--project', 'demo', '--title', 'ok',
                 '--refined-spec-file', '-', '--original-quote-file', '-', stdin='x')
        # Duplicate --task in one attach call refused cleanly.
        self.ok('group', 'create', '--id', 'grp-dup', '--project', 'demo', '--title', 'ok')
        self.seed_task('dup-1', 'demo', 'ready')
        self.err(4, 'group_invalid', 'group', 'attach', 'grp-dup', '--task', 'dup-1', '--task', 'dup-1')
        # List limit/status validation.
        self.err(4, 'group_invalid', 'group', 'list', '--limit', '501')
        self.err(4, 'group_invalid', 'group', 'list', '--status', 'bogus')

        # Synthetic sensitive payloads constructed dynamically so audit-public stays clean.
        secret_tok = 'sk' + '-' + 'aB12cD34eF56gH78'
        fake_mail = 'owner' + '@' + 'example.test'
        fake_phone = '09' + '12345678'
        fake_url = 'https://' + 'user:pass' + '@' + 'example.test/hook'
        self.err(4, 'sensitive', 'group', 'create', '--id', secret_tok, '--project', 'demo', '--title', 'ok')
        self.err(4, 'sensitive', 'group', 'create', '--id', 'grp-s1', '--project', 'demo', '--title', fake_mail)
        self.err(4, 'sensitive', 'group', 'create', '--id', 'grp-s2', '--project', 'demo', '--title', 'ok',
                 '--refined-spec', '聯絡 ' + fake_phone)
        self.err(4, 'sensitive', 'group', 'create', '--id', 'grp-s3', '--project', 'demo', '--title', 'ok',
                 '--original-quote', '貼上 ' + fake_url)
        self.err(4, 'sensitive', 'group', 'create', '--id', 'grp-s4', '--project', 'demo', '--title', 'ok',
                 '--split-criteria', '密鑰 ' + secret_tok)

    def test_attach_force_move_cross_project_detach_reorder_and_show_progress(self):
        self.seed_task('t1', 'demo', 'closed')
        self.seed_task('t2', 'demo', 'running')
        self.seed_task('t3', 'demo', 'ready')
        self.seed_task('other-1', 'other', 'ready')
        db = sqlite3.connect(self.path)
        db.execute("INSERT INTO milestone VALUES ('t1','MERGED','t1-r1','1234567890abcdef',?)", (NOW,))
        db.commit()
        db.close()

        self.ok('group', 'create', '--id', 'g1', '--project', 'demo', '--title', '群組一')
        self.ok('group', 'create', '--id', 'g2', '--project', 'demo', '--title', '群組二')

        # Attach t1 & t2 with auto pr_order 10, 20.
        att = self.ok('group', 'attach', 'g1', '--task', 't1', '--task', 't2',
                      '--split-rationale', '第一批', '--role', 'impl')
        self.assertEqual([(t['id'], t['pr_order'], t['role'], t['merged_sha']) for t in att['tasks']],
                         [('t1', 10, 'impl', '1234567'), ('t2', 20, 'impl', None)])
        self.assertEqual(att['progress'], dict(total=2, merged=1, closed=1, open=1,
                                               all_tasks_closed=False, by_state=dict(closed=1, running=1)))

        # show --open-only filters tasks while preserving progress.
        open_view = self.ok('group', 'show', 'g1', '--open-only')
        self.assertEqual([t['id'] for t in open_view['tasks']], ['t2'])
        self.assertEqual(open_view['progress']['total'], 2)

        # Already grouped -> exit 5 task_already_grouped without --force-move.
        self.err(5, 'task_already_grouped', 'group', 'attach', 'g2', '--task', 't2')
        # Multi-task attach rolls back completely if second task fails.
        self.err(5, 'task_already_grouped', 'group', 'attach', 'g2', '--task', 't3', '--task', 't2')
        self.assertEqual(self.ok('group', 'show', 'g2')['tasks'], [])

        # --force-move transfers task and bumps rev on both g1 and g2.
        rev_g1_before = self.ok('group', 'show', 'g1')['rev']
        moved = self.ok('group', 'attach', 'g2', '--task', 't2', '--force-move', '--split-rationale', '搬移過去')
        self.assertEqual([t['id'] for t in moved['tasks']], ['t2'])
        self.assertEqual(self.ok('group', 'show', 'g1')['rev'], rev_g1_before + 1)

        # Cross-project denied (exit 4) unless --allow-cross-project.
        self.err(4, 'cross_project_denied', 'group', 'attach', 'g1', '--task', 'other-1')
        cross = self.ok('group', 'attach', 'g1', '--task', 'other-1', '--allow-cross-project', '--role', 'ops')
        self.assertEqual([t['id'] for t in cross['tasks']], ['t1', 'other-1'])

        # Reorder checks expect_rev (exit 5) and exact member set (exit 4).
        cur_rev = cross['rev']
        self.err(5, 'revision', 'group', 'reorder', 'g1', '--expect-rev', str(cur_rev - 1), '--order', 'other-1,t1')
        self.err(4, 'group_invalid', 'group', 'reorder', 'g1', '--expect-rev', str(cur_rev), '--order', 't1')
        self.err(4, 'group_invalid', 'group', 'reorder', 'g1', '--expect-rev', str(cur_rev), '--order', 't1,other-1,t3')
        reordered = self.ok('group', 'reorder', 'g1', '--expect-rev', str(cur_rev), '--order', 'other-1,t1')
        self.assertEqual([(t['id'], t['pr_order']) for t in reordered['tasks']], [('other-1', 10), ('t1', 20)])
        self.assertEqual(reordered['rev'], cur_rev + 1)

        # Detach removes only membership (never task), bumps rev; second detach is safe no-op.
        det = self.ok('group', 'detach', '--task', 'other-1')
        self.assertEqual((det['group_id'], det['task_id'], det['detached'], det['rev']), ('g1', 'other-1', True, cur_rev + 2))
        self.assertEqual(self.ok('show', '--task', 'other-1')['group'], None)
        noop = self.ok('group', 'detach', '--task', 'other-1')
        self.assertFalse(noop['detached'])

        # List with --include-tasks and --status filter.
        self.ok('group', 'update', 'g2', '--expect-rev', str(moved['rev']), '--status', 'done')
        active_list = self.ok('group', 'list', '--include-tasks')
        self.assertEqual([g['id'] for g in active_list['groups']], ['g1'])
        self.assertEqual(len(active_list['groups'][0]['tasks']), 1)
        all_list = self.ok('group', 'list', '--status', 'all', '--limit', '1')
        self.assertEqual((all_list['total'], all_list['truncated'], len(all_list['groups'])), (2, True, 1))

    def test_add_with_group_atomic_success_and_rollback(self):
        self.seed_task('demo-base', 'demo', 'ready')
        self.ok('group', 'create', '--id', 'grp-add', '--project', 'demo', '--title', '原子建單群組')

        # Success: atomic task + dep + req_group_task; show --task exposes group.
        r = self.add_task('demo-pr1', '--parent', 'demo-base', '--group', 'grp-add',
                          '--split-rationale', '獨立切出資料層', '--pr-order', '15', '--role', 'spec', state='waiting')
        self.assertEqual(r.returncode, 0, r.stderr)
        added = json.loads(r.stdout)
        self.assertEqual(added['group']['id'], 'grp-add')
        self.assertEqual((added['group']['pr_order'], added['group']['role'], added['group']['split_rationale']),
                         (15, 'spec', '獨立切出資料層'))
        shown = self.ok('show', '--task', 'demo-pr1')
        self.assertEqual(shown['group']['id'], 'grp-add')
        self.assertIsNone(self.ok('show', '--task', 'demo-base')['group'])

        # Cross-project add --group fails and rolls back task, dep, event completely.
        self.seed_task('other-base', 'other', 'ready')
        db = sqlite3.connect(self.path)
        ev_before = db.execute('SELECT count(*) FROM event').fetchone()[0]
        rev_before = db.execute("SELECT rev FROM req_group WHERE id='grp-add'").fetchone()[0]
        db.close()

        self.err(4, 'cross_project_denied', 'add', '--task', 'other-fail', '--project', 'other', '--title', '跨專案失敗',
                 '--state', 'waiting', '--next-action', '等前置', '--segment', 'dev',
                 '--parent', 'other-base', '--group', 'grp-add')
        # Missing group rolls back too.
        self.err(4, 'group_missing', 'add', '--task', 'demo-fail1', '--project', 'demo', '--title', '缺群組',
                 '--state', 'ready', '--next-action', '下一步', '--segment', 'dev', '--group', 'no-such')
        # Sensitive rationale rolls back too.
        self.err(4, 'sensitive', 'add', '--task', 'demo-fail2', '--project', 'demo', '--title', '敏感理由',
                 '--state', 'ready', '--next-action', '下一步', '--segment', 'dev',
                 '--group', 'grp-add', '--split-rationale', '聯絡 ' + 'bob' + '@' + 'example.test')
        # Negative pr_order rolls back too.
        self.err(4, 'group_invalid', 'add', '--task', 'demo-fail3', '--project', 'demo', '--title', '負序號',
                 '--state', 'ready', '--next-action', '下一步', '--segment', 'dev',
                 '--group', 'grp-add', '--pr-order', '-5')

        db = sqlite3.connect(self.path)
        try:
            self.assertEqual(db.execute("SELECT count(*) FROM task WHERE id IN ('other-fail','demo-fail1','demo-fail2','demo-fail3')").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT count(*) FROM dep WHERE child='other-fail'").fetchone()[0], 0)
            self.assertEqual(db.execute('SELECT count(*) FROM event').fetchone()[0], ev_before)
            self.assertEqual(db.execute("SELECT rev FROM req_group WHERE id='grp-add'").fetchone()[0], rev_before)
        finally:
            db.close()

        # Cross-project add --group WITH --allow-cross-project succeeds.
        ok_cross = self.add_task('other-ok', '--group', 'grp-add', '--allow-cross-project', project='other')
        self.assertEqual(ok_cross.returncode, 0, ok_cross.stderr)
        self.assertEqual(json.loads(ok_cross.stdout)['group']['pr_order'], 25)

    def test_suggest_two_tiers_cross_project_and_excludes_grouped(self):
        # Tier 1 cross-project dep chain (closed parent -> open child in another project).
        self.seed_task('alpha-core', 'alpha', 'closed')
        self.seed_task('beta-ui', 'beta', 'waiting')
        # Tier 2a exact stem cluster.
        self.seed_task('alpha-cache-pr1', 'alpha', 'ready')
        self.seed_task('alpha-cache-pr2', 'alpha', 'ready')
        # Tier 2b first slug token fallback.
        self.seed_task('alpha-pay-invoice', 'alpha', 'ready')
        self.seed_task('alpha-pay-refund', 'alpha', 'ready')
        # Already grouped tasks must be excluded from suggest.
        self.seed_task('alpha-done-pr1', 'alpha', 'ready')
        self.seed_task('alpha-done-pr2', 'alpha', 'ready')
        self.ok('group', 'create', '--id', 'grp-done', '--project', 'alpha', '--title', '已歸組')
        self.ok('group', 'attach', 'grp-done', '--task', 'alpha-done-pr1', '--task', 'alpha-done-pr2')
        # Standalone task.
        self.seed_task('alpha-solo', 'alpha', 'ready')

        db = sqlite3.connect(self.path)
        db.execute("INSERT INTO dep VALUES ('beta-ui','alpha-core','MERGED','alpha-core-r1')")
        db.commit()
        db.close()

        out = self.ok('group', 'suggest')
        self.assertTrue(out['req_groups_table'])
        self.assertEqual(out['total'], 3)
        self.assertEqual(out['standalone_count'], 1)
        by_reason = {s['reason']: s for s in out['suggestions']}
        self.assertTrue(by_reason['dep']['cross_project'])
        self.assertEqual([t['id'] for t in by_reason['dep']['tasks']], ['alpha-core', 'beta-ui'])
        self.assertEqual([t['id'] for t in by_reason['stem']['tasks']], ['alpha-cache-pr1', 'alpha-cache-pr2'])
        self.assertEqual([t['id'] for t in by_reason['token']['tasks']], ['alpha-pay-invoice', 'alpha-pay-refund'])


if __name__ == '__main__':
    unittest.main()
