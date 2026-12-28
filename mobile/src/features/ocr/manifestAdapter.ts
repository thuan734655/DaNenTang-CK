import {
  OcrCaptureInput,
  OcrEngineAdapter,
  OcrManifestEntry,
  OcrRawRegionPrediction,
} from './ocrTypes';

/**
 * Deterministic manifest-backed OCR adapter for Part 1 contract testing and
 * SCAN-04 integration before Part 2 bundles full YOLOv8n + Vietnamese PaddleOCR ONNX weights.
 */
export class ManifestFixtureOcrAdapter implements OcrEngineAdapter {
  readonly modelVersion: string;
  private readonly entriesByKey = new Map<string, OcrManifestEntry>();

  constructor(
    entries: OcrManifestEntry[] = [],
    modelVersion = 'manifest-fixture-ocr-v1',
  ) {
    this.modelVersion = modelVersion;
    for (const entry of entries) {
      this.entriesByKey.set(entry.path, entry);
      this.entriesByKey.set(`${entry.product_id}:${entry.variant}`, entry);
    }
  }

  async detectAndRecognize(
    capture: OcrCaptureInput,
  ): Promise<OcrRawRegionPrediction[]> {
    const byUri = this.entriesByKey.get(capture.image_uri);
    const byHint = capture.product_id_hint
      ? this.entriesByKey.get(capture.product_id_hint)
      : undefined;
    const entry = byUri ?? byHint;

    if (!entry) {
      return [];
    }

    return entry.regions.map((reg) => {
      const isOccluded = reg.visibility === 'occluded';
      const lineCount = Math.max(1, reg.lines.length);
      const boxHeight = Math.max(1, reg.bbox_xyxy_px[3] - reg.bbox_xyxy_px[1]);
      const lineStep = Math.floor(boxHeight / lineCount);

      return {
        region: reg.region,
        bbox: [...reg.bbox_xyxy_px] as OcrRawRegionPrediction['bbox'],
        lines: isOccluded
          ? []
          : reg.lines.map((lineText, idx) => ({
              text: lineText,
              confidence: entry.variant === 'skew' ? 0.93 : 0.97,
              bbox: [
                reg.bbox_xyxy_px[0],
                reg.bbox_xyxy_px[1] + idx * lineStep,
                reg.bbox_xyxy_px[2],
                Math.min(
                  reg.bbox_xyxy_px[3],
                  reg.bbox_xyxy_px[1] + (idx + 1) * lineStep,
                ),
              ],
            })),
        confidence: isOccluded ? 0.21 : entry.variant === 'skew' ? 0.92 : 0.96,
        glareRatio: isOccluded ? 0.85 : 0.02,
        blurVariance: isOccluded ? 18 : 110,
        visibilityHint: isOccluded ? 'occluded' : 'clear',
      };
    });
  }
}
