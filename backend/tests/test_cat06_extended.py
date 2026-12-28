"""CAT-06 acceptance report consistency and benchmark regression checks."""
from collections import Counter
import json
from types import SimpleNamespace

import pytest

from backend.scripts import catalog_acceptance as acceptance


@pytest.fixture
def report():
    return json.loads((acceptance.ROOT / "docs/evidence/CAT-06.json").read_bytes())


@pytest.fixture
def lock():
    return json.loads(acceptance.LOCK.read_bytes())


@pytest.mark.parametrize("db", ["ng_catalog", "ng_test"])
def test_handoff_inventory_reconciles_to_fields(report, lock, db):
    data = report["inventory"][db]
    migrations = sorted(int(path.split("/")[-1][:3]) for path in lock["files"]
                        if path.startswith("database/postgresql/") and path.split("/")[-1][:3].isdigit())
    assert data["schema"] == migrations == list(range(1, len(migrations) + 1))
    labels = data["labels"]
    assert len({v["gtin14"] for v in labels}) == len(labels) == (7 if db == "ng_catalog" else 10)
    totals = Counter()
    per_sku = {v["product_id"]: Counter() for v in labels}
    for field in data["fields"]:
        assert 0 <= field["evidenced"] <= field["occurrences"]
        totals[field["status"]] += field["occurrences"]
        per_sku[field["product_id"]][field["status"]] += field["occurrences"]
    assert data["by_status"] == totals
    assert data["per_sku"] == per_sku
    assert data["evidenced"] == sum(f["evidenced"] for f in data["fields"])
    if db == "ng_catalog":
        assert all(v["status"] == "draft" and v["revision"] == 1 for v in labels)
        assert totals == {"label_verified": 116, "missing": 22}
        assert data["evidenced"] == 138


@pytest.mark.parametrize("field", ["top5", "samples", "median_ms", "wrong_first", "gtin_checked"])
def test_reject_incorrect_aggregate(report, lock, field):
    report["runs"][0]["metrics"]["ng_test"][field] += 1
    with pytest.raises(ValueError):
        acceptance.verify_report(report, lock)


@pytest.mark.parametrize("mutation", ["duplicate", "unknown", "too_many", "first_zero", "warm_bool",
                                      "warm_infinite", "missing_db", "missing_run", "wrong_rounds"])
def test_reject_invalid_measurements(report, lock, mutation):
    run = report["runs"][0]
    case = run["metrics"]["ng_catalog"]["cases"][0]
    if mutation == "duplicate":
        case["hits"].append(case["hits"][0])
    elif mutation == "unknown":
        case["hits"] = ["unknown-sku"]
    elif mutation == "too_many":
        case["hits"] = [v["product_id"] for v in report["inventory"]["ng_catalog"]["labels"][:6]]
    elif mutation == "first_zero":
        case["first_pass_ms"] = 0
    elif mutation == "warm_bool":
        case["warm_ms"][0] = True
    elif mutation == "warm_infinite":
        case["warm_ms"][0] = float("inf")
    elif mutation == "missing_db":
        del run["metrics"]["ng_test"]
    elif mutation == "missing_run":
        report["runs"].pop()
    else:
        report["warm_rounds"] += 1
    with pytest.raises(ValueError):
        acceptance.verify_report(report, lock)


@pytest.mark.parametrize("db", ["ng_catalog", "ng_test"])
@pytest.mark.parametrize("mutation", ["duplicate_batch", "missing_migration", "wrong_evidence",
                                      "wrong_status_total", "wrong_sku_total"])
def test_reject_inconsistent_inventory_even_with_matching_digests(report, lock, mutation, db):
    data = report["inventory"][db]
    if mutation == "duplicate_batch":
        data["batches"].append(data["batches"][0].copy())
    elif mutation == "missing_migration":
        data["schema"].pop()
    elif mutation == "wrong_evidence":
        data["evidenced"] += 1
    elif mutation == "wrong_status_total":
        data["by_status"]["missing"] += 1
    else:
        totals = next(iter(data["per_sku"].values()))
        totals[next(iter(totals))] += 1
    # Simulate both clean runs exporting the same incorrect inventory.
    for run in report["runs"]:
        run["inventory_sha256"] = acceptance.digest(report["inventory"])
    with pytest.raises(ValueError):
        acceptance.verify_report(report, lock)


@pytest.mark.parametrize("second", [["b", "a"], ["a"], []])
def test_benchmark_rejects_unstable_warm_results(second):
    answers = iter([["a", "b"], second])

    def get(path, params):
        rows = [{"id": sku} for sku in next(answers)]
        return SimpleNamespace(raise_for_status=lambda: None, json=lambda: {"candidates": rows})

    with pytest.raises(ValueError, match="Unstable ranking"):
        acceptance.measure(SimpleNamespace(get=get), [("test", ["a"], [])])
