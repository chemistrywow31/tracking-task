"""Source inventory, fingerprint drift and the read-only register export.

Which files are watched is local data: the private profile's ``sources`` block
names the roots, approved files and globs. Without it, scanning is disabled and
the daily comparison is skipped, so no source is ever reported as vanished.
"""
import argparse
import datetime as dt
import hashlib
import json
import re
import sys
import time
from pathlib import Path

from . import paths

UNKNOWN = '待核對：來源缺本輪派工或結案憑據'
TPE = dt.timezone(dt.timedelta(hours=8))
NAME = re.compile(r'[A-Za-z0-9_-]+\.md')


def core():
    from . import cli
    return vars(cli)


def digest(value):
    return hashlib.sha256(json.dumps([value], ensure_ascii=False).encode()).hexdigest()


def fingerprint(text):
    return hashlib.sha256(text.encode()).hexdigest()


def fingerprints(sources):
    result = {}
    for name, raw in sources:
        text = raw.decode("utf-8").replace("\r\n", "\n").replace("\r", "\n")
        result[name] = fingerprint(text)
    return result


class Sources:
    """Map approved files to stable relative keys (``<prefix><relative path>``)."""

    def __init__(self, config):
        self.roots = [(prefix, Path(base).expanduser()) for prefix, base in config['roots']]
        self.aliases = {prefix: [Path(p).expanduser() for p in targets]
                        for prefix, targets in config.get('aliases', {}).items()}
        self.rename = config.get('rename', [])
        self.config = config

    def key(self, path):
        for prefix, base in self.roots:
            if not path.is_relative_to(base):
                continue
            allowed = self.aliases.get(prefix)
            if allowed is not None and base.resolve() not in [base, *allowed]:
                raise ValueError('unexpected source root location')
            if path.resolve() != base.resolve()/path.relative_to(base):
                raise ValueError('source path crosses a link')
            relative = str(path.relative_to(base))
            for rule_prefix, term, new_prefix in self.rename:
                if rule_prefix == prefix and term in relative.lower():
                    relative = new_prefix + fingerprint(relative)[:10] + '.md'
            return prefix + relative
        raise ValueError('source outside approved tree')

    def base(self, prefix):
        return dict(self.roots)[prefix]

    def paths(self, now):
        found = set()
        for key in self.config.get('files', []):
            prefix = next(p for p, _ in sorted(self.roots, key=lambda r: -len(r[0])) if key.startswith(p))
            found.add(self.base(prefix)/key[len(prefix):])
        for prefix, pattern in self.config.get('globs', []):
            found.update(p for p in self.base(prefix).glob(pattern) if NAME.fullmatch(p.name))
        month = dt.datetime.fromtimestamp(now, TPE).strftime('%Y%m')
        names = set(self.config.get('monthly_names', []))
        for prefix, pattern in self.config.get('monthly', []):
            found.update(p for p in self.base(prefix).glob(pattern.replace('{month}', month)) if p.name in names)
        return found


class Inventory:
    def __init__(self, sources=None):
        self.sources = sources
        self.tasks = {}
        self.refs = {}
        self.edges = []
        self.files = {}

    def read(self, path):
        src = self.sources.key(path)
        body = path.read_text(encoding='utf-8', errors='replace')
        self.files[src] = fingerprint(body)
        return body

    def add(self, src, anchor, body, task, title, project, state='blocked', step=UNKNOWN, term=None, at=None):
        self.refs[src, anchor, task] = fingerprint(body)
        self.tasks.setdefault(task, (project, title, state, step, term, at))

    def edge(self, child, parent, kind='MERGED'):
        self.edges.append((child, parent, kind, parent+'-r1'))


def configured():
    config = paths.profile.get('sources')
    return Sources(config) if isinstance(config, dict) and config.get('roots') else None


def scan_files(now=None):
    """Fingerprint approved names, or return None when no source list is configured."""
    sources = configured()
    if sources is None:
        return None
    snapshot = Inventory(sources)
    for path in sources.paths(int(time.time()) if now is None else now):
        if path.is_file() and not path.is_symlink():
            snapshot.read(path)
    return snapshot


def load(db, inv, now, driver=None):
    c = core()
    driver = driver or paths.driver
    tomorrow = dt.datetime.fromtimestamp(now, TPE).replace(hour=9, minute=0, second=0, microsecond=0)
    if tomorrow.timestamp() <= now:
        tomorrow += dt.timedelta(days=1)
    added = 0
    for task, (proj, title, state, step, term, at) in inv.tasks.items():
        last = at or now
        check = (int(tomorrow.timestamp()) if state == 'blocked' else
                 last+c['LIMIT']['running'] if state == 'running' else last)
        added += db.execute("""INSERT INTO task(id,project,title,state,driver,term,run_id,next_action,
            last_action,last_at,check_at,baseline) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING""",
            (task, proj, title, state, 'cc' if state == 'running' else driver, term, task+'-r1', step,
             '合併憑據' if step.startswith('本機 origin/main') else '派工紀錄' if at else '來源登錄',
             last, check, now)).rowcount
    for key, fprint in inv.refs.items():
        db.execute('INSERT OR IGNORE INTO source_ref VALUES (?,?,?,?)', (*key, fprint))
    for edge in inv.edges:
        db.execute('INSERT OR IGNORE INTO dep VALUES (?,?,?,?)', edge)
    for src, fprint in inv.files.items():
        if not c['cursor'](db, 'file/'+src):
            c['advance'](db, 'file/'+src, fprint)
    return added


def difference(db, files, now, project_rules=None, default_project=None, driver=None):
    """Call inside the caller's transaction, using ordered local project rules."""
    if isinstance(files, Inventory):
        files = files.files
    rules = paths.profile.get('source_rules', []) if project_rules is None else project_rules
    default_project = default_project or paths.profile.get('default_project', 'general')
    driver = driver or paths.driver
    previous = {key[5:]: value for key, value in db.execute(
        "SELECT source,position FROM cursor WHERE source LIKE 'file/%'")}
    for source in sorted(previous.keys() | files.keys()):
        fprint = files.get(source, "missing")
        if previous.get(source) == fprint:
            continue
        project = next((project for pattern, project in rules if pattern in source), default_project)
        task = project + "-source-" + digest(source)[:12]
        existing = db.execute("SELECT rev FROM task WHERE id=?", (task,)).fetchone()
        if existing:
            changed = db.execute("""UPDATE task SET rev=rev+1, state='blocked',
                last_action='來源差異',last_at=?,check_at=? WHERE id=? AND rev=?""",
                (now, now, task, existing[0])).rowcount
            if changed != 1:
                raise ValueError("task revision changed")
        else:
            db.execute("""INSERT INTO task(id,project,title,state,driver,next_action,last_action,last_at,check_at)
                VALUES (?,?,?,'blocked',?,'待核對：比對新增、異動或消失的來源項','來源差異',?,?)""",
                (task, project, Path(source).stem + " 差異", driver, now, now))
        db.execute("INSERT OR REPLACE INTO source_ref VALUES (?,?,?,?)", (source, "來源差異", task, fprint))
        db.execute("INSERT OR REPLACE INTO cursor VALUES (?,?)", ("file/"+source, fprint))


def inventory_from_json(path, sources=None):
    """Load a reviewed site inventory: {"tasks": [...], "refs": [...], "edges": [...]}."""
    data = json.loads(Path(path).read_text(encoding='utf-8'))
    inv = Inventory(sources)
    for t in data.get('tasks', []):
        inv.tasks.setdefault(t['id'], (t['project'], t['title'], t.get('state', 'blocked'),
                                       t.get('step', UNKNOWN), t.get('term'), t.get('at')))
    for r in data.get('refs', []):
        inv.refs[r['source'], r['anchor'], r['task']] = r['fingerprint']
    for e in data.get('edges', []):
        inv.edge(e['child'], e['parent'], e.get('kind', 'MERGED'))
    return inv


def export(db, now):
    c = core()

    def fmt(at):
        return dt.datetime.fromtimestamp(at, TPE).strftime('%m-%d %H:%M')
    rows = db.execute('SELECT * FROM task ORDER BY project,state,id').fetchall()
    out = ['# 任務登錄表', '', f'台北時間 {fmt(now)}。正式資料庫共 {len(rows)} 項。「來源登錄」的時間為首次觀察時間。', '']
    counts = {r[0]: r[1] for r in db.execute('SELECT state,count(*) FROM task GROUP BY state')}
    out += [' | '.join(k+' '+str(v) for k, v in sorted(counts.items())), '']
    for project in sorted({r['project'] for r in rows}):
        out += ['## '+project, '', '| ID | 項目 | 狀態 | driver / term | 等待條件 | 最後動作（台北） | 下一步 |',
                '|---|---|---|---|---|---|---|']
        for r in rows:
            if r['project'] != project:
                continue
            deps = [' '.join(x) for x in db.execute('SELECT parent,needs,scope FROM unmet WHERE child=?', (r['id'],))]
            cols = [r['id'], r['title'], r['state'], r['driver']+' '+(r['term'] or ''),
                    '、'.join(deps) or r['wait_for'] or '—', fmt(r['last_at'])+' '+r['last_action'], r['next_action']]
            out.append('| '+' | '.join(str(v).replace('|', '／') for v in cols)+' |')
        out.append('')
    out += ['## 五項唯讀查詢', '', '第四項以各已知依賴的 parent、kind、scope 分別查詢，合併列出命中。', '']
    for i, title in enumerate(['可派未派', 'SAVED 待接續', '逾期無進展／待核對', '里程碑可解鎖', '逾期卡片'], 1):
        if i == 4:
            result = [r for parent, kind, scope in db.execute('SELECT DISTINCT parent,needs,scope FROM dep')
                      for r in c['query'](db, i, now, parent=parent, kind=kind, scope=scope)]
        else:
            result = c['query'](db, i, now)
        out += ['### '+str(i)+' '+title+'（'+str(len(result))+'）', '']
        out += ['- '+' · '.join(str(v) for v in r if v is not None) for r in result] or ['無命中。']
        out.append('')
    out += ['## 待核對', '', '| ID | 核對原因 | 再查（台北） |', '|---|---|---|']
    out += ['| '+r['id']+' | '+r['next_action']+' | '+fmt(r['check_at'])+' |' for r in rows if r['state'] == 'blocked']
    out += ['', '## 匯入來源', '', '範圍為本機設定檔列出的已核准來源。下表列出實際對應項數；0 表示掃描時未辨識到明確待辦。',
            '', '| 來源 | 對應項數 |', '|---|---:|']
    out += ['| '+src[5:]+' | '+str(n)+' |' for src, n in db.execute("""SELECT c.source,count(DISTINCT r.task_id) FROM cursor c
       LEFT JOIN source_ref r ON r.source=substr(c.source,6) WHERE c.source LIKE 'file/%' GROUP BY c.source ORDER BY c.source""")]
    return '\n'.join(out)+'\n'


def main(argv=None):
    c = core()
    p = argparse.ArgumentParser(prog='import-existing', description=__doc__.splitlines()[0])
    p.add_argument('--db', default=c['DEFAULT_DB'])
    p.add_argument('--export', action='store_true', help='print Markdown without modifying database')
    p.add_argument('--inventory', help='reviewed site inventory JSON to load (initial import)')
    a = p.parse_args(argv)
    now = int(time.time())
    if a.export:
        db = c['connect'](a.db, True)
        db.execute('BEGIN')
        print(export(db, now), end='')
        return
    if not a.inventory:
        sys.exit('import-existing: initial import needs a reviewed --inventory file')
    inv = inventory_from_json(a.inventory, configured())
    db = c['connect'](a.db, False)
    with c['transaction'](db):
        print('新增任務', load(db, inv, now))


if __name__ == '__main__':
    main()
