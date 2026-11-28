-- A v13 store has a deployment digest but not the original policy bytes.
-- Provisioning binds the original document only after comparing that digest.
CREATE TABLE policy_versions (
  context_id uuid NOT NULL REFERENCES admission_counters(context_id),
  version integer NOT NULL CHECK (version > 0),
  base_version integer,
  config_digest bb_bytes32 NOT NULL,
  document json NOT NULL CHECK (
    json_typeof(document) = 'object' AND document->>'version' IS NOT NULL
    AND (document->>'version')::integer = version
  ),
  validated_revision bigint NOT NULL CHECK (validated_revision > 0),
  validated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  validated_by uuid,
  validation_report jsonb NOT NULL CHECK (jsonb_typeof(validation_report)='object'),
  PRIMARY KEY (context_id, version),
  FOREIGN KEY (context_id, base_version) REFERENCES policy_versions,
  CHECK ((base_version IS NULL) = (validated_by IS NULL)),
  CHECK (base_version < version),
  UNIQUE (context_id, version, config_digest)
);
CREATE UNIQUE INDEX policy_deployment_document ON policy_versions(context_id) WHERE base_version IS NULL;

CREATE TABLE policy_activations (
  context_id uuid NOT NULL,
  version integer NOT NULL,
  config_digest bb_bytes32 NOT NULL,
  previous_version integer,
  actor_id uuid,
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 500),
  activated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (context_id,version),
  FOREIGN KEY (context_id,version,config_digest) REFERENCES policy_versions(context_id,version,config_digest),
  FOREIGN KEY (context_id,previous_version) REFERENCES policy_activations,
  CHECK ((previous_version IS NULL) = (actor_id IS NULL)),
  CHECK (previous_version IS DISTINCT FROM version)
);
CREATE UNIQUE INDEX policy_first_activation ON policy_activations(context_id) WHERE previous_version IS NULL;
CREATE UNIQUE INDEX policy_activation_successor ON policy_activations(context_id,previous_version)
  WHERE previous_version IS NOT NULL;

-- The log and active pointer change together, serializing with durable admission and prepare.
CREATE FUNCTION apply_policy_activation() RETURNS trigger LANGUAGE plpgsql
SET search_path=publisher,pg_catalog,pg_temp AS $$
DECLARE
  current_state admission_counters%ROWTYPE;
  previous_doc json;
  next_doc json;
  cutoff timestamptz;
BEGIN
  SELECT * INTO STRICT current_state FROM admission_counters WHERE context_id=NEW.context_id FOR UPDATE;
  IF NEW.previous_version IS NULL THEN
    IF current_state.policy_version <> NEW.version OR current_state.config_digest <> NEW.config_digest
       OR NOT EXISTS (SELECT 1 FROM policy_versions WHERE context_id=NEW.context_id AND version=NEW.version AND base_version IS NULL) THEN
      RAISE EXCEPTION 'DEPLOYMENT_POLICY_MISMATCH';
    END IF;
  ELSE
    IF current_state.policy_version <> NEW.previous_version THEN RAISE EXCEPTION 'REVISION_CONFLICT'; END IF;
    SELECT document INTO STRICT previous_doc FROM policy_versions
      WHERE context_id=NEW.context_id AND version=NEW.previous_version;
    SELECT document INTO STRICT next_doc FROM policy_versions
      WHERE context_id=NEW.context_id AND version=NEW.version;
    cutoff := clock_timestamp();
    -- Accrue elapsed time under the outgoing rates. Shrinking a burst caps stored
    -- tokens; increasing it never grants free credit for time before activation.
    UPDATE producer_counters SET
      urgency_tokens=least((previous_doc->>'producerBurst')::numeric,(next_doc->>'producerBurst')::numeric,
        urgency_tokens+(previous_doc->>'producerRate')::numeric*greatest(0,extract(epoch FROM cutoff-refill_at))),
      refill_at=greatest(refill_at,cutoff),revision=revision+1 WHERE context_id=NEW.context_id;
    UPDATE admission_counters SET config_digest=NEW.config_digest,policy_version=NEW.version,revision=revision+1,
      urgency_tokens=least((previous_doc->>'globalBurst')::numeric,(next_doc->>'globalBurst')::numeric,
        urgency_tokens+(previous_doc->>'globalRate')::numeric*greatest(0,extract(epoch FROM cutoff-refill_at))),
      refill_at=greatest(refill_at,cutoff)
      WHERE context_id=NEW.context_id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER activate_policy AFTER INSERT ON policy_activations FOR EACH ROW EXECUTE FUNCTION apply_policy_activation();
GRANT SELECT ON policy_versions,policy_activations TO bb_publisher;

CREATE TABLE policy_commands (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  context_id uuid NOT NULL REFERENCES admission_counters(context_id),
  actor_id uuid NOT NULL, action text NOT NULL CHECK(action IN ('create','edit','validate','activate')),
  command_key uuid NOT NULL, request_digest bb_bytes32 NOT NULL, request_id text NOT NULL,
  version integer NOT NULL CHECK(version>0), body json NOT NULL,
  state text NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','SUCCEEDED','FAILED')),
  submitted_at timestamptz NOT NULL DEFAULT transaction_timestamp(), finished_at timestamptz,
  result jsonb, error_code text,
  UNIQUE(actor_id,action,command_key),
  CHECK((state='PENDING')=(finished_at IS NULL)),
  CHECK((state='SUCCEEDED')=(result IS NOT NULL)),
  CHECK((state='FAILED')=(error_code IS NOT NULL))
);
CREATE UNIQUE INDEX pending_policy_command ON policy_commands(context_id) WHERE state='PENDING';
CREATE TABLE policy_draft_revisions (
  context_id uuid NOT NULL REFERENCES admission_counters(context_id),
  version integer NOT NULL CHECK(version>0),
  revision bigint NOT NULL CHECK(revision>0),
  base_version integer NOT NULL,
  config_digest bb_bytes32 NOT NULL, document json NOT NULL,
  command_id uuid NOT NULL UNIQUE REFERENCES policy_commands,
  actor_id uuid NOT NULL,reason text NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY(context_id,version,revision),
  FOREIGN KEY(context_id,base_version) REFERENCES policy_versions,
  CHECK(base_version<version)
);

-- Policy content and revision history have insert-only runtime privileges.
-- Only the activation trigger updates the bound policy pointer.
ALTER FUNCTION apply_policy_activation() SECURITY DEFINER;
REVOKE ALL ON FUNCTION apply_policy_activation() FROM PUBLIC;
GRANT SELECT,INSERT ON policy_draft_revisions,policy_commands TO bb_publisher;
GRANT INSERT ON policy_versions,policy_activations TO bb_publisher;
GRANT UPDATE(state,result,error_code,finished_at) ON policy_commands TO bb_publisher;

CREATE VIEW policy_views WITH (security_invoker=true) AS
  SELECT v.context_id,v.version,v.base_version,v.config_digest,v.document,
    v.validated_revision + CASE WHEN a.version IS NOT NULL AND v.base_version IS NOT NULL THEN 1 ELSE 0 END
      + CASE WHEN successor.version IS NULL THEN 0 ELSE 1 END AS revision,
    CASE WHEN a.version IS NULL THEN 'VALIDATED' WHEN successor.version IS NULL THEN 'ACTIVE' ELSE 'RETIRED' END AS state,
    CASE WHEN v.base_version IS NOT NULL THEN v.validation_report END AS validation_report,
    a.activated_at,a.actor_id AS activated_by,a.reason
  FROM policy_versions v LEFT JOIN policy_activations a USING(context_id,version)
  LEFT JOIN policy_activations successor ON successor.context_id=a.context_id AND successor.previous_version=a.version
UNION ALL
  SELECT d.context_id,d.version,d.base_version,d.config_digest,d.document,d.revision,'DRAFT',
    NULL,NULL,NULL,d.reason
  FROM (SELECT DISTINCT ON(context_id,version) * FROM policy_draft_revisions
        ORDER BY context_id,version,revision DESC) d
  WHERE NOT EXISTS(SELECT 1 FROM policy_versions v WHERE v.context_id=d.context_id AND v.version=d.version);
GRANT SELECT ON policy_views TO bb_publisher;

ALTER TABLE policy_versions ADD COLUMN validation_command_id uuid UNIQUE REFERENCES policy_commands,
  ADD CHECK ((base_version IS NULL) = (validation_command_id IS NULL));
ALTER TABLE policy_activations ADD COLUMN activation_command_id uuid UNIQUE REFERENCES policy_commands,
  ADD CHECK ((previous_version IS NULL) = (activation_command_id IS NULL));

CREATE FUNCTION guard_policy_revision() RETURNS trigger LANGUAGE plpgsql
SET search_path=publisher,pg_catalog,pg_temp AS $$
DECLARE prior policy_draft_revisions%ROWTYPE;
BEGIN
  PERFORM 1 FROM admission_counters WHERE context_id=NEW.context_id FOR UPDATE;
  SELECT * INTO prior FROM policy_draft_revisions WHERE context_id=NEW.context_id AND version=NEW.version
    ORDER BY revision DESC LIMIT 1;
  IF TG_TABLE_NAME='policy_draft_revisions' THEN
    IF EXISTS(SELECT 1 FROM policy_versions WHERE context_id=NEW.context_id AND version=NEW.version)
      OR NEW.revision<>coalesce(prior.revision,0)+1 OR (prior.revision IS NOT NULL AND NEW.base_version<>prior.base_version) THEN
      RAISE EXCEPTION 'POLICY_IMMUTABLE';
    END IF;
  ELSIF NEW.base_version IS NOT NULL AND
    (prior.revision IS NULL OR NEW.validated_revision<>prior.revision+1 OR NEW.base_version<>prior.base_version
      OR NEW.document::jsonb<>prior.document::jsonb OR NEW.config_digest<>prior.config_digest) THEN
    RAISE EXCEPTION 'POLICY_VALIDATION_MISMATCH';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_draft BEFORE INSERT ON policy_draft_revisions FOR EACH ROW EXECUTE FUNCTION guard_policy_revision();
CREATE TRIGGER guard_validated BEFORE INSERT ON policy_versions FOR EACH ROW EXECUTE FUNCTION guard_policy_revision();

CREATE TABLE policy_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),context_id uuid NOT NULL REFERENCES contexts,
  actor_id uuid NOT NULL,slot smallint NOT NULL CHECK (slot BETWEEN 1 AND 4),
  page_size integer NOT NULL CHECK (page_size BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT transaction_timestamp()+interval '300 seconds',
  UNIQUE(context_id,actor_id,slot)
);
CREATE INDEX policy_snapshot_expiry ON policy_snapshots(expires_at);
CREATE TABLE policy_snapshot_rows (
  snapshot_id uuid NOT NULL REFERENCES policy_snapshots ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK(ordinal BETWEEN 1 AND 100001),
  version integer NOT NULL,revision bigint NOT NULL,state text NOT NULL,
  PRIMARY KEY(snapshot_id,ordinal)
);
GRANT SELECT,INSERT,DELETE ON policy_snapshots TO bb_publisher;
GRANT SELECT,INSERT ON policy_snapshot_rows TO bb_publisher;

CREATE INDEX policy_preview_window ON queue_items(context_id,accepted_at) WHERE state <> 'SETTLED';
