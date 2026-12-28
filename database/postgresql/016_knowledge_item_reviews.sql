BEGIN;
CREATE VIEW admin.knowledge_item_reviews AS
SELECT review_id, subject, actor, capacity, verdict, subject_sha256, reviewed_at, reason
FROM meta.review
WHERE subject ~ '^item/[0-9]+$';
INSERT INTO meta.migration(version) VALUES (16);
COMMIT;
