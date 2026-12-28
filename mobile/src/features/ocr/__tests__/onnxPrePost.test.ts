import crypto from 'crypto';
import fs from 'fs';
import { encode as encodeJpeg } from 'jpeg-js';
import path from 'path';

import {
  RgbaImage,
  applyExifOrientation,
  base64ToUint8Array,
  buildPaddleDetTensor,
  buildPaddleRecTensor,
  buildYoloLetterboxTensor,
  computeRegionVisualStats,
  decodeImageBytes,
  readJpegExifOrientation,
} from '../imagePreprocess';
import { extractFieldsFromRegion, foldVietnamese } from '../ocrPipeline';
import { OcrRegionObservation } from '../ocrTypes';
import {
  decodeCtcLogits,
  decodeDetProbabilityMap,
  decodeYolov8Detections,
  groupBoxesIntoRows,
} from '../onnxPostprocess';

const MOBILE_ROOT = path.resolve(__dirname, '../../../..');
const REPO_ROOT = path.resolve(MOBILE_ROOT, '..');

function solid(w: number, h: number, rgb: [number, number, number]): RgbaImage {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    data[i * 4] = rgb[0];
    data[i * 4 + 1] = rgb[1];
    data[i * 4 + 2] = rgb[2];
    data[i * 4 + 3] = 255;
  }
  return { width: w, height: h, data };
}

describe('image decoding', () => {
  test('base64ToUint8Array matches Buffer for arbitrary bytes', () => {
    const raw = crypto.randomBytes(1001);
    const out = base64ToUint8Array(raw.toString('base64'));
    expect(Buffer.from(out).equals(raw)).toBe(true);
  });

  test('decodes the real bundled PNG samples to 1080x760 RGBA', () => {
    for (const name of ['oat-verify-glare.png', 'rice-partial-clean.png']) {
      const bytes = new Uint8Array(fs.readFileSync(path.join(MOBILE_ROOT, 'assets/ocr_samples', name)));
      const img = decodeImageBytes(bytes);
      expect(img.width).toBe(1080);
      expect(img.height).toBe(760);
      expect(img.data.length).toBe(1080 * 760 * 4);
    }
  });

  test('bundled samples are byte-identical to the demo dataset images', () => {
    for (const name of ['oat-verify-glare.png', 'rice-partial-clean.png']) {
      const a = fs.readFileSync(path.join(MOBILE_ROOT, 'assets/ocr_samples', name));
      const b = fs.readFileSync(path.join(REPO_ROOT, 'datasets/demo/ocr', name));
      expect(a.equals(b)).toBe(true);
    }
  });

  test('decodes JPEG (camera format) and keeps colors approximately', () => {
    const src = solid(32, 24, [200, 40, 20]);
    const jpg = encodeJpeg({ width: 32, height: 24, data: Buffer.from(src.data) }, 95);
    const img = decodeImageBytes(new Uint8Array(jpg.data));
    expect(img.width).toBe(32);
    expect(img.height).toBe(24);
    expect(Math.abs(img.data[0] - 200)).toBeLessThan(8);
    expect(Math.abs(img.data[1] - 40)).toBeLessThan(8);
  });

  test('rejects unknown formats', () => {
    expect(() => decodeImageBytes(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).toThrow();
  });
});

describe('EXIF orientation', () => {
  const exifJpegHeader = (orientation: number) =>
    new Uint8Array([
      0xff, 0xd8, 0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // APP1 "Exif"
      0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // TIFF big-endian, IFD at 8
      0x00, 0x01, // one entry
      0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, // next IFD
      0xff, 0xd9,
    ]);

  test('reads orientation tag from APP1', () => {
    expect(readJpegExifOrientation(exifJpegHeader(6))).toBe(6);
    expect(readJpegExifOrientation(exifJpegHeader(3))).toBe(3);
    expect(readJpegExifOrientation(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))).toBe(1);
  });

  test('rotate 90 CW maps top-left pixel to top-right and swaps dimensions', () => {
    const img = solid(4, 2, [0, 0, 0]);
    img.data[0] = 255; // top-left red marker
    const rotated = applyExifOrientation(img, 6);
    expect(rotated.width).toBe(2);
    expect(rotated.height).toBe(4);
    const topRight = (0 * 2 + 1) * 4;
    expect(rotated.data[topRight]).toBe(255);
  });

  test('orientation 3 rotates 180 degrees', () => {
    const img = solid(3, 2, [0, 0, 0]);
    img.data[0] = 255;
    const rotated = applyExifOrientation(img, 3);
    const bottomRight = (1 * 3 + 2) * 4;
    expect(rotated.data[bottomRight]).toBe(255);
  });
});

describe('tensor builders', () => {
  test('YOLO letterbox keeps aspect ratio with gray padding', () => {
    const img = solid(1080, 760, [255, 255, 255]);
    const lb = buildYoloLetterboxTensor(img, 320);
    expect(lb.tensor.length).toBe(3 * 320 * 320);
    expect(lb.scale).toBeCloseTo(320 / 1080, 5);
    expect(lb.padX).toBe(0);
    expect(lb.padY).toBeGreaterThan(0);
    expect(lb.tensor[0]).toBeCloseTo(114 / 255, 5); // padded corner
    const center = 160 * 320 + 160;
    expect(lb.tensor[center]).toBeCloseTo(1, 3);
  });

  test('PP-OCR det tensor: multiples of 32, BGR ImageNet normalization', () => {
    const img = solid(1080, 760, [255, 0, 0]); // pure red
    const det = buildPaddleDetTensor(img, [75, 200, 1005, 306]);
    expect(det.detW % 32).toBe(0);
    expect(det.detH % 32).toBe(0);
    expect(det.tensor.length).toBe(3 * det.detW * det.detH);
    const plane = det.detW * det.detH;
    expect(det.tensor[0]).toBeCloseTo((0 / 255 - 0.485) / 0.229, 3); // B channel
    expect(det.tensor[2 * plane]).toBeCloseTo((1 - 0.406) / 0.225, 3); // R channel
  });

  test('PP-OCR rec tensor has height 48 and [-1, 1] range', () => {
    const img = solid(400, 200, [255, 255, 255]);
    const rec = buildPaddleRecTensor(img, [10, 10, 310, 40]);
    expect(rec.recH).toBe(48);
    expect(rec.recW).toBe(Math.ceil((48 * 300) / 30));
    expect(rec.tensor[0]).toBeCloseTo(1, 3);
  });
});

describe('real glare / blur statistics (TC-05)', () => {
  const glareImg = decodeImageBytes(
    new Uint8Array(fs.readFileSync(path.join(MOBILE_ROOT, 'assets/ocr_samples/oat-verify-glare.png'))),
  );
  const cleanImg = decodeImageBytes(
    new Uint8Array(fs.readFileSync(path.join(MOBILE_ROOT, 'assets/ocr_samples/rice-partial-clean.png'))),
  );

  test('washed-out allergen band exceeds the allergen glare limit, readable nutrition does not', () => {
    const allergens = computeRegionVisualStats(glareImg, [75, 328, 1005, 416]);
    const nutrition = computeRegionVisualStats(glareImg, [75, 439, 1005, 700]);
    expect(allergens.glareRatio).toBeGreaterThan(0.25);
    expect(nutrition.glareRatio).toBeLessThan(0.3);
    expect(nutrition.blurVariance).toBeGreaterThan(35);
  });

  test('clean image regions stay under the glare limits and are sharp', () => {
    for (const box of [
      [75, 200, 1005, 306],
      [75, 328, 1005, 416],
      [75, 439, 1005, 700],
    ] as const) {
      const s = computeRegionVisualStats(cleanImg, [...box]);
      expect(s.glareRatio).toBeLessThan(0.25);
      expect(s.blurVariance).toBeGreaterThan(100);
    }
  });

  test('a blurred copy has a much lower Laplacian variance than the sharp region', () => {
    const w = 200;
    const h = 100;
    const sharp = solid(w, h, [255, 255, 255]);
    for (let x = 0; x < w; x += 4) {
      for (let y = 0; y < h; y += 1) {
        const i = (y * w + x) * 4;
        sharp.data[i] = sharp.data[i + 1] = sharp.data[i + 2] = 0;
      }
    }
    const blurred = solid(w, h, [128, 128, 128]);
    const sSharp = computeRegionVisualStats(sharp, [0, 0, w, h]);
    const sBlur = computeRegionVisualStats(blurred, [0, 0, w, h]);
    expect(sSharp.blurVariance).toBeGreaterThan(1000);
    expect(sBlur.blurVariance).toBeLessThan(1);
  });
});

describe('YOLOv8 / DB / CTC post-processing', () => {
  test('decodeYolov8Detections maps letterboxed boxes back to image pixels and applies NMS', () => {
    const numAnchors = 3;
    // channel-major: cx, cy, w, h, c0, c1, c2
    const out = new Float32Array(7 * numAnchors);
    const set = (ch: number, i: number, v: number) => {
      out[ch * numAnchors + i] = v;
    };
    // anchor 0: nutrition box in letterbox space (scale 0.5, padY 10): image box 100..300 x 200..400
    set(0, 0, 100 * 0.5 + 100 * 0.5); // cx_img=200 -> 100 ; here cx = (x1+x2)/2*0.5
    set(0, 0, 200 * 0.5);
    set(1, 0, 300 * 0.5 + 10);
    set(2, 0, 200 * 0.5);
    set(3, 0, 200 * 0.5);
    set(6, 0, 0.9);
    // anchor 1: overlapping lower-score duplicate
    set(0, 1, 200 * 0.5 + 2);
    set(1, 1, 300 * 0.5 + 10);
    set(2, 1, 200 * 0.5);
    set(3, 1, 200 * 0.5);
    set(6, 1, 0.6);
    // anchor 2: below threshold
    set(5, 2, 0.1);
    const dets = decodeYolov8Detections(out, numAnchors, { scale: 0.5, padX: 0, padY: 10 }, 1000, 800);
    expect(dets).toHaveLength(1);
    expect(dets[0].region).toBe('nutrition');
    expect(dets[0].bbox).toEqual([100, 200, 300, 400]);
    expect(dets[0].score).toBeCloseTo(0.9, 3);
  });

  test('decodeDetProbabilityMap finds text bands, unclips them and orders top-to-bottom', () => {
    const w = 128;
    const h = 96;
    const prob = new Float32Array(w * h);
    const fill = (x1: number, y1: number, x2: number, y2: number, v: number) => {
      for (let y = y1; y < y2; y += 1) for (let x = x1; x < x2; x += 1) prob[y * w + x] = v;
    };
    fill(10, 60, 110, 72, 0.9); // lower line
    fill(10, 10, 100, 22, 0.85); // upper line
    fill(5, 85, 8, 87, 0.95); // speck below min size
    const boxes = decodeDetProbabilityMap(prob, w, h);
    expect(boxes).toHaveLength(2);
    expect(boxes[0].box[1]).toBeLessThan(boxes[1].box[1]);
    expect(boxes[0].box[0]).toBeLessThan(10); // unclip expanded left
    expect(boxes[0].box[2]).toBeGreaterThan(100);
  });

  test('groupBoxesIntoRows joins table cells that share a row', () => {
    const rows = groupBoxesIntoRows([
      { box: [200, 10, 260, 30] as [number, number, number, number], id: 'value' },
      { box: [10, 12, 120, 32] as [number, number, number, number], id: 'name' },
      { box: [10, 60, 120, 80] as [number, number, number, number], id: 'next' },
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0].items.map((i) => i.id)).toEqual(['name', 'value']);
  });

  test('decodeCtcLogits collapses repeats, drops blanks and maps the space token', () => {
    const keys = ['a', 'b'];
    const vocab = keys.length + 2; // blank, a, b, space
    const steps = [1, 1, 0, 1, 3, 2, 2, 0];
    const logits = new Float32Array(steps.length * vocab);
    steps.forEach((idx, t) => {
      logits[t * vocab + idx] = 0.9;
    });
    const res = decodeCtcLogits(logits, steps.length, vocab, keys);
    expect(res.text).toBe('aa b');
    expect(res.confidence).toBeCloseTo(0.9, 3);
  });
});

describe('diacritic-tolerant nutrient extraction', () => {
  const obs = (lines: string[]): OcrRegionObservation => ({
    region: 'nutrition',
    status: 'clear',
    usable: true,
    bbox: [0, 0, 100, 100],
    confidence: 0.95,
    glare_ratio: 0,
    blur_variance: 500,
    raw_text: lines.join('\n'),
    lines: lines.map((text) => ({ text, confidence: 0.95, bbox: [0, 0, 10, 10] as [number, number, number, number] })),
    retake_reason: null,
    evidence: { source_type: 'ocr_image', scan_id: 's', image_id: 'i', version: 1, region: 'nutrition_table' },
  });

  test('foldVietnamese strips tone marks and đ', () => {
    expect(foldVietnamese('Chất đạm: Đường')).toBe('chat dam: duong');
  });

  test('reads values from folded OCR output (recognizer dictionary lacks some tone marks)', () => {
    const fields = extractFieldsFromRegion(
      obs(['Theo 100 g', 'Natri: 5,5 mg', 'Chat dam: 8 g', 'Nang luong 360,2 kcal', 'Duong tong so 0,0 g']),
    );
    const byKey = Object.fromEntries(fields.map((f) => [f.field_key, f]));
    expect(byKey.sodium_mg.value).toBe('5.5');
    expect(byKey.protein_g.value).toBe('8');
    expect(byKey.energy_kcal.value).toBe('360.2');
    expect(byKey.energy_kcal.unit).toBe('kcal');
    expect(byKey.total_sugars_g.value).toBe('0.0');
    expect(byKey.sodium_mg.basis?.kind).toBe('per_100g');
  });

  test('letter O mistaken for zero never becomes a verified number', () => {
    const fields = extractFieldsFromRegion(obs(['Natri: 4O0 mg']));
    expect(fields[0].status).toBe('needs_verification');
    expect(fields[0].value).toBeNull();
  });
});
