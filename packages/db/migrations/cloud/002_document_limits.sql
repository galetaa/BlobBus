-- Counts span all app grants of the workspace. This trigger accesses only the
-- dedicated counter table. It cannot return hidden rows or accept a caller's scope.
CREATE TABLE document_counts (
 workspace_id uuid NOT NULL REFERENCES workspaces,
 resource text NOT NULL CHECK(resource IN ('VIEWS','NOTES')), owner_scope text NOT NULL,
 n integer NOT NULL CHECK(n>=0 AND n<=CASE WHEN resource='VIEWS' THEN 100 ELSE 10000 END),
 PRIMARY KEY(workspace_id,resource,owner_scope)
);
INSERT INTO document_counts SELECT workspace_id,'VIEWS',owner_user_id::text,count(*) FROM saved_views GROUP BY workspace_id,owner_user_id;
INSERT INTO document_counts SELECT workspace_id,'NOTES','',count(*) FROM event_notes GROUP BY workspace_id;
CREATE FUNCTION count_document_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE w uuid; scope text; kind text; cap integer;
BEGIN
 IF TG_TABLE_SCHEMA<>'bb_cloud' OR TG_TABLE_NAME NOT IN ('saved_views','event_notes') OR TG_OP NOT IN ('INSERT','DELETE') THEN RAISE EXCEPTION 'INVALID_QUOTA_TRIGGER'; END IF;
 IF TG_OP='INSERT' THEN w:=NEW.workspace_id; ELSE w:=OLD.workspace_id; END IF;
 IF TG_TABLE_NAME='saved_views' THEN
   kind:='VIEWS'; cap:=100;
   IF TG_OP='INSERT' THEN scope:=NEW.owner_user_id::text; ELSE scope:=OLD.owner_user_id::text; END IF;
 ELSE kind:='NOTES';cap:=10000;scope:=''; END IF;
 PERFORM pg_advisory_xact_lock(hashtext(w::text),hashtext(kind||scope));
 IF TG_OP='INSERT' THEN
   INSERT INTO bb_cloud.document_counts(workspace_id,resource,owner_scope,n) VALUES(w,kind,scope,1)
   ON CONFLICT(workspace_id,resource,owner_scope) DO UPDATE SET n=document_counts.n+1 WHERE document_counts.n<cap;
   IF NOT FOUND THEN RAISE EXCEPTION 'CLOUD_QUOTA_EXCEEDED'; END IF;
 ELSE
   UPDATE bb_cloud.document_counts SET n=n-1 WHERE workspace_id=w AND resource=kind AND owner_scope=scope AND n>0;
   IF NOT FOUND THEN RAISE EXCEPTION 'CLOUD_QUOTA_INCONSISTENT'; END IF;
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION count_document_change() FROM PUBLIC,bb_cloud_app,bb_cloud_provision;
CREATE TRIGGER count_views AFTER INSERT OR DELETE ON saved_views FOR EACH ROW EXECUTE FUNCTION count_document_change();
CREATE TRIGGER count_notes AFTER INSERT OR DELETE ON event_notes FOR EACH ROW EXECUTE FUNCTION count_document_change();

CREATE FUNCTION matches_chain(chain numeric,addr bytea) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT chain::text=current_setting('bb.chain_id',true) AND '0x'||encode(addr,'hex')=current_setting('bb.registry',true)
$$;
REVOKE ALL ON FUNCTION matches_chain(numeric,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION matches_chain(numeric,bytea) TO bb_cloud_app;
CREATE POLICY views_chain ON saved_views AS RESTRICTIVE TO bb_cloud_app USING(matches_chain(chain_id,registry)) WITH CHECK(matches_chain(chain_id,registry));
CREATE POLICY notes_chain ON event_notes AS RESTRICTIVE TO bb_cloud_app USING(matches_chain(chain_id,registry)) WITH CHECK(matches_chain(chain_id,registry));

ALTER TABLE saved_views ADD CHECK(octet_length(filters::text)<=8192);
