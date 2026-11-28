CREATE TABLE checkpoint_relay_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), context_id uuid NOT NULL REFERENCES contexts,
  checkpoint_id bb_bytes32 NOT NULL, producer bb_address NOT NULL, statement jsonb NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  UNIQUE(context_id,checkpoint_id), UNIQUE(id,context_id)
);
CREATE INDEX checkpoint_relay_fifo ON checkpoint_relay_jobs(context_id,accepted_at,id);
CREATE INDEX checkpoint_relay_producer ON checkpoint_relay_jobs(context_id,producer);
GRANT SELECT,INSERT ON checkpoint_relay_jobs TO bb_publisher;
ALTER TABLE nonce_families ALTER COLUMN batch_id DROP NOT NULL,
  ADD COLUMN checkpoint_operation_id uuid,
  ADD FOREIGN KEY(checkpoint_operation_id,context_id) REFERENCES checkpoint_relay_jobs(id,context_id),
  ADD CHECK(num_nonnulls(batch_id,checkpoint_operation_id)=1),
  ADD CHECK(checkpoint_operation_id IS NULL OR blob_versioned_hash IS NULL);
CREATE UNIQUE INDEX checkpoint_live_family ON nonce_families(checkpoint_operation_id)
  WHERE checkpoint_operation_id IS NOT NULL AND resolution<>'CANCELLED';
