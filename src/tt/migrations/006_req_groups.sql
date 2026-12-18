CREATE TABLE req_group (
  id TEXT PRIMARY KEY NOT NULL CHECK(length(id) BETWEEN 1 AND 64),
  project TEXT NOT NULL CHECK(length(project) BETWEEN 1 AND 64),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 120),
  refined_spec TEXT NOT NULL DEFAULT '' CHECK(length(refined_spec) <= 32768),
  original_quote TEXT NOT NULL DEFAULT '' CHECK(length(original_quote) <= 32768),
  split_criteria TEXT NOT NULL DEFAULT '' CHECK(length(split_criteria) <= 8192),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('draft','active','done','archived')),
  priority INTEGER NOT NULL DEFAULT 2 CHECK(typeof(priority)='integer' AND priority BETWEEN 0 AND 3),
  sort_key REAL NOT NULL DEFAULT 0,
  source_channel TEXT CHECK(source_channel IS NULL OR length(source_channel) BETWEEN 1 AND 64),
  rev INTEGER NOT NULL DEFAULT 1 CHECK(typeof(rev)='integer' AND rev >= 1),
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  updated_at INTEGER NOT NULL CHECK(updated_at >= 0)
);
CREATE TABLE req_group_task (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES task(id),
  group_id TEXT NOT NULL REFERENCES req_group(id),
  split_rationale TEXT NOT NULL DEFAULT '' CHECK(length(split_rationale) <= 1024),
  pr_order INTEGER NOT NULL DEFAULT 0 CHECK(typeof(pr_order)='integer' AND pr_order >= 0),
  role TEXT CHECK(role IS NULL OR role IN ('spec','impl','test','docs','ops','review','chore')),
  attached_at INTEGER NOT NULL CHECK(attached_at >= 0),
  updated_at INTEGER NOT NULL CHECK(updated_at >= 0)
);
CREATE TABLE task_metrics (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES task(id),
  created_at INTEGER CHECK(created_at IS NULL OR created_at >= 0),
  created_at_source TEXT NOT NULL DEFAULT 'unknown' CHECK(created_at_source IN ('exact','first_event','unknown')),
  started_at INTEGER CHECK(started_at IS NULL OR started_at >= 0),
  closed_at INTEGER CHECK(closed_at IS NULL OR closed_at >= 0),
  state_entered_at INTEGER CHECK(state_entered_at IS NULL OR state_entered_at >= 0),
  last_progress_at INTEGER CHECK(last_progress_at IS NULL OR last_progress_at >= 0),
  active_run_sec INTEGER CHECK(active_run_sec IS NULL OR active_run_sec >= 0),
  active_segment_since INTEGER CHECK(active_segment_since IS NULL OR active_segment_since >= 0),
  blocked_sec INTEGER CHECK(blocked_sec IS NULL OR blocked_sec >= 0),
  blocked_segment_since INTEGER CHECK(blocked_segment_since IS NULL OR blocked_segment_since >= 0),
  dispatch_count INTEGER NOT NULL DEFAULT 0 CHECK(dispatch_count >= 0),
  review_rounds INTEGER NOT NULL DEFAULT 0 CHECK(review_rounds >= 0),
  handoff_count INTEGER NOT NULL DEFAULT 0 CHECK(handoff_count >= 0),
  last_harness TEXT CHECK(last_harness IS NULL OR length(last_harness) BETWEEN 1 AND 64),
  metrics_quality TEXT NOT NULL DEFAULT 'unknown' CHECK(metrics_quality IN ('exact','backfilled','partial','unknown')),
  updated_at INTEGER NOT NULL CHECK(updated_at >= 0)
);
CREATE INDEX req_group_order ON req_group(status, priority, sort_key, id);
CREATE INDEX req_group_project ON req_group(project, status, priority, id);
CREATE INDEX req_group_task_group ON req_group_task(group_id, pr_order, task_id);
CREATE INDEX task_metrics_started ON task_metrics(started_at);
CREATE INDEX task_metrics_closed ON task_metrics(closed_at);
