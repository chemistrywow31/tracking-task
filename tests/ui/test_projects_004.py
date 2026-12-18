"""Migration 004 (project table) and the project registry: additive, idempotent, path-free."""
import importlib
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
import uuid

import ui_synth
from ttenv import load

projects = vars(importlib.import_module('tt.ui.projects'))
paths = load('paths')
Error = projects['Error']
NOW = 1_800_000_000


def rid():
    return str(uuid.uuid4())


def backups(path):
    folder = Path(path).parent / 'backup'
    return sorted(p.name for p in folder.glob('tasks.pre-004-*')) if folder.exists() else []


class Migration004Tests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = folder.name

    def check_additive(self, path):
        before_objects, before_rows = ui_synth.dump(path)
        self.assertEqual(projects['apply_004'](path), 'applied')
        after_objects, after_rows = ui_synth.dump(path)
        added = sorted(set(after_objects) - set(before_objects))
        self.assertEqual([(t, n) for t, n, _, _ in added],
                         [('index', 'project_active'), ('index', 'sqlite_autoindex_project_1'), ('table', 'project')])
        self.assertEqual(set(before_objects) - set(after_objects), set())
        task_sql = [o for o in after_objects if o[1] == 'task']
        self.assertEqual(task_sql, [o for o in before_objects if o[1] == 'task'])
        before_rows['schema_migration'] = sorted(before_rows['schema_migration'], key=repr)
        changed = {t for t in before_rows if before_rows[t] != after_rows[t]}
        self.assertEqual(changed, {'schema_migration'})
        self.assertEqual(after_rows['project'], [])
        self.assertEqual([r[0] for r in after_rows['schema_migration'] if r not in before_rows['schema_migration']],
                         ['004_projects_ui'])
        self.assertEqual(len(backups(path)), 1)
        # Re-run: no change, no second backup.
        self.assertEqual(projects['apply_004'](path), 'already_applied')
        self.assertEqual(ui_synth.dump(path), (after_objects, after_rows))
        self.assertEqual(len(backups(path)), 1)
        db = sqlite3.connect(path)
        self.assertEqual(db.execute('PRAGMA quick_check').fetchall(), [('ok',)])
        db.close()
        return before_rows

    def test_empty_database(self):
        path = ui_synth.new_db(self.dir)
        self.check_additive(path)

    def test_legacy_rows_untouched(self):
        path = ui_synth.new_db(self.dir)
        ui_synth.seed_legacy(path, NOW, 195)
        rows = self.check_additive(path)
        self.assertEqual(len(rows['task']), 195)
        db = sqlite3.connect(path)
        self.assertEqual(db.execute('SELECT count(*) FROM task').fetchone()[0], 195)
        db.close()

    def test_failure_rolls_back(self):
        path = ui_synth.new_db(self.dir)
        ui_synth.seed_legacy(path, NOW, 20)
        before = ui_synth.dump(path)
        broken = [projects['DDL'][0], 'CREATE INDEX project_active ON project(no_such_column)']
        with self.assertRaises(sqlite3.OperationalError):
            projects['apply_004'](path, ddl=broken)
        self.assertEqual(ui_synth.dump(path), before)
        self.assertEqual(projects['apply_004'](path), 'applied')

    def test_incompatible_or_unprepared(self):
        path = ui_synth.new_db(self.dir)
        db = sqlite3.connect(path)
        db.execute('CREATE TABLE project (id TEXT PRIMARY KEY, location TEXT)')
        db.commit()
        db.close()
        before = ui_synth.dump(path)
        with self.assertRaises(ValueError):
            projects['apply_004'](path)
        self.assertEqual(ui_synth.dump(path), before)
        self.assertEqual(backups(path), [])
        bare = ui_synth.new_db(self.dir, 'bare.sqlite3', migrated=False)
        with self.assertRaises(ValueError):
            projects['apply_004'](bare)
        self.assertNotIn('project', [n for _, n, _, _ in ui_synth.dump(bare)[0]])

    def test_no_path_column(self):
        path = ui_synth.new_db(self.dir)
        projects['apply_004'](path)
        db = sqlite3.connect(path)
        columns = [r[1] for r in db.execute('PRAGMA table_info(project)')]
        db.close()
        self.assertEqual(columns, ['id', 'label', 'description', 'workspace_alias', 'archived', 'created_at',
                                   'updated_at'])
        self.assertFalse([c for c in columns if any(w in c for w in ('path', 'repo', 'dir', 'folder', 'root'))])


class ProjectTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        self.path = ui_synth.new_db(self.dir)
        db = sqlite3.connect(self.path)
        ui_synth.add_task(db, 'a-1', 'alpha', 'running', NOW)
        ui_synth.add_task(db, 'b-1', 'beta', 'closed', NOW)
        db.commit()
        db.close()

    def db(self):
        db = sqlite3.connect(Path(self.path).resolve().as_uri() + '?mode=ro', uri=True)
        db.row_factory = sqlite3.Row
        self.addCleanup(db.close)
        return db

    def create(self, **fields):
        fields.setdefault('request_id', rid())
        return projects['create_project'](self.path, fields, now=NOW, repos={})

    def test_not_migrated_degrades(self):
        listing = projects['list_projects'](self.db(), repos={})
        self.assertFalse(listing['projects_table'])
        self.assertEqual([(p['id'], p['registered'], p['label']) for p in listing['projects']],
                         [('alpha', False, ''), ('beta', False, '')])
        self.assertEqual(listing['projects'][0]['task_counts'], dict(open=1, closed=0))
        observer = ui_synth.Observer(self.path)
        self.addCleanup(observer.close)
        with self.assertRaises(Error) as failure:
            self.create(id='epsilon', label='新專案')
        self.assertEqual((failure.exception.status, failure.exception.payload['code']), (409, 'needs_migration'))
        self.assertNotIn('migrate', failure.exception.payload['message'])
        self.assertTrue(observer.unchanged())
        # A read-only database file still answers with the 409, not a locking error.
        os.chmod(self.path, 0o400)
        try:
            with self.assertRaises(Error) as readonly:
                self.create(id='epsilon')
            self.assertEqual(readonly.exception.payload['code'], 'needs_migration')
            self.assertFalse(projects['list_projects'](self.db(), repos={})['projects_table'])
        finally:
            os.chmod(self.path, 0o600)
        self.assertTrue(observer.unchanged())

    def test_create_replay_and_conflicts(self):
        projects['apply_004'](self.path)
        request = rid()
        made = self.create(request_id=request, id='epsilon', label='新專案', description='合成用途',
                           workspace_alias='ws_epsilon')
        self.assertEqual((made['id'], made['registered'], made['replayed'], made['repo_bound']),
                         ('epsilon', True, False, False))
        replay = self.create(request_id=request, id='epsilon', label='新專案', description='合成用途',
                             workspace_alias='ws_epsilon')
        self.assertTrue(replay['replayed'])
        db = self.db()
        events = db.execute("SELECT task_id,kind,evidence_ref FROM event WHERE source='ui'").fetchall()
        self.assertEqual([tuple(e) for e in events], [(None, 'ui_project_create', 'epsilon')])
        with self.assertRaises(Error) as reused:
            self.create(request_id=request, id='epsilon', label='改了')
        self.assertEqual((reused.exception.status, reused.exception.payload['code']), (409, 'request_reused'))
        with self.assertRaises(Error) as dup:
            self.create(id='epsilon')
        self.assertEqual((dup.exception.status, dup.exception.payload['code']), (409, 'exists'))
        # Registering a project that so far only existed in task.project is allowed.
        self.assertTrue(self.create(id='alpha', label='核心')['registered'])
        listing = projects['list_projects'](db, repos={})
        self.assertTrue(listing['projects_table'])
        self.assertEqual([(p['id'], p['registered']) for p in listing['projects']],
                         [('alpha', True), ('beta', False), ('epsilon', True)])
        self.assertEqual(db.execute('SELECT count(*) FROM project').fetchone()[0], 2)

    def test_validation(self):
        projects['apply_004'](self.path)
        observer = ui_synth.Observer(self.path)
        self.addCleanup(observer.close)
        key = 'ab' + 'c1' * 17  # 36 letters+digits: looks like a token
        mail = 'someone' + '@' + 'sample.test'
        bad = [dict(id='a/b'), dict(id='..'), dict(id='x' * 65), dict(id='ab\x07'), dict(id='ab\n'), dict(id=''),
               dict(id='API'), dict(id=key), dict(id=7),
               dict(id='ok', label='壞\x1b字'), dict(id='ok', label='x' * 81), dict(id='ok', description='y' * 241),
               dict(id='ok', label='~/work/alpha'), dict(id='ok', description='放在 /tmp/alpha 底下'),
               dict(id='ok', description='放在/tmp/alpha底下'), dict(id='ok', label='A/B'),
               dict(id='ok', label='a\\b'), dict(id='ok', description='../上層'), dict(id='ok', label=mail),
               dict(id='ok', description='token' + '=abc'), dict(id='ok', workspace_alias='../x'),
               dict(id='ok', workspace_alias='a/b'), dict(id='ok', workspace_alias='x' * 65)]
        for fields in bad:
            with self.subTest(fields=fields), self.assertRaises(Error) as failure:
                self.create(**fields)
            self.assertEqual(failure.exception.status, 422)
            message = failure.exception.payload['message']
            self.assertNotRegex(message, r'\[A-Za-z|\{1,64\}|regex|sqlite|Error')
        for shape in (dict(id='ok', repo='x'), dict(id='ok', request_id='nope'), dict(label='缺代號')):
            with self.subTest(shape=shape), self.assertRaises(Error) as failure:
                self.create(**shape)
            self.assertEqual(failure.exception.status, 400)
        with self.assertRaises(Error) as hint:
            self.create(id='a/b')
        self.assertEqual(hint.exception.payload['message'], '只能用英文、數字、底線和連字號，最多 64 字。')
        self.assertTrue(observer.unchanged())
        ok = self.create(id='Ok_name-1', label=' 核心 / 介面 ', description='合成說明', workspace_alias='')
        self.assertEqual((ok['label'], ok['workspace_alias']), ('核心 / 介面', None))
        self.assertEqual(len(self.create(id='m' * 64)['id']), 64)

    def test_repo_masking_from_private_profile(self):
        projects['apply_004'](self.path)
        self.create(id='alpha')
        work = self.dir / 'work'
        (work / 'alpha').mkdir(parents=True)
        profile = self.dir / 'profile.json'
        repos = {'alpha': str(work / 'alpha'), 'beta': str(Path.home()), 'gamma': 'relative/gamma',
                 'delta': str(work / ('ab' + 'c1' * 17))}
        profile.write_text(json.dumps({'repositories': repos}))
        os.chmod(profile, 0o600)
        before = profile.read_bytes()
        old = os.environ.get('GG_TRACKING_PROFILE')
        os.environ['GG_TRACKING_PROFILE'] = str(profile)
        try:
            loaded = projects['repositories'](paths['load_profile']())
        finally:
            if old is None:
                del os.environ['GG_TRACKING_PROFILE']
            else:
                os.environ['GG_TRACKING_PROFILE'] = old
        self.assertEqual(loaded, repos)
        db = sqlite3.connect(self.path)
        for key in ('gamma', 'delta'):
            ui_synth.add_task(db, key + '-1', key, 'ready', NOW)
        db.commit()
        db.close()
        listing = projects['list_projects'](self.db(), repos=loaded)
        shown = {p['id']: (p['repo_bound'], p['repo_display']) for p in listing['projects']}
        self.assertEqual(shown, {'alpha': (True, '~/…/alpha'), 'beta': (True, '已綁定本機 repo'),
                                 'gamma': (False, '未綁定資料夾'), 'delta': (True, '已綁定本機 repo')})
        text = json.dumps(listing, ensure_ascii=False)
        roots = {str(Path.home()), str(Path.home().resolve()), tempfile.gettempdir(),
                 str(Path(tempfile.gettempdir()).resolve()), str(self.dir), str(self.dir.resolve()), str(work)}
        for root in roots:
            self.assertNotIn(root, text)
        self.assertNotIn('relative/gamma', text)
        self.assertEqual(listing['projects'][0]['bind_command'], 'track project bind alpha --repo <專案資料夾>')
        self.assertEqual(profile.read_bytes(), before)
        raw = Path(self.path).read_bytes()
        for root in roots:
            self.assertNotIn(root.encode(), raw)
        with self.assertRaises(Error):
            projects['bind_command']('../x')

    def test_list_is_bounded(self):
        projects['apply_004'](self.path)
        db = sqlite3.connect(self.path)
        db.executemany('INSERT INTO project(id,created_at,updated_at) VALUES (?,?,?)',
                       [(f'p{i:03}', NOW, NOW) for i in range(250)])
        db.commit()
        db.close()
        listing = projects['list_projects'](self.db(), repos={})
        self.assertEqual((len(listing['projects']), listing['total'], listing['truncated']), (200, 252, True))

    def test_store_read_archived_projects_with_and_without_table(self):
        store = projects['store']
        # Without project table (pre-004): archived_projects gracefully returns [], project_meta covers task projects.
        pre = store['read'](self.db(), None, 'tasks', now=NOW)
        self.assertEqual(pre['projects'], ['alpha', 'beta'])
        self.assertEqual(pre['archived_projects'], [])
        self.assertEqual(pre['project_meta'], {
            'alpha': dict(id='alpha', label='alpha', description='', archived=False),
            'beta': dict(id='beta', label='beta', description='', archived=False),
        })

        # With project table (post-004): archived_projects returns sorted archived ids while projects stays unchanged.
        projects['apply_004'](self.path)
        db = sqlite3.connect(self.path)
        db.executemany(
            'INSERT INTO project(id,label,description,archived,created_at,updated_at) VALUES (?,?,?,?,?,?)',
            [
                ('retired-b', '封存乙', '', 1, NOW, NOW),
                ('active-p', '活躍專案', '說明', 0, NOW, NOW),
                ('retired-a', '', '', 1, NOW, NOW),
            ],
        )
        db.commit()
        db.close()
        post = store['read'](self.db(), None, 'tasks', now=NOW)
        self.assertEqual(post['projects'], ['alpha', 'beta'])
        self.assertEqual(post['archived_projects'], ['retired-a', 'retired-b'])
        self.assertEqual(post['project_meta'], {
            'active-p': dict(id='active-p', label='活躍專案', description='說明', archived=False),
            'alpha': dict(id='alpha', label='alpha', description='', archived=False),
            'beta': dict(id='beta', label='beta', description='', archived=False),
            'retired-a': dict(id='retired-a', label='retired-a', description='', archived=True),
            'retired-b': dict(id='retired-b', label='封存乙', description='', archived=True),
        })

        # Empty task table still returns archived_projects and project_meta cleanly.
        db = sqlite3.connect(self.path)
        db.execute('DELETE FROM task')
        db.commit()
        db.close()
        empty = store['read'](self.db(), None, 'tasks', now=NOW)
        self.assertEqual(empty, dict(
            tasks=[],
            projects=[],
            archived_projects=['retired-a', 'retired-b'],
            project_meta={
                'active-p': dict(id='active-p', label='活躍專案', description='說明', archived=False),
                'retired-a': dict(id='retired-a', label='retired-a', description='', archived=True),
                'retired-b': dict(id='retired-b', label='封存乙', description='', archived=True),
            },
        ))


if __name__ == '__main__':
    unittest.main()
