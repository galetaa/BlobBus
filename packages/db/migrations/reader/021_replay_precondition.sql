-- NULL preserves commands submitted before clients could bind the preview generation.
ALTER TABLE delivery_replays ADD COLUMN requested_generation integer
  CHECK (requested_generation IS NULL OR requested_generation=expected_generation);
GRANT INSERT(requested_generation) ON delivery_replays TO bb_reader;
