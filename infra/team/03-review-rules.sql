-- Standalone first-review records, separate from published rules.
BEGIN;
WITH labels(external_id, label) AS (VALUES
  ('rule.hypertension.salt_substitute_licorice', 'Tăng huyết áp: kiểm tra muối thay thế giảm natri và cam thảo'),
  ('rule.additives.sweetener_pku', 'PKU: kiểm tra chất tạo ngọt aspartame (INS 951) trên nhãn'),
  ('rule.allergen.gluten_sulfite', 'Dị ứng và Celiac: kiểm tra gluten và phụ gia sulfite trên nhãn')
), revisions AS (
  SELECT i.*, i.external_id || '.label_check' AS new_id,
         jsonb_set(i.body, '{label_vi}', to_jsonb(l.label)) AS revised, l.label
  FROM kb.current_item i JOIN labels l USING (external_id)
  WHERE i.kind = 'rule' AND i.language = 'vi' AND i.version = '1'
    AND EXISTS (SELECT FROM kb.citation c WHERE c.item_id = i.item_id)
    AND NOT EXISTS (SELECT FROM kb.item v WHERE v.kind=i.kind
                    AND v.external_id=i.external_id || '.label_check')
), added AS (
  INSERT INTO kb.item(kind, external_id, version, topic, language, body, sha256, normalized_text)
  SELECT kind, new_id, '1', topic, language, revised,
         encode(sha256(convert_to(revised::text, 'UTF8')), 'hex'),
         label || ' ' || normalized_text
  FROM revisions ORDER BY item_id
  RETURNING item_id, external_id AS new_id
), citations AS (
  INSERT INTO kb.citation(item_id, source_id, locator)
  SELECT a.item_id, c.source_id, c.locator FROM added a
  JOIN revisions r USING (new_id) JOIN kb.citation c ON c.item_id=r.item_id
)
INSERT INTO kb.link(item_id, relation, target_id)
SELECT a.item_id, l.relation, l.target_id FROM added a
JOIN revisions r USING (new_id) JOIN kb.link l ON l.item_id=r.item_id;
COMMIT;
