CREATE TABLE signer_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), chain_id bb_uint256 NOT NULL, address bb_address NOT NULL,
  initial_nonce bb_uint64 NOT NULL, next_nonce bb_uint64 NOT NULL CHECK(next_nonce>=initial_nonce),
  lease_owner uuid, lease_until timestamptz, fencing_token bigint NOT NULL DEFAULT 0,
  paused_reason text, UNIQUE(chain_id,address), UNIQUE(id,chain_id),
  CHECK((lease_owner IS NULL)=(lease_until IS NULL))
);
ALTER TABLE contexts ADD UNIQUE(id,chain_id);
CREATE TABLE sender_budgets (
  context_id uuid NOT NULL, account_id uuid NOT NULL, chain_id bb_uint256 NOT NULL,
  total_wei bb_uint256 NOT NULL, reserved_wei bb_uint256 NOT NULL DEFAULT 0,
  finalized_wei bb_uint256 NOT NULL DEFAULT 0, revision bigint NOT NULL DEFAULT 1,
  PRIMARY KEY(context_id,account_id), FOREIGN KEY(context_id,chain_id) REFERENCES contexts(id,chain_id),
  FOREIGN KEY(account_id,chain_id) REFERENCES signer_accounts(id,chain_id)
);
CREATE TABLE batches (
  id uuid PRIMARY KEY, context_id uuid NOT NULL REFERENCES contexts, batch_hash bb_bytes32 NOT NULL,
  batch_bytes bytea NOT NULL, byte_length integer NOT NULL CHECK(byte_length BETWEEN 1 AND 126972),
  message_count integer NOT NULL CHECK(message_count BETWEEN 1 AND 256),
  transport text NOT NULL CHECK(transport IN ('CALLDATA','BLOB')), policy_version integer NOT NULL,
  decision jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK(octet_length(batch_bytes)=byte_length), UNIQUE(id,context_id)
);
CREATE TABLE batch_members (
  batch_id uuid NOT NULL, context_id uuid NOT NULL, event_id bb_bytes32 NOT NULL, signature_id uuid NOT NULL,
  record_index smallint NOT NULL CHECK(record_index BETWEEN 0 AND 255),
  attribution_bytes integer NOT NULL CHECK(attribution_bytes>0), marginal_bytes integer NOT NULL CHECK(marginal_bytes>0),
  selection_class text NOT NULL CHECK(selection_class IN ('FIFO','EDF','DRR')),
  PRIMARY KEY(batch_id,record_index), UNIQUE(batch_id,context_id,event_id),
  FOREIGN KEY(batch_id,context_id) REFERENCES batches(id,context_id),
  FOREIGN KEY(context_id,event_id,signature_id) REFERENCES event_signatures(context_id,event_id,id)
);
CREATE TABLE batch_reservations (
  batch_id uuid NOT NULL, context_id uuid NOT NULL, event_id bb_bytes32 NOT NULL,
  service_debit_bytes integer NOT NULL CHECK(service_debit_bytes>=0),
  status text NOT NULL CHECK(status IN ('ACTIVE','APPLIED','RELEASED')),
  PRIMARY KEY(batch_id,event_id), FOREIGN KEY(batch_id,context_id,event_id) REFERENCES batch_members(batch_id,context_id,event_id)
);
CREATE UNIQUE INDEX one_active_event ON batch_reservations(context_id,event_id) WHERE status='ACTIVE';
ALTER TABLE queue_items ADD FOREIGN KEY(batch_id,context_id) REFERENCES batches(id,context_id);
CREATE TABLE nonce_families (
  id uuid PRIMARY KEY, context_id uuid NOT NULL, signer_account_id uuid NOT NULL, account_nonce bb_uint64 NOT NULL,
  batch_id uuid NOT NULL UNIQUE, gas_limit bb_uint256 NOT NULL CHECK(gas_limit>0),
  blob_versioned_hash bb_bytes32, resolution text NOT NULL DEFAULT 'OPEN'
    CHECK(resolution IN ('OPEN','MINED_SUCCESS','MINED_REVERT','FINAL_SUCCESS','FINAL_REVERT','CANCELLED')),
  FOREIGN KEY(batch_id,context_id) REFERENCES batches(id,context_id),
  FOREIGN KEY(context_id,signer_account_id) REFERENCES sender_budgets(context_id,account_id),
  UNIQUE(id,context_id,signer_account_id)
);
-- A safely cancelled unsigned plan retains its audit trail; its nonce becomes available again.
CREATE UNIQUE INDEX owned_nonce ON nonce_families(signer_account_id,account_nonce) WHERE resolution<>'CANCELLED';
CREATE INDEX open_families ON nonce_families(signer_account_id,account_nonce) WHERE resolution='OPEN';
CREATE TABLE tx_attempts (
  id uuid PRIMARY KEY, family_id uuid NOT NULL REFERENCES nonce_families, generation integer NOT NULL CHECK(generation>=0),
  state text NOT NULL CHECK(state IN ('PREPARED','SIGNED','SUBMITTING','SUBMITTED','UNKNOWN','INCLUDED','REVERTED','FINALIZED','REPLACED','CANCELLED')),
  max_fee bb_uint256 NOT NULL, tip bb_uint256 NOT NULL CHECK(tip<=max_fee), blob_fee bb_uint256 NOT NULL,
  raw_transaction bytea, network_bytes bytea, tx_hash bb_bytes32 UNIQUE,
  fence_at_write bigint NOT NULL, revision bigint NOT NULL DEFAULT 1,
  UNIQUE(family_id,generation), UNIQUE(id,family_id),
  CHECK((state IN ('PREPARED','CANCELLED'))=(tx_hash IS NULL)),
  CHECK((raw_transaction IS NULL)=(tx_hash IS NULL) AND (network_bytes IS NULL)=(tx_hash IS NULL)),
  CHECK(octet_length(raw_transaction) BETWEEN 1 AND 262144 AND octet_length(network_bytes) BETWEEN 1 AND 524288)
);
CREATE FUNCTION freeze_signed_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.tx_hash IS NOT NULL AND (OLD.tx_hash,OLD.raw_transaction,OLD.network_bytes)
    IS DISTINCT FROM (NEW.tx_hash,NEW.raw_transaction,NEW.network_bytes) THEN
    RAISE EXCEPTION 'IMMUTABLE_SIGNED_TRANSACTION';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER freeze_signed BEFORE UPDATE ON tx_attempts FOR EACH ROW EXECUTE FUNCTION freeze_signed_attempt();
CREATE TABLE budget_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), context_id uuid NOT NULL, account_id uuid NOT NULL,
  family_id uuid NOT NULL, attempt_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('RESERVE','RELEASE','ACTUAL')), amount_wei bb_uint256 NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(family_id,context_id,account_id) REFERENCES nonce_families(id,context_id,signer_account_id),
  FOREIGN KEY(attempt_id,family_id) REFERENCES tx_attempts(id,family_id), UNIQUE(attempt_id,kind)
);
CREATE TABLE tx_send_observations (
  id uuid PRIMARY KEY, attempt_id uuid NOT NULL REFERENCES tx_attempts, source_id text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(), finished_at timestamptz,
  outcome text CHECK(outcome IN ('ACCEPTED','UNKNOWN')), CHECK((finished_at IS NULL)=(outcome IS NULL))
);
GRANT SELECT ON signer_accounts,sender_budgets,batches,batch_members,batch_reservations,nonce_families,tx_attempts,budget_ledger,tx_send_observations TO bb_publisher;
GRANT INSERT ON batches,batch_members,batch_reservations,nonce_families,tx_attempts,budget_ledger,tx_send_observations TO bb_publisher;
GRANT UPDATE(lease_owner,lease_until,fencing_token,next_nonce,paused_reason) ON signer_accounts TO bb_publisher;
GRANT UPDATE(reserved_wei,finalized_wei,revision) ON sender_budgets TO bb_publisher;
GRANT UPDATE(status) ON batch_reservations TO bb_publisher;
GRANT UPDATE(resolution) ON nonce_families TO bb_publisher;
GRANT UPDATE(state,raw_transaction,network_bytes,tx_hash,fence_at_write,revision) ON tx_attempts TO bb_publisher;
GRANT UPDATE(finished_at,outcome) ON tx_send_observations TO bb_publisher;
CREATE INDEX queued_lane_sequence ON queue_items(lane_pk,sequence) WHERE state='QUEUED';
CREATE INDEX queued_lane_deadline ON queue_items(lane_pk,deadline_at,sequence) WHERE state='QUEUED';
CREATE TABLE receipt_observations (
  attempt_id uuid NOT NULL REFERENCES tx_attempts, block_hash bb_bytes32 NOT NULL, block_number bb_uint64 NOT NULL,
  success boolean NOT NULL, gas_used bb_uint256 NOT NULL, gas_price bb_uint256 NOT NULL,
  blob_gas_used bb_uint256 NOT NULL, blob_gas_price bb_uint256 NOT NULL, actual_wei bb_uint256 NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(), canonical boolean NOT NULL, finalized boolean NOT NULL,
  CHECK(NOT finalized OR canonical),CHECK(actual_wei=gas_used*gas_price+blob_gas_used*blob_gas_price),
  PRIMARY KEY(attempt_id,block_hash)
);
CREATE UNIQUE INDEX one_canonical_receipt_per_attempt ON receipt_observations(attempt_id) WHERE canonical;
GRANT SELECT,INSERT ON receipt_observations TO bb_publisher;
GRANT UPDATE(canonical,finalized) ON receipt_observations TO bb_publisher;
