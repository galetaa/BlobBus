CREATE TABLE lane_queue_heads (
  lane_pk uuid PRIMARY KEY REFERENCES lanes,
  context_id uuid NOT NULL REFERENCES contexts, producer bb_address NOT NULL, lane_id bb_bytes32 NOT NULL,
  event_id bb_bytes32 NOT NULL, previous_event_id bb_bytes32 NOT NULL, sequence bb_uint64 NOT NULL,
  accepted_at timestamptz NOT NULL, not_before timestamptz NOT NULL, effective_deadline timestamptz NOT NULL,
  admission_size integer NOT NULL CHECK(admission_size>0),
  FOREIGN KEY(context_id,event_id,lane_pk,sequence) REFERENCES event_contents(context_id,event_id,lane_pk,sequence)
);
CREATE UNIQUE INDEX lane_heads_rotation ON lane_queue_heads(context_id,lane_id);
CREATE INDEX lane_heads_edf ON lane_queue_heads(context_id,effective_deadline,accepted_at,producer,lane_id,sequence,event_id);
CREATE INDEX lane_heads_fifo ON lane_queue_heads(context_id,accepted_at,producer,lane_id,sequence,event_id);
GRANT SELECT,INSERT,DELETE ON lane_queue_heads TO bb_publisher;

-- Called in the source write transaction. The admission context lock serializes
-- publisher mutations. Each lane reads one indexed prefix head and deadline.
CREATE FUNCTION refresh_lane_queue_heads(targets uuid[]) RETURNS void
LANGUAGE plpgsql SET search_path=publisher,pg_catalog,pg_temp AS $$
BEGIN
  IF cardinality(targets) IS NULL OR cardinality(targets)=0 THEN RETURN; END IF;
  DELETE FROM lane_queue_heads WHERE lane_pk=ANY(targets);
  INSERT INTO lane_queue_heads(lane_pk,context_id,producer,lane_id,event_id,previous_event_id,sequence,
                               accepted_at,not_before,effective_deadline,admission_size)
    SELECT l.id,l.context_id,l.producer,l.lane_id,h.event_id,e.previous_event_id,h.sequence,
           h.accepted_at,h.not_before,d.deadline_at,h.admission_size
    FROM unnest(targets) keys(id) JOIN lanes l USING(id)
    JOIN lane_admission_state a ON a.lane_pk=l.id AND a.blocked_reason IS NULL
    CROSS JOIN LATERAL (SELECT q.* FROM queue_items q WHERE q.lane_pk=l.id AND state='QUEUED' ORDER BY sequence LIMIT 1) h
    JOIN event_contents e ON e.context_id=l.context_id AND e.event_id=h.event_id
    CROSS JOIN LATERAL (SELECT deadline_at FROM queue_items q WHERE q.lane_pk=l.id AND state='QUEUED' ORDER BY deadline_at LIMIT 1) d
    WHERE h.sequence=1 OR EXISTS(SELECT 1 FROM queue_items p JOIN nonce_families f ON f.batch_id=p.batch_id
      WHERE p.lane_pk=l.id AND p.sequence=h.sequence-1 AND p.event_id=e.previous_event_id AND f.resolution IN ('MINED_SUCCESS','FINAL_SUCCESS'));
END $$;
CREATE FUNCTION queue_heads_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path=publisher,pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    PERFORM refresh_lane_queue_heads(ARRAY(SELECT DISTINCT lane_pk FROM removed));
  ELSE
    -- context/lane/position are immutable for a queue row.
    PERFORM refresh_lane_queue_heads(ARRAY(SELECT DISTINCT lane_pk FROM changed));
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER refresh_queue_insert AFTER INSERT ON queue_items REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION queue_heads_changed();
CREATE TRIGGER refresh_queue_update AFTER UPDATE ON queue_items REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION queue_heads_changed();
CREATE TRIGGER refresh_queue_delete AFTER DELETE ON queue_items REFERENCING OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION queue_heads_changed();
CREATE FUNCTION lane_eligibility_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path=publisher,pg_catalog,pg_temp AS $$
BEGIN
  PERFORM refresh_lane_queue_heads(ARRAY[NEW.lane_pk]);
  RETURN NULL;
END $$;
CREATE TRIGGER refresh_lane_block AFTER UPDATE OF blocked_reason ON lane_admission_state FOR EACH ROW
  WHEN (OLD.blocked_reason IS DISTINCT FROM NEW.blocked_reason) EXECUTE FUNCTION lane_eligibility_changed();
CREATE FUNCTION mined_prefix_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path=publisher,pg_catalog,pg_temp AS $$
BEGIN
  PERFORM refresh_lane_queue_heads(ARRAY(
    SELECT DISTINCT e.lane_pk FROM batch_members b JOIN event_contents e USING(context_id,event_id) WHERE b.batch_id=NEW.batch_id
  ));
  RETURN NULL;
END $$;
CREATE TRIGGER refresh_mined_prefix AFTER UPDATE OF resolution ON nonce_families FOR EACH ROW
  WHEN ((OLD.resolution IN ('MINED_SUCCESS','FINAL_SUCCESS')) IS DISTINCT FROM (NEW.resolution IN ('MINED_SUCCESS','FINAL_SUCCESS')))
  EXECUTE FUNCTION mined_prefix_changed();
SELECT refresh_lane_queue_heads(ARRAY(SELECT DISTINCT lane_pk FROM queue_items WHERE state='QUEUED'));
REVOKE ALL ON FUNCTION refresh_lane_queue_heads(uuid[]),queue_heads_changed(),lane_eligibility_changed(),mined_prefix_changed() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION refresh_lane_queue_heads(uuid[]),queue_heads_changed(),lane_eligibility_changed(),mined_prefix_changed() TO bb_publisher;
