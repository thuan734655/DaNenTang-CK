"""Check medical reference provenance and data boundaries without a database."""
from __future__ import annotations

from decimal import Decimal
from collections import Counter
import hashlib
import json
from pathlib import Path

MEDICAL = Path(__file__).resolve().parents[1] / "medical"
COMPOSITION = MEDICAL / "composition"


def load(name):
    return json.loads((MEDICAL / name).read_text(encoding="utf-8"))


def index(rows):
    by_id = {row["id"]: row for row in rows}
    assert len(by_id) == len(rows), "Duplicate IDs"
    return by_id


def verify_sources_and_facts():
    sources = index(load("sources.json")["sources"])
    facts = index(load("facts.json")["facts"])
    for item in sources.values():
        assert item["url"].startswith("https://") and item["version"] and item["scope"], item["id"]
    for item in facts.values():
        assert item["citations"] and item["population"] and item["statement_vi"], item["id"]
        assert item["automated_personal_limit"] is False, item["id"]
        for citation in item["citations"]:
            assert citation["source_id"] in sources and citation["locator"], item["id"]
        if "measurement" in item:
            measure = item["measurement"]
            assert measure["unit"] and measure["basis"] and measure["metric"], item["id"]
            if measure["operator"] == "range_inclusive":
                assert Decimal(measure["min"]) <= Decimal(measure["max"]), item["id"]
            else:
                assert Decimal(measure["value"]).is_finite(), item["id"]
        if item["kind"] == "numeric_reference":
            assert item["usage"] == "reference_only" and item["limitations"], item["id"]

    for name in ("sodium.who.adults", "ckd.sodium"):
        measure = facts[name]["measurement"]
        assert (measure["operator"], measure["value"], measure["unit"], measure["basis"]) == (
            "lt", "2000", "mg/day", "total_daily_intake")
    for name, value in (("ckd.protein-g3-g5", "0.8"), ("ckd.protein-high", "1.3")):
        assert (facts[name]["measurement"]["value"], facts[name]["measurement"]["unit"]) == (value, "g/kg/day")
    assert facts["additive.jecfa.aspartame"]["measurement"]["unit"] == "mg/kg/day"
    assert "ckd.sodium-exception" in facts and "additive.pku" in facts
    for name, operator, unit in (
        ("allergy.codex.sulfite-declaration", "gte", "mg/kg"),
        ("allergy.eu.sulfite-declaration", "gt", "mg/kg"),
        ("allergy.eu.sulfite-declaration-volume", "gt", "mg/L"),
    ):
        measure = facts[name]["measurement"]
        assert (measure["operator"], measure["value"], measure["unit"]) == (operator, "10", unit)
    assert facts["ckd.vn.sodium-hypertension"]["measurement"]["basis"] == "total_daily_intake"
    assert "measurement" not in facts["additive.jecfa.msg-group"]
    pregnancy = facts["diabetes.pregnancy.carbs-minimum"]["measurement"]
    assert (pregnancy["operator"], pregnancy["value"], pregnancy["unit"]) == ("gte", "175", "g/day")
    for name, value in (("hypertension.aha.sodium-upper", "2300"),
                        ("hypertension.aha.sodium-ideal", "1500")):
        measure = facts[name]["measurement"]
        assert (measure["operator"], measure["value"], measure["unit"], measure["basis"]) == (
            "lt", value, "mg/day", "total_daily_intake")
    nondialysis = facts["ckd.kdigo.diabetes-nondialysis"]["measurement"]
    dialysis = facts["ckd.kdigo.diabetes-dialysis"]["measurement"]
    assert (nondialysis["operator"], nondialysis["value"]) == ("target", "0.8")
    assert (dialysis["operator"], dialysis["min"], dialysis["max"]) == ("range_inclusive", "1.0", "1.2")
    return sources, facts


def verify_allergen_aliases(sources):
    aliases = load("allergens.json")
    groups = index(aliases["groups"])
    additional = index(aliases["additional_groups"])
    assert set(groups) == {"milk", "egg", "fish", "crustacean", "tree_nut", "wheat", "peanut", "soy", "sesame"}
    assert not set(groups).intersection(additional)
    assert all(row["scope"] == "candidate_terms_only" and row["locator"] for row in additional.values())
    assert all(row.get("parent_candidate_id", "tree_nut") in groups for row in additional.values())
    assert set(index(aliases["definitions"])) == {"contains", "may_contain"}
    candidates = aliases["groups"] + aliases["additional_groups"]
    assert all(not row["infer_absence"] for row in candidates)
    coconut = index(aliases["separately_tracked"])["coconut"]
    assert coconut["major_us_fda"] is False
    aliases_used = [term.casefold() for group in candidates for term in group["terms"]]
    assert len(aliases_used) == len(set(aliases_used)), "Ambiguous exact aliases"
    assert not set(aliases_used).intersection(row["term"].casefold() for row in aliases["do_not_infer"])
    for row in candidates + aliases["definitions"] + aliases["separately_tracked"]:
        assert set(row["source_ids"]) <= sources.keys(), row["id"]
    return len(groups), len(additional)


def verify_chunks_and_cases(sources, facts):
    lines = (MEDICAL / "rag_chunks.jsonl").read_text(encoding="utf-8").splitlines()
    chunks = index([json.loads(line) for line in lines])
    assert chunks.keys() == facts.keys()
    for item in chunks.values():
        fact = facts[item["id"]]
        assert item["status"] == "source_checked_reference", item["id"]
        assert item["citations"] == fact["citations"], item["id"]
        assert item["source_url"] == sources[fact["citations"][0]["source_id"]]["url"], item["id"]
        assert item["text"] == fact["statement_vi"] and item["topic"] == fact["topic"], item["id"]
    cases = index(load("retrieval_cases.json")["cases"])
    for case in cases.values():
        assert case["must_find"] and case["reject_behavior"], case["id"]
        assert all(chunks[key]["topic"] == case["topic"] for key in case["must_find"]), case["id"]
    return len(chunks), len(cases)


def check_path(path, present, additional_by_basis, basis=None):
    required = set(path["inputs"])
    if path["operation"] == "personal_comparison":
        if basis not in path["target_bases"]:
            return "unsupported_basis", set()
        required.update(additional_by_basis[basis])
    missing = required - set(present)
    return ("insufficient_data" if missing else "ready"), missing


def verify_condition_coverage(facts):
    data = load("condition_profiles.json")
    conditions = index(data["conditions"])
    expected_srs = {"food_allergy": "FR-16", "diabetes": "FR-17", "hypertension": "FR-18",
                    "gout": "FR-19", "ckd": "FR-20"}
    assert data["independent_of_product_catalog"] is True
    assert data["release_status"] == "source_checked_integration_data_pending_clinical_rule_approval"
    assert {key: row["srs_requirement"] for key, row in conditions.items()} == expected_srs
    inputs = data["input_definitions"]
    policy = data["policies"]
    additional = policy["additional_inputs_by_target_basis"]
    assert set(additional) == {"per_serving", "per_day", "per_kg_day"}
    assert set(additional["per_serving"]) == set()
    assert set(additional["per_day"]) == {"confirmed_daily_total", "serving_not_in_total"}
    assert set(additional["per_kg_day"]) == set(additional["per_day"]) | {"verified_body_weight_basis"}
    paths = index([path for condition in conditions.values() for path in condition["assessment_paths"]])
    comorbidities = index(data["comorbidities"])
    related = index(data["related_reference_only"])
    assert not (related.keys() & conditions.keys())
    for condition in conditions.values():
        assert len(index(condition["contexts"])) >= 3 and condition["assessment_paths"]
        scope_facts = {key for row in condition["contexts"] for key in row["evidence_ids"]}
        assert len({c["source_id"] for key in scope_facts for c in facts[key]["citations"]}) >= 2
    for row in comorbidities.values():
        assert len(set(row["condition_ids"])) >= 2 and set(row["condition_ids"]) <= conditions.keys()
    for row in [*paths.values(), *comorbidities.values(), *related.values(),
                *(context for group in conditions.values() for context in group["contexts"])]:
        assert row["evidence_ids"] and set(row["evidence_ids"]) <= facts.keys(), row["id"]

    comparison_gates = {"personal_target", "compatible_clinical_context", "resolved_conflicting_targets"}
    for path in paths.values():
        required = set(path["inputs"])
        assert required and len(required) == len(path["inputs"]) and required <= inputs.keys(), path["id"]
        bases = path.get("target_bases", [])
        if path["operation"] == "personal_comparison":
            assert comparison_gates <= required and bases and set(bases) <= additional.keys(), path["id"]
        else:
            assert not bases and not comparison_gates.intersection(required), path["id"]
        for basis in bases or [None]:
            complete = required | set(additional.get(basis, []))
            assert complete <= inputs.keys()
            assert check_path(path, complete, additional, basis) == ("ready", set()), path["id"]
            for value in complete:
                assert check_path(path, complete - {value}, additional, basis) == (
                    "insufficient_data", {value}), path["id"]

    allergen = paths["allergen_label_match"]
    assert (allergen["verified_match_outcome"], allergen["portion_invariant"],
            allergen["missing_or_ambiguous_outcome"]) == ("red", True, "insufficient_data")

    return data, paths, comorbidities


def verify_condition_cases(data, paths, comorbidities):
    cases = load("condition_cases.json")
    additional = data["policies"]["additional_inputs_by_target_basis"]
    assessment_cases = index(cases["assessment_cases"])
    assert {case["path_id"] for case in assessment_cases.values()} == set(paths)
    for case in assessment_cases.values():
        assert set(case["inputs_present"]) <= data["input_definitions"].keys(), case["id"]
        result = check_path(paths[case["path_id"]], case["inputs_present"], additional, case.get("target_basis"))
        assert result == (case["status"], set(case.get("missing", []))), case["id"]
    known = {row["id"] for row in data["conditions"]}
    for case in index(cases["profile_cases"]).values():
        conditions = set(case["condition_ids"])
        selected = {key for key, row in comorbidities.items() if set(row["condition_ids"]) <= conditions}
        assert selected == set(case["expected_comorbidities"]), case["id"]
        assert conditions - known == set(case["unsupported_condition_ids"]), case["id"]
    status = data["unlisted_condition"]["status"]
    replacement = data["unlisted_condition"]["aggregate_if_no_warning"]
    priority = data["policies"]["aggregate_priority"]
    assert priority == ["red", "yellow", "insufficient_data", "green"] and replacement == "insufficient_data"
    for case in index(cases["aggregate_cases"]).values():
        outcomes = {replacement if value == status else value for value in case["outcomes"]}
        assert outcomes <= set(priority), case["id"]
        result = next((level for level in priority if level in outcomes), "not_assessed")
        assert result == case["expected"], case["id"]
    return sum(len(cases[key]) for key in ("assessment_cases", "profile_cases", "aggregate_cases"))


def verify_measurement_semantics(facts):
    data = load("measurement_semantics.json")
    concepts = index(data["concepts"])
    assert data["scope"] == "five_srs_conditions"
    assert {"dietary_purine", "serum_urate", "food_potassium", "serum_potassium",
            "food_phosphorus", "serum_phosphate", "total_sugars", "free_sugars"} <= concepts.keys()
    for concept in concepts.values():
        assert concept["kind"] and concept["use_vi"] and concept["evidence_ids"], concept["id"]
        assert set(concept["evidence_ids"]) <= facts.keys(), concept["id"]
    pairs = set()
    for row in data["unsafe_equivalences"]:
        pair = frozenset((row["left"], row["right"]))
        assert len(pair) == 2 and pair <= concepts.keys() and pair not in pairs
        assert row["boundary_vi"] and set(row["evidence_ids"]) <= facts.keys()
        pairs.add(pair)
    return len(concepts), len(pairs)


def verify_purine_composition(sources, facts, condition_data):
    manifest = json.loads((COMPOSITION / "purine_manifest.json").read_text(encoding="utf-8"))
    source = COMPOSITION / "PURINEDATABASEANDDATASOURCES2026.xlsx"
    assert hashlib.sha256(source.read_bytes()).hexdigest() == manifest["source_sha256"]
    assert manifest["id"] == "USDA-PURINE-DATA-2026"
    assert manifest["source_url"] == sources[manifest["id"]]["url"]
    assert manifest["automatic_packaged_sku_inference"] is False
    assert manifest["personal_purine_limit"] is False
    studies = json.loads((COMPOSITION / "usda_purine_studies_2026.json").read_text(encoding="utf-8"))
    assert studies["source_id"] == manifest["id"]
    assert len(studies["literature_source_codes"]) == manifest["included"]["literature_source_codes"] == 14
    records = index([json.loads(line) for line in
                     (COMPOSITION / manifest["normalized_file"]).read_text(encoding="utf-8").splitlines()])
    counts = Counter(row["record_kind"] for row in records.values())
    assert counts == {"food": 501, "alcoholic_beverage": 15}
    assert counts["food"] == manifest["included"]["food_rows"]
    assert counts["alcoholic_beverage"] == manifest["included"]["alcoholic_beverage_rows"]
    statuses = {"reported", "not_detected", "not_reported", "trace", "unparsed_footnote"}
    for row in records.values():
        assert row["source_id"] == manifest["id"] and row["sample_count"] > 0
        assert row["description_en"] and row["country_of_origin"] and row["source_codes"]
        assert all(code == "USDA" or code in studies["literature_source_codes"]
                   for code in row["source_codes"])
        assert row["basis_unit"] == ("mg/100mL" if row["record_kind"] == "alcoholic_beverage" else "mg/100g")
        assert set(row["measurements"]) == {"adenine", "guanine", "hypoxanthine", "xanthine",
                                            "total_four_purine_bases", "uric_acid"}
        for name, measure in row["measurements"].items():
            assert measure["status"] in statuses
            if measure["status"] == "reported":
                assert Decimal(measure["value"]).is_finite() and Decimal(measure["value"]) >= 0
            else:
                assert measure["value"] is None
            if name in {"adenine", "guanine", "hypoxanthine", "xanthine"}:
                distribution = measure["distribution"]
                assert set(distribution) == {"standard_error_of_mean", "minimum", "maximum"}
                for statistic in distribution.values():
                    assert statistic["status"] in statuses
                    if statistic["status"] == "reported":
                        assert Decimal(statistic["value"]).is_finite() and Decimal(statistic["value"]) >= 0
                    else:
                        assert statistic["value"] is None
    assert sum(row["measurements"]["total_four_purine_bases"]["status"] == "not_detected"
               for row in records.values()) == 2
    assert records["USDA-PURINE-2026-T1-R156"]["source_total_minus_displayed_bases_mg"] == "-0.1"
    gout = next(row for row in condition_data["conditions"] if row["id"] == "gout")
    paths = {path["id"]: path for path in gout["assessment_paths"]}
    assert {"gout.usda.purine-basis", "gout.usda.sample-variability"} <= set(paths["purine_portion"]["evidence_ids"])
    assert {"gout.usda.purine-coverage", "gout.usda.purine-bases"} <= facts.keys()
    return len(records)


def main():
    sources, facts = verify_sources_and_facts()
    fda_count, additional_count = verify_allergen_aliases(sources)
    chunk_count, case_count = verify_chunks_and_cases(sources, facts)
    condition_data, paths, comorbidities = verify_condition_coverage(facts)
    condition_cases = verify_condition_cases(condition_data, paths, comorbidities)
    concept_count, unsafe_pair_count = verify_measurement_semantics(facts)
    purine_records = verify_purine_composition(sources, facts, condition_data)
    from import_gi_compendium import build
    expected_gi, expected_studies = build()
    gi_root = MEDICAL / 'glycemic'
    gi_rows = [json.loads(line) for line in (gi_root / 'gi_compendium_2021.jsonl').read_text(encoding='utf-8').splitlines()]
    assert gi_rows == expected_gi, 'GI transformation differs from pinned source'
    assert json.loads((gi_root / 'study_references.json').read_text(encoding='utf-8'))['references'] == expected_studies
    gi_by_id = index(gi_rows)
    assert sum(r['eligibility'] == 'candidate_requires_food_match' for r in gi_rows) == 765
    assert sum(r['eligibility'] == 'requires_source_review' for r in gi_rows) == 175
    assert all(r['automatic_sku_match'] is False and r['clinical_approval'] is False for r in gi_rows)
    assert all(r['gi_mean'] is None for r in gi_rows if 'non_scalar_or_malformed_gi' in r['review_reasons'])
    assert 'source_cells_appear_misaligned' in gi_by_id['GI-HENRY-2021-375']['review_reasons']
    assert any(Decimal(r['gi_mean']) > 100 for r in gi_rows if r['gi_mean'] is not None)
    from review_gi_compendium import review
    reviewed, ledger = review()
    for name, expected in [('gi_reviewed_2021.jsonl', reviewed), ('review_ledger.jsonl', ledger)]:
        actual = [json.loads(line) for line in (gi_root / name).read_text(encoding='utf-8').splitlines()]
        assert actual == expected, name
    counts = Counter(r['eligibility_after_review'] for r in ledger if r['initial_review_queue'])
    assert counts == {'candidate_requires_food_match': 66, 'reviewed_non_glucose_scale': 18, 'requires_source_review': 91}
    assert len(ledger) == 179 and len(reviewed) == 940
    checked = index(reviewed)
    for row in reviewed:
        assert row['automatic_sku_match'] is False and row['clinical_approval'] is False
        original = gi_by_id[row['id']]
        assert row['gi_mean_raw'] == original['gi_mean_raw']
        assert row['reference_food_and_period_raw'] == original['reference_food_and_period_raw']
        if row['eligibility'] == 'reviewed_non_glucose_scale':
            assert row['source_review']['source_scale'] in {'white_bread', 'white_rice'}
        if row.get('source_review', {}).get('review_level') == 'bibliographic_triage_only':
            assert row['eligibility'] == 'requires_source_review'
    assert checked['GI-HENRY-2021-375']['eligibility'] == 'reviewed_non_glucose_scale'
    assert checked['GI-HENRY-2021-376']['participants_count'] == 12
    assert (checked['GI-HENRY-2021-378']['gi_mean'], checked['GI-HENRY-2021-378']['gi_uncertainty']) == ('55.0', {'type': 'SD', 'value': '9.92'})
    assert 'unshelled' in checked['GI-HENRY-2021-378']['description_en']
    assert checked['GI-HENRY-2021-561']['experimental_portion_g'] == '200'
    assert 'dumpling' in checked['GI-HENRY-2021-561']['description_en']
    assert checked['GI-HENRY-2021-562']['available_carbohydrate_experimental_g'] == '25'
    assert 'vermicelli' in checked['GI-HENRY-2021-562']['description_en']
    assert checked['GI-HENRY-2021-563']['available_carbohydrate_experimental_g'] == '25'
    assert checked['GI-HENRY-2021-923']['gi_mean'] == '55.3'
    assert checked['GI-HENRY-2021-14']['gi_uncertainty']['type'] == 'SD'
    print(f"OK: {len(sources)} sources, {len(facts)} reference facts, {fda_count} FDA allergen groups, "
          f"{additional_count} additional terms groups, {chunk_count} RAG chunks, {case_count} retrieval cases.")
    print(f"OK: {len(condition_data['conditions'])} SRS conditions, {len(paths)} assessment paths, "
          f"{len(comorbidities)} comorbidity combinations, {condition_cases} condition cases.")
    print(f"OK: {concept_count} measurement concepts, {unsafe_pair_count} unsafe equivalences, "
          f"{purine_records} USDA/ODS-NIH purine composition rows.")
    print(f'OK: pinned baseline has {len(gi_rows)} GI source rows; 765 initial candidates, 175 initial review rows.')
    print(f'OK: review ledger covers 175 original rows: 66 candidate, 18 non-glucose, 91 pending; 4 additional corrections.')
    assert Counter(r['eligibility'] for r in reviewed) == {'candidate_requires_food_match': 831, 'reviewed_non_glucose_scale': 18, 'requires_source_review': 91}
    print('OK: reviewed corpus: 831 candidates pending food match, 18 non-glucose, 91 pending source review.')


if __name__ == "__main__":
    main()
