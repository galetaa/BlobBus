ALTER TABLE users ADD COLUMN cloud_membership_epoch integer NOT NULL DEFAULT 0 CHECK(cloud_membership_epoch>=0);
UPDATE users SET cloud_membership_epoch=1 WHERE status='DISABLED';
CREATE INDEX users_cloud_cleanup ON users(id) WHERE cloud_membership_epoch>0;
CREATE FUNCTION bump_cloud_membership_epoch() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  NEW.cloud_membership_epoch:=OLD.cloud_membership_epoch+1;
  RETURN NEW;
END $$;
CREATE TRIGGER disable_cloud_memberships BEFORE UPDATE OF status ON users FOR EACH ROW
  WHEN(OLD.status='ACTIVE' AND NEW.status='DISABLED') EXECUTE FUNCTION bump_cloud_membership_epoch();
ALTER TABLE cloud_provisioning ADD COLUMN target_epoch integer NOT NULL DEFAULT 0 CHECK(target_epoch>=0);
