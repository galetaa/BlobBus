CREATE TABLE contexts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), chain_id bb_uint256 NOT NULL CHECK(chain_id>0),
  registry bb_address NOT NULL CHECK(registry<>decode(repeat('00',20),'hex')),
  app_id bb_bytes32 NOT NULL CHECK(app_id<>decode(repeat('00',32),'hex')),
  deployment_start_block bb_uint64 NOT NULL, protocol_version smallint NOT NULL CHECK(protocol_version=1),
  UNIQUE(chain_id,registry,app_id)
);
CREATE TABLE lanes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), lane_id bb_bytes32 NOT NULL UNIQUE,
  context_id uuid NOT NULL REFERENCES contexts, producer bb_address NOT NULL, producer_epoch bb_uint64 NOT NULL,
  stream_id bb_bytes32 NOT NULL, UNIQUE(context_id,producer,producer_epoch,stream_id), UNIQUE(context_id,id)
);
CREATE TABLE event_contents (
  context_id uuid NOT NULL, event_id bb_bytes32 NOT NULL, lane_pk uuid NOT NULL,
  sequence bb_uint64 NOT NULL CHECK(sequence>=1), previous_event_id bb_bytes32 NOT NULL,
  schema_id bb_bytes32 NOT NULL, event_type bigint NOT NULL CHECK(event_type BETWEEN 0 AND 4294967295),
  created_at_ms bb_uint64 NOT NULL, service_class smallint NOT NULL CHECK(service_class BETWEEN 0 AND 255),
  payload_hash bb_bytes32 NOT NULL, payload bytea NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT transaction_timestamp(), ingest_id bigint GENERATED ALWAYS AS IDENTITY,
  PRIMARY KEY(context_id,event_id), UNIQUE(context_id,event_id,lane_pk,sequence),
  FOREIGN KEY(context_id,lane_pk) REFERENCES lanes(context_id,id)
);
CREATE INDEX event_position_idx ON event_contents(lane_pk,sequence);
CREATE UNIQUE INDEX event_ingest_idx ON event_contents(context_id,ingest_id);
CREATE TABLE event_signatures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), context_id uuid NOT NULL, event_id bb_bytes32 NOT NULL,
  signature_hash bb_bytes32 NOT NULL, signature bytea NOT NULL CHECK(octet_length(signature)<=126972),
  crypto_result text NOT NULL CHECK(crypto_result IN ('VALID','INVALID')), verifier_version text NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT transaction_timestamp(), source_ref text NOT NULL,
  CHECK (crypto_result <> 'VALID' OR octet_length(signature)=65),
  FOREIGN KEY(context_id,event_id) REFERENCES event_contents,
  UNIQUE(context_id,event_id,signature_hash), UNIQUE(context_id,event_id,id)
);
CREATE TABLE lane_positions (
  lane_pk uuid NOT NULL, sequence bb_uint64 NOT NULL, context_id uuid NOT NULL,
  first_authentic_event_id bb_bytes32 NOT NULL, disputed boolean NOT NULL DEFAULT false,
  first_seen_at timestamptz NOT NULL DEFAULT transaction_timestamp(), PRIMARY KEY(lane_pk,sequence),
  FOREIGN KEY(context_id,first_authentic_event_id,lane_pk,sequence) REFERENCES event_contents(context_id,event_id,lane_pk,sequence)
);
CREATE TABLE position_candidates (
  lane_pk uuid NOT NULL, sequence bb_uint64 NOT NULL, context_id uuid NOT NULL, event_id bb_bytes32 NOT NULL,
  authentic_at timestamptz NOT NULL DEFAULT transaction_timestamp(), PRIMARY KEY(lane_pk,sequence,event_id),
  FOREIGN KEY(lane_pk,sequence) REFERENCES lane_positions,
  FOREIGN KEY(context_id,event_id,lane_pk,sequence) REFERENCES event_contents(context_id,event_id,lane_pk,sequence)
);
CREATE TABLE conflict_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), context_id uuid NOT NULL, lane_pk uuid NOT NULL,
  sequence bb_uint64 NOT NULL, kind text NOT NULL CHECK(kind IN ('SAME_POSITION','PREDECESSOR_MISMATCH')),
  sequence_a bb_uint64 NOT NULL, event_a bb_bytes32 NOT NULL, signature_a_id uuid NOT NULL,
  sequence_b bb_uint64 NOT NULL, event_b bb_bytes32 NOT NULL, signature_b_id uuid NOT NULL,
  detected_at timestamptz NOT NULL DEFAULT transaction_timestamp(), source_ref text NOT NULL,
  CHECK ((kind='SAME_POSITION' AND sequence_a=sequence AND sequence_b=sequence AND event_a<event_b)
    OR (kind='PREDECESSOR_MISMATCH' AND sequence_a+1=sequence AND sequence_b=sequence)),
  FOREIGN KEY(lane_pk,sequence_a,event_a) REFERENCES position_candidates,
  FOREIGN KEY(lane_pk,sequence_b,event_b) REFERENCES position_candidates,
  FOREIGN KEY(context_id,event_a,signature_a_id) REFERENCES event_signatures(context_id,event_id,id),
  FOREIGN KEY(context_id,event_b,signature_b_id) REFERENCES event_signatures(context_id,event_id,id),
  UNIQUE(lane_pk,sequence,kind,event_a,event_b)
);
