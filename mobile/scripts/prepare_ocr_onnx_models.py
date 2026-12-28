"""Prepare the SCAN-03 Part 2 on-device OCR model bundle (reproducible).

Steps
  1. Convert datasets/demo/ocr/manifest.jsonl to YOLO format with a STRICT product-group
     split (SRS section 8): train on 7 products, hold out 3 products (rice-partial,
     oat-verify, spice-decimal) that the detector never sees during training.
  2. Train a 3-class YOLOv8n label-region detector (ingredients / allergens / nutrition)
     and export it to ONNX (static 1x3x320x320, opset 12). The FINAL epoch is exported
     (no best-on-holdout checkpoint selection) so the holdout stays an honest test set.
  3. Copy PP-OCRv4 det/rec ONNX models (PaddleOCR, Apache-2.0, as packaged by rapidocr)
     and extract the 6625-token CTC dictionary embedded in the rec model metadata.
  4. Verify every model with onnxruntime and write ocr_models_manifest.json (SHA-256).

Usage (from repo root):  python mobile/scripts/prepare_ocr_onnx_models.py
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import sys
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import rapidocr_onnxruntime
from PIL import Image

sys.stdout.reconfigure(encoding="utf-8")

REPO_ROOT = Path(__file__).resolve().parents[2]
MANIFEST = REPO_ROOT / "datasets" / "demo" / "ocr" / "manifest.jsonl"
DEMO_DIR = REPO_ROOT / "datasets" / "demo"
OUT_MODELS = REPO_ROOT / "mobile" / "assets" / "models"
OUT_SAMPLES = REPO_ROOT / "mobile" / "assets" / "ocr_samples"
CLASSES = ["ingredients", "allergens", "nutrition"]
HOLDOUT_GROUPS = ["rice-partial", "oat-verify", "spice-decimal"]
IMGSZ = 320


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(65536):
            h.update(chunk)
    return h.hexdigest()


def build_yolo_dataset(work: Path) -> dict:
    entries = [json.loads(l) for l in MANIFEST.read_text(encoding="utf-8").splitlines() if l.strip()]
    for split in ("train", "val"):
        (work / "images" / split).mkdir(parents=True, exist_ok=True)
        (work / "labels" / split).mkdir(parents=True, exist_ok=True)
    counts = {"train": 0, "val": 0}
    for e in entries:
        split = "val" if e["group_id"] in HOLDOUT_GROUPS else "train"
        stem = Path(e["path"]).stem
        src = DEMO_DIR / e["path"]
        shutil.copyfile(src, work / "images" / split / f"{stem}.png")
        w, h = e["width"], e["height"]
        lines = []
        for r in e["regions"]:
            x1, y1, x2, y2 = r["bbox_xyxy_px"]
            x1, x2 = max(0, x1), min(w, x2)
            y1, y2 = max(0, y1), min(h, y2)
            cx, cy = (x1 + x2) / 2 / w, (y1 + y2) / 2 / h
            bw, bh = (x2 - x1) / w, (y2 - y1) / h
            lines.append(f"{CLASSES.index(r['region'])} {cx:.6f} {cy:.6f} {bw:.6f} {bh:.6f}")
        (work / "labels" / split / f"{stem}.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
        counts[split] += 1
    yaml_path = work / "data.yaml"
    yaml_path.write_text(
        f"path: {work.as_posix()}\ntrain: images/train\nval: images/val\nnames:\n"
        + "".join(f"  {i}: {n}\n" for i, n in enumerate(CLASSES)),
        encoding="utf-8",
    )
    return {"yaml": yaml_path, "counts": counts}


def iou(a, b) -> float:
    ix1, iy1, ix2, iy2 = max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])
    inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
    ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / ua if ua > 0 else 0.0


def letterbox(img: Image.Image, size: int):
    w, h = img.size
    scale = min(size / w, size / h)
    nw, nh = round(w * scale), round(h * scale)
    resized = img.resize((nw, nh), Image.BILINEAR)
    canvas = Image.new("RGB", (size, size), (114, 114, 114))
    pad_x, pad_y = (size - nw) // 2, (size - nh) // 2
    canvas.paste(resized, (pad_x, pad_y))
    arr = np.asarray(canvas, dtype=np.float32) / 255.0
    return arr.transpose(2, 0, 1)[None], scale, pad_x, pad_y


def nms(boxes, scores, thr=0.45):
    order = sorted(range(len(boxes)), key=lambda i: -scores[i])
    keep = []
    while order:
        i = order.pop(0)
        keep.append(i)
        order = [j for j in order if iou(boxes[i], boxes[j]) < thr]
    return keep


def decode_yolo(out: np.ndarray, scale, pad_x, pad_y, w, h, conf=0.25):
    pred = out[0].T  # [anchors, 4+nc]
    best = {}
    for c in range(len(CLASSES)):
        sc = pred[:, 4 + c]
        idx = np.where(sc >= conf)[0]
        boxes, scores = [], []
        for i in idx:
            cx, cy, bw, bh = pred[i, :4]
            x1 = (cx - bw / 2 - pad_x) / scale
            y1 = (cy - bh / 2 - pad_y) / scale
            x2 = (cx + bw / 2 - pad_x) / scale
            y2 = (cy + bh / 2 - pad_y) / scale
            boxes.append([max(0, x1), max(0, y1), min(w, x2), min(h, y2)])
            scores.append(float(sc[i]))
        keep = nms(boxes, scores)
        if keep:
            best[CLASSES[c]] = (boxes[keep[0]], scores[keep[0]])
    return best


def evaluate_yolo_onnx(onnx_path: Path) -> dict:
    sess = ort.InferenceSession(str(onnx_path), providers=["CPUExecutionProvider"])
    in_name = sess.get_inputs()[0].name
    entries = [json.loads(l) for l in MANIFEST.read_text(encoding="utf-8").splitlines() if l.strip()]
    rows = []
    for split_name, groups in (("holdout", HOLDOUT_GROUPS), ("train", None)):
        ious, missing, total = [], 0, 0
        for e in entries:
            in_hold = e["group_id"] in HOLDOUT_GROUPS
            if (split_name == "holdout") != in_hold:
                continue
            img = Image.open(DEMO_DIR / e["path"]).convert("RGB")
            tensor, scale, px, py = letterbox(img, IMGSZ)
            out = sess.run(None, {in_name: tensor})[0]
            det = decode_yolo(out, scale, px, py, e["width"], e["height"])
            for r in e["regions"]:
                total += 1
                if r["region"] in det:
                    ious.append(iou(det[r["region"]][0], r["bbox_xyxy_px"]))
                else:
                    missing += 1
                    ious.append(0.0)
        rows.append(
            {
                "split": split_name,
                "regions": total,
                "missing": missing,
                "mean_iou": round(float(np.mean(ious)), 4),
                "iou_ge_0_5": round(float(np.mean([v >= 0.5 for v in ious])), 4),
                "iou_ge_0_7": round(float(np.mean([v >= 0.7 for v in ious])), 4),
            }
        )
    return {r["split"]: r for r in rows}


def train_and_export(work: Path, epochs: int) -> Path:
    from ultralytics import YOLO

    ds = build_yolo_dataset(work)
    print("YOLO dataset:", ds["counts"])
    model = YOLO("yolov8n.pt")
    model.train(
        data=str(ds["yaml"]),
        imgsz=IMGSZ,
        epochs=epochs,
        batch=8,
        device="cpu",
        workers=0,
        fliplr=0.0,
        flipud=0.0,
        degrees=3.0,
        hsv_v=0.4,
        patience=epochs,
        project=str(work / "runs"),
        name="label_regions",
        exist_ok=True,
        seed=7,
        deterministic=True,
        plots=False,
        verbose=False,
    )
    last = work / "runs" / "label_regions" / "weights" / "last.pt"
    exported = YOLO(str(last)).export(format="onnx", imgsz=IMGSZ, opset=12, simplify=False, dynamic=False)
    return Path(exported)


def inspect_onnx(path: Path) -> dict:
    m = onnx.load(str(path))
    def dims(t):
        return [d.dim_value if d.dim_value else d.dim_param for d in t.type.tensor_type.shape.dim]
    return {
        "opset": max(o.version for o in m.opset_import),
        "inputs": [{"name": i.name, "shape": dims(i)} for i in m.graph.input],
        "outputs": [{"name": o.name, "shape": dims(o)} for o in m.graph.output],
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--work-dir", default=str(REPO_ROOT / "mobile" / ".ocr_work"))
    ap.add_argument("--epochs", type=int, default=60)
    ap.add_argument("--skip-train", action="store_true", help="reuse existing exported onnx in work dir")
    args = ap.parse_args()
    work = Path(args.work_dir)
    work.mkdir(parents=True, exist_ok=True)
    OUT_MODELS.mkdir(parents=True, exist_ok=True)
    OUT_SAMPLES.mkdir(parents=True, exist_ok=True)

    yolo_target = OUT_MODELS / "yolov8n_label_regions.onnx"
    if args.skip_train and yolo_target.exists():
        print("reusing", yolo_target)
    else:
        exported = train_and_export(work, args.epochs)
        shutil.copyfile(exported, yolo_target)

    pkg = Path(rapidocr_onnxruntime.__file__).parent / "models"
    for name in ("ch_PP-OCRv4_det_infer.onnx", "ch_PP-OCRv4_rec_infer.onnx"):
        shutil.copyfile(pkg / name, OUT_MODELS / name)

    rec = onnx.load(str(OUT_MODELS / "ch_PP-OCRv4_rec_infer.onnx"))
    meta = {p.key: p.value for p in rec.metadata_props}
    keys = meta["character"].splitlines()
    # CTC: index 0 = blank, then dictionary, then trailing space token
    ctc_tokens = ["blank"] + keys + [" "]
    keys_path = OUT_MODELS / "ppocr_v4_keys.json"
    keys_path.write_text(json.dumps(keys, ensure_ascii=False), encoding="utf-8")
    print("dict tokens:", len(keys), "ctc vocab:", len(ctc_tokens))

    for name in ("oat-verify-glare.png", "rice-partial-clean.png"):
        shutil.copyfile(DEMO_DIR / "ocr" / name, OUT_SAMPLES / name)

    # Verification with onnxruntime
    yolo_eval = evaluate_yolo_onnx(yolo_target)
    print("YOLO ONNX eval:", json.dumps(yolo_eval, indent=2))

    files = {
        "yolov8n_label_regions.onnx": {
            "role": "label_region_detector",
            "framework": "Ultralytics YOLOv8n (3 classes: ingredients, allergens, nutrition)",
            "license": "AGPL-3.0 (Ultralytics)",
            "input_size": IMGSZ,
            "training": {
                "train_groups": sorted({json.loads(l)["group_id"] for l in MANIFEST.read_text(encoding="utf-8").splitlines() if l.strip()} - set(HOLDOUT_GROUPS)),
                "holdout_groups": HOLDOUT_GROUPS,
                "checkpoint": "last epoch (no holdout-based selection)",
                "epochs": args.epochs,
            },
            "holdout_eval_onnxruntime": yolo_eval,
        },
        "ch_PP-OCRv4_det_infer.onnx": {
            "role": "text_line_detector",
            "framework": "PaddleOCR PP-OCRv4 det (via rapidocr_onnxruntime)",
            "license": "Apache-2.0 (PaddleOCR)",
        },
        "ch_PP-OCRv4_rec_infer.onnx": {
            "role": "text_line_recognizer",
            "framework": "PaddleOCR PP-OCRv4 rec (via rapidocr_onnxruntime)",
            "license": "Apache-2.0 (PaddleOCR)",
            "dictionary": "ppocr_v4_keys.json",
            "note": "Dictionary is the ch_PP-OCRv4 character set embedded in model metadata; Vietnamese diacritics outside the set are folded to base letters (downstream SCAN-04 reconciles against verified catalog fields).",
        },
        "ppocr_v4_keys.json": {"role": "ctc_dictionary", "tokens": len(keys), "ctc_vocab_size": len(ctc_tokens)},
    }
    for name, info in files.items():
        p = OUT_MODELS / name
        info["size_bytes"] = p.stat().st_size
        info["sha256"] = sha256_file(p)
        if name.endswith(".onnx"):
            info["graph"] = inspect_onnx(p)
            ort.InferenceSession(str(p), providers=["CPUExecutionProvider"])  # load check
    samples = {}
    for name in ("oat-verify-glare.png", "rice-partial-clean.png"):
        p = OUT_SAMPLES / name
        samples[name] = {"size_bytes": p.stat().st_size, "sha256": sha256_file(p)}

    manifest = {
        "manifest_version": 1,
        "model_version": "yolov8n-label-regions+ppocr-v4-ch-det-rec/part2",
        "files": files,
        "samples": samples,
        "licenses_note": "Ultralytics YOLOv8 weights are AGPL-3.0; PaddleOCR models are Apache-2.0. Review distribution obligations before any public release.",
    }
    (OUT_MODELS / "ocr_models_manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    print("wrote manifest")


if __name__ == "__main__":
    main()
