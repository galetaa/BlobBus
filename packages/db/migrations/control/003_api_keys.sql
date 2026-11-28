CREATE TABLE api_keys (
  key_id uuid PRIMARY KEY,secret_digest bb_bytes32 NOT NULL,owner_id uuid NOT NULL REFERENCES users(id),
  label text NOT NULL, created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),expires_at timestamptz,
  profile text NOT NULL CHECK(profile IN ('local-demo','prod-like')),revoked_at timestamptz,last_used_at timestamptz,
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  CHECK(expires_at IS NOT NULL OR profile='local-demo'),
  CHECK(expires_at IS NULL OR (expires_at>created_at AND (profile='local-demo' OR expires_at<=created_at+interval '90 days')))
);
CREATE TABLE principal_grants (
  principal_id uuid NOT NULL REFERENCES api_keys(key_id),app_id bb_bytes32 NOT NULL, action text NOT NULL,
  producer bb_address NOT NULL,producer_epoch bb_uint64 NOT NULL,service_class smallint NOT NULL CHECK(service_class BETWEEN 1 AND 3),
  PRIMARY KEY(principal_id,app_id,action,producer,producer_epoch,service_class)
);
CREATE VIEW active_intake_keys AS SELECT k.key_id,k.secret_digest FROM api_keys k JOIN users u ON u.id=k.owner_id
  WHERE k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at>clock_timestamp()) AND u.status='ACTIVE';
GRANT SELECT ON active_intake_keys,principal_grants TO bb_intake_auth;
CREATE FUNCTION mark_key_used(used_key uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $$ UPDATE control.api_keys SET last_used_at=statement_timestamp() WHERE key_id=used_key AND revoked_at IS NULL $$;
REVOKE ALL ON FUNCTION mark_key_used(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mark_key_used(uuid) TO bb_intake_auth;
GRANT SELECT,INSERT ON api_keys,principal_grants TO bb_control;
GRANT UPDATE(revoked_at,revision) ON api_keys TO bb_control;
