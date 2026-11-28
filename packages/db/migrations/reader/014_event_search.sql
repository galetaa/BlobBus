ALTER TABLE api_snapshots ALTER COLUMN event_id DROP NOT NULL;
ALTER TABLE api_snapshots DROP CONSTRAINT api_snapshots_resource_check;
ALTER TABLE api_snapshots ADD COLUMN scope_digest bb_bytes32;
ALTER TABLE api_snapshots ADD CHECK (
  (resource='events' AND event_id IS NULL AND scope_digest IS NOT NULL)
  OR (resource IN ('signatures','occurrences') AND event_id IS NOT NULL AND scope_digest IS NULL)
);
ALTER TABLE api_snapshots ADD FOREIGN KEY(context_id) REFERENCES contexts;
CREATE INDEX event_search_order ON event_contents(context_id,first_seen_at,ingest_id);
CREATE INDEX lane_search_scope ON lanes(context_id,producer,producer_epoch,stream_id);

-- First-seen is a reader observation. A block's inclusion timestamp is kept separately.
CREATE VIEW event_occurrence_states WITH (security_invoker=true) AS
SELECT o.context_id,o.event_id,p.tx_hash,p.transport,b.number,b.timestamp AS included_seconds,
  CASE WHEN NOT b.canonical THEN 'ORPHANED' WHEN b.finalized THEN 'FINALIZED' ELSE 'INCLUDED' END AS chain_state,
  pc.availability, pc.structure_status, p.first_seen_at, pc.verified_at,
  b.canonical AND b.finalized AS finalized,
  b.canonical AND b.finalized AND pc.availability='AVAILABLE'
    AND pc.structure_status IN ('VALID','PARTIALLY_VALID') AND o.authentic_authorized AND o.record_result='VALID' AS eligible,
  a.observed_at AS finalized_at
FROM event_occurrences o JOIN publications p ON p.id=o.publication_id
JOIN chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
JOIN publication_contents pc ON pc.publication_id=p.id
LEFT JOIN LATERAL (SELECT observed_at FROM finality_anchors a
  WHERE a.context_id=p.context_id AND b.canonical AND b.finalized AND a.number>=b.number
  ORDER BY a.number LIMIT 1) a ON true;
GRANT SELECT ON event_occurrence_states TO bb_reader;

-- Both projections use the same reasons for delivery readiness.
CREATE FUNCTION event_blocking_reasons(halted boolean,conflicted boolean,verification text,authorization_state text,
                                       finalized boolean,eligible boolean,prefix_pending boolean)
RETURNS text[] LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT array_remove(ARRAY[
    CASE WHEN halted THEN 'READER_HALTED' END,
    CASE WHEN conflicted THEN 'CONFLICT' END,
    CASE WHEN verification IS DISTINCT FROM 'VALID' AND (verification IS DISTINCT FROM 'CONFLICT' OR NOT conflicted)
      THEN coalesce(verification,'UNVERIFIED') END,
    CASE WHEN authorization_state='UNAUTHORIZED' THEN 'UNAUTHORIZED'
      WHEN authorization_state IS DISTINCT FROM 'AUTHORIZED' THEN 'AUTHORIZATION_UNCHECKED' END,
    CASE WHEN NOT coalesce(finalized,false) THEN 'NOT_FINALIZED' END,
    CASE WHEN NOT coalesce(eligible,false) THEN 'NO_VERIFIED_OCCURRENCE' END,
    CASE WHEN prefix_pending THEN 'PREFIX_PENDING' END
  ],NULL)
$$;

CREATE VIEW event_identity_metadata WITH (security_invoker=true) AS
SELECT e.context_id,e.event_id,jsonb_build_object(
  'eventId','0x'||encode(e.event_id,'hex'),'laneId','0x'||encode(l.lane_id,'hex'),'appId','0x'||encode(x.app_id,'hex'),
  'chainId',x.chain_id::text,'registry','0x'||encode(x.registry,'hex'),'producer','0x'||encode(l.producer,'hex'),
  'producerEpoch',l.producer_epoch::text,'streamId','0x'||encode(l.stream_id,'hex'),'sequence',e.sequence::text,
  'schemaId','0x'||encode(e.schema_id,'hex'),'eventType',e.event_type,'serviceClass',e.service_class,
  'payloadBytes',octet_length(e.payload),'createdAtMs',e.created_at_ms::text,
  'firstSeenAt',to_char(e.first_seen_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS metadata
FROM event_contents e JOIN contexts x ON x.id=e.context_id JOIN lanes l ON l.id=e.lane_pk;
GRANT SELECT ON event_identity_metadata TO bb_reader;

CREATE VIEW event_read_status WITH (security_invoker=true) AS
SELECT e.context_id,e.event_id,occ.updated,
  reader.event_blocking_reasons(sc.halted_reason IS NOT NULL,conflict.id IS NOT NULL,v.verification,v.authorization_result,
    occ.finalized,occ.eligible,lp.finalized_sequence IS NULL OR lp.finalized_sequence<e.sequence OR
    EXISTS(SELECT 1 FROM projection_work w WHERE w.lane_pk=e.lane_pk)) AS blocking_reasons,conflict.id AS conflict_id
FROM event_contents e JOIN scan_cursors sc ON sc.context_id=e.context_id
LEFT JOIN event_validation v ON v.context_id=e.context_id AND v.event_id=e.event_id
LEFT JOIN lane_projections lp ON lp.lane_pk=e.lane_pk
LEFT JOIN LATERAL (SELECT id FROM conflict_evidence ce WHERE ce.lane_pk=e.lane_pk AND ce.sequence<=e.sequence
  ORDER BY ce.sequence,ce.id LIMIT 1) conflict ON true
CROSS JOIN LATERAL (
  SELECT bool_or(finalized) AS finalized,bool_or(eligible) AS eligible,max(greatest(first_seen_at,verified_at)) AS updated
  FROM event_occurrence_states o WHERE o.context_id=e.context_id AND o.event_id=e.event_id
) occ;
GRANT SELECT ON event_read_status TO bb_reader;
