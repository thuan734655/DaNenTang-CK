import { Asset } from 'expo-asset';
import * as FileSystem from 'expo-file-system/legacy';

import manifestJson from '../../../assets/models/ocr_models_manifest.json';
import keysJson from '../../../assets/models/ppocr_v4_keys.json';
import { base64ToUint8Array, decodeImageBytes } from './imagePreprocess';
import {
  OcrEngineTimings,
  OcrRegionDebug,
  OcrTensorRunner,
  OnnxOcrEngineCore,
  TensorOutput,
} from './ocrEngineCore';
import { runOcrPipeline } from './ocrPipeline';
import { OcrCaptureInput, OcrRegionKind, OcrRunResult } from './ocrTypes';

/* eslint-disable @typescript-eslint/no-var-requires */
const MODEL_ASSETS = {
  'yolov8n_label_regions.onnx': require('../../../assets/models/yolov8n_label_regions.onnx'),
  'ch_PP-OCRv4_det_infer.onnx': require('../../../assets/models/ch_PP-OCRv4_det_infer.onnx'),
  'ch_PP-OCRv4_rec_infer.onnx': require('../../../assets/models/ch_PP-OCRv4_rec_infer.onnx'),
} as const;

export const OCR_SAMPLE_ASSETS = {
  'oat-verify-glare.png': require('../../../assets/ocr_samples/oat-verify-glare.png'),
  'rice-partial-clean.png': require('../../../assets/ocr_samples/rice-partial-clean.png'),
} as const;
/* eslint-enable @typescript-eslint/no-var-requires */

type ModelFile = keyof typeof MODEL_ASSETS;
type OrtModule = typeof import('onnxruntime-react-native');
type OrtSession = Awaited<ReturnType<OrtModule['InferenceSession']['create']>>;

export const OCR_MODEL_VERSION: string = manifestJson.model_version;

const manifestFiles = manifestJson.files as Record<string, { sha256: string; size_bytes: number }>;

async function materializeModel(file: ModelFile): Promise<string> {
  const asset = Asset.fromModule(MODEL_ASSETS[file]);
  await asset.downloadAsync();
  const sourceUri = asset.localUri || asset.uri;
  if (!sourceUri) {
    throw new Error(`Could not resolve asset URI for ${file}.`);
  }
  const baseDir = FileSystem.documentDirectory ?? FileSystem.cacheDirectory;
  if (!baseDir) {
    return sourceUri.replace(/^file:\/\//, '');
  }
  const dir = `${baseDir}ocr_models/`;
  const dirInfo = await FileSystem.getInfoAsync(dir);
  if (!dirInfo.exists) {
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  }
  const targetUri = `${dir}${file}`;
  const info = await FileSystem.getInfoAsync(targetUri);
  const expectedSize = manifestFiles[file]?.size_bytes;
  const sizeOk = info.exists && 'size' in info && (!expectedSize || info.size === expectedSize);
  if (!sizeOk) {
    await FileSystem.copyAsync({ from: sourceUri, to: targetUri });
  }
  return targetUri.replace(/^file:\/\//, '');
}

class OrtRuntime implements OcrTensorRunner {
  private ort: OrtModule | null = null;
  private sessions: Partial<Record<ModelFile, OrtSession>> = {};
  initMs = 0;

  async ensureReady(): Promise<void> {
    if (this.ort && this.sessions['yolov8n_label_regions.onnx'] && this.sessions['ch_PP-OCRv4_det_infer.onnx'] && this.sessions['ch_PP-OCRv4_rec_infer.onnx']) {
      return;
    }
    const started = Date.now();
    this.ort = await import('onnxruntime-react-native');
    for (const file of Object.keys(MODEL_ASSETS) as ModelFile[]) {
      if (!this.sessions[file]) {
        const path = await materializeModel(file);
        this.sessions[file] = await this.ort.InferenceSession.create(path);
      }
    }
    this.initMs = Date.now() - started;
  }

  private async run(file: ModelFile, data: Float32Array, dims: number[]): Promise<TensorOutput> {
    await this.ensureReady();
    const ort = this.ort as OrtModule;
    const session = this.sessions[file] as OrtSession;
    const out = await session.run({
      [session.inputNames[0]]: new ort.Tensor('float32', data, dims),
    });
    const tensor = out[session.outputNames[0]];
    return { data: tensor.data as Float32Array, dims: tensor.dims };
  }

  runYolo(tensor: Float32Array, size: number) {
    return this.run('yolov8n_label_regions.onnx', tensor, [1, 3, size, size]);
  }

  runDet(tensor: Float32Array, height: number, width: number) {
    return this.run('ch_PP-OCRv4_det_infer.onnx', tensor, [1, 3, height, width]);
  }

  runRec(tensor: Float32Array, width: number) {
    return this.run('ch_PP-OCRv4_rec_infer.onnx', tensor, [1, 3, 48, width]);
  }
}

const runtime = new OrtRuntime();

export const onnxOcrEngine = new OnnxOcrEngineCore({
  runner: runtime,
  keys: keysJson as string[],
  modelVersion: OCR_MODEL_VERSION,
  imageLoader: {
    async load(uri: string) {
      const b64 = await FileSystem.readAsStringAsync(uri, {
        encoding: FileSystem.EncodingType.Base64,
      });
      return decodeImageBytes(base64ToUint8Array(b64));
    },
  },
});

export interface OnDeviceOcrOutcome {
  result: OcrRunResult;
  timings: OcrEngineTimings;
  initMs: number;
  debug: OcrRegionDebug[];
}

/**
 * Run the real offline OCR (YOLOv8n regions + PP-OCRv4 det/rec) on one private capture.
 * Uses the decoded image's true (post-EXIF) dimensions for all bounding boxes.
 */
export async function runOnDeviceOcr(
  capture: Omit<OcrCaptureInput, 'width' | 'height' | 'orientation'> &
    Partial<Pick<OcrCaptureInput, 'width' | 'height' | 'orientation'>>,
): Promise<OnDeviceOcrOutcome> {
  const wasReady = runtime.initMs > 0;
  await runtime.ensureReady();
  const img = await onnxOcrEngine.loadImage(capture.image_uri);
  const fullCapture: OcrCaptureInput = {
    ...capture,
    width: img.width,
    height: img.height,
    orientation: capture.orientation ?? (img.width >= img.height ? 'landscape' : 'portrait'),
  };
  try {
    const result = await runOcrPipeline(onnxOcrEngine, fullCapture);
    return {
      result,
      timings: onnxOcrEngine.lastTimings as OcrEngineTimings,
      initMs: wasReady ? 0 : runtime.initMs,
      debug: onnxOcrEngine.lastDebug,
    };
  } finally {
    onnxOcrEngine.releaseImageCache();
  }
}

// ---------------------------------------------------------------------------------------------
// Offline TC-05 / TC-16 device probe on bundled fixtures
// ---------------------------------------------------------------------------------------------

export interface OfflineProbeSampleResult {
  sample: string;
  expectation: string;
  pass: boolean;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
  regions: Array<{
    region: OcrRegionKind;
    status: string;
    confidence: number;
    glare_ratio: number;
    blur_variance: number;
    raw_text: string;
  }>;
  fields: string[];
  timings: OcrEngineTimings;
}

export interface OfflineOcrProbeResult {
  ok: boolean;
  runtimePackage: 'onnxruntime-react-native';
  modelVersion: string;
  models: Array<{ file: string; sha256: string; sizeBytes: number }>;
  initMs: number;
  samples: OfflineProbeSampleResult[];
  error?: string;
}

function fold(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .toLowerCase();
}

export async function runOfflineOcrProbe(): Promise<OfflineOcrProbeResult> {
  const models = Object.keys(MODEL_ASSETS).map((file) => ({
    file,
    sha256: manifestFiles[file]?.sha256 ?? 'unknown',
    sizeBytes: manifestFiles[file]?.size_bytes ?? 0,
  }));
  try {
    await runtime.ensureReady();
    const initMs = runtime.initMs;
    const samples: OfflineProbeSampleResult[] = [];

    for (const name of Object.keys(OCR_SAMPLE_ASSETS) as Array<keyof typeof OCR_SAMPLE_ASSETS>) {
      const asset = Asset.fromModule(OCR_SAMPLE_ASSETS[name]);
      await asset.downloadAsync();
      const uri = asset.localUri || asset.uri;
      const outcome = await runOnDeviceOcr({
        scan_id: 'probe-offline',
        image_id: name.replace(/\.png$/, ''),
        image_uri: uri,
        requested_regions: ['ingredients', 'allergens', 'nutrition'],
      });
      const { result } = outcome;
      const checks: OfflineProbeSampleResult['checks'] = [];
      const sodium = result.fields.find((f) => f.field_key === 'sodium_mg');
      const allergen = result.regions.find((r) => r.region === 'allergens');
      const nutrition = result.regions.find((r) => r.region === 'nutrition');

      let expectation: string;
      if (name === 'oat-verify-glare.png') {
        expectation = 'TC-05: dị nguyên bị lóa → yêu cầu chụp lại; bảng dinh dưỡng đọc được Natri 390 mg';
        checks.push({
          name: 'Vùng dị nguyên bị chặn (không đọc bừa)',
          ok: !!allergen && !allergen.usable,
          detail: allergen?.status ?? 'missing',
        });
        checks.push({
          name: 'Bảng dinh dưỡng rõ',
          ok: nutrition?.status === 'clear',
          detail: nutrition?.status ?? 'missing',
        });
        checks.push({
          name: 'Natri = 390 mg',
          ok: sodium?.value === '390' && sodium?.unit === 'mg',
          detail: `${sodium?.value ?? 'null'} ${sodium?.unit ?? ''}`.trim(),
        });
      } else {
        expectation = 'TC-16: ảnh sạch → cả 3 vùng đọc được; Natri 200 mg, dị nguyên có “đậu phộng”';
        checks.push({
          name: 'Cả 3 vùng rõ',
          ok: result.usable_regions.length === 3,
          detail: result.usable_regions.join(', ') || 'none',
        });
        checks.push({
          name: 'Natri = 200 mg',
          ok: sodium?.value === '200' && sodium?.unit === 'mg',
          detail: `${sodium?.value ?? 'null'} ${sodium?.unit ?? ''}`.trim(),
        });
        checks.push({
          name: 'Dị nguyên nhắc đậu phộng',
          ok: !!allergen && /phong|dau/.test(fold(allergen.raw_text)),
          detail: allergen?.raw_text ?? '',
        });
      }

      samples.push({
        sample: name,
        expectation,
        pass: checks.every((c) => c.ok),
        checks,
        regions: result.regions.map((r) => ({
          region: r.region,
          status: r.status,
          confidence: r.confidence,
          glare_ratio: r.glare_ratio,
          blur_variance: r.blur_variance,
          raw_text: r.raw_text.replace(/\n/g, ' | '),
        })),
        fields: result.fields.map((f) => `${f.field_key}=${f.value ?? 'null'}${f.unit ?? ''} [${f.status}]`),
        timings: outcome.timings,
      });
    }

    return {
      ok: samples.every((s) => s.pass),
      runtimePackage: 'onnxruntime-react-native',
      modelVersion: OCR_MODEL_VERSION,
      models,
      initMs,
      samples,
    };
  } catch (error) {
    return {
      ok: false,
      runtimePackage: 'onnxruntime-react-native',
      modelVersion: OCR_MODEL_VERSION,
      models,
      initMs: runtime.initMs,
      samples: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
