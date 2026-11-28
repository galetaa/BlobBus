ALTER TABLE users ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK(revision>0);
CREATE FUNCTION advance_user_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (NEW.display_name,NEW.role,NEW.status,NEW.password_hash,NEW.app_ids,NEW.scopes,NEW.job_grants)
   IS DISTINCT FROM (OLD.display_name,OLD.role,OLD.status,OLD.password_hash,OLD.app_ids,OLD.scopes,OLD.job_grants)
 THEN NEW.revision:=OLD.revision+1; NEW.updated_at:=clock_timestamp(); END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER advance_user_revision BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION advance_user_revision();
CREATE TABLE user_operations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),actor_id uuid NOT NULL REFERENCES users(id),target_id uuid NOT NULL REFERENCES users(id),
 action text NOT NULL CHECK(action IN('CREATE','UPDATE','RESET_PASSWORD')), idempotency_key uuid NOT NULL,request_digest bb_bytes32 NOT NULL,
 reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 500),result_revision integer NOT NULL CHECK(result_revision>0),created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(actor_id,idempotency_key)
);
GRANT SELECT,INSERT ON user_operations TO bb_control;
CREATE TABLE user_list_snapshots (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),actor_id uuid NOT NULL REFERENCES users(id),auth_revision integer NOT NULL,
 page_size integer NOT NULL CHECK(page_size BETWEEN 1 AND 200),created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 expires_at timestamptz NOT NULL DEFAULT statement_timestamp()+interval '300 seconds'
);
CREATE INDEX user_snapshot_expiry ON user_list_snapshots(expires_at);
CREATE TABLE user_snapshot_rows (
 snapshot_id uuid NOT NULL REFERENCES user_list_snapshots ON DELETE CASCADE,ordinal integer NOT NULL,metadata jsonb NOT NULL,
 PRIMARY KEY(snapshot_id,ordinal)
);
GRANT SELECT,INSERT,DELETE ON user_list_snapshots,user_snapshot_rows TO bb_control;
