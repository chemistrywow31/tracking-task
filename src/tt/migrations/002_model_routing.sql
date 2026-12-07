ALTER TABLE task ADD COLUMN segment TEXT CHECK(segment IS NULL OR segment IN ('spec','dev','ship'));
CREATE TABLE task_model (
  task_id TEXT NOT NULL REFERENCES task(id),
  segment TEXT NOT NULL CHECK(segment IN ('spec','dev','ship')),
  harness TEXT NOT NULL CHECK(length(harness) BETWEEN 1 AND 64),
  model TEXT NOT NULL CHECK(length(model) BETWEEN 1 AND 128),
  effort TEXT NOT NULL CHECK(length(effort) BETWEEN 1 AND 32),
  origin TEXT NOT NULL CHECK(origin IN ('default','ui','cli')),
  default_rule TEXT CHECK(origin!='default' OR default_rule IS NOT NULL),
  catalog_version TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, segment)
);
CREATE TABLE model_claim (
  task_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  condition_key TEXT NOT NULL,
  segment TEXT NOT NULL CHECK(segment IN ('spec','dev','ship')),
  status TEXT NOT NULL CHECK(status IN ('locked','blocked')),
  harness TEXT,
  model TEXT,
  effort TEXT,
  resolved_model TEXT,
  cli_model TEXT,
  launch_args TEXT,
  origin TEXT CHECK(origin IS NULL OR origin IN ('default','ui','cli')),
  catalog_version TEXT,
  catalog_sha256 TEXT,
  error_code TEXT,
  first_batch_id TEXT NOT NULL,
  claimed_at INTEGER NOT NULL,
  locked_at INTEGER,
  run_id TEXT,
  requested_harness TEXT,
  requested_model TEXT,
  requested_effort TEXT,
  fallback_index INTEGER CHECK(fallback_index IS NULL OR fallback_index BETWEEN 0 AND 8),
  fallback_reason TEXT,
  fallback_eval TEXT,
  on_unknown TEXT CHECK(on_unknown IS NULL OR on_unknown IN ('switch','keep','ask')),
  quota_state TEXT CHECK(quota_state IS NULL OR quota_state IN ('ok','low','exhausted','unknown')),
  quota_source TEXT,
  quota_checked_at INTEGER,
  needs_manual INTEGER NOT NULL DEFAULT 0 CHECK(needs_manual IN (0,1)),
  CHECK(fallback_index IS NULL OR (status='locked' AND requested_harness IS NOT NULL AND requested_model IS NOT NULL
        AND requested_effort IS NOT NULL AND fallback_reason IS NOT NULL AND fallback_eval IS NOT NULL)),
  CHECK((requested_harness IS NULL) = (fallback_eval IS NULL)),
  CHECK((status='locked' AND harness IS NOT NULL AND model IS NOT NULL AND effort IS NOT NULL
         AND cli_model IS NOT NULL AND launch_args IS NOT NULL AND catalog_version IS NOT NULL
         AND catalog_sha256 IS NOT NULL AND locked_at IS NOT NULL AND error_code IS NULL)
     OR (status='blocked' AND error_code IS NOT NULL AND locked_at IS NULL AND run_id IS NULL)),
  PRIMARY KEY (task_id, reason, condition_key)
);
CREATE TABLE model_claim_batch (
  batch_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  condition_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('locked','blocked')),
  delivered_at INTEGER NOT NULL,
  PRIMARY KEY (batch_id, task_id, reason, condition_key),
  FOREIGN KEY (task_id, reason, condition_key) REFERENCES model_claim(task_id, reason, condition_key)
);
CREATE INDEX model_claim_task ON model_claim(task_id, segment, locked_at);
CREATE INDEX model_claim_run ON model_claim(run_id);
CREATE INDEX model_claim_batch_task ON model_claim_batch(task_id, delivered_at);
ALTER TABLE task ADD COLUMN parallel_mode TEXT CHECK(parallel_mode IS NULL OR parallel_mode IN ('parallel','serial','auto'));
CREATE TABLE task_parallel (
  task_id TEXT NOT NULL REFERENCES task(id),
  segment TEXT NOT NULL CHECK(segment IN ('spec','dev','ship')),
  mode TEXT NOT NULL CHECK(mode IN ('parallel','serial','auto')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, segment)
);
CREATE TABLE task_fallback (
  task_id TEXT NOT NULL REFERENCES task(id),
  segment TEXT NOT NULL CHECK(segment IN ('spec','dev','ship')),
  links TEXT NOT NULL CHECK(json_valid(links) AND json_type(links)='array' AND json_array_length(links) BETWEEN 0 AND 8),
  origin TEXT NOT NULL CHECK(origin IN ('ui','cli')),
  catalog_version TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, segment)
);
CREATE TABLE quota_snapshot (
  harness TEXT NOT NULL CHECK(length(harness) BETWEEN 1 AND 64),
  pool TEXT NOT NULL CHECK(length(pool) BETWEEN 1 AND 64),
  origin TEXT NOT NULL CHECK(origin IN ('adapter','manual')),
  state TEXT NOT NULL CHECK(state IN ('ok','low','exhausted','unknown')),
  remaining_fraction REAL CHECK(remaining_fraction IS NULL OR (remaining_fraction>=0 AND remaining_fraction<=1)),
  resets_at INTEGER,
  window_label TEXT,
  windows TEXT NOT NULL CHECK(json_valid(windows)),
  source TEXT NOT NULL,
  detail_code TEXT,
  observed_at INTEGER,
  checked_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at>checked_at),
  note TEXT,
  PRIMARY KEY (harness, pool, origin)
);
CREATE INDEX quota_snapshot_expiry ON quota_snapshot(harness, pool, expires_at);
