"""Generate Vietnamese regression labels and EAN-13 cards for the demo fixtures."""
from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

DATASET = Path(__file__).resolve().parents[1] / "demo"
L_CODES = (
    "0001101", "0011001", "0010011", "0111101", "0100011",
    "0110001", "0101111", "0111011", "0110111", "0001011",
)
PARITIES = (
    "LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG",
    "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL",
)
WIDTH, HEIGHT = 1080, 760


def load_font(size, override):
    windows_font = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts" / "arial.ttf"
    for path in filter(None, (override, str(windows_font), "DejaVuSans.ttf",
                             "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf")):
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue
    raise RuntimeError("Pass --font with a Unicode font supporting Vietnamese.")


def encode_ean13(code):
    if len(code) != 13 or not code.isascii() or not code.isdigit():
        raise ValueError(f"Not EAN-13: {code}")
    if sum(int(n) * (1 if i % 2 == 0 else 3) for i, n in enumerate(code)) % 10:
        raise ValueError(f"Invalid EAN-13 check digit: {code}")

    def right(number):
        return L_CODES[int(number)].translate(str.maketrans("01", "10"))

    left = "".join(L_CODES[int(n)] if p == "L" else right(n)[::-1]
                   for n, p in zip(code[1:7], PARITIES[int(code[0])]))
    return "101" + left + "01010" + "".join(map(right, code[7:])) + "101"


def barcode_card(code, title, font):
    image = Image.new("RGB", (860, 320), "white")
    draw = ImageDraw.Draw(image)
    draw.text((42, 24), title, font=font(27), fill="#15253c")
    draw.text((42, 61), "Mã vạch giả lập chỉ dùng cho kiểm thử", font=font(21), fill="#344c66")
    for index, bit in enumerate(encode_ean13(code)):
        if bit == "1":
            x = 90 + index * 7
            draw.rectangle((x, 110, x + 6, 237), fill="black")
    draw.text((233, 251), " ".join(code), font=font(27), fill="black")
    return image


def draw_label(product, font):
    image = Image.new("RGB", (WIDTH, HEIGHT), "#fcfbf8")
    draw = ImageDraw.Draw(image)
    draw.rectangle((38, 38, WIDTH - 38, HEIGHT - 38), outline="#35576b", width=3, fill="white")
    draw.text((66, 65), product["name"], font=font(39), fill="#15253c")
    draw.text((68, 123), f"Mẫu giả lập · {product['pack']} · GTIN {product['gtin13']}",
              font=font(25), fill="#35576b")
    allergens = product.get("label_allergens", product["declared_allergens"])
    basis = product["measure_basis"]
    nutrients = dict(product["nutrients"], **product.get("label_override", {}))
    names = {"sodium_mg": "Natri", "carbohydrate_g": "Carbohydrate",
             "protein_g": "Chất đạm", "potassium_mg": "Kali"}
    lines = ["GIÁ TRỊ DINH DƯỠNG", "Theo " + basis.get("display", f"{basis['amount']} {basis['unit']}")]
    for key, value in nutrients.items():
        if value is not None:
            unit = "mg" if key.endswith("_mg") else "g"
            lines.append(f"{names[key]}: {value.replace('.', ',')} {unit}")
    regions = []
    for tag, bounds, text in (
        ("ingredients", [75, 200, 1005, 306], ["THÀNH PHẦN", product["ingredients"]]),
        ("allergens", [75, 328, 1005, 416], [item["text"] for item in allergens]),
        ("nutrition", [75, 439, 1005, 700], lines),
    ):
        if not text:
            continue
        draw.rectangle(tuple(bounds), outline="#35576b", width=2, fill="#f5f9fa")
        for i, line in enumerate(text):
            draw.text((bounds[0] + 18, bounds[1] + 13 + i * 38), line, font=font(27), fill="#131e25")
        regions.append({"region": tag, "bbox_xyxy_px": bounds, "lines": text, "visibility": "clear"})
    return image, regions


def rotated_box(box, angle):
    theta = math.radians(angle)
    cx, cy = WIDTH / 2, HEIGHT / 2
    x1, y1, x2, y2 = box
    points = []
    for x, y in ((x1, y1), (x2, y1), (x2, y2), (x1, y2)):
        dx, dy = x - cx, y - cy
        points.append((cx + dx * math.cos(theta) + dy * math.sin(theta),
                       cy - dx * math.sin(theta) + dy * math.cos(theta)))
    return [max(0, math.floor(min(x for x, _ in points))),
            max(0, math.floor(min(y for _, y in points))),
            min(WIDTH, math.ceil(max(x for x, _ in points))),
            min(HEIGHT, math.ceil(max(y for _, y in points)))]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--font", help="Unicode TrueType font.")
    args = parser.parse_args()

    def font(size):
        return load_font(size, args.font)

    catalog = json.loads((DATASET / "catalog.json").read_text(encoding="utf-8"))
    barcode_dir, image_dir = DATASET / "barcodes", DATASET / "ocr"
    barcode_dir.mkdir(exist_ok=True)
    image_dir.mkdir(exist_ok=True)
    records = []
    for product in catalog["products"]:
        ref = product["id"]
        barcode_card(product["gtin13"], product["name"], font).save(barcode_dir / f"{ref}.png")
        clear, regions = draw_label(product, font)
        damaged = "allergens" if any(r["region"] == "allergens" for r in regions) else "nutrition"
        for variant in ("clean", "skew", "glare"):
            image = clear.copy()
            annotations = [r.copy() for r in regions]
            if variant == "skew":
                image = image.rotate(7, resample=Image.Resampling.BICUBIC, fillcolor="#fcfbf8")
                for region in annotations:
                    region["bbox_xyxy_px"] = rotated_box(region["bbox_xyxy_px"], 7)
            if variant == "glare":
                for region in annotations:
                    if region["region"] == damaged:
                        ImageDraw.Draw(image).rectangle(tuple(region["bbox_xyxy_px"]), fill="white")
                        region["visibility"] = "occluded"
            filename = f"{ref}-{variant}.png"
            image.save(image_dir / filename, optimize=True)
            records.append({"product_id": ref, "group_id": ref, "gtin13": product["gtin13"],
                            "path": f"ocr/{filename}", "variant": variant, "width": WIDTH,
                            "height": HEIGHT, "synthetic": True, "intended_use": "regression",
                            "regions": annotations})
    unknown = catalog["unknown_code"]["gtin13"]
    barcode_card(unknown, "Sản phẩm chưa có trong kho", font).save(barcode_dir / "not-found.png")
    (image_dir / "manifest.jsonl").write_text(
        "".join(json.dumps(record, ensure_ascii=False) + "\n" for record in records),
        encoding="utf-8", newline="\n")
    print(f"Generated {len(records)} label images and {len(catalog['products']) + 1} barcode cards.")


if __name__ == "__main__":
    main()
