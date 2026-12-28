"""Acceptance checks that do not require Docker."""
import json
from types import SimpleNamespace

import pytest

from backend.scripts import catalog_acceptance as acceptance


def test_locked_inputs():
    lock = json.loads(acceptance.LOCK.read_bytes())
    assert lock == acceptance.inputs()
    assert acceptance.POSTGRES_IMAGE in (acceptance.ROOT/"compose.yaml").read_text()
    assert {v["db"] for v in lock["batches"].values()} == {"ng_catalog", "ng_test"}


def test_queries_cover_every_variant():
    queries = json.loads(acceptance.CASES.read_bytes())
    _, _, docs = acceptance.snapshot("verified-vn")
    assert sorted(row[0] for row in queries) == sorted(
        p["gtin"] for p in docs["verified-vn/catalog.json"]["products"])
    assert all(len(row)==4 and len(set(row[1:]))==3 for row in queries)


def test_handoff_matches_locked_inputs():
    report = json.loads((acceptance.ROOT/"docs/evidence/CAT-06.json").read_bytes())
    lock = json.loads(acceptance.LOCK.read_bytes())
    acceptance.verify_report(report, lock)
    for run in report["runs"]:
        for metrics in run["metrics"].values():
            times = sorted(t for case in metrics["cases"] for t in case["warm_ms"])
            assert metrics["p95_ms"] == times[(95*len(times)+99)//100-1]


@pytest.mark.parametrize("change", ["duplicate", "target", "p95", "wrong_p95", "missing_sample",
                                    "invalid_time", "wrong_first", "no_hit", "stale_lock"])
def test_reject_invalid_report(change):
    report = json.loads((acceptance.ROOT/"docs/evidence/CAT-06.json").read_bytes())
    lock = json.loads(acceptance.LOCK.read_bytes())
    metrics = report["runs"][1]["metrics"]["ng_catalog"]
    cases = metrics["cases"]
    if change == "duplicate":
        cases[0] = cases[1]
    elif change == "target":
        cases[0]["expected"] = ["other"]
    elif change == "p95":
        metrics["p95_ms"] = -1
    elif change == "wrong_p95":
        metrics["p95_ms"] += 1
    elif change == "missing_sample":
        cases[0]["warm_ms"].pop()
    elif change == "invalid_time":
        cases[0]["warm_ms"][0] = float("nan")
    elif change == "wrong_first":
        cases[0]["wrong_first"] = not cases[0]["wrong_first"]
    elif change == "no_hit":
        metrics["no_hit"] += 1
    elif change == "stale_lock":
        lock["files"]["backend/catalog/service.py"] = "0"*64
    with pytest.raises(ValueError):
        acceptance.verify_report(report, lock)


@pytest.mark.parametrize("source", ["backend/catalog/service.py", "backend/catalog/adapters.py",
                                    "backend/catalog/seed.py", "backend/scripts/catalog.py",
                                    "backend/scripts/catalog_acceptance.py"])
def test_source_change_invalidates_lock(monkeypatch, source):
    read = acceptance.Path.read_bytes
    target = acceptance.ROOT/source
    expected = json.loads(acceptance.LOCK.read_bytes())["files"][source]
    monkeypatch.setattr(acceptance.Path, "read_bytes",
                        lambda p: read(p) + (b"# changed" if p == target else b""))
    assert acceptance.inputs()["files"][source] != expected


def test_top_five_distinguishes_wrong_first_and_miss(monkeypatch):
    monkeypatch.setattr(acceptance, "ROUNDS", 2)
    answers = {"group":["a","b"], "typo":["a","b"], "none":[]}

    def get(path, params):
        assert params["limit"] == 5
        hits = [{"id":value} for value in answers[params["q"]]]
        return SimpleNamespace(raise_for_status=lambda:None, json=lambda:{"candidates":hits})

    api = SimpleNamespace(get=get)
    result = acceptance.measure(api, [("group",["a","b"],[]), ("typo",["b"],[]), ("none",["a"],[])])
    assert result["samples"] == 6
    assert result["top5"] == 2
    assert result["wrong_first"] == 1
    assert result["no_hit"] == 1
    with pytest.raises(ValueError, match="Invalid search result"):
        acceptance.measure(api, [("group",["a"],["b"])])
