CREATE TABLE scheduler_waits (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, context_id uuid NOT NULL REFERENCES contexts,
 policy_version integer NOT NULL, base_revision bigint NOT NULL, wake_at timestamptz NOT NULL,
 decision jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(), UNIQUE(context_id,base_revision)
);
GRANT SELECT,INSERT ON scheduler_waits TO bb_publisher;
CREATE FUNCTION notify_queue_arrival() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  -- PostgreSQL delivers these notifications only after commit. Including the
  -- event ID distinguishes otherwise identical arrivals in the same transaction.
  PERFORM pg_notify('bb_queue_arrival',NEW.context_id::text||'|'||NEW.admission_size::text||'|'||encode(NEW.event_id,'hex'));
  RETURN NULL;
END $$;
CREATE TRIGGER new_queue_arrival AFTER INSERT ON queue_items FOR EACH ROW EXECUTE FUNCTION notify_queue_arrival();
