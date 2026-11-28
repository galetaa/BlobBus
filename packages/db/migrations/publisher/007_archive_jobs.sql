CREATE TABLE archive_jobs (
  content_id uuid PRIMARY KEY, context_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','RETRY','IN_PROGRESS','AVAILABLE')),
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts bigint NOT NULL DEFAULT 0, lease_owner uuid, lease_until timestamptz,
  last_reason text, object_sha256 bb_bytes32, verified_at timestamptz,
  FOREIGN KEY(content_id,context_id) REFERENCES batches(id,context_id),
  CHECK((state='IN_PROGRESS')=(lease_until IS NOT NULL)),
  CHECK((lease_until IS NULL)=(lease_owner IS NULL)),
  CHECK((state='AVAILABLE')=(object_sha256 IS NOT NULL)),
  CHECK((verified_at IS NULL)=(object_sha256 IS NULL))
);
CREATE INDEX archive_due ON archive_jobs(context_id,next_attempt_at,content_id) WHERE state IN ('PENDING','RETRY');
CREATE INDEX archive_expired ON archive_jobs(context_id,lease_until) WHERE state='IN_PROGRESS';
INSERT INTO archive_jobs(content_id,context_id)
SELECT DISTINCT b.id,b.context_id FROM batches b JOIN nonce_families f ON f.batch_id=b.id
JOIN tx_attempts t ON t.family_id=f.id WHERE b.transport='BLOB' AND t.tx_hash IS NOT NULL;
GRANT SELECT,INSERT ON archive_jobs TO bb_publisher;
GRANT UPDATE(state,next_attempt_at,attempts,lease_owner,lease_until,last_reason,object_sha256,verified_at) ON archive_jobs TO bb_publisher;
