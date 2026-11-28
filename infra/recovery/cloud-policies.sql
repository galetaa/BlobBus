-- Compare RLS flags, predicates, role targets and executable definitions as
-- well as the table/grant/data digest in pg-content.sql.
SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='bb_cloud' AND c.relkind='r' ORDER BY c.relname COLLATE "C";
SELECT tablename,policyname,permissive,roles,cmd,qual,with_check
  FROM pg_policies WHERE schemaname='bb_cloud' ORDER BY tablename COLLATE "C",policyname COLLATE "C";
SELECT p.proname,pg_get_function_identity_arguments(p.oid),pg_get_functiondef(p.oid)
  FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname='bb_cloud' ORDER BY 1,2;
