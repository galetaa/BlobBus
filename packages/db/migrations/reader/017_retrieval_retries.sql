CREATE TABLE retrieval_retries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), context_id uuid NOT NULL, publication_id uuid NOT NULL,
  FOREIGN KEY(publication_id,context_id) REFERENCES publications(id,context_id),
  actor_id uuid NOT NULL, command_key uuid NOT NULL, UNIQUE(actor_id,command_key),
  reason text NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 500),
  source_selector text CHECK(source_selector IN ('network','archive/s3','archive/secondary')),
  request_id text NOT NULL, submitted_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT transaction_timestamp()+interval '5 minutes',
  started_at timestamptz, generation bigint CHECK(generation>0), finished_at timestamptz,
  result jsonb CHECK(jsonb_typeof(result)='object'), error_code text,
  CHECK(expires_at>submitted_at), CHECK((started_at IS NULL)=(generation IS NULL)),
  CHECK(num_nonnulls(result,error_code)=(finished_at IS NOT NULL)::integer)
);
CREATE UNIQUE INDEX one_active_retrieval_retry ON retrieval_retries(publication_id) WHERE finished_at IS NULL;
CREATE INDEX retrieval_retry_due ON retrieval_retries(context_id,expires_at) WHERE finished_at IS NULL;
CREATE INDEX retrieval_retry_history ON retrieval_retries(publication_id,submitted_at DESC,id DESC);
CREATE FUNCTION freeze_retrieval_outcome() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.finished_at IS NOT NULL THEN RAISE EXCEPTION 'RETRIEVAL_OUTCOME_IMMUTABLE'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER freeze_retrieval_retry BEFORE UPDATE ON retrieval_retries FOR EACH ROW EXECUTE FUNCTION freeze_retrieval_outcome();
GRANT SELECT ON retrieval_retries TO bb_reader;
GRANT INSERT (context_id,publication_id,actor_id,command_key,reason,source_selector,request_id) ON retrieval_retries TO bb_reader;
GRANT UPDATE (started_at,generation,finished_at,result,error_code) ON retrieval_retries TO bb_reader;
