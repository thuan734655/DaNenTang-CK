"""Look up Vietnamese products and check reproducible results from their labels."""
from __future__ import annotations

import argparse
from decimal import Decimal, InvalidOperation
import json
from pathlib import Path
import re
import sys


DATASETS = Path(__file__).resolve().parents[1]
VERIFIED = DATASETS / "verified-vn"


def load_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def valid_gtin(gtin):
    return bool(re.fullmatch(r"[0-9]{13}", gtin)) and sum(
        int(digit) * (3 if i % 2 else 1) for i, digit in enumerate(gtin)
    ) % 10 == 0


def product_evidence(product, sources):
    evidence = product["label_evidence"]
    return {
        **evidence,
        "url": sources[evidence["source_id"]]["url"] + f"#page={evidence['pdf_page']}",
    }


def lookup(gtin, products, sources, units, portion=None, unit=None, metrics=(), allergens=()):
    if not valid_gtin(gtin):
        return {"status": "invalid_gtin", "gtin": gtin}
    if gtin not in products:
        return {"status": "ocr_required", "reason": "product_not_found", "gtin": gtin}

    product = products[gtin]
    panel = product["nutrition"]
    basis = panel["basis"]
    result = {
        "status": "found",
        "gtin": gtin,
        "name": product["name"],
        "variant": product["variant"],
        "net_content": product["net_content"],
        "label_evidence": product_evidence(product, sources),
        "ingredients_summary_vi": product["ingredients_summary_vi"],
        "allergen_observations": product["allergen_observations"],
        "nutrition": panel,
    }
    observations = {item["id"]: item for item in product["allergen_observations"]}
    result["allergen_checks"] = {
        name: observations.get(name, {"status": "no_label_evidence"}) for name in allergens
    }
    if portion is not None:
        amount = Decimal(portion)
        if not amount.is_finite() or amount <= 0:
            raise ValueError("Portion must be a positive finite amount.")
        result["portion"] = {"value": portion, "unit": unit}
        result["portion_nutrients"] = {}
        for metric in metrics or panel["values"]:
            if unit != basis["unit"]:
                entry = {"status": "insufficient_data", "reason": "incompatible_unit"}
            elif metric not in panel["values"]:
                entry = {"status": "insufficient_data", "reason": "not_listed_on_label"}
            else:
                value = Decimal(panel["values"][metric]) * amount / Decimal(basis["value"])
                entry = {"status": "calculated", "value": format(value, "f"), "unit": units[metric]}
            result["portion_nutrients"][metric] = entry
    return result


def load_catalog():
    catalog = load_json(VERIFIED / "catalog.json")
    source_rows = load_json(VERIFIED / "sources.json")["sources"]
    sources = {row["id"]: row for row in source_rows}
    products = {row["gtin"]: row for row in catalog["products"]}
    assert len(sources) == len(source_rows) and len(products) == len(catalog["products"])
    return products, sources, catalog["nutrient_units"]


def check(products, sources, units):
    allergen_data = load_json(DATASETS / "medical" / "allergens.json")
    groups = {
        row["id"] for key in ("groups", "additional_groups", "separately_tracked")
        for row in allergen_data[key]
    }
    for source in sources.values():
        assert source["url"].startswith("https://") and re.fullmatch(r"[0-9a-f]{64}", source["sha256"])
        assert source["evidence_type"] == "manufacturer_published_packaging_artwork"
    for gtin, product in products.items():
        assert valid_gtin(gtin) and product["market"] == "VN", gtin
        assert product["variant"] and product["ingredients_summary_vi"], gtin
        assert product["market_listing_url"].startswith("https://"), gtin
        ev = product["label_evidence"]
        assert ev["source_id"] in sources and ev["pdf_page"] > 0 and ev["label_revision"], gtin
        assert ev["barcode_check"] == "ean13_symbol_decoded_and_digits_read", gtin
        net = product["net_content"]
        panel = product["nutrition"]
        basis = panel["basis"]
        assert Decimal(net["value"]) > 0 and net["unit"] == basis["unit"], gtin
        if basis["kind"] == "per_100_ml":
            assert basis == {"kind": "per_100_ml", "value": "100", "unit": "mL"}, gtin
        else:
            assert basis["kind"] == "per_package" and basis["value"] == net["value"], gtin
        assert set(panel["values"]) <= units.keys() and set(panel["unlisted_for_mvp"]) <= units.keys(), gtin
        assert not set(panel["values"]).intersection(panel["unlisted_for_mvp"]), gtin
        assert {"energy", "protein", "fat", "carbohydrate", "sodium"} <= panel["values"].keys(), gtin
        for value in panel["values"].values():
            assert Decimal(value).is_finite() and Decimal(value) >= 0, gtin
        for item in product["allergen_observations"]:
            assert item["id"] in groups and item["status"] in {"contains", "may_contain"}, gtin
            assert item["kind"] in {"contains_statement", "ingredient", "precautionary_statement"}
            assert item["evidence_vi"], gtin

    cases = load_json(VERIFIED / "cases.json")["cases"]
    assert len({case["id"] for case in cases}) == len(cases)
    for case in cases:
        actual = lookup(case["gtin"], products, sources, units, **case.get("input", {}))
        assert actual["status"] == case["status"], case["id"]
        if actual["status"] == "ocr_required":
            evidence = case["label_evidence"]
            assert evidence["source_id"] in sources and evidence["pdf_page"] > 0, case["id"]
        if actual["status"] == "found":
            assert actual["variant"] == case["variant"], case["id"]
        for name, status in case.get("allergen_checks", {}).items():
            assert actual["allergen_checks"][name]["status"] == status, case["id"]
        for name, expected in case.get("portion_nutrients", {}).items():
            entry = actual["portion_nutrients"][name]
            assert entry["status"] == expected["status"], case["id"]
            if "value" in expected:
                assert Decimal(entry["value"]) == Decimal(expected["value"]), (case["id"], name)
                assert entry["unit"] == expected["unit"], (case["id"], name)
            elif "reason" in expected:
                assert entry["reason"] == expected["reason"], (case["id"], name)
    print(f"OK: {len(products)} products, {len(sources)} label PDFs, {len(cases)} real-label cases.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gtin", help="EAN-13 to look up. Omit to run the dataset checks.")
    parser.add_argument("--portion", metavar="AMOUNT", help="Portion as a decimal (e.g. 10 or 37).")
    parser.add_argument("--unit", choices=("mL", "g"))
    parser.add_argument("--nutrient", action="append", default=[])
    parser.add_argument("--allergen", action="append", default=[])
    args = parser.parse_args()
    products, sources, units = load_catalog()
    if args.gtin is None:
        if args.portion or args.unit or args.nutrient or args.allergen:
            parser.error("Supply --gtin to request a lookup.")
        check(products, sources, units)
        return
    if (args.portion is None) != (args.unit is None):
        parser.error("Provide --portion and --unit together.")
    if set(args.nutrient) - units.keys():
        parser.error("Unknown nutrient ID. See nutrient_units in catalog.json.")
    try:
        result = lookup(args.gtin, products, sources, units, args.portion, args.unit,
                        args.nutrient, args.allergen)
    except (ValueError, InvalidOperation) as error:
        parser.error(str(error))
    sys.stdout.reconfigure(encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
