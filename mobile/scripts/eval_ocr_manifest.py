"""Evaluate real offline ONNX OCR (PaddleOCR PP-OCRv4 via RapidOCR + OpenCV glare/blur analysis)
against all 30 annotated label images in datasets/demo/ocr/manifest.jsonl.

Produces metrics per image variant (clean, skew, glare) and per region (ingredients, allergens,
nutrition): raw CER, diacritic-folded CER, mean IoU, glare/occlusion recall & precision,
sensitive-field diffs (numbers, units, allergens), and inference latency median/p95.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
import statistics
import sys
import time
import unicodedata

import cv2
import numpy as np
import rapidocr_onnxruntime
from rapidocr_onnxruntime import RapidOCR

sys.stdout.reconfigure(encoding="utf-8")

REPO_ROOT = Path(__file__).resolve().parents[2]
MANIFEST_PATH = REPO_ROOT / "datasets" / "demo" / "ocr" / "manifest.jsonl"
OUT_JSON_PATH = REPO_ROOT / "docs" / "evidence" / "scan03-part1-harness-metrics.json"

ALLERGEN_PHRASES = (
    "co the chua",
    "co chua",
    "dau phong",
    "dau nanh",
    "sua",
    "lua mi",
    "ca",
)

REGION_THRESHOLDS = {
    "allergens": {"min_conf": 0.78, "max_glare": 0.25, "min_blur": 35.0},
    "nutrition": {"min_conf": 0.80, "max_glare": 0.30, "min_blur": 35.0},
    "ingredients": {"min_conf": 0.70, "max_glare": 0.35, "min_blur": 30.0},
}


def normalize_vi(text: str) -> str:
    nfd = unicodedata.normalize("NFD", text)
    stripped = "".join(ch for ch in nfd if unicodedata.category(ch) != "Mn")
    stripped = stripped.replace("đ", "d").replace("Đ", "d").lower()
    stripped = re.sub(r"[^a-z0-9\s]", " ", stripped)
    return re.sub(r"\s+", " ", stripped).strip()


def levenshtein(a: str, b: str) -> int:
    m, n = len(a), len(b)
    if m == 0:
        return n
    if n == 0:
        return m
    prev = list(range(n + 1))
    for i in range(1, m + 1):
        curr = [i] + [0] * n
        for j in range(1, n + 1):
            cost = 0 if a[i - 1] == b[j - 1] else 1
            curr[j] = min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost)
        prev = curr
    return prev[n]


def cer(ref: str, hyp: str, fold: bool = False) -> float:
    r = normalize_vi(ref) if fold else re.sub(r"\s+", " ", ref.lower()).strip()
    h = normalize_vi(hyp) if fold else re.sub(r"\s+", " ", hyp.lower()).strip()
    if len(r) == 0:
        return 0.0 if len(h) == 0 else 1.0
    return levenshtein(r, h) / len(r)


def bbox_iou(a: list[int], b: list[int]) -> float:
    ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
    ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
    inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
    if inter == 0:
        return 0.0
    area_a = max(0, a[2] - a[0]) * max(0, a[3] - a[1])
    area_b = max(0, b[2] - b[0]) * max(0, b[3] - b[1])
    union = area_a + area_b - inter
    return inter / union if union > 0 else 0.0


def extract_sensitive_tokens(lines: list[str]) -> dict:
    combined = " ".join(lines)
    folded = normalize_vi(combined)
    numbers: list[str] = []
    units: list[str] = []
    for m in re.finditer(r"([0-9oO]+(?:[.,][0-9oO]+)?)\s*(mg|g|mL|ml)\b", combined):
        numbers.append(m.group(1).replace(",", "."))
        units.append("mL" if m.group(2).lower() == "ml" else m.group(2).lower())
    allergens = {p for p in ALLERGEN_PHRASES if p in folded}
    return {"numbers": numbers, "units": units, "allergens": allergens}


def sensitive_diff(expected_lines: list[str], pred_lines: list[str]) -> tuple[int, int, int]:
    exp = extract_sensitive_tokens(expected_lines)
    pred = extract_sensitive_tokens(pred_lines)
    num_err = sum(
        1
        for i in range(max(len(exp["numbers"]), len(pred["numbers"])))
        if (exp["numbers"][i] if i < len(exp["numbers"]) else None)
        != (pred["numbers"][i] if i < len(pred["numbers"]) else None)
    )
    unit_err = sum(
        1
        for i in range(max(len(exp["units"]), len(pred["units"])))
        if (exp["units"][i] if i < len(exp["units"]) else None)
        != (pred["units"][i] if i < len(pred["units"]) else None)
    )
    alg_err = len(exp["allergens"] ^ pred["allergens"])
    return num_err, unit_err, alg_err


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(65536):
            h.update(chunk)
    return h.hexdigest()


def region_visual_metrics(img_bgr: np.ndarray, box: list[int]) -> tuple[float, float]:
    h_img, w_img = img_bgr.shape[:2]
    x1 = max(0, min(w_img, int(box[0])))
    y1 = max(0, min(h_img, int(box[1])))
    x2 = max(x1 + 1, min(w_img, int(box[2])))
    y2 = max(y1 + 1, min(h_img, int(box[3])))
    crop = img_bgr[y1:y2, x1:x2]
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    white_ratio = float(np.mean(gray >= 250))
    blur_var = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    return white_ratio, blur_var


def point_in_box(cx: float, cy: float, box: list[int], pad: int = 12) -> bool:
    return (box[0] - pad) <= cx <= (box[2] + pad) and (box[1] - pad) <= cy <= (box[3] + pad)


def summarize(rows: list[dict], image_count: int) -> dict:
    readable = [r for r in rows if not r["expected_occluded"]]
    occluded = [r for r in rows if r["expected_occluded"]]
    tp = sum(1 for r in rows if r["expected_occluded"] and r["predicted_retake"])
    fp = sum(1 for r in rows if not r["expected_occluded"] and r["predicted_retake"])

    def avg(vals: list[float]) -> float:
        return round(sum(vals) / len(vals), 4) if vals else 0.0

    return {
        "image_count": image_count,
        "readable_regions": len(readable),
        "occluded_regions": len(occluded),
        "mean_iou": avg([r["iou"] for r in rows]),
        "raw_cer": avg([r["raw_cer"] for r in readable]),
        "folded_cer": avg([r["folded_cer"] for r in readable]),
        "occluded_recall": round(tp / len(occluded), 4) if occluded else 1.0,
        "occluded_precision": round(tp / (tp + fp), 4) if (tp + fp) else 1.0,
        "numeric_errors": sum(r["num_err"] for r in readable),
        "unit_errors": sum(r["unit_err"] for r in readable),
        "allergen_errors": sum(r["alg_err"] for r in readable),
    }


def main() -> None:
    entries = [
        json.loads(line)
        for line in MANIFEST_PATH.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]

    pkg_dir = Path(rapidocr_onnxruntime.__file__).parent / "models"
    model_inventory = [
        {
            "file": p.name,
            "size_bytes": p.stat().st_size,
            "sha256": sha256_file(p),
        }
        for p in sorted(pkg_dir.glob("*.onnx"))
    ]

    ocr = RapidOCR()
    latencies_ms: list[float] = []
    all_rows: list[dict] = []
    image_counts: dict[str, int] = {}

    for entry in entries:
        variant = entry["variant"]
        image_counts[variant] = image_counts.get(variant, 0) + 1
        img_path = REPO_ROOT / "datasets" / "demo" / entry["path"]
        img_bgr = cv2.imread(str(img_path))

        t0 = time.perf_counter()
        res, _ = ocr(str(img_path))
        dt_ms = (time.perf_counter() - t0) * 1000.0
        latencies_ms.append(dt_ms)

        det_lines = []
        for poly, txt, score in res or []:
            xs = [pt[0] for pt in poly]
            ys = [pt[1] for pt in poly]
            box = [int(min(xs)), int(min(ys)), int(max(xs)), int(max(ys))]
            cx = (box[0] + box[2]) / 2.0
            cy = (box[1] + box[3]) / 2.0
            det_lines.append({"bbox": box, "cx": cx, "cy": cy, "text": txt, "score": float(score)})

        # Assign each detected text line to at most ONE region (minimum vertical distance to region center
        # among containing boxes, avoiding duplicate matches in tilted skew AABBs).
        lines_by_region: dict[str, list[dict]] = {reg["region"]: [] for reg in entry["regions"]}
        for d in det_lines:
            candidates = []
            for reg in entry["regions"]:
                exp_box = reg["bbox_xyxy_px"]
                if point_in_box(d["cx"], d["cy"], exp_box, pad=4):
                    box_cy = (exp_box[1] + exp_box[3]) / 2.0
                    dist_y = abs(d["cy"] - box_cy)
                    area = max(1, (exp_box[2] - exp_box[0]) * (exp_box[3] - exp_box[1]))
                    candidates.append((dist_y, area, reg["region"]))
            if candidates:
                candidates.sort()
                best_region = candidates[0][2]
                lines_by_region[best_region].append(d)

        for reg in entry["regions"]:
            r_name = reg["region"]
            exp_box = reg["bbox_xyxy_px"]
            matched = lines_by_region.get(r_name, [])

            if matched:
                pred_box = [
                    min(d["bbox"][0] for d in matched),
                    min(d["bbox"][1] for d in matched),
                    max(d["bbox"][2] for d in matched),
                    max(d["bbox"][3] for d in matched),
                ]
                mean_conf = sum(d["score"] for d in matched) / len(matched)
                pred_lines = [d["text"] for d in matched]
            else:
                pred_box = [0, 0, 0, 0]
                mean_conf = 0.0
                pred_lines = []

            glare_ratio, blur_var = region_visual_metrics(img_bgr, exp_box)
            thresh = REGION_THRESHOLDS[r_name]
            predicted_retake = (
                len(pred_lines) == 0
                or glare_ratio > thresh["max_glare"]
                or blur_var < thresh["min_blur"]
                or mean_conf < thresh["min_conf"]
            )

            exp_occ = reg["visibility"] == "occluded"
            exp_text = " ".join(reg["lines"])
            hyp_text = " ".join(pred_lines)
            iou = bbox_iou(exp_box, pred_box) if matched else 0.0

            if exp_occ:
                raw_cer = 0.0
                fold_cer = 0.0
                num_err = unit_err = alg_err = 0
            else:
                raw_cer = cer(exp_text, hyp_text, fold=False)
                fold_cer = cer(exp_text, hyp_text, fold=True)
                num_err, unit_err, alg_err = sensitive_diff(reg["lines"], pred_lines)

            all_rows.append(
                {
                    "product_id": entry["product_id"],
                    "variant": variant,
                    "region": r_name,
                    "expected_occluded": exp_occ,
                    "predicted_retake": predicted_retake,
                    "iou": iou,
                    "raw_cer": raw_cer,
                    "folded_cer": fold_cer,
                    "mean_conf": round(mean_conf, 4),
                    "glare_ratio": round(glare_ratio, 4),
                    "blur_var": round(blur_var, 2),
                    "num_err": num_err,
                    "unit_err": unit_err,
                    "alg_err": alg_err,
                }
            )

    sorted_lat = sorted(latencies_ms)
    median_ms = round(statistics.median(sorted_lat), 1)
    p95_idx = min(len(sorted_lat) - 1, int(round(0.95 * (len(sorted_lat) - 1))))
    p95_ms = round(sorted_lat[p95_idx], 1)

    report = {
        "manifest": "datasets/demo/ocr/manifest.jsonl",
        "engine": "rapidocr_onnxruntime (PaddleOCR PP-OCRv4 via ONNX Runtime)",
        "models": model_inventory,
        "total_images": len(entries),
        "latency_ms": {
            "median": median_ms,
            "p95": p95_ms,
            "min": round(min(sorted_lat), 1),
            "max": round(max(sorted_lat), 1),
        },
        "by_variant": {
            v: summarize([r for r in all_rows if r["variant"] == v], cnt)
            for v, cnt in image_counts.items()
        },
        "by_region": {
            reg: summarize([r for r in all_rows if r["region"] == reg], len(entries))
            for reg in ("ingredients", "allergens", "nutrition")
        },
        "overall": summarize(all_rows, len(entries)),
    }

    OUT_JSON_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_JSON_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"Evaluated {report['total_images']} images | Median: {median_ms} ms | P95: {p95_ms} ms")
    print("Overall:", json.dumps(report["overall"], ensure_ascii=False))
    for v, stats in report["by_variant"].items():
        print(f"  Variant [{v}]:", json.dumps(stats, ensure_ascii=False))
    print(f"Saved report -> {OUT_JSON_PATH.relative_to(REPO_ROOT)}")


if __name__ == "__main__":
    main()
