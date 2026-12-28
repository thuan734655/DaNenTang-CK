BEGIN;
CREATE VIEW admin.release_review AS
SELECT review_id, actor, capacity, verdict, subject, subject_sha256, reason
FROM meta.review
WHERE capacity = 'publisher'
  AND subject ~ '^release/[1-9][0-9]*$'
  AND verdict IN ('approve', 'withdraw')
  AND btrim(reason) <> ''
WITH CASCADED CHECK OPTION;
INSERT INTO meta.migration(version) VALUES (18);
COMMIT;
