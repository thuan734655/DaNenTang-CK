import fs from 'fs';
import path from 'path';

import { ManifestFixtureOcrAdapter } from '../manifestAdapter';
import {
  computeCer,
  evaluateManifestBenchmarks,
  evaluateSensitiveFieldDiff,
} from '../ocrMetrics';
import { runOcrPipeline } from '../ocrPipeline';
import { OcrManifestEntry } from '../ocrTypes';

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const MANIFEST_PATH = path.join(REPO_ROOT, 'datasets/demo/ocr/manifest.jsonl');
const SAMPLE_CONTRACT_PATH = path.join(
  REPO_ROOT,
  'docs/contracts/ocr-evidence.sample.json',
);

function loadManifest(): OcrManifestEntry[] {
  return fs
    .readFileSync(MANIFEST_PATH, 'utf-8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as OcrManifestEntry);
}

describe('SCAN-03 Part 1 — OCR Pipeline, Glare Rejection (TC-05), and CER Harness', () => {
  const entries = loadManifest();
  const adapter = new ManifestFixtureOcrAdapter(entries);

  test('evaluates all 30 manifest rows (clean, skew, glare) with 100% glare detection', async () => {
    expect(entries).toHaveLength(30);

    const runs = [];
    for (const entry of entries) {
      const res = await runOcrPipeline(adapter, {
        scan_id: `scan-${entry.product_id}-${entry.variant}`,
        image_id: entry.path,
        image_uri: entry.path,
        width: entry.width,
        height: entry.height,
        orientation: 'landscape',
        requested_regions: entry.regions.map((r) => r.region),
        evidence_version: 1,
      });
      runs.push(res);
    }

    const report = evaluateManifestBenchmarks(entries, runs);
    expect(report.totalImages).toBe(30);
    expect(report.byVariant.clean.rawCer).toBe(0);
    expect(report.byVariant.skew.rawCer).toBe(0);
    expect(report.overall.meanIoU).toBe(1);
    expect(report.overall.occludedRegionCount).toBe(10);
    expect(report.overall.occludedRecall).toBe(1);
    expect(report.overall.occludedPrecision).toBe(1);
    expect(report.overall.numericErrors).toBe(0);
    expect(report.overall.unitErrors).toBe(0);
    expect(report.overall.allergenErrors).toBe(0);
  });

  test('TC-05: occluded allergen region rejects with glare_retake_required while clear nutrition stays usable', async () => {
    const glareOat = entries.find(
      (e) => e.product_id === 'oat-original' && e.variant === 'glare',
    )!;
    const out = await runOcrPipeline(adapter, {
      scan_id: 'scan-tc05',
      image_id: glareOat.path,
      image_uri: glareOat.path,
      width: glareOat.width,
      height: glareOat.height,
      orientation: 'landscape',
      requested_regions: ['ingredients', 'allergens', 'nutrition'],
    });

    expect(out.usable_regions).toEqual(['ingredients', 'nutrition']);
    expect(out.retake_regions).toHaveLength(1);
    expect(out.retake_regions[0].region).toBe('allergens');
    expect(out.retake_regions[0].status).toBe('glare_retake_required');
    expect(out.retake_regions[0].reason.length).toBeGreaterThan(10);

    const allergenField = out.fields.find((f) => f.field_key === 'allergen_declaration')!;
    expect(allergenField.status).toBe('missing');
    expect(allergenField.value).toBeNull();
    expect(allergenField.region_state).toBe('glare_retake_required');

    const sodiumField = out.fields.find((f) => f.field_key === 'sodium_mg')!;
    expect(sodiumField.status).toBe('verified_label');
    expect(sodiumField.value).toBe('400');
    expect(sodiumField.unit).toBe('mg');
    expect(sodiumField.raw_text).toBe('Natri: 400 mg');
  });

  test('preserves raw_text alongside Vietnamese decimal normalization (spice-decimal & no-sodium)', async () => {
    const spiceClean = entries.find(
      (e) => e.product_id === 'spice-decimal' && e.variant === 'clean',
    )!;
    const spiceOut = await runOcrPipeline(adapter, {
      scan_id: 'scan-spice',
      image_id: spiceClean.path,
      image_uri: spiceClean.path,
      width: spiceClean.width,
      height: spiceClean.height,
      orientation: 'landscape',
      requested_regions: ['ingredients', 'nutrition'],
    });

    const sodium = spiceOut.fields.find((f) => f.field_key === 'sodium_mg')!;
    const carb = spiceOut.fields.find((f) => f.field_key === 'carbohydrate_g')!;
    const protein = spiceOut.fields.find((f) => f.field_key === 'protein_g')!;
    expect(sodium.raw_text).toBe('Natri: 5,5 mg');
    expect(sodium.value).toBe('5.5');
    expect(carb.value).toBe('13.25');
    expect(protein.value).toBe('0.5');

    const noNaClean = entries.find(
      (e) => e.product_id === 'no-sodium' && e.variant === 'clean',
    )!;
    const noNaOut = await runOcrPipeline(adapter, {
      scan_id: 'scan-nosodium',
      image_id: noNaClean.path,
      image_uri: noNaClean.path,
      width: noNaClean.width,
      height: noNaClean.height,
      orientation: 'landscape',
      requested_regions: ['ingredients', 'nutrition'],
    });
    const zeroNa = noNaOut.fields.find((f) => f.field_key === 'sodium_mg')!;
    expect(zeroNa.value).toBe('0');
    expect(zeroNa.status).toBe('verified_label');
  });

  test('flags missing detected regions cleanly and matches v1 ocr-evidence contract schema', async () => {
    const emptyAdapter = new ManifestFixtureOcrAdapter([], 'yolov8n-paddleocr-onnx-v1');
    const missingOut = await runOcrPipeline(emptyAdapter, {
      scan_id: 'scan-missing',
      image_id: 'img-none',
      image_uri: 'not-in-manifest.png',
      width: 1080,
      height: 760,
      orientation: 'landscape',
      requested_regions: ['allergens', 'nutrition'],
    });

    expect(missingOut.usable_regions).toEqual([]);
    expect(missingOut.retake_regions.map((r) => r.status)).toEqual([
      'missing_region',
      'missing_region',
    ]);

    const contractSample = JSON.parse(
      fs.readFileSync(SAMPLE_CONTRACT_PATH, 'utf-8'),
    ) as {
      glare_missing_allergen_sample: {
        fields: Array<{ field_key: string; status: string; region_state: string }>;
      };
    };
    const sampleField = contractSample.glare_missing_allergen_sample.fields[0];
    expect(sampleField.field_key).toBe('allergen_declaration');
    expect(sampleField.status).toBe('missing');
    expect(sampleField.region_state).toBe('glare_retake_required');
  });

  test('computes raw vs diacritic-folded CER and separates sensitive numeric/unit/allergen errors', () => {
    expect(
      computeCer('Có thể chứa đậu phộng.', 'Co the chua dau phong.', {
        foldDiacritics: false,
      }),
    ).toBeGreaterThan(0.15);
    expect(
      computeCer('Có thể chứa đậu phộng.', 'Co the chua dau phong.', {
        foldDiacritics: true,
      }),
    ).toBe(0);

    const diff = evaluateSensitiveFieldDiff(
      ['Natri: 400 mg', 'Có thể chứa đậu phộng.'],
      ['Natri: 4O0 g', 'Co the chua sua.'],
    );
    expect(diff.numericErrors).toBe(1);
    expect(diff.unitErrors).toBe(1);
    expect(diff.allergenErrors).toBe(2); // missed dau phong, false-positive sua
  });
});
