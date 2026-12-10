CREATE TABLE task_work_scope (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES task(id),
  depends_known INTEGER NOT NULL DEFAULT 0 CHECK(depends_known IN (0,1)),
  pending_parents TEXT NOT NULL DEFAULT '[]' CHECK(length(pending_parents) BETWEEN 2 AND 65536),
  touches TEXT CHECK(touches IS NULL OR length(touches) BETWEEN 2 AND 262144),
  resources TEXT CHECK(resources IS NULL OR length(resources) BETWEEN 2 AND 65536),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  updated_at INTEGER NOT NULL CHECK(updated_at >= 0)
);
CREATE TABLE parallel_request (
  request_id TEXT PRIMARY KEY NOT NULL CHECK(length(request_id) = 36),
  snapshot_hash TEXT NOT NULL CHECK(length(snapshot_hash) BETWEEN 1 AND 128),
  selection_hash TEXT NOT NULL CHECK(length(selection_hash) BETWEEN 1 AND 128),
  payload_hash TEXT NOT NULL CHECK(length(payload_hash) BETWEEN 1 AND 128),
  context_token TEXT NOT NULL CHECK(length(context_token) BETWEEN 1 AND 128),
  harness TEXT NOT NULL CHECK(length(harness) BETWEEN 1 AND 64),
  trigger_source TEXT NOT NULL CHECK(trigger_source IN ('cli','ui','auto')),
  attempt INTEGER NOT NULL CHECK(attempt >= 1),
  status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed','stale','unavailable')),
  queued_at INTEGER NOT NULL CHECK(queued_at >= 0),
  deadline INTEGER NOT NULL CHECK(deadline >= 0),
  lease_holder TEXT CHECK(lease_holder IS NULL OR length(lease_holder) BETWEEN 1 AND 128),
  lease_token TEXT CHECK(lease_token IS NULL OR length(lease_token) BETWEEN 1 AND 128),
  lease_expires_at INTEGER CHECK(lease_expires_at IS NULL OR lease_expires_at >= 0),
  completed_at INTEGER CHECK(completed_at IS NULL OR completed_at >= 0),
  error_code TEXT CHECK(error_code IS NULL OR length(error_code) BETWEEN 1 AND 64),
  alias_map TEXT NOT NULL CHECK(length(alias_map) BETWEEN 2 AND 262144),
  compared_set TEXT NOT NULL CHECK(length(compared_set) BETWEEN 2 AND 262144),
  CHECK(status != 'running' OR (lease_holder IS NOT NULL AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
  UNIQUE(snapshot_hash, harness, selection_hash, attempt)
);
CREATE INDEX parallel_request_status ON parallel_request(status, deadline);
CREATE TABLE parallel_judgment (
  assessment_id TEXT NOT NULL CHECK(length(assessment_id) BETWEEN 1 AND 64),
  task_id TEXT NOT NULL REFERENCES task(id),
  subject_key TEXT NOT NULL CHECK(length(subject_key) BETWEEN 1 AND 128),
  judged_by TEXT NOT NULL CHECK(length(judged_by) BETWEEN 1 AND 64),
  snapshot_hash TEXT NOT NULL CHECK(length(snapshot_hash) BETWEEN 1 AND 128),
  verdict TEXT NOT NULL CHECK(verdict IN ('can_parallel','must_serial','unknown')),
  reason TEXT NOT NULL CHECK(length(reason) BETWEEN 2 AND 65536),
  judged_at INTEGER NOT NULL CHECK(judged_at >= 0),
  request_id TEXT REFERENCES parallel_request(request_id),
  PRIMARY KEY (assessment_id, task_id, subject_key, judged_by)
);
CREATE INDEX parallel_judgment_task ON parallel_judgment(task_id, snapshot_hash);
CREATE INDEX parallel_judgment_request ON parallel_judgment(request_id);
CREATE TABLE spec_delivery (
  task_id TEXT NOT NULL REFERENCES task(id),
  spec_run_id TEXT NOT NULL CHECK(length(spec_run_id) BETWEEN 1 AND 128),
  version INTEGER NOT NULL CHECK(version >= 1),
  slug TEXT NOT NULL CHECK(length(slug) BETWEEN 1 AND 128),
  spec_path TEXT NOT NULL CHECK(length(spec_path) BETWEEN 1 AND 1024),
  work_root TEXT NOT NULL CHECK(length(work_root) BETWEEN 1 AND 64),
  input_rev INTEGER NOT NULL CHECK(input_rev >= 0),
  baseline_hash TEXT CHECK(baseline_hash IS NULL OR length(baseline_hash) = 64),
  session_fingerprint TEXT CHECK(session_fingerprint IS NULL OR length(session_fingerprint) BETWEEN 1 AND 128),
  signal_id TEXT CHECK(signal_id IS NULL OR length(signal_id) BETWEEN 1 AND 128),
  signal_at INTEGER CHECK(signal_at IS NULL OR signal_at >= 0),
  artifact_hash TEXT CHECK(artifact_hash IS NULL OR length(artifact_hash) = 64),
  gate_input TEXT CHECK(gate_input IS NULL OR length(gate_input) BETWEEN 2 AND 65536),
  policy_hash TEXT CHECK(policy_hash IS NULL OR length(policy_hash) BETWEEN 1 AND 128),
  gate_codes TEXT CHECK(gate_codes IS NULL OR length(gate_codes) BETWEEN 2 AND 4096),
  result_class TEXT CHECK(result_class IS NULL OR length(result_class) BETWEEN 1 AND 64),
  status TEXT NOT NULL CHECK(status IN ('bound','received','verified','gated','deferred','ready','superseded')),
  gate_challenge TEXT CHECK(gate_challenge IS NULL OR length(gate_challenge) BETWEEN 1 AND 128),
  challenge_used_at INTEGER CHECK(challenge_used_at IS NULL OR challenge_used_at >= 0),
  approval_digest TEXT CHECK(approval_digest IS NULL OR length(approval_digest) BETWEEN 1 AND 4096),
  ready_rev INTEGER CHECK(ready_rev IS NULL OR ready_rev >= 1),
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  updated_at INTEGER NOT NULL CHECK(updated_at >= 0),
  CHECK(status NOT IN ('verified','gated','deferred','ready') OR artifact_hash IS NOT NULL),
  CHECK(status != 'ready' OR ready_rev IS NOT NULL),
  UNIQUE(task_id, spec_run_id, version)
);
CREATE INDEX spec_delivery_status ON spec_delivery(status, task_id);
CREATE TABLE spec_receipt (
  source TEXT NOT NULL CHECK(length(source) BETWEEN 1 AND 64),
  receipt_id TEXT NOT NULL CHECK(length(receipt_id) BETWEEN 1 AND 128),
  task_id TEXT NOT NULL REFERENCES task(id),
  spec_run_id TEXT NOT NULL CHECK(length(spec_run_id) BETWEEN 1 AND 128),
  version INTEGER CHECK(version IS NULL OR version >= 1),
  fingerprint TEXT CHECK(fingerprint IS NULL OR length(fingerprint) BETWEEN 1 AND 128),
  status TEXT NOT NULL CHECK(length(status) BETWEEN 1 AND 32),
  failure_code TEXT CHECK(failure_code IS NULL OR length(failure_code) BETWEEN 1 AND 64),
  retry_at INTEGER CHECK(retry_at IS NULL OR retry_at >= 0),
  first_seen_at INTEGER NOT NULL CHECK(first_seen_at >= 0),
  last_seen_at INTEGER NOT NULL CHECK(last_seen_at >= 0),
  PRIMARY KEY (source, receipt_id)
);
CREATE INDEX spec_receipt_retry ON spec_receipt(status, retry_at);
CREATE INDEX spec_receipt_task ON spec_receipt(task_id, spec_run_id, version)
