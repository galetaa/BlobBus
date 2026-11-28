-- Identity sequences are non-MVCC. Validate the restored next value against
-- committed rows, even if writers advanced a sequence while pg_dump ran.
DO $check$
DECLARE
  col record;
  safe boolean;
BEGIN
  FOR col IN
    SELECT n.nspname, t.relname, a.attname, sequence.relname AS sequence_name,
           settings.seqincrement
    FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_attribute a ON a.attrelid=t.oid AND a.attidentity IN ('a','d')
    JOIN pg_depend d ON d.refobjid=t.oid AND d.refobjsubid=a.attnum AND d.deptype='i'
      AND d.classid='pg_class'::regclass AND d.refclassid='pg_class'::regclass
    JOIN pg_class sequence ON sequence.oid=d.objid AND sequence.relkind='S' AND sequence.relnamespace=n.oid
    JOIN pg_sequence settings ON settings.seqrelid=sequence.oid
    WHERE n.nspname IN ('control','publisher','reader')
  LOOP
    EXECUTE format(
      'SELECT NOT EXISTS(SELECT 1 FROM %I.%I t WHERE t.%I >= s.last_value::numeric + CASE WHEN s.is_called THEN $1 ELSE 0 END) FROM %I.%I s',
      col.nspname,col.relname,col.attname,col.nspname,col.sequence_name)
      INTO safe USING col.seqincrement;
    IF col.seqincrement <= 0 OR NOT safe THEN
      RAISE EXCEPTION 'RESTORED_IDENTITY_SEQUENCE_INVALID';
    END IF;
  END LOOP;
END $check$;
