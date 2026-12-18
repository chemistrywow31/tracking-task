"""PR-1C stage1-close-cascade: AT-F2b (5) close reasons + child cascade + shared unlink_parent, AT-F3e-pre005 (1)-(4)
(set-term / progress implicit start, term_in_use, FX-1 implicit receipt, pre-005 direct path, tt-helpers.sh candidate),
plus the folded-in PR-1A / PR-1B follow-ups. Temporary DB, profile and state only."""
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile
import unittest
from ttenv import BIN, load  # noqa: E402

core = load('track')
merge = load('merge')
paths = load('paths')

TA, TB, TC, TD, TE = 'term_aaaa1111', 'term_bbbb2222', 'term_cccc3333', 'term_dddd4444', 'term_eeee5555'
# The v2 helper is checked in as a fixture (copied from the ops folder, which is outside git), so a clean
# checkout runs these tests. TT_HELPER_CANDIDATE points them at another copy, e.g. the installed live one
# (scripts/test passes it through: TT_HELPER_CANDIDATE=/path/to/tt-helpers.sh scripts/test).
# Either way the test runs on a temp copy, and fails (never skips) when the file is not the v2 helper.
HELPER = Path(os.environ.get('TT_HELPER_CANDIDATE') or Path(__file__).resolve().parent/'fixtures'/'tt-helpers.sh')


def git(repo, *args):
    env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_SYSTEM=os.devnull,
               GIT_AUTHOR_NAME='t', GIT_AUTHOR_EMAIL='', GIT_COMMITTER_NAME='t', GIT_COMMITTER_EMAIL='')
    return subprocess.run(['git', '-C', str(repo), *args], check=True, capture_output=True, text=True,
                          env=env).stdout.strip()


class Env(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.repo = self.root/'repo'
        subprocess.run(['git', 'init', '-q', '-b', 'main', str(self.repo)], check=True)
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'base')
        self.state = self.root/'state'
        self.db_path = self.root/'tasks.sqlite3'
        core['connect'](self.db_path).close()
        self.profile = self.root/'profile.json'
        self.profile.write_text(json.dumps(dict(
            driver='lead', state=str(self.state),
            repositories=dict(gitp=str(self.repo), artp=dict(path=str(self.root), target_kind='artifact')),
            merge_refs=dict(gitp='refs/heads/main'))))
        self.profile.chmod(0o600)

    def sql(self, statement, params=()):
        with sqlite3.connect(self.db_path) as db:
            return db.execute(statement, params).fetchall()

    def task(self, key, project='nore', state='ready', term=None, driver='dispatcher', segment=None):
        self.sql("""INSERT INTO task(id,project,title,state,driver,term,run_id,next_action,last_action,last_at,check_at,
            segment) VALUES (?,?,?,?,?,?,?,'x','fixture',100,100,?)""",
                 (key, project, key, state, driver, term, key+'-r1', segment))

    def dep(self, child, parent, needs='MERGED'):
        self.sql('INSERT INTO dep VALUES (?,?,?,?)', (child, parent, needs, parent+'-r1'))

    def env(self, **extra):
        env = dict(os.environ, GG_TRACKING_PROFILE=str(self.profile), GG_TRACKING_DB=str(self.db_path),
                   GG_TRACKING_STATE_ROOT=str(self.state))
        env.pop('ORCA_TERMINAL_HANDLE', None)
        env.update(extra)
        return env

    def track(self, *args, **extra):
        return subprocess.run([str(BIN/'track'), *args], capture_output=True, text=True, env=self.env(**extra))

    def row(self, key):
        with sqlite3.connect(self.db_path) as db:
            db.row_factory = sqlite3.Row
            return dict(db.execute('SELECT * FROM task WHERE id=?', (key,)).fetchone())

    def kinds(self, key):
        return [r[0] for r in self.sql('SELECT kind FROM event WHERE task_id=? ORDER BY rowid', (key,))]

    def milestones(self, key):
        return sorted(r[0] for r in self.sql('SELECT name FROM milestone WHERE task_id=?', (key,)))

    def ok(self, r):
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout) if r.stdout.strip() else None

    def refused(self, r, status, code, *fragments):
        self.assertEqual((r.returncode, r.stdout), (status, ''), r.stderr)
        self.assertEqual(len(r.stderr.strip().splitlines()), 1, r.stderr)
        payload = json.loads(r.stderr)
        self.assertEqual(payload['error'], code, r.stderr)
        for fragment in fragments:
            self.assertIn(fragment, r.stderr)
        self.assertNotIn('Traceback', r.stderr)
        self.assertNotIn('IntegrityError', r.stderr)
        return payload

    def close(self, key, reason='merged externally', *extra, rev=None):
        rev = self.row(key)['rev'] if rev is None else rev
        return self.track('close', '--task', key, '--expect-rev', str(rev), '--evidence', 'ev-'+key, '--reason', reason,
                          *extra)


class CloseNoRepo(Env):
    """AT-F2b (5), no-repo / artifact projects: old MERGED behaviour only for merged-elsewhere and owner-decided."""

    def test_legacy_close_is_merged_elsewhere_and_unlocks(self):
        self.task('p', term=TA)
        self.task('c', state='waiting')
        self.dep('c', 'p')
        self.ok(self.close('p'))
        p = self.row('p')
        self.assertEqual((p['state'], p['term']), ('closed', None))
        self.assertEqual(self.milestones('p'), ['MERGED'])
        self.assertEqual(self.row('c')['state'], 'ready')

    def test_owner_decided_writes_merged(self):
        self.task('p')
        self.task('c', state='waiting')
        self.dep('c', 'p')
        self.ok(self.close('p', 'lead and owner decided', '--close-reason', 'owner-decided'))
        self.assertEqual(self.milestones('p'), ['MERGED'])
        self.assertEqual(self.row('c')['state'], 'ready')

    def test_artifact_project_counts_as_no_repo(self):
        self.task('p', project='artp')
        self.ok(self.close('p'))
        self.assertEqual(self.milestones('p'), ['MERGED'])

    def test_abandoned_blocks_children_without_merged(self):
        self.task('p')
        self.task('c', state='waiting')
        self.task('other', state='waiting')
        self.dep('c', 'p')
        self.ok(self.close('p', 'not needed any more', '--close-reason', 'abandoned'))
        self.assertEqual(self.milestones('p'), [])
        c = self.row('c')
        self.assertEqual((c['state'], c['wait_for'], c['rev']), ('blocked', 'parent-closed:p:abandoned', 2))
        self.assertLessEqual(c['check_at'], self.row('p')['last_at'])  # due now: query 3 wakes coordinator
        self.assertIn('child-blocked-parent-closed', self.kinds('c'))
        self.assertEqual(self.kinds('p'), ['closed'])
        self.assertEqual(self.row('other')['state'], 'waiting')

    def test_met_dependency_is_not_cascaded(self):
        self.task('p')
        self.task('c', state='ready')
        self.dep('c', 'p')
        self.sql("INSERT INTO milestone VALUES ('p','MERGED','p-r1','x',1)")
        self.ok(self.close('p', 'not needed any more', '--close-reason', 'abandoned'))
        self.assertEqual(self.row('c')['state'], 'ready')

    def test_bad_enum_values_are_usage_errors(self):
        self.task('p')
        self.refused(self.close('p', 'reason text', '--close-reason', 'merged'), 2, 'usage_error')
        self.refused(self.close('p', 'reason text', '--cascade-children', 'drop'), 2, 'usage_error')
        self.assertEqual(self.row('p')['state'], 'ready')


class CloseGitRepo(Env):
    """AT-F2b (5), configured git repo: CLOSE_ANY_PROJECT enforced, cascade blocked / ready via unlink_parent()."""

    def setUp(self):
        super().setUp()
        self.task('p', project='gitp', term=TA)
        self.task('c', state='waiting')
        self.dep('c', 'p')

    def test_free_text_and_merged_elsewhere_refused(self):
        self.refused(self.close('p', 'finished long ago'), 4, 'validation_error', 'use merged')
        self.refused(self.close('p', 'done elsewhere', '--close-reason', 'merged-elsewhere'), 4, 'validation_error',
                     'use merged')
        self.assertEqual((self.row('p')['state'], self.kinds('p')), ('ready', []))

    def test_duplicate_cascades_blocked_by_default(self):
        self.ok(self.close('p', 'duplicate'))
        self.assertEqual(self.milestones('p'), [])
        self.assertEqual(self.row('p')['term'], None)
        self.assertEqual((self.row('c')['state'], self.row('c')['wait_for']), ('blocked', 'parent-closed:p:duplicate'))

    def test_owner_decided_on_git_repo_never_forges_merged(self):
        self.ok(self.close('p', 'owner says drop it', '--close-reason', 'owner-decided'))
        self.assertEqual(self.milestones('p'), [])
        self.assertEqual(self.row('c')['wait_for'], 'parent-closed:p:owner-decided')

    def test_superseded_cascade_ready_reuses_unlink(self):
        self.task('c2', state='waiting')
        self.task('sib')
        self.dep('c2', 'p')
        self.dep('c2', 'sib')  # unmet sibling: c2 must stay waiting
        self.task('c3', state='waiting')
        self.task('met')
        self.dep('c3', 'p')
        self.dep('c3', 'met')
        self.sql("INSERT INTO milestone VALUES ('met','MERGED','met-r1','x',1)")  # met sibling does not block
        self.ok(self.close('p', 'replaced by q', '--close-reason', 'superseded', '--cascade-children', 'ready'))
        self.assertEqual(self.milestones('p'), [])
        for key, state in (('c', 'ready'), ('c2', 'waiting'), ('c3', 'ready')):
            self.assertEqual(self.row(key)['state'], state, key)
            self.assertEqual(self.sql("SELECT count(*) FROM dep WHERE child=? AND parent='p'", (key,))[0][0], 0)
            self.assertEqual(self.kinds(key), ['unlinked'])

    def test_spec_approved(self):
        self.task('s', project='gitp', segment='spec')
        self.task('k1', state='waiting')
        self.task('k2', state='waiting')
        self.dep('k1', 's', 'SPEC-READY')
        self.dep('k2', 's', 'MERGED')
        r = self.close('s', 'review PASS', '--close-reason', 'spec-approved')
        self.refused(r, 4, 'child_dep_needs_mismatch')
        self.assertEqual((self.row('s')['state'], self.milestones('s')), ('ready', []))
        self.ok(self.close('s', 'review PASS', '--close-reason', 'spec-approved', '--cascade-children', 'blocked'))
        self.assertEqual(self.milestones('s'), ['PLAN-READY', 'SPEC-READY'])
        self.assertEqual(self.row('k1')['state'], 'ready')
        self.assertEqual(self.row('k2')['wait_for'], 'parent-closed:s:spec-approved')
        # without --cascade-children, spec-approved leaves other unmet children (e.g. DONE) waiting, never blocked
        self.task('s2', project='gitp', segment='spec')
        self.task('k3', state='waiting')
        self.dep('k3', 's2', 'DONE')
        self.ok(self.close('s2', 'review PASS', '--close-reason', 'spec-approved'))
        self.assertEqual((self.row('k3')['state'], self.row('k3')['wait_for']), ('waiting', None))
        # a non-spec parent cannot be spec-approved
        self.refused(self.close('p', 'review PASS', '--close-reason', 'spec-approved'), 4, 'validation_error')


class TaskClosed(Env):
    """tt-mv2-pr1b-followups: one task_closed refusal (exit 4) for close, unlink and dep set-needs."""

    def test_task_closed_everywhere(self):
        self.task('p')
        self.task('k', state='closed')
        self.dep('k', 'p')
        self.ok(self.close('p', 'duplicate'))
        self.refused(self.close('p', 'duplicate'), 4, 'task_closed', 'task already closed')
        self.refused(self.track('unlink', '--task', 'k', '--expect-rev', '1', '--parent', 'p', '--reason', 'gone now'),
                     4, 'task_closed', 'task already closed')
        self.refused(self.track('dep', 'set-needs', 'k', 'p', 'DONE', '--expect-rev', '1'), 4, 'task_closed',
                     'task already closed')
        self.refused(self.track('set-term', '--task', 'k', '--expect-rev', '1', '--term', TA), 4, 'task_closed')

    def test_unlink_uses_unmet(self):
        self.task('p')
        self.task('met')
        self.task('c', state='waiting')
        self.dep('c', 'p')
        self.dep('c', 'met')
        self.sql("INSERT INTO milestone VALUES ('met','MERGED','met-r1','x',1)")
        self.ok(self.track('unlink', '--task', 'c', '--expect-rev', '1', '--parent', 'p', '--reason', 'not needed'))
        self.assertEqual((self.row('c')['state'], self.row('c')['next_action']), ('ready', 'x'))  # non-parked: kept

    def test_ambiguous_needs_message_points_at_pr1d(self):
        self.task('p')
        self.task('c', state='waiting')
        self.dep('c', 'p')
        self.dep('c', 'p', 'DONE')
        r = self.track('dep', 'set-needs', 'c', 'p', 'MERGED', '--expect-rev', '1')
        self.refused(r, 4, 'dep_ambiguous', 'PR-1D migrate-drift')


class Nits(Env):
    """PR-1A nit 1 (merge_refs beats a structured local branch) and nit 4 (push_policy whitelist)."""

    def test_merge_refs_precedence_over_structured_local_branch(self):
        main = git(self.repo, 'rev-parse', 'HEAD')
        git(self.repo, 'checkout', '-q', '-b', 'side')
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'side')
        side = git(self.repo, 'rev-parse', 'HEAD')
        git(self.repo, 'checkout', '-q', 'main')
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'main only')
        only_main = git(self.repo, 'rev-parse', 'HEAD')
        repos = dict(p=dict(path=str(self.repo), target_kind='local', target_branch='main'))
        refs = dict(p='refs/heads/side')
        merge['verify_merge']('p', side[:12], repos, refs)
        merge['verify_merge']('p', main[:12], repos, refs)  # shared base is on side too
        with self.assertRaisesRegex(ValueError, 'not on configured merge ref'):
            merge['verify_merge']('p', only_main[:12], repos, refs)

    def test_push_policy_whitelist(self):
        def entry(policy):
            return dict(repositories=dict(p=dict(path='/x', target_kind='local', push_policy=policy)))
        for policy in (None, 'never', 'owner-gated'):
            self.assertEqual(paths['repository']('p', entry(policy))['push_policy'], policy)
        for policy in ('Never', 'always', ''):
            with self.assertRaises(ValueError, msg=policy):
                paths['repository']('p', entry(policy))


class Progress(Env):
    """AT-F3e-pre005 via bin/track: progress refusals carry {task,state,term,run_id,rev}; --handle; FX-1 receipt."""

    def prog(self, key, evidence, *extra, rev=None, request=None, **env):
        t = self.row(key)
        return self.track('progress', '--task', key, '--expect-rev', str(t['rev'] if rev is None else rev),
                          '--request', request or t['run_id'], '--evidence', evidence, *extra, **env)

    def detail_ok(self, payload, key):
        t = self.row(key)
        for field in ('state', 'term', 'run_id', 'rev'):
            self.assertEqual(payload['detail'][field], t[field], field)
        self.assertEqual(payload['detail']['task'], key)

    def test_handle_flag_implicit_start_once(self):
        self.task('t', term=TA)
        self.ok(self.prog('t', 'step-1', '--handle', TA))
        self.ok(self.prog('t', 'step-2', '--handle', TA))
        self.assertEqual(self.row('t')['state'], 'running')
        self.assertEqual(self.kinds('t').count('implicit-start'), 1)
        self.assertEqual(self.kinds('t').count('progress'), 2)

    def test_refusals_carry_state(self):
        self.task('t', term=TC)
        self.detail_ok(self.refused(self.prog('t', 'e1', '--handle', TB), 5, 'progress_term_mismatch'), 't')
        self.detail_ok(self.refused(self.prog('t', 'e1', rev=9, ORCA_TERMINAL_HANDLE=TC), 5,
                                    'task revision changed'), 't')
        self.detail_ok(self.refused(self.prog('t', 'e1', request='t-r9', ORCA_TERMINAL_HANDLE=TC), 4,
                                    'progress_run_mismatch'), 't')
        self.task('w', state='waiting')
        self.detail_ok(self.refused(self.prog('w', 'e1'), 4, 'run_not_active', 'progress does not match active run'), 'w')
        self.assertEqual((self.row('t')['state'], self.kinds('t')), ('ready', []))

    def test_progress_cross_task_evidence_refused_same_task_idempotent(self):
        """C-OQ-1 A: progress evidence is idempotent per (task, run); reuse on another task or run is refused."""
        self.task('a', state='running', term=TA)
        self.task('b', state='running', term=TB)
        self.ok(self.prog('a', 'start'))
        self.ok(self.prog('a', 'start'))  # same task, same run: idempotent exit 0, no second event
        self.assertEqual(self.kinds('a').count('progress'), 1)
        rev_b = self.row('b')['rev']
        p = self.refused(self.prog('b', 'start'), 4, 'receipt_reused')
        self.detail_ok(p, 'b')
        self.assertEqual((p['detail']['holder_task'], p['detail']['holder_run']), ('a', 'a-r1'))
        self.assertEqual((self.row('b')['rev'], self.kinds('b')), (rev_b, []))
        self.sql("UPDATE task SET run_id='a-r2' WHERE id='a'")  # same task, later run
        p = self.refused(self.prog('a', 'start'), 4, 'receipt_reused')
        self.assertEqual((p['detail']['holder_task'], p['detail']['holder_run']), ('a', 'a-r1'))
        self.task('c', term=TC)  # implicit start must roll back with the refusal
        self.refused(self.prog('c', 'start', '--handle', TC), 4, 'receipt_reused')
        self.assertEqual((self.row('c')['state'], self.kinds('c')), ('ready', []))

    def test_ready_with_unmet_dependency_is_not_started(self):
        self.task('p')
        self.task('t', term=TA)
        self.dep('t', 'p')
        self.refused(self.prog('t', 'e1', '--handle', TA), 4, 'run_not_active')
        self.assertEqual(self.row('t')['state'], 'ready')

    def test_set_term_on_ready_sets_baseline(self):
        self.task('t')
        self.ok(self.track('set-term', '--task', 't', '--expect-rev', '1', '--term', TA))
        self.assertGreater(self.row('t')['baseline'], 1000)

    def dispatch(self, key, request):
        self.task(key)
        self.ok(self.track('dispatch', '--task', key, '--expect-rev', '1', '--request', request))
        self.assertEqual(self.row(key)['state'], 'claiming')
        return 2  # coordinator rev after dispatch

    def receipt(self, key, rev, request, term, session='sess-1'):
        return self.track('receipt', '--task', key, '--expect-rev', str(rev), '--request', request, '--term', term,
                          '--session', session)

    def test_fx1_with_handle_then_receipt(self):
        rev = self.dispatch('f', 'f-r2')
        self.ok(self.prog('f', 'start', ORCA_TERMINAL_HANDLE=TE))
        f = self.row('f')
        self.assertEqual((f['state'], f['term']), ('running', TE))
        self.assertEqual(self.kinds('f').count('implicit-receipt'), 1)
        out = self.ok(self.receipt('f', rev, 'f-r2', TE, 'sess-x'))
        self.assertTrue(out['implicit_receipt'])
        self.assertEqual(self.row('f')['session'], core['digest']('sess-x'))
        self.assertEqual(self.row('f')['state'], 'running')
        self.assertTrue(self.ok(self.receipt('f', rev, 'f-r2', TE, 'sess-x'))['implicit_receipt'])  # idempotent

    def test_fx1_without_handle_then_receipt_binds_term(self):
        rev = self.dispatch('g', 'g-r2')
        self.ok(self.prog('g', 'start'))
        self.assertEqual((self.row('g')['state'], self.row('g')['term']), ('running', None))
        self.assertIn('implicit-receipt', self.kinds('g'))
        self.assertTrue(self.ok(self.receipt('g', rev, 'g-r2', TD))['implicit_receipt'])
        self.assertEqual(self.row('g')['term'], TD)

    def test_fx1_receipt_with_other_handle_refused(self):
        rev = self.dispatch('h', 'h-r2')
        self.ok(self.prog('h', 'start', ORCA_TERMINAL_HANDLE=TE))
        before = self.row('h')
        self.detail_ok(self.refused(self.receipt('h', rev, 'h-r2', TD), 5, 'progress_term_mismatch'), 'h')
        self.assertEqual(self.row('h'), before)

    def test_fx1_claiming_with_bound_term_and_other_handle_refused(self):
        self.dispatch('j', 'j-r2')
        self.sql("UPDATE task SET term=? WHERE id='j'", (TA,))
        self.refused(self.prog('j', 'start', ORCA_TERMINAL_HANDLE=TB), 5, 'progress_term_mismatch')
        self.refused(self.prog('j', 'start'), 5, 'progress_term_mismatch')
        self.assertEqual(self.row('j')['state'], 'claiming')

    def test_fx1_term_in_use(self):
        self.task('busy', state='running', term=TE)
        self.dispatch('k', 'k-r2')
        p = self.refused(self.prog('k', 'start', ORCA_TERMINAL_HANDLE=TE), 5, 'term_in_use')
        self.assertEqual(p['detail']['holder']['task'], 'busy')
        self.assertEqual(p['detail']['holder'], dict(task='busy', state='running', term=TE, run_id='busy-r1'))
        self.assertEqual(self.row('k')['state'], 'claiming')

    def test_fx1_receipt_replay_never_overwrites_session(self):
        rev = self.dispatch('n', 'n-r2')
        self.ok(self.prog('n', 'start', ORCA_TERMINAL_HANDLE=TE))
        self.ok(self.receipt('n', rev, 'n-r2', TE, 'sess-1'))
        before = self.row('n')
        self.assertEqual(before['session'], core['digest']('sess-1'))
        # fix1 nit 2: bind only while empty. tt-receipt-session-silent-noop: a different session is refused
        # (exit 5), not kept silently with exit 0; the bound session still is never overwritten.
        self.refused(self.receipt('n', 99, 'n-r2', TE, 'sess-other'), 5, 'receipt_session_mismatch')
        self.assertEqual(self.row('n'), before)
        out = self.ok(self.receipt('n', 99, 'n-r2', TE, 'sess-1'))
        self.assertTrue(out['implicit_receipt'])
        self.assertEqual(self.row('n'), before)

    def test_plain_receipt_unchanged(self):
        rev = self.dispatch('m', 'm-r2')
        self.assertIsNone(self.ok(self.receipt('m', rev, 'm-r2', TD)))
        self.assertEqual((self.row('m')['state'], self.row('m')['term']), ('running', TD))


class Fix1(Env):
    """PR-1C fix1: unlink recovers a blocked:parent-closed child (must-fix 1); the cascade only moves waiting children
    (active ones get a parent-closed-while-active event, blocked/decision ones are left alone); env handle checked."""

    def test_unlink_recovers_parent_closed_child(self):
        self.task('p')
        self.task('c', state='waiting')
        self.dep('c', 'p')
        self.ok(self.close('p', 'not needed any more', '--close-reason', 'abandoned'))
        c = self.row('c')
        self.assertEqual(c['state'], 'blocked')
        self.assertEqual(c['next_action'], '待核對：前置已關閉（unlink 或 close）')  # fix2 nit 1: no requeue pre-005
        self.assertNotIn('requeue', c['next_action'])
        self.ok(self.track('unlink', '--task', 'c', '--expect-rev', str(self.row('c')['rev']), '--parent', 'p',
                           '--reason', 'parent dropped'))
        c = self.row('c')
        self.assertEqual((c['state'], c['wait_for'], c['next_action']), ('ready', None, '前置已解除，可開工'))

    def test_unlink_keeps_other_blocked_children(self):
        self.task('p')
        self.task('sib')
        self.task('c2', state='waiting')
        self.dep('c2', 'p')
        self.dep('c2', 'sib')
        self.task('c1', state='blocked')
        self.sql("UPDATE task SET wait_for='parent-closed:q:abandoned' WHERE id='c1'")
        self.dep('c1', 'p')
        self.ok(self.close('p', 'not needed any more', '--close-reason', 'abandoned'))
        for key in ('c2', 'c1'):
            self.ok(self.track('unlink', '--task', key, '--expect-rev', str(self.row(key)['rev']), '--parent', 'p',
                               '--reason', 'parent dropped'))
        # fix2 Q5: parked by p with an unmet sibling left -> back to waiting on the normal dependency path
        c2 = self.row('c2')
        self.assertEqual((c2['state'], c2['wait_for'], c2['next_action']), ('waiting', 'dependency', '等待其他前置完成'))
        # parked by another parent: untouched
        self.assertEqual((self.row('c1')['state'], self.row('c1')['wait_for']), ('blocked', 'parent-closed:q:abandoned'))
        self.ok(self.close('sib'))  # sib's MERGED milestone now unlocks c2 through the existing waiting path
        self.assertEqual((self.row('c2')['state'], self.row('c2')['wait_for']), ('ready', None))

    def test_active_children_keep_their_run(self):
        self.task('p')
        for key, state, term in (('r', 'running', TA), ('k', 'claiming', TB), ('s', 'saved', TC)):
            self.task(key, state=state, term=term)
            self.dep(key, 'p')
        before = {key: self.row(key) for key in 'rks'}
        self.ok(self.close('p', 'not needed any more', '--close-reason', 'abandoned'))
        for key in 'rks':
            self.assertEqual(self.row(key), before[key], key)
            self.assertEqual(self.sql("SELECT source,kind,evidence_ref FROM event WHERE task_id=?", (key,)),
                             [('dep', 'parent-closed-while-active', 'parent-closed:p:abandoned')], key)
        # --cascade-children ready leaves an active child (and its dep row) alone too
        self.task('p2')
        self.task('r2', state='running', term=TD)
        self.dep('r2', 'p2')
        before = self.row('r2')
        self.ok(self.close('p2', 'replaced by q', '--close-reason', 'superseded', '--cascade-children', 'ready'))
        self.assertEqual(self.row('r2'), before)
        self.assertEqual(self.sql("SELECT count(*) FROM dep WHERE child='r2'")[0][0], 1)
        self.assertEqual(self.kinds('r2'), ['parent-closed-while-active'])

    def test_blocked_and_decision_children_not_moved(self):
        self.task('p')
        self.task('b', state='blocked')
        self.sql("UPDATE task SET wait_for='card:x' WHERE id='b'")
        self.task('d', state='decision')
        self.dep('b', 'p')
        self.dep('d', 'p')
        before = {key: self.row(key) for key in 'bd'}
        self.ok(self.close('p', 'not needed any more', '--close-reason', 'abandoned'))
        for key in 'bd':
            self.assertEqual(self.row(key), before[key], key)
            self.assertEqual(self.kinds(key), [], key)

    def test_env_handle_is_format_checked(self):
        self.task('t', term=TA)
        flag = self.track('progress', '--task', 't', '--expect-rev', '1', '--request', 't-r1', '--evidence', 'e1',
                          '--handle', 'garbage handle!')
        env = self.track('progress', '--task', 't', '--expect-rev', '1', '--request', 't-r1', '--evidence', 'e1',
                         ORCA_TERMINAL_HANDLE='garbage handle!')
        self.assertEqual(self.refused(env, 2, 'usage_error'), self.refused(flag, 2, 'usage_error'))
        self.assertEqual((self.row('t')['state'], self.row('t')['term'], self.kinds('t')), ('ready', TA, []))


class Helper(Env):
    """AT-F3e-pre005 (1)-(4) through a temp copy of the tt-helpers.sh candidate (n-8, n-9)."""

    def setUp(self):
        super().setUp()
        self.assertTrue(HELPER.is_file(), HELPER)
        text = HELPER.read_text()
        self.assertIn('TT_BIN', text)
        self.assertNotIn('cd /', text)
        self.helper = self.root/'tt-helpers.sh'
        shutil.copyfile(HELPER, self.helper)
        self.track_bin = str(BIN/'track')

    def sh(self, *args, handle=None):
        extra = dict(TT_BIN=self.track_bin)
        if handle:
            extra['ORCA_TERMINAL_HANDLE'] = handle
        return subprocess.run(['/bin/bash', str(self.helper), *args], capture_output=True, text=True,
                              env=self.env(**extra), cwd=str(self.root))

    def set_term(self, key, term):
        return self.ok(self.track('set-term', '--task', key, '--expect-rev', str(self.row(key)['rev']), '--term', term))

    def test_1_implicit_start_direct_and_lookup_failure(self):
        self.task('t')
        self.set_term('t', TA)
        self.ok(self.sh('prog', 't', 'step-1', handle=TA))
        self.ok(self.sh('prog', 't', 'step-2', handle=TA))
        self.assertEqual(self.row('t')['state'], 'running')
        self.assertEqual(self.kinds('t').count('implicit-start'), 1)
        # n-6: pre-005 direct path (driver lead, term NULL) untouched, even when the caller has a handle
        self.task('d', driver='lead')
        self.ok(self.sh('prog', 'd', 'direct-1', handle=TB))
        d = self.row('d')
        self.assertEqual((d['state'], d['term']), ('ready', None))
        self.assertIn('progress', self.kinds('d'))
        r = self.sh('prog', 'nope', 'x')
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(r.stdout, '')
        payload = json.loads(r.stderr.strip().splitlines()[-1])
        self.assertEqual(payload['error'], 'helper_lookup_failed')
        self.assertEqual(payload['detail']['task'], 'nope')
        self.assertNotIn('Traceback', r.stderr)
        self.assertEqual(self.sh('rev', 't').stdout.strip(), str(self.row('t')['rev']))
        # n-9: nothing written outside the temp state root
        self.assertFalse((Path.home()/'.local/state/tt').exists())

    def test_2_mismatch_and_missing_handle(self):
        self.task('t2')
        self.set_term('t2', TC)
        for handle in (TB, None):
            r = self.sh('prog', 't2', 'step-1', handle=handle)
            p = self.refused(r, 5, 'progress_term_mismatch')
            self.assertEqual({k: p['detail'][k] for k in ('task', 'state', 'term', 'run_id', 'rev')},
                             dict(task='t2', state='ready', term=TC, run_id='t2-r1', rev=2))

    def test_3_term_in_use(self):
        self.task('t')
        self.task('t3_b')
        self.set_term('t', TA)
        self.set_term('t3_b', TA)  # (b) pre-bound while t is still ready
        self.ok(self.sh('prog', 't', 'step-1', handle=TA))
        self.task('t3_a')
        p = self.refused(self.track('set-term', '--task', 't3_a', '--expect-rev', '1', '--term', TA), 5, 'term_in_use')
        self.assertEqual(p['detail']['holder']['task'], 't')
        self.assertEqual(p['detail']['holder'], dict(task='t', state='running', term=TA, run_id='t-r1'))
        self.task('t3_rebind', state='running', term=TD)
        p = self.refused(self.track('set-term', '--task', 't3_rebind', '--expect-rev', '1', '--term', TA), 5,
                         'term_in_use')
        self.assertEqual((p['detail']['holder']['task'], p['detail']['term']), ('t', TD))
        self.assertEqual((p['detail']['holder']['state'], p['detail']['holder']['term']), ('running', TA))
        p = self.refused(self.sh('prog', 't3_b', 'step-1', handle=TA), 5, 'term_in_use')
        self.assertEqual((p['detail']['holder']['task'], p['detail']['state']), ('t', 'ready'))
        self.assertEqual((p['detail']['holder']['state'], p['detail']['holder']['term']), ('running', TA))
        self.assertEqual((self.row('t3_a')['term'], self.row('t3_rebind')['term']), (None, TD))

    def test_4_dispatch_prog_receipt(self):
        for key, handle in (('f1', TE), ('f2', None)):
            self.task(key)
            self.ok(self.track('dispatch', '--task', key, '--expect-rev', '1', '--request', key+'-r2'))
            self.ok(self.sh('prog', key, key+'-start', handle=handle))  # C-OQ-1 A: evidence is per (task, run)
            self.assertEqual(self.row(key)['state'], 'running')
            self.assertEqual(self.kinds(key).count('implicit-receipt'), 1)
        out = self.ok(self.track('receipt', '--task', 'f1', '--expect-rev', '2', '--request', 'f1-r2', '--term', TE,
                                 '--session', 's1'))
        self.assertTrue(out['implicit_receipt'])
        out = self.ok(self.track('receipt', '--task', 'f2', '--expect-rev', '2', '--request', 'f2-r2', '--term', TB,
                                 '--session', 's2'))
        self.assertEqual((out['implicit_receipt'], self.row('f2')['term']), (True, TB))
        self.refused(self.track('receipt', '--task', 'f1', '--expect-rev', '2', '--request', 'f1-r2', '--term', TD,
                                '--session', 's1'), 5, 'progress_term_mismatch')


class Companion(Env):
    """PR-M1 (spec tt-one-term-multi-task §3.1, §5): the pre-005 companion SOP. Main task A is bound to the
    terminal; at most one companion B stays term=NULL, paused, next_action 'companion-of:<A> ...'. Verifies that
    existing behaviour supports it: claim skips B, B's own-prefix progress lands, and one squash closes both."""

    def companion_count(self, main):
        return self.sql("SELECT count(*) FROM task WHERE paused=1 AND next_action LIKE ? AND state!='closed'",
                        ('companion-of:'+main+' %',))[0][0]

    def claimed(self):
        out = self.ok(self.track('claim'))
        return {item.get('task_id') or item.get('task') or item.get('id') for item in out or []}

    def test_pre005_companion_shared_receipt_sop(self):
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'one PR for a and b')
        sha = git(self.repo, 'rev-parse', 'HEAD')
        self.task('a', project='gitp')
        self.task('b', project='gitp', driver='lead')  # track add default: driver == paths.driver
        self.task('c', project='gitp', driver='lead')
        # A: the normal launch order, dispatch -> receipt --term -> progress with the A- prefix
        self.ok(self.track('dispatch', '--task', 'a', '--expect-rev', '1', '--request', 'a-r2'))
        self.ok(self.track('receipt', '--task', 'a', '--expect-rev', '2', '--request', 'a-r2', '--term', TA,
                           '--session', 'sess-a'))
        self.ok(self.track('progress', '--task', 'a', '--expect-rev', '3', '--request', 'a-r2',
                           '--evidence', 'a-start', '--handle', TA))
        # B: no dispatch/receipt/set-term; the cap is checked first, then pause + set-next companion-of:a
        self.assertEqual(self.companion_count('a'), 0)
        self.ok(self.track('pause', 'b'))
        self.ok(self.track('set-next', '--task', 'b', '--expect-rev', str(self.row('b')['rev']),
                           '--text', 'companion-of:a 同 PR 隨 a 執行於 '+TA))
        self.assertEqual(self.companion_count('a'), 1)  # a second companion of a is now refused by the SOP
        self.assertEqual(self.companion_count('a-fix1'), 0)  # trivially true (b is companion-of:a); the reverse case is an open nit
        claimed = self.claimed()
        self.assertNotIn('b', claimed)
        self.assertIn('c', claimed)  # the claim itself works: only the paused companion is skipped
        # B writes progress through the pre-005 direct path from the same terminal, with its own prefix
        self.ok(self.track('progress', '--task', 'b', '--expect-rev', str(self.row('b')['rev']), '--request', 'b-r1',
                           '--evidence', 'b-start', '--handle', TA))
        b = self.row('b')
        self.assertEqual((b['state'], b['term'], b['paused']), ('ready', None, 1))
        self.assertEqual(self.kinds('b').count('progress'), 1)
        self.assertEqual(self.kinds('a').count('progress'), 1)
        self.assertEqual((self.row('a')['state'], self.row('a')['term']), ('running', TA))
        # one squash commit closes A plainly and B with --shared-receipt
        self.ok(self.track('merged', '--task', 'a', '--expect-rev', str(self.row('a')['rev']), '--scope', 'a-r2',
                           '--branch', 'main', '--evidence', sha, '--reason', 'a and b in one PR'))
        self.ok(self.track('merged', '--task', 'b', '--expect-rev', str(self.row('b')['rev']), '--scope', 'b-r1',
                           '--branch', 'main', '--evidence', sha, '--shared-receipt', '--reason', '同 PR 隨 a 合併'))
        self.assertEqual((self.row('a')['state'], self.row('b')['state']), ('closed', 'closed'))
        self.assertEqual((self.milestones('a'), self.milestones('b')), (['MERGED'], ['MERGED']))
        self.assertEqual(self.companion_count('a'), 0)  # closed companions no longer count
        # merge_holder still refuses a third item reusing the sha without the flag. The short sha matters:
        # with the full sha the event PK (source, event_key) would refuse C even without merge_holder, so
        # only a prefix reaches merge_holder's prefix match.
        rev = self.row('c')['rev']
        r = self.track('merged', '--task', 'c', '--expect-rev', str(rev), '--scope', 'c-r1', '--branch', 'main',
                       '--evidence', sha[:12])
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('receipt already used', r.stderr)
        self.assertNotIn('Traceback', r.stderr)
        self.assertEqual((self.row('c')['state'], self.row('c')['rev']), ('ready', rev))


class ParkedSkip(Env):
    """tt-cascade-second-parent-skip-event: closing a second parent q of a child already parked by p
    (blocked, wait_for parent-closed:p:*) records parent-closed-while-parked and touches nothing else."""

    def park(self):
        self.task('p')
        self.task('q')
        self.task('c', state='waiting')
        self.dep('c', 'p')
        self.dep('c', 'q')
        self.ok(self.close('p', 'not needed any more', '--close-reason', 'abandoned'))
        self.assertEqual((self.row('c')['state'], self.row('c')['wait_for']), ('blocked', 'parent-closed:p:abandoned'))
        return self.row('c')

    def test_second_parent_close_records_parked_event(self):
        before = self.park()
        self.ok(self.close('q', 'replaced by r', '--close-reason', 'superseded'))
        self.assertEqual(self.row('c'), before)  # row untouched: same rev, wait_for, check_at -> no new wake
        self.assertEqual(self.sql("SELECT source,kind,run_id,evidence_ref FROM event WHERE task_id='c' ORDER BY rowid"),
                         [('dep', 'child-blocked-parent-closed', 'c-r1', 'parent-closed:p:abandoned'),
                          ('dep', 'parent-closed-while-parked', 'c-r1',
                           'parent-closed:q:superseded parked-by parent-closed:p:abandoned')])

    def test_cascade_ready_also_records_and_keeps_dep(self):
        before = self.park()
        self.ok(self.close('q', 'replaced by r', '--close-reason', 'superseded', '--cascade-children', 'ready'))
        self.assertEqual(self.row('c'), before)
        self.assertEqual(self.kinds('c'), ['child-blocked-parent-closed', 'parent-closed-while-parked'])
        self.assertEqual(self.sql("SELECT parent FROM dep WHERE child='c' ORDER BY parent"), [('p',), ('q',)])

    def test_free_text_reason_never_reaches_evidence(self):
        self.park()
        self.ok(self.close('q', 'free text that must stay out: 42 apples', '--close-reason', 'abandoned'))
        evidence = self.sql("SELECT evidence_ref FROM event WHERE task_id='c' AND kind='parent-closed-while-parked'")
        self.assertEqual(evidence, [('parent-closed:q:abandoned parked-by parent-closed:p:abandoned',)])

    def test_merged_close_of_second_parent_records_nothing(self):
        before = self.park()
        self.ok(self.close('q'))  # no-repo legacy close = merged-elsewhere: MERGED milestone, cascade skipped
        self.assertEqual(self.row('c'), before)
        self.assertEqual(self.kinds('c'), ['child-blocked-parent-closed'])

    def test_unexpected_parked_wait_for_is_not_echoed(self):
        self.task('q')
        self.task('c', state='blocked')
        self.sql("UPDATE task SET wait_for='parent-closed:p:token=abc123' WHERE id='c'")  # not written by close_task
        self.dep('c', 'q')
        self.ok(self.close('q', 'replaced by r', '--close-reason', 'superseded'))
        evidence = self.sql("SELECT evidence_ref FROM event WHERE task_id='c'")
        self.assertEqual(evidence, [('parent-closed:q:superseded parked-by parent-closed:?',)])


if __name__ == '__main__':
    unittest.main()
