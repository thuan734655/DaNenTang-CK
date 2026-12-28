"""Apply sourced review decisions without modifying the pinned compendium."""
from collections import Counter
import copy
import hashlib
import json
from pathlib import Path

from import_gi_compendium import build, ROOT


def review():
    baseline, bibliography = build()
    decisions = json.loads((ROOT / 'review_decisions.json').read_text(encoding='utf-8'))
    assert decisions['clinical_approval'] is False
    for evidence in decisions['evidence_files']:
        assert hashlib.sha256((ROOT / evidence['path']).read_bytes()).hexdigest() == evidence['sha256']
    initial = {r['id'] for r in baseline if r['eligibility'] == 'requires_source_review'}
    assert len(initial) == 175
    records, ledger = [], []
    for original in baseline:
        row = copy.deepcopy(original)
        group = next((g for g in decisions['groups'] if g['reference_id'] in original['study_reference_ids']), None)
        if not original['study_reference_ids']:
            group = next(g for g in decisions['groups'] if g['reference_id'] == 'unlinked_561')
        patch = decisions['row_corrections'].get(original['source_row_number'])
        changed = False
        if group and group.get('eligibility'):
            row['eligibility'] = group['eligibility']
            changed = True
        if patch:
            row.update(patch['set'])
            changed = True
        if original['id'] in initial or patch:
            assert group is not None
            review = {
                'id': original['id'], 'initial_review_queue': original['id'] in initial,
                'original_reasons': original['review_reasons'],
                'review_level': group['review_level'],
                'finding_vi': patch['finding_vi'] if patch else group['finding_vi'],
                'evidence': group['evidence'],
                'eligibility_after_review': row['eligibility'],
                'corrected_fields': patch['set'] if patch else {},
                'source_scale': patch.get('scale', group.get('scale', 'unverified')) if patch else group.get('scale', 'unverified'),
                'checked_on': decisions['checked_on'], 'clinical_approval': False,
            }
            if row['eligibility'] == 'requires_source_review':
                review['remaining_vi'] = group['remaining_vi']
            ledger.append(review)
            row['source_review'] = review
            if changed:
                row['original_values'] = {key: original.get(key) for key in (patch['set'] if patch else [])}
                row['review_reasons'] = ([] if row['eligibility'] == 'candidate_requires_food_match'
                                         else ['non_glucose_scale_confirmed'] if row['eligibility'] == 'reviewed_non_glucose_scale'
                                         else original['review_reasons'])
        row['automatic_sku_match'] = False
        row['clinical_approval'] = False
        records.append(row)
    assert {r['id'] for r in ledger if r['initial_review_queue']} == initial
    return records, ledger


def main():
    records, ledger = review()
    for filename, rows in [('gi_reviewed_2021.jsonl', records), ('review_ledger.jsonl', ledger)]:
        (ROOT / filename).write_text(''.join(json.dumps(r, ensure_ascii=False, separators=(',', ':'))+'\n' for r in rows), encoding='utf-8', newline='\n')
    counts = Counter(r['eligibility_after_review'] for r in ledger if r['initial_review_queue'])
    print(f'OK: all 175 original queue rows accounted for: {dict(counts)}; {len(ledger)-175} additional corrections.')


if __name__ == '__main__':
    main()
