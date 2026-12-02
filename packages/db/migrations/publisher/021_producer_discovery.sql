-- Rotate producers independently of their stream count. The cursor is advanced
-- by the same scheduler revision CAS as WAIT/progress/atomic prepare. It names
-- the next producer to include; a committed DRR step resumes its service cursor.
ALTER TABLE scheduler_state ADD COLUMN discovery_producer_cursor bb_address;
GRANT UPDATE(discovery_producer_cursor) ON scheduler_state TO bb_publisher;

-- Loose index seeks skip a producer's arbitrary number of streams. Additional
-- eligibility columns allow index predicates without fetching delayed heads.
CREATE INDEX lane_heads_producer_rotation ON lane_queue_heads
  (context_id,producer,lane_id,not_before,effective_deadline);

-- Keep delayed lanes out of the heap scan for the global deadline/EDF query.
-- not_before is an index key (not merely INCLUDE), so PostgreSQL can apply the
-- eligibility predicate during the ordered seek without reading each delayed
-- head as a candidate. The canonical EDF tie-break prefix is unchanged.
DROP INDEX lane_heads_edf;
CREATE INDEX lane_heads_edf ON lane_queue_heads
  (context_id,effective_deadline,accepted_at,producer,lane_id,sequence,event_id,not_before);
