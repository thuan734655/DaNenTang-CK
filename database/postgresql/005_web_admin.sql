-- Persistence shared by the internal Web Admin and its FastAPI module.
BEGIN;

CREATE SCHEMA admin;
REVOKE ALL ON SCHEMA admin FROM PUBLIC;

CREATE TABLE admin.audit_event (
    event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id uuid NOT NULL,
    actor_issuer text NOT NULL CHECK (length(actor_issuer) BETWEEN 1 AND 512),
    actor_subject text NOT NULL CHECK (length(actor_subject) BETWEEN 1 AND 255),
    action text NOT NULL CHECK (action ~ '^[a-z][a-z0-9_]+[.][a-z][a-z0-9_]+$'),
    resource_type text NOT NULL CHECK (resource_type IN (
        'product','label','dataset','source','knowledge_item','release','rag_job',
        'user','device','role','audit'
    )),
    resource_id text NOT NULL CHECK (length(resource_id) BETWEEN 1 AND 255),
    outcome text NOT NULL CHECK (outcome IN ('accepted','succeeded','denied','failed')),
    reason_code text NOT NULL CHECK (reason_code ~ '^[a-z][a-z0-9_]*$'),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX audit_resource ON admin.audit_event(resource_type,resource_id,event_id DESC);
CREATE INDEX audit_actor ON admin.audit_event(actor_issuer,actor_subject,event_id DESC);
CREATE INDEX audit_request ON admin.audit_event(request_id,event_id);
CREATE TRIGGER immutable_audit BEFORE UPDATE OR DELETE ON admin.audit_event
    FOR EACH ROW EXECUTE FUNCTION meta.append_only();

CREATE TABLE admin.dataset_upload (
    upload_id uuid PRIMARY KEY,
    dataset_key text NOT NULL CHECK (dataset_key ~ '^[a-z0-9][a-z0-9_-]*$'),
    adapter_version text NOT NULL,
    sha256 meta.digest256 NOT NULL,
    object_key text NOT NULL,
    object_bytes bigint NOT NULL CHECK (object_bytes > 0),
    actor_issuer text NOT NULL,
    actor_subject text NOT NULL,
    state text NOT NULL DEFAULT 'uploaded' CHECK (state IN (
        'uploaded','validating','invalid','validated','imported'
    )),
    report meta.object NOT NULL DEFAULT '{}',
    batch_id bigint REFERENCES meta.import_batch,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((state = 'imported') = (batch_id IS NOT NULL))
);
CREATE INDEX dataset_upload_state ON admin.dataset_upload(state,created_at);
CREATE INDEX dataset_upload_history ON admin.dataset_upload(dataset_key,created_at DESC);

CREATE FUNCTION admin.guard_dataset_upload() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP='INSERT' THEN
        IF NEW.state<>'uploaded' THEN RAISE EXCEPTION 'invalid_upload_transition'; END IF;
        RETURN NEW;
    END IF;
    IF ROW(NEW.upload_id,NEW.dataset_key,NEW.adapter_version,NEW.sha256,NEW.object_key,
           NEW.object_bytes,NEW.actor_issuer,NEW.actor_subject,NEW.created_at)
        IS DISTINCT FROM ROW(OLD.upload_id,OLD.dataset_key,OLD.adapter_version,OLD.sha256,OLD.object_key,
           OLD.object_bytes,OLD.actor_issuer,OLD.actor_subject,OLD.created_at)
        THEN RAISE EXCEPTION 'immutable_upload_identity'; END IF;
    IF NOT ((OLD.state='uploaded' AND NEW.state='validating')
         OR (OLD.state='validating' AND NEW.state IN ('uploaded','invalid','validated'))
         OR (OLD.state='validated' AND NEW.state='imported'))
        THEN RAISE EXCEPTION 'invalid_upload_transition'; END IF;
    IF NEW.state='imported' AND NOT EXISTS(
        SELECT FROM meta.import_batch WHERE batch_id=NEW.batch_id AND dataset=NEW.dataset_key)
        THEN RAISE EXCEPTION 'mismatched_import_batch'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER guard_dataset_upload BEFORE INSERT OR UPDATE ON admin.dataset_upload
    FOR EACH ROW EXECUTE FUNCTION admin.guard_dataset_upload();

-- Discard is a terminal action for an unpublished snapshot. An active product
-- is removed from public lookup by the normal catalog.publication withdrawal.
CREATE TABLE catalog.discarded_label (
    label_id bigint PRIMARY KEY REFERENCES catalog.label,
    audit_event_id bigint NOT NULL UNIQUE REFERENCES admin.audit_event,
    discarded_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER immutable_discard BEFORE UPDATE OR DELETE ON catalog.discarded_label
    FOR EACH ROW EXECUTE FUNCTION meta.append_only();

CREATE FUNCTION catalog.guard_discard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM FROM catalog.label WHERE label_id=NEW.label_id FOR UPDATE;
    IF EXISTS(SELECT FROM catalog.publication WHERE label_id=NEW.label_id) THEN
        RAISE EXCEPTION 'label_already_published';
    END IF;
    IF NOT EXISTS(SELECT FROM admin.audit_event WHERE event_id=NEW.audit_event_id
        AND action='catalog.discard_label' AND resource_type='label'
        AND resource_id=NEW.label_id::text AND outcome='succeeded')
    THEN RAISE EXCEPTION 'invalid_discard_audit'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER guard_discard BEFORE INSERT ON catalog.discarded_label
    FOR EACH ROW EXECUTE FUNCTION catalog.guard_discard();

CREATE FUNCTION catalog.require_active_draft(id bigint) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    PERFORM FROM catalog.label WHERE label_id=id FOR UPDATE;
    IF EXISTS(SELECT FROM catalog.discarded_label WHERE label_id=id) THEN
        RAISE EXCEPTION 'label_discarded';
    END IF;
END $$;

CREATE OR REPLACE FUNCTION catalog.open_label_only() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target bigint;
BEGIN
    CASE TG_TABLE_NAME
        WHEN 'code','section' THEN target:=NEW.label_id;
        WHEN 'field' THEN SELECT label_id INTO STRICT target FROM catalog.section WHERE section_id=NEW.section_id;
        WHEN 'field_evidence' THEN SELECT s.label_id INTO STRICT target FROM catalog.field f
            JOIN catalog.section s USING(section_id) WHERE f.field_id=NEW.field_id;
    END CASE;
    PERFORM catalog.require_active_draft(target);
    IF EXISTS(SELECT FROM catalog.publication WHERE label_id=target) THEN
        RAISE EXCEPTION 'label_closed';
    END IF;
    RETURN NEW;
END $$;

CREATE FUNCTION catalog.guard_discarded_publication() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    -- Same lock order as catalog.guard_publication.
    PERFORM FROM catalog.product WHERE product_id=NEW.product_id FOR UPDATE;
    PERFORM catalog.require_active_draft(NEW.label_id);
    RETURN NEW;
END $$;
CREATE TRIGGER check_discarded_publication BEFORE INSERT ON catalog.publication
    FOR EACH ROW EXECUTE FUNCTION catalog.guard_discarded_publication();

-- Deliberate metadata boundary for support. Never grant the Web Admin SQL role
-- SELECT on the underlying sync tables; this function is for a dedicated role.
CREATE FUNCTION admin.device_summary(identity_issuer text, identity_subject text)
RETURNS TABLE(account_id uuid, device_id uuid, state text, added_at timestamptz, revoked_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
    SELECT a.account_id,d.device_id,d.state,d.added_at,d.revoked_at
    FROM sync.account a LEFT JOIN sync.device d USING(account_id)
    WHERE a.issuer=identity_issuer AND a.subject=identity_subject
    ORDER BY d.added_at DESC, d.device_id
$$;
REVOKE ALL ON FUNCTION admin.device_summary(text,text) FROM PUBLIC;

INSERT INTO meta.migration(version) VALUES (5);
COMMIT;
