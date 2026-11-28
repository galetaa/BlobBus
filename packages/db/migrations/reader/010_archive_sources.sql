-- One generation can try both the qualified network and its configured archive.
ALTER TABLE retrieval_observations ADD COLUMN source_order smallint NOT NULL DEFAULT 0 CHECK(source_order BETWEEN 0 AND 16);
ALTER TABLE retrieval_observations DROP CONSTRAINT retrieval_observations_pkey;
ALTER TABLE retrieval_observations ADD PRIMARY KEY(publication_id,generation,source_order);
