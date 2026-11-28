ALTER TABLE users ADD COLUMN app_ids bb_bytes32[] NOT NULL DEFAULT '{}';
ALTER TABLE users ADD COLUMN scopes text[] NOT NULL DEFAULT '{}';
CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), token_digest bb_bytes32 NOT NULL UNIQUE,user_id uuid NOT NULL REFERENCES users(id),
  auth_revision integer NOT NULL CHECK(auth_revision>0), csrf_digest bb_bytes32 NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  idle_expires_at timestamptz NOT NULL,absolute_expires_at timestamptz NOT NULL,revoked_at timestamptz,
  CHECK(idle_expires_at<=absolute_expires_at AND absolute_expires_at<=created_at+interval '8 hours' AND created_at<absolute_expires_at)
);
CREATE INDEX user_sessions ON sessions(user_id) WHERE revoked_at IS NULL;
CREATE FUNCTION bump_auth_revision() RETURNS trigger LANGUAGE plpgsql SET search_path=control,pg_catalog,pg_temp AS $$
BEGIN
  IF (NEW.role,NEW.status,NEW.password_hash,NEW.app_ids,NEW.scopes,NEW.job_grants) IS DISTINCT FROM
    (OLD.role,OLD.status,OLD.password_hash,OLD.app_ids,OLD.scopes,OLD.job_grants) THEN
    NEW.auth_revision:=OLD.auth_revision+1;
    UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=OLD.id AND revoked_at IS NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER revoke_user_sessions BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION bump_auth_revision();
CREATE FUNCTION lock_job_actor(session_digest bytea) RETURNS TABLE(id uuid,auth_revision integer,role text,app_ids text[],scopes text[],job_grants jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path=control,pg_catalog,pg_temp AS $$
  SELECT u.id,u.auth_revision,u.role,ARRAY(SELECT '0x'||encode(a,'hex') FROM unnest(u.app_ids) a),u.scopes,u.job_grants
  FROM users u JOIN sessions s ON u.id=s.user_id AND u.auth_revision=s.auth_revision
  WHERE s.token_digest=session_digest AND s.revoked_at IS NULL AND u.status='ACTIVE' AND
    s.idle_expires_at>clock_timestamp() AND s.absolute_expires_at>clock_timestamp() FOR SHARE OF u,s
$$;
REVOKE ALL ON FUNCTION lock_job_actor(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lock_job_actor(bytea) TO bb_job_auth;
GRANT SELECT,INSERT ON sessions TO bb_control;
GRANT UPDATE(revoked_at,last_seen_at,idle_expires_at) ON sessions TO bb_control;
GRANT INSERT ON users TO bb_control;
GRANT UPDATE(display_name,password_hash,password_parameters,role,status,app_ids,scopes,job_grants,updated_at) ON users TO bb_control;
