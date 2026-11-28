-- The approved compact downloads remain byte-stable. New runs store the
-- additional projection in the same INSERT or terminal UPDATE as the report.
ALTER TABLE benchmark_runs ADD COLUMN analysis jsonb
 CHECK(analysis IS NULL OR (jsonb_typeof(analysis->'resultSha256') IS NOT DISTINCT FROM 'string' AND octet_length(analysis::text) <= 1048576 AND analysis->>'resultSha256'=encode(result_digest,'hex')));
ALTER TABLE benchmark_executions ADD COLUMN analysis jsonb
 CHECK(analysis IS NULL OR (outcome IS NOT NULL AND jsonb_typeof(analysis->'resultSha256') IS NOT DISTINCT FROM 'string' AND octet_length(analysis::text) <= 1048576
 AND analysis->>'resultSha256'=outcome->>'resultSha256'));
GRANT UPDATE(analysis) ON benchmark_executions TO bb_control;
