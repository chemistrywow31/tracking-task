"""Apply the tracker UI migration to an explicitly selected phase-one database."""
import argparse
import os
import re
import sqlite3
import tempfile
import time
import uuid
from contextlib import closing
from pathlib import Path

NAME = '001_ui_controls'
SOURCE = Path(__file__).resolve().parent / 'migrations' / (NAME + '.sql')
DDL = [s.strip() for s in SOURCE.read_text().split(';') if s.strip()]
NAME_002 = '002_model_routing'
SOURCE_002 = Path(__file__).resolve().parent / 'migrations' / (NAME_002 + '.sql')
DDL_002 = [s.strip() for s in SOURCE_002.read_text().split(';') if s.strip()]
# 003 is opt-in: only `track migrate --task-parallel` installs it; connect/serve and bare migrate never do.
NAME_003 = '003_task_parallel'
SOURCE_003 = Path(__file__).resolve().parent / 'migrations' / (NAME_003 + '.sql')
DDL_003 = [s.strip() for s in SOURCE_003.read_text().split(';') if s.strip()]
# 005_ai_native_harness is opt-in: only `track migrate --ai-native` installs it (5 side tables, zero ALTER TABLE task).
NAME_005_AI = '005_ai_native_harness'
SOURCE_005_AI = Path(__file__).resolve().parent / 'migrations' / (NAME_005_AI + '.sql')
DDL_005_AI = [s.strip() for s in SOURCE_005_AI.read_text().split(';') if s.strip()]


def MIGRATIONS():
    """Read the current core DDL lists on each call, including test overrides."""
    return [(NAME, DDL), (NAME_002, DDL_002)]


def signature(sql):
    # Preserve literals and identifiers while ignoring formatting outside them.
    return re.findall(r"'[^']*'|[\w]+|[^\w\s]", sql)


def missing(db, ddl=None):
    ddl = DDL if ddl is None else ddl
    objects = dict(db.execute('SELECT name,sql FROM sqlite_schema WHERE sql IS NOT NULL'))
    if 'task' not in objects:
        raise ValueError('請先初始化 phase 1 schema')
    columns = {r[1] for r in db.execute('PRAGMA table_info(task)')}
    todo = []
    task_sql = signature(objects['task'])
    for statement in ddl:
        if statement.startswith('ALTER'):
            definition = statement.split('ADD COLUMN ', 1)[1]
            column = definition.split()[0]
            if column not in columns:
                todo.append(statement)
                continue
            tokens = signature(definition)
            if not any(task_sql[i:i+len(tokens)] == tokens and
                       task_sql[i+len(tokens)] in (',', ')')
                       for i in range(len(task_sql)-len(tokens))):
                raise ValueError('欄位不相容 ' + column)
        else:
            name = re.match(r'CREATE (?:TABLE|INDEX) (\w+)', statement)[1]
            if name not in objects:
                todo.append(statement)
            elif signature(statement) != signature(objects[name]):
                raise ValueError('結構不相容 ' + name)
    return todo


def applied(db):
    todo = missing(db)
    if any(s.startswith('CREATE TABLE schema_migration') for s in todo):
        return False
    recorded = db.execute('SELECT 1 FROM schema_migration WHERE name=?', (NAME,)).fetchone()
    if recorded and todo:
        raise ValueError('已登記 migration 但結構不完整')
    return bool(recorded)


def applied_all(db):
    if any(s.startswith('CREATE TABLE schema_migration') for s in missing(db)):
        return False
    complete = True
    for name, ddl in MIGRATIONS():
        todo = missing(db, ddl)
        recorded = db.execute('SELECT 1 FROM schema_migration WHERE name=?', (name,)).fetchone()
        if recorded and todo:
            raise ValueError('已登記 migration 但結構不完整')
        complete = complete and bool(recorded)
    return complete


def pending(db):
    if any(s.startswith('CREATE TABLE schema_migration') for s in missing(db)):
        return MIGRATIONS()
    names = {r[0] for r in db.execute('SELECT name FROM schema_migration')}
    return [(name, ddl) for name, ddl in MIGRATIONS() if name not in names]


def names(db):
    try:
        return [r[0] for r in db.execute('SELECT name FROM schema_migration ORDER BY name')]
    except sqlite3.OperationalError:
        return []


def core_names(db):
    """Recorded migrations limited to the core set, so bare `track migrate` output stays 001/002."""
    core = {name for name, _ in MIGRATIONS()}
    return [name for name in names(db) if name in core]


NAME_004 = '004_projects_ui'


def ensure_projects_ui(path):
    """Opt-in 004 (project list for the overview): core 001/002 first, then 004 with its own backup."""
    ensure_migrated(path)
    # Lazy import because the UI package depends on this module.
    from tt.ui import projects

    return projects.apply_004(path)


NAME_006 = '006_req_groups'


def ensure_req_groups(path):
    """Opt-in 006 (requirement groups & task metrics): core 001/002 first, then 006 with its own backup."""
    ensure_migrated(path)
    from . import groups
    return groups.apply_006(path)


NAME_007 = '007_task_event_cursor'
SOURCE_007 = SOURCE.with_name(NAME_007 + '.sql')
# The last statement is a trigger with an internal semicolon.
_prefix, _trigger = SOURCE_007.read_text().split('CREATE TRIGGER ')
DDL_007 = [s.strip() for s in _prefix.split(';') if s.strip()]
TRIGGER_007 = 'CREATE TRIGGER ' + _trigger.strip()


def task_sync_supported(db):
    """False for an untouched ledger. Never treat a partial installation as pending."""
    objects = dict(db.execute("""SELECT name, sql FROM sqlite_schema WHERE name IN
        ('schema_migration','event','task_event_cursor','task_event_by_task',
         'task_event_by_project','task_event_cursor_after_insert')"""))
    recorded = 'schema_migration' in objects and db.execute(
        'SELECT 1 FROM schema_migration WHERE name=?', (NAME_007,)).fetchone()
    if not recorded and objects.keys() <= {'schema_migration', 'event'}:
        return False
    trigger = objects.get('task_event_cursor_after_insert') or ''
    if (not recorded or 'event' not in objects or missing(db, DDL_007)
            or signature(trigger.rstrip(';')) != signature(TRIGGER_007.rstrip(';'))):
        raise ValueError('Incomplete or incompatible task event cursor migration')
    return True


def ensure_task_sync(path, db=None):
    """Install 007 on a core ledger, sharing the caller's idle connection when available."""
    path = Path(path).resolve()
    if db is None:
        with closing(sqlite3.connect(path.as_uri() + '?mode=rw', uri=True, timeout=10)) as conn:
            return ensure_task_sync(path, conn)
    with db:
        db.execute('BEGIN')
        current = task_sync_supported(db)
        db.rollback()
        if current:
            return 'already_applied'
        db.execute('BEGIN IMMEDIATE')
        if task_sync_supported(db):
            db.rollback()
            return 'already_applied'
        if not applied_all(db) or not db.execute(
                "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='event'").fetchone():
            raise ValueError('Task event cursors require a migrated task ledger')
        backup(path, '007')
        for statement in DDL_007:
            db.execute(statement)
        inserted = db.execute("""INSERT INTO task_event_cursor(task_id,project,source,kind,happened_at)
            SELECT e.task_id,t.project,e.source,e.kind,e.happened_at
            FROM event e JOIN task t ON t.id=e.task_id ORDER BY e.rowid""")
        if inserted.rowcount != db.execute('SELECT COUNT(*) FROM event WHERE task_id IS NOT NULL').fetchone()[0]:
            raise ValueError('Incomplete task event backfill')
        db.execute(TRIGGER_007)
        if db.execute('PRAGMA foreign_key_check').fetchone():
            raise ValueError('Foreign key check failed')
        db.execute('INSERT INTO schema_migration VALUES (?,?)', (NAME_007, int(time.time())))
        if not task_sync_supported(db):
            raise ValueError('Task event cursor verification failed')
    return 'applied'


def task_parallel_supported(db):
    """True only when 003 is recorded and its tables and indexes match; any other shape is False."""
    try:
        if not db.execute('SELECT 1 FROM schema_migration WHERE name=?', (NAME_003,)).fetchone():
            return False
        return not missing(db, DDL_003)
    except (ValueError, sqlite3.Error):
        return False


def ai_native_supported(db):
    """True only when 005_ai_native_harness is recorded and all 5 side tables and indexes match."""
    try:
        if not db.execute('SELECT 1 FROM schema_migration WHERE name=?', (NAME_005_AI,)).fetchone():
            return False
        return not missing(db, DDL_005_AI)
    except (ValueError, sqlite3.Error):
        return False


def backup(path, number='001'):
    directory = path.parent / 'backup'
    directory.mkdir(mode=0o700, exist_ok=True)
    if directory.is_symlink() or directory.stat().st_mode & 0o077:
        raise ValueError('備份目錄權限不符')
    fd, tmp = tempfile.mkstemp(dir=directory, prefix='.pre-'+number+'-')
    os.close(fd)
    try:
        src = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)
        try:
            dst = sqlite3.connect(tmp)
            try:
                src.backup(dst)
                if dst.execute('PRAGMA quick_check').fetchall() != [('ok',)]:
                    raise ValueError('備份驗證失敗')
            finally:
                dst.close()
        finally:
            src.close()
        os.rename(tmp, directory / f'tasks.pre-{number}-{int(time.time())}-{uuid.uuid4()}.sqlite3')
    finally:
        Path(tmp).unlink(missing_ok=True)


def ensure_migrated(path, readonly=False):
    path = Path(path).resolve()
    mode = 'ro' if readonly else 'rw'
    db = sqlite3.connect(path.as_uri() + '?mode=' + mode, uri=True, timeout=10)
    try:
        db.execute('PRAGMA foreign_keys=ON')
        db.execute('BEGIN')
        current = applied_all(db)
        db.rollback()
        if current:
            return 'already_applied'
        if readonly:
            raise ValueError('請先執行 track migrate')
        db.execute('BEGIN IMMEDIATE')
        if applied_all(db):
            db.rollback()
            return 'already_applied'
        todo = pending(db)
        # Validate every pending migration before taking the single backup.
        for name, ddl in todo:
            missing(db, ddl)
        backup(path, todo[0][0].split('_', 1)[0])
        for name, ddl in todo:
            for statement in missing(db, ddl):
                db.execute(statement)
            if missing(db, ddl):
                raise ValueError('遷移驗證失敗')
            db.execute('INSERT INTO schema_migration VALUES (?,?)', (name, int(time.time())))
        if db.execute('PRAGMA foreign_key_check').fetchone():
            raise ValueError('遷移驗證失敗')
        db.commit()
        return 'applied'
    finally:
        db.close()


def ensure_task_parallel(path, ddl=None):
    """Install pending 001/002 and 003 in one transaction with a single backup; roll back on any failure."""
    ddl = DDL_003 if ddl is None else ddl
    path = Path(path).resolve()
    db = sqlite3.connect(path.as_uri() + '?mode=rw', uri=True, timeout=10)
    try:
        db.execute('PRAGMA foreign_keys=ON')
        db.execute('BEGIN IMMEDIATE')
        applied_all(db)  # raises when a recorded core migration has an incomplete structure
        todo = pending(db)
        has_log = not any(s.startswith('CREATE TABLE schema_migration') for s in missing(db))
        recorded = has_log and db.execute('SELECT 1 FROM schema_migration WHERE name=?',
                                          (NAME_003,)).fetchone() is not None
        if recorded and missing(db, ddl):
            raise ValueError('已登記 migration 但結構不完整')
        if not recorded:
            todo = todo + [(NAME_003, ddl)]
        if not todo:
            db.rollback()
            return 'already_applied'
        # Validate every pending migration before taking the single backup.
        for name, statements in todo:
            missing(db, statements)
        backup(path, todo[0][0].split('_', 1)[0])
        for name, statements in todo:
            for statement in missing(db, statements):
                db.execute(statement)
            if missing(db, statements):
                raise ValueError('遷移驗證失敗')
            db.execute('INSERT INTO schema_migration VALUES (?,?)', (name, int(time.time())))
        if db.execute('PRAGMA foreign_key_check').fetchone():
            raise ValueError('遷移驗證失敗')
        db.commit()
        return 'applied'
    finally:
        db.close()


def ensure_ai_native(path, ddl=None):
    """Install pending 001/002 and 005_ai_native_harness in one transaction with a single 0600 backup."""
    ddl = DDL_005_AI if ddl is None else ddl
    path = Path(path).resolve()
    db = sqlite3.connect(path.as_uri() + '?mode=rw', uri=True, timeout=10, isolation_level=None)
    try:
        db.execute('PRAGMA foreign_keys=ON')
        db.execute('BEGIN IMMEDIATE')
        try:
            applied_all(db)
            todo = pending(db)
            has_log = not any(s.startswith('CREATE TABLE schema_migration') for s in missing(db))
            recorded = has_log and db.execute('SELECT 1 FROM schema_migration WHERE name=?',
                                              (NAME_005_AI,)).fetchone() is not None
            if recorded and missing(db, ddl):
                raise ValueError('已登記 migration 但結構不完整')
            if not recorded:
                todo = todo + [(NAME_005_AI, ddl)]
            if not todo:
                db.rollback()
                return 'already_applied'
            for _, statements in todo:
                missing(db, statements)
            backup(path, todo[0][0].split('_', 1)[0])
            for name, statements in todo:
                for statement in missing(db, statements):
                    db.execute(statement)
                if missing(db, statements):
                    raise ValueError('遷移驗證失敗')
                db.execute('INSERT INTO schema_migration VALUES (?,?)', (name, int(time.time())))
            if db.execute('PRAGMA foreign_key_check').fetchone():
                raise ValueError('遷移驗證失敗')
            if db.execute('PRAGMA quick_check').fetchall() != [('ok',)]:
                raise ValueError('遷移驗證失敗')
            db.commit()
            return 'applied'
        except BaseException:
            if db.in_transaction:
                db.rollback()
            raise
    finally:
        db.close()


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('--db', required=True)
    print(NAME_002, ensure_migrated(parser.parse_args().db))
