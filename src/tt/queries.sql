-- ① 可派未派，含通知原 term 的後續工單。
SELECT t.id, t.project, t.rev, t.next_action, t.term FROM task t
WHERE t.paused=0 AND t.state='ready'
  AND NOT EXISTS (SELECT 1 FROM unmet u WHERE u.child=t.id);

-- ② SAVED 未接續。先由腳本查 runner 與交接檔，再決定處置。
SELECT id, rev, term, handoff_ref, runner FROM task
WHERE paused=0 AND state='saved' AND check_at<=:now;

-- ③ 逾期無實質進展。派工等回執另用短期限，避免重開 term。
SELECT id, rev, state, last_at, next_action FROM task
WHERE paused=0 AND check_at<=:now AND
  ((state='running' AND last_at<=:now-:running_timeout) OR state IN ('claiming','blocked'));

-- ④ 本次里程碑解鎖哪些項目。MERGED、READY-LOCAL 共用此查詢。
SELECT DISTINCT t.id, t.rev, t.next_action FROM dep d JOIN task t ON t.id=d.child
WHERE d.parent=:parent AND d.needs=:kind AND d.scope=:scope AND t.state='waiting'
  AND NOT EXISTS (SELECT 1 FROM unmet u WHERE u.child=t.id);

-- ⑤ 卡片逾期未回。只傳卡號、範圍與期限，需要發卡才取選項。
SELECT c.task_id, c.id, c.rev, c.action_scope, c.due_at FROM card c JOIN task t ON t.id=c.task_id
WHERE t.paused=0 AND status='open' AND due_at<=:now;

-- ⑥ 在 BEGIN IMMEDIATE 交易中領取，依專案輪替起點及專案內順位排序。
WITH candidates AS (
 SELECT w.rowid AS wid, t.project,
 row_number() OVER (PARTITION BY t.project ORDER BY t.priority,retry_at,w.rowid) AS rank
 FROM wake w JOIN task t ON t.id=w.task_id
 LEFT JOIN task_draft d ON d.task_id=t.id
 WHERE ((w.reason!='DRAFT_READY' AND t.paused=0) OR
        (w.reason='DRAFT_READY' AND d.status='ready' AND w.condition_key='draft:v'||d.ready_version))
   AND retry_at<=:now AND (delivery='pending' OR (delivery='leased' AND lease_until<=:now))
)
SELECT wid FROM candidates ORDER BY rank, project<=:previous,project LIMIT 10;

-- ⑦ 草稿交接版本。
SELECT task_id,ready_version,ready_hash FROM task_draft WHERE status='ready';

-- ⑧ 規格關卡開放中的任務（只在已安裝 003 時使用）。開放 gate 的任務不產生 ready 喚醒、不能派工或推進。
SELECT DISTINCT task_id FROM spec_delivery WHERE status='gated';
