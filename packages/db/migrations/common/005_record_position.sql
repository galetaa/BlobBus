-- Independent reader/publisher schemas each own their copy. The migrator sets the
-- current search path to that schema, pg_catalog, pg_temp before creating it.
CREATE FUNCTION record_authentic_position(target_context uuid, target_lane uuid, seq numeric, digest bytea, source_name text)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
DECLARE disputed_pair boolean;
BEGIN
  INSERT INTO lane_positions(lane_pk,sequence,context_id,first_authentic_event_id)
    VALUES(target_lane,seq,target_context,digest) ON CONFLICT DO NOTHING;
  INSERT INTO position_candidates(lane_pk,sequence,context_id,event_id)
    VALUES(target_lane,seq,target_context,digest) ON CONFLICT DO NOTHING;

  -- Each pair is ordered, and a repeat of a known pair still returns true.
  WITH candidates AS (
    SELECT p.sequence,p.event_id,e.previous_event_id,
      (SELECT s.id FROM event_signatures s WHERE s.context_id=e.context_id AND s.event_id=e.event_id
       AND s.crypto_result='VALID' ORDER BY s.checked_at,s.id LIMIT 1) AS sig
    FROM position_candidates p JOIN event_contents e USING(context_id,event_id)
    WHERE p.lane_pk=target_lane AND p.sequence BETWEEN seq-1 AND seq+1
  ), pairs AS (
    SELECT x.sequence AS sa,x.event_id AS ea,x.sig AS siga,y.sequence AS sb,y.event_id AS eb,y.sig AS sigb,
      CASE WHEN x.sequence=y.sequence THEN 'SAME_POSITION' ELSE 'PREDECESSOR_MISMATCH' END AS kind
    FROM candidates x JOIN candidates y ON
      (x.sequence=y.sequence AND x.event_id<y.event_id) OR (x.sequence+1=y.sequence AND x.event_id<>y.previous_event_id)
    WHERE x.event_id=digest OR y.event_id=digest
  ), inserted AS (
    INSERT INTO conflict_evidence(context_id,lane_pk,sequence,kind,sequence_a,event_a,signature_a_id,sequence_b,event_b,signature_b_id,source_ref)
      SELECT target_context,target_lane,sb,kind,sa,ea,siga,sb,eb,sigb,source_name FROM pairs ON CONFLICT DO NOTHING
  ) SELECT EXISTS(SELECT 1 FROM pairs) INTO disputed_pair;
  IF disputed_pair THEN
    UPDATE lane_positions p SET disputed=true WHERE p.lane_pk=target_lane AND EXISTS
      (SELECT 1 FROM conflict_evidence e WHERE e.lane_pk=p.lane_pk AND e.sequence=p.sequence);
    UPDATE event_validation v SET verification='CONFLICT',reason_codes=array_append(reason_codes,'SEQUENCE_CONFLICT'),
      revision=revision+1,checked_at=clock_timestamp()
      WHERE v.context_id=target_context AND v.verification<>'CONFLICT' AND EXISTS
      (SELECT 1 FROM conflict_evidence ce WHERE ce.lane_pk=target_lane AND (ce.event_a=v.event_id OR ce.event_b=v.event_id));
  END IF;
  RETURN disputed_pair;
END $$;
REVOKE ALL ON FUNCTION record_authentic_position(uuid,uuid,numeric,bytea,text) FROM PUBLIC;
DO $$ BEGIN
  IF current_schema() NOT IN ('reader','publisher') THEN RAISE EXCEPTION 'Unexpected schema'; END IF;
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.record_authentic_position(uuid,uuid,numeric,bytea,text) TO %I',
    current_schema(),'bb_' || current_schema());
END $$;
