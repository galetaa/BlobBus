CREATE TABLE archive_jobs (
  content_id uuid PRIMARY KEY, context_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','RETRY','IN_PROGRESS','AVAILABLE')),
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts bigint NOT NULL DEFAULT 0, lease_owner uuid, lease_until timestamptz,
  last_reason text, object_sha256 bb_bytes32, verified_at timestamptz,
  FOREIGN KEY(content_id,context_id) REFERENCES publications(id,context_id),
  CHECK((state='IN_PROGRESS')=(lease_until IS NOT NULL)),
  CHECK((lease_until IS NULL)=(lease_owner IS NULL)),
  CHECK((state='AVAILABLE')=(object_sha256 IS NOT NULL)),
  CHECK((verified_at IS NULL)=(object_sha256 IS NULL))
);
CREATE INDEX archive_due ON archive_jobs(context_id,next_attempt_at,content_id) WHERE state IN ('PENDING','RETRY');
CREATE INDEX archive_expired ON archive_jobs(context_id,lease_until) WHERE state='IN_PROGRESS';
INSERT INTO archive_jobs(content_id,context_id)
SELECT p.id,p.context_id FROM publications p JOIN publication_contents pc ON pc.publication_id=p.id
WHERE p.transport='BLOB' AND pc.retained_blob IS NOT NULL AND pc.verification_evidence ? 'versionedHash';
GRANT SELECT,INSERT ON archive_jobs TO bb_reader;
GRANT UPDATE(state,next_attempt_at,attempts,lease_owner,lease_until,last_reason,object_sha256,verified_at) ON archive_jobs TO bb_reader;
