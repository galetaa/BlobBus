CREATE TABLE cloud_write_limits (
 actor_id uuid NOT NULL REFERENCES users(id),
 workspace_id uuid NOT NULL,
 expires_at timestamptz NOT NULL,
 attempts integer NOT NULL CHECK(attempts BETWEEN 1 AND 31),
 PRIMARY KEY(actor_id,workspace_id)
);
CREATE INDEX cloud_write_limits_expiry ON cloud_write_limits(expires_at);
GRANT SELECT,INSERT,UPDATE,DELETE ON cloud_write_limits TO bb_control;
