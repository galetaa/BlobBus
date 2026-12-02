CREATE TABLE attempt_replacements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), context_id uuid NOT NULL, account_id uuid NOT NULL,
  family_id uuid NOT NULL, source_attempt_id uuid NOT NULL, actor_id uuid NOT NULL,
  FOREIGN KEY(family_id,context_id,account_id) REFERENCES nonce_families(id,context_id,signer_account_id),
  FOREIGN KEY(source_attempt_id,family_id) REFERENCES tx_attempts(id,family_id),
  command_key uuid NOT NULL, request_digest bytea NOT NULL CHECK(octet_length(request_digest)=32),
  expected_revision bigint NOT NULL CHECK(expected_revision>0),
  plan_sha256 bytea NOT NULL CHECK(octet_length(plan_sha256)=32),
  request jsonb NOT NULL CHECK(jsonb_typeof(request)='object'),
  reason text NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 500), request_id text NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(), finished_at timestamptz,
  result jsonb CHECK(jsonb_typeof(result)='object'), error_code text,
  UNIQUE(actor_id,command_key),
  CHECK(num_nonnulls(result,error_code)=(finished_at IS NOT NULL)::integer)
);
CREATE UNIQUE INDEX one_pending_replacement ON attempt_replacements(family_id) WHERE finished_at IS NULL;
CREATE INDEX replacement_work ON attempt_replacements(context_id,account_id,submitted_at,id) WHERE finished_at IS NULL;
CREATE INDEX replacement_history ON attempt_replacements(source_attempt_id,submitted_at DESC,id DESC);
CREATE TRIGGER freeze_finished BEFORE UPDATE ON attempt_replacements FOR EACH ROW EXECUTE FUNCTION freeze_runtime_result();
GRANT SELECT,INSERT ON attempt_replacements TO bb_publisher;
GRANT UPDATE(finished_at,result,error_code) ON attempt_replacements TO bb_publisher;
