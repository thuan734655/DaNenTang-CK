BEGIN;
-- Match CAT-02 on the latest publication only. Withdrawn labels are absent
-- from current_verification, so keep the publication even without a match.
CREATE OR REPLACE VIEW admin.catalog_counts AS
WITH latest AS (
    SELECT DISTINCT ON (product_id) product_id, label_id, state, verify_until
    FROM catalog.publication
    ORDER BY product_id, publication_id DESC
), visible AS (
    SELECT p.product_id, CASE
        WHEN t.state = 'withdrawn' THEN 'withdrawn'
        WHEN t.verify_until <= now() OR v.pending_fields THEN 'needs_verification'
        ELSE coalesce(t.state, 'draft')
    END AS status
    FROM catalog.product p
    LEFT JOIN latest t USING (product_id)
    LEFT JOIN catalog.current_verification v ON v.label_id = t.label_id
    WHERE t.product_id IS NOT NULL OR EXISTS (
        SELECT FROM catalog.label l
        WHERE l.product_id = p.product_id AND NOT EXISTS (
            SELECT FROM catalog.discarded_label d WHERE d.label_id = l.label_id
        )
    )
)
SELECT count(*) AS total,
       count(*) FILTER (WHERE status = 'published') AS published,
       count(*) FILTER (WHERE status = 'needs_verification') AS verification,
       count(*) FILTER (WHERE status = 'draft') AS draft,
       count(*) FILTER (WHERE status = 'withdrawn') AS withdrawn
FROM visible;

INSERT INTO meta.migration(version) VALUES (11);
COMMIT;
