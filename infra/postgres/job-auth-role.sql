-- Apply once as cluster administrator before control migration 005.
CREATE ROLE bb_job_auth NOLOGIN;
GRANT USAGE ON SCHEMA control TO bb_job_auth;
