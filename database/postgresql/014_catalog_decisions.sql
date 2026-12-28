BEGIN;
-- A review, publication, technical audit event and command receipt commit together.
CREATE TABLE admin.publication_audit (
    publication_id bigint PRIMARY KEY REFERENCES catalog.publication,
    event_id bigint NOT NULL UNIQUE REFERENCES admin.audit_event
);
CREATE TRIGGER immutable_publication_audit BEFORE UPDATE OR DELETE ON admin.publication_audit
    FOR EACH ROW EXECUTE FUNCTION meta.append_only();
CREATE INDEX publication_label_history ON catalog.publication(label_id,publication_id DESC);

CREATE VIEW admin.decision_history AS
SELECT p.label_id,p.publication_id,p.state,p.changed_at,p.verify_until,
       r.actor,r.reason,r.subject_sha256 AS fingerprint,a.request_id::text
FROM catalog.publication p JOIN meta.review r USING(review_id)
LEFT JOIN admin.publication_audit link USING(publication_id)
LEFT JOIN admin.audit_event a ON a.event_id=link.event_id;

INSERT INTO meta.migration(version) VALUES (14);
COMMIT;
