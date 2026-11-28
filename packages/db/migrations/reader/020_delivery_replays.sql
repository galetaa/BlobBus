ALTER TABLE deliveries ADD UNIQUE(id,subscription_id,context_id);
CREATE TABLE delivery_replays (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), context_id uuid NOT NULL, subscription_id uuid NOT NULL,
  delivery_id uuid NOT NULL, expected_generation integer NOT NULL CHECK(expected_generation>=0),
  FOREIGN KEY(delivery_id,subscription_id,context_id) REFERENCES deliveries(id,subscription_id,context_id),
  FOREIGN KEY(delivery_id,expected_generation) REFERENCES dlq_entries(delivery_id,replay_generation),
  actor_id uuid NOT NULL, command_key uuid NOT NULL, UNIQUE(actor_id,command_key),
  reason text NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 500), request_id text NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT transaction_timestamp()+interval '5 minutes',
  finished_at timestamptz, new_generation integer, error_code text,
  CHECK (expires_at>submitted_at), CHECK (new_generation=expected_generation+1),
  CHECK (error_code IN ('REPLAY_EXPIRED','REPLAY_BLOCKED','READER_HALTED')),
  CHECK (num_nonnulls(new_generation,error_code)=(finished_at IS NOT NULL)::integer)
);
CREATE UNIQUE INDEX one_pending_delivery_replay ON delivery_replays(delivery_id) WHERE finished_at IS NULL;
CREATE INDEX delivery_replay_queue ON delivery_replays(context_id,submitted_at,id) WHERE finished_at IS NULL;
CREATE FUNCTION freeze_delivery_replay_outcome() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.finished_at IS NOT NULL THEN RAISE EXCEPTION 'DELIVERY_REPLAY_OUTCOME_IMMUTABLE'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER freeze_delivery_replay BEFORE UPDATE ON delivery_replays FOR EACH ROW EXECUTE FUNCTION freeze_delivery_replay_outcome();
GRANT SELECT ON delivery_replays TO bb_reader;
GRANT INSERT(context_id,subscription_id,delivery_id,expected_generation,actor_id,command_key,reason,request_id) ON delivery_replays TO bb_reader;
GRANT UPDATE(finished_at,new_generation,error_code) ON delivery_replays TO bb_reader;
