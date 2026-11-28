CREATE FUNCTION publisher_actor(session_digest bytea, application_id bytea)
RETURNS TABLE(actor_id uuid,can_read boolean,can_operate boolean,can_inspect boolean,can_reconcile boolean)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT p.*,application_id=ANY(u.app_ids) AND u.role IN ('owner','operator','viewer') AND 'operations:read'=ANY(u.scopes),
    application_id=ANY(u.app_ids) AND u.role IN ('owner','operator')
  FROM control.policy_actor(session_digest,application_id) p JOIN control.users u ON u.id=p.actor_id
  FOR SHARE OF u
$$;
REVOKE ALL ON FUNCTION publisher_actor(bytea,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION publisher_actor(bytea,bytea) TO bb_intake_auth;
