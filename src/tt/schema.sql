CREATE TABLE task (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN
    ('draft','waiting','ready','claiming','running','saved','review','decision','blocked','closed')),
  driver TEXT NOT NULL, term TEXT, run_id TEXT, rev INTEGER NOT NULL DEFAULT 1,
  wait_for TEXT, next_action TEXT NOT NULL, last_action TEXT NOT NULL,
  last_at INTEGER NOT NULL, check_at INTEGER NOT NULL, handoff_ref TEXT,
  baseline INTEGER NOT NULL DEFAULT 0, session TEXT, signal_at INTEGER DEFAULT 0,
  resumed_at INTEGER NOT NULL DEFAULT 0, handoff_hash TEXT,
  term_idle INTEGER NOT NULL DEFAULT 0,
  runner TEXT NOT NULL DEFAULT 'unknown' CHECK (runner IN ('active','idle','unknown'))
);
CREATE TABLE source_ref (
  source TEXT NOT NULL, anchor TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES task(id),
  fingerprint TEXT NOT NULL, PRIMARY KEY (source, anchor, task_id)
);
CREATE TABLE milestone (
  task_id TEXT NOT NULL REFERENCES task(id), name TEXT NOT NULL, scope TEXT NOT NULL,
  evidence TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (task_id, name, scope)
);
CREATE TABLE dep (
  child TEXT NOT NULL REFERENCES task(id), parent TEXT NOT NULL REFERENCES task(id),
  needs TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY (child, parent, needs, scope)
);
CREATE TABLE event (
  source TEXT NOT NULL, event_key TEXT NOT NULL, task_id TEXT REFERENCES task(id),
  run_id TEXT, kind TEXT NOT NULL, happened_at INTEGER NOT NULL, seen_at INTEGER NOT NULL,
  evidence_ref TEXT, PRIMARY KEY (source, event_key)
);
CREATE TABLE card (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES task(id), action_scope TEXT NOT NULL,
  question TEXT NOT NULL, options TEXT NOT NULL, advice TEXT NOT NULL, reason TEXT NOT NULL,
  fallback TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('open','answered','skipped')),
  answer TEXT, due_at INTEGER NOT NULL, rev INTEGER NOT NULL DEFAULT 1, used_at INTEGER
);
CREATE TABLE wake (
  task_id TEXT NOT NULL REFERENCES task(id), reason TEXT NOT NULL, condition_key TEXT NOT NULL,
  delivery TEXT NOT NULL CHECK (delivery IN ('pending','leased','acked','obsolete')),
  batch_id TEXT, leased_at INTEGER, lease_until INTEGER, retry_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (task_id, reason, condition_key)
);
CREATE TABLE cursor (source TEXT PRIMARY KEY, position TEXT NOT NULL);
CREATE INDEX task_due ON task(state, check_at);
CREATE INDEX dep_parent ON dep(parent, needs, scope);
CREATE INDEX card_due ON card(status, due_at);
CREATE INDEX wake_due ON wake(delivery, retry_at, lease_until);
CREATE VIEW unmet AS
SELECT d.* FROM dep d
WHERE NOT EXISTS (
  SELECT 1 FROM milestone m WHERE m.task_id=d.parent
    AND m.name=d.needs AND m.scope=d.scope
);


CREATE UNIQUE INDEX dispatch_request ON event(event_key) WHERE kind='dispatch';
CREATE UNIQUE INDEX live_term ON task(term) WHERE state IN ('claiming','running','saved') AND term IS NOT NULL;
CREATE TRIGGER prevent_cycle BEFORE INSERT ON dep BEGIN
  SELECT RAISE(ABORT,'cyclic dependency') WHERE NEW.parent IN (
    WITH RECURSIVE children(id) AS (
      VALUES(NEW.child) UNION SELECT dep.child FROM dep JOIN children ON dep.parent=children.id
    ) SELECT id FROM children
  );
END;
