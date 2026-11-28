-- PostgreSQL delivers notifications after COMMIT. All references are re-scoped by the HTTP service.
CREATE FUNCTION notify_hint(ctx uuid, kind text, ref text, revision text)
RETURNS void LANGUAGE sql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
  SELECT pg_notify('bb_publisher_hints',json_build_array(ctx,kind,ref,revision)::text)
$$;
CREATE FUNCTION notify_validation() RETURNS trigger LANGUAGE plpgsql SET search_path=publisher,pg_catalog,pg_temp AS $$
BEGIN
  PERFORM notify_hint(NEW.context_id,'event_changed','0x'||encode(NEW.event_id,'hex'),NEW.revision::text);
  RETURN NULL;
END $$;
CREATE TRIGGER hint_validation AFTER INSERT OR UPDATE ON event_validation
  FOR EACH ROW EXECUTE FUNCTION notify_validation();
CREATE FUNCTION notify_dispute() RETURNS trigger LANGUAGE plpgsql SET search_path=publisher,pg_catalog,pg_temp AS $$
BEGIN
  PERFORM notify_hint(NEW.context_id,'lane_blocked','0x'||encode(l.lane_id,'hex'),pg_current_xact_id()::text)
    FROM lanes l WHERE l.id=NEW.lane_pk;
  RETURN NULL;
END $$;
CREATE TRIGGER hint_dispute AFTER INSERT ON conflict_evidence FOR EACH ROW EXECUTE FUNCTION notify_dispute();
CREATE TRIGGER hint_admission AFTER INSERT OR UPDATE ON queue_items FOR EACH ROW EXECUTE FUNCTION notify_validation();
CREATE FUNCTION notify_relay() RETURNS trigger LANGUAGE plpgsql SET search_path=publisher,pg_catalog,pg_temp AS $$
DECLARE job checkpoint_relay_jobs%ROWTYPE;
BEGIN
  IF TG_TABLE_NAME='checkpoint_relay_jobs' THEN
    job := NEW;
  ELSE
    SELECT * INTO STRICT job FROM checkpoint_relay_jobs WHERE id=NEW.checkpoint_operation_id;
  END IF;
  PERFORM notify_hint(job.context_id,'checkpoint_changed','0x'||encode(job.checkpoint_id,'hex'),pg_current_xact_id()::text);
  PERFORM notify_hint(job.context_id,'operation_changed',job.id::text,pg_current_xact_id()::text);
  RETURN NULL;
END $$;
CREATE TRIGGER hint_relay AFTER INSERT ON checkpoint_relay_jobs FOR EACH ROW EXECUTE FUNCTION notify_relay();
CREATE TRIGGER hint_relay_family AFTER INSERT OR UPDATE OF resolution ON nonce_families FOR EACH ROW
  WHEN (NEW.checkpoint_operation_id IS NOT NULL) EXECUTE FUNCTION notify_relay();
CREATE FUNCTION notify_sender_halt() RETURNS trigger LANGUAGE plpgsql SET search_path=publisher,pg_catalog,pg_temp AS $$
BEGIN
  PERFORM notify_hint(b.context_id,'system_halted',b.context_id::text,pg_current_xact_id()::text)
    FROM sender_budgets b WHERE b.account_id=NEW.id;
  RETURN NULL;
END $$;
CREATE TRIGGER hint_sender_halt AFTER UPDATE OF paused_reason ON signer_accounts FOR EACH ROW
  WHEN (NEW.paused_reason IS NOT NULL AND OLD.paused_reason IS DISTINCT FROM NEW.paused_reason) EXECUTE FUNCTION notify_sender_halt();
CREATE VIEW notification_targets WITH (security_invoker=true) AS
SELECT e.context_id,'event' AS family,e.event_id::bytea AS ref,l.producer,l.producer_epoch,l.stream_id,e.service_class
FROM event_contents e JOIN lanes l ON l.id=e.lane_pk
UNION ALL SELECT context_id,'lane',lane_id,producer,producer_epoch,stream_id,NULL FROM lanes
UNION ALL SELECT j.context_id,'checkpoint',j.checkpoint_id,j.producer,(j.statement->>'producerEpoch')::numeric,
 decode(substr(j.statement->>'streamId',3),'hex'),NULL FROM checkpoint_relay_jobs j
UNION ALL SELECT j.context_id,'operation',uuid_send(j.id),j.producer,(j.statement->>'producerEpoch')::numeric,
 decode(substr(j.statement->>'streamId',3),'hex'),NULL FROM checkpoint_relay_jobs j;
GRANT SELECT ON notification_targets TO bb_publisher;
