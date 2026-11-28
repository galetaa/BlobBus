-- Resolve only this session and app. Keep the actor locked until the publisher
-- transaction finishes so a concurrent revocation orders before or after it.
CREATE FUNCTION policy_actor(session_digest bytea, application_id bytea)
RETURNS TABLE(actor_id uuid,can_read boolean,can_operate boolean)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT u.id,application_id=ANY(u.app_ids) AND 'config:read'=ANY(u.scopes)
    AND u.role IN ('viewer','operator','owner'),
    application_id=ANY(u.app_ids) AND u.role IN ('operator','owner') AND 'scheduler:operate'=ANY(u.scopes)
  FROM control.sessions s JOIN control.users u ON u.id=s.user_id AND s.auth_revision=u.auth_revision
  WHERE s.token_digest=session_digest AND s.revoked_at IS NULL AND u.status='ACTIVE'
    AND least(s.idle_expires_at,s.absolute_expires_at)>clock_timestamp()
  FOR SHARE OF s,u
$$;
REVOKE ALL ON FUNCTION policy_actor(bytea,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy_actor(bytea,bytea) TO bb_intake_auth;
