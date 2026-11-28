CREATE TABLE api_cursor_key (
  singleton boolean PRIMARY KEY CHECK(singleton),
  key_bytes bb_bytes32 NOT NULL
);
INSERT INTO api_cursor_key VALUES(true, uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()));
GRANT SELECT ON api_cursor_key TO bb_reader;

CREATE TABLE api_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  principal_id uuid NOT NULL,
  slot smallint NOT NULL CHECK(slot BETWEEN 1 AND 4),
  context_id uuid NOT NULL,
  event_id bb_bytes32 NOT NULL,
  resource text NOT NULL CHECK(resource IN ('signatures','occurrences')),
  filters jsonb NOT NULL,
  page_size integer NOT NULL CHECK(page_size BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT transaction_timestamp() + interval '300 seconds',
  UNIQUE(principal_id,slot),
  FOREIGN KEY(context_id,event_id) REFERENCES event_contents
);
CREATE INDEX api_snapshot_expiry ON api_snapshots(expires_at);
CREATE TABLE api_snapshot_rows (
  snapshot_id uuid NOT NULL REFERENCES api_snapshots ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK(ordinal BETWEEN 1 AND 100000),
  metadata jsonb NOT NULL,
  PRIMARY KEY(snapshot_id,ordinal)
);
GRANT SELECT,INSERT,DELETE ON api_snapshots TO bb_reader;
GRANT SELECT,INSERT ON api_snapshot_rows TO bb_reader;

-- Projection shared by the live detail and the frozen occurrence collection.
CREATE VIEW occurrence_metadata WITH (security_invoker=true) AS
SELECT o.context_id,o.event_id,b.number,p.log_index,o.record_index,p.id,p.first_seen_at,
  jsonb_strip_nulls(jsonb_build_object(
    'publicationId',p.id,'recordIndex',o.record_index,'transport',p.transport,
    'transactionHash','0x'||encode(p.tx_hash,'hex'),'blockHash','0x'||encode(p.block_hash,'hex'),
    'blockNumber',b.number::text,'logIndex',p.log_index,'publisher','0x'||encode(p.publisher,'hex'),
    'availability',pc.availability,'chainState',CASE WHEN NOT b.canonical THEN 'ORPHANED' WHEN b.finalized THEN 'FINALIZED' ELSE 'INCLUDED' END,
    'observedAt',to_char(p.first_seen_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'finalizedAt',to_char(a.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'finalityAnchor',CASE WHEN a.block_hash IS NOT NULL THEN jsonb_build_object(
      'blockNumber',a.number::text,'blockHash','0x'||encode(a.block_hash,'hex'),'sourceId',a.source_id) END
  )) AS metadata
FROM event_occurrences o JOIN publications p ON p.id=o.publication_id
JOIN chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
JOIN publication_contents pc ON pc.publication_id=p.id
LEFT JOIN LATERAL (SELECT a.number,a.block_hash,a.source_id,a.observed_at FROM finality_anchors a
  WHERE a.context_id=p.context_id AND b.canonical AND b.finalized AND a.number>=b.number
  ORDER BY a.number LIMIT 1) a ON true;
GRANT SELECT ON occurrence_metadata TO bb_reader;
CREATE INDEX event_signatures_checked_order ON event_signatures(context_id,event_id,checked_at,id);
