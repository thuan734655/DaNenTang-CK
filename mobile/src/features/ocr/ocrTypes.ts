import { FieldVerificationStatus } from '../../app/contracts';

export type OcrRegionKind = 'ingredients' | 'allergens' | 'nutrition';

export type OcrRegionStatus =
  | 'clear'
  | 'glare_retake_required'
  | 'occluded_retake_required'
  | 'blur_retake_required'
  | 'low_confidence_retake_required'
  | 'missing_region';

export type OcrBoundingBox = [number, number, number, number]; // [x1, y1, x2, y2] in image px

export type ImageOrientation =
  | 'portrait'
  | 'landscape'
  | 'rotated_90'
  | 'rotated_180'
  | 'rotated_270';

export interface OcrLineObservation {
  text: string;
  confidence: number;
  bbox: OcrBoundingBox;
}

export interface OcrRawRegionPrediction {
  region: OcrRegionKind;
  bbox: OcrBoundingBox;
  lines: OcrLineObservation[];
  confidence: number;
  glareRatio: number;
  blurVariance: number;
  visibilityHint?: 'clear' | 'occluded' | 'glare' | 'blur';
}

export interface OcrEvidenceRef {
  source_type: 'ocr_image';
  scan_id: string;
  image_id: string;
  version: number;
  region: OcrRegionKind | 'nutrition_table' | 'allergen_notice' | 'ingredients_panel';
}

export interface OcrRegionObservation {
  region: OcrRegionKind;
  status: OcrRegionStatus;
  usable: boolean;
  bbox: OcrBoundingBox;
  confidence: number;
  glare_ratio: number;
  blur_variance: number;
  raw_text: string;
  lines: OcrLineObservation[];
  retake_reason: string | null;
  evidence: OcrEvidenceRef;
}

export interface OcrBasisParsed {
  amount: string;
  unit: string;
  kind: 'per_100g' | 'per_100ml' | 'per_serving' | string;
}

export interface OcrExtractedField {
  field_key: string;
  kind: 'nutrient' | 'allergen' | 'ingredient' | 'meta';
  raw_text: string;
  value: string | null;
  unit: string | null;
  basis: OcrBasisParsed | null;
  status: FieldVerificationStatus;
  region_state?: OcrRegionStatus;
  bbox: OcrBoundingBox;
  confidence: number;
  evidence: OcrEvidenceRef[];
}

export interface OcrCaptureInput {
  scan_id: string;
  image_id: string;
  image_uri: string;
  width: number;
  height: number;
  orientation: ImageOrientation;
  requested_regions: OcrRegionKind[];
  label_revision?: number;
  evidence_version?: number;
  product_id_hint?: string;
}

export interface OcrRunResult {
  scan_id: string;
  image_id: string;
  label_revision: number;
  evidence_version: number;
  model_version: string;
  product_id_hint?: string;
  product_name_override?: string;
  image_dimensions: {
    width: number;
    height: number;
    orientation: ImageOrientation;
  };
  regions: OcrRegionObservation[];
  fields: OcrExtractedField[];
  usable_regions: OcrRegionKind[];
  retake_regions: Array<{
    region: OcrRegionKind;
    status: OcrRegionStatus;
    reason: string;
  }>;
  latency_ms: number;
}

export interface OcrManifestRegionAnnotation {
  region: OcrRegionKind;
  bbox_xyxy_px: OcrBoundingBox;
  lines: string[];
  visibility: 'clear' | 'occluded';
}

export interface OcrManifestEntry {
  product_id: string;
  group_id: string;
  gtin13: string;
  path: string;
  variant: 'clean' | 'skew' | 'glare' | string;
  width: number;
  height: number;
  synthetic: boolean;
  intended_use: string;
  regions: OcrManifestRegionAnnotation[];
}

export interface OcrEngineAdapter {
  readonly modelVersion: string;
  detectAndRecognize(capture: OcrCaptureInput): Promise<OcrRawRegionPrediction[]>;
}
