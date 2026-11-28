CREATE TABLE login_limits (
  subject bytea PRIMARY KEY CHECK(octet_length(subject)=32),
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL CHECK(attempts BETWEEN 1 AND 31)
);
CREATE INDEX login_limit_expiry ON login_limits(expires_at);
GRANT SELECT, INSERT, UPDATE, DELETE ON login_limits TO bb_control;

CREATE TABLE auth_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  action text NOT NULL CHECK(action IN ('BOOTSTRAP_OWNER','LOGIN','LOGOUT','PASSWORD_CHANGED')),
  actor_id uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX auth_audit_actor ON auth_audit(actor_id,created_at);
GRANT INSERT ON auth_audit TO bb_control;
