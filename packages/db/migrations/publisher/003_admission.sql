ALTER TABLE event_contents ADD CHECK(octet_length(payload)<=8192 AND service_class BETWEEN 1 AND 3);
CREATE TABLE admission_counters (
  context_id uuid PRIMARY KEY REFERENCES contexts, global_count integer NOT NULL DEFAULT 0 CHECK(global_count>=0),
  urgency_tokens numeric NOT NULL CHECK(urgency_tokens>=0), refill_at timestamptz NOT NULL,
  revision bigint NOT NULL DEFAULT 1, config_digest bb_bytes32 NOT NULL, policy_version integer NOT NULL CHECK(policy_version>0),
  paused boolean NOT NULL DEFAULT false
);
CREATE TABLE producer_counters (
  context_id uuid NOT NULL REFERENCES contexts, producer bb_address NOT NULL,
  queued_count integer NOT NULL DEFAULT 0 CHECK(queued_count>=0), urgency_tokens numeric NOT NULL CHECK(urgency_tokens>=0),
  refill_at timestamptz NOT NULL, revision bigint NOT NULL DEFAULT 1, PRIMARY KEY(context_id,producer)
);
CREATE TABLE lane_admission_state (
  lane_pk uuid PRIMARY KEY REFERENCES lanes,
  contiguous_known_sequence bb_uint64 NOT NULL DEFAULT 0,
  contiguous_known_event_id bb_bytes32 NOT NULL DEFAULT decode(repeat('00',32),'hex'),
  blocked_reason text, revision bigint NOT NULL DEFAULT 1
);
CREATE TABLE queue_items (
  context_id uuid NOT NULL, event_id bb_bytes32 NOT NULL, lane_pk uuid NOT NULL, sequence bb_uint64 NOT NULL,
  accepted_at timestamptz NOT NULL, deadline_at timestamptz NOT NULL CHECK(deadline_at>=accepted_at),
  policy_version integer NOT NULL CHECK(policy_version>0), admission_size integer NOT NULL CHECK(admission_size>0),
  state text NOT NULL CHECK(state IN ('QUEUED','RESERVED','DISPATCHED','SETTLED','BLOCKED')), batch_id uuid,
  not_before timestamptz NOT NULL, revision bigint NOT NULL DEFAULT 1,
  PRIMARY KEY(context_id,event_id), FOREIGN KEY(context_id,event_id,lane_pk,sequence) REFERENCES event_contents(context_id,event_id,lane_pk,sequence)
);
CREATE INDEX queue_eligible_idx ON queue_items(state,not_before,deadline_at);
CREATE INDEX queue_lane_idx ON queue_items(lane_pk,sequence);
GRANT SELECT ON ALL TABLES IN SCHEMA publisher TO bb_publisher;
GRANT INSERT ON lanes,event_contents,event_signatures,lane_positions,position_candidates,conflict_evidence,
  producer_counters,lane_admission_state,queue_items TO bb_publisher;
GRANT UPDATE(disputed) ON lane_positions TO bb_publisher;
GRANT UPDATE(global_count,urgency_tokens,refill_at,revision) ON admission_counters TO bb_publisher;
GRANT UPDATE(queued_count,urgency_tokens,refill_at,revision) ON producer_counters TO bb_publisher;
GRANT UPDATE(contiguous_known_sequence,contiguous_known_event_id,blocked_reason,revision) ON lane_admission_state TO bb_publisher;
GRANT UPDATE(state,batch_id,not_before,revision) ON queue_items TO bb_publisher;
