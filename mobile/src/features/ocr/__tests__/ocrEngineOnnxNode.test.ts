/**
 * @jest-environment ./jest.host-typed-arrays-env.js
 */
import fs from 'fs';
import path from 'path';

import { decodeImageBytes } from '../imagePreprocess';
import { OcrTensorRunner, OnnxOcrEngineCore } from '../ocrEngineCore';
import { runOcrPipeline } from '../ocrPipeline';
import { OcrCaptureInput, OcrManifestEntry } from '../ocrTypes';

const MOBILE_ROOT = path.resolve(__dirname, '../../../..');
const REPO_ROOT = path.resolve(MOBILE_ROOT, '..');
const MODELS = path.join(MOBILE_ROOT, 'assets/models');

// onnxruntime-node is a LOCAL-ONLY verification dependency (`npm i --no-save onnxruntime-node@1.24.3`).
// The test auto-skips when it is not installed so CI without native binaries stays green.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let ort: any = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  ort = require('onnxruntime-node');
} catch {
  ort = null;
}
const describeIfOrt = ort ? describe : describe.skip;

function hostF32(src: Float32Array): Float32Array {
  return src;
}

function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .toLowerCase();
}

describeIfOrt('OnnxOcrEngineCore end-to-end with real ONNX models (onnxruntime-node)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sessions: Record<string, any> = {};
  let engine: OnnxOcrEngineCore;

  beforeAll(async () => {
    sessions.yolo = await ort.InferenceSession.create(path.join(MODELS, 'yolov8n_label_regions.onnx'));
    sessions.det = await ort.InferenceSession.create(path.join(MODELS, 'ch_PP-OCRv4_det_infer.onnx'));
    sessions.rec = await ort.InferenceSession.create(path.join(MODELS, 'ch_PP-OCRv4_rec_infer.onnx'));
    const runner: OcrTensorRunner = {
      async runYolo(tensor, size) {
        const out = await sessions.yolo.run({
          [sessions.yolo.inputNames[0]]: new ort.Tensor('float32', hostF32(tensor), [1, 3, size, size]),
        });
        const o = out[sessions.yolo.outputNames[0]];
        return { data: o.data, dims: o.dims };
      },
      async runDet(tensor, h, w) {
        const out = await sessions.det.run({
          [sessions.det.inputNames[0]]: new ort.Tensor('float32', hostF32(tensor), [1, 3, h, w]),
        });
        const o = out[sessions.det.outputNames[0]];
        return { data: o.data, dims: o.dims };
      },
      async runRec(tensor, w) {
        const out = await sessions.rec.run({
          [sessions.rec.inputNames[0]]: new ort.Tensor('float32', hostF32(tensor), [1, 3, 48, w]),
        });
        const o = out[sessions.rec.outputNames[0]];
        return { data: o.data, dims: o.dims };
      },
    };
    const keys: string[] = JSON.parse(fs.readFileSync(path.join(MODELS, 'ppocr_v4_keys.json'), 'utf-8'));
    engine = new OnnxOcrEngineCore({
      runner,
      keys,
      modelVersion: 'test',
      imageLoader: {
        async load(uri: string) {
          return decodeImageBytes(new Uint8Array(fs.readFileSync(uri)));
        },
      },
    });
  }, 60000);

  afterAll(async () => {
    await Promise.all(
      Object.values(sessions).map((s) => (typeof s?.release === 'function' ? s.release() : undefined)),
    );
  });

  const manifest: OcrManifestEntry[] = fs
    .readFileSync(path.join(REPO_ROOT, 'datasets/demo/ocr/manifest.jsonl'), 'utf-8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));

  async function run(entry: OcrManifestEntry) {
    const uri = path.join(REPO_ROOT, 'datasets/demo', entry.path);
    const img = await engine.loadImage(uri);
    const capture: OcrCaptureInput = {
      scan_id: 'test-scan',
      image_id: entry.path,
      image_uri: uri,
      width: img.width,
      height: img.height,
      orientation: 'landscape',
      requested_regions: ['ingredients', 'allergens', 'nutrition'],
    };
    const result = await runOcrPipeline(engine, capture);
    return { result, timings: engine.lastTimings, debug: engine.lastDebug };
  }

  test('TC-05: glare image -> allergen retake, nutrition readable (oat-verify-glare)', async () => {
    const entry = manifest.find((e) => e.path === 'ocr/oat-verify-glare.png')!;
    const { result } = await run(entry);
    const allergens = result.regions.find((r) => r.region === 'allergens')!;
    expect(['glare_retake_required', 'occluded_retake_required']).toContain(allergens.status);
    const nutrition = result.regions.find((r) => r.region === 'nutrition')!;
    expect(nutrition.status).toBe('clear');
    const sodium = result.fields.find((f) => f.field_key === 'sodium_mg');
    expect(sodium?.value).toBe('390');
    expect(sodium?.unit).toBe('mg');
  }, 120000);

  test('clean image: every holdout product reads numbers without a single numeric/unit error', async () => {
    const expectedSodium: Record<string, string> = {
      'rice-partial': '200',
      'oat-verify': '390',
      'spice-decimal': '5.5',
    };
    for (const group of Object.keys(expectedSodium)) {
      const entry = manifest.find((e) => e.group_id === group && e.variant === 'clean')!;
      const { result } = await run(entry);
      const sodium = result.fields.find((f) => f.field_key === 'sodium_mg');
      expect(sodium?.value).toBe(expectedSodium[group]);
      expect(sodium?.unit).toBe('mg');
      const nutrition = result.regions.find((r) => r.region === 'nutrition')!;
      expect(normalize(nutrition.raw_text)).toContain('natri');
    }
  }, 240000);
});
