CREATE TABLE project (
  id TEXT PRIMARY KEY NOT NULL CHECK(length(id) BETWEEN 1 AND 64),
  label TEXT NOT NULL DEFAULT '' CHECK(length(label) <= 80),
  description TEXT NOT NULL DEFAULT '' CHECK(length(description) <= 240),
  workspace_alias TEXT CHECK(workspace_alias IS NULL OR length(workspace_alias) BETWEEN 1 AND 64),
  archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX project_active ON project(archived, id);
