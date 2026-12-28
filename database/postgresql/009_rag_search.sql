-- Search projection only: preserve immutable item snapshots and their review digests.
BEGIN;
CREATE FUNCTION kb.fold_vi(value text) RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT trim(regexp_replace(lower(regexp_replace(
        translate(normalize(value, NFD), 'Đđ', 'Dd'),
        U&'[\0300-\036F]', '', 'g')), '\s+', ' ', 'g'))
$$;
CREATE INDEX item_fts_folded ON kb.item USING gin(to_tsvector('simple', kb.fold_vi(normalized_text))) WHERE kind='chunk';
INSERT INTO meta.migration(version) VALUES (9);
COMMIT;
