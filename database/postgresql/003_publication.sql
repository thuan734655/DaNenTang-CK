-- Lifecycle constraints shared by the importer, review UI and release worker.
BEGIN;
ALTER TABLE catalog.code ADD COLUMN label_id bigint NOT NULL;
ALTER TABLE catalog.code DROP CONSTRAINT code_pkey;
ALTER TABLE catalog.code ADD PRIMARY KEY(gtin,label_id,source_id);
ALTER TABLE catalog.code ADD FOREIGN KEY(product_id,label_id) REFERENCES catalog.label(product_id,label_id);
CREATE VIEW catalog.current_code AS
    SELECT DISTINCT c.gtin,l.product_id,p.market,l.label_id,l.state,l.verify_until
    FROM catalog.code c JOIN catalog.current_label l USING(label_id,product_id)
    JOIN catalog.product p USING(product_id);
CREATE FUNCTION meta.require_review(id bigint, target text, digest meta.digest256, role_name text, decision text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS(SELECT FROM meta.review r WHERE r.review_id=id AND r.subject=target
        AND r.subject_sha256=digest AND r.capacity=role_name AND r.verdict=decision)
        THEN RAISE EXCEPTION 'review_mismatch: %',target; END IF;
END $$;
CREATE FUNCTION meta.append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'immutable_snapshot: %',TG_TABLE_NAME; END $$;
DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['meta.import_batch','meta.source_row','meta.source','meta.review',
        'catalog.product','catalog.code','catalog.label','catalog.section','catalog.field','catalog.field_evidence',
        'catalog.publication','catalog.entity','catalog.alias','catalog.entity_relation','kb.item','kb.link',
        'kb.citation','kb.sample_match','kb.approval','kb.explanation','kb.explanation_citation',
        'kb.explanation_review','kb.context_chunk','kb.release','kb.release_item','kb.release_explanation',
        'kb.release_withdrawal','sync.change','sync.resolution'] LOOP
        EXECUTE format('CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION meta.append_only()',t);
    END LOOP;
END $$;
-- A published snapshot includes its codes, sections, fields and evidence.
CREATE FUNCTION catalog.open_label_only() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target bigint;
BEGIN
    CASE TG_TABLE_NAME
        WHEN 'code','section' THEN target:=NEW.label_id;
        WHEN 'field' THEN SELECT label_id INTO STRICT target FROM catalog.section WHERE section_id=NEW.section_id;
        WHEN 'field_evidence' THEN SELECT s.label_id INTO STRICT target FROM catalog.field f
            JOIN catalog.section s USING(section_id) WHERE f.field_id=NEW.field_id;
    END CASE;
    PERFORM FROM catalog.label WHERE label_id=target FOR UPDATE;
    IF EXISTS(SELECT FROM catalog.publication WHERE label_id=target) THEN RAISE EXCEPTION 'label_closed'; END IF;
    RETURN NEW;
END $$;
DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['code','section','field','field_evidence'] LOOP
        EXECUTE format('CREATE TRIGGER open_only BEFORE INSERT ON catalog.%I FOR EACH ROW EXECUTE FUNCTION catalog.open_label_only()',t);
    END LOOP;
END $$;
-- Server-local review fingerprint; not the interchange format for signed packages.
CREATE FUNCTION catalog.label_digest(id bigint) RETURNS meta.digest256 LANGUAGE sql STABLE AS $$
    SELECT encode(sha256(convert_to(jsonb_build_array(to_jsonb(l)-'search_vector',
        (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.gtin,c.source_id) FROM catalog.code c WHERE c.label_id=id),
        (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.section_id) FROM catalog.section s WHERE s.label_id=id),
        (SELECT jsonb_agg(to_jsonb(f) ORDER BY f.field_id) FROM catalog.field f JOIN catalog.section s USING(section_id) WHERE s.label_id=id),
        (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.field_id,e.source_id,e.locator) FROM catalog.field_evidence e
           JOIN catalog.field f USING(field_id) JOIN catalog.section s USING(section_id) WHERE s.label_id=id))::text,'UTF8')),'hex')
    FROM catalog.label l WHERE l.label_id=id
$$;
CREATE FUNCTION catalog.guard_publication() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM FROM catalog.product WHERE product_id=NEW.product_id FOR UPDATE;
    PERFORM FROM catalog.label WHERE label_id=NEW.label_id FOR UPDATE;
    PERFORM meta.require_review(NEW.review_id,'label/'||NEW.label_id,catalog.label_digest(NEW.label_id),'catalog',
        CASE WHEN NEW.state='withdrawn' THEN 'withdraw' ELSE 'approve' END);
    IF NEW.state='published' AND (
        NOT EXISTS(SELECT FROM catalog.field f JOIN catalog.section s USING(section_id) WHERE s.label_id=NEW.label_id)
        OR EXISTS(SELECT FROM catalog.field f JOIN catalog.section s USING(section_id) WHERE s.label_id=NEW.label_id
          AND f.status IN ('catalog_verified','label_verified','reconciled')
          AND NOT EXISTS(SELECT FROM catalog.field_evidence e WHERE e.field_id=f.field_id)))
        THEN RAISE EXCEPTION 'missing_label_evidence'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER validate_publication BEFORE INSERT ON catalog.publication
    FOR EACH ROW EXECUTE FUNCTION catalog.guard_publication();

CREATE FUNCTION kb.review_digest(id bigint) RETURNS meta.digest256 LANGUAGE sql STABLE AS $$
    SELECT encode(sha256(convert_to(jsonb_build_array(to_jsonb(i)-'search_vector',
      (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.source_id,c.locator) FROM kb.citation c WHERE c.item_id=id),
      (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.relation,l.target_id) FROM kb.link l WHERE l.item_id=id))::text,'UTF8')),'hex')
    FROM kb.item i WHERE i.item_id=id
$$;
CREATE FUNCTION kb.guard_approval() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target kb.item; required_role text;
BEGIN
    SELECT * INTO STRICT target FROM kb.item WHERE item_id=NEW.item_id FOR UPDATE;
    required_role:=CASE WHEN target.kind='rule' THEN 'clinical' ELSE 'editor' END;
    PERFORM meta.require_review(NEW.review_id,'item/'||NEW.item_id,kb.review_digest(NEW.item_id),required_role,'approve');
    IF target.kind='rule' AND NOT (target.body ?& ARRAY['rule_type','metric','population','required_inputs','effect_level','source_ids'])
        THEN RAISE EXCEPTION 'rule_contract_incomplete'; END IF;
    IF NOT EXISTS(SELECT FROM kb.citation WHERE item_id=NEW.item_id) THEN RAISE EXCEPTION 'missing_item_citation'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER validate_approval BEFORE INSERT ON kb.approval FOR EACH ROW EXECUTE FUNCTION kb.guard_approval();
CREATE TABLE kb.item_withdrawal (
    item_id bigint PRIMARY KEY REFERENCES kb.item, review_id bigint NOT NULL REFERENCES meta.review,
    withdrawn_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON kb.item_withdrawal FOR EACH ROW EXECUTE FUNCTION meta.append_only();
CREATE FUNCTION kb.guard_item_withdrawal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target kb.item;
BEGIN
    SELECT * INTO STRICT target FROM kb.item WHERE item_id=NEW.item_id FOR UPDATE;
    PERFORM meta.require_review(NEW.review_id,'item/'||NEW.item_id,kb.review_digest(NEW.item_id),
        CASE WHEN target.kind='rule' THEN 'clinical' ELSE 'editor' END,'withdraw');
    RETURN NEW;
END $$;
CREATE TRIGGER validate_item_withdrawal BEFORE INSERT ON kb.item_withdrawal FOR EACH ROW EXECUTE FUNCTION kb.guard_item_withdrawal();
CREATE VIEW kb.current_item AS
    SELECT i.* FROM kb.item i JOIN (
       SELECT DISTINCT ON (v.kind,v.external_id) a.item_id
       FROM kb.item v JOIN kb.approval a USING(item_id)
       ORDER BY v.kind,v.external_id,a.review_id DESC
    ) head USING(item_id) WHERE NOT EXISTS(SELECT FROM kb.item_withdrawal w WHERE w.item_id=i.item_id);
CREATE OR REPLACE VIEW kb.current_release AS SELECT r.* FROM kb.release r
    WHERE effective_at<=now() AND NOT EXISTS(SELECT FROM kb.release_withdrawal w WHERE w.release_no=r.release_no)
    AND NOT EXISTS(SELECT FROM kb.release_item m JOIN kb.item_withdrawal w USING(item_id) WHERE m.release_no=r.release_no)
    ORDER BY release_no DESC LIMIT 1;
CREATE FUNCTION kb.close_references() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM FROM kb.item WHERE item_id=NEW.item_id FOR UPDATE;
    IF EXISTS(SELECT FROM kb.approval WHERE item_id=NEW.item_id) THEN RAISE EXCEPTION 'item_closed'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER before_citation BEFORE INSERT ON kb.citation FOR EACH ROW EXECUTE FUNCTION kb.close_references();
CREATE TRIGGER before_link BEFORE INSERT ON kb.link FOR EACH ROW EXECUTE FUNCTION kb.close_references();
CREATE FUNCTION kb.guard_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF ROW(NEW.job_id,NEW.input_hash,NEW.rule_id,NEW.rule_kind,NEW.host_alias,NEW.model,NEW.prompt_version)
        IS DISTINCT FROM ROW(OLD.job_id,OLD.input_hash,OLD.rule_id,OLD.rule_kind,OLD.host_alias,OLD.model,OLD.prompt_version)
        THEN RAISE EXCEPTION 'immutable_job_inputs'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER stable_job BEFORE UPDATE ON kb.job FOR EACH ROW EXECUTE FUNCTION kb.guard_job();
CREATE FUNCTION kb.guard_context() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM FROM kb.job WHERE job_id=NEW.job_id FOR UPDATE;
    IF EXISTS(SELECT FROM kb.explanation WHERE job_id=NEW.job_id)
        OR NOT EXISTS(SELECT FROM kb.current_item WHERE item_id=NEW.chunk_id)
        THEN RAISE EXCEPTION 'invalid_job_context'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER checked_context BEFORE INSERT ON kb.context_chunk FOR EACH ROW EXECUTE FUNCTION kb.guard_context();
CREATE FUNCTION kb.explanation_digest(id bigint) RETURNS meta.digest256 LANGUAGE sql STABLE AS $$
    SELECT encode(sha256(convert_to(jsonb_build_array(to_jsonb(e), j.input_hash,
       (SELECT jsonb_agg(c.chunk_id ORDER BY c.chunk_id) FROM kb.explanation_citation c WHERE c.job_id=id))::text,'UTF8')),'hex')
    FROM kb.explanation e JOIN kb.job j USING(job_id) WHERE e.job_id=id
$$;
CREATE FUNCTION kb.guard_explanation_review() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE digest meta.digest256;
BEGIN
    PERFORM FROM kb.explanation WHERE job_id=NEW.job_id FOR UPDATE;
    digest:=kb.explanation_digest(NEW.job_id);
    PERFORM meta.require_review(NEW.review_id,'explanation/'||NEW.job_id,digest,'editor','approve');
    IF NOT EXISTS(SELECT FROM kb.explanation_citation WHERE job_id=NEW.job_id)
        THEN RAISE EXCEPTION 'missing_explanation_citation'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER validate_explanation BEFORE INSERT ON kb.explanation_review FOR EACH ROW EXECUTE FUNCTION kb.guard_explanation_review();
CREATE FUNCTION kb.guard_explanation_citation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM FROM kb.explanation WHERE job_id=NEW.job_id FOR UPDATE;
    IF EXISTS(SELECT FROM kb.explanation_review WHERE job_id=NEW.job_id) THEN RAISE EXCEPTION 'explanation_closed'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER before_explanation_citation BEFORE INSERT ON kb.explanation_citation
    FOR EACH ROW EXECUTE FUNCTION kb.guard_explanation_citation();

-- Only complete sets can commit. The signed manifest enumerates sorted internal
-- item/job identifiers as JSON numbers, with portable logical versions in entries.
CREATE FUNCTION kb.check_release() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r kb.release; items jsonb; explanations jsonb; entries jsonb;
BEGIN
    SELECT * INTO STRICT r FROM kb.release WHERE release_no=NEW.release_no;
    PERFORM meta.require_review(r.review_id,'release/'||r.release_no,r.sha256,'publisher','approve');
    IF r.manifest->'release_no' IS DISTINCT FROM to_jsonb(r.release_no)
        OR r.manifest->'schema_version' IS DISTINCT FROM to_jsonb(r.schema_version)
        OR r.manifest->>'payload_sha256' IS DISTINCT FROM r.sha256::text
        OR r.manifest->>'key_id' IS DISTINCT FROM r.key_id
        OR (r.manifest->>'effective_at')::timestamptz IS DISTINCT FROM r.effective_at
        OR jsonb_typeof(r.manifest->'entries') IS DISTINCT FROM 'array'
        THEN RAISE EXCEPTION 'release_header_mismatch'; END IF;
    IF EXISTS(SELECT FROM kb.release_item m JOIN kb.item_withdrawal w USING(item_id) WHERE m.release_no=r.release_no)
        THEN RAISE EXCEPTION 'withdrawn_item'; END IF;
    SELECT jsonb_agg(item_id ORDER BY item_id) INTO items FROM kb.release_item WHERE release_no=r.release_no;
    SELECT coalesce(jsonb_agg(job_id ORDER BY job_id),'[]') INTO explanations FROM kb.release_explanation WHERE release_no=r.release_no;
    IF items IS NULL OR items IS DISTINCT FROM r.manifest->'item_ids' OR explanations IS DISTINCT FROM r.manifest->'explanation_ids'
        THEN RAISE EXCEPTION 'release_manifest_mismatch'; END IF;
    IF EXISTS(SELECT FROM kb.release_item m JOIN kb.item i USING(item_id)
        WHERE m.release_no=r.release_no GROUP BY i.kind,i.external_id HAVING count(*)>1)
        THEN RAISE EXCEPTION 'release_ambiguous_version'; END IF;
    SELECT jsonb_agg(jsonb_build_object('kind',v.kind,'id',v.logical_id,'version',v.version,'hash',v.hash))
        INTO entries FROM (
        SELECT i.kind, i.external_id AS logical_id, i.version, i.sha256 AS hash
        FROM kb.release_item x JOIN kb.item i USING(item_id) WHERE x.release_no=r.release_no
        UNION ALL
        SELECT 'explanation',x.job_id::text,'1',e.content_hash
        FROM kb.release_explanation x JOIN kb.explanation e USING(job_id) WHERE x.release_no=r.release_no
    ) v;
    IF jsonb_array_length(entries)<>jsonb_array_length(r.manifest->'entries')
        OR NOT ((r.manifest->'entries') @> entries AND entries @> (r.manifest->'entries'))
        THEN RAISE EXCEPTION 'release_entries_mismatch'; END IF;
    IF EXISTS(SELECT FROM kb.release_explanation x JOIN kb.job j USING(job_id)
        WHERE x.release_no=r.release_no AND (NOT (items @> to_jsonb(j.rule_id))
          OR EXISTS(SELECT FROM kb.explanation_citation c WHERE c.job_id=j.job_id AND NOT (items @> to_jsonb(c.chunk_id)))))
        OR EXISTS(SELECT FROM kb.release_item x JOIN kb.link lk USING(item_id)
            WHERE x.release_no=r.release_no AND lk.relation='requires' AND NOT (items @> to_jsonb(lk.target_id)))
        THEN RAISE EXCEPTION 'release_missing_dependency'; END IF;
    RETURN NULL;
END $$;
DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['release','release_item','release_explanation'] LOOP
        EXECUTE format('CREATE CONSTRAINT TRIGGER complete_set AFTER INSERT ON kb.%I DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kb.check_release()',t);
    END LOOP;
END $$;
CREATE FUNCTION kb.guard_withdraw() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM meta.require_review(NEW.review_id,'release/'||NEW.release_no,
        (SELECT sha256 FROM kb.release WHERE release_no=NEW.release_no),'publisher','withdraw');
    RETURN NEW;
END $$;
CREATE TRIGGER validate_withdraw BEFORE INSERT ON kb.release_withdrawal FOR EACH ROW EXECUTE FUNCTION kb.guard_withdraw();
CREATE FUNCTION kb.guard_sample_match() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE sample kb.item;
BEGIN
    SELECT * INTO STRICT sample FROM kb.item WHERE item_id=NEW.item_id;
    IF NEW.kind='gi_reviewed' AND sample.body->>'eligibility' IS DISTINCT FROM 'candidate_requires_food_match'
        THEN RAISE EXCEPTION 'ineligible_gi_sample'; END IF;
    IF NOT (NEW.details ?& ARRAY['food_match','preparation','basis','population','limitations'])
        THEN RAISE EXCEPTION 'incomplete_match'; END IF;
    PERFORM meta.require_review(NEW.review_id,'match/'||NEW.label_id||'/'||NEW.item_id,
        encode(sha256(convert_to(jsonb_build_array(NEW.evidence_id,NEW.locator,NEW.details)::text,'UTF8')),'hex'),
        'clinical','approve');
    RETURN NEW;
END $$;
CREATE TRIGGER validate_sample BEFORE INSERT ON kb.sample_match FOR EACH ROW EXECUTE FUNCTION kb.guard_sample_match();

INSERT INTO meta.migration(version) VALUES (3);
COMMIT;
