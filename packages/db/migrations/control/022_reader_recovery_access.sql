-- The control transaction holds the session and account locks through admission to the reader database.
CREATE FUNCTION reader_recovery_actor(session_digest bytea, application_id bytea)
RETURNS TABLE(actor_id uuid,can_operate boolean,can_inspect boolean)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT p.actor_id,application_id=ANY(u.app_ids) AND u.role IN ('operator','owner'),
    application_id=ANY(u.app_ids) AND u.role IN ('viewer','operator','owner') AND 'operations:read'=ANY(u.scopes)
  FROM control.policy_actor(session_digest,application_id) p JOIN control.users u ON u.id=p.actor_id
$$;
REVOKE ALL ON FUNCTION reader_recovery_actor(bytea,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION reader_recovery_actor(bytea,bytea) TO bb_intake_auth;
