CREATE TABLE task_event_cursor (
  cursor INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL, project TEXT NOT NULL,
  source TEXT NOT NULL, kind TEXT NOT NULL, happened_at INTEGER NOT NULL,
  rev INTEGER, origin TEXT, causation_id TEXT,
  idempotency_key TEXT UNIQUE, receipt_json TEXT
);
CREATE INDEX task_event_by_task ON task_event_cursor(task_id, cursor);
CREATE INDEX task_event_by_project ON task_event_cursor(project, cursor);

CREATE TRIGGER task_event_cursor_after_insert
AFTER INSERT ON event
WHEN NEW.task_id IS NOT NULL
BEGIN
  INSERT INTO task_event_cursor (task_id, project, source, kind, happened_at)
  SELECT NEW.task_id, t.project, NEW.source, NEW.kind, NEW.happened_at
  FROM task t
  WHERE t.id = NEW.task_id;
END;
