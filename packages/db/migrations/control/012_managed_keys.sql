ALTER TABLE user_list_snapshots ADD COLUMN resource text NOT NULL DEFAULT 'users'
  CHECK(resource IN ('users','api-keys'));
ALTER TABLE api_keys ADD COLUMN scope_service_classes smallint[]
  CHECK(scope_service_classes IS NULL OR (cardinality(scope_service_classes)>0 AND scope_service_classes<@ARRAY[1,2,3]::smallint[]));
CREATE TABLE key_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor_id uuid NOT NULL REFERENCES users(id),
  key_id uuid NOT NULL REFERENCES api_keys(key_id), action text NOT NULL CHECK(action IN('CREATE','REVOKE')),
  idempotency_key uuid NOT NULL, request_digest bb_bytes32 NOT NULL,
  reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 500), result_revision integer NOT NULL CHECK(result_revision>0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(), UNIQUE(actor_id,idempotency_key)
);
GRANT SELECT,INSERT ON key_operations TO bb_control;

-- Existing principals are projected from their actual grants, including subscription-scoped credentials.
CREATE VIEW api_key_metadata AS
SELECT k.key_id AS "keyId",k.label,k.owner_id AS "ownerId",k.created_at AS "createdAt",k.expires_at AS "expiresAt",
       k.revoked_at AS "revokedAt",k.last_used_at AS "lastUsedAt",k.revision::text AS revision,
       ARRAY(SELECT DISTINCT g.action FROM (
         SELECT action FROM principal_grants WHERE principal_id=k.key_id
         UNION ALL SELECT 'checkpoints:publish' FROM checkpoint_grants WHERE principal_id=k.key_id
         UNION ALL SELECT action FROM delivery_grants WHERE principal_id=k.key_id
       ) g ORDER BY g.action) AS scopes,
       ARRAY(SELECT '0x'||encode(g.app_id,'hex') FROM (
         SELECT app_id FROM principal_grants WHERE principal_id=k.key_id
         UNION SELECT app_id FROM checkpoint_grants WHERE principal_id=k.key_id
         UNION SELECT app_id FROM delivery_grants WHERE principal_id=k.key_id
       ) g ORDER BY g.app_id) AS "appIds",
       coalesce((SELECT jsonb_agg(jsonb_build_object('producer','0x'||encode(g.producer,'hex'),'producerEpoch',g.producer_epoch::text)
         ORDER BY g.producer,g.producer_epoch) FROM (
           SELECT producer,producer_epoch FROM principal_grants WHERE principal_id=k.key_id
           UNION SELECT producer,producer_epoch FROM checkpoint_grants WHERE principal_id=k.key_id
       ) g),'[]'::jsonb) AS "producerEpochs",
       coalesce(k.scope_service_classes,ARRAY(SELECT DISTINCT service_class FROM principal_grants WHERE principal_id=k.key_id ORDER BY service_class)) AS "serviceClasses"
FROM api_keys k;
GRANT SELECT ON api_key_metadata TO bb_control;
