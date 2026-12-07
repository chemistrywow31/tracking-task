"""Create synthetic tracker data inside a caller-owned temporary directory."""
import os
from pathlib import Path
import sqlite3
import sys
import time

SRC = Path(__file__).resolve().parents[1]/'src'
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))
from tt import migrate as migrate_module  # noqa: E402
from tt.ui import store as store_module  # noqa: E402
ROOT = SRC/'tt'
migrate = vars(migrate_module)
store = vars(store_module)


def make_fixture_db(directory):
    path = Path(directory) / 'fixture.sqlite3'
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    os.close(fd)
    db = sqlite3.connect(path)
    now = int(time.time())
    try:
        db.executescript((ROOT / 'schema.sql').read_text())
        migrate['ensure_migrated'](path)
        states = 'draft waiting ready claiming running saved review decision blocked closed'.split()
        projects = [('paper','紙船'),('atlas','星圖'),('clay','陶坊')]
        titles = ['整理設計草圖','核對樣本尺寸','準備第二輪試作','記錄測試條件','比對原型差異',
                  '整理交接筆記','檢查展示樣品','確認下輪配色','等待材料測試','歸檔製作紀錄']
        for i in range(20):
            project,label = projects[i%3]
            key = f'LAB-{i+1:02}'
            db.execute("""INSERT INTO task(id,project,title,state,driver,next_action,last_action,last_at,
                check_at,priority,paused,paused_at,term) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (key,project,label+'・'+titles[i%10],states[i%10],'dispatcher','確認試作紀錄','已更新樣本',
                 now-i*600,now+86400,i%4,int(i in (1,4)),now if i in (1,4) else None,f'demo-{i+1:02}'))
            db.execute("INSERT INTO event VALUES ('fixture',?,?,NULL,'sample_update',?,?,NULL)",(key,key,now-i*600,now))
        db.execute("INSERT INTO dep VALUES ('LAB-02','LAB-01','試作完成','紙船')")
        for i,status in enumerate(('editing','ready','ready','consumed'),1):
            body = store['TEMPLATE']+'確認虛構樣本的展示順序。\n'
            key = f'LAB-{i:02}'
            ready = status!='editing'
            db.execute('INSERT INTO task_draft VALUES (?,?,?,?,?,?,?,?,?)',
                       (key,body,status,1,int(ready),store['digest'](body) if ready else None,
                        now if ready else None,now if status=='consumed' else None,now))
            if ready:
                store['insert_wake'](db,key,1,now)
                if i>2:
                    db.execute("UPDATE wake SET delivery=?,batch_id='demo',attempts=1,leased_at=?,lease_until=? WHERE task_id=?",
                               ('acked' if i==4 else 'leased',now,now+3600,key))
        db.commit()
    finally:
        db.close()
    return path
