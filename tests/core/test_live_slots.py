"""`track slots` (PR-S1): live Orca slot count and dispatch candidates; sandbox DB and fake-orca only."""
import hashlib
import importlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest
from ttenv import BIN, load  # noqa: E402,F401

core = load('track')
FAKE_ORCA = Path(__file__).resolve().parent/'fixtures'/'fake-orca'
HOST = 'host-local'
FREE_TEXT = ('SECRET-TITLE', 'SECRET-MESSAGE', 'SECRET-PREVIEW')


class Base(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.db_path = self.root/'tasks.sqlite3'
        core['connect'](self.db_path).close()
        self.profile = self.root/'profile.json'
        self.write_profile({})
        self.state = self.root/'state'
        self.fixture = self.root/'orca.json'
        self.orca_log = self.root/'orca-calls.jsonl'
        self.agents, self.terminals, self.extra = [], [], {}
        self.n = 0

    def write_profile(self, data):
        self.profile.write_text(json.dumps(data))
        self.profile.chmod(0o600)

    # ---- tt rows
    def add(self, key, state='ready', term=None, **cols):
        cols = dict(dict(project='p1', segment=None, priority=2, sort_key=0.0, paused=0, wait_for=None,
                         runner='unknown'), **cols)
        db = sqlite3.connect(self.db_path)
        with db:
            db.execute("""INSERT INTO task(id,project,title,state,driver,term,run_id,next_action,last_action,last_at,check_at,
                segment,priority,sort_key,paused,wait_for,runner) VALUES (?,?,?,?,'dispatcher',?,?,'x','fixture',100,100,
                ?,?,?,?,?,?)""", (key, cols['project'], 'SECRET-TITLE '+key, state, term, key+'-r1', cols['segment'],
                                  cols['priority'], cols['sort_key'], cols['paused'], cols['wait_for'], cols['runner']))
        db.close()

    def sql(self, text, args=()):
        db = sqlite3.connect(self.db_path)
        with db:
            db.execute(text, args)
        db.close()

    # ---- Orca rows (real envelope shape, free text filled so leaks would show)
    def session(self, state='working', handle=None, join='tableaf', kind='terminal', host=HOST, agent='claude'):
        """One agent; join 'tableaf' / 'recorded' bind it to a new terminal, 'unmatched' leaves it without one."""
        self.n += 1
        handle = handle or 'term_%02d' % self.n
        pane = 'pane-%02d' % self.n
        if kind == 'terminal' and join != 'unmatched':
            term = dict(handle=handle, ptyId='pty', incarnationId='inc', orphaned=False, worktreeId='w', worktreePath='/w',
                        branch='b', tabId='tab%02d' % self.n, leafId='leaf%02d' % self.n, title='SECRET-TITLE',
                        connected=True, writable=True, lastOutputAt=1, preview='SECRET-PREVIEW', executionHostId='local')
            if join == 'recorded':
                term['recordedPaneKey'] = pane
            else:
                pane = term['tabId']+':'+term['leafId']
            self.terminals.append(term)
        self.agents.append(dict(orcaSessionId='sess-%02d' % self.n, kind=kind, agent=agent, state=state, worktreeId='w',
                                workspace='ws', repo='r', hostId=host, paneKey=pane, title='SECRET-TITLE',
                                lastAssistantMessage='SECRET-MESSAGE', updatedAt=1765440000))
        return handle

    def slots(self, *args, env=None, umask=None):
        self.fixture.write_text(json.dumps(dict(dict(agents=self.agents, terminals=self.terminals, host_ids=[HOST]),
                                                **self.extra)))
        base = {k: v for k, v in os.environ.items() if k not in ('ORCA_TERMINAL_HANDLE', 'ORCA_BIN')}
        full = dict(base, GG_TRACKING_PROFILE=str(self.profile), GG_TRACKING_STATE_ROOT=str(self.state),
                    TT_ORCA_BIN=str(FAKE_ORCA), FAKE_ORCA_FIXTURE=str(self.fixture), FAKE_ORCA_LOG=str(self.orca_log),
                    TT_ORCA_TIMEOUT='5')
        full.update(env or {})
        extra = dict(umask=umask) if umask is not None else {}
        return subprocess.run([str(BIN/'track'), '--db', str(self.db_path), 'slots', *args],
                              capture_output=True, text=True, env=full, **extra)

    def ok(self, *args, **kw):
        result = self.slots(*args, **kw)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, '')
        return json.loads(result.stdout)

    def refused(self, result, status, code):
        self.assertEqual(result.returncode, status, result.stderr)
        self.assertEqual(result.stdout, '')
        error = json.loads(result.stderr.strip().splitlines()[-1])
        self.assertEqual(error['error'], code)
        self.assertNotIn('Traceback', result.stderr)
        return error


class Counting(Base):
    def test_counts_only_working_and_runner_active(self):
        self.add('d-work', 'running', self.session('working'))
        self.add('d-done', 'running', self.session('done'))  # DEV-DONE idle
        self.add('d-wait', 'running', self.session('waiting'))  # waiting for a human
        self.add('d-bg', 'saved', self.session('done'), runner='active')  # background command still running
        out = self.ok()
        self.assertEqual(out['schema'], 'tt.slots.v1')
        dev = out['roles']['dev']
        self.assertEqual(dev['used'], 2)
        self.assertEqual({s['task']: s['reason'] for s in dev['sessions']},
                         {'d-work': 'orca_working', 'd-bg': 'runner_active'})
        self.assertEqual({r['task']: r['orca_state'] for r in out['tt_active_not_working']},
                         {'d-done': 'done', 'd-wait': 'waiting'})
        self.assertEqual(out['global']['used'], 2)
        self.assertEqual((out['orca']['agents'], out['orca']['working'], out['orca']['source']), (4, 1, 'live'))

    def test_orca_working_on_review_task_counts_with_mismatch(self):
        self.add('d-handed-over', 'review', self.session('working'))
        session, = self.ok()['roles']['dev']['sessions']
        self.assertEqual((session['task'], session['tt_state'], session['tt_state_mismatch']),
                         ('d-handed-over', 'review', True))

    def test_join_paneKey_recorded_and_tableaf(self):
        self.add('d-rec', 'running', self.session(join='recorded'))
        self.add('d-leaf', 'running', self.session(join='tableaf'))
        self.session(join='unmatched')  # working terminal agent with no live terminal
        self.session(kind='chat', join='unmatched')
        self.session(host='host-remote')  # other host: not counted
        self.extra['omitted_host_ids'] = ['host-paired']
        out = self.ok()
        self.assertEqual(sorted(s['task'] for s in out['roles']['dev']['sessions']), ['d-leaf', 'd-rec'])
        other = out['other']
        self.assertEqual(other['used'], 2)
        self.assertEqual(sorted((s['bucket'], s['kind'], s['handle'], s.get('join')) for s in other['sessions']),
                         [('unbound', 'chat', None, 'unmatched'), ('unbound', 'terminal', None, 'unmatched')])
        self.assertEqual(out['global']['used'], 4)
        self.assertEqual(out['orca']['omitted_hosts'], ['host-paired'])

    def test_duplicate_handles_count_once(self):
        handle = self.session('working')
        self.agents.append(dict(self.agents[-1], orcaSessionId='sess-dup', state='done'))
        self.add('d-1', 'running', handle)
        both = self.session('working')
        self.add('d-2', 'saved', both, runner='active')
        out = self.ok()
        self.assertEqual(sorted((s['task'], s['reason']) for s in out['roles']['dev']['sessions']),
                         [('d-1', 'orca_working'), ('d-2', 'orca_working')])
        self.assertEqual((out['global']['used'], out['tt_active_not_working']), (2, []))

    def test_unmatched_agents_without_session_id_stay_apart(self):
        for _ in range(2):
            self.session(kind='chat', join='unmatched')
            del self.agents[-1]['orcaSessionId']
        self.add('old', 'closed', self.session())  # only a closed row on this handle: unbound
        out = self.ok()
        self.assertEqual((out['other']['used'], out['global']['used']), (3, 3))
        self.assertEqual([s['bucket'] for s in out['other']['sessions']], ['unbound'] * 3)

    def test_self_and_ignored_handles_excluded(self):
        me = self.session()
        ignored = self.session()
        self.add('d-1', 'running', self.session())
        self.write_profile(dict(mechanism_v2=dict(slots=dict(ignore_handles=[ignored]))))
        out = self.ok(env=dict(ORCA_TERMINAL_HANDLE=me))
        self.assertEqual(out['global']['used'], 1)
        self.assertEqual(out['other']['used'], 0)
        self.assertEqual(sorted((e['handle'], e['why']) for e in out['excluded']),
                         sorted([(me, 'self'), (ignored, 'ignored')]))

    def test_role_inference(self):
        self.add('s-seg', 'running', self.session(), segment='spec')
        self.add('foo-plan', 'running', self.session())
        self.add('bar-spec-v2', 'running', self.session())
        self.add('modelled', 'running', self.session())
        self.sql("""INSERT INTO task_model VALUES ('modelled','spec','agy','m','high','cli',NULL,'v1',1)""")
        self.add('x-review-1', 'running', self.session())
        self.add('foo-review-minors-later', 'running', self.session())
        self.add('pack', 'running', self.session(), segment='ship')
        shared = self.session()
        self.add('main-task', 'running', shared)
        self.add('companion', 'ready', None, paused=1)
        self.add('old-run', 'review', shared)  # a reviewed earlier task on the same term: still 1 session
        out = self.ok()
        roles = {r: sorted(s['task'] for s in out['roles'][r]['sessions']) for r in ('dev', 'spec', 'review')}
        self.assertEqual(roles, dict(dev=['foo-review-minors-later', 'main-task'],
                                     spec=['bar-spec-v2', 'foo-plan', 'modelled', 's-seg'], review=['x-review-1']))
        ship, = out['other']['sessions']
        self.assertEqual((ship['bucket'], ship['task']), ('ship', 'pack'))
        self.assertEqual(out['global']['used'], 8)
        self.assertNotIn('companion', [r['task'] for r in out['roles']['dev']['ready']])


class Formula(Base):
    def busy(self, prefix, count, **cols):
        for i in range(count):
            self.add('%s-%d' % (prefix, i), 'running', self.session(), **cols)

    def test_reserve_formula_and_joint_pick(self):
        # spec §2.3 worked example: dev 4, spec 2, review 0, unbound 2.
        self.busy('dev', 4)
        self.busy('sp', 2, segment='spec')
        self.session(kind='chat', join='unmatched')
        self.session(join='unmatched')
        self.add('next-dev', segment='dev')
        self.add('next-spec', segment='spec')
        self.add('feat-review-1')
        self.add('needs-review', 'review')
        out = self.ok()
        g, roles = out['global'], out['roles']
        self.assertEqual((g['used'], g['reserved_for_review'], g['free'], g['free_non_review']), (8, 4, 4, 0))
        self.assertEqual((roles['spec']['free'], roles['spec']['limit']), (0, 'global_max'))
        self.assertEqual((roles['dev']['free'], roles['dev']['limit']), (0, 'pool'))
        self.assertEqual((roles['review']['free'], roles['review']['limit']), (4, None))
        review = {r['task']: (r['kind'], r['pick']) for r in roles['review']['ready']}
        self.assertEqual(review, {'feat-review-1': ('ready', True), 'needs-review': ('awaiting_review', False)})
        self.assertFalse(any(r['pick'] for role in ('dev', 'spec') for r in roles[role]['ready']))

    def test_full_at_eight_plus_four(self):
        self.busy('dev', 4)
        self.busy('sp', 3, segment='spec')
        self.busy('pack', 1, segment='ship')
        for i in range(4):
            self.add('t%d-review-1' % i, 'running', self.session())
        self.add('feat-review-2')
        out = self.ok()
        self.assertEqual(out['global']['used'], 12)
        self.assertEqual([out['roles'][r]['free'] for r in ('dev', 'spec', 'review')], [0, 0, 0])
        self.assertEqual(out['roles']['review']['limit'], 'pool')
        self.assertFalse(out['roles']['review']['ready'][0]['pick'])

    def test_joint_pick_shares_non_review_space(self):
        # spec §2.3 counter-example: dev 1, unbound 5 -> free_non_review 2; dev and spec each "free 2" alone.
        self.busy('dev', 1)
        for _ in range(5):
            self.session(kind='chat', join='unmatched')
        self.add('a-dev', priority=1)
        self.add('b-spec', priority=1, sort_key=1.0, segment='spec')
        self.add('c-dev', priority=2)
        self.add('d-spec', priority=2, segment='spec')
        self.add('waiting-review', 'review')
        out = self.ok()
        self.assertEqual(out['global']['free_non_review'], 2)
        picks = sorted(r['task'] for role in ('dev', 'spec') for r in out['roles'][role]['ready'] if r['pick'])
        self.assertEqual(picks, ['a-dev', 'b-spec'])
        self.assertFalse(any(r['pick'] for r in out['roles']['review']['ready']))
        self.assertEqual(out['roles']['review']['ready'][0]['kind'], 'awaiting_review')

    def test_review_tasks_waiting_never_hide_a_pickable_review(self):
        for i in range(4):
            self.add('t%d' % i, 'review', priority=1)
        self.add('x-review-1', priority=2)
        review = self.ok()['roles']['review']
        self.assertEqual((review['ready'][0]['task'], review['ready'][0]['pick']), ('x-review-1', True))
        self.assertEqual((review['ready_total'], review['awaiting_total'], len(review['ready'])), (5, 4, 3))
        text = self.slots('--format', 'text').stdout
        self.assertIn('x-review-1；待審 4 筆', text)
        self.assertNotIn('候補', text)


class ReadyList(Base):
    def test_ready_filters_and_order(self):
        core['migration']['ensure_task_parallel'](self.db_path)
        for key, prio, sort in (('ok-d', 3, 0.0), ('ok-a', 1, 0.0), ('ok-c', 2, 0.5), ('ok-b', 2, 0.5), ('ok-e', 3, 1.0)):
            self.add(key, priority=prio, sort_key=sort)
        self.add('held', paused=1)
        self.add('parent', 'running')
        self.add('child')
        self.sql("INSERT INTO dep VALUES ('child','parent','MERGED','parent-r1')")
        self.add('gated')
        self.sql("""INSERT INTO spec_delivery(task_id,spec_run_id,version,slug,spec_path,work_root,input_rev,artifact_hash,
            status,created_at,updated_at) VALUES ('gated','run',1,'s','x.md','root',1,?,'gated',1,1)""", ('a'*64,))
        self.add('asks-owner', wait_for='manual')
        self.add('carded')
        self.sql("""INSERT INTO card(id,task_id,action_scope,question,options,advice,reason,fallback,status,due_at)
            VALUES ('c1','carded','s','q','[]','a','r','f','open',1)""")
        self.add('holder', 'running', 'term_busy1')
        self.add('reuse', 'ready', 'term_busy1')
        out = self.ok('--explain')
        dev = out['roles']['dev']
        self.assertEqual([r['task'] for r in dev['ready']], ['ok-a', 'ok-b', 'ok-c'])
        self.assertEqual(dev['ready_total'], 5)
        self.assertEqual(dev['excluded_counts'], dict(paused=1, unmet_dep=1, owner_gate=2, term_busy=1))
        self.assertEqual({e['task']: e['why'] for e in dev['excluded']},
                         {'held': 'paused', 'child': 'unmet_dep:parent', 'asks-owner': 'owner_gate:manual',
                          'carded': 'owner_gate:card', 'reuse': 'term_busy'})
        # A spec_delivery row makes the task a spec task (N-f); its open gate keeps it off the spec list.
        spec = out['roles']['spec']
        self.assertEqual((spec['excluded_counts'], spec['excluded'], spec['ready']),
                         (dict(gate_open=1), [dict(task='gated', why='gate_open:gated')], []))
        self.assertTrue(all(r['pick'] for r in dev['ready']))  # limit 3 < free 4: every shown row
        out = self.ok('--limit', '5')
        dev = out['roles']['dev']
        self.assertEqual([r['task'] for r in dev['ready']], ['ok-a', 'ok-b', 'ok-c', 'ok-d', 'ok-e'])
        self.assertEqual(sum(r['pick'] for r in dev['ready']), dev['free'])
        self.assertEqual(dev['free'], 4)
        self.assertNotIn('excluded', dev)  # only with --explain
        self.refused(self.slots('--limit', '0'), 2, 'usage_error')


class Failures(Base):
    def test_orca_unavailable_fail_closed(self):
        self.add('d', 'running', self.session())
        error = self.refused(self.slots(env=dict(TT_ORCA_BIN=str(self.root/'no-orca'))), 3, 'orca_unavailable')
        self.assertEqual(error['detail'], dict(stage='agent_list', cause='not_found'))
        self.extra['truncated'] = 'terminal'
        error = self.refused(self.slots(), 3, 'orca_unavailable')
        self.assertEqual(error['detail'], dict(stage='terminal_list', cause='truncated'))
        self.assertFalse((self.state/'slots').exists())

    def test_orca_reply_shape_fail_closed(self):
        self.add('d', 'running', self.session())
        for name, extra, stage in (('no hostScope', dict(drop=dict(agent=['hostScope'])), 'agent_list'),
                                   ('no agents', dict(drop=dict(agent=['agents'])), 'agent_list'),
                                   ('no terminals', dict(drop=dict(terminal=['terminals'])), 'terminal_list'),
                                   ('empty hostIds', dict(host_ids=[]), 'agent_list')):
            with self.subTest(name):
                self.extra = extra
                error = self.refused(self.slots(), 3, 'orca_unavailable')
                self.assertEqual(error['detail'], dict(stage=stage, cause='bad_shape'))
        with self.subTest('agents but none on a local host'):
            self.extra = {}
            self.agents[0]['hostId'] = 'host-remote'
            error = self.refused(self.slots(), 3, 'orca_unavailable')
            self.assertEqual(error['detail'], dict(stage='agent_list', cause='no_local_agent'))

    def test_no_local_agent_fail_closed(self):
        # A well-formed reply (hostIds set, agents and terminals lists) with every agent on a remote host: the local coordinator
        # agent is always local, so this reading cannot be trusted and nothing is dispatched.
        self.add('d', 'running', self.session(host='host-remote'))
        self.session(host='host-remote-2')
        error = self.refused(self.slots(), 3, 'orca_unavailable')
        self.assertEqual(error['detail'], dict(stage='agent_list', cause='no_local_agent'))
        self.assertFalse((self.state/'slots').exists())

    def test_orca_failure_modes(self):
        self.add('d', 'running', self.session())
        for mode, cause in (('exit', 'exit:1'), ('garbage', 'bad_json'), ('hang', 'timeout'), ('not_ok', 'not_ok')):
            with self.subTest(mode):
                self.extra = dict(fail=dict(agent=mode))
                error = self.refused(self.slots(env=dict(TT_ORCA_TIMEOUT='1')), 3, 'orca_unavailable')
                self.assertEqual(error['detail'], dict(stage='agent_list', cause=cause))

    def test_bad_orca_timeout_refused(self):
        for value in ('abc', '0', '-1', 'nan'):
            with self.subTest(value):
                error = self.refused(self.slots(env=dict(TT_ORCA_TIMEOUT=value)), 3, 'slots_config_invalid')
                self.assertEqual(error['detail'], dict(key='TT_ORCA_TIMEOUT'))

    def test_orca_bin_fallback(self):
        self.add('d', 'running', self.session())
        out = self.ok(env=dict(TT_ORCA_BIN='', ORCA_BIN=str(FAKE_ORCA)))
        self.assertEqual(out['global']['used'], 1)

    def test_slots_config_invalid(self):
        self.write_profile(dict(mechanism_v2=dict(slots={'cc-dev': 65})))
        self.refused(self.slots(), 3, 'slots_config_invalid')
        self.write_profile(dict(mechanism_v2=dict(slots={'review': True})))
        self.refused(self.slots(), 3, 'slots_config_invalid')
        self.write_profile(dict(mechanism_v2=dict(slots={'cc-dev': 2, 'global_max': 5})))
        out = self.ok()
        self.assertEqual(out['caps'], dict(dev=2, spec=3, review=4, global_max=5, source='profile'))


class Snapshot(Base):
    def digest(self):
        return hashlib.sha256(self.db_path.read_bytes()).hexdigest()

    def test_read_only_db_and_save_snapshot(self):
        me = self.session()
        self.add('d-1', 'running', self.session())
        self.add('d-2')
        before = self.digest()
        out = self.ok()
        self.assertFalse((self.state/'slots').exists())
        saved = self.ok('--save', env=dict(ORCA_TERMINAL_HANDLE=me), umask=0o022)
        self.assertEqual(self.digest(), before)
        path = self.state/'slots'/'orca-snapshot.json'
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(path.parent.stat().st_mode & 0o777, 0o700)
        text = path.read_text()
        for word in FREE_TEXT + ('title', 'lastAssistantMessage', 'preview'):
            self.assertNotIn(word, text)
        snap = json.loads(text)
        self.assertEqual(snap['excluded_handles'], [me])
        # Replaying the snapshot through compute() gives the CLI's numbers (PR-S2 reads this same file).
        live = importlib.import_module('tt.live_slots')
        db = core['connect'](self.db_path, True)
        try:
            again = live.compute(db, snap, live.caps({}), saved['generated_at'])
        finally:
            db.close()
        for key in ('global', 'roles', 'other', 'tt_active_not_working', 'excluded'):
            self.assertEqual(again[key], saved[key], key)
        self.assertNotEqual(out['excluded'], saved['excluded'])
        self.assertTrue(all(s not in json.dumps(out) for s in FREE_TEXT))
        calls = [json.loads(line) for line in self.orca_log.read_text().splitlines()]
        self.assertEqual({tuple(c) for c in calls}, {('agent', 'list', '--json'), ('terminal', 'list', '--json')})


class TextFormat(Base):
    def test_text_format(self):
        self.add('d-1', 'running', self.session())
        self.add('d-2')
        self.add('d-3', 'running', self.session('done'))
        result = self.slots('--format', 'text')
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        self.assertTrue(lines[0].startswith('空位'))
        self.assertTrue(any(line.startswith('dev') and '1/4 在跑' in line and 'd-2' in line for line in lines))
        self.assertTrue(any(line.startswith('全部') and '1/12' in line for line in lines))
        for word in ('{', '"', 'free', 'used', 'pick', 'orca_', 'tt_state', 'reserved', 'null'):
            self.assertNotIn(word, result.stdout)


if __name__ == '__main__':
    unittest.main()
