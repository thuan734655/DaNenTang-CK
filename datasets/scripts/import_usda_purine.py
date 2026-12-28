"""Normalize the pinned USDA/ODS-NIH purine workbook without inventing values."""

from __future__ import annotations

from decimal import Decimal, ROUND_HALF_UP
import hashlib
import json
from pathlib import Path

from openpyxl import load_workbook


COMPOSITION = Path(__file__).resolve().parents[1] / "medical" / "composition"
SOURCE = COMPOSITION / "PURINEDATABASEANDDATASOURCES2026.xlsx"
OUTPUT = COMPOSITION / "usda_purine_2026.jsonl"
STUDIES = COMPOSITION / "usda_purine_studies_2026.json"
EXPECTED_SHA256 = "6b0275c17274bd04e19c5a0489963891a673214c550414792912911e923ed3d1"
SHEETS = (
    ("Table1_Food data_NAm sources", "food", "mg/100g", "T1"),
    ("Table2_Food data_nonNAm sources", "food", "mg/100g", "T2"),
    ("Table3_Alcohol data", "alcoholic_beverage", "mg/100mL", "T3"),
)
MEASURE_COLUMNS = {
    "adenine": 2,
    "guanine": 6,
    "hypoxanthine": 10,
    "xanthine": 14,
    "total_four_purine_bases": 18,
    "uric_acid": 19,
}


def normalize_number(value: int | float) -> str:
    number = Decimal(str(value)).quantize(Decimal("0.001"), rounding=ROUND_HALF_UP)
    return format(number.normalize(), "f")


def cell_measure(value: object) -> dict:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return {"status": "reported", "value": normalize_number(value)}
    if isinstance(value, str) and value.strip().upper() == "ND":
        return {"status": "not_detected", "value": None}
    if isinstance(value, str) and value.strip().upper() == "ND4":
        return {"status": "not_detected", "value": None, "raw_source_text": value}
    if isinstance(value, str) and value.strip().lower() == "trace":
        return {"status": "trace", "value": None}
    if isinstance(value, str) and value.strip() in {"51 5", "2.1 5"}:
        return {"status": "unparsed_footnote", "value": None, "raw_source_text": value}
    if value is None or (isinstance(value, str) and value.strip() == "-"):
        return {"status": "not_reported", "value": None}
    raise ValueError(f"Unrecognized measurement: {value!r}")


def main() -> None:
    sha = hashlib.sha256(SOURCE.read_bytes()).hexdigest()
    if sha != EXPECTED_SHA256:
        raise ValueError(f"Source workbook changed: {sha}")
    workbook = load_workbook(SOURCE, read_only=True, data_only=True)
    if len(workbook.sheetnames) != 7:
        raise ValueError("Unexpected workbook structure")

    studies = {}
    for row in workbook["Table7_Sources of data"].iter_rows(min_row=2, values_only=True):
        code = row[0]
        if isinstance(code, str) and len(code) == 1 and code.isalpha() and row[1]:
            studies[code] = {
                "citation": row[1],
                "year": row[2],
                "country": row[3],
                "method": row[4],
            }
    if len(studies) != 14:
        raise ValueError("Expected 14 literature source codes")

    records = []
    for sheet_name, kind, unit, prefix in SHEETS:
        for row_number, row in enumerate(workbook[sheet_name].iter_rows(min_row=6, values_only=True), 6):
            description, sample_count = row[0], row[1]
            if not isinstance(description, str) or not isinstance(sample_count, (int, float)):
                continue
            source_codes = [part.strip() for part in str(row[21]).split(",")]
            if not source_codes or any(code != "USDA" and code not in studies for code in source_codes):
                raise ValueError(f"Unknown source code at {sheet_name}:{row_number}")
            measurements = {name: cell_measure(row[column]) for name, column in MEASURE_COLUMNS.items()}
            for name in ("adenine", "guanine", "hypoxanthine", "xanthine"):
                column = MEASURE_COLUMNS[name]
                measurements[name]["distribution"] = {
                    "standard_error_of_mean": cell_measure(row[column + 1]),
                    "minimum": cell_measure(row[column + 2]),
                    "maximum": cell_measure(row[column + 3]),
                }
            if measurements["total_four_purine_bases"]["status"] == "not_reported":
                raise ValueError(f"Missing total at {sheet_name}:{row_number}")
            record = {
                "id": f"USDA-PURINE-2026-{prefix}-R{row_number:03d}",
                "source_id": "USDA-PURINE-DATA-2026",
                "source_sheet": sheet_name,
                "source_row": row_number,
                "record_kind": kind,
                "description_en": description.strip(),
                "sample_count": int(sample_count),
                "basis_unit": unit,
                "source_codes": source_codes,
                "source_years": str(row[20]).strip() if row[20] is not None else None,
                "country_of_origin": str(row[22]).strip() if row[22] is not None else None,
                "measurements": measurements,
            }
            bases = [measurements[name]["value"] for name in ("adenine", "guanine", "hypoxanthine", "xanthine")]
            total = measurements["total_four_purine_bases"]["value"]
            if total is not None and all(value is not None for value in bases):
                difference = Decimal(total) - sum(Decimal(value) for value in bases)
                if abs(difference) > Decimal("0.001"):
                    if abs(difference) > Decimal("0.1"):
                        raise ValueError(f"Unexpected source total difference at {sheet_name}:{row_number}")
                    record["source_total_minus_displayed_bases_mg"] = format(difference.normalize(), "f")
            records.append(record)

    counts = {kind: sum(row["record_kind"] == kind for row in records) for kind in ("food", "alcoholic_beverage")}
    if counts != {"food": 501, "alcoholic_beverage": 15}:
        raise ValueError(f"Unexpected counts: {counts}")
    if sum(row["measurements"]["total_four_purine_bases"]["status"] == "not_detected" for row in records) != 2:
        raise ValueError("Expected exactly two food rows with non-detected total purines")

    with OUTPUT.open("w", encoding="utf-8", newline="\n") as handle:
        for record in records:
            handle.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n")
    with STUDIES.open("w", encoding="utf-8", newline="\n") as handle:
        json.dump({"source_id": "USDA-PURINE-DATA-2026", "literature_source_codes": studies},
                  handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    print(f"OK: {counts['food']} food rows, {counts['alcoholic_beverage']} beverage rows, "
          f"{len(studies)} literature source codes, SHA-256 {sha}")


if __name__ == "__main__":
    main()
