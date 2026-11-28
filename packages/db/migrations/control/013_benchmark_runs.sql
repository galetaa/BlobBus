-- An imported simulation is owned by this control installation. Its signing
-- domain and source build are recorded separately in the immutable report.
CREATE TABLE benchmark_runs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 app_id bb_bytes32 NOT NULL,
 stand_digest bb_bytes32 NOT NULL,
 result_digest bb_bytes32 NOT NULL,
 imported_by uuid NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 status text NOT NULL CHECK(status IN ('COMPLETED')),
 completeness text NOT NULL CHECK(completeness IN ('COMPLETE','CENSORED','UNRESOLVED')),
 summary jsonb NOT NULL CHECK(jsonb_typeof(summary)='object'),
 artifact_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
 report bytea NOT NULL CHECK(octet_length(report) BETWEEN 1 AND 131072),
 artifact_digest bb_bytes32 NOT NULL CHECK(sha256(report)=artifact_digest),
 UNIQUE(app_id,stand_digest,result_digest)
);
CREATE INDEX benchmark_runs_by_stand ON benchmark_runs(app_id,stand_digest,created_at DESC,id DESC);
GRANT SELECT,INSERT ON benchmark_runs TO bb_control;
ALTER TABLE user_list_snapshots DROP CONSTRAINT user_list_snapshots_resource_check;
ALTER TABLE user_list_snapshots ADD CONSTRAINT user_list_snapshots_resource_check
 CHECK(resource IN ('users','api-keys','benchmark-runs'));
ALTER TABLE user_list_snapshots ADD COLUMN scope_context text NOT NULL DEFAULT '';

CREATE TABLE benchmark_imports (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 actor_id uuid NOT NULL REFERENCES users(id),
 idempotency_key uuid NOT NULL,
 app_id bb_bytes32 NOT NULL, stand_digest bb_bytes32 NOT NULL,
 release_digest bb_bytes32 NOT NULL,
 run_ids uuid[] NOT NULL CHECK(cardinality(run_ids) BETWEEN 1 AND 100),
 created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 UNIQUE(actor_id,idempotency_key)
);
GRANT SELECT,INSERT ON benchmark_imports TO bb_control;
