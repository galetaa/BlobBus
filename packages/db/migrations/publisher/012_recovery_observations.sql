-- Evidence of a canonical transaction outside a restored nonce ledger. An
-- orphan on a later investigation remains a separate historical observation.
CREATE TABLE recovery_nonce_observations (
  signer_account_id uuid NOT NULL REFERENCES signer_accounts,
  account_nonce bb_uint64 NOT NULL,
  block_hash bb_bytes32 NOT NULL,
  tx_hash bb_bytes32 NOT NULL,
  block_number bb_uint64 NOT NULL,
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence)='object'),
  source_id text NOT NULL CHECK (length(source_id) BETWEEN 1 AND 96),
  genesis_hash bb_bytes32 NOT NULL,
  observed_head_hash bb_bytes32 NOT NULL,
  observed_head_number bb_uint64 NOT NULL CHECK (observed_head_number>=block_number),
  first_observed_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY(signer_account_id,account_nonce,block_hash)
);
GRANT SELECT, INSERT ON recovery_nonce_observations TO bb_publisher;
