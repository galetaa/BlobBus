CREATE TABLE checkpoint_grants (
  principal_id uuid NOT NULL REFERENCES api_keys(key_id), app_id bb_bytes32 NOT NULL,
  producer bb_address NOT NULL, producer_epoch bb_uint64 NOT NULL, stream_id bb_bytes32 NOT NULL,
  PRIMARY KEY(principal_id,app_id,producer,producer_epoch,stream_id)
);
GRANT SELECT ON checkpoint_grants TO bb_intake_auth;
GRANT SELECT,INSERT,DELETE ON checkpoint_grants TO bb_control;
