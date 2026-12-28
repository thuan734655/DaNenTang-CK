BEGIN;
CREATE TABLE admin.catalog_command (
    actor_issuer text NOT NULL, actor_subject text NOT NULL, request_id uuid NOT NULL,
    digest meta.digest256 NOT NULL, result meta.object NOT NULL,
    PRIMARY KEY(actor_issuer,actor_subject,request_id)
);
CREATE TRIGGER immutable_command BEFORE UPDATE OR DELETE ON admin.catalog_command
    FOR EACH ROW EXECUTE FUNCTION meta.append_only();

CREATE VIEW admin.label_history AS
SELECT l.product_id, l.label_id, l.revision, l.name, l.brand, l.variant,
       l.pack_text AS pack, l.search_text, p.market, c.raw_code AS gtin,
       c.gtin AS gtin14, l.manufacturer_revision, l.details,
       l.net_amount::text AS net_amount, l.net_unit,
       m.external_id AS source_id, m.uri AS source_url, m.issuer, m.sha256,
       CASE WHEN d.label_id IS NOT NULL THEN 'discarded'
            WHEN last_pub.publication_id IS NULL THEN 'draft'
            WHEN last_pub.publication_id <> active.publication_id THEN 'replaced'
            WHEN last_pub.state='withdrawn' THEN 'withdrawn'
            WHEN last_pub.verify_until<=now() OR v.pending_fields THEN 'needs_verification'
            ELSE last_pub.state END AS status
FROM catalog.label l JOIN catalog.product p USING(product_id)
LEFT JOIN LATERAL (
    SELECT * FROM catalog.code WHERE label_id=l.label_id ORDER BY gtin,source_id LIMIT 1
) c ON true
LEFT JOIN meta.source m USING(source_id)
LEFT JOIN catalog.discarded_label d ON d.label_id=l.label_id
LEFT JOIN catalog.current_verification v ON v.label_id=l.label_id
LEFT JOIN LATERAL (
    SELECT * FROM catalog.publication WHERE label_id=l.label_id ORDER BY publication_id DESC LIMIT 1
) last_pub ON true
LEFT JOIN LATERAL (
    SELECT publication_id FROM catalog.publication WHERE product_id=l.product_id
    ORDER BY publication_id DESC LIMIT 1
) active ON true;

INSERT INTO meta.migration(version) VALUES (12);
COMMIT;
