-- Existing UI clients retain NULL; operator apply binds its inspected generation.
ALTER TABLE retrieval_retries ADD COLUMN requested_generation bigint
  CHECK (requested_generation IS NULL OR requested_generation>=0);
GRANT INSERT(requested_generation) ON retrieval_retries TO bb_reader;
