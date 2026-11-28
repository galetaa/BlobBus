-- Local simulations are owned by this installation. The review fixes the
-- workload, build and budget. Identical parameters may have many executions.
ALTER TABLE benchmark_reviews ADD UNIQUE(id,actor_id,app_id,stand_digest);
CREATE TABLE benchmark_executions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 app_id bb_bytes32 NOT NULL, stand_digest bb_bytes32 NOT NULL,
 actor_id uuid NOT NULL REFERENCES users(id), review_id uuid NOT NULL,
 FOREIGN KEY(review_id,actor_id,app_id,stand_digest) REFERENCES benchmark_reviews(id,actor_id,app_id,stand_digest),
 review_digest bb_bytes32 NOT NULL, rerun_of uuid,
 created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 initialized boolean NOT NULL DEFAULT false,
 lifecycle text NOT NULL DEFAULT 'PREPARING' CHECK(lifecycle IN ('PREPARING','RUNNING','STOPPING','STOPPED','COMPLETED','FAILED')),
 started_at timestamptz, finished_at timestamptz,
 progress jsonb, outcome jsonb, error_code text,
 observation_error text CHECK(observation_error IN ('BENCHMARK_STORAGE_UNAVAILABLE','BENCHMARK_PROGRESS_INVALID')),
 artifact_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
 report bytea CHECK(octet_length(report) BETWEEN 1 AND 1048576),report_digest bb_bytes32,
 CHECK((report IS NULL)=(outcome IS NULL)),CHECK((report IS NULL)=(report_digest IS NULL)),CHECK(sha256(report)=report_digest),
 CHECK((finished_at IS NOT NULL)=(lifecycle IN ('COMPLETED','STOPPED','FAILED'))),
 CHECK((outcome IS NOT NULL)=(lifecycle IN ('COMPLETED','STOPPED'))),
 CHECK((error_code IS NOT NULL)=(lifecycle='FAILED'))
);
CREATE INDEX benchmark_executions_queue ON benchmark_executions(app_id,stand_digest,created_at,id) WHERE finished_at IS NULL;
CREATE INDEX benchmark_executions_by_stand ON benchmark_executions(app_id,stand_digest,created_at DESC,id DESC);
CREATE TABLE benchmark_run_commands (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),run_id uuid NOT NULL REFERENCES benchmark_executions(id),
 actor_id uuid NOT NULL REFERENCES users(id), action text NOT NULL CHECK(action IN ('BENCHMARK_START','BENCHMARK_STOP')),
 idempotency_key uuid NOT NULL,request_digest bb_bytes32 NOT NULL,reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 500),
 created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 UNIQUE(actor_id,action,idempotency_key)
);
CREATE INDEX benchmark_run_commands_by_run ON benchmark_run_commands(run_id,action);
GRANT SELECT,INSERT ON benchmark_executions,benchmark_run_commands TO bb_control;
GRANT UPDATE(initialized,lifecycle,started_at,finished_at,progress,outcome,error_code,observation_error,report,report_digest) ON benchmark_executions TO bb_control;
CREATE FUNCTION guard_benchmark_execution() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.finished_at IS NOT NULL OR (OLD.initialized AND NOT NEW.initialized)
 OR (OLD.started_at IS NOT NULL AND NEW.started_at IS DISTINCT FROM OLD.started_at)
 OR (OLD.lifecycle='STOPPING' AND NEW.lifecycle IN ('RUNNING','PREPARING'))
 THEN RAISE EXCEPTION 'Execution transition denied' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER benchmark_execution_transition BEFORE UPDATE ON benchmark_executions
FOR EACH ROW EXECUTE FUNCTION guard_benchmark_execution();
