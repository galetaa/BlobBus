ALTER TABLE api_snapshots DROP CONSTRAINT api_snapshots_check;
ALTER TABLE api_snapshots ADD CONSTRAINT api_snapshots_resource_context CHECK (
  (resource IN ('events','lanes') AND event_id IS NULL AND scope_digest IS NOT NULL)
  OR (resource IN ('signatures','occurrences') AND event_id IS NOT NULL AND scope_digest IS NULL)
);

CREATE VIEW lane_read_state WITH (security_invoker=true) AS
SELECT l.*,x.chain_id,x.registry,x.app_id,sc.halted_reason IS NOT NULL AS halted,
  w.lane_pk IS NOT NULL AS pending,p.observed_sequence,p.observed_tip,p.finalized_sequence,p.finalized_tip,p.first_gap,
  (SELECT min(ce.sequence) FROM conflict_evidence ce WHERE ce.lane_pk=l.id) AS conflict_at
FROM lanes l JOIN contexts x ON x.id=l.context_id JOIN scan_cursors sc ON sc.context_id=x.id
LEFT JOIN lane_projections p ON p.lane_pk=l.id LEFT JOIN projection_work w ON w.lane_pk=l.id;

CREATE VIEW lane_identity_metadata WITH (security_invoker=true) AS
SELECT l.context_id,l.lane_id,jsonb_build_object('laneKey',jsonb_build_object(
  'chainId',x.chain_id::text,'registry','0x'||encode(x.registry,'hex'),'appId','0x'||encode(x.app_id,'hex'),
  'producer','0x'||encode(l.producer,'hex'),'producerEpoch',l.producer_epoch::text,'streamId','0x'||encode(l.stream_id,'hex')
)) AS metadata
FROM lanes l JOIN contexts x ON x.id=l.context_id;
GRANT SELECT ON lane_read_state,lane_identity_metadata TO bb_reader;
