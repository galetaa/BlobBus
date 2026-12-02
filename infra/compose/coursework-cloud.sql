\set runtime `cat /run/bb/runtime`
\set provision `cat /run/bb/provision`
\set migration `cat /run/bb/migration`
CREATE ROLE course_runtime LOGIN PASSWORD :'runtime' IN ROLE bb_cloud_app;
CREATE ROLE course_provision LOGIN PASSWORD :'provision' IN ROLE bb_cloud_provision;
CREATE ROLE course_migration LOGIN PASSWORD :'migration' IN ROLE bb_cloud_migrator;
