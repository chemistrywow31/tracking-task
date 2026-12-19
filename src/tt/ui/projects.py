"""Project registry for the UI: validation, union read, opt-in 004 and masked local repository status.

The ``project`` table never stores a folder location. Whether a project is bound to a local
git checkout comes only from the private profile's ``repositories`` mapping, which this module
reads and never writes; responses carry a masked display string, never the configured path.
"""
import json
from pathlib import Path
import re
import sqlite3
import time
import unicodedata
import uuid

from .. import migrate as migrate_module, paths
from . import dbconn, store as store_module

store = vars(store_module)
migrate = vars(migrate_module)
Error = store['Error']
require = store['require']
scan = store['scan']

NAME = '004_projects_ui'
SOURCE = Path(__file__).resolve().parents[1] / 'migrations' / (NAME + '.sql')
DDL = [s.strip() for s in SOURCE.read_text(encoding='utf-8').split(';') if s.strip()]
ID = re.compile(r'[A-Za-z0-9_-]{1,64}')
RESERVED = {'all', 'none', 'null', 'new', 'api', 'static', 'undefined'}
LIMIT = 200
FIELDS = {'request_id', 'id', 'label', 'description', 'workspace_alias'}
# Free text that could carry a folder location: a slash followed by a non-space, a backslash, or "..".
# A slash standing alone between spaces ("核心 / 介面") stays allowed.
PATHLIKE = re.compile(r'/\S|\\|\.\.')
ID_HINT = '只能用英文、數字、底線和連字號，最多 64 字。'
ALIAS_HINT = '用來識別專案工作區，只能用英文、數字、底線和連字號，不可填寫電腦資料夾路徑。'
NEEDS_MIGRATION = '專案清單還沒啟用，請先在終端機完成資料庫升級後再新增專案。'
UNBOUND = '未綁定資料夾'
BOUND_HIDDEN = '已綁定本機 repo'


def has_table(db, name):
    return db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", (name,)).fetchone() is not None


def projects_table(db):
    return has_table(db, 'project')


# ---------------------------------------------------------------- migration 004

def apply_004(path, ddl=None):
    """Install 004 on an explicitly selected database: validate, one backup, apply, verify, record.

    Re-running is a no-op ('already_applied') and takes no second backup. Any failure rolls the
    whole transaction back, so the database never keeps a partial 004.
    """
    ddl = DDL if ddl is None else ddl
    path = Path(path).resolve()
    db = sqlite3.connect(path.as_uri() + '?mode=rw', uri=True, timeout=10, isolation_level=None)
    try:
        db.execute('PRAGMA foreign_keys=ON')
        db.execute('BEGIN IMMEDIATE')
        try:
            if not has_table(db, 'schema_migration'):
                raise ValueError('請先執行 track migrate')
            todo = migrate['missing'](db, ddl)  # raises on an incompatible existing project table
            recorded = db.execute('SELECT 1 FROM schema_migration WHERE name=?', (NAME,)).fetchone()
            if not todo and recorded:
                db.rollback()
                return 'already_applied'
            if recorded:
                raise ValueError('已登記 migration 但結構不完整')
            if todo:
                migrate['backup'](path, '004')
            for statement in todo:
                db.execute(statement)
            if migrate['missing'](db, ddl):
                raise ValueError('遷移驗證失敗')
            db.execute('INSERT INTO schema_migration VALUES (?,?)', (NAME, int(time.time())))
            if db.execute('PRAGMA foreign_key_check').fetchone():
                raise ValueError('遷移驗證失敗')
            db.commit()
            return 'applied'
        except BaseException:
            if db.in_transaction:
                db.rollback()
            raise
    finally:
        db.close()


# ---------------------------------------------------------------- local repository status

def repositories(profile=None):
    """The private profile's repository mapping (read only)."""
    profile = paths.profile if profile is None else profile
    value = profile.get('repositories', {}) if isinstance(profile, dict) else {}
    return value if isinstance(value, dict) else {}


def repo_status(project, repos):
    """(repo_bound, repo_display) without ever returning the configured location."""
    root = repos.get(project) if isinstance(repos, dict) else None
    if isinstance(root, dict):  # structured entry (spec §2.5): only its location matters here
        try:
            root = paths.repository(project, dict(repositories={project: root}))['path']
        except ValueError:
            return False, UNBOUND
    if not isinstance(root, str) or not root or not Path(root).is_absolute():
        return False, UNBOUND
    name = Path(root).name
    home = Path.home()
    hidden = (not ID.fullmatch(name) or bool(scan(name)) or name.lower() in {home.name.lower(), 'users', 'home'}
              or Path(root) in (home, Path(home.anchor)))
    return True, BOUND_HIDDEN if hidden else '~/…/' + name


def bind_command(project):
    """One copyable terminal line; the placeholder is never filled in by the UI."""
    require(isinstance(project, str) and ID.fullmatch(project), 422, 'invalid_id', ID_HINT)
    return f'track project bind {project} --repo <專案資料夾>'


# ---------------------------------------------------------------- validation

def _text(value, limit, name):
    require(isinstance(value, str), 422, 'invalid_' + name, f'{name_zh(name)}格式不符')
    value = value.strip()
    require(len(value) <= limit, 422, 'invalid_' + name, f'{name_zh(name)}最多 {limit} 字')
    require(not any(unicodedata.category(c) in ('Cc', 'Cf', 'Zl', 'Zp') for c in value), 422,
            'invalid_' + name, f'{name_zh(name)}不能包含換行或看不見的控制字元')
    require(not PATHLIKE.search(value), 422, 'invalid_' + name, f'{name_zh(name)}不可填寫電腦資料夾路徑')
    require(not scan(value), 422, 'sensitive', f'{name_zh(name)}含有個資或金鑰，請移除後再送出')
    return value


def name_zh(name):
    return {'label': '顯示名稱', 'description': '專案簡介'}[name]


def validate(data):
    """Return the normalized project fields or raise Error (400 shape, 422 content)."""
    require(isinstance(data, dict) and set(data) <= FIELDS and {'request_id', 'id'} <= set(data))
    request = data['request_id']
    try:
        require(isinstance(request, str) and str(uuid.UUID(request)) == request)
    except ValueError:
        raise Error(400, 'invalid', '請求識別碼格式錯誤')
    key = data['id']
    require(isinstance(key, str) and ID.fullmatch(key), 422, 'invalid_id', ID_HINT)
    require(key.lower() not in RESERVED, 422, 'reserved_id', '這個代號是系統保留字，請換一個')
    require(not scan(key), 422, 'sensitive', '專案代號含有個資或金鑰，請換一個')
    alias = data.get('workspace_alias')
    if alias == '':
        alias = None
    if alias is not None:
        require(isinstance(alias, str) and ID.fullmatch(alias) and not scan(alias), 422, 'invalid_alias', ALIAS_HINT)
    return dict(request_id=request, id=key, label=_text(data.get('label', ''), 80, 'label'),
                description=_text(data.get('description', ''), 240, 'description'), workspace_alias=alias)


# ---------------------------------------------------------------- read

def _counts(db):
    counts = {}
    for project, open_count, closed in db.execute("""SELECT project, sum(state!='closed'), sum(state='closed')
            FROM task GROUP BY project"""):
        counts[project] = dict(open=open_count or 0, closed=closed or 0)
    return counts


def view(row, repos, counts=None):
    bound, display = repo_status(row['id'], repos)
    return dict(id=row['id'], label=row['label'], description=row['description'],
                workspace_alias=row['workspace_alias'], archived=bool(row['archived']),
                registered=row['registered'], repo_bound=bound, repo_display=display,
                bind_command=bind_command(row['id']) if ID.fullmatch(row['id']) else None,
                task_counts=(counts or {}).get(row['id'], dict(open=0, closed=0)),
                created_at=row['created_at'], updated_at=row['updated_at'])


def union(db, include_archived=False):
    """Registered projects (unless archived) united with every distinct task.project, keyed by id."""
    merged = {}
    if projects_table(db):
        cursor = db.execute('SELECT * FROM project' + ('' if include_archived else ' WHERE archived=0'))
        columns = [c[0] for c in cursor.description]
        for r in cursor:
            merged[r[0]] = dict(zip(columns, tuple(r)), registered=True)
    for (key,) in db.execute('SELECT DISTINCT project FROM task'):
        merged.setdefault(key, dict(id=key, label='', description='', workspace_alias=None, archived=0,
                                    created_at=None, updated_at=None, registered=False))
    return merged


def list_projects(db, repos=None, limit=LIMIT):
    """GET /api/projects body. Works read-only on databases without 004 (projects_table=false)."""
    repos = repositories() if repos is None else repos
    merged = union(db)
    counts = _counts(db)
    keys = sorted(merged)
    return dict(projects_table=projects_table(db), total=len(keys), truncated=len(keys) > limit,
                projects=[view(merged[k], repos, counts) for k in keys[:limit]])


# ---------------------------------------------------------------- create

def _create(db, fields, source, now, repos):
    request = fields['request_id']
    fingerprint = {k: v for k, v in fields.items() if k != 'request_id'}
    signature = store['digest'](json.dumps(['project/create', fingerprint], sort_keys=True, ensure_ascii=False))
    require(projects_table(db), 409, 'needs_migration', NEEDS_MIGRATION)
    previous = db.execute('SELECT run_id, evidence_ref FROM event WHERE source=? AND event_key=?',
                          (source, request)).fetchone()
    if previous:
        require(previous[0] == signature, 409, 'request_reused', '這個操作已經送出過，請重新整理後再試')
        row = db.execute('SELECT * FROM project WHERE id=?', (previous[1],)).fetchone()
        require(row, 409, 'request_reused', '這個操作已經送出過，請重新整理後再試')
        return dict(view(dict(row, registered=True), repos, _counts(db)), replayed=True)
    require(not db.execute('SELECT 1 FROM project WHERE id=?', (fields['id'],)).fetchone(), 409, 'exists',
            '這個專案代號已經存在')
    db.execute("""INSERT INTO project(id,label,description,workspace_alias,archived,created_at,updated_at)
        VALUES (?,?,?,?,0,?,?)""", (fields['id'], fields['label'], fields['description'],
                                    fields['workspace_alias'], now, now))
    db.execute("""INSERT INTO event(source,event_key,task_id,run_id,kind,happened_at,seen_at,evidence_ref)
        VALUES (?,?,NULL,?,'ui_project_create',?,?,?)""", (source, request, signature, now, now, fields['id']))
    row = db.execute('SELECT * FROM project WHERE id=?', (fields['id'],)).fetchone()
    return dict(view(dict(row, registered=True), repos, _counts(db)), replayed=False)


def create_project(path, data, source='ui', now=None, repos=None):
    """POST /api/projects: 201 semantics on success; Error 409 when 004 is missing or the id exists.

    Validation happens before the database is opened for writing; a missing project table is
    detected inside the write transaction, which is then rolled back with nothing written.
    """
    fields = validate(data)
    repos = repositories() if repos is None else repos
    probe = dbconn.reader(path)
    try:
        # Checked before any write lock, so a database without 004 (even a read-only file) gets the 409.
        require(projects_table(probe), 409, 'needs_migration', NEEDS_MIGRATION)
    finally:
        probe.close()
    for delay in (0, .05, .1, .2, .4):
        time.sleep(delay)
        db = sqlite3.connect(Path(path).resolve().as_uri() + '?mode=rw', uri=True, timeout=.25,
                             isolation_level=None)
        db.row_factory = sqlite3.Row
        try:
            db.execute('PRAGMA foreign_keys=ON')
            db.execute('BEGIN IMMEDIATE')
            try:
                result = _create(db, fields, source, int(time.time()) if now is None else now, repos)
            except BaseException:
                db.rollback()
                raise
            db.commit()
            return result
        except sqlite3.OperationalError as exc:
            if not dbconn.busy(exc):
                raise
        finally:
            db.close()
    raise Error(503, 'busy', '資料庫忙碌，請重試')
