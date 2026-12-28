import { normalizeVietnameseText } from '../scan/searchRanking';
import {
  OcrBoundingBox,
  OcrManifestEntry,
  OcrRegionKind,
  OcrRunResult,
} from './ocrTypes';

export function computeLevenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array<number>(n + 1).fill(0);

  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

function normalizeForCer(text: string, foldDiacritics: boolean): string {
  if (foldDiacritics) {
    return normalizeVietnameseText(text);
  }
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

export function computeCer(
  reference: string,
  hypothesis: string,
  options?: { foldDiacritics?: boolean },
): number {
  const ref = normalizeForCer(reference, options?.foldDiacritics ?? false);
  const hyp = normalizeForCer(hypothesis, options?.foldDiacritics ?? false);
  if (ref.length === 0) {
    return hyp.length === 0 ? 0 : 1;
  }
  return computeLevenshteinDistance(ref, hyp) / ref.length;
}

export function computeBboxIoU(a: OcrBoundingBox, b: OcrBoundingBox): number {
  const ix1 = Math.max(a[0], b[0]);
  const iy1 = Math.max(a[1], b[1]);
  const ix2 = Math.min(a[2], b[2]);
  const iy2 = Math.min(a[3], b[3]);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const intersection = iw * ih;
  if (intersection === 0) return 0;

  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = areaA + areaB - intersection;
  return union > 0 ? intersection / union : 0;
}

const SENSITIVE_ALLERGEN_PHRASES = [
  'co the chua',
  'co chua',
  'dau phong',
  'dau nanh',
  'sua',
  'lua mi',
  'ca',
];

export interface SensitiveTokens {
  numbers: string[];
  units: string[];
  allergens: string[];
}

export function extractSensitiveTokens(lines: string[]): SensitiveTokens {
  const combined = lines.join(' ');
  const folded = normalizeVietnameseText(combined);

  const numbers: string[] = [];
  const units: string[] = [];
  const numUnitMatches = combined.matchAll(
    /([0-9oO]+(?:[.,][0-9oO]+)?)\s*(mg|g|mL|ml)\b/g,
  );
  for (const m of numUnitMatches) {
    numbers.push(m[1].replace(',', '.'));
    units.push(m[2].toLowerCase() === 'ml' ? 'mL' : m[2].toLowerCase());
  }

  // Fallback for standalone numbers (such as "Natri: 4O0" if unit dropped)
  if (numbers.length === 0) {
    const standalone = combined.matchAll(/\b([0-9]+(?:[.,][0-9]+)?)\b/g);
    for (const m of standalone) {
      numbers.push(m[1].replace(',', '.'));
    }
  }

  const allergens = SENSITIVE_ALLERGEN_PHRASES.filter((phrase) =>
    folded.includes(phrase),
  );

  return { numbers, units, allergens };
}

export interface SensitiveFieldDiff {
  numericErrors: number;
  unitErrors: number;
  allergenErrors: number;
  totalErrors: number;
}

export function evaluateSensitiveFieldDiff(
  expectedLines: string[],
  predictedLines: string[],
): SensitiveFieldDiff {
  const exp = extractSensitiveTokens(expectedLines);
  const pred = extractSensitiveTokens(predictedLines);

  let numericErrors = 0;
  const maxNums = Math.max(exp.numbers.length, pred.numbers.length);
  for (let i = 0; i < maxNums; i += 1) {
    if (exp.numbers[i] !== pred.numbers[i]) {
      numericErrors += 1;
    }
  }

  let unitErrors = 0;
  const maxUnits = Math.max(exp.units.length, pred.units.length);
  for (let i = 0; i < maxUnits; i += 1) {
    if (exp.units[i] !== pred.units[i]) {
      unitErrors += 1;
    }
  }

  const expAlg = new Set(exp.allergens);
  const predAlg = new Set(pred.allergens);
  let allergenErrors = 0;
  for (const a of expAlg) {
    if (!predAlg.has(a)) allergenErrors += 1;
  }
  for (const a of predAlg) {
    if (!expAlg.has(a)) allergenErrors += 1;
  }

  return {
    numericErrors,
    unitErrors,
    allergenErrors,
    totalErrors: numericErrors + unitErrors + allergenErrors,
  };
}

export interface VariantBenchmarkSummary {
  imageCount: number;
  readableRegionCount: number;
  occludedRegionCount: number;
  meanIoU: number;
  rawCer: number;
  foldedCer: number;
  occludedRecall: number;
  occludedPrecision: number;
  numericErrors: number;
  unitErrors: number;
  allergenErrors: number;
}

export interface ManifestBenchmarkReport {
  totalImages: number;
  byVariant: Record<string, VariantBenchmarkSummary>;
  byRegion: Record<OcrRegionKind, VariantBenchmarkSummary>;
  overall: VariantBenchmarkSummary;
}

interface RegionEvalSample {
  variant: string;
  region: OcrRegionKind;
  expectedOccluded: boolean;
  predictedRetake: boolean;
  iou: number;
  rawCer: number;
  foldedCer: number;
  diff: SensitiveFieldDiff;
}

function summarizeSamples(
  samples: RegionEvalSample[],
  imageCount: number,
): VariantBenchmarkSummary {
  const readable = samples.filter((s) => !s.expectedOccluded);
  const occluded = samples.filter((s) => s.expectedOccluded);

  const avg = (arr: number[]) =>
    arr.length === 0 ? 0 : arr.reduce((sum, x) => sum + x, 0) / arr.length;

  const tp = samples.filter((s) => s.expectedOccluded && s.predictedRetake).length;
  const fp = samples.filter((s) => !s.expectedOccluded && s.predictedRetake).length;

  return {
    imageCount,
    readableRegionCount: readable.length,
    occludedRegionCount: occluded.length,
    meanIoU: Number(avg(samples.map((s) => s.iou)).toFixed(4)),
    rawCer: Number(avg(readable.map((s) => s.rawCer)).toFixed(4)),
    foldedCer: Number(avg(readable.map((s) => s.foldedCer)).toFixed(4)),
    occludedRecall:
      occluded.length === 0 ? 1 : Number((tp / occluded.length).toFixed(4)),
    occludedPrecision:
      tp + fp === 0 ? 1 : Number((tp / (tp + fp)).toFixed(4)),
    numericErrors: readable.reduce((s, r) => s + r.diff.numericErrors, 0),
    unitErrors: readable.reduce((s, r) => s + r.diff.unitErrors, 0),
    allergenErrors: readable.reduce((s, r) => s + r.diff.allergenErrors, 0),
  };
}

export function evaluateManifestBenchmarks(
  entries: OcrManifestEntry[],
  runs: OcrRunResult[],
): ManifestBenchmarkReport {
  const runByKey = new Map<string, OcrRunResult>();
  for (const r of runs) {
    runByKey.set(r.image_id, r);
  }

  const samples: RegionEvalSample[] = [];
  const imageCountByVariant = new Map<string, number>();

  for (const entry of entries) {
    imageCountByVariant.set(
      entry.variant,
      (imageCountByVariant.get(entry.variant) ?? 0) + 1,
    );
    const run = runByKey.get(entry.path);
    for (const expectedReg of entry.regions) {
      const predReg = run?.regions.find((r) => r.region === expectedReg.region);
      const expectedOccluded = expectedReg.visibility === 'occluded';
      const predictedRetake = predReg ? !predReg.usable : true;
      const iou = predReg
        ? computeBboxIoU(expectedReg.bbox_xyxy_px, predReg.bbox)
        : 0;

      const expectedJoined = expectedReg.lines.join(' ');
      const predictedJoined = predReg?.lines.map((l) => l.text).join(' ') ?? '';

      samples.push({
        variant: entry.variant,
        region: expectedReg.region,
        expectedOccluded,
        predictedRetake,
        iou,
        rawCer: expectedOccluded
          ? 0
          : computeCer(expectedJoined, predictedJoined, { foldDiacritics: false }),
        foldedCer: expectedOccluded
          ? 0
          : computeCer(expectedJoined, predictedJoined, { foldDiacritics: true }),
        diff: expectedOccluded
          ? { numericErrors: 0, unitErrors: 0, allergenErrors: 0, totalErrors: 0 }
          : evaluateSensitiveFieldDiff(
              expectedReg.lines,
              predReg?.lines.map((l) => l.text) ?? [],
            ),
      });
    }
  }

  const byVariant: Record<string, VariantBenchmarkSummary> = {};
  for (const [variant, count] of imageCountByVariant.entries()) {
    byVariant[variant] = summarizeSamples(
      samples.filter((s) => s.variant === variant),
      count,
    );
  }

  const byRegion: Record<OcrRegionKind, VariantBenchmarkSummary> = {
    ingredients: summarizeSamples(
      samples.filter((s) => s.region === 'ingredients'),
      entries.length,
    ),
    allergens: summarizeSamples(
      samples.filter((s) => s.region === 'allergens'),
      entries.length,
    ),
    nutrition: summarizeSamples(
      samples.filter((s) => s.region === 'nutrition'),
      entries.length,
    ),
  };

  return {
    totalImages: entries.length,
    byVariant,
    byRegion,
    overall: summarizeSamples(samples, entries.length),
  };
}
