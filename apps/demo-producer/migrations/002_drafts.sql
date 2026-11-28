CREATE TABLE job_drafts (
  draft_id TEXT PRIMARY KEY, app_id BLOB NOT NULL CHECK(length(app_id)=32),
  producer BLOB NOT NULL CHECK(length(producer)=20), producer_epoch TEXT NOT NULL,
  stream_id BLOB NOT NULL CHECK(length(stream_id)=32),
  job_id TEXT NOT NULL CHECK(length(job_id) BETWEEN 1 AND 64 AND job_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 120 AND length(CAST(title AS BLOB))<=480),
  executor_id TEXT NOT NULL CHECK(length(executor_id) BETWEEN 1 AND 64 AND executor_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  task_digest BLOB NOT NULL CHECK(length(task_digest)=32),
  requested_units TEXT NOT NULL, service_class INTEGER NOT NULL CHECK(service_class IN(1,2,3)),
  state TEXT NOT NULL CHECK(state IN('DRAFT','PUBLISHED')),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 2147483647),
  created_by TEXT NOT NULL, updated_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  published_event_id BLOB UNIQUE REFERENCES outbox(event_id), published_at TEXT,
  CHECK((state='DRAFT')=(published_event_id IS NULL) AND (state='DRAFT')=(published_at IS NULL)),
  CHECK(length(producer_epoch) BETWEEN 1 AND 20 AND producer_epoch NOT GLOB '*[^0-9]*' AND
    (producer_epoch='0' OR substr(producer_epoch,1,1)<>'0') AND (length(producer_epoch)<20 OR producer_epoch<='18446744073709551615')),
  CHECK(length(requested_units) BETWEEN 1 AND 20 AND requested_units NOT GLOB '*[^0-9]*' AND
    substr(requested_units,1,1)<>'0' AND (length(requested_units)<20 OR requested_units<='18446744073709551615'))
) STRICT;
CREATE INDEX draft_state ON job_drafts(app_id,state,updated_at DESC,draft_id);
CREATE INDEX draft_order ON job_drafts(app_id,updated_at DESC,draft_id);
CREATE INDEX draft_author ON job_drafts(app_id,created_by,draft_id);
CREATE TRIGGER freeze_published BEFORE UPDATE ON job_drafts WHEN OLD.state='PUBLISHED'
  BEGIN SELECT RAISE(ABORT,'DRAFT_ALREADY_PUBLISHED'); END;
CREATE TRIGGER retain_published BEFORE DELETE ON job_drafts WHEN OLD.state='PUBLISHED'
  BEGIN SELECT RAISE(ABORT,'DRAFT_ALREADY_PUBLISHED'); END;

-- Copy known ownership first. Any inconsistent legacy reservation or dangling draft aborts the migration.
CREATE TABLE reservations_v2 (
  app_id BLOB NOT NULL CHECK(length(app_id)=32),job_id TEXT NOT NULL,
  draft_id TEXT UNIQUE REFERENCES job_drafts(draft_id),business_id TEXT UNIQUE REFERENCES business_entities(business_id),
  PRIMARY KEY(app_id,job_id),CHECK ((draft_id IS NULL)<>(business_id IS NULL))
) STRICT;
INSERT INTO reservations_v2 SELECT * FROM job_identity_reservations;
INSERT INTO reservations_v2(app_id,job_id,business_id)
  SELECT b.app_id,b.job_id,b.business_id FROM business_entities b
  WHERE NOT EXISTS(SELECT 1 FROM reservations_v2 r WHERE r.app_id=b.app_id AND r.job_id=b.job_id AND r.business_id=b.business_id);
DROP TABLE job_identity_reservations;
ALTER TABLE reservations_v2 RENAME TO job_identity_reservations;

CREATE TABLE job_command_receipts (
  operation_id TEXT PRIMARY KEY,actor_id TEXT NOT NULL,app_id BLOB NOT NULL,draft_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
  action TEXT NOT NULL CHECK(action IN ('CREATE','UPDATE','DELETE','PUBLISH')),
  original_http_status INTEGER NOT NULL CHECK(original_http_status=CASE action WHEN 'CREATE' THEN 201 WHEN 'PUBLISH' THEN 202 ELSE 200 END),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 2147483647),event_id BLOB REFERENCES outbox(event_id),
  outcome TEXT NOT NULL DEFAULT 'SUCCEEDED' CHECK(outcome='SUCCEEDED'),
  initial_outbox_state TEXT GENERATED ALWAYS AS (CASE WHEN action='PUBLISH' THEN 'PENDING_SIGNATURE' END) STORED,
  created_at TEXT NOT NULL,UNIQUE(actor_id,idempotency_key),CHECK((action='PUBLISH')=(event_id IS NOT NULL))
) STRICT;
CREATE TABLE job_draft_audit (
  operation_id TEXT PRIMARY KEY REFERENCES job_command_receipts,actor_id TEXT NOT NULL,draft_id TEXT NOT NULL,
  action TEXT NOT NULL,change_hash TEXT NOT NULL,created_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER immutable_job_receipt BEFORE UPDATE ON job_command_receipts BEGIN SELECT RAISE(ABORT,'IMMUTABLE_RECEIPT'); END;
CREATE TRIGGER retain_job_receipt BEFORE DELETE ON job_command_receipts BEGIN SELECT RAISE(ABORT,'IMMUTABLE_RECEIPT'); END;
CREATE TRIGGER immutable_job_audit BEFORE UPDATE ON job_draft_audit BEGIN SELECT RAISE(ABORT,'IMMUTABLE_AUDIT'); END;
CREATE TRIGGER retain_job_audit BEFORE DELETE ON job_draft_audit BEGIN SELECT RAISE(ABORT,'IMMUTABLE_AUDIT'); END;
CREATE TABLE job_list_snapshots (
  id TEXT PRIMARY KEY,actor_id TEXT NOT NULL,app_id BLOB NOT NULL,auth_revision INTEGER NOT NULL,
  filter_hash TEXT NOT NULL,filters TEXT NOT NULL,page_size INTEGER NOT NULL,created_at TEXT NOT NULL,expires_at TEXT NOT NULL
) STRICT;
CREATE INDEX draft_snapshot_actor ON job_list_snapshots(actor_id,expires_at);
CREATE TABLE job_list_snapshot_rows (
  snapshot_id TEXT NOT NULL REFERENCES job_list_snapshots ON DELETE CASCADE,ordinal INTEGER NOT NULL,metadata TEXT NOT NULL,
  PRIMARY KEY(snapshot_id,ordinal)
) STRICT;
