ALTER TABLE task ADD COLUMN priority INTEGER NOT NULL DEFAULT 2 CHECK(typeof(priority)='integer' AND priority BETWEEN 0 AND 3);
ALTER TABLE task ADD COLUMN sort_key REAL NOT NULL DEFAULT 0;
ALTER TABLE task ADD COLUMN paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1));
ALTER TABLE task ADD COLUMN paused_at INTEGER CHECK(paused=1 OR paused_at IS NULL);
ALTER TABLE task ADD COLUMN ui_rev INTEGER NOT NULL DEFAULT 0 CHECK(ui_rev>=0);
CREATE TABLE task_draft (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES task(id),
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('editing','ready','consumed')),
  draft_rev INTEGER NOT NULL DEFAULT 0 CHECK(draft_rev>=0),
  ready_version INTEGER NOT NULL DEFAULT 0 CHECK(ready_version>=0),
  ready_hash TEXT,
  ready_at INTEGER,
  consumed_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE schema_migration (name TEXT PRIMARY KEY NOT NULL, applied_at INTEGER NOT NULL);
CREATE INDEX task_ui_order ON task(priority,sort_key,id);
CREATE INDEX draft_status ON task_draft(status,task_id);
CREATE INDEX event_timeline ON event(task_id,happened_at);
