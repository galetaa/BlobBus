ALTER TABLE api_snapshots DROP CONSTRAINT api_snapshots_resource_context;
ALTER TABLE api_snapshots ADD CONSTRAINT api_snapshots_resource_context CHECK (
  (resource IN ('events','lanes') AND event_id IS NULL AND scope_digest IS NOT NULL)
  OR (resource IN ('signatures','occurrences') AND event_id IS NOT NULL AND scope_digest IS NULL)
  OR (resource='dlq' AND event_id IS NULL AND scope_digest IS NULL AND filters ? 'subscriptionId')
);
CREATE INDEX deliveries_open_dlq ON deliveries(subscription_id,id) WHERE state='DLQ';
