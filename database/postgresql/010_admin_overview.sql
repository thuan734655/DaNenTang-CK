BEGIN;
CREATE VIEW admin.catalog_counts AS
WITH latest AS (
  SELECT DISTINCT ON(product_id) product_id,state,verify_until
  FROM catalog.publication ORDER BY product_id,publication_id DESC
), visible AS (
  SELECT p.product_id, CASE
    WHEN t.state='withdrawn' THEN 'withdrawn'
    WHEN t.verify_until <= now() THEN 'needs_verification'
    ELSE coalesce(t.state,'draft') END AS status
  FROM catalog.product p LEFT JOIN latest t USING(product_id)
  WHERE t.product_id IS NOT NULL OR EXISTS (
    SELECT FROM catalog.label l WHERE l.product_id=p.product_id
      AND NOT EXISTS (SELECT FROM catalog.discarded_label d WHERE d.label_id=l.label_id))
)
SELECT count(*) AS total, count(*) FILTER(WHERE status='published') AS published,
  count(*) FILTER(WHERE status='needs_verification') AS verification,
  count(*) FILTER(WHERE status='draft') AS draft,
  count(*) FILTER(WHERE status='withdrawn') AS withdrawn FROM visible;

CREATE VIEW admin.dataset_counts AS
SELECT count(*) FILTER(WHERE state='validated') AS pending_import,
       count(*) FILTER(WHERE state='invalid') AS invalid,
       count(*) FILTER(WHERE state='imported') AS imported,
       (SELECT count(*) FROM kb.item i WHERE NOT EXISTS
        (SELECT FROM kb.approval a WHERE a.item_id=i.item_id)) AS pending_review
FROM admin.dataset_upload;
CREATE VIEW admin.rag_counts AS
SELECT count(*) FILTER(WHERE state='failed') AS failed,
       count(*) FILTER(WHERE state='review') AS review FROM kb.job;
CREATE VIEW admin.release_counts AS
SELECT (SELECT release_no FROM kb.current_release) AS current_version;
INSERT INTO meta.migration(version) VALUES (10);
COMMIT;
