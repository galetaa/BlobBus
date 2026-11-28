-- An operation belongs to one actor and one installed application/stand.
-- The terminal update commits the exact CLI report and outcome together.
CREATE TABLE benchmark_reviews (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 actor_id uuid NOT NULL REFERENCES users(id),
 app_id bb_bytes32 NOT NULL, stand_digest bb_bytes32 NOT NULL,
 idempotency_key uuid NOT NULL,
 selection jsonb NOT NULL CHECK(jsonb_typeof(selection)='object'),
 request_digest bb_bytes32 NOT NULL,
 status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','RUNNING','SUCCEEDED','FAILED')),
 created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 started_at timestamptz, finished_at timestamptz,
 report bytea CHECK(octet_length(report) BETWEEN 1 AND 131072),
 report_digest bb_bytes32,
 storage jsonb CHECK(jsonb_typeof(storage)='object'),
 UNIQUE(actor_id,idempotency_key),
 CHECK((status='PENDING')=(started_at IS NULL)),
 CHECK((status IN ('SUCCEEDED','FAILED'))=(finished_at IS NOT NULL)),
 CHECK((status='SUCCEEDED')=(report IS NOT NULL)),
 CHECK((report IS NULL)=(report_digest IS NULL)),
 CHECK((report IS NULL)=(storage IS NULL)),
 CHECK(sha256(report)=report_digest)
);
CREATE INDEX benchmark_review_queue ON benchmark_reviews(app_id,stand_digest,created_at,id) WHERE status IN ('PENDING','RUNNING');
GRANT SELECT,INSERT ON benchmark_reviews TO bb_control;
GRANT UPDATE(status,started_at,finished_at,report,report_digest,storage) ON benchmark_reviews TO bb_control;

CREATE FUNCTION guard_benchmark_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.status IN ('FAILED','SUCCEEDED') OR
    (OLD.status='PENDING' AND NEW.status<>'RUNNING') OR
    (OLD.status='RUNNING' AND NEW.started_at IS DISTINCT FROM OLD.started_at)
 THEN RAISE EXCEPTION 'Review transition denied' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER benchmark_review_transition BEFORE UPDATE ON benchmark_reviews
FOR EACH ROW EXECUTE FUNCTION guard_benchmark_review();
