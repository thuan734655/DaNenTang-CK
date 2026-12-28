CREATE OR REPLACE FUNCTION catalog.fold_vi(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT trim(regexp_replace(lower(regexp_replace(
        translate(normalize(value, NFD), 'Đđ', 'Dd'),
        U&'[\0300-\036F]', '', 'g')), '\s+', ' ', 'g'))
$$;
