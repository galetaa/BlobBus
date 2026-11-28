CREATE TABLE cloud_provisioning (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),actor_id uuid NOT NULL REFERENCES users(id),target_id uuid NOT NULL REFERENCES users(id),
 installation_id uuid NOT NULL,workspace_id uuid NOT NULL,idempotency_key uuid NOT NULL,request_digest bb_bytes32 NOT NULL,
 state text NOT NULL CHECK(state IN ('PENDING','FAILED','APPLIED')), remote_operation_id uuid,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(actor_id,idempotency_key),CHECK((state='APPLIED')=(remote_operation_id IS NOT NULL))
);
CREATE INDEX cloud_provisioning_actor ON cloud_provisioning(actor_id,workspace_id,updated_at,id);
GRANT SELECT,INSERT ON cloud_provisioning TO bb_control;
GRANT UPDATE(state,remote_operation_id,updated_at) ON cloud_provisioning TO bb_control;
