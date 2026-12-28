"""Download original manufacturer PDFs, verify their hashes and decode EAN-13."""
from __future__ import annotations

import argparse
from hashlib import sha256
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import urllib.request

from check_verified_vn import VERIFIED, load_catalog, load_json


def source_pdf(source, cache):
    path = cache / (source["id"] + ".pdf")
    if path.exists():
        raw = path.read_bytes()
    else:
        request = urllib.request.Request(
            source["url"], headers={"User-Agent": "Mozilla/5.0 NutriGuard-label-verification"}
        )
        with urllib.request.urlopen(request, timeout=45) as response:
            raw = response.read()
    if sha256(raw).hexdigest() != source["sha256"]:
        raise ValueError(f"PDF hash mismatch: {source['id']}. Review the supplied label revision.")
    if not path.exists():
        path.write_bytes(raw)
    return path


def verify(cache, render_dir):
    from PIL import Image
    import zxingcpp

    products, sources, _ = load_catalog()
    pages = {item["gtin"]: item["label_evidence"] for item in products.values()}
    for case in load_json(VERIFIED / "cases.json")["cases"]:
        if case["status"] == "ocr_required":
            pages[case["gtin"]] = case["label_evidence"]
    pdfs = {key: source_pdf(value, cache) for key, value in sources.items()}
    for gtin, evidence in pages.items():
        page = str(evidence["pdf_page"])
        prefix = render_dir / gtin
        subprocess.run(
            ["pdftoppm", "-f", page, "-l", page, "-scale-to", "4200", "-png", "-singlefile",
             str(pdfs[evidence["source_id"]]), str(prefix)],
            check=True,
        )
        with Image.open(prefix.with_suffix(".png")) as label:
            decoded = {
                item.text for item in zxingcpp.read_barcodes(
                    label.convert("RGB"), formats=zxingcpp.BarcodeFormat.EAN13
                )
            }
        if gtin not in decoded:
            raise ValueError(f"{evidence['source_id']} page {page}: did not decode {gtin}.")
        print(f"{gtin}: {evidence['source_id']} page {page}")
    print(f"OK: {len(pdfs)} PDF hashes and {len(pages)} original EAN-13 symbols.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache-dir", type=Path, help="Directory for the verified PDFs.")
    args = parser.parse_args()
    with TemporaryDirectory(prefix="nutriguard-evidence-") as directory:
        render_dir = Path(directory)
        cache = args.cache_dir or render_dir
        cache.mkdir(parents=True, exist_ok=True)
        verify(cache, render_dir)


if __name__ == "__main__":
    main()
