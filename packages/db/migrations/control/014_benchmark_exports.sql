-- Control owns the immutable downloadable bytes. Backups of the control store
-- include the queue and artifacts in the same PostgreSQL snapshot.
CREATE TABLE benchmark_bundles (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 run_id uuid NOT NULL REFERENCES benchmark_runs(id),
 includes_payload boolean NOT NULL,
 created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 content bytea NOT NULL CHECK(octet_length(content) BETWEEN 1 AND 67108864),
 digest bb_bytes32 NOT NULL CHECK(sha256(content)=digest),
 UNIQUE(run_id,includes_payload),
 UNIQUE(run_id,includes_payload,id)
);
ALTER TABLE benchmark_bundles ALTER COLUMN content SET STORAGE EXTERNAL;
CREATE TABLE benchmark_exports (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 actor_id uuid NOT NULL REFERENCES users(id),
 run_id uuid NOT NULL REFERENCES benchmark_runs(id),
 idempotency_key uuid NOT NULL,
 request_digest bb_bytes32 NOT NULL,
 includes_payload boolean NOT NULL,
 reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 500),
 status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','RUNNING','SUCCEEDED','FAILED')),
 created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 started_at timestamptz,
 finished_at timestamptz,
 artifact_id uuid,
 FOREIGN KEY(run_id,includes_payload,artifact_id) REFERENCES benchmark_bundles(run_id,includes_payload,id),
 UNIQUE(actor_id,idempotency_key),
 CHECK((status='SUCCEEDED')=(artifact_id IS NOT NULL)),
 CHECK((status='PENDING')=(started_at IS NULL)),
 CHECK((status IN ('SUCCEEDED','FAILED'))=(finished_at IS NOT NULL))
);
CREATE INDEX benchmark_export_pending ON benchmark_exports(created_at,id) WHERE status IN ('PENDING','RUNNING');
CREATE TABLE benchmark_payload_downloads (
 actor_id uuid NOT NULL REFERENCES users(id),
 artifact_id uuid NOT NULL REFERENCES benchmark_bundles(id),
 requested_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
GRANT SELECT,INSERT ON benchmark_bundles,benchmark_exports TO bb_control;
GRANT UPDATE(status,started_at,finished_at,artifact_id) ON benchmark_exports TO bb_control;
GRANT INSERT ON benchmark_payload_downloads TO bb_control;
