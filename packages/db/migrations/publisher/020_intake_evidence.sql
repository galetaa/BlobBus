-- The caller has verified the domain, signature and producer, and holds the context counter lock.
-- Keep all writes under its runtime role and in its existing admission transaction.
CREATE FUNCTION retain_intake_evidence(
  target_context uuid, target_lane bytea, producer_address bytea, epoch numeric, stream bytea,
  event_digest bytea, seq numeric, predecessor bytea, schema_digest bytea, kind bigint,
  created_ms numeric, priority smallint, payload_digest bytea, payload_bytes bytea,
  signature_digest bytea, signature_bytes bytea, verdict text, manifest_revision integer, burst numeric
) RETURNS TABLE (id uuid, queued_count integer, blocked_reason text, contiguous_known_sequence numeric,
                 contiguous_known_event_id bytea, existing_receipt boolean, position_disputed boolean)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=publisher,pg_catalog,pg_temp AS $$
DECLARE
  fresh_content boolean;
BEGIN
  SELECT l.id INTO id FROM lanes l WHERE (l.lane_id,l.context_id,l.producer,l.producer_epoch,l.stream_id)
    =(target_lane,target_context,producer_address,epoch,stream);
  IF id IS NULL THEN
    INSERT INTO lanes(lane_id,context_id,producer,producer_epoch,stream_id)
      VALUES(target_lane,target_context,producer_address,epoch,stream) ON CONFLICT DO NOTHING RETURNING lanes.id INTO id;
    IF id IS NULL THEN RAISE EXCEPTION USING ERRCODE='BB001', MESSAGE='Immutable lane tuple mismatch'; END IF;
  END IF;
  SELECT p.queued_count INTO queued_count FROM producer_counters p
    WHERE p.context_id=target_context AND p.producer=producer_address FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO producer_counters(context_id,producer,urgency_tokens,refill_at)
      VALUES(target_context,producer_address,burst,transaction_timestamp()) RETURNING producer_counters.queued_count INTO queued_count;
  END IF;
  SELECT h.blocked_reason,h.contiguous_known_sequence,h.contiguous_known_event_id
    INTO blocked_reason,contiguous_known_sequence,contiguous_known_event_id
    FROM lane_admission_state h WHERE h.lane_pk=id FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO lane_admission_state(lane_pk) VALUES(id)
      RETURNING lane_admission_state.blocked_reason,lane_admission_state.contiguous_known_sequence,
                lane_admission_state.contiguous_known_event_id INTO blocked_reason,contiguous_known_sequence,contiguous_known_event_id;
  END IF;

  INSERT INTO event_contents(context_id,event_id,lane_pk,sequence,previous_event_id,schema_id,event_type,created_at_ms,service_class,payload_hash,payload)
    VALUES(target_context,event_digest,id,seq,predecessor,schema_digest,kind,created_ms,priority,payload_digest,payload_bytes) ON CONFLICT DO NOTHING;
  fresh_content := FOUND;
  IF NOT fresh_content AND NOT EXISTS(
    SELECT 1 FROM event_contents e WHERE (e.context_id,e.event_id,e.lane_pk,e.sequence,e.previous_event_id,e.schema_id,e.event_type,e.created_at_ms,e.service_class,e.payload_hash,e.payload)
      =(target_context,event_digest,id,seq,predecessor,schema_digest,kind,created_ms,priority,payload_digest,payload_bytes)
  ) THEN RAISE EXCEPTION USING ERRCODE='BB001', MESSAGE='Immutable content mismatch'; END IF;

  INSERT INTO event_signatures(context_id,event_id,signature_hash,signature,crypto_result,verifier_version,source_ref)
    VALUES(target_context,event_digest,signature_digest,signature_bytes,'VALID','BB-1','intake') ON CONFLICT DO NOTHING;
  IF NOT FOUND AND NOT EXISTS(
    SELECT 1 FROM event_signatures s WHERE (s.context_id,s.event_id,s.signature_hash,s.signature)
      =(target_context,event_digest,signature_digest,signature_bytes)
  ) THEN RAISE EXCEPTION USING ERRCODE='BB001', MESSAGE='Immutable signature mismatch'; END IF;

  INSERT INTO event_validation(context_id,event_id,verification,reason_codes,schema_result,authorization_result,manifest_version)
    VALUES(target_context,event_digest,CASE WHEN verdict='VALID' THEN 'VALID' ELSE 'INVALID' END,
      CASE WHEN verdict='VALID' THEN '{}'::text[] ELSE ARRAY[verdict] END,
      CASE verdict WHEN 'VALID' THEN 'VALID' WHEN 'INVALID_SCHEMA' THEN 'INVALID' ELSE 'UNCHECKED' END,'AUTHORIZED',manifest_revision)
    ON CONFLICT DO NOTHING;
  existing_receipt := NOT fresh_content AND EXISTS(
    SELECT 1 FROM queue_items q WHERE q.context_id=target_context AND q.event_id=event_digest);
  position_disputed := false;
  IF NOT existing_receipt THEN
    position_disputed := record_authentic_position(target_context,id,seq,event_digest,'intake');
  END IF;
  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION retain_intake_evidence(uuid,bytea,bytea,numeric,bytea,bytea,numeric,bytea,bytea,bigint,numeric,smallint,bytea,bytea,bytea,bytea,text,integer,numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION retain_intake_evidence(uuid,bytea,bytea,numeric,bytea,bytea,numeric,bytea,bytea,bigint,numeric,smallint,bytea,bytea,bytea,bytea,text,integer,numeric) TO bb_publisher;
