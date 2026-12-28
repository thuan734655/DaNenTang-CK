BEGIN;
-- Keep the shared review ledger private to its writers. The application can
-- submit only label decisions through this automatically updatable view.
CREATE VIEW admin.catalog_review AS
SELECT review_id, actor, capacity, verdict, subject, subject_sha256, reason
FROM meta.review
WHERE capacity = 'catalog' AND subject ~ '^label/[1-9][0-9]*$'
  AND verdict IN ('approve', 'withdraw') AND btrim(reason) <> ''
WITH CASCADED CHECK OPTION;

INSERT INTO meta.migration(version) VALUES (15);
COMMIT;
