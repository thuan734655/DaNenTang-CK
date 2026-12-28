BEGIN;
-- Keep the operator's explanation in catalog history, outside the technical audit log.
ALTER TABLE catalog.discarded_label ADD COLUMN reason text
    CHECK (length(btrim(reason)) BETWEEN 1 AND 255);
INSERT INTO meta.migration(version) VALUES (13);
COMMIT;
