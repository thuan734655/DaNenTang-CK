"""Verify the offline demo bundle without database, network, or native app."""
from __future__ import annotations

from collections import Counter
from decimal import Decimal
import json
from pathlib import Path
import struct

ROOT = Path(__file__).resolve().parents[1]
DEMO = ROOT / "demo"


def read(name):
    return json.loads((DEMO / name).read_text(encoding="utf-8"))


def valid_gtin13(code):
    return (isinstance(code, str) and len(code) == 13 and code.isascii()
            and code.isdigit()
            and sum(int(n) * (1 if i % 2 == 0 else 3) for i, n in enumerate(code)) % 10 == 0)


def png_size(path):
    with path.open("rb") as source:
        header = source.read(24)
    assert header[:8] == b"\x89PNG\r\n\x1a\n", path
    return struct.unpack(">II", header[16:24])


def verify_catalog():
    catalog = read("catalog.json")
    products = {product["id"]: product for product in catalog["products"]}
    assert len(products) == len(catalog["products"]), "Duplicate product IDs"
    codes = set()
    for product in products.values():
        code = product["gtin13"]
        assert valid_gtin13(code) and product["gtin14"] == "0" + code
        assert code not in codes
        assert png_size(DEMO / "barcodes" / f"{product['id']}.png") == (860, 320)
        codes.add(code)
    unknown = catalog["unknown_code"]["gtin13"]
    assert valid_gtin13(unknown) and unknown not in codes
    assert png_size(DEMO / "barcodes" / "not-found.png") == (860, 320)
    assert products["rice-partial"]["nutrients"]["sodium_mg"] is None
    assert products["no-sodium"]["nutrients"]["sodium_mg"] == "0"
    assert products["oat-draft"]["status"] == "draft"
    assert products["oat-verify"]["status"] == "needs_verification"
    for case in catalog["search"]:
        assert set(case["candidates"] + case["excluded"]) <= products.keys()
        assert not set(case["candidates"]) & set(case["excluded"])
    return products


def verify_images(products):
    manifest = (DEMO / "ocr" / "manifest.jsonl").read_text(encoding="utf-8").splitlines()
    assert len(manifest) == len(products) * 3
    labels = {}
    for line in manifest:
        entry = json.loads(line)
        key = entry["product_id"], entry["variant"]
        assert key not in labels
        labels[key] = entry
        assert entry["gtin13"] == products[entry["product_id"]]["gtin13"]
        assert png_size(DEMO / entry["path"]) == (entry["width"], entry["height"])
        for region in entry["regions"]:
            x1, y1, x2, y2 = region["bbox_xyxy_px"]
            assert 0 <= x1 < x2 <= entry["width"] and 0 <= y1 < y2 <= entry["height"]
            assert region["lines"] and region["visibility"] in {"clear", "occluded"}
    assert {variant for _, variant in labels} == {"clean", "skew", "glare"}
    assert any(region["visibility"] == "occluded" for region in labels["oat-verify", "glare"]["regions"])
    assert "Natri: 200 mg" in next(region["lines"] for region in labels["rice-partial", "clean"]["regions"]
                                  if region["region"] == "nutrition")
    return len(labels)


def verify_evaluation(products):
    evaluation = read("evaluation.json")
    rules = {rule["id"] for rule in evaluation["rules"]}
    for household in evaluation["households"]:
        assert all(set(profile["rules"]) <= rules for profile in household["profiles"])
    for case in evaluation["case_expectations"]:
        product = products[case["product"]]
        if "rule" in case:
            assert case["rule"] in rules
        if "expected_mg" not in case:
            continue
        raw = case.get("verified_patch", {}).get("sodium_mg", product["nutrients"]["sodium_mg"])
        assert case["portion"]["unit"] == product["measure_basis"]["unit"]
        amount = Decimal(raw) * Decimal(case["portion"]["amount"]) / Decimal(product["measure_basis"]["amount"])
        assert amount == Decimal(case["expected_mg"]), case["id"]
        if "projected_mg" in case:
            assert amount + Decimal(case["consumed_today_mg"]) == Decimal(case["projected_mg"])
    return len(evaluation["case_expectations"])


def verify_references():
    index = read("acceptance.json")
    ids = Counter(row["id"] for row in index)
    assert ids == Counter(f"TC-{n:02d}" for n in range(1, 25))
    assert all((DEMO / row["file"]).is_file() for row in index)
    chunks = {row["id"]: row for row in read("rag/chunks.json")}
    cases = read("rag/cases.json")
    for case in cases["retrieval"]:
        assert all(chunks[key]["status"] == "approved_fixture" and
                   chunks[key]["topic"] == case["topic"] for key in case["must_retrieve_any"])
        assert all(key in chunks for key in case.get("must_exclude", []))
    external = ROOT / "external" / "open-food-facts" / "snapshot.json"
    if external.is_file():
        rows = json.loads(external.read_text(encoding="utf-8"))["products"]
        for row in rows:
            assert row["verification_status"] == "external_unverified"
            assert row["source_url"].startswith("https://world.openfoodfacts.org/product/")
        return len(rows)
    return 0


def main():
    products = verify_catalog()
    count = verify_images(products)
    evaluations = verify_evaluation(products)
    external = verify_references()
    print(f"OK: {len(products)} demo products, {len(products) + 1} barcodes, {count} annotated "
          f"images, {evaluations} evaluation cases, 24 SRS references, {external} external records.")


if __name__ == "__main__":
    main()
