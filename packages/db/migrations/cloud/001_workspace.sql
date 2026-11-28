CREATE DOMAIN app_hash AS bytea CHECK(octet_length(VALUE)=32);
CREATE DOMAIN registry_address AS bytea CHECK(octet_length(VALUE)=20);
CREATE DOMAIN chain_number AS numeric CHECK(VALUE=trunc(VALUE) AND VALUE>0 AND VALUE<2::numeric^256);
CREATE DOMAIN display_title AS text CHECK(length(btrim(VALUE))>0 AND length(VALUE)<=120);
CREATE TABLE workspaces (
  id uuid PRIMARY KEY, installation_id uuid NOT NULL, name display_title NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(installation_id,id)
);
CREATE TABLE workspace_apps (
  installation_id uuid NOT NULL,workspace_id uuid NOT NULL,app_id app_hash NOT NULL,
  PRIMARY KEY(workspace_id,app_id),FOREIGN KEY(installation_id,workspace_id) REFERENCES workspaces(installation_id,id)
);
CREATE TABLE memberships (
  installation_id uuid NOT NULL,workspace_id uuid NOT NULL,local_user_id uuid NOT NULL,status text NOT NULL CHECK(status IN ('ACTIVE','DISABLED')),
  created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(workspace_id,local_user_id),
  FOREIGN KEY(installation_id,workspace_id) REFERENCES workspaces(installation_id,id)
);
CREATE INDEX memberships_actor ON memberships(local_user_id,status);
CREATE TABLE profiles (
  workspace_id uuid NOT NULL,local_user_id uuid NOT NULL,display_name display_title NOT NULL,
  locale text NOT NULL CHECK(locale IN ('ru','en')),timezone text NOT NULL CHECK(length(timezone) BETWEEN 1 AND 128),
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,local_user_id),FOREIGN KEY(workspace_id,local_user_id) REFERENCES memberships
);
CREATE TABLE saved_views (
  id uuid PRIMARY KEY,workspace_id uuid NOT NULL,owner_user_id uuid NOT NULL,
  chain_id chain_number NOT NULL,registry registry_address NOT NULL,app_id app_hash NOT NULL,
  name display_title NOT NULL,view_kind text NOT NULL CHECK(view_kind IN ('EVENTS','BENCHMARKS')),
  filters jsonb NOT NULL CHECK(jsonb_typeof(filters)='object' AND filters ? 'schemaVersion'),
  visibility text NOT NULL CHECK(visibility IN ('PRIVATE','WORKSPACE')),
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(workspace_id,owner_user_id) REFERENCES memberships,
  FOREIGN KEY(workspace_id,app_id) REFERENCES workspace_apps
);
CREATE INDEX saved_views_page ON saved_views(workspace_id,updated_at,id);
CREATE INDEX saved_views_owner ON saved_views(owner_user_id,visibility);
CREATE TABLE event_notes (
  id uuid PRIMARY KEY,workspace_id uuid NOT NULL,author_user_id uuid NOT NULL,
  chain_id chain_number NOT NULL,registry registry_address NOT NULL,app_id app_hash NOT NULL,event_id app_hash NOT NULL,
  body text NOT NULL CHECK(length(btrim(body))>0 AND length(body)<=2000 AND octet_length(body)<=8000),
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(workspace_id,author_user_id) REFERENCES memberships,FOREIGN KEY(workspace_id,app_id) REFERENCES workspace_apps
);
CREATE INDEX event_notes_event ON event_notes(workspace_id,chain_id,registry,app_id,event_id,created_at,id);
CREATE INDEX event_notes_page ON event_notes(workspace_id,updated_at,id);
CREATE TABLE operation_receipts (
  operation_id uuid PRIMARY KEY,installation_id uuid NOT NULL,workspace_id uuid NOT NULL,app_id app_hash,actor_id uuid NOT NULL,idempotency_key uuid NOT NULL,
  request_hash app_hash NOT NULL,kind text NOT NULL,outcome text NOT NULL,resource_id uuid NOT NULL,original_http_status integer NOT NULL CHECK(original_http_status BETWEEN 200 AND 599),
  result_revision integer CHECK(result_revision>0),resource_deleted boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(actor_id,idempotency_key),FOREIGN KEY(installation_id,workspace_id) REFERENCES workspaces(installation_id,id),
  FOREIGN KEY(workspace_id,app_id) REFERENCES workspace_apps
);
CREATE TABLE audit (
  id uuid PRIMARY KEY,installation_id uuid NOT NULL,workspace_id uuid NOT NULL,app_id app_hash,actor_id uuid NOT NULL,operation text NOT NULL,
  resource_id uuid NOT NULL,old_revision integer CHECK(old_revision>0),new_revision integer CHECK(new_revision>0),summary_hash app_hash NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),FOREIGN KEY(installation_id,workspace_id) REFERENCES workspaces(installation_id,id),
  FOREIGN KEY(workspace_id,app_id) REFERENCES workspace_apps
);
CREATE INDEX audit_workspace ON audit(workspace_id,occurred_at,id);

-- SECURITY INVOKER throughout. Membership filtering is a leaf policy with no table lookup.
CREATE FUNCTION actor() RETURNS text LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('bb.actor',true),'')$$;
CREATE FUNCTION installation() RETURNS text LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('bb.installation',true),'')$$;
CREATE FUNCTION local_context() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT bb_cloud.actor() ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' AND
    bb_cloud.installation() ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' AND
    current_setting('bb.local_role',true) IN ('owner','operator','viewer','benchmark_runner') AND
    current_setting('bb.allowed_apps',true) ~ '^(|0x[0-9a-f]{64}(,0x[0-9a-f]{64})*)$'
$$;
CREATE FUNCTION moderator(w uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT bb_cloud.local_context() AND current_setting('bb.local_role',true)='owner' AND current_setting('bb.moderation_workspace',true)=w::text
$$;
CREATE FUNCTION allowed_app(app bytea) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT ('0x'||encode(app,'hex'))=ANY(string_to_array(current_setting('bb.allowed_apps',true),','))
$$;
CREATE FUNCTION member_of(w uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS(SELECT 1 FROM bb_cloud.memberships m WHERE m.workspace_id=w AND m.local_user_id::text=bb_cloud.actor() AND m.status='ACTIVE' AND m.installation_id::text=bb_cloud.installation())
$$;
CREATE FUNCTION app_visible(w uuid,app bytea) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS(SELECT 1 FROM bb_cloud.workspace_apps x WHERE x.workspace_id=w AND x.app_id=app)
$$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA bb_cloud FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA bb_cloud TO bb_cloud_app,bb_cloud_provision;

ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_apps ENABLE ROW LEVEL SECURITY;
ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE saved_views ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE operation_receipts ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_membership ON memberships FOR SELECT TO bb_cloud_app USING
  (local_context() AND installation_id::text=installation() AND local_user_id::text=actor() AND status='ACTIVE');
CREATE POLICY workspace_read ON workspaces FOR SELECT TO bb_cloud_app USING(installation_id::text=installation() AND member_of(id));
CREATE POLICY workspace_app_read ON workspace_apps FOR SELECT TO bb_cloud_app USING(member_of(workspace_id) AND allowed_app(app_id));
CREATE POLICY profile_read ON profiles FOR SELECT TO bb_cloud_app USING(local_user_id::text=actor() AND member_of(workspace_id));
CREATE POLICY profile_write ON profiles FOR UPDATE TO bb_cloud_app USING(local_user_id::text=actor() AND member_of(workspace_id))
  WITH CHECK(local_user_id::text=actor() AND member_of(workspace_id));
CREATE POLICY views_read ON saved_views FOR SELECT TO bb_cloud_app USING
  (app_visible(workspace_id,app_id) AND (owner_user_id::text=actor() OR visibility='WORKSPACE'));
CREATE POLICY views_insert ON saved_views FOR INSERT TO bb_cloud_app WITH CHECK(app_visible(workspace_id,app_id) AND owner_user_id::text=actor());
CREATE POLICY views_update ON saved_views FOR UPDATE TO bb_cloud_app
  USING(app_visible(workspace_id,app_id) AND (owner_user_id::text=actor() OR (visibility='WORKSPACE' AND moderator(workspace_id))))
  WITH CHECK(app_visible(workspace_id,app_id) AND (owner_user_id::text=actor() OR (visibility='WORKSPACE' AND moderator(workspace_id))));
CREATE POLICY views_delete ON saved_views FOR DELETE TO bb_cloud_app
  USING(app_visible(workspace_id,app_id) AND (owner_user_id::text=actor() OR (visibility='WORKSPACE' AND moderator(workspace_id))));
CREATE POLICY notes_read ON event_notes FOR SELECT TO bb_cloud_app USING(app_visible(workspace_id,app_id));
CREATE POLICY notes_insert ON event_notes FOR INSERT TO bb_cloud_app WITH CHECK(app_visible(workspace_id,app_id) AND author_user_id::text=actor());
CREATE POLICY notes_update ON event_notes FOR UPDATE TO bb_cloud_app
  USING(app_visible(workspace_id,app_id) AND (author_user_id::text=actor() OR moderator(workspace_id)))
  WITH CHECK(app_visible(workspace_id,app_id) AND (author_user_id::text=actor() OR moderator(workspace_id)));
CREATE POLICY notes_delete ON event_notes FOR DELETE TO bb_cloud_app USING(app_visible(workspace_id,app_id) AND (author_user_id::text=actor() OR moderator(workspace_id)));
CREATE POLICY receipts_read ON operation_receipts FOR SELECT TO bb_cloud_app USING(installation_id::text=installation() AND member_of(workspace_id)
  AND (actor_id::text=actor() OR moderator(workspace_id)) AND (app_id IS NULL OR app_visible(workspace_id,app_id)));
CREATE POLICY audit_read ON audit FOR SELECT TO bb_cloud_app USING(installation_id::text=installation() AND member_of(workspace_id)
  AND moderator(workspace_id) AND (app_id IS NULL OR app_visible(workspace_id,app_id)));
CREATE POLICY receipts_insert ON operation_receipts FOR INSERT TO bb_cloud_app WITH CHECK(installation_id::text=installation() AND member_of(workspace_id)
  AND actor_id::text=actor() AND (app_id IS NULL OR app_visible(workspace_id,app_id)));
CREATE POLICY audit_insert ON audit FOR INSERT TO bb_cloud_app WITH CHECK(installation_id::text=installation() AND member_of(workspace_id)
  AND actor_id::text=actor() AND (app_id IS NULL OR app_visible(workspace_id,app_id)));

-- Provisioning can bootstrap the named installation workspace. BFF obtains this
-- authorized workspace from its deployment configuration after validating the local owner.
CREATE POLICY provision_workspace ON workspaces TO bb_cloud_provision USING(installation_id::text=installation() AND moderator(id))
  WITH CHECK(installation_id::text=installation() AND moderator(id));
CREATE POLICY provision_apps ON workspace_apps TO bb_cloud_provision USING(installation_id::text=installation() AND moderator(workspace_id) AND allowed_app(app_id))
  WITH CHECK(installation_id::text=installation() AND moderator(workspace_id) AND allowed_app(app_id));
CREATE POLICY provision_members ON memberships TO bb_cloud_provision USING(installation_id::text=installation() AND moderator(workspace_id))
  WITH CHECK(installation_id::text=installation() AND moderator(workspace_id));
CREATE POLICY provision_profile ON profiles TO bb_cloud_provision USING(moderator(workspace_id) AND EXISTS(SELECT 1 FROM bb_cloud.workspaces w WHERE w.id=workspace_id))
  WITH CHECK(moderator(workspace_id) AND EXISTS(SELECT 1 FROM bb_cloud.workspaces w WHERE w.id=workspace_id));
CREATE POLICY provision_receipts ON operation_receipts TO bb_cloud_provision USING(installation_id::text=installation() AND moderator(workspace_id) AND actor_id::text=actor() AND app_id IS NULL)
  WITH CHECK(installation_id::text=installation() AND moderator(workspace_id) AND actor_id::text=actor() AND app_id IS NULL);
CREATE POLICY provision_audit ON audit FOR INSERT TO bb_cloud_provision WITH CHECK(installation_id::text=installation() AND moderator(workspace_id) AND actor_id::text=actor() AND app_id IS NULL);
GRANT SELECT ON schema_migrations,workspaces,workspace_apps,memberships,profiles,saved_views,event_notes,operation_receipts,audit TO bb_cloud_app;
GRANT INSERT,DELETE ON saved_views,event_notes TO bb_cloud_app;
GRANT UPDATE(display_name,locale,timezone,revision,updated_at) ON profiles TO bb_cloud_app;
GRANT UPDATE(name,filters,visibility,revision,updated_at) ON saved_views TO bb_cloud_app;
GRANT UPDATE(body,revision,updated_at) ON event_notes TO bb_cloud_app;
GRANT INSERT ON operation_receipts,audit TO bb_cloud_app,bb_cloud_provision;
GRANT SELECT ON schema_migrations,workspaces,workspace_apps,memberships,profiles,operation_receipts TO bb_cloud_provision;
GRANT INSERT ON workspaces,workspace_apps,memberships,profiles TO bb_cloud_provision;
GRANT UPDATE(name,updated_at,revision) ON workspaces TO bb_cloud_provision;
GRANT UPDATE(status) ON memberships TO bb_cloud_provision;
