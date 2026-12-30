"""Create synthetic tracker data inside a caller-owned temporary directory."""
import json
import os
from pathlib import Path
import sqlite3
import sys
import time

SRC = Path(__file__).resolve().parents[1]/'src'
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))
from tt import groups as groups_module, metrics as metrics_module, migrate as migrate_module  # noqa: E402
from tt.ui import store as store_module  # noqa: E402
ROOT = SRC/'tt'
groups = vars(groups_module)
metrics = vars(metrics_module)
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
            db.execute("INSERT INTO event VALUES ('fixture',?,?,NULL,'add',?,?,NULL)",(f'{key}:add',key,now-86400-i*600,now))
            if states[i%10] in ('claiming','running','saved','review','decision','blocked','closed'):
                db.execute("INSERT INTO event VALUES ('fixture',?,?,?,'dispatch',?,?,NULL)",(f'{key}:disp',key,f'r-{i+1}',now-43200-i*300,now))
            if states[i%10] in ('review','closed'):
                db.execute("INSERT INTO event VALUES ('fixture',?,?,?,'DONE',?,?,NULL)",(f'{key}:done',key,f'r-{i+1}',now-36000-i*300,now))
            if states[i%10] == 'blocked':
                db.execute("INSERT INTO event VALUES ('fixture',?,?,?,'BLOCKED',?,?,NULL)",(f'{key}:blk',key,f'r-{i+1}',now-18000-i*300,now))
            if states[i%10] == 'saved':
                db.execute("INSERT INTO event VALUES ('fixture',?,?,?,'SAVED',?,?,NULL)",(f'{key}:save',key,f'r-{i+1}',now-14400-i*300,now))
            if states[i%10] == 'closed':
                db.execute("INSERT INTO event VALUES ('fixture',?,?,?,'merged',?,?,NULL)",(f'{key}:mrg',key,f'r-{i+1}',now-i*600,now))
                db.execute("INSERT INTO milestone VALUES (?,'MERGED','main',?,?)",(key,f'{0xa1b2c30+i:07x}',now-i*600))
        db.execute("INSERT INTO dep VALUES ('LAB-02','LAB-01','試作完成','紙船')")
        decision_cards = [
            (
                'card-lab-08',
                'LAB-08',
                'decision',
                '星圖下輪展示要採高對比深海藍，還是柔和米白紙感配色？',
                json.dumps([
                    {'label': '深海藍高對比', 'detail': '夜間看板與遠距離檢視辨識度最高，與現有星軌圖標最協調', 'recommended': True},
                    {'label': '暖米白紙感', 'detail': '適合印刷展板，但深色介面下卡片邊界較柔和', 'recommended': False},
                    {'label': '雙主題同時輸出', 'detail': '需多一輪校色與樣本驗收，時程增加半天', 'recommended': False},
                ], ensure_ascii=False),
                '深海藍高對比',
                '基準座標已完成歸檔，星圖樣品印刷檢核（LAB-17）與原型比對（LAB-05）皆等待主視覺配色定案後才能進入量產樣張。',
                '若未於期限前拍板，先暫緩印刷打樣並保留既有基準配色。',
                'open',
                None,
                now + 7200,
                1,
                None,
            ),
            (
                'card-lab-18',
                'LAB-18',
                'decision',
                '陶坊第二批釉色試作要優先送測高溫霧面釉，還是雙釉並行燒製？',
                json.dumps([
                    {'label': '優先高溫霧面釉', 'detail': '單爐風險低，今天內就能拿到第一批耐溫曲線數據', 'recommended': True},
                    {'label': '霧面＋亮面並行', 'detail': '一次比較兩組釉色，但窯位排程需往後順延一天', 'recommended': False},
                ], ensure_ascii=False),
                '優先高溫霧面釉',
                '第一批窯溫交接筆記已保存，實驗窯空檔可安排下一輪測試，需先決定送測批次策略。',
                '逾期未確認則先排入下一工作日標準單釉試燒。',
                'open',
                None,
                now + 10800,
                1,
                None,
            ),
        ]
        db.executemany(
            'INSERT INTO card(id,task_id,action_scope,question,options,advice,reason,fallback,status,answer,due_at,rev,used_at) '
            'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
            decision_cards,
        )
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
        migrate['ensure_req_groups'](path)
        demo_groups = [
            ('grp-paper-boat','paper','紙船展覽原型與展示準備',1,
             '收斂展示樣品規格、驗證第二輪試作並整理佈展清單。',
             '先把紙船展示樣品的尺寸與材料測試整理成一份清單，分步送審確認。',
             '先落歸檔基線與送審樣品，再補試作測試與展示文件。',
             [('LAB-10','先完成基礎紀錄與規格基線',10,'spec'),('LAB-07','展示樣品送審驗證尺寸與外觀',20,'impl'),
              ('LAB-04','記錄第二輪試作測試條件',30,'test'),('LAB-13','整理展示場地交接清單',40,'docs')]),
            ('grp-atlas-chart','atlas','星圖校準與配色拍板',1,
             '完成基準座標歸檔、敲定主視覺配色並比對原型印刷細節。',
             '星圖這批要先把配色拍板，再對齊印刷樣品和原型差異。',
             '依序完成歸檔、配色拍板、印刷檢查與原型比對。',
             [('LAB-20','收斂基準座標歸檔',10,'spec'),('LAB-08','確認下輪主視覺配色方案',20,'review'),
              ('LAB-17','檢核星圖樣品印刷細節',30,'impl'),('LAB-05','比對原型與量產差異',40,'impl')]),
            ('grp-clay-kiln','clay','陶坊釉料測試與試作收斂',2,
             '追蹤耐溫測試阻礙並收斂兩批釉色原型差異。',
             '陶坊釉料測試卡住的時候先保留交接筆記，再繼續比對兩批樣品。',
             '優先解除材料測試阻礙，再接續交接與原型比對。',
             [('LAB-09','等待材料耐溫測試回報',10,'test'),('LAB-06','整理交接筆記保留窯溫參數',20,'impl'),
              ('LAB-15','比對兩批原型釉色差異',30,'impl')]),
        ]
        for gid, proj, title, prio, spec, quote, crit, members in demo_groups:
            groups['create_group'](db, group_id=gid, project=proj, title=title, refined_spec=spec,
                                   original_quote=quote, split_criteria=crit, priority=prio,
                                   status='active', source='fixture', now=now-86400)
            for tid, rat, order, role in members:
                groups['attach_tasks'](db, gid, [tid], split_rationale=rat, pr_order=order, role=role,
                                       source='fixture', now=now-86000)
        metrics['backfill_all'](db, now=now)
        db.commit()
    finally:
        db.close()
    return path
