"""Fetch a compact separate test snapshot from the public OFF product API."""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

OUT = Path(__file__).resolve().parents[1] / "external" / "open-food-facts" / "snapshot.json"
DEFAULT_CODES = ("3017620422003", "3017620425035", "5449000000996",
                 "7622210449283", "8000500037560", "5000112637922",
                 "8934563138165", "8935049510024")
FIELDS = (
    "code", "product_name", "product_name_vi", "brands", "quantity", "countries_tags",
    "ingredients_text", "ingredients_text_vi", "allergens_tags", "traces_tags",
    "serving_size", "nutrition_data_per", "image_ingredients_url", "image_nutrition_url",
    "last_modified_t",
)
NUTRIENTS = ("energy-kcal", "fat", "saturated-fat", "carbohydrates", "sugars",
             "proteins", "salt", "sodium", "fiber", "potassium", "phosphorus")


def fetch(code):
    url = f"https://world.openfoodfacts.org/api/v3/product/{code}"
    request = Request(url, headers={
        "User-Agent": "NutriGuard-AI/1.0 (student development; https://github.com/nhatanh19/SmartFood-RAG)",
        "Accept": "application/json",
    })
    with urlopen(request, timeout=12) as response:
        product = json.load(response).get("product") or {}
    if not product.get("product_name") and not product.get("product_name_vi"):
        return None
    record = {key: product[key] for key in FIELDS if key in product}
    nutrients = product.get("nutriments", {})
    record["nutriments"] = {
        key + suffix: nutrients[key + suffix]
        for key in NUTRIENTS for suffix in ("_100g", "_serving", "_unit")
        if key + suffix in nutrients
    }
    record["source_url"] = f"https://world.openfoodfacts.org/product/{code}"
    record["api_url"] = url
    record["verification_status"] = "external_unverified"
    record["fetched_at_utc"] = datetime.now(timezone.utc).isoformat()
    return record


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("code", nargs="*", help="Explicit product barcodes to check.")
    args = parser.parse_args()
    previous = json.loads(OUT.read_text(encoding="utf-8"))["products"] if OUT.is_file() else []
    available = {row["code"]: row for row in previous}
    for code in dict.fromkeys(args.code or DEFAULT_CODES):
        if not code.isascii() or not code.isdecimal() or not 8 <= len(code) <= 14:
            parser.error(f"Invalid barcode input: {code}")
        try:
            record = fetch(code)
        except HTTPError as error:
            print(f"{code}: HTTP {error.code}")
            if error.code in {429, 503}:
                break
        except URLError as error:
            print(f"{code}: {error.reason}")
        else:
            if record:
                available[code] = record
                print(code, record.get("product_name_vi") or record.get("product_name"))
        time.sleep(4.2)
    if not available:
        raise SystemExit("No products retrieved.")
    result = {
        "source": "Open Food Facts", "attribution": "Open Food Facts contributors",
        "database_license": "ODbL-1.0", "purpose": "catalog-development-only",
        "products": list(available.values()),
    }
    OUT.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n",
                   encoding="utf-8", newline="\n")
    print(f"{len(available)} products in {OUT.name}")


if __name__ == "__main__":
    main()
