BEGIN;
CREATE VIEW admin.knowledge_review AS
SELECT review_id, actor, capacity, verdict, subject, subject_sha256, reason
FROM meta.review
WHERE ((subject ~ '^item/[1-9][0-9]*$' AND capacity IN ('clinical','editor')
         AND verdict IN ('approve','reject','withdraw'))
    OR (subject ~ '^explanation/[1-9][0-9]*$' AND capacity='editor'
         AND verdict IN ('approve','reject')))
    AND btrim(reason) <> ''
WITH CASCADED CHECK OPTION;

CREATE VIEW admin.dataset_manifest AS
SELECT batch_id, body->>'version' AS version
FROM meta.source_row WHERE path='manifest.json' AND source_key='/';
INSERT INTO meta.migration(version) VALUES (17);
COMMIT;
