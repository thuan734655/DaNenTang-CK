import { OcrBoundingBox, OcrRegionKind } from './ocrTypes';

/**
 * Pure TypeScript post-processing for YOLOv8 region detection and PP-OCRv4 det/rec outputs.
 * No native imports (Jest-testable).
 */

export const YOLO_CLASS_ORDER: OcrRegionKind[] = ['ingredients', 'allergens', 'nutrition'];

export interface RegionDetection {
  region: OcrRegionKind;
  bbox: OcrBoundingBox;
  score: number;
}

function boxIou(a: OcrBoundingBox, b: OcrBoundingBox): number {
  const ix1 = Math.max(a[0], b[0]);
  const iy1 = Math.max(a[1], b[1]);
  const ix2 = Math.min(a[2], b[2]);
  const iy2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
  const ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter;
  return ua > 0 ? inter / ua : 0;
}

/**
 * Decode a YOLOv8 head output laid out as [1, 4 + numClasses, numAnchors] (channel-major).
 * Returns the single best non-overlapping box per region class, in original image pixels.
 */
export function decodeYolov8Detections(
  output: ArrayLike<number>,
  numAnchors: number,
  letterbox: { scale: number; padX: number; padY: number },
  imageWidth: number,
  imageHeight: number,
  options?: { confThreshold?: number; iouThreshold?: number; classes?: OcrRegionKind[] },
): RegionDetection[] {
  const conf = options?.confThreshold ?? 0.25;
  const iouThr = options?.iouThreshold ?? 0.45;
  const classes = options?.classes ?? YOLO_CLASS_ORDER;
  const results: RegionDetection[] = [];

  for (let c = 0; c < classes.length; c += 1) {
    const candidates: Array<{ box: OcrBoundingBox; score: number }> = [];
    const clsOffset = (4 + c) * numAnchors;
    for (let i = 0; i < numAnchors; i += 1) {
      const score = output[clsOffset + i];
      if (score < conf) continue;
      const cx = output[i];
      const cy = output[numAnchors + i];
      const bw = output[2 * numAnchors + i];
      const bh = output[3 * numAnchors + i];
      const x1 = (cx - bw / 2 - letterbox.padX) / letterbox.scale;
      const y1 = (cy - bh / 2 - letterbox.padY) / letterbox.scale;
      const x2 = (cx + bw / 2 - letterbox.padX) / letterbox.scale;
      const y2 = (cy + bh / 2 - letterbox.padY) / letterbox.scale;
      candidates.push({
        box: [
          Math.max(0, x1),
          Math.max(0, y1),
          Math.min(imageWidth, x2),
          Math.min(imageHeight, y2),
        ],
        score,
      });
    }
    candidates.sort((a, b) => b.score - a.score);
    const kept: Array<{ box: OcrBoundingBox; score: number }> = [];
    for (const cand of candidates) {
      if (cand.box[2] - cand.box[0] < 4 || cand.box[3] - cand.box[1] < 4) continue;
      if (kept.every((k) => boxIou(k.box, cand.box) < iouThr)) {
        kept.push(cand);
      }
    }
    if (kept.length > 0) {
      results.push({
        region: classes[c],
        bbox: kept[0].box.map((v) => Math.round(v)) as OcrBoundingBox,
        score: Number(kept[0].score.toFixed(4)),
      });
    }
  }
  return results;
}

export interface DetBox {
  /** Detector-space box [x1, y1, x2, y2] after unclip. */
  box: OcrBoundingBox;
  score: number;
}

/**
 * DB post-processing on a [1,1,H,W] probability map: threshold -> 4-connected components ->
 * mean-probability score filter -> unclip (distance = area * ratio / perimeter) -> boxes.
 */
export function decodeDetProbabilityMap(
  prob: ArrayLike<number>,
  width: number,
  height: number,
  options?: {
    binThreshold?: number;
    boxThreshold?: number;
    unclipRatio?: number;
    minSize?: number;
    maxBoxes?: number;
  },
): DetBox[] {
  const binThr = options?.binThreshold ?? 0.3;
  const boxThr = options?.boxThreshold ?? 0.5;
  const unclip = options?.unclipRatio ?? 1.6;
  const minSize = options?.minSize ?? 3;
  const maxBoxes = options?.maxBoxes ?? 60;

  const total = width * height;
  const visited = new Uint8Array(total);
  const stack = new Int32Array(total);
  const boxes: DetBox[] = [];

  for (let start = 0; start < total; start += 1) {
    if (visited[start] || prob[start] <= binThr) continue;
    let sp = 0;
    stack[sp] = start;
    sp += 1;
    visited[start] = 1;
    let minX = width;
    let minY = height;
    let maxX = 0;
    let maxY = 0;
    while (sp > 0) {
      sp -= 1;
      const p = stack[sp];
      const x = p % width;
      const y = (p - x) / width;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x > 0 && !visited[p - 1] && prob[p - 1] > binThr) {
        visited[p - 1] = 1;
        stack[sp] = p - 1;
        sp += 1;
      }
      if (x < width - 1 && !visited[p + 1] && prob[p + 1] > binThr) {
        visited[p + 1] = 1;
        stack[sp] = p + 1;
        sp += 1;
      }
      if (y > 0 && !visited[p - width] && prob[p - width] > binThr) {
        visited[p - width] = 1;
        stack[sp] = p - width;
        sp += 1;
      }
      if (y < height - 1 && !visited[p + width] && prob[p + width] > binThr) {
        visited[p + width] = 1;
        stack[sp] = p + width;
        sp += 1;
      }
    }

    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    if (Math.min(bw, bh) < minSize) continue;
    // score over the component's bounding rectangle (matches DB "fast" box score)
    let rectSum = 0;
    for (let y = minY; y <= maxY; y += 1) {
      const row = y * width;
      for (let x = minX; x <= maxX; x += 1) {
        rectSum += prob[row + x];
      }
    }
    const score = rectSum / (bw * bh);
    if (score < boxThr) continue;

    const dist = (bw * bh * unclip) / (2 * (bw + bh));
    const x1 = Math.max(0, minX - dist);
    const y1 = Math.max(0, minY - dist);
    const x2 = Math.min(width, maxX + 1 + dist);
    const y2 = Math.min(height, maxY + 1 + dist);
    if (Math.min(x2 - x1, y2 - y1) < minSize + 2) continue;
    boxes.push({ box: [x1, y1, x2, y2], score: Number(score.toFixed(4)) });
  }

  boxes.sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);
  return boxes.slice(0, maxBoxes);
}

export interface TextRowGroup<T extends { box: OcrBoundingBox }> {
  items: T[];
  box: OcrBoundingBox;
}

/** Group boxes that sit on the same visual row (>=50% vertical overlap) and order them. */
export function groupBoxesIntoRows<T extends { box: OcrBoundingBox }>(
  items: T[],
): Array<TextRowGroup<T>> {
  const sorted = [...items].sort(
    (a, b) => (a.box[1] + a.box[3]) / 2 - (b.box[1] + b.box[3]) / 2,
  );
  const rows: Array<TextRowGroup<T>> = [];
  for (const item of sorted) {
    const h = item.box[3] - item.box[1];
    const cy = (item.box[1] + item.box[3]) / 2;
    const row = rows.find((r) => {
      const rh = r.box[3] - r.box[1];
      const rcy = (r.box[1] + r.box[3]) / 2;
      const overlap = Math.min(r.box[3], item.box[3]) - Math.max(r.box[1], item.box[1]);
      return overlap >= 0.5 * Math.min(h, rh) && Math.abs(cy - rcy) < 0.6 * Math.max(h, rh);
    });
    if (row) {
      row.items.push(item);
      row.box = [
        Math.min(row.box[0], item.box[0]),
        Math.min(row.box[1], item.box[1]),
        Math.max(row.box[2], item.box[2]),
        Math.max(row.box[3], item.box[3]),
      ];
    } else {
      rows.push({ items: [item], box: [...item.box] as OcrBoundingBox });
    }
  }
  for (const row of rows) {
    row.items.sort((a, b) => a.box[0] - b.box[0]);
  }
  rows.sort((a, b) => a.box[1] - b.box[1]);
  return rows;
}

export interface CtcResult {
  text: string;
  confidence: number;
}

/**
 * Greedy CTC decode of recognizer output [1, T, V].
 * Vocabulary layout: index 0 = blank, 1..keys.length = dictionary, keys.length+1 = space.
 */
export function decodeCtcLogits(
  logits: ArrayLike<number>,
  timeSteps: number,
  vocabSize: number,
  keys: string[],
): CtcResult {
  let text = '';
  let confSum = 0;
  let confCount = 0;
  let prev = -1;
  for (let t = 0; t < timeSteps; t += 1) {
    const base = t * vocabSize;
    let best = 0;
    let bestVal = logits[base];
    for (let v = 1; v < vocabSize; v += 1) {
      const val = logits[base + v];
      if (val > bestVal) {
        bestVal = val;
        best = v;
      }
    }
    if (best !== 0 && best !== prev) {
      if (best >= 1 && best <= keys.length) {
        text += keys[best - 1];
      } else if (best === keys.length + 1) {
        text += ' ';
      }
      confSum += bestVal;
      confCount += 1;
    }
    prev = best;
  }
  return {
    text: text.replace(/\s+/g, ' ').trim(),
    confidence: confCount > 0 ? Number((confSum / confCount).toFixed(4)) : 0,
  };
}
