CREATE TABLE direct_account (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), chain_id TEXT NOT NULL,registry TEXT NOT NULL,app_id TEXT NOT NULL,
 payer TEXT NOT NULL,upstream_payer TEXT NOT NULL CHECK(upstream_payer<>payer),initial_nonce TEXT NOT NULL,next_nonce TEXT NOT NULL,total_wei TEXT NOT NULL,reserved_wei TEXT NOT NULL,
 finalized_wei TEXT NOT NULL,halt TEXT
) STRICT;
CREATE TABLE direct_families (
 id TEXT PRIMARY KEY, request_digest TEXT NOT NULL, batch_hash TEXT NOT NULL, envelopes TEXT NOT NULL,
 transport TEXT NOT NULL CHECK(transport IN ('CALLDATA','BLOB')), nonce TEXT NOT NULL UNIQUE, gas_limit TEXT NOT NULL,
 upper_wei TEXT NOT NULL, per_tx_cap TEXT NOT NULL, decision TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
 state TEXT NOT NULL CHECK(state IN ('PREPARED','SIGNED','UNKNOWN','SUBMITTED','MINED_SUCCESS','MINED_REVERT','FINAL_SUCCESS','FINAL_REVERT')),
 canonical_block TEXT, canonical_height TEXT, canonical_attempt INTEGER, actual_wei TEXT, created_at_ms INTEGER NOT NULL
) STRICT;
CREATE TABLE direct_attempts (
 family_id TEXT NOT NULL REFERENCES direct_families(id),generation INTEGER NOT NULL CHECK(generation>=0),
 max_fee TEXT NOT NULL,tip TEXT NOT NULL,blob_fee TEXT NOT NULL,
 digest TEXT,network_sha256 TEXT,tx_hash TEXT UNIQUE,raw_tx BLOB,network_bytes BLOB,PRIMARY KEY(family_id,generation),
 CHECK((tx_hash IS NULL AND network_sha256 IS NULL AND digest IS NULL AND raw_tx IS NULL AND network_bytes IS NULL)
    OR (tx_hash IS NOT NULL AND network_sha256 IS NOT NULL AND digest IS NOT NULL AND raw_tx IS NOT NULL AND network_bytes IS NOT NULL))
) STRICT;
CREATE TRIGGER immutable_direct_signature BEFORE UPDATE ON direct_attempts WHEN OLD.tx_hash IS NOT NULL
BEGIN SELECT RAISE(ABORT,'IMMUTABLE_SIGNED_TRANSACTION');END;
CREATE TRIGGER immutable_direct_intent BEFORE UPDATE OF request_digest,batch_hash,envelopes,nonce,gas_limit,transport,per_tx_cap,decision ON direct_families
BEGIN SELECT RAISE(ABORT,'IMMUTABLE_DIRECT_INTENT');END;
CREATE TABLE direct_members (
 family_id TEXT NOT NULL REFERENCES direct_families(id), event_id TEXT NOT NULL, lane_id TEXT NOT NULL,sequence TEXT NOT NULL,
 PRIMARY KEY(family_id,event_id),UNIQUE(family_id,lane_id,sequence)
) STRICT;
CREATE INDEX direct_members_position ON direct_members(lane_id,sequence);
CREATE TABLE direct_receipts (
 family_id TEXT NOT NULL REFERENCES direct_families(id),hash TEXT NOT NULL,block_hash TEXT NOT NULL,
 canonical INTEGER NOT NULL CHECK(canonical IN (0,1)), finalized INTEGER NOT NULL CHECK(finalized IN (0,1)),
 receipt TEXT NOT NULL, PRIMARY KEY(family_id,hash,block_hash)
) STRICT;
CREATE TABLE direct_ledger (
 family_id TEXT NOT NULL REFERENCES direct_families(id),generation INTEGER NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('RESERVE','ACTUAL','RELEASE')),
 amount_wei TEXT NOT NULL,PRIMARY KEY(family_id,generation,kind)
) STRICT;
CREATE TABLE direct_sends (
 id INTEGER PRIMARY KEY,family_id TEXT NOT NULL,generation INTEGER NOT NULL,observed_at_ms INTEGER NOT NULL,
 outcome TEXT NOT NULL CHECK(outcome IN ('BROADCAST_INTENT','RPC_ACCEPTED','RPC_UNKNOWN')),
 FOREIGN KEY(family_id,generation) REFERENCES direct_attempts
) STRICT;
CREATE TABLE direct_requests (
 id TEXT PRIMARY KEY, request_digest TEXT NOT NULL, first_seen_ms INTEGER NOT NULL
) STRICT;
