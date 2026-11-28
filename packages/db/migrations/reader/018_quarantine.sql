-- Keep bounded forensic material outside verified payloads and serving grants.
CREATE TABLE quarantine_objects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  publication_id uuid NOT NULL REFERENCES publications,
  kind text NOT NULL CHECK (kind IN ('BLOB','MANIFEST','CALLDATA')),
  object_sha256 bb_bytes32 NOT NULL,
  raw_bytes bytea NOT NULL,
  CHECK (octet_length(raw_bytes) <= CASE kind WHEN 'MANIFEST' THEN 2048 WHEN 'CALLDATA' THEN 262144 ELSE 131072 END),
  CHECK (sha256(raw_bytes)=object_sha256),
  UNIQUE(publication_id,kind,object_sha256),
  UNIQUE(publication_id,id,object_sha256)
);
GRANT INSERT(publication_id,kind,object_sha256,raw_bytes) ON quarantine_objects TO bb_reader;
GRANT SELECT(id,publication_id,kind,object_sha256) ON quarantine_objects TO bb_reader;

ALTER TABLE retrieval_observations
  ADD COLUMN quarantine_id uuid,
  ADD COLUMN supplied_commitment bytea CHECK(octet_length(supplied_commitment)=48),
  ADD COLUMN supplied_proof bytea CHECK(octet_length(supplied_proof)=48),
  ADD COLUMN beacon_commitment bytea CHECK(octet_length(beacon_commitment)=48),
  ADD FOREIGN KEY(publication_id,quarantine_id,observed_sha256)
    REFERENCES quarantine_objects(publication_id,id,object_sha256),
  ADD CHECK(quarantine_id IS NULL OR (outcome='CORRUPT' AND observed_sha256 IS NOT NULL)),
  ADD CHECK(num_nonnulls(supplied_commitment,supplied_proof,beacon_commitment)=0 OR quarantine_id IS NOT NULL);
