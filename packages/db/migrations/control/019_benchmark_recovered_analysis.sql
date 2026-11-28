-- Terminal rows from older releases are immutable. Cache the augmented,
-- digest-bound view separately after authenticating their original journals.
CREATE TABLE benchmark_recovered_analysis (
 run_id uuid PRIMARY KEY REFERENCES benchmark_export_targets(id) ON DELETE CASCADE,
 result_digest bb_bytes32 NOT NULL,
 analysis jsonb NOT NULL CHECK (
   jsonb_typeof(analysis->'resultSha256') IS NOT DISTINCT FROM 'string'
   AND analysis->>'resultSha256'=encode(result_digest,'hex')
   AND octet_length(analysis::text)<=1048576
 )
);
GRANT SELECT,INSERT ON benchmark_recovered_analysis TO bb_control;
