-- Historical attempts without retained bytes keep their original, unknown digest.
ALTER TABLE retrieval_observations ADD COLUMN observed_sha256 bb_bytes32;
