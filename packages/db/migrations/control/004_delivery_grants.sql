-- Subscription IDs originate in the independently deployed reader. No cross-store foreign keys.
CREATE TABLE delivery_grants (
  principal_id uuid NOT NULL REFERENCES api_keys(key_id), app_id bb_bytes32 NOT NULL,
  subscription_id uuid NOT NULL, action text NOT NULL CHECK(action IN ('deliveries:consume','payload:read','deliveries:read')),
  PRIMARY KEY(principal_id,app_id,subscription_id,action)
);
GRANT SELECT ON delivery_grants TO bb_intake_auth;
GRANT SELECT,INSERT,DELETE ON delivery_grants TO bb_control;
