-- Older scanners used a different event selector and topic position for CheckpointPublished.
-- Replay only the affected log type up to the old high-water mark. Preserve all original
-- scan/finality anchors, delivery leases, acknowledged cursors and immutable evidence.
CREATE TABLE checkpoint_rescans (
  context_id uuid PRIMARY KEY REFERENCES contexts, next_block bb_uint64 NOT NULL,
  target_block bb_uint64 NOT NULL CHECK(next_block<=target_block)
);
INSERT INTO checkpoint_rescans SELECT c.id,c.deployment_start_block,s.last_number
  FROM contexts c JOIN scan_cursors s ON s.context_id=c.id WHERE s.last_number>=c.deployment_start_block;
GRANT SELECT,DELETE ON checkpoint_rescans TO bb_reader;
GRANT UPDATE(next_block) ON checkpoint_rescans TO bb_reader;
CREATE TABLE checkpoint_contents (
  context_id uuid NOT NULL,checkpoint_id bb_bytes32 NOT NULL,lane_pk uuid NOT NULL,
  last_sequence bb_uint64 NOT NULL,last_event_id bb_bytes32 NOT NULL,issued_at_ms bb_uint64 NOT NULL,
  authorized boolean NOT NULL,manifest_version integer NOT NULL CHECK(manifest_version>0),
  PRIMARY KEY(context_id,checkpoint_id),FOREIGN KEY(context_id,lane_pk) REFERENCES lanes(context_id,id),
  CHECK((last_sequence=0)=(last_event_id=decode(repeat('00',32),'hex')))
);
CREATE INDEX checkpoint_position ON checkpoint_contents(lane_pk,last_sequence,last_event_id) WHERE authorized;
CREATE TABLE checkpoint_occurrences (
  publication_id uuid PRIMARY KEY,context_id uuid NOT NULL,checkpoint_id bb_bytes32 NOT NULL,signature bb_signature65 NOT NULL,
  FOREIGN KEY(publication_id,context_id) REFERENCES publications(id,context_id),
  FOREIGN KEY(context_id,checkpoint_id) REFERENCES checkpoint_contents
);
CREATE INDEX checkpoint_occurrences_id ON checkpoint_occurrences(context_id,checkpoint_id);
CREATE VIEW checkpoint_status AS
WITH incompatible AS (
  SELECT lane_pk,last_sequence AS pos FROM checkpoint_contents WHERE authorized
  GROUP BY lane_pk,last_sequence HAVING count(DISTINCT last_event_id)>1
  UNION ALL
  SELECT cp.lane_pk,cp.last_sequence FROM checkpoint_contents cp JOIN position_candidates cand
    ON cand.lane_pk=cp.lane_pk AND cand.sequence=cp.last_sequence AND cand.event_id<>cp.last_event_id WHERE cp.authorized
  UNION ALL SELECT lane_pk,sequence FROM conflict_evidence
), first_conflict AS (SELECT lane_pk,min(pos) pos FROM incompatible GROUP BY lane_pk),
occ AS (
  SELECT o.context_id,o.checkpoint_id,bool_or(b.canonical) AS canonical,bool_or(b.canonical AND b.finalized) AS finalized
  FROM checkpoint_occurrences o JOIN publications p ON p.id=o.publication_id JOIN chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
  GROUP BY o.context_id,o.checkpoint_id
), assessed AS (
  SELECT c.*,occ.canonical,occ.finalized,w.lane_pk IS NOT NULL AS dirty,s.halted_reason,f.pos,
    least(c.last_sequence,CASE WHEN w.lane_pk IS NULL THEN coalesce(lp.finalized_sequence,0) ELSE 0 END,
      CASE WHEN f.pos IS NULL THEN c.last_sequence ELSE greatest(f.pos-1,0) END) AS verified_through,
    (c.last_sequence=0 OR EXISTS(SELECT 1 FROM position_candidates k WHERE k.lane_pk=c.lane_pk
      AND k.sequence=c.last_sequence AND k.event_id=c.last_event_id)) AS tip_matches
  FROM checkpoint_contents c JOIN occ USING(context_id,checkpoint_id) JOIN scan_cursors s ON s.context_id=c.context_id
  LEFT JOIN lane_projections lp USING(lane_pk) LEFT JOIN projection_work w USING(lane_pk) LEFT JOIN first_conflict f USING(lane_pk)
)
SELECT a.*,CASE WHEN authorized AND pos<=last_sequence THEN 'CONFLICT'
  WHEN NOT canonical THEN 'ORPHANED' WHEN NOT finalized THEN 'OBSERVED'
  WHEN authorized AND halted_reason IS NULL AND (last_sequence=0 OR NOT dirty) AND verified_through=last_sequence AND tip_matches THEN 'SATISFIED'
  ELSE 'FINALIZED_UNRESOLVED' END AS evidence_state FROM assessed a;
CREATE TABLE checkpoint_evaluations (
  context_id uuid NOT NULL,checkpoint_id bb_bytes32 NOT NULL,revision bigint NOT NULL CHECK(revision>0),
  status text NOT NULL,verified_through bb_uint64 NOT NULL,reason text NOT NULL,checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(context_id,checkpoint_id,revision),FOREIGN KEY(context_id,checkpoint_id) REFERENCES checkpoint_contents
);
GRANT SELECT,INSERT ON checkpoint_contents,checkpoint_occurrences,checkpoint_evaluations TO bb_reader;
GRANT SELECT ON checkpoint_status TO bb_reader;
