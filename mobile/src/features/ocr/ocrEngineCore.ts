import {
  RgbaImage,
  buildPaddleDetTensor,
  buildPaddleRecTensor,
  buildYoloLetterboxTensor,
  clampBox,
  computeRegionVisualStats,
} from './imagePreprocess';
import {
  DetBox,
  RegionDetection,
  YOLO_CLASS_ORDER,
  decodeCtcLogits,
  decodeDetProbabilityMap,
  decodeYolov8Detections,
  groupBoxesIntoRows,
} from './onnxPostprocess';
import { OCR_QUALITY_THRESHOLDS } from './ocrThresholds';
import {
  OcrBoundingBox,
  OcrCaptureInput,
  OcrEngineAdapter,
  OcrLineObservation,
  OcrRawRegionPrediction,
  OcrRegionKind,
} from './ocrTypes';

export interface TensorOutput {
  data: ArrayLike<number>;
  dims: readonly number[];
}

/** Abstraction over the ONNX runtime (onnxruntime-react-native on device, onnxruntime-node in tests). */
export interface OcrTensorRunner {
  runYolo(tensor: Float32Array, size: number): Promise<TensorOutput>;
  runDet(tensor: Float32Array, height: number, width: number): Promise<TensorOutput>;
  runRec(tensor: Float32Array, width: number): Promise<TensorOutput>;
}

export interface OcrImageLoader {
  load(uri: string): Promise<RgbaImage>;
}

export interface OcrEngineTimings {
  decodeMs: number;
  yoloMs: number;
  detMs: number;
  recMs: number;
  totalMs: number;
  recLines: number;
}

export interface OcrRegionDebug {
  region: OcrRegionKind;
  source: 'yolo' | 'yolo_low_conf' | 'guided_frame';
  yoloScore: number | null;
  bbox: OcrBoundingBox;
  skippedForGlare: boolean;
  detBoxes: number;
  lines: number;
}

export const GUIDED_FRAME_BOX_RATIO = { x1: 0.05, y1: 0.18, x2: 0.95, y2: 0.82 } as const;
const MAX_REC_LINES_PER_REGION = 40;

export interface OnnxOcrEngineCoreOptions {
  runner: OcrTensorRunner;
  imageLoader: OcrImageLoader;
  keys: string[];
  modelVersion: string;
  yoloSize?: number;
  yoloConfThreshold?: number;
  now?: () => number;
}

export class OnnxOcrEngineCore implements OcrEngineAdapter {
  readonly modelVersion: string;
  lastTimings: OcrEngineTimings | null = null;
  lastDebug: OcrRegionDebug[] = [];

  private readonly runner: OcrTensorRunner;
  private readonly imageLoader: OcrImageLoader;
  private readonly keys: string[];
  private readonly yoloSize: number;
  private readonly yoloConf: number;
  private readonly now: () => number;
  private cachedUri: string | null = null;
  private cachedImage: RgbaImage | null = null;

  constructor(options: OnnxOcrEngineCoreOptions) {
    this.runner = options.runner;
    this.imageLoader = options.imageLoader;
    this.keys = options.keys;
    this.modelVersion = options.modelVersion;
    this.yoloSize = options.yoloSize ?? 320;
    this.yoloConf = options.yoloConfThreshold ?? 0.2;
    this.now = options.now ?? (() => Date.now());
  }

  /** Decode (and cache) the capture so callers can use the real post-orientation dimensions. */
  async loadImage(uri: string): Promise<RgbaImage> {
    if (this.cachedUri === uri && this.cachedImage) {
      return this.cachedImage;
    }
    const img = await this.imageLoader.load(uri);
    this.cachedUri = uri;
    this.cachedImage = img;
    return img;
  }

  releaseImageCache(): void {
    this.cachedUri = null;
    this.cachedImage = null;
  }

  async detectAndRecognize(capture: OcrCaptureInput): Promise<OcrRawRegionPrediction[]> {
    const startedAt = this.now();
    const decodeStart = this.now();
    const img = await this.loadImage(capture.image_uri);
    const decodeMs = this.now() - decodeStart;

    const requested: OcrRegionKind[] =
      capture.requested_regions.length > 0 ? capture.requested_regions : [...YOLO_CLASS_ORDER];

    // 1. Region detection (YOLOv8n)
    const yoloStart = this.now();
    const lb = buildYoloLetterboxTensor(img, this.yoloSize);
    const yoloOut = await this.runner.runYolo(lb.tensor, this.yoloSize);
    const numAnchors = yoloOut.dims[yoloOut.dims.length - 1];
    const detections: RegionDetection[] = decodeYolov8Detections(
      yoloOut.data,
      numAnchors,
      lb,
      img.width,
      img.height,
      { confThreshold: this.yoloConf },
    );
    const yoloMs = this.now() - yoloStart;

    // Heavily washed-out regions often score below the normal threshold. For multi-region scans,
    // re-decode permissively ONLY for requested regions that were not found, so the quality gate
    // can report glare/occlusion instead of a vague "missing region".
    let relaxed: RegionDetection[] | null = null;
    const getRelaxed = (): RegionDetection[] => {
      if (!relaxed) {
        relaxed = decodeYolov8Detections(yoloOut.data, numAnchors, lb, img.width, img.height, {
          confThreshold: 0.05,
        });
      }
      return relaxed;
    };

    const debug: OcrRegionDebug[] = [];
    const predictions: OcrRawRegionPrediction[] = [];
    let detMs = 0;
    let recMs = 0;
    let recLines = 0;

    for (const region of requested) {
      let bbox: OcrBoundingBox | null = null;
      let source: OcrRegionDebug['source'] = 'yolo';
      let yoloScore: number | null = null;
      const found = detections.find((d) => d.region === region);
      if (found) {
        bbox = found.bbox;
        yoloScore = found.score;
      } else if (requested.length > 1 && getRelaxed().some((d) => d.region === region)) {
        const low = getRelaxed().find((d) => d.region === region) as RegionDetection;
        bbox = low.bbox;
        yoloScore = low.score;
        source = 'yolo_low_conf';
      } else if (requested.length === 1) {
        // The user framed a single region inside the on-screen guide: trust the frame.
        source = 'guided_frame';
        bbox = [
          Math.round(img.width * GUIDED_FRAME_BOX_RATIO.x1),
          Math.round(img.height * GUIDED_FRAME_BOX_RATIO.y1),
          Math.round(img.width * GUIDED_FRAME_BOX_RATIO.x2),
          Math.round(img.height * GUIDED_FRAME_BOX_RATIO.y2),
        ];
      }
      if (!bbox) {
        continue; // pipeline reports `missing_region`
      }
      bbox = clampBox(bbox, img.width, img.height);

      const stats = computeRegionVisualStats(img, bbox);
      const threshold = OCR_QUALITY_THRESHOLDS[region];
      const glared = stats.glareRatio > threshold.maxGlareRatio;

      const lines: OcrLineObservation[] = [];
      let detBoxCount = 0;
      if (!glared) {
        const detStart = this.now();
        const detT = buildPaddleDetTensor(img, bbox);
        const detOut = await this.runner.runDet(detT.tensor, detT.detH, detT.detW);
        const boxes: DetBox[] = decodeDetProbabilityMap(detOut.data, detT.detW, detT.detH);
        detBoxCount = boxes.length;
        detMs += this.now() - detStart;

        const mapped = boxes.map((b) => ({
          box: clampBox(
            [
              detT.cropBox[0] + b.box[0] * detT.scaleX,
              detT.cropBox[1] + b.box[1] * detT.scaleY,
              detT.cropBox[0] + b.box[2] * detT.scaleX,
              detT.cropBox[1] + b.box[3] * detT.scaleY,
            ],
            img.width,
            img.height,
          ),
          score: b.score,
        }));
        const rows = groupBoxesIntoRows(mapped).slice(0, MAX_REC_LINES_PER_REGION);

        const recStart = this.now();
        for (const row of rows) {
          const parts: Array<{ text: string; confidence: number }> = [];
          for (const item of row.items) {
            const recT = buildPaddleRecTensor(img, item.box);
            const out = await this.runner.runRec(recT.tensor, recT.recW);
            const timeSteps = out.dims[1];
            const vocab = out.dims[2];
            const decoded = decodeCtcLogits(out.data, timeSteps, vocab, this.keys);
            recLines += 1;
            if (decoded.text) {
              parts.push(decoded);
            }
          }
          if (parts.length === 0) continue;
          const text = parts.map((p) => p.text).join(' ');
          const confidence = parts.reduce((s, p) => s + p.confidence, 0) / parts.length;
          lines.push({
            text,
            confidence: Number(confidence.toFixed(4)),
            bbox: row.box,
          });
        }
        recMs += this.now() - recStart;
      }

      const regionConf =
        lines.length > 0 ? lines.reduce((s, l) => s + l.confidence, 0) / lines.length : 0;

      let hint: OcrRawRegionPrediction['visibilityHint'];
      if (glared) hint = 'glare';
      else if (lines.length === 0 && stats.blurVariance < threshold.minBlurVariance) hint = 'blur';

      predictions.push({
        region,
        bbox,
        lines,
        confidence: Number(regionConf.toFixed(4)),
        glareRatio: Number(stats.glareRatio.toFixed(4)),
        blurVariance: Number(stats.blurVariance.toFixed(2)),
        visibilityHint: hint,
      });
      debug.push({
        region,
        source,
        yoloScore,
        bbox,
        skippedForGlare: glared,
        detBoxes: detBoxCount,
        lines: lines.length,
      });
    }

    this.lastDebug = debug;
    this.lastTimings = {
      decodeMs,
      yoloMs,
      detMs,
      recMs,
      totalMs: this.now() - startedAt,
      recLines,
    };
    return predictions;
  }
}
