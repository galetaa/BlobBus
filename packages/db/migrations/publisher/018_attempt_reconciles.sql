CREATE TABLE attempt_reconciles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), context_id uuid NOT NULL, account_id uuid NOT NULL,
  family_id uuid NOT NULL, attempt_id uuid NOT NULL, actor_id uuid NOT NULL,
  FOREIGN KEY(family_id,context_id,account_id) REFERENCES nonce_families(id,context_id,signer_account_id),
  FOREIGN KEY(attempt_id,family_id) REFERENCES tx_attempts(id,family_id),
  command_key uuid NOT NULL, expected_revision bigint NOT NULL CHECK(expected_revision>0),
  reason text NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 500), request_id text NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(), finished_at timestamptz,
  result jsonb CHECK(jsonb_typeof(result)='object'), error_code text,
  UNIQUE(actor_id,command_key),
  CHECK(num_nonnulls(result,error_code)=(finished_at IS NOT NULL)::integer)
);
CREATE UNIQUE INDEX one_pending_reconcile ON attempt_reconciles(family_id) WHERE finished_at IS NULL;
CREATE INDEX reconcile_work ON attempt_reconciles(context_id,account_id,submitted_at,id) WHERE finished_at IS NULL;
CREATE TRIGGER freeze_finished BEFORE UPDATE ON attempt_reconciles FOR EACH ROW EXECUTE FUNCTION freeze_runtime_result();
GRANT SELECT,INSERT ON attempt_reconciles TO bb_publisher;
GRANT UPDATE(finished_at,result,error_code) ON attempt_reconciles TO bb_publisher;
CREATE INDEX attempt_reconcile_history ON attempt_reconciles(attempt_id,submitted_at DESC,id DESC);
CREATE INDEX recoverable_tx_attempts ON tx_attempts(family_id,generation) WHERE state IN ('UNKNOWN','SUBMITTED');
