-- Complete a new installation or resume a cluster whose initial temporary
-- server failed before docker_setup_db. Never drop or reinitialize pgdata.
-- This runs against the maintenance database as the same installation admin.
SELECT pg_advisory_lock(hashtext(current_database()), hashtext('blobbus/database-create'));
SELECT 'CREATE DATABASE blobbus' WHERE NOT EXISTS (
  SELECT 1 FROM pg_database WHERE datname = 'blobbus'
) \gexec
SELECT pg_advisory_unlock(hashtext(current_database()), hashtext('blobbus/database-create'));
\connect blobbus
\ir installation.sql
