CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), login text NOT NULL, normalized_login text NOT NULL UNIQUE,
  display_name text NOT NULL, password_hash text NOT NULL, password_parameters jsonb NOT NULL,
  role text NOT NULL CHECK(role IN ('owner','operator','viewer','benchmark_runner')),
  status text NOT NULL CHECK(status IN ('ACTIVE','DISABLED')),
  auth_revision integer NOT NULL DEFAULT 1 CHECK(auth_revision>0),
  job_grants jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(job_grants)='array'),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(), updated_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);
GRANT SELECT ON users TO bb_control;
GRANT SELECT ON schema_migrations TO bb_control;
