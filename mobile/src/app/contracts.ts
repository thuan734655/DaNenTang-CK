export type BarcodeSymbology = 'ean13' | 'ean8' | 'upc_a' | 'upc_e' | 'gtin14' | 'manual';

export interface GtinNormalizationResult {
  valid: boolean;
  rawData: string;
  rawType: string;
  normalizedSymbology: BarcodeSymbology | 'unknown';
  gtin14: string | null;
  expandedUpcA?: string | null;
  ambiguousSymbology: boolean;
  errorCode?:
    | 'EMPTY_CODE'
    | 'NON_DIGIT_CHARACTERS'
    | 'UNSUPPORTED_LENGTH'
    | 'INVALID_CHECKSUM'
    | 'INVALID_UPCE_SYSTEM_DIGIT'
    | 'AMBIGUOUS_8_DIGIT_MANUAL';
  errorMessage?: string;
}

export interface BarcodeCaptureEvent {
  platform: string;
  source: 'camera' | 'manual' | 'quick_fixture';
  rawType: string;
  rawData: string;
  gtin14: string | null;
  validChecksum: boolean;
  capturedAt: string;
}

export type CatalogLookupStatus =
  | 'found'
  | 'ambiguous'
  | 'needs_verification'
  | 'not_found';

export type CatalogTransportStatus = CatalogLookupStatus | 'network_error';

export type CacheState =
  | 'live'
  | 'cache_valid'
  | 'cache_expired'
  | 'cache_revalidated'
  | 'offline_miss'
  | 'cache_invalidated';

export interface CatalogNetworkErrorInfo {
  code:
    | 'OFFLINE'
    | 'TIMEOUT'
    | 'HTTP_5XX'
    | 'NETWORK_FAILURE'
    | 'INVALID_RESPONSE'
    | 'INVALID_CODE_422';
  message: string;
  retryable: boolean;
}

export interface CatalogFieldEvidence {
  field_key: string;
  kind: 'nutrient' | 'allergen' | 'ingredient' | 'meta';
  raw_text: string | null;
  value: string | null;
  unit: string | null;
  basis?: MeasureBasis | null;
  status: FieldVerificationStatus;
  evidence: Array<{
    source: string;
    revision: number;
    field_scope: string;
    page?: number;
    url?: string;
  }>;
}

export type FieldVerificationStatus =
  | 'verified_catalog'
  | 'verified_label'
  | 'reconciled'
  | 'needs_verification'
  | 'conflicting'
  | 'missing';

export interface AllergenDeclaration {
  id: string;
  type: 'contains' | 'may_contain';
  text: string;
}

export interface MeasureBasis {
  amount: string;
  unit: 'g' | 'mL' | string;
  display?: string;
}

export interface CatalogProductRecord {
  id: string;
  status: 'published' | 'needs_verification' | 'draft' | 'withdrawn';
  revision: number;
  name: string;
  brand: string;
  variant: string;
  pack: string;
  market: string;
  gtin13: string;
  gtin14: string;
  ingredients: string;
  declared_allergens: AllergenDeclaration[];
  label_allergens?: AllergenDeclaration[];
  measure_basis: MeasureBasis;
  nutrients: Record<string, string | null>;
  glycemic_index?: {
    value: string;
    status: 'verified' | 'candidate' | 'missing';
    food_match_id: string | null;
    source_ids: string[];
  } | null;
  available_carbohydrate_g?: string | null;
  portion?: {
    amount: string;
    unit: string;
  };
  missing_knowledge?: string[];
  density?: string | null;
  image_url?: string | null;
  image_key?: string | null;
  provenance: string;
}

export interface CatalogSearchCandidate {
  id: string;
  name: string;
  brand: string;
  variant: string;
  pack: string;
  market: string;
  gtin14: string;
  status: CatalogProductRecord['status'];
  revision: number;
}

export interface CatalogLookupResponse {
  status: CatalogTransportStatus;
  market: string;
  gtin14: string;
  label_version: number | null;
  product: CatalogProductRecord | null;
  candidates: CatalogSearchCandidate[];
  missing_fields: string[];
  evidence: Array<{
    source: string;
    revision: number;
    field_scope: string;
  }>;
  etag: string;
  verify_until: string;
  source_mode: 'fixture' | 'api' | 'cache';
  cache_state?: CacheState;
  cache_verified_until?: string | null;
  cache_received_at?: string | null;
  cached_entry_invalidated?: boolean;
  network_error?: CatalogNetworkErrorInfo | null;
  fields?: CatalogFieldEvidence[];
  from_search_selection?: boolean;
}

export type EvaluationLevel =
  | 'RED'
  | 'YELLOW'
  | 'INSUFFICIENT_DATA'
  | 'GREEN'
  | 'NOT_EVALUATED';

export const EVALUATION_LEVEL_LABELS: Record<EvaluationLevel, string> = {
  RED: 'Đỏ – Phát hiện rủi ro theo hồ sơ',
  YELLOW: 'Vàng – Cần lưu ý',
  INSUFFICIENT_DATA: 'Chưa đủ dữ liệu',
  GREEN: 'Xanh – Chưa phát hiện cảnh báo trong phạm vi đã kiểm tra',
  NOT_EVALUATED: 'Chưa đánh giá',
};

export interface DailyConfirmationEntry {
  entry_id: string;
  profile_id: string;
  /** ISO-8601 local calendar date (YYYY-MM-DD) */
  local_date: string;
  /** IANA timezone or UTC offset (e.g. 'Asia/Ho_Chi_Minh' or '+07:00') */
  timezone: string;
  /** UTC timestamp ISO-8601 Z when user confirmed */
  confirmed_at: string;
  metric: string;
  amount: string;
  unit: string;
  scope: 'day' | 'meal' | 'serving';
  /** Whether the confirmed daily total already includes the currently scanned portion (TC-19) */
  includes_current_portion?: boolean;
  note?: string;
}

export type ConflictFieldKey =
  | 'display_name'
  | 'avatar_label'
  | 'role_label'
  | 'allergen_ids'
  | 'custom_allergens'
  | 'condition_ids'
  | 'clinical_context'
  | 'personal_targets'
  | 'rules'
  | 'portion';

export interface PersonalTargetRule {
  id: string;
  metric: 'sodium_mg' | 'potassium_mg' | 'protein_g' | 'carbohydrate_g' | 'total_sugars_g';
  unit: string;
  basis: 'per_serving' | 'per_day' | 'per_kg_day';
  operator: '>' | '>=' | '<' | '<=' | 'between';
  threshold?: string;
  min_inclusive?: string;
  max_inclusive?: string;
  level?: 'RED' | 'YELLOW';
  requires_context?: Array<'weight_kg' | 'age_years' | 'pregnancy' | 'ckd_stage'>;
  source_id?: string;
  label_vi?: string;
  origin?: 'reference_applied' | 'clinician_entered';
}

export interface FamilyClinicalContext {
  sex?: 'male' | 'female' | 'unknown' | null;
  height_cm?: string | null;
  weight_kg?: string | null;
  age_years?: number | null;
  pregnancy?: boolean | null;
  ckd_stage?: string | null;
  gout_status?: 'confirmed_gout' | 'asymptomatic_hyperuricemia' | 'unknown' | null;
  diabetes_type?: 'type1' | 'type2' | 'gestational' | 'prediabetes' | 'unknown' | null;
  uses_insulin?: boolean | null;
  ckd_therapy?: 'non_dialysis' | 'dialysis' | 'transplant' | 'unknown' | null;
  ckd_potassium_restricted?: boolean | null;
  ckd_phosphorus_restricted?: boolean | null;
}

export interface FamilyProfileSnapshot {
  id: string;
  display_name: string;
  avatar_label?: string;
  role_label?: string;
  allergen_ids?: string[];
  custom_allergens?: string[];
  condition_ids?: string[];
  rules: string[];
  personal_targets?: PersonalTargetRule[];
  clinical_context?: FamilyClinicalContext;
  portion?: {
    amount: string;
    unit: string;
  };
  daily_confirmations?: DailyConfirmationEntry[];
  local_version: number;
  source: 'fixture' | 'sqlite';
  conflicting_fields?: ConflictFieldKey[];
}

export interface RuleVersionRef {
  rule_id: string;
  version: string;
}

export interface EvaluationFinding {
  metric: string;
  value: string | null;
  unit: string | null;
  basis: 'per_serving' | 'day_projected' | 'allergen_presence' | 'label_observation';
  operator: '>' | '>=' | '<' | '<=' | 'between' | 'presence' | 'info' | null;
  threshold: string | null;
  rule_id: string;
  rule_version: string;
  level: EvaluationLevel;
  calculation?: string | null;
  evidence_refs: string[];
}

export interface DailyProjectionSummary {
  metric: string;
  unit: string;
  portion_contribution: string;
  daily_limit: string;
  percent_of_limit: string;
  consumed_today: string | null;
  projected_if_consumed: string | null;
  includes_current_portion: boolean;
  label_vi: string;
}

export interface ResolvedExplanationSource {
  id: string;
  version: number;
  scope_vi: string;
  url?: string;
}

export interface ResolvedExplanation {
  mode: 'verified_package' | 'template_fallback';
  rule_id: string | null;
  rule_version: string;
  headline_vi: string;
  general_note_vi: string;
  sources: ResolvedExplanationSource[];
  fallback_reason_vi?: string | null;
}

export interface ProfileEvaluationOutcome {
  profile_id: string;
  display_name: string;
  level: EvaluationLevel;
  summary: string;
  portion?: {
    amount: string;
    unit: string;
  };
  portion_source?: 'user' | 'label' | 'profile_default';
  missing: string[];
  evidence_refs: string[];
  findings?: EvaluationFinding[];
  calculation?: string | null;
  rule_versions?: RuleVersionRef[];
  daily_projection?: DailyProjectionSummary | null;
  scan_id?: string;
  snapshot_key?: string;
  input_revision: string;
  is_fixture_preview: boolean;
}

export interface KnowledgePackageStatus {
  installedAt?: string;
  installed: boolean;
  release_no: number | null;
  schema_version: number;
  mode: 'fixture_fallback' | 'signed_package';
  note: string;
}

export interface OnnxProbeResult {
  ok: boolean;
  runtimePackage: string;
  modelFile: string;
  modelSha256: string;
  initMs: number;
  inferenceMs: number;
  outputMeanLuma: number | null;
  expectedMeanLuma: number;
  maxAbsError: number | null;
  supportedBackends?: string[];
  error?: string;
}

export interface SqliteProbeResult {
  ok: boolean;
  sqliteVersion: string | null;
  userVersion: number | null;
  tableCount: number;
  roundTripVerified: boolean;
  probeMs: number;
  error?: string;
}

export interface SecureStoreProbeResult {
  ok: boolean;
  available: boolean;
  roundTripVerified: boolean;
  deleteVerified: boolean;
  probeMs: number;
  error?: string;
}

export interface ScanSession {
  scan_id: string;
  gtin14: string | null;
  rawCode: string;
  rawType: string;
  market: string;
  normalizedSymbology: BarcodeSymbology | 'unknown';
  inputSource: 'camera' | 'manual' | 'search' | 'quick_fixture';
  selectedProductId: string | null;
  label_revision: number | null;
  evidence_revision: number;
  duplicateCount: number;
  lookup: CatalogLookupResponse | null;
  createdAt: string;
  updatedAt: string;
}

export type {
  OcrBoundingBox,
  OcrCaptureInput,
  OcrEngineAdapter,
  OcrEvidenceRef,
  OcrExtractedField,
  OcrLineObservation,
  OcrRegionKind,
  OcrRegionObservation,
  OcrRegionStatus,
  OcrRunResult,
} from '../features/ocr/ocrTypes';
export type {
  FieldConflictRecord,
  OcrRepairRecord,
  PackageMismatchRejection,
  ReconciledEvidenceItem,
  ReconciledField,
  ReconciledProductEvidence,
} from '../features/ocr/reconciliation';
export type {
  LabelCapturePlan,
  NonLabelMissingCode,
  NonLabelMissingItem,
} from '../features/ocr/capturePlanner';
export type {
  NormalizedAdditiveEntry,
  NormalizedIngredientEntry,
} from '../features/ocr/labelNormalizer';
