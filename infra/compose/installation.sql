-- First installation and retries operate on this dedicated database.
BEGIN;
SELECT pg_advisory_xact_lock(hashtext(current_database()), hashtext('blobbus/bootstrap'));
SELECT to_regclass('bb_installation.bootstrap') IS NOT NULL AS installed \gset
\if :installed
  SELECT EXISTS (SELECT FROM bb_installation.bootstrap WHERE version=1) AS compatible \gset
  \if :compatible
  \else
    DO $$ BEGIN RAISE EXCEPTION 'INCOMPATIBLE_INSTALLATION'; END $$;
  \endif
\else
  \ir bootstrap/bootstrap.sql
  \set migrator_password `cat /run/roles/migrator`
  \set publisher_password `cat /run/roles/publisher`
  \set reader_password `cat /run/roles/reader`
  \set control_password `cat /run/roles/control`
  \set intake_password `cat /run/roles/intake_auth`
  \set job_password `cat /run/roles/job_auth`
  CREATE ROLE bb_install_migrator LOGIN PASSWORD :'migrator_password' IN ROLE bb_migrator;
  CREATE ROLE bb_install_publisher LOGIN PASSWORD :'publisher_password' IN ROLE bb_publisher;
  CREATE ROLE bb_install_reader LOGIN PASSWORD :'reader_password' IN ROLE bb_reader;
  CREATE ROLE bb_install_control LOGIN PASSWORD :'control_password' IN ROLE bb_control;
  CREATE ROLE bb_install_intake_auth LOGIN PASSWORD :'intake_password' IN ROLE bb_intake_auth;
  CREATE ROLE bb_install_job_auth LOGIN PASSWORD :'job_password' IN ROLE bb_job_auth;
  CREATE SCHEMA bb_installation;
  CREATE TABLE bb_installation.bootstrap (version integer PRIMARY KEY, installed_at timestamptz NOT NULL DEFAULT now());
  INSERT INTO bb_installation.bootstrap (version) VALUES (1);
\endif
COMMIT;
