CREATE TABLE event_validation (
  context_id uuid NOT NULL, event_id bb_bytes32 NOT NULL,
  verification text NOT NULL CHECK(verification IN ('UNVERIFIED','VALID','INVALID','CONFLICT')),
  reason_codes text[] NOT NULL, schema_result text NOT NULL,authorization_result text NOT NULL,
  manifest_version integer NOT NULL CHECK(manifest_version>0),revision bigint NOT NULL DEFAULT 1,
  checked_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY(context_id,event_id),FOREIGN KEY(context_id,event_id) REFERENCES event_contents
);
