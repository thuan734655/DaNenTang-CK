BEGIN;
CREATE VIEW catalog.current_section AS
SELECT s.label_id, s.kind, s.coverage
FROM catalog.section s JOIN catalog.current_label l USING (label_id);

-- Compare individual display names, brands and variants without changing them.
CREATE FUNCTION catalog.fold_vi(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT trim(regexp_replace(lower(regexp_replace(
        translate(normalize(value, NFD), 'Đđ', 'Dd'),
        U&'[\0300-\036F]', '', 'g')), '\s+', ' ', 'g'))
$$;
INSERT INTO meta.migration(version) VALUES (7);
COMMIT;
