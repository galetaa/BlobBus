-- Run once in the remote application database as a role administrator.
-- Credentials and membership of deployment-specific logins are managed separately.
BEGIN;
CREATE ROLE bb_cloud_migrator NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS;
CREATE ROLE bb_cloud_app NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS;
CREATE ROLE bb_cloud_provision NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS;
CREATE SCHEMA bb_cloud AUTHORIZATION bb_cloud_migrator;
REVOKE ALL ON SCHEMA bb_cloud FROM PUBLIC;
GRANT USAGE ON SCHEMA bb_cloud TO bb_cloud_app,bb_cloud_provision;
COMMIT;
