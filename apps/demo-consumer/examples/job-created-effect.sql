-- Opt-in GPU adapter example. Install once in a migrated consumer DB.
CREATE TRIGGER enqueue_job_created AFTER INSERT ON jobs BEGIN
  INSERT INTO effect_outbox(subscription_id,event_id,command_key,body)
  VALUES(NEW.subscription_id,NEW.last_event_id,
    NEW.subscription_id || '/' || lower(hex(NEW.last_event_id)) || '/job-created',
    json_object('jobId',NEW.job_id,'eventId','0x' || lower(hex(NEW.last_event_id))));
END;
