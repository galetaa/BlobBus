-- PostgreSQL delivers notifications after COMMIT. All references are re-scoped by the HTTP service.
CREATE FUNCTION notify_hint(ctx uuid, kind text, ref text, revision text)
RETURNS void LANGUAGE sql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
  SELECT pg_notify('bb_reader_hints',json_build_array(ctx,kind,ref,revision)::text)
$$;
CREATE FUNCTION notify_validation() RETURNS trigger LANGUAGE plpgsql SET search_path=reader,pg_catalog,pg_temp AS $$
BEGIN
  PERFORM notify_hint(NEW.context_id,'event_changed','0x'||encode(NEW.event_id,'hex'),NEW.revision::text);
  RETURN NULL;
END $$;
CREATE TRIGGER hint_validation AFTER INSERT OR UPDATE ON event_validation
  FOR EACH ROW EXECUTE FUNCTION notify_validation();
CREATE FUNCTION notify_dispute() RETURNS trigger LANGUAGE plpgsql SET search_path=reader,pg_catalog,pg_temp AS $$
BEGIN
  PERFORM notify_hint(NEW.context_id,'lane_blocked','0x'||encode(l.lane_id,'hex'),pg_current_xact_id()::text)
    FROM lanes l WHERE l.id=NEW.lane_pk;
  RETURN NULL;
END $$;
CREATE TRIGGER hint_dispute AFTER INSERT ON conflict_evidence FOR EACH ROW EXECUTE FUNCTION notify_dispute();
CREATE FUNCTION notify_projection() RETURNS trigger LANGUAGE plpgsql SET search_path=reader,pg_catalog,pg_temp AS $$
DECLARE l lanes%ROWTYPE;
BEGIN
  SELECT * INTO STRICT l FROM lanes WHERE id=NEW.lane_pk;
  IF NEW.first_gap IS NOT NULL OR NEW.conflict_at IS NOT NULL THEN
    PERFORM notify_hint(l.context_id,'lane_blocked','0x'||encode(l.lane_id,'hex'),NEW.revision::text);
  END IF;
  IF NEW.finalized_sequence>coalesce(OLD.finalized_sequence,0) THEN
    PERFORM notify_hint(l.context_id,'delivery_ready','0x'||encode(l.lane_id,'hex'),NEW.revision::text);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER hint_projection AFTER INSERT OR UPDATE ON lane_projections FOR EACH ROW EXECUTE FUNCTION notify_projection();
CREATE FUNCTION notify_checkpoint() RETURNS trigger LANGUAGE plpgsql SET search_path=reader,pg_catalog,pg_temp AS $$
BEGIN
  PERFORM notify_hint(NEW.context_id,'checkpoint_changed','0x'||encode(NEW.checkpoint_id,'hex'),NEW.revision::text);
  RETURN NULL;
END $$;
CREATE TRIGGER hint_checkpoint AFTER INSERT ON checkpoint_evaluations FOR EACH ROW EXECUTE FUNCTION notify_checkpoint();
CREATE FUNCTION notify_halt() RETURNS trigger LANGUAGE plpgsql SET search_path=reader,pg_catalog,pg_temp AS $$
BEGIN
  PERFORM notify_hint(NEW.context_id,'system_halted',NEW.context_id::text,NEW.revision::text);
  RETURN NULL;
END $$;
CREATE TRIGGER hint_halt AFTER UPDATE OF halted_reason ON scan_cursors FOR EACH ROW
  WHEN (NEW.halted_reason IS NOT NULL AND OLD.halted_reason IS DISTINCT FROM NEW.halted_reason) EXECUTE FUNCTION notify_halt();
CREATE FUNCTION notify_inclusion() RETURNS trigger LANGUAGE plpgsql SET search_path=reader,pg_catalog,pg_temp AS $$
BEGIN
  PERFORM notify_hint(NEW.context_id,'event_changed','0x'||encode(NEW.event_id,'hex'),pg_current_xact_id()::text);
  RETURN NULL;
END $$;
CREATE TRIGGER hint_inclusion AFTER INSERT ON event_occurrences FOR EACH ROW EXECUTE FUNCTION notify_inclusion();
CREATE FUNCTION notify_block_records() RETURNS trigger LANGUAGE plpgsql SET search_path=reader,pg_catalog,pg_temp AS $$
BEGIN
  PERFORM notify_hint(p.context_id,'event_changed','0x'||encode(o.event_id,'hex'),pg_current_xact_id()::text)
    FROM publications p JOIN event_occurrences o ON o.publication_id=p.id
    WHERE p.chain_id=NEW.chain_id AND p.block_hash=NEW.block_hash;
  RETURN NULL;
END $$;
CREATE TRIGGER hint_chain AFTER UPDATE OF canonical,finalized ON chain_blocks FOR EACH ROW
  WHEN ((OLD.canonical,OLD.finalized) IS DISTINCT FROM (NEW.canonical,NEW.finalized)) EXECUTE FUNCTION notify_block_records();
CREATE FUNCTION notify_content_state() RETURNS trigger LANGUAGE plpgsql SET search_path=reader,pg_catalog,pg_temp AS $$
BEGIN
  PERFORM notify_hint(o.context_id,'event_changed','0x'||encode(o.event_id,'hex'),pg_current_xact_id()::text)
    FROM event_occurrences o WHERE o.publication_id=NEW.publication_id;
  RETURN NULL;
END $$;
CREATE TRIGGER hint_content AFTER UPDATE OF availability,structure_status ON publication_contents FOR EACH ROW
  WHEN ((OLD.availability,OLD.structure_status) IS DISTINCT FROM (NEW.availability,NEW.structure_status)) EXECUTE FUNCTION notify_content_state();
CREATE VIEW notification_targets WITH (security_invoker=true) AS
SELECT e.context_id,'event' AS family,e.event_id::bytea AS ref,l.producer,l.producer_epoch,l.stream_id,e.service_class
FROM event_contents e JOIN lanes l ON l.id=e.lane_pk
UNION ALL SELECT context_id,'lane',lane_id,producer,producer_epoch,stream_id,NULL FROM lanes
UNION ALL SELECT cp.context_id,'checkpoint',cp.checkpoint_id,l.producer,l.producer_epoch,l.stream_id,NULL
 FROM checkpoint_contents cp JOIN lanes l ON l.id=cp.lane_pk;
GRANT SELECT ON notification_targets TO bb_reader;
