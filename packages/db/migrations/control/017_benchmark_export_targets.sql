-- Keep one export queue and payload-download audit for both sources of runs.
CREATE TABLE benchmark_export_targets (
 id uuid PRIMARY KEY,
 imported_id uuid UNIQUE REFERENCES benchmark_runs(id) ON DELETE CASCADE,
 execution_id uuid UNIQUE REFERENCES benchmark_executions(id) ON DELETE CASCADE,
 CHECK(num_nonnulls(imported_id,execution_id)=1 AND id=coalesce(imported_id,execution_id))
);
INSERT INTO benchmark_export_targets(id,imported_id) SELECT id,id FROM benchmark_runs;
INSERT INTO benchmark_export_targets(id,execution_id) SELECT id,id FROM benchmark_executions;
CREATE FUNCTION register_benchmark_export_target() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='benchmark_runs' THEN
  INSERT INTO control.benchmark_export_targets(id,imported_id) VALUES(NEW.id,NEW.id);
 ELSE
  INSERT INTO control.benchmark_export_targets(id,execution_id) VALUES(NEW.id,NEW.id);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER register_imported_export_target AFTER INSERT ON benchmark_runs FOR EACH ROW EXECUTE FUNCTION register_benchmark_export_target();
CREATE TRIGGER register_execution_export_target AFTER INSERT ON benchmark_executions FOR EACH ROW EXECUTE FUNCTION register_benchmark_export_target();
ALTER TABLE benchmark_bundles DROP CONSTRAINT benchmark_bundles_run_id_fkey,
 ADD FOREIGN KEY(run_id) REFERENCES benchmark_export_targets(id);
ALTER TABLE benchmark_exports DROP CONSTRAINT benchmark_exports_run_id_fkey,
 ADD FOREIGN KEY(run_id) REFERENCES benchmark_export_targets(id);
CREATE VIEW benchmark_export_sources AS
 SELECT id,app_id,stand_digest,encode(result_digest,'hex') AS result,false AS managed FROM benchmark_runs
 UNION ALL
 SELECT id,app_id,stand_digest,outcome->>'resultSha256',true FROM benchmark_executions;
GRANT SELECT,INSERT ON benchmark_export_targets TO bb_control;
GRANT SELECT ON benchmark_export_sources TO bb_control;
