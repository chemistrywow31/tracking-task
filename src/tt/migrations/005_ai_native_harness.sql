CREATE TABLE harness_task_metrics (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES task(id),
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  first_started_at INTEGER CHECK(first_started_at IS NULL OR first_started_at >= 0),
  last_started_at INTEGER CHECK(last_started_at IS NULL OR last_started_at >= 0),
  active_cursor_at INTEGER CHECK(active_cursor_at IS NULL OR active_cursor_at >= 0),
  last_state_at INTEGER NOT NULL CHECK(last_state_at >= 0),
  last_progress_at INTEGER CHECK(last_progress_at IS NULL OR last_progress_at >= 0),
  completed_at INTEGER CHECK(completed_at IS NULL OR completed_at >= 0),
  active_sec INTEGER NOT NULL DEFAULT 0 CHECK(active_sec >= 0),
  queue_wait_sec INTEGER NOT NULL DEFAULT 0 CHECK(queue_wait_sec >= 0),
  blocked_sec INTEGER NOT NULL DEFAULT 0 CHECK(blocked_sec >= 0),
  stall_sec INTEGER NOT NULL DEFAULT 0 CHECK(stall_sec >= 0),
  rework_count INTEGER NOT NULL DEFAULT 0 CHECK(rework_count >= 0),
  handoff_count INTEGER NOT NULL DEFAULT 0 CHECK(handoff_count >= 0),
  harness_run_count INTEGER NOT NULL DEFAULT 0 CHECK(harness_run_count >= 0),
  harness_switch_count INTEGER NOT NULL DEFAULT 0 CHECK(harness_switch_count >= 0),
  last_harness TEXT CHECK(last_harness IS NULL OR length(last_harness) BETWEEN 1 AND 64),
  harnesses_used_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(harnesses_used_json)),
  updated_at INTEGER NOT NULL CHECK(updated_at >= 0)
);
CREATE INDEX harness_task_metrics_started ON harness_task_metrics(first_started_at);
CREATE INDEX harness_task_metrics_completed ON harness_task_metrics(completed_at);
CREATE TABLE harness_session (
  session_key TEXT PRIMARY KEY NOT NULL CHECK(length(session_key) BETWEEN 1 AND 128),
  task_id TEXT NOT NULL REFERENCES task(id),
  run_id TEXT CHECK(run_id IS NULL OR length(run_id) BETWEEN 1 AND 128),
  harness TEXT NOT NULL CHECK(length(harness) BETWEEN 1 AND 64),
  model TEXT CHECK(model IS NULL OR length(model) BETWEEN 1 AND 128),
  effort TEXT CHECK(effort IS NULL OR length(effort) BETWEEN 1 AND 32),
  role TEXT CHECK(role IS NULL OR length(role) BETWEEN 1 AND 64),
  substrate TEXT CHECK(substrate IS NULL OR length(substrate) BETWEEN 1 AND 64),
  external_session_id TEXT CHECK(external_session_id IS NULL OR length(external_session_id) BETWEEN 1 AND 256),
  handle TEXT CHECK(handle IS NULL OR length(handle) BETWEEN 1 AND 128),
  worktree_path TEXT CHECK(worktree_path IS NULL OR length(worktree_path) BETWEEN 1 AND 1024),
  state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','idle','completed','blocked','lost','closed')),
  lease_until INTEGER CHECK(lease_until IS NULL OR lease_until >= 0),
  started_at INTEGER NOT NULL CHECK(started_at >= 0),
  last_seen_at INTEGER NOT NULL CHECK(last_seen_at >= 0),
  ended_at INTEGER CHECK(ended_at IS NULL OR ended_at >= 0)
);
CREATE INDEX harness_session_task ON harness_session(task_id, state, started_at);
CREATE INDEX harness_session_ext ON harness_session(harness, external_session_id);
CREATE TABLE handoff_packet (
  packet_id TEXT PRIMARY KEY NOT NULL CHECK(length(packet_id) BETWEEN 1 AND 128),
  parent_packet_id TEXT REFERENCES handoff_packet(packet_id),
  task_id TEXT NOT NULL REFERENCES task(id),
  run_id TEXT CHECK(run_id IS NULL OR length(run_id) BETWEEN 1 AND 128),
  group_id TEXT CHECK(group_id IS NULL OR length(group_id) BETWEEN 1 AND 64),
  from_harness TEXT CHECK(from_harness IS NULL OR length(from_harness) BETWEEN 1 AND 64),
  from_role TEXT CHECK(from_role IS NULL OR length(from_role) BETWEEN 1 AND 64),
  to_role TEXT NOT NULL CHECK(length(to_role) BETWEEN 1 AND 64),
  target_harness TEXT CHECK(target_harness IS NULL OR length(target_harness) BETWEEN 1 AND 64),
  packet_sha256 TEXT NOT NULL CHECK(length(packet_sha256) = 64),
  body_json TEXT NOT NULL CHECK(length(CAST(body_json AS BLOB)) BETWEEN 2 AND 4096 AND json_valid(body_json)),
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  consumed_at INTEGER CHECK(consumed_at IS NULL OR consumed_at >= 0),
  consumed_by_session TEXT REFERENCES harness_session(session_key)
);
CREATE INDEX handoff_packet_task ON handoff_packet(task_id, created_at);
CREATE INDEX handoff_packet_group ON handoff_packet(group_id, created_at);
CREATE TABLE hook_delivery (
  harness TEXT NOT NULL CHECK(length(harness) BETWEEN 1 AND 64),
  dedupe_key TEXT NOT NULL CHECK(length(dedupe_key) BETWEEN 1 AND 128),
  raw_event TEXT NOT NULL CHECK(length(raw_event) BETWEEN 1 AND 128),
  canonical_event TEXT CHECK(canonical_event IS NULL OR length(canonical_event) BETWEEN 1 AND 64),
  task_id TEXT REFERENCES task(id),
  run_id TEXT CHECK(run_id IS NULL OR length(run_id) BETWEEN 1 AND 128),
  external_session_id TEXT CHECK(external_session_id IS NULL OR length(external_session_id) BETWEEN 1 AND 256),
  status TEXT NOT NULL CHECK(status IN ('applied','ignored_stale_run','rejected','noop')),
  detail_code TEXT CHECK(detail_code IS NULL OR length(detail_code) BETWEEN 1 AND 64),
  occurred_at INTEGER NOT NULL CHECK(occurred_at >= 0),
  seen_at INTEGER NOT NULL CHECK(seen_at >= 0),
  PRIMARY KEY (harness, dedupe_key)
);
CREATE INDEX hook_delivery_task ON hook_delivery(task_id, seen_at);
CREATE TABLE notification_outbox (
  id TEXT PRIMARY KEY NOT NULL CHECK(length(id) BETWEEN 1 AND 128),
  idempotency_key TEXT NOT NULL UNIQUE CHECK(length(idempotency_key) BETWEEN 1 AND 128),
  task_id TEXT REFERENCES task(id),
  run_id TEXT CHECK(run_id IS NULL OR length(run_id) BETWEEN 1 AND 128),
  packet_id TEXT REFERENCES handoff_packet(packet_id),
  priority TEXT NOT NULL DEFAULT 'P1' CHECK(priority IN ('P0','P1','P2')),
  kind TEXT NOT NULL CHECK(length(kind) BETWEEN 1 AND 64),
  payload_json TEXT NOT NULL CHECK(length(CAST(payload_json AS BLOB)) BETWEEN 2 AND 16384 AND json_valid(payload_json)),
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','sent','acked','dead_letter','obsolete')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  next_attempt_at INTEGER NOT NULL CHECK(next_attempt_at >= 0),
  last_error TEXT CHECK(last_error IS NULL OR length(last_error) <= 512),
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  sent_at INTEGER CHECK(sent_at IS NULL OR sent_at >= 0)
);
CREATE INDEX notification_outbox_due ON notification_outbox(state, priority, next_attempt_at);
CREATE INDEX notification_outbox_task ON notification_outbox(task_id, created_at);
