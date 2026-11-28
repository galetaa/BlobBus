-- Bootstrap once, as the administrator of a dedicated BlobBus database.
-- Cluster logins are provisioned separately and inherit one runtime group each.
CREATE ROLE bb_migrator NOLOGIN;
CREATE ROLE bb_publisher NOLOGIN;
CREATE ROLE bb_reader NOLOGIN;
CREATE ROLE bb_control NOLOGIN;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA publisher AUTHORIZATION bb_migrator;
CREATE SCHEMA reader AUTHORIZATION bb_migrator;
CREATE SCHEMA control AUTHORIZATION bb_migrator;
GRANT USAGE ON SCHEMA publisher TO bb_publisher;
GRANT USAGE ON SCHEMA reader TO bb_reader;
GRANT USAGE ON SCHEMA control TO bb_control;
CREATE ROLE bb_intake_auth NOLOGIN;
GRANT USAGE ON SCHEMA control TO bb_intake_auth;
\ir job-auth-role.sql
