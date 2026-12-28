"""Preserve Table 1 of Henry et al. 2021 with conservative GI eligibility flags."""
from decimal import Decimal
import hashlib
import json
from pathlib import Path
import re
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[1] / 'medical' / 'glycemic'
SHA256 = '37ba206f7570db0ffc9509d7b3f70f8b50cacaea8efc8d257fa02ee8cc170ec1'
SOURCE_ID = 'GI-COMPENDIUM-2021'


def text(element):
    return ' '.join(''.join(element.itertext()).split())


def build():
    source = ROOT / 'PMC7791047.xml'
    assert hashlib.sha256(source.read_bytes()).hexdigest() == SHA256
    article = ET.parse(source)
    assert 'creativecommons.org/licenses/by/4.0/' in text(article.find('.//license'))
    table = article.find(".//table-wrap[@id='Tab1']/table")
    bibliography = {r.get('id'): text(r) for r in article.findall('.//ref-list/ref')}
    rows = []
    for tr in table.findall('.//tr'):
        cells = tr.findall('td')
        if not cells:
            continue
        assert len(cells) == 10 and all(c.get('rowspan', '1') == '1' for c in cells)
        values = [text(c) for c in cells]
        number, reference, country, food, mean, uncertainty, portion, carbs, people, comparator = values
        refs = [x.get('rid') for x in cells[1].findall('.//xref')]
        assert all(r in bibliography for r in refs)
        scalar = bool(re.fullmatch(r'\d+(?:\.\d+)?', mean))
        reasons = []
        if not scalar:
            reasons.append('non_scalar_or_malformed_gi')
        if not (comparator.startswith('Glucose/') or comparator.startswith('Dextrose/')):
            reasons.append('reference_requires_review')
        if number == '375':
            reasons.append('source_cells_appear_misaligned')
        if not refs:
            reasons.append('study_reference_requires_review')
        rows.append({
            'id': f'GI-HENRY-2021-{number}', 'source_id': SOURCE_ID,
            'source_table': 'Tab1', 'source_row_number': number,
            'country_as_reported': country, 'description_en': food,
            'gi_mean_raw': mean, 'gi_mean': str(Decimal(mean)) if scalar else None,
            'gi_uncertainty_raw': uncertainty, 'experimental_portion_raw': portion,
            'available_carbohydrate_experimental_raw': carbs,
            'participants_raw': people, 'reference_food_and_period_raw': comparator,
            'study_reference_raw': reference, 'study_reference_ids': refs,
            'eligibility': 'requires_source_review' if reasons else 'candidate_requires_food_match',
            'review_reasons': reasons, 'automatic_sku_match': False,
            'clinical_approval': False,
        })
    assert len(rows) == len({r['id'] for r in rows}) == 940
    return rows, bibliography


def main():
    rows, bibliography = build()
    (ROOT / 'gi_compendium_2021.jsonl').write_text(
        ''.join(json.dumps(r, ensure_ascii=False, separators=(',', ':')) + '\n' for r in rows), encoding='utf-8', newline='\n')
    (ROOT / 'study_references.json').write_text(
        json.dumps({'source_id': SOURCE_ID, 'references': bibliography}, ensure_ascii=False, indent=2) + '\n', encoding='utf-8', newline='\n')
    candidates = sum(r['eligibility'] == 'candidate_requires_food_match' for r in rows)
    print(f'OK: {len(rows)} source rows, {candidates} candidates pending food match, {len(rows)-candidates} require source review.')


if __name__ == '__main__':
    main()
