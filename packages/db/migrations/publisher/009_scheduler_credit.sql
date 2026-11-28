CREATE TABLE scheduler_state (
  context_id uuid PRIMARY KEY REFERENCES contexts, revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),
  round_no bigint NOT NULL DEFAULT 0 CHECK(round_no>=0), producer_cursor bb_address, lane_cursor bb_bytes32
);
INSERT INTO scheduler_state(context_id) SELECT id FROM contexts;
CREATE TABLE producer_scheduler_state (
  context_id uuid NOT NULL REFERENCES scheduler_state, producer bb_address NOT NULL,
  deficit_bytes integer NOT NULL CHECK(deficit_bytes BETWEEN 0 AND 253944),
  last_round bigint NOT NULL CHECK(last_round>=-1), last_lane bb_bytes32,
  PRIMARY KEY(context_id,producer)
);
GRANT SELECT ON scheduler_state,producer_scheduler_state TO bb_publisher;
GRANT INSERT ON producer_scheduler_state TO bb_publisher;
GRANT UPDATE(revision,round_no,producer_cursor,lane_cursor) ON scheduler_state TO bb_publisher;
GRANT UPDATE(deficit_bytes,last_round,last_lane) ON producer_scheduler_state TO bb_publisher;
