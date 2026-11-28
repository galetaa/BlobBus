CREATE TABLE producer_lanes (
  lane_id BLOB PRIMARY KEY CHECK(length(lane_id)=32),
  chain_id TEXT NOT NULL, registry BLOB NOT NULL CHECK(length(registry)=20),
  app_id BLOB NOT NULL CHECK(length(app_id)=32), producer BLOB NOT NULL CHECK(length(producer)=20),
  epoch TEXT NOT NULL, stream_id BLOB NOT NULL CHECK(length(stream_id)=32),
  last_sequence TEXT NOT NULL, last_event_id BLOB NOT NULL CHECK(length(last_event_id)=32),
  UNIQUE(chain_id,registry,app_id,producer,epoch,stream_id)
) STRICT;
CREATE TABLE outbox (
  event_id BLOB NOT NULL PRIMARY KEY CHECK(length(event_id)=32),
  lane_id BLOB NOT NULL REFERENCES producer_lanes, sequence TEXT NOT NULL,
  sequence_sort TEXT NOT NULL CHECK(sequence_sort=substr('00000000000000000000'||sequence,-20)),
  previous_event_id BLOB NOT NULL CHECK(length(previous_event_id)=32),
  schema_id BLOB NOT NULL CHECK(length(schema_id)=32), event_type INTEGER NOT NULL CHECK(event_type BETWEEN 0 AND 4294967295),
  created_at_ms TEXT NOT NULL, service_class INTEGER NOT NULL CHECK(service_class BETWEEN 1 AND 3),
  payload BLOB NOT NULL CHECK(length(payload)<=8192), payload_hash BLOB NOT NULL CHECK(length(payload_hash)=32),
  signature BLOB CHECK(length(signature)=65), state TEXT NOT NULL,
  retry_at TEXT, attempts INTEGER NOT NULL DEFAULT 0, publisher_receipt TEXT, direct_tx_family TEXT,
  UNIQUE(lane_id,sequence),
  CHECK (sequence <> '0' AND length(sequence) BETWEEN 1 AND 20 AND sequence NOT GLOB '*[^0-9]*'
    AND substr(sequence,1,1) <> '0' AND (length(sequence)<20 OR sequence<='18446744073709551615')),
  CHECK ((state='PENDING_SIGNATURE' AND signature IS NULL) OR
         (state IN ('READY_TO_SEND','ADMITTED','CONFIRMED','ATTENTION_REQUIRED') AND signature IS NOT NULL))
) STRICT;
CREATE INDEX outbox_queue ON outbox(state,lane_id,sequence_sort);
CREATE TRIGGER outbox_immutable BEFORE UPDATE OF event_id,lane_id,sequence,sequence_sort,previous_event_id,schema_id,
  event_type,created_at_ms,service_class,payload,payload_hash ON outbox
BEGIN SELECT RAISE(ABORT,'immutable event'); END;
CREATE TRIGGER signature_immutable BEFORE UPDATE OF signature ON outbox WHEN OLD.signature IS NOT NULL
BEGIN SELECT RAISE(ABORT,'immutable signature'); END;
CREATE TRIGGER lane_identity_immutable BEFORE UPDATE OF lane_id,chain_id,registry,app_id,producer,epoch,stream_id ON producer_lanes
BEGIN SELECT RAISE(ABORT,'immutable lane'); END;
CREATE TABLE outbox_attempts (
  attempt_id INTEGER PRIMARY KEY, event_id BLOB NOT NULL REFERENCES outbox, attempted_at TEXT NOT NULL, outcome TEXT NOT NULL
) STRICT;
CREATE TABLE business_entities (
  business_id TEXT PRIMARY KEY, app_id BLOB NOT NULL, job_id TEXT NOT NULL, executor_id TEXT NOT NULL,
  lane_id BLOB NOT NULL REFERENCES producer_lanes,
  state TEXT NOT NULL CHECK(state IN ('CREATED','STARTED','COMPLETED','FAILED')),
  last_event_id BLOB NOT NULL REFERENCES outbox,
  UNIQUE(app_id,job_id)
) STRICT;
CREATE TABLE job_identity_reservations (
  app_id BLOB NOT NULL, job_id TEXT NOT NULL, draft_id TEXT, business_id TEXT REFERENCES business_entities,
  PRIMARY KEY(app_id,job_id), CHECK ((draft_id IS NULL) <> (business_id IS NULL))
) STRICT;
CREATE TABLE producer_commands (
  command_key TEXT PRIMARY KEY, request_hash TEXT NOT NULL, event_id BLOB NOT NULL REFERENCES outbox
) STRICT;
