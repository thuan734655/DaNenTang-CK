import { OCR_QUALITY_THRESHOLDS, buildRetakeReason } from './ocrThresholds';
import {
  extractNutrientCandidates,
  foldVietnamese,
  normalizeDecimalString,
  parseLabelBasis,
} from './labelNormalizer';
import {
  OcrBasisParsed,
  OcrBoundingBox,
  OcrCaptureInput,
  OcrEngineAdapter,
  OcrEvidenceRef,
  OcrExtractedField,
  OcrRawRegionPrediction,
  OcrRegionKind,
  OcrRegionObservation,
  OcrRegionStatus,
  OcrRunResult,
} from './ocrTypes';

export function clampBboxToImage(
  bbox: OcrBoundingBox,
  width: number,
  height: number,
): OcrBoundingBox {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const x1 = Math.max(0, Math.min(safeW, Math.round(bbox[0])));
  const y1 = Math.max(0, Math.min(safeH, Math.round(bbox[1])));
  const x2 = Math.max(x1, Math.min(safeW, Math.round(bbox[2])));
  const y2 = Math.max(y1, Math.min(safeH, Math.round(bbox[3])));
  return [x1, y1, x2, y2];
}

function mapRegionToEvidenceTag(
  region: OcrRegionKind,
): OcrEvidenceRef['region'] {
  if (region === 'nutrition') return 'nutrition_table';
  if (region === 'allergens') return 'allergen_notice';
  return 'ingredients_panel';
}

export const normalizeVietnameseDecimal = normalizeDecimalString;

export const parseBasisLine = parseLabelBasis;

export { foldVietnamese };

export function evaluateRegionQuality(
  pred: OcrRawRegionPrediction,
  capture: OcrCaptureInput,
): OcrRegionObservation {
  const threshold = OCR_QUALITY_THRESHOLDS[pred.region];
  const bbox = clampBboxToImage(pred.bbox, capture.width, capture.height);
  const evidenceVersion = capture.evidence_version ?? 1;
  const rawText = pred.lines.map((l) => l.text).join('\n').trim();

  let status: OcrRegionStatus = 'clear';
  let retakeReason: string | null = null;

  if (pred.visibilityHint === 'glare' || pred.glareRatio > threshold.maxGlareRatio) {
    status = 'glare_retake_required';
    retakeReason = buildRetakeReason(pred.region, status);
  } else if (pred.visibilityHint === 'blur' && (pred.lines.length === 0 || !rawText)) {
    // Engine saw no readable text AND the crop is below the sharpness floor: it is a blur problem
    status = 'blur_retake_required';
    retakeReason = buildRetakeReason(pred.region, status);
  } else if (pred.visibilityHint === 'occluded' || pred.lines.length === 0 || !rawText) {
    // Manifest marks glaring washout regions with visibility="occluded" and high glareRatio
    status =
      pred.glareRatio >= 0.2 ? 'glare_retake_required' : 'occluded_retake_required';
    retakeReason = buildRetakeReason(pred.region, status);
  } else if (
    pred.visibilityHint === 'blur' ||
    pred.blurVariance < threshold.minBlurVariance
  ) {
    status = 'blur_retake_required';
    retakeReason = buildRetakeReason(pred.region, status);
  } else if (pred.confidence < threshold.minConfidence) {
    status = 'low_confidence_retake_required';
    retakeReason = buildRetakeReason(
      pred.region,
      status,
      `${Math.round(pred.confidence * 100)}%`,
    );
  }

  return {
    region: pred.region,
    status,
    usable: status === 'clear',
    bbox,
    confidence: Number(pred.confidence.toFixed(4)),
    glare_ratio: Number(pred.glareRatio.toFixed(4)),
    blur_variance: Number(pred.blurVariance.toFixed(2)),
    raw_text: status === 'clear' ? rawText : '',
    lines: status === 'clear' ? pred.lines : [],
    retake_reason: retakeReason,
    evidence: {
      source_type: 'ocr_image',
      scan_id: capture.scan_id,
      image_id: capture.image_id,
      version: evidenceVersion,
      region: mapRegionToEvidenceTag(pred.region),
    },
  };
}

export function extractFieldsFromRegion(
  regionObs: OcrRegionObservation,
): OcrExtractedField[] {
  if (regionObs.region === 'allergens') {
    if (!regionObs.usable) {
      return [
        {
          field_key: 'allergen_declaration',
          kind: 'allergen',
          raw_text: '',
          value: null,
          unit: null,
          basis: null,
          status: 'missing',
          region_state: regionObs.status,
          bbox: regionObs.bbox,
          confidence: regionObs.confidence,
          evidence: [regionObs.evidence],
        },
      ];
    }

    return [
      {
        field_key: 'allergen_declaration',
        kind: 'allergen',
        raw_text: regionObs.raw_text,
        value: regionObs.raw_text,
        unit: null,
        basis: null,
        status: 'verified_label',
        bbox: regionObs.bbox,
        confidence: regionObs.confidence,
        evidence: [regionObs.evidence],
      },
    ];
  }

  if (regionObs.region === 'ingredients') {
    if (!regionObs.usable) {
      return [
        {
          field_key: 'ingredients_text',
          kind: 'ingredient',
          raw_text: '',
          value: null,
          unit: null,
          basis: null,
          status: 'missing',
          region_state: regionObs.status,
          bbox: regionObs.bbox,
          confidence: regionObs.confidence,
          evidence: [regionObs.evidence],
        },
      ];
    }

    return [
      {
        field_key: 'ingredients_text',
        kind: 'ingredient',
        raw_text: regionObs.raw_text,
        value: regionObs.raw_text,
        unit: null,
        basis: null,
        status: 'verified_label',
        bbox: regionObs.bbox,
        confidence: regionObs.confidence,
        evidence: [regionObs.evidence],
      },
    ];
  }

  // Nutrition table
  if (!regionObs.usable) {
    return [
      {
        field_key: 'nutrition_panel',
        kind: 'nutrient',
        raw_text: '',
        value: null,
        unit: null,
        basis: null,
        status: 'missing',
        region_state: regionObs.status,
        bbox: regionObs.bbox,
        confidence: regionObs.confidence,
        evidence: [regionObs.evidence],
      },
    ];
  }

  const lineTexts = regionObs.lines.map((l) => l.text);
  const basis = parseBasisLine(lineTexts);
  const candidates = extractNutrientCandidates(regionObs.lines, basis);
  const fields: OcrExtractedField[] = candidates.map((cand) => ({
    field_key: cand.field_key,
    kind: 'nutrient',
    raw_text: cand.raw_text,
    value: cand.value,
    unit: cand.unit,
    basis: cand.basis,
    status: cand.status,
    bbox: cand.bbox,
    confidence: cand.confidence,
    evidence: [regionObs.evidence],
  }));

  if (fields.length === 0) {
    fields.push({
      field_key: 'nutrition_panel',
      kind: 'nutrient',
      raw_text: regionObs.raw_text,
      value: null,
      unit: null,
      basis,
      status: 'needs_verification',
      bbox: regionObs.bbox,
      confidence: regionObs.confidence,
      evidence: [regionObs.evidence],
    });
  }

  return fields;
}

export async function runOcrPipeline(
  adapter: OcrEngineAdapter,
  capture: OcrCaptureInput,
): Promise<OcrRunResult> {
  if (capture.width <= 0 || capture.height <= 0) {
    throw new Error(
      `Invalid OCR capture dimensions: ${capture.width}x${capture.height}`,
    );
  }

  const startedAt = Date.now();
  const rawPredictions = await adapter.detectAndRecognize(capture);
  const predByRegion = new Map<OcrRegionKind, OcrRawRegionPrediction>();
  for (const pred of rawPredictions) {
    if (!predByRegion.has(pred.region)) {
      predByRegion.set(pred.region, pred);
    }
  }

  const orderedRegions: OcrRegionKind[] = [];
  for (const req of capture.requested_regions) {
    if (!orderedRegions.includes(req)) {
      orderedRegions.push(req);
    }
  }
  for (const pred of rawPredictions) {
    if (!orderedRegions.includes(pred.region)) {
      orderedRegions.push(pred.region);
    }
  }

  const regions: OcrRegionObservation[] = [];
  const fields: OcrExtractedField[] = [];
  const usableRegions: OcrRegionKind[] = [];
  const retakeRegions: OcrRunResult['retake_regions'] = [];

  for (const regionKind of orderedRegions) {
    const rawPred = predByRegion.get(regionKind);
    let obs: OcrRegionObservation;
    if (!rawPred) {
      obs = {
        region: regionKind,
        status: 'missing_region',
        usable: false,
        bbox: [0, 0, 0, 0],
        confidence: 0,
        glare_ratio: 0,
        blur_variance: 0,
        raw_text: '',
        lines: [],
        retake_reason: buildRetakeReason(regionKind, 'missing_region'),
        evidence: {
          source_type: 'ocr_image',
          scan_id: capture.scan_id,
          image_id: capture.image_id,
          version: capture.evidence_version ?? 1,
          region: mapRegionToEvidenceTag(regionKind),
        },
      };
    } else {
      obs = evaluateRegionQuality(rawPred, capture);
    }

    regions.push(obs);
    if (obs.usable) {
      usableRegions.push(obs.region);
    } else {
      retakeRegions.push({
        region: obs.region,
        status: obs.status,
        reason:
          obs.retake_reason ?? buildRetakeReason(obs.region, 'low_confidence_retake_required'),
      });
    }
    fields.push(...extractFieldsFromRegion(obs));
  }

  return {
    scan_id: capture.scan_id,
    image_id: capture.image_id,
    label_revision: capture.label_revision ?? 1,
    evidence_version: capture.evidence_version ?? 1,
    model_version: adapter.modelVersion,
    product_id_hint: capture.product_id_hint,
    image_dimensions: {
      width: capture.width,
      height: capture.height,
      orientation: capture.orientation,
    },
    regions,
    fields,
    usable_regions: usableRegions,
    retake_regions: retakeRegions,
    latency_ms: Math.max(0, Date.now() - startedAt),
  };
}
