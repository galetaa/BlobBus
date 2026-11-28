ALTER TABLE memberships ADD COLUMN local_epoch integer NOT NULL DEFAULT 0 CHECK(local_epoch>=0);
GRANT UPDATE(local_epoch) ON memberships TO bb_cloud_provision;
ALTER POLICY own_membership ON memberships USING(local_context() AND installation_id::text=installation()
  AND local_user_id::text=actor() AND status='ACTIVE' AND local_epoch::text=current_setting('bb.membership_epoch',true));
CREATE OR REPLACE FUNCTION member_of(w uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM bb_cloud.memberships m WHERE m.workspace_id=w AND m.local_user_id::text=bb_cloud.actor()
   AND m.status='ACTIVE' AND m.installation_id::text=bb_cloud.installation()
   AND m.local_epoch::text=current_setting('bb.membership_epoch',true))
$$;
