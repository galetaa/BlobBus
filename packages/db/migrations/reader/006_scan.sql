CREATE TABLE chain_blocks (
  chain_id bb_uint256 NOT NULL, block_hash bb_bytes32 NOT NULL, number bb_uint64 NOT NULL,
  parent_hash bb_bytes32 NOT NULL, timestamp bb_uint64 NOT NULL, source_id text NOT NULL,
  canonical boolean NOT NULL, finalized boolean NOT NULL DEFAULT false,
  CHECK(NOT finalized OR canonical), PRIMARY KEY(chain_id,block_hash),
  UNIQUE(chain_id,number,block_hash)
);
CREATE UNIQUE INDEX canonical_height ON chain_blocks(chain_id,number) WHERE canonical;
ALTER TABLE contexts ADD UNIQUE(id,chain_id);
CREATE TABLE scan_cursors (
  context_id uuid PRIMARY KEY, chain_id bb_uint256 NOT NULL, manifest_digest bb_bytes32 NOT NULL,
  last_number bb_uint64, last_hash bb_bytes32, finalized_number bb_uint64, finalized_hash bb_bytes32, revision bigint NOT NULL DEFAULT 1,
  halted_reason text, CHECK((last_number IS NULL)=(last_hash IS NULL)),
  CHECK((finalized_number IS NULL)=(finalized_hash IS NULL)),
  FOREIGN KEY(context_id,chain_id) REFERENCES contexts(id,chain_id),
  FOREIGN KEY(chain_id,last_number,last_hash) REFERENCES chain_blocks(chain_id,number,block_hash),
  FOREIGN KEY(chain_id,finalized_number,finalized_hash) REFERENCES chain_blocks(chain_id,number,block_hash)
);
CREATE TABLE finality_anchors (
  context_id uuid NOT NULL REFERENCES contexts,number bb_uint64 NOT NULL,block_hash bb_bytes32 NOT NULL,
  source_id text NOT NULL, observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),PRIMARY KEY(context_id,number)
);
CREATE TABLE publications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), context_id uuid NOT NULL,chain_id bb_uint256 NOT NULL, block_hash bb_bytes32 NOT NULL,
  tx_hash bb_bytes32 NOT NULL,transaction_index bb_uint64 NOT NULL,log_index bb_uint64 NOT NULL,
  transport text NOT NULL CHECK(transport IN ('BLOB','CALLDATA','CHECKPOINT')), publisher bb_address NOT NULL,
  topics bytea[] NOT NULL, log_data bytea NOT NULL,advertised jsonb NOT NULL, receipt_status boolean NOT NULL,
  direct_call boolean NOT NULL, first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(chain_id,block_hash,tx_hash,log_index),UNIQUE(id,context_id),
  FOREIGN KEY(context_id,chain_id) REFERENCES contexts(id,chain_id),
  FOREIGN KEY(chain_id,block_hash) REFERENCES chain_blocks(chain_id,block_hash)
);
CREATE INDEX publications_block ON publications(chain_id,block_hash);
CREATE TABLE retrieval_jobs (
  publication_id uuid PRIMARY KEY REFERENCES publications, state text NOT NULL CHECK(state IN ('PENDING','IN_PROGRESS','DONE','RETRY','UNSUPPORTED')),
  attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_owner uuid,lease_until timestamptz, generation bigint NOT NULL DEFAULT 0, last_reason text
);
CREATE INDEX retrieval_due ON retrieval_jobs(state,next_attempt_at);
CREATE TABLE publication_contents (
  publication_id uuid PRIMARY KEY REFERENCES publications, batch_hash bb_bytes32, retained_bytes bytea,
  availability text NOT NULL CHECK(availability IN ('UNKNOWN','AVAILABLE','UNAVAILABLE','CORRUPT')),
  structure_status text CHECK(structure_status IN ('VALID','PARTIALLY_VALID','STRUCTURE_INVALID')),
  verification_evidence jsonb, verified_at timestamptz,
  CHECK(octet_length(retained_bytes)<=131072)
);
CREATE TABLE event_occurrences (
  publication_id uuid NOT NULL,record_index smallint NOT NULL CHECK(record_index BETWEEN 0 AND 255),
  context_id uuid NOT NULL,event_id bb_bytes32 NOT NULL,signature_id uuid NOT NULL,
  record_result text NOT NULL,authentic_authorized boolean NOT NULL,
  PRIMARY KEY(publication_id,record_index),FOREIGN KEY(publication_id,context_id) REFERENCES publications(id,context_id),
  FOREIGN KEY(context_id,event_id,signature_id) REFERENCES event_signatures(context_id,event_id,id)
);
CREATE INDEX occurrences_logical ON event_occurrences(context_id,event_id);
GRANT SELECT ON chain_blocks,scan_cursors,finality_anchors,publications,retrieval_jobs,publication_contents,event_occurrences TO bb_reader;
GRANT INSERT ON chain_blocks,finality_anchors,publications,retrieval_jobs,publication_contents,event_occurrences TO bb_reader;
GRANT UPDATE(canonical,finalized) ON chain_blocks TO bb_reader;
GRANT UPDATE(last_number,last_hash,finalized_number,finalized_hash,revision,halted_reason) ON scan_cursors TO bb_reader;
GRANT UPDATE(state,attempts,next_attempt_at,lease_owner,lease_until,generation,last_reason) ON retrieval_jobs TO bb_reader;
GRANT UPDATE(availability,structure_status,batch_hash,retained_bytes,verification_evidence,verified_at) ON publication_contents TO bb_reader;
-- A canonical uint64 sequence of zero is record-level invalid evidence in a reader.
ALTER TABLE event_contents DROP CONSTRAINT event_contents_sequence_check;
ALTER TABLE publication_contents ADD COLUMN retained_blob bytea CHECK(octet_length(retained_blob)=131072);
GRANT UPDATE(retained_blob) ON publication_contents TO bb_reader;
CREATE TABLE retrieval_observations (
  publication_id uuid NOT NULL REFERENCES publications, generation bigint NOT NULL, source_id text NOT NULL,
  outcome text NOT NULL, reason text, observed_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(publication_id,generation)
);
GRANT SELECT,INSERT ON retrieval_observations TO bb_reader;
