BEGIN;
-- Expose only evidence belonging to the currently visible revision.
CREATE VIEW catalog.current_field AS
SELECT l.label_id, f.field_id, f.kind, f.field_key, f.occurrence, f.raw_text,
       f.amount::text AS amount, f.unit, f.basis_amount::text AS basis_amount,
       f.basis_unit, f.observation, f.status, e.locator, m.external_id, m.uri
FROM catalog.current_label l
JOIN catalog.section s USING (label_id)
JOIN catalog.field f USING (section_id)
LEFT JOIN catalog.field_evidence e USING (field_id)
LEFT JOIN meta.source m ON m.source_id=e.source_id;

INSERT INTO meta.migration(version) VALUES (6);
COMMIT;
