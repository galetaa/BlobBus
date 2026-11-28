CREATE TABLE subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), context_id uuid NOT NULL REFERENCES contexts,
  name text NOT NULL CHECK(char_length(name) BETWEEN 1 AND 120),
  stream_ids bb_bytes32[], producers bb_address[], producer_epochs bb_uint64[],
  start_mode text NOT NULL DEFAULT 'earliest' CHECK(start_mode='earliest'),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  UNIQUE(id,context_id),
  CHECK(stream_ids IS NULL OR cardinality(stream_ids) BETWEEN 1 AND 100),
  CHECK(producers IS NULL OR cardinality(producers) BETWEEN 1 AND 100),
  CHECK(producer_epochs IS NULL OR cardinality(producer_epochs) BETWEEN 1 AND 100)
);
CREATE TABLE subscription_lane_cursors (
  subscription_id uuid NOT NULL, context_id uuid NOT NULL, lane_pk uuid NOT NULL,
  last_acked_sequence bb_uint64 NOT NULL DEFAULT 0,
  last_acked_event_id bb_bytes32 NOT NULL DEFAULT decode(repeat('00',32),'hex'),
  revision bigint NOT NULL DEFAULT 1,
  PRIMARY KEY(subscription_id,lane_pk),
  FOREIGN KEY(subscription_id,context_id) REFERENCES subscriptions(id,context_id),
  FOREIGN KEY(context_id,lane_pk) REFERENCES lanes(context_id,id),
  CHECK(last_acked_sequence>0 OR last_acked_event_id=decode(repeat('00',32),'hex'))
);
CREATE TABLE deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), subscription_id uuid NOT NULL, context_id uuid NOT NULL,
  lane_pk uuid NOT NULL, sequence bb_uint64 NOT NULL CHECK(sequence>0), event_id bb_bytes32 NOT NULL,
  state text NOT NULL CHECK(state IN ('LEASED','RETRY','DLQ','APPLIED')),
  replay_generation integer NOT NULL DEFAULT 0 CHECK(replay_generation>=0),
  attempt_in_generation integer NOT NULL CHECK(attempt_in_generation BETWEEN 0 AND 10),
  total_attempts bigint NOT NULL CHECK(total_attempts>=attempt_in_generation), next_attempt_at timestamptz,
  CHECK((state='RETRY')=(next_attempt_at IS NOT NULL)),
  UNIQUE(subscription_id,event_id), UNIQUE(subscription_id,lane_pk,sequence),
  FOREIGN KEY(subscription_id,context_id) REFERENCES subscriptions(id,context_id),
  FOREIGN KEY(subscription_id,lane_pk) REFERENCES subscription_lane_cursors,
  FOREIGN KEY(context_id,event_id,lane_pk,sequence) REFERENCES event_contents(context_id,event_id,lane_pk,sequence)
);
CREATE UNIQUE INDEX one_open_delivery_per_lane ON deliveries(subscription_id,lane_pk) WHERE state<>'APPLIED';
CREATE INDEX deliveries_due ON deliveries(subscription_id,next_attempt_at) WHERE state='RETRY';
CREATE TABLE delivery_leases (
  delivery_id uuid NOT NULL REFERENCES deliveries, lease_generation bigint NOT NULL CHECK(lease_generation>0),
  replay_generation integer NOT NULL CHECK(replay_generation>=0), attempt integer NOT NULL CHECK(attempt BETWEEN 1 AND 10),
  token_hash bb_bytes32 NOT NULL UNIQUE, consumer_id uuid NOT NULL, issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL, status text NOT NULL CHECK(status IN ('ACTIVE','ACKED','NACKED','EXPIRED')),
  CHECK(expires_at=issued_at+interval '30 seconds'),
  PRIMARY KEY(delivery_id,lease_generation), UNIQUE(delivery_id,replay_generation,attempt),
  UNIQUE(delivery_id,lease_generation,token_hash)
);
CREATE UNIQUE INDEX one_active_delivery_lease ON delivery_leases(delivery_id) WHERE status='ACTIVE';
CREATE INDEX leases_due ON delivery_leases(expires_at) WHERE status='ACTIVE';
CREATE TABLE delivery_failures (
  delivery_id uuid NOT NULL, lease_generation bigint NOT NULL,
  reason_code text NOT NULL CHECK(reason_code IN ('TRANSIENT_HANDLER_ERROR','LOCAL_STORAGE_ERROR','VALIDATION_FAILED','LEASE_EXPIRED')),
  failed_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(delivery_id,lease_generation),
  FOREIGN KEY(delivery_id,lease_generation) REFERENCES delivery_leases
);
CREATE TABLE ack_receipts (
  delivery_id uuid PRIMARY KEY, lease_generation bigint NOT NULL, token_hash bb_bytes32 NOT NULL,
  committed_at timestamptz NOT NULL DEFAULT clock_timestamp(), local_commit_id text NOT NULL CHECK(char_length(local_commit_id) BETWEEN 1 AND 128),
  FOREIGN KEY(delivery_id,lease_generation,token_hash) REFERENCES delivery_leases(delivery_id,lease_generation,token_hash)
);
CREATE TABLE dlq_entries (
  delivery_id uuid NOT NULL REFERENCES deliveries, replay_generation integer NOT NULL CHECK(replay_generation>=0),
  failed_lease_generation bigint NOT NULL, opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  replayed_at timestamptz, replay_actor uuid, replay_reason text CHECK(char_length(replay_reason) BETWEEN 1 AND 500),
  PRIMARY KEY(delivery_id,replay_generation), FOREIGN KEY(delivery_id,failed_lease_generation) REFERENCES delivery_failures,
  CHECK((replayed_at IS NULL)=(replay_actor IS NULL) AND (replayed_at IS NULL)=(replay_reason IS NULL))
);
GRANT SELECT,INSERT ON subscriptions,subscription_lane_cursors,deliveries,delivery_leases,delivery_failures,ack_receipts,dlq_entries TO bb_reader;
GRANT UPDATE(last_acked_sequence,last_acked_event_id,revision) ON subscription_lane_cursors TO bb_reader;
GRANT UPDATE(state,replay_generation,attempt_in_generation,total_attempts,next_attempt_at) ON deliveries TO bb_reader;
GRANT UPDATE(status) ON delivery_leases TO bb_reader;
GRANT UPDATE(replayed_at,replay_actor,replay_reason) ON dlq_entries TO bb_reader;

-- Poll and ACK consult projection_work. Changes to any earlier prefix member must invalidate
-- the projection in the same transaction, including loss or correction of retained content.
CREATE FUNCTION dirty_publication_prefix() RETURNS trigger LANGUAGE plpgsql SET search_path=reader,pg_catalog,pg_temp AS $$
BEGIN
  INSERT INTO projection_work(lane_pk)
    SELECT DISTINCT e.lane_pk FROM event_occurrences o JOIN event_contents e USING(context_id,event_id)
    WHERE o.publication_id=NEW.publication_id ORDER BY e.lane_pk
  ON CONFLICT(lane_pk) DO UPDATE SET changed_at=projection_work.changed_at;
  RETURN NEW;
END $$;
CREATE TRIGGER availability_prefix AFTER UPDATE OF availability,structure_status ON publication_contents FOR EACH ROW
  WHEN ((OLD.availability,OLD.structure_status) IS DISTINCT FROM (NEW.availability,NEW.structure_status))
  EXECUTE FUNCTION dirty_publication_prefix();
CREATE TRIGGER authorization_prefix AFTER UPDATE OF authorization_result ON event_validation FOR EACH ROW
  WHEN (OLD.authorization_result IS DISTINCT FROM NEW.authorization_result) EXECUTE FUNCTION dirty_record_lane();
CREATE FUNCTION dirty_conflict_prefix() RETURNS trigger LANGUAGE plpgsql SET search_path=reader,pg_catalog,pg_temp AS $$
BEGIN
  INSERT INTO projection_work(lane_pk) VALUES(NEW.lane_pk)
  ON CONFLICT(lane_pk) DO UPDATE SET changed_at=projection_work.changed_at;
  RETURN NEW;
END $$;
CREATE TRIGGER conflict_prefix AFTER INSERT ON conflict_evidence FOR EACH ROW EXECUTE FUNCTION dirty_conflict_prefix();
INSERT INTO projection_work(lane_pk) SELECT lane_pk FROM lane_projections ON CONFLICT DO NOTHING;
