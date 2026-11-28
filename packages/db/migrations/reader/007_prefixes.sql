CREATE TABLE lane_projections (
  lane_pk uuid PRIMARY KEY REFERENCES lanes,
  observed_sequence bb_uint64 NOT NULL, observed_tip bb_bytes32 NOT NULL,
  finalized_sequence bb_uint64 NOT NULL, finalized_tip bb_bytes32 NOT NULL,
  first_gap bb_uint64, conflict_at bb_uint64, revision bigint NOT NULL DEFAULT 1,
  CHECK(finalized_sequence<=observed_sequence)
);
CREATE TABLE projection_work (
  lane_pk uuid PRIMARY KEY REFERENCES lanes,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX projection_work_order ON projection_work(changed_at,lane_pk);
-- A dirty marker and the change that invalidates the prefix commit together.
CREATE FUNCTION dirty_record_lane() RETURNS trigger LANGUAGE plpgsql SET search_path=reader,pg_catalog,pg_temp AS $$
BEGIN
  INSERT INTO projection_work(lane_pk)
    SELECT lane_pk FROM event_contents WHERE context_id=NEW.context_id AND event_id=NEW.event_id
  ON CONFLICT(lane_pk) DO UPDATE SET changed_at=projection_work.changed_at;
  RETURN NEW;
END $$;
CREATE TRIGGER occurrence_prefix AFTER INSERT ON event_occurrences FOR EACH ROW EXECUTE FUNCTION dirty_record_lane();
CREATE TRIGGER validation_prefix AFTER UPDATE OF verification ON event_validation
  FOR EACH ROW WHEN (OLD.verification IS DISTINCT FROM NEW.verification) EXECUTE FUNCTION dirty_record_lane();
CREATE FUNCTION dirty_block_lanes() RETURNS trigger LANGUAGE plpgsql SET search_path=reader,pg_catalog,pg_temp AS $$
BEGIN
  INSERT INTO projection_work(lane_pk)
    SELECT DISTINCT e.lane_pk FROM publications p JOIN event_occurrences o ON o.publication_id=p.id
    JOIN event_contents e ON e.context_id=o.context_id AND e.event_id=o.event_id
    WHERE p.chain_id=NEW.chain_id AND p.block_hash=NEW.block_hash ORDER BY e.lane_pk
  ON CONFLICT(lane_pk) DO UPDATE SET changed_at=projection_work.changed_at;
  RETURN NEW;
END $$;
CREATE TRIGGER block_prefix AFTER UPDATE OF canonical,finalized ON chain_blocks FOR EACH ROW
  WHEN ((OLD.canonical,OLD.finalized) IS DISTINCT FROM (NEW.canonical,NEW.finalized)) EXECUTE FUNCTION dirty_block_lanes();
-- Existing 006 occurrences are projected on the first run after upgrade.
INSERT INTO projection_work(lane_pk) SELECT DISTINCT lane_pk FROM event_contents;
GRANT SELECT,INSERT,UPDATE ON lane_projections TO bb_reader;
GRANT SELECT,INSERT,UPDATE,DELETE ON projection_work TO bb_reader;
