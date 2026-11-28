-- Runtime control has its own revision. Queue admissions and scheduler scans
-- do not invalidate the operator's view of the controls.
ALTER TABLE admission_counters
  ADD COLUMN runtime_revision bigint NOT NULL DEFAULT 1 CHECK(runtime_revision>0),
  ADD COLUMN dispatch_paused boolean NOT NULL DEFAULT false;
GRANT UPDATE(runtime_revision) ON admission_counters TO bb_publisher;
CREATE FUNCTION runtime_pause_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.paused,NEW.dispatch_paused) IS DISTINCT FROM (OLD.paused,OLD.dispatch_paused) THEN
    NEW.runtime_revision := OLD.runtime_revision+1;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER runtime_pause_change BEFORE UPDATE OF paused,dispatch_paused ON admission_counters
  FOR EACH ROW EXECUTE FUNCTION runtime_pause_revision();

CREATE TABLE scheduler_flushes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  context_id uuid NOT NULL REFERENCES admission_counters(context_id),
  actor_id uuid NOT NULL, command_key uuid NOT NULL, request_id text NOT NULL,
  reason text NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 500),
  expected_revision bigint NOT NULL CHECK(expected_revision>0),
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(), finished_at timestamptz,
  result jsonb CHECK (jsonb_typeof(result)='object'),
  UNIQUE(actor_id,command_key), UNIQUE(context_id,expected_revision),
  CHECK((result IS NULL)=(finished_at IS NULL))
);
CREATE UNIQUE INDEX pending_scheduler_flush ON scheduler_flushes(context_id) WHERE result IS NULL;
GRANT SELECT,INSERT ON scheduler_flushes TO bb_publisher;
GRANT UPDATE(result,finished_at) ON scheduler_flushes TO bb_publisher;

-- A completion is terminal. A PREPARED result must refer to the exact nonce
-- reservation created by this command in this application context.
CREATE FUNCTION guard_flush_completion() RETURNS trigger LANGUAGE plpgsql
SET search_path=publisher,pg_catalog,pg_temp AS $$
BEGIN
  IF OLD.finished_at IS NOT NULL OR NEW.finished_at IS NULL
     OR NEW.result->>'state' IS NULL OR NEW.result->>'state' NOT IN ('PREPARED','BLOCKED','NO_ELIGIBLE_EVENTS') THEN
    RAISE EXCEPTION 'INVALID_FLUSH_COMPLETION';
  END IF;
  IF NEW.result->>'state'='PREPARED' AND (
    NEW.result->>'familyId' IS DISTINCT FROM OLD.id::text OR
    NOT EXISTS (SELECT 1 FROM nonce_families WHERE id=OLD.id AND context_id=OLD.context_id)
  ) THEN RAISE EXCEPTION 'FLUSH_RESERVATION_MISMATCH'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER flush_completion BEFORE UPDATE ON scheduler_flushes
  FOR EACH ROW EXECUTE FUNCTION guard_flush_completion();
