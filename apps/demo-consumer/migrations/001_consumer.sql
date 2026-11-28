CREATE TABLE subscriptions(
  id TEXT PRIMARY KEY, manifest_digest TEXT NOT NULL CHECK(length(manifest_digest)=64)
) STRICT;
CREATE TABLE inbox(
  subscription_id TEXT NOT NULL REFERENCES subscriptions, event_id BLOB NOT NULL CHECK(length(event_id)=32),
  lane_key TEXT NOT NULL, lane_id TEXT NOT NULL, sequence TEXT NOT NULL, sequence_sort TEXT NOT NULL CHECK(length(sequence_sort)=20),
  previous_event_id BLOB NOT NULL CHECK(length(previous_event_id)=32), payload BLOB NOT NULL,
  signature BLOB NOT NULL CHECK(length(signature)=65), envelope_json TEXT NOT NULL,
  committed_at TEXT NOT NULL, local_commit_id TEXT NOT NULL UNIQUE, handler_version TEXT NOT NULL,
  PRIMARY KEY(subscription_id,event_id), UNIQUE(subscription_id,lane_key,sequence)
) STRICT;
CREATE TABLE local_cursors(
  subscription_id TEXT NOT NULL REFERENCES subscriptions,lane_key TEXT NOT NULL,last_sequence TEXT NOT NULL,
  last_event_id BLOB NOT NULL CHECK(length(last_event_id)=32),revision INTEGER NOT NULL CHECK(revision>=1),
  PRIMARY KEY(subscription_id,lane_key),
  FOREIGN KEY(subscription_id,last_event_id) REFERENCES inbox(subscription_id,event_id)
) STRICT;
CREATE TABLE jobs(
  subscription_id TEXT NOT NULL REFERENCES subscriptions,app_id TEXT NOT NULL,job_id TEXT NOT NULL,
  lane_key TEXT NOT NULL,executor_id TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('CREATED','STARTED','COMPLETED','FAILED')),
  task_digest TEXT NOT NULL,requested_units TEXT NOT NULL,started_at_ms TEXT,finished_at_ms TEXT,
  result_digest TEXT,consumed_units TEXT,error_code TEXT,last_event_id BLOB NOT NULL,
  PRIMARY KEY(subscription_id,app_id,job_id),FOREIGN KEY(subscription_id,last_event_id) REFERENCES inbox(subscription_id,event_id)
) STRICT;
CREATE TABLE lane_issues(
  subscription_id TEXT NOT NULL REFERENCES subscriptions,lane_key TEXT NOT NULL,sequence TEXT NOT NULL,
  event_id BLOB NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('BLOCKED_GAP','BLOCKED_CONFLICT')),
  related_event_id BLOB NOT NULL,envelope_json TEXT NOT NULL,observed_at TEXT NOT NULL,resolved_at TEXT,
  PRIMARY KEY(subscription_id,lane_key,event_id,kind)
) STRICT;
CREATE INDEX open_lane_issues ON lane_issues(subscription_id,lane_key,kind) WHERE resolved_at IS NULL;
CREATE TABLE ack_outbox(
  id INTEGER PRIMARY KEY,subscription_id TEXT NOT NULL,delivery_id TEXT NOT NULL,token_hash BLOB NOT NULL CHECK(length(token_hash)=32),
  lease_token TEXT, event_id BLOB NOT NULL, local_commit_id TEXT NOT NULL REFERENCES inbox(local_commit_id),
  state TEXT NOT NULL CHECK(state IN ('PENDING','ACKNOWLEDGED','STALE')), created_at TEXT NOT NULL, settled_at TEXT, failures INTEGER NOT NULL DEFAULT 0, retry_at_ms INTEGER NOT NULL DEFAULT 0,
  UNIQUE(subscription_id,delivery_id,token_hash),
  CHECK((state='PENDING')=(lease_token IS NOT NULL) AND (state='PENDING')=(settled_at IS NULL)),
  FOREIGN KEY(subscription_id,event_id) REFERENCES inbox(subscription_id,event_id)
) STRICT;
CREATE INDEX pending_ack ON ack_outbox(subscription_id,retry_at_ms,id) WHERE state='PENDING';
CREATE TRIGGER inbox_immutable BEFORE UPDATE ON inbox BEGIN SELECT RAISE(ABORT,'immutable inbox'); END;
CREATE TRIGGER inbox_retain BEFORE DELETE ON inbox BEGIN SELECT RAISE(ABORT,'immutable inbox'); END;
CREATE TRIGGER conflict_retain BEFORE DELETE ON lane_issues WHEN OLD.kind='BLOCKED_CONFLICT'
  BEGIN SELECT RAISE(ABORT,'immutable conflict'); END;
CREATE TRIGGER conflict_immutable BEFORE UPDATE ON lane_issues WHEN OLD.kind='BLOCKED_CONFLICT'
  BEGIN SELECT RAISE(ABORT,'immutable conflict'); END;
