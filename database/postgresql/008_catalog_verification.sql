BEGIN;
-- Read the original serving caption even for immutable CAT-01 snapshots.
-- Never expose the raw source row or an unpublished revision to ng_app.
CREATE VIEW catalog.current_verification AS
SELECT l.label_id,
       COALESCE(l.details #>> '{basis,display}',
                r.body #>> '{measure_basis,display}') AS basis_display,
       EXISTS (
           SELECT 1 FROM catalog.section s JOIN catalog.field f USING (section_id)
           WHERE s.label_id=l.label_id AND f.status IN ('unverified','conflict')
       ) AS pending_fields
FROM catalog.current_label l
LEFT JOIN meta.source_row r ON r.row_id=l.origin_row;

INSERT INTO meta.migration(version) VALUES (8);
COMMIT;
