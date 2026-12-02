-- Additive operator jobs. Scans retain original occurrences, finality anchors,
-- acknowledged cursors and consumer state. Runtime cannot rewrite command input.
CREATE TABLE recovery_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), context_id uuid NOT NULL REFERENCES contexts,
  actor_id uuid NOT NULL, command_key uuid NOT NULL, request_id text NOT NULL CHECK(char_length(request_id) BETWEEN 1 AND 128),
  action text NOT NULL CHECK(action IN ('RESCAN','RECOVER_GAP')),
  expected_revision bigint NOT NULL CHECK(expected_revision>=1), lane_id bb_bytes32,
  from_block bb_uint64 NOT NULL, to_block bb_uint64 NOT NULL,
  reason text NOT NULL CHECK(char_length(reason) BETWEEN 1 AND 500),
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '10 minutes',
  started_at timestamptz, finished_at timestamptz, lease_until timestamptz, generation bigint NOT NULL DEFAULT 0 CHECK(generation>=0),
  next_block bb_uint64 NOT NULL, phase text NOT NULL DEFAULT 'SCAN' CHECK(phase IN ('SCAN','VERIFY')),
  publications_observed bigint NOT NULL DEFAULT 0 CHECK(publications_observed>=0), result jsonb, error_code text,
  UNIQUE(actor_id,command_key), CHECK(to_block>=from_block AND to_block-from_block<10000),
  CHECK(next_block>=from_block AND next_block<=to_block+1),
  CHECK((action='RECOVER_GAP')=(lane_id IS NOT NULL)),
  CHECK((finished_at IS NULL AND result IS NULL AND error_code IS NULL) OR
        (finished_at IS NOT NULL AND ((result IS NULL)<>(error_code IS NULL))))
);
CREATE UNIQUE INDEX one_active_recovery ON recovery_operations(context_id) WHERE finished_at IS NULL;
CREATE INDEX recovery_due ON recovery_operations(context_id,submitted_at,id) WHERE finished_at IS NULL;
GRANT SELECT,INSERT ON recovery_operations TO bb_reader;
GRANT UPDATE(started_at,finished_at,lease_until,generation,next_block,phase,publications_observed,result,error_code) ON recovery_operations TO bb_reader;
