-- NutriGuard AI v1. Apply once, in filename order, to an empty application DB.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
CREATE SCHEMA meta;
CREATE SCHEMA catalog;
CREATE SCHEMA kb;
CREATE TABLE meta.migration (
    version integer PRIMARY KEY, installed_at timestamptz NOT NULL DEFAULT now()
);
CREATE DOMAIN meta.digest256 AS text CHECK (VALUE ~ '^[0-9a-f]{64}$');
CREATE DOMAIN meta.amount AS numeric CHECK (VALUE >= 0 AND VALUE < 'Infinity'::numeric);
CREATE DOMAIN meta.object AS jsonb CHECK (jsonb_typeof(VALUE) = 'object');

-- One immutable import per snapshot. The natural row key is scoped to a file.
CREATE TABLE meta.import_batch (
    batch_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    dataset text NOT NULL, manifest_hash meta.digest256 NOT NULL,
    imported_at timestamptz NOT NULL DEFAULT now(), UNIQUE(dataset, manifest_hash)
);
CREATE TABLE meta.source_row (
    row_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    batch_id bigint NOT NULL REFERENCES meta.import_batch, path text NOT NULL,
    source_key text NOT NULL, body meta.object NOT NULL,
    UNIQUE(batch_id, path, source_key)
);
CREATE TABLE meta.source (
    source_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    namespace text NOT NULL, external_id text NOT NULL, version text NOT NULL,
    row_id bigint REFERENCES meta.source_row, title text NOT NULL, issuer text NOT NULL,
    uri text NOT NULL, sha256 meta.digest256, checked_on date NOT NULL,
    rights_note text NOT NULL, attributes meta.object NOT NULL DEFAULT '{}',
    UNIQUE(namespace,external_id,version)
);
CREATE TABLE meta.review (
    review_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    actor text NOT NULL, capacity text NOT NULL CHECK (capacity IN ('catalog','editor','clinical','publisher')),
    verdict text NOT NULL CHECK (verdict IN ('approve','reject','withdraw')),
    subject text NOT NULL, subject_sha256 meta.digest256 NOT NULL,
    reviewed_at timestamptz NOT NULL DEFAULT now(), reason text NOT NULL,
    UNIQUE(subject,subject_sha256,review_id)
);

-- GTIN canonicalized by the scanner (including UPC-E expansion) before this check.
CREATE FUNCTION catalog.valid_gtin14(code text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT CASE WHEN code ~ '^[0-9]{14}$' THEN
        (SELECT sum(substr(code, n, 1)::int * CASE WHEN n % 2 = 1 THEN 3 ELSE 1 END)
         FROM generate_series(1,14) AS n) % 10 = 0 ELSE false END
$$;
CREATE DOMAIN catalog.gtin14 AS text CHECK (catalog.valid_gtin14(VALUE));
CREATE TABLE catalog.product (
    product_id text PRIMARY KEY, market text NOT NULL CHECK (market ~ '^[A-Z]{2}$'),
    UNIQUE(product_id,market)
);
CREATE TABLE catalog.code (
    product_id text NOT NULL REFERENCES catalog.product, gtin catalog.gtin14 NOT NULL,
    raw_code text NOT NULL, symbology text NOT NULL, source_id bigint NOT NULL REFERENCES meta.source,
    PRIMARY KEY(gtin,product_id,source_id)
);
CREATE TABLE catalog.label (
    label_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    product_id text NOT NULL REFERENCES catalog.product, revision integer NOT NULL CHECK(revision > 0),
    manufacturer_revision text, brand text NOT NULL, name text NOT NULL, variant text NOT NULL,
    pack_text text NOT NULL, net_amount meta.amount CHECK(net_amount > 0), net_unit text,
    search_text text NOT NULL CHECK(length(search_text)>0),
    search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple', search_text)) STORED,
    origin_row bigint REFERENCES meta.source_row, details meta.object NOT NULL DEFAULT '{}',
    UNIQUE(product_id,revision), UNIQUE(product_id,label_id),
    CHECK((net_amount IS NULL) = (net_unit IS NULL))
);
CREATE INDEX label_search_words ON catalog.label USING gin(search_vector);
CREATE INDEX label_search_typo ON catalog.label USING gin(search_text public.gin_trgm_ops);
CREATE INDEX label_search_prefix ON catalog.label(search_text text_pattern_ops);
CREATE TABLE catalog.section (
    section_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    label_id bigint NOT NULL REFERENCES catalog.label, kind text NOT NULL,
    coverage text NOT NULL CHECK(coverage IN ('full','partial','unobserved')),
    UNIQUE(label_id,kind)
);
CREATE TABLE catalog.entity (
    entity_id text PRIMARY KEY, kind text NOT NULL, display_name text NOT NULL,
    ins_code text, e_code text, source_id bigint NOT NULL REFERENCES meta.source,
    details meta.object NOT NULL DEFAULT '{}'
);
CREATE TABLE catalog.alias (
    entity_id text NOT NULL REFERENCES catalog.entity, term text NOT NULL, lang text NOT NULL,
    source_id bigint NOT NULL REFERENCES meta.source, matching meta.object NOT NULL DEFAULT '{}',
    PRIMARY KEY(entity_id,lang,term,source_id)
);
CREATE INDEX alias_lookup ON catalog.alias(lang,term);
CREATE TABLE catalog.entity_relation (
    from_entity text NOT NULL REFERENCES catalog.entity, relation text NOT NULL,
    to_entity text NOT NULL REFERENCES catalog.entity, source_id bigint NOT NULL REFERENCES meta.source,
    locator text NOT NULL, PRIMARY KEY(from_entity,relation,to_entity,source_id)
);
CREATE TABLE catalog.field (
    field_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    section_id bigint NOT NULL REFERENCES catalog.section, field_key text NOT NULL,
    occurrence integer NOT NULL DEFAULT 1 CHECK(occurrence>0),
    kind text NOT NULL CHECK(kind IN ('nutrient','allergen','ingredient','additive','other')),
    entity_id text REFERENCES catalog.entity, raw_text text, amount meta.amount, unit text,
    basis_amount meta.amount CHECK(basis_amount>0), basis_unit text,
    observation text CHECK(observation IN ('contains','may_contain','no_label_evidence')),
    status text NOT NULL CHECK(status IN ('catalog_verified','label_verified','reconciled','unverified','conflict','missing')),
    UNIQUE(section_id,field_key,occurrence),
    CHECK((basis_amount IS NULL)=(basis_unit IS NULL)),
    CHECK(amount IS NULL OR (kind='nutrient' AND unit IS NOT NULL AND basis_amount IS NOT NULL)),
    CHECK(kind<>'nutrient' OR status NOT IN ('catalog_verified','label_verified','reconciled') OR amount IS NOT NULL),
    CHECK(status<>'missing' OR amount IS NULL),
    CHECK(observation IS NULL OR kind='allergen')
);
CREATE TABLE catalog.field_evidence (
    field_id bigint NOT NULL REFERENCES catalog.field, source_id bigint NOT NULL REFERENCES meta.source,
    locator text NOT NULL, details meta.object NOT NULL DEFAULT '{}',
    PRIMARY KEY(field_id,source_id,locator)
);
-- Append versions and review decisions. Exactly one visible version per SKU.
CREATE TABLE catalog.publication (
    publication_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    product_id text NOT NULL, label_id bigint NOT NULL,
    state text NOT NULL CHECK(state IN ('published','needs_verification','withdrawn')),
    review_id bigint NOT NULL REFERENCES meta.review, changed_at timestamptz NOT NULL DEFAULT now(),
    verify_until timestamptz NOT NULL, FOREIGN KEY(product_id,label_id) REFERENCES catalog.label(product_id,label_id)
);
CREATE INDEX publication_latest ON catalog.publication(product_id,publication_id DESC);
CREATE VIEW catalog.current_label AS
    SELECT l.*, p.state, p.verify_until, p.publication_id FROM
      (SELECT DISTINCT ON(product_id) * FROM catalog.publication ORDER BY product_id,publication_id DESC) p
      JOIN catalog.label l USING(product_id,label_id) WHERE p.state <> 'withdrawn';

-- facts, chunks, rules, dictionaries and study rows retain stable IDs and versions.
-- body preserves qualifiers, source statuses, units, population and original values.
CREATE TABLE kb.item (
    item_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind text NOT NULL CHECK(kind IN ('fact','chunk','rule','condition','assessment_path','comorbidity',
        'concept','unsafe_equivalence','allergen_dictionary','policy','purine','gi_raw','gi_reviewed','review_decision','study')),
    external_id text NOT NULL, version text NOT NULL, topic text NOT NULL, language text NOT NULL,
    body meta.object NOT NULL, origin_row bigint REFERENCES meta.source_row, sha256 meta.digest256 NOT NULL,
    normalized_text text NOT NULL DEFAULT '',
    search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple',normalized_text)) STORED,
    UNIQUE(kind,external_id,version), UNIQUE(item_id,kind), UNIQUE(item_id,sha256),
    CHECK(kind<>'chunk' OR (length(normalized_text)>0 AND body ? 'text')),
    CHECK(kind<>'fact' OR body @> '{"automated_personal_limit":false}')
);
CREATE INDEX item_fts ON kb.item USING gin(search_vector) WHERE kind='chunk';
CREATE INDEX item_scope ON kb.item(kind,topic,language);
CREATE TABLE kb.citation (
    item_id bigint NOT NULL REFERENCES kb.item, source_id bigint NOT NULL REFERENCES meta.source,
    locator text NOT NULL CHECK(length(locator)>0), PRIMARY KEY(item_id,source_id,locator)
);
CREATE TABLE kb.link (
    item_id bigint NOT NULL REFERENCES kb.item, relation text NOT NULL,
    target_id bigint NOT NULL REFERENCES kb.item,
    PRIMARY KEY(item_id,relation,target_id), CHECK(item_id<>target_id)
);
CREATE INDEX link_reverse ON kb.link(target_id);
-- Reviewed evidence that a specific label matches a specific research sample.
CREATE TABLE kb.sample_match (
    label_id bigint NOT NULL REFERENCES catalog.label, item_id bigint NOT NULL,
    kind text NOT NULL CHECK(kind IN ('purine','gi_reviewed')),
    evidence_id bigint NOT NULL REFERENCES meta.source, locator text NOT NULL,
    review_id bigint NOT NULL REFERENCES meta.review, details meta.object NOT NULL,
    FOREIGN KEY(item_id,kind) REFERENCES kb.item(item_id,kind), PRIMARY KEY(label_id,item_id,review_id)
);
CREATE TABLE kb.approval (
    item_id bigint NOT NULL, sha256 meta.digest256 NOT NULL, review_id bigint NOT NULL REFERENCES meta.review,
    PRIMARY KEY(item_id,review_id), FOREIGN KEY(item_id,sha256) REFERENCES kb.item(item_id,sha256)
);
CREATE TABLE kb.job (
    job_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, input_hash meta.digest256 NOT NULL UNIQUE,
    rule_id bigint NOT NULL, rule_kind text NOT NULL DEFAULT 'rule' CHECK(rule_kind='rule'),
    host_alias text NOT NULL, model text NOT NULL, prompt_version text NOT NULL,
    state text NOT NULL CHECK(state IN ('queued','running','review','failed','rejected','approved')),
    attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0), lease_until timestamptz, lease_token uuid,
    error_code text, queued_at timestamptz NOT NULL DEFAULT now(),
    CHECK((state='running')=(lease_until IS NOT NULL) AND (lease_until IS NULL)=(lease_token IS NULL)),
    FOREIGN KEY(rule_id,rule_kind) REFERENCES kb.item(item_id,kind), UNIQUE(job_id,rule_id)
);
CREATE INDEX job_claim ON kb.job(state,lease_until,queued_at);
CREATE TABLE kb.context_chunk (
    job_id bigint NOT NULL REFERENCES kb.job, chunk_id bigint NOT NULL,
    kind text NOT NULL DEFAULT 'chunk' CHECK(kind='chunk'),
    rank_no integer NOT NULL CHECK(rank_no>0), PRIMARY KEY(job_id,chunk_id), UNIQUE(job_id,rank_no),
    FOREIGN KEY(chunk_id,kind) REFERENCES kb.item(item_id,kind)
);
CREATE TABLE kb.explanation (
    job_id bigint PRIMARY KEY REFERENCES kb.job, content text NOT NULL CHECK(length(content)>0),
    content_hash meta.digest256 NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE kb.explanation_citation (
    job_id bigint NOT NULL REFERENCES kb.explanation, chunk_id bigint NOT NULL,
    PRIMARY KEY(job_id,chunk_id), FOREIGN KEY(job_id,chunk_id) REFERENCES kb.context_chunk
);
CREATE TABLE kb.explanation_review (
    job_id bigint NOT NULL REFERENCES kb.explanation, review_id bigint NOT NULL REFERENCES meta.review,
    PRIMARY KEY(job_id,review_id)
);
CREATE TABLE kb.release (
    release_no bigint PRIMARY KEY CHECK(release_no>0), schema_version integer NOT NULL CHECK(schema_version>0),
    manifest meta.object NOT NULL, sha256 meta.digest256 NOT NULL, key_id text NOT NULL,
    signature bytea NOT NULL CHECK(octet_length(signature)=64), object_uri text NOT NULL,
    effective_at timestamptz NOT NULL, review_id bigint NOT NULL REFERENCES meta.review
);
CREATE TABLE kb.release_item (
    release_no bigint NOT NULL REFERENCES kb.release, item_id bigint NOT NULL, review_id bigint NOT NULL,
    PRIMARY KEY(release_no,item_id), FOREIGN KEY(item_id,review_id) REFERENCES kb.approval
);
CREATE TABLE kb.release_explanation (
    release_no bigint NOT NULL REFERENCES kb.release, job_id bigint NOT NULL, review_id bigint NOT NULL,
    PRIMARY KEY(release_no,job_id), FOREIGN KEY(job_id,review_id) REFERENCES kb.explanation_review
);
CREATE TABLE kb.release_withdrawal (
    release_no bigint PRIMARY KEY REFERENCES kb.release, review_id bigint NOT NULL REFERENCES meta.review,
    withdrawn_at timestamptz NOT NULL DEFAULT now()
);
CREATE VIEW kb.current_release AS SELECT r.* FROM kb.release r
    WHERE effective_at<=now() AND NOT EXISTS(SELECT 1 FROM kb.release_withdrawal w WHERE w.release_no=r.release_no)
    ORDER BY release_no DESC LIMIT 1;

INSERT INTO meta.migration(version) VALUES (1);
COMMIT;
