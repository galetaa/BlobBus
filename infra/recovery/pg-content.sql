-- Call inside a repeatable-read transaction in both clusters. Only the aggregate
-- checksum of this stream leaves the drill. Empty tables have a boundary too.
SET LOCAL search_path = pg_catalog;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL DateStyle = 'ISO, YMD';
SET LOCAL IntervalStyle = 'postgres';
SET LOCAL bytea_output = 'hex';
SELECT format(
  'SELECT %L; SELECT encode(sha256(convert_to(to_jsonb(t)::text, ''UTF8'')), ''hex'') COLLATE "C" AS digest FROM %I.%I AS t ORDER BY 1',
  n.nspname || '.' || c.relname, n.nspname,c.relname
)
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname = ANY(string_to_array(:'schema_list',',')) AND c.relkind='r'
ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"
\gexec
-- Ownership, SECURITY DEFINER and grants (including column-level grants) matter
-- for restored accounts. Compare stable names, never cluster-local object OIDs.
SELECT nspname,pg_get_userbyid(nspowner),nspacl::text FROM pg_namespace
 WHERE nspname = ANY(string_to_array(:'schema_list',',')) ORDER BY nspname COLLATE "C";
SELECT n.nspname,c.relname,c.relkind,pg_get_userbyid(c.relowner),c.relacl::text
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname = ANY(string_to_array(:'schema_list',',')) ORDER BY 1,2,3;
SELECT n.nspname,c.relname,a.attname,a.attacl::text
 FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname = ANY(string_to_array(:'schema_list',',')) AND a.attacl IS NOT NULL ORDER BY 1,2,3;
SELECT n.nspname,p.proname,pg_get_function_identity_arguments(p.oid),pg_get_userbyid(p.proowner),p.prosecdef,p.proacl::text
 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname = ANY(string_to_array(:'schema_list',',')) ORDER BY 1,2,3;
