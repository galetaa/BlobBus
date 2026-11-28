-- Opt-in GPU adapter example. Install once in a migrated consumer DB.
CREATE TABLE effect_outbox(
  subscription_id TEXT NOT NULL, event_id BLOB NOT NULL, command_key TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','UNKNOWN','CONFIRMED')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0), receipt_id TEXT,
  sink_origin TEXT, sink_deduplicates INTEGER CHECK(sink_deduplicates IN (0,1)),
  CHECK((sink_origin IS NULL)=(sink_deduplicates IS NULL)),
  CHECK((state='PENDING')=(sink_origin IS NULL)),
  CHECK((state='CONFIRMED')=(receipt_id IS NOT NULL)),
  PRIMARY KEY(subscription_id,event_id),
  FOREIGN KEY(subscription_id,event_id) REFERENCES inbox(subscription_id,event_id)
) STRICT;
CREATE INDEX effect_pending ON effect_outbox(state,command_key);
CREATE TRIGGER enqueue_job_created AFTER INSERT ON jobs BEGIN
  INSERT INTO effect_outbox(subscription_id,event_id,command_key,body)
  VALUES(NEW.subscription_id,NEW.last_event_id,
    NEW.subscription_id || '/' || lower(hex(NEW.last_event_id)) || '/job-created',
    json_object('jobId',NEW.job_id,'eventId','0x' || lower(hex(NEW.last_event_id))));
END;
