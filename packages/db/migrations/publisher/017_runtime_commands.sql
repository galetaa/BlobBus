CREATE TABLE runtime_commands (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), context_id uuid NOT NULL REFERENCES admission_counters,
  actor_id uuid NOT NULL, action text NOT NULL CHECK(action IN ('pause','resume')),
  account_id uuid, FOREIGN KEY(context_id,account_id) REFERENCES sender_budgets(context_id,account_id),
  target text NOT NULL CHECK(target IN ('intake','dispatch','both')),
  expected_revision bigint NOT NULL CHECK(expected_revision>0),
  reason text NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 500),
  command_key uuid NOT NULL, request_id text NOT NULL, submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz, result jsonb CHECK(jsonb_typeof(result)='object'), error_code text,
  CHECK (NOT (result IS NOT NULL AND error_code IS NOT NULL)),
  CHECK (finished_at IS NULL OR (result IS NOT NULL OR error_code IS NOT NULL)),
  CHECK (error_code IS NULL OR finished_at IS NOT NULL),
  UNIQUE(actor_id,action,command_key)
);
CREATE UNIQUE INDEX runtime_pending_resume ON runtime_commands(context_id)
  WHERE action='resume' AND finished_at IS NULL;
CREATE INDEX runtime_pending_commands ON runtime_commands(context_id) WHERE finished_at IS NULL;
CREATE INDEX runtime_pending_attempts ON tx_attempts(family_id,state) WHERE state IN ('SIGNED','UNKNOWN');
GRANT SELECT,INSERT ON runtime_commands TO bb_publisher;
GRANT UPDATE(result,error_code,finished_at) ON runtime_commands TO bb_publisher;
GRANT UPDATE(paused,dispatch_paused) ON admission_counters TO bb_publisher;
CREATE FUNCTION freeze_runtime_result() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.finished_at IS NOT NULL OR (OLD.result IS NOT NULL AND NEW.result IS DISTINCT FROM OLD.result) THEN
    RAISE EXCEPTION 'IMMUTABLE_RUNTIME_RESULT';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER freeze_runtime_result BEFORE UPDATE ON runtime_commands FOR EACH ROW EXECUTE FUNCTION freeze_runtime_result();
