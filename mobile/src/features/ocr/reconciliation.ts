import {
  AllergenDeclaration,
  CatalogLookupResponse,
  CatalogProductRecord,
  CatalogTransportStatus,
  FieldVerificationStatus,
} from '../../app/contracts';
import demoCatalogJson from '../../fixtures/demoCatalog.json';
import { LOCAL_TEST_PRODUCTS } from '../scan/fixtureCatalog';
import { VERIFIED_VN_PRODUCTS } from '../scan/verifiedVnAdapter';
import {
  NormalizedAdditiveEntry,
  NormalizedIngredientEntry,
  extractAllergensFromLines,
  extractNutrientCandidates,
  foldVietnamese,
  normalizeDecimalString,
  normalizeIngredientsAndAdditives,
  normalizeUnitToken,
  parseLabelBasis,
} from './labelNormalizer';
import {
  OcrBasisParsed,
  OcrBoundingBox,
  OcrRegionStatus,
  OcrRunResult,
} from './ocrTypes';

/**
 * SCAN-04 label reconciliation layer (`FR-07`, `FR-10`, `FR-12`, `FR-13`, `FR-14`,
 * SRS §6.1, §7 TC-03/04/05/20, §10).
 * Pure TypeScript — zero native imports.
 */

export interface OcrRepairRecord {
  raw_text: string;
  raw_token: string;
  repaired_value: string;
  source_type: 'catalog';
  source_product_id: string;
  source_revision: number;
  source_field: string;
  reason: string;
}

export interface FieldConflictRecord {
  kind: 'new_label_detected' | 'value_mismatch' | 'allergen_added' | 'unit_mismatch';
  catalog_value: string | null;
  label_value: string | null;
  summary_vi: string;
}

export interface ReconciledEvidenceItem {
  source_type: 'catalog' | 'ocr_image';
  source_id: string;
  scan_id?: string;
  image_id?: string;
  revision: number;
  region?: string;
}

export interface ReconciledField {
  field_key: string;
  kind: 'nutrient' | 'allergen' | 'ingredient' | 'meta';
  raw_text: string | null;
  value: string | null;
  unit: string | null;
  basis: OcrBasisParsed | null;
  status: FieldVerificationStatus;
  region_state?: OcrRegionStatus;
  bbox?: OcrBoundingBox;
  confidence?: number;
  model_version?: string;
  repair?: OcrRepairRecord | null;
  conflict?: FieldConflictRecord | null;
  issue_note?: string | null;
  evidence: ReconciledEvidenceItem[];
}

export interface PackageMismatchRejection {
  split_turn_required: true;
  image_id: string;
  reason_code: 'SCAN_ID_MISMATCH' | 'LABEL_REVISION_MISMATCH' | 'SKU_IDENTITY_MISMATCH';
  reason_vi: string;
  detected_product_id?: string | null;
}

export interface ReconciledProductEvidence {
  contract_version: 'v1';
  scan_id: string;
  product_id: string | null;
  gtin14: string | null;
  label_revision: number;
  evidence_revision: number;
  catalog_status: CatalogTransportStatus | 'none';
  new_label_detected: boolean;
  fields: Record<string, ReconciledField>;
  declared_allergens: AllergenDeclaration[];
  allergen_status: FieldVerificationStatus;
  allergen_region_state?: OcrRegionStatus;
  normalized_ingredients: NormalizedIngredientEntry[];
  additives: NormalizedAdditiveEntry[];
  rejected_captures: PackageMismatchRejection[];
  accepted_image_ids: string[];
  effective_product: CatalogProductRecord | null;
}

export function isFieldStatusUsable(status: FieldVerificationStatus | undefined): boolean {
  return status === 'verified_catalog' || status === 'verified_label' || status === 'reconciled';
}

/**
 * Classic single-character OCR glyph confusion substitutions (`O`/`o`->`0`, `I`/`l`/`|`->`1`, `S`->`5`, `B`->`8`).
 * Returns true ONLY when translating those suspect glyphs matches the exact catalog value numerically.
 */
export function canRepairSuspectNumericToken(
  rawToken: string,
  catalogValue: string,
): boolean {
  const cleanedRaw = rawToken.trim().replace(/\s+/g, '').replace(/,/g, '.');
  if (!cleanedRaw) return false;
  const translated = cleanedRaw
    .replace(/[Oo]/g, '0')
    .replace(/[Il|]/g, '1')
    .replace(/[Ss]/g, '5')
    .replace(/B/g, '8');
  const normTranslated = normalizeDecimalString(translated);
  const normCatalog = normalizeDecimalString(catalogValue);
  if (normTranslated === null || normCatalog === null) return false;
  return Number(normTranslated) === Number(normCatalog) && normTranslated === normCatalog;
}

function defaultReferenceProducts(): CatalogProductRecord[] {
  const demo = (demoCatalogJson as { products: CatalogProductRecord[] }).products ?? [];
  return [...demo, ...VERIFIED_VN_PRODUCTS, ...LOCAL_TEST_PRODUCTS];
}

const GENERIC_INGREDIENT_STOPWORDS = new Set([
  'nuoc',
  'duong',
  'muoi',
  'dau thuc vat',
  'huong lieu',
  'thanh phan',
]);

function tokenizeSignatureIngredients(ingredientsText: string): string[] {
  const cleaned = foldVietnamese(ingredientsText)
    .replace(/^thanh\s+phan\s*[:\-]?\s*/i, '')
    .trim();
  return cleaned
    .split(/[,;.]/)
    .map((s) => s.replace(/\([^)]*\)/g, '').trim())
    .filter((s) => s.length >= 3 && !GENERIC_INGREDIENT_STOPWORDS.has(s));
}

function detectSkuIdentityMismatch(
  run: OcrRunResult,
  activeProduct: CatalogProductRecord | null,
  activeGtin14: string | null,
  anchorHint: string | null,
  referenceProducts: CatalogProductRecord[],
  knownHintByImageId?: Record<string, string>,
): { matchedProductId: string; reason: string } | null {
  const explicitHint = run.product_id_hint ?? knownHintByImageId?.[run.image_id] ?? null;
  if (explicitHint) {
    if (activeProduct && explicitHint !== activeProduct.id) {
      return {
        matchedProductId: explicitHint,
        reason: `Ảnh chụp được xác định thuộc sản phẩm "${explicitHint}" khác với bao bì đang xem ("${activeProduct.id}").`,
      };
    }
    if (!activeProduct && anchorHint && explicitHint !== anchorHint) {
      return {
        matchedProductId: explicitHint,
        reason: `Ảnh mới thuộc sản phẩm "${explicitHint}" khác với ảnh trước đó trong cùng lượt quét.`,
      };
    }
  }

  // 2. Check explicit GTIN-13/GTIN-14 strings if OCR captured a full barcode number on packaging
  const combinedRaw = run.regions.map((r) => r.raw_text).join('\n');
  const codeMatches = combinedRaw.match(/\b(\d{13,14})\b/g) ?? [];
  const activeGtin13 = activeProduct?.gtin13 ?? (activeGtin14 ? activeGtin14.slice(1) : null);
  for (const digits of codeMatches) {
    const as14 = digits.length === 13 ? `0${digits}` : digits;
    if (activeGtin14 && as14 !== activeGtin14 && (!activeGtin13 || digits !== activeGtin13)) {
      const other = referenceProducts.find((p) => p.gtin14 === as14 || p.gtin13 === digits);
      return {
        matchedProductId: other?.id ?? as14,
        reason: `Ảnh chứa mã vạch ${digits} thuộc bao bì khác với mã đang quét (${activeProduct?.gtin13 ?? activeGtin14}).`,
      };
    }
  }

  // 3. Compare clear ingredients region against published reference catalog when activeProduct has ingredients
  if (activeProduct && activeProduct.ingredients) {
    const ingRegion = run.regions.find((r) => r.region === 'ingredients' && r.usable);
    if (ingRegion && ingRegion.raw_text.trim()) {
      const activeTokens = tokenizeSignatureIngredients(activeProduct.ingredients);
      const ocrTokens = tokenizeSignatureIngredients(ingRegion.raw_text);
      if (activeTokens.length >= 2 && ocrTokens.length >= 2) {
        const overlapsActive = ocrTokens.some((ot) =>
          activeTokens.some((at) => at === ot || at.includes(ot) || ot.includes(at)),
        );
        if (!overlapsActive) {
          for (const ref of referenceProducts) {
            if (ref.id === activeProduct.id || ref.status === 'draft') continue;
            const refTokens = tokenizeSignatureIngredients(ref.ingredients ?? '');
            const hits = ocrTokens.filter((ot) =>
              refTokens.some((rt) => rt === ot || rt.includes(ot) || ot.includes(rt)),
            );
            if (hits.length >= 2) {
              return {
                matchedProductId: ref.id,
                reason: `Thành phần đọc được (${hits.join(', ')}) khớp với bao bì "${ref.name}" chứ không khớp "${activeProduct.name}".`,
              };
            }
          }
        }
      }
    }
  }

  return null;
}

export function validateSingleCaptureBinding(params: {
  scan_id: string;
  lookup: CatalogLookupResponse | null;
  run: OcrRunResult;
  anchorProductHint?: string | null;
  catalogReferenceProducts?: CatalogProductRecord[];
  knownHintByImageId?: Record<string, string>;
}): PackageMismatchRejection | null {
  const { scan_id, lookup, run, knownHintByImageId } = params;
  if (run.scan_id !== scan_id) {
    return {
      split_turn_required: true,
      image_id: run.image_id,
      reason_code: 'SCAN_ID_MISMATCH',
      reason_vi: `Ảnh (${run.scan_id}) không thuộc lượt quét hiện tại (${scan_id}). Vui lòng tách lượt quét mới.`,
    };
  }

  const refs = params.catalogReferenceProducts ?? defaultReferenceProducts();
  const mismatch = detectSkuIdentityMismatch(
    run,
    lookup?.product ?? null,
    lookup?.gtin14 ?? null,
    params.anchorProductHint ?? null,
    refs,
    knownHintByImageId,
  );
  if (mismatch) {
    return {
      split_turn_required: true,
      image_id: run.image_id,
      reason_code: 'SKU_IDENTITY_MISMATCH',
      reason_vi: `${mismatch.reason} Hãy bắt đầu một lượt quét riêng cho sản phẩm này.`,
      detected_product_id: mismatch.matchedProductId,
    };
  }

  return null;
}

function expectedNutrientUnit(fieldKey: string): 'mg' | 'g' | 'mL' | 'kcal' {
  if (fieldKey === 'energy_kcal') return 'kcal';
  if (fieldKey.endsWith('_mg')) return 'mg';
  if (fieldKey.endsWith('_ml')) return 'mL';
  return 'g';
}

function sameDecimalValue(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  const na = normalizeDecimalString(a);
  const nb = normalizeDecimalString(b);
  if (na === null || nb === null) return false;
  return Number(na) === Number(nb);
}

function buildSeedFields(product: CatalogProductRecord | null): Record<string, ReconciledField> {
  const fields: Record<string, ReconciledField> = {};
  if (!product) return fields;

  const isPublished = product.status === 'published';
  const catEvidence: ReconciledEvidenceItem = {
    source_type: 'catalog',
    source_id: `${product.provenance}/${product.id}`,
    revision: product.revision,
    region: 'catalog_record',
  };

  for (const [key, val] of Object.entries(product.nutrients)) {
    const unit = expectedNutrientUnit(key);
    const hasVal = val !== null && val !== undefined;
    fields[key] = {
      field_key: key,
      kind: 'nutrient',
      raw_text: hasVal ? `${val} ${unit}` : null,
      value: hasVal ? val : null,
      unit: hasVal ? unit : null,
      basis: {
        amount: product.measure_basis.amount,
        unit: product.measure_basis.unit,
        kind:
          product.measure_basis.amount === '100'
            ? product.measure_basis.unit === 'mL'
              ? 'per_100ml'
              : 'per_100g'
            : 'per_serving',
      },
      status: !hasVal ? 'missing' : isPublished ? 'verified_catalog' : 'needs_verification',
      evidence: hasVal ? [catEvidence] : [],
    };
  }

  fields.allergen_declaration = {
    field_key: 'allergen_declaration',
    kind: 'allergen',
    raw_text:
      product.declared_allergens.length > 0
        ? product.declared_allergens.map((a) => a.text).join(' ')
        : null,
    value:
      product.declared_allergens.length > 0
        ? product.declared_allergens.map((a) => a.text).join(' ')
        : null,
    unit: null,
    basis: null,
    status: isPublished ? 'verified_catalog' : 'needs_verification',
    evidence: [catEvidence],
  };

  fields.ingredients_text = {
    field_key: 'ingredients_text',
    kind: 'ingredient',
    raw_text: product.ingredients || null,
    value: product.ingredients || null,
    unit: null,
    basis: null,
    status:
      !product.ingredients
        ? 'missing'
        : isPublished
          ? 'verified_catalog'
          : 'needs_verification',
    evidence: product.ingredients ? [catEvidence] : [],
  };

  return fields;
}

/**
 * Reconcile catalog lookup response with one or more same-package OCR runs (`SCAN-04`).
 */
export function reconcileLabelEvidence(params: {
  scan_id: string;
  lookup: CatalogLookupResponse | null;
  ocrRuns: OcrRunResult[];
  catalogReferenceProducts?: CatalogProductRecord[];
  knownHintByImageId?: Record<string, string>;
}): ReconciledProductEvidence {
  const { scan_id, lookup, ocrRuns } = params;
  const catalogProduct = lookup?.product ?? null;
  const refs = params.catalogReferenceProducts ?? defaultReferenceProducts();
  const labelRevision = catalogProduct?.revision ?? lookup?.label_version ?? 1;

  const fields = buildSeedFields(catalogProduct);
  let declaredAllergens: AllergenDeclaration[] = catalogProduct
    ? catalogProduct.declared_allergens.map((a) => ({ ...a }))
    : [];
  let allergenStatus: FieldVerificationStatus = catalogProduct
    ? catalogProduct.status === 'published'
      ? 'verified_catalog'
      : 'needs_verification'
    : 'missing';
  let allergenRegionState: OcrRegionStatus | undefined;

  const ingInitial = catalogProduct?.ingredients
    ? normalizeIngredientsAndAdditives(catalogProduct.ingredients)
    : { ingredients: [], additives: [] };
  let normalizedIngredients = ingInitial.ingredients;
  let additives = ingInitial.additives;

  const rejectedCaptures: PackageMismatchRejection[] = [];
  const acceptedImageIds: string[] = [];
  let newLabelDetected = false;
  let maxEvidenceRevision = 0;
  let ocrMeasureBasis: OcrBasisParsed | null = null;
  let anchorProductHint: string | null = catalogProduct?.id ?? null;
  let productNameOverride: string | null = null;
  let usedManualNutrition = false;
  const manualNutrientKeys = new Set<string>();

  const catBasisUnit = catalogProduct?.measure_basis.unit;
  const catBasisAmount = catalogProduct?.measure_basis.amount;

  for (const run of ocrRuns) {
    const mismatch = validateSingleCaptureBinding({
      scan_id,
      lookup,
      run,
      anchorProductHint,
      catalogReferenceProducts: refs,
      knownHintByImageId: params.knownHintByImageId,
    });
    if (mismatch) {
      rejectedCaptures.push(mismatch);
      continue;
    }

    if (!anchorProductHint) {
      anchorProductHint =
        run.product_id_hint ?? params.knownHintByImageId?.[run.image_id] ?? null;
    }
    if (run.product_name_override?.trim()) {
      productNameOverride = run.product_name_override.trim();
    }
    acceptedImageIds.push(run.image_id);
    if (run.evidence_version > maxEvidenceRevision) {
      maxEvidenceRevision = run.evidence_version;
    }

    const canRepairWithCatalog =
      catalogProduct !== null &&
      catalogProduct.status === 'published' &&
      run.label_revision === catalogProduct.revision;

    // --- 1. Nutrition region ---
    const nutritionObs = run.regions.find((r) => r.region === 'nutrition');
    if (nutritionObs) {
      const nutEvidence: ReconciledEvidenceItem = {
        source_type: 'ocr_image',
        source_id: `ocr:${run.scan_id}:${run.image_id}`,
        scan_id: run.scan_id,
        image_id: run.image_id,
        revision: run.evidence_version,
        region: 'nutrition_table',
      };

      if (!nutritionObs.usable) {
        // Keep usable catalog values if already verified; otherwise mark exact region problem
        for (const fKey of Object.keys(fields)) {
          if (fields[fKey].kind === 'nutrient' && fields[fKey].status === 'missing') {
            fields[fKey] = {
              ...fields[fKey],
              region_state: nutritionObs.status,
              issue_note: nutritionObs.retake_reason,
              evidence: [...fields[fKey].evidence, nutEvidence],
            };
          }
        }
      } else {
        const parsedBasis = parseLabelBasis(nutritionObs.lines.map((l) => l.text));
        if (parsedBasis) {
          ocrMeasureBasis = parsedBasis;
        }
        const candidates = extractNutrientCandidates(nutritionObs.lines, parsedBasis);

        for (const cand of candidates) {
          const existing = fields[cand.field_key];
          const catRawVal = catalogProduct?.nutrients[cand.field_key];
          const catHasVal = catRawVal !== null && catRawVal !== undefined;
          const catUnit = expectedNutrientUnit(cand.field_key);

          // Case A: Controlled catalog-backed OCR repair (TC-03: "4O0 mg" -> "400 mg")
          if (cand.value === null && cand.suspect_token) {
            const unitMatchesCatalog = normalizeUnitToken(cand.unit) === catUnit;
            if (
              canRepairWithCatalog &&
              catHasVal &&
              unitMatchesCatalog &&
              canRepairSuspectNumericToken(cand.suspect_token, catRawVal as string)
            ) {
              const catEv: ReconciledEvidenceItem = {
                source_type: 'catalog',
                source_id: `${catalogProduct.provenance}/${catalogProduct.id}`,
                revision: catalogProduct.revision,
                region: cand.field_key,
              };
              fields[cand.field_key] = {
                field_key: cand.field_key,
                kind: 'nutrient',
                raw_text: cand.raw_text,
                value: catRawVal as string,
                unit: catUnit,
                basis: cand.basis ?? existing?.basis ?? null,
                status: 'reconciled',
                bbox: cand.bbox,
                confidence: cand.confidence,
                model_version: run.model_version,
                repair: {
                  raw_text: cand.raw_text,
                  raw_token: cand.suspect_token,
                  repaired_value: catRawVal as string,
                  source_type: 'catalog',
                  source_product_id: catalogProduct.id,
                  source_revision: catalogProduct.revision,
                  source_field: cand.field_key,
                  reason: `Hiệu chỉnh "${cand.suspect_token}" → "${catRawVal}" theo đúng bản ghi ${catalogProduct.id} (rev #${catalogProduct.revision}).`,
                },
                evidence: [nutEvidence, catEv],
              };
            } else {
              // Cannot repair from draft / mismatched revision / missing value / other variant -> needs_verification
              fields[cand.field_key] = {
                field_key: cand.field_key,
                kind: 'nutrient',
                raw_text: cand.raw_text,
                value: null,
                unit: cand.unit,
                basis: cand.basis ?? existing?.basis ?? null,
                status: 'needs_verification',
                bbox: cand.bbox,
                confidence: cand.confidence,
                model_version: run.model_version,
                issue_note:
                  catalogProduct && run.label_revision !== catalogProduct.revision
                    ? `Phiên bản nhãn ảnh (#${run.label_revision}) khác kho (#${catalogProduct.revision}) — không tự sửa chuỗi "${cand.suspect_token}".`
                    : cand.issue_note ??
                      `Chưa đủ căn cứ cùng phiên bản để hiệu chỉnh "${cand.suspect_token}".`,
                evidence: [nutEvidence],
              };
            }
            continue;
          }

          // Case B: Unreadable / suspicious unit (e.g. Lotte Xylitol "86,5 9", "360,2 kical") -> never coerce!
          if (cand.status === 'needs_verification') {
            fields[cand.field_key] = {
              field_key: cand.field_key,
              kind: 'nutrient',
              raw_text: cand.raw_text,
              value: cand.value,
              unit: cand.unit,
              basis: cand.basis ?? existing?.basis ?? null,
              status: 'needs_verification',
              bbox: cand.bbox,
              confidence: cand.confidence,
              model_version: run.model_version,
              issue_note: cand.issue_note,
              evidence: [nutEvidence],
            };
            continue;
          }

          // Case C: Clean OCR number + clean unit (`verified_label`)
          const basisCompatible =
            !catalogProduct ||
            !cand.basis ||
            (cand.basis.unit === catBasisUnit && cand.basis.amount === catBasisAmount);

          if (!basisCompatible && catHasVal) {
            newLabelDetected = true;
            fields[cand.field_key] = {
              field_key: cand.field_key,
              kind: 'nutrient',
              raw_text: cand.raw_text,
              value: cand.value,
              unit: cand.unit,
              basis: cand.basis,
              status: 'conflicting',
              bbox: cand.bbox,
              confidence: cand.confidence,
              model_version: run.model_version,
              conflict: {
                kind: 'unit_mismatch',
                catalog_value: `${catRawVal} ${catUnit} / ${catBasisAmount} ${catBasisUnit}`,
                label_value: `${cand.value} ${cand.unit} / ${cand.basis?.amount} ${cand.basis?.unit}`,
                summary_vi: `Cơ sở công bố trên ảnh (${cand.basis?.amount} ${cand.basis?.unit}) khác kho (${catBasisAmount} ${catBasisUnit}).`,
              },
              evidence: [...(existing?.evidence ?? []), nutEvidence],
            };
            continue;
          }

          // Compare with existing catalog value if any (normalize g <-> mg when applicable)
          let scaledOcrVal = cand.value;
          let targetUnit = cand.unit;
          if (catUnit === 'mg' && cand.unit === 'g' && cand.value !== null) {
            scaledOcrVal = String(Number(cand.value) * 1000);
            targetUnit = 'mg';
          }

          if (run.model_version === 'manual-label-entry-v1') {
            usedManualNutrition = true;
            manualNutrientKeys.add(cand.field_key);
          }

          if (
            catalogProduct &&
            catalogProduct.status === 'published' &&
            catHasVal &&
            run.model_version !== 'manual-label-entry-v1'
          ) {
            if (sameDecimalValue(scaledOcrVal, catRawVal)) {
              const catEv: ReconciledEvidenceItem = {
                source_type: 'catalog',
                source_id: `${catalogProduct.provenance}/${catalogProduct.id}`,
                revision: catalogProduct.revision,
                region: cand.field_key,
              };
              fields[cand.field_key] = {
                field_key: cand.field_key,
                kind: 'nutrient',
                raw_text: cand.raw_text,
                value: catRawVal as string,
                unit: catUnit,
                basis: cand.basis ?? existing?.basis ?? null,
                status: 'reconciled',
                bbox: cand.bbox,
                confidence: cand.confidence,
                model_version: run.model_version,
                evidence: [nutEvidence, catEv],
              };
            } else {
              // Mismatch against published catalog -> flag conflicting / new label detected (SRS §6.1)
              newLabelDetected = true;
              fields[cand.field_key] = {
                field_key: cand.field_key,
                kind: 'nutrient',
                raw_text: cand.raw_text,
                value: scaledOcrVal,
                unit: targetUnit,
                basis: cand.basis ?? existing?.basis ?? null,
                status: 'conflicting',
                bbox: cand.bbox,
                confidence: cand.confidence,
                model_version: run.model_version,
                conflict: {
                  kind: 'value_mismatch',
                  catalog_value: `${catRawVal} ${catUnit}`,
                  label_value: `${scaledOcrVal} ${targetUnit}`,
                  summary_vi: `Nhãn chụp ghi ${scaledOcrVal} ${targetUnit}, khác bản kho (${catRawVal} ${catUnit}).`,
                },
                evidence: [...(existing?.evidence ?? []), nutEvidence],
              };
            }
          } else {
            // Either catalog field was null (`rice-partial` sodium_mg), `needs_verification`, or `not_found`
            if (
              catalogProduct &&
              catalogProduct.status === 'needs_verification' &&
              catHasVal &&
              !sameDecimalValue(scaledOcrVal, catRawVal)
            ) {
              newLabelDetected = true;
            }
            fields[cand.field_key] = {
              field_key: cand.field_key,
              kind: 'nutrient',
              raw_text: cand.raw_text,
              value: scaledOcrVal,
              unit: targetUnit,
              basis: cand.basis ?? existing?.basis ?? null,
              status: 'verified_label',
              bbox: cand.bbox,
              confidence: cand.confidence,
              model_version: run.model_version,
              evidence: [nutEvidence],
            };
          }
        }
      }
    }

    // --- 2. Allergens region ---
    const allergenObs = run.regions.find((r) => r.region === 'allergens');
    if (allergenObs) {
      const algEvidence: ReconciledEvidenceItem = {
        source_type: 'ocr_image',
        source_id: `ocr:${run.scan_id}:${run.image_id}`,
        scan_id: run.scan_id,
        image_id: run.image_id,
        revision: run.evidence_version,
        region: 'allergen_notice',
      };

      if (!allergenObs.usable) {
        // TC-05: glaring/occluded allergen region -> if catalog did NOT already publish verified
        // allergens, allergen_status MUST become missing with exact region_state so evaluator
        // emits INSUFFICIENT_DATA instead of assuming absence!
        const hasPublishedCatalogAllergens =
          catalogProduct !== null && catalogProduct.status === 'published';
        if (!hasPublishedCatalogAllergens) {
          allergenStatus = 'missing';
          allergenRegionState = allergenObs.status;
          fields.allergen_declaration = {
            field_key: 'allergen_declaration',
            kind: 'allergen',
            raw_text: '',
            value: null,
            unit: null,
            basis: null,
            status: 'missing',
            region_state: allergenObs.status,
            bbox: allergenObs.bbox,
            confidence: allergenObs.confidence,
            model_version: run.model_version,
            issue_note: allergenObs.retake_reason,
            evidence: [algEvidence],
          };
        }
      } else {
        const extracted = extractAllergensFromLines(
          allergenObs.lines.map((l) => l.text),
          'allergens',
        );
        allergenRegionState = 'clear';
        const catalogIds = new Set(
          (catalogProduct?.declared_allergens ?? []).map((a) => a.id),
        );
        const added = extracted.declarations.filter((d) => !catalogIds.has(d.id));

        if (added.length > 0 && catalogProduct && run.model_version !== 'manual-label-entry-v1') {
          // TC-04 / FR-13: OCR directly verified an allergen not in old catalog -> new label detected,
          // keep direct evidence active for safety!
          newLabelDetected = true;
          declaredAllergens = extracted.declarations;
          allergenStatus = 'verified_label';
          fields.allergen_declaration = {
            field_key: 'allergen_declaration',
            kind: 'allergen',
            raw_text: extracted.raw_text,
            value: extracted.declarations.map((d) => d.text).join(' '),
            unit: null,
            basis: null,
            status: 'verified_label',
            region_state: 'clear',
            bbox: allergenObs.bbox,
            confidence: allergenObs.confidence,
            model_version: run.model_version,
            conflict: {
              kind: 'allergen_added',
              catalog_value:
                catalogProduct.declared_allergens.length > 0
                  ? catalogProduct.declared_allergens.map((a) => a.text).join(' ')
                  : 'Không ghi nhận trên bản cũ',
              label_value: extracted.declarations.map((d) => d.text).join(' '),
              summary_vi: `Nhãn chụp hiện tại ghi "${extracted.declarations.map((d) => d.text).join(' ')}" — khác với bản ghi cũ trong kho.`,
            },
            evidence: [algEvidence],
          };
        } else if (extracted.status === 'needs_verification') {
          allergenStatus = 'needs_verification';
          declaredAllergens = [];
          fields.allergen_declaration = {
            field_key: 'allergen_declaration',
            kind: 'allergen',
            raw_text: extracted.raw_text,
            value: null,
            unit: null,
            basis: null,
            status: 'needs_verification',
            region_state: 'clear',
            bbox: allergenObs.bbox,
            confidence: allergenObs.confidence,
            model_version: run.model_version,
            issue_note: extracted.ambiguous_terms
              .map((a) => `${a.term}: ${a.reason_vi}`)
              .join(' '),
            evidence: [algEvidence],
          };
        } else {
          const isManualEntry = run.model_version === 'manual-label-entry-v1';
          // Manual entry replaces provisional/community allergen tags cleanly; OCR keeps catalog if empty
          const mergedAllergens =
            isManualEntry || extracted.declarations.length > 0
              ? extracted.declarations
              : declaredAllergens;
          declaredAllergens = mergedAllergens;
          allergenStatus =
            catalogProduct && catalogProduct.status === 'published' && !isManualEntry
              ? 'reconciled'
              : 'verified_label';
          fields.allergen_declaration = {
            field_key: 'allergen_declaration',
            kind: 'allergen',
            raw_text: extracted.raw_text,
            value:
              mergedAllergens.length > 0
                ? mergedAllergens.map((d) => d.text).join(' ')
                : extracted.raw_text || 'Không ghi nhận dị nguyên công bố',
            unit: null,
            basis: null,
            status: allergenStatus,
            region_state: 'clear',
            bbox: allergenObs.bbox,
            confidence: allergenObs.confidence,
            model_version: run.model_version,
            evidence: [algEvidence],
          };
        }
      }
    }

    // --- 3. Ingredients region ---
    const ingObs = run.regions.find((r) => r.region === 'ingredients');
    if (ingObs && ingObs.usable && ingObs.raw_text.trim()) {
      const ingEvidence: ReconciledEvidenceItem = {
        source_type: 'ocr_image',
        source_id: `ocr:${run.scan_id}:${run.image_id}`,
        scan_id: run.scan_id,
        image_id: run.image_id,
        revision: run.evidence_version,
        region: 'ingredients_panel',
      };
      const normIng = normalizeIngredientsAndAdditives(ingObs.raw_text);
      normalizedIngredients = normIng.ingredients;
      additives = normIng.additives;
      fields.ingredients_text = {
        field_key: 'ingredients_text',
        kind: 'ingredient',
        raw_text: ingObs.raw_text,
        value: ingObs.raw_text,
        unit: null,
        basis: null,
        status: 'verified_label',
        region_state: 'clear',
        bbox: ingObs.bbox,
        confidence: ingObs.confidence,
        model_version: run.model_version,
        evidence: [ingEvidence],
      };

      // Also extract explicit allergens mentioned inside ingredients if allergens region wasn't captured
      if (allergenStatus === 'missing' || allergenStatus === 'needs_verification') {
        const ingAllergens = extractAllergensFromLines(
          ingObs.lines.map((l) => l.text),
          'ingredients',
        );
        if (ingAllergens.declarations.length > 0) {
          declaredAllergens = ingAllergens.declarations;
          allergenStatus = 'verified_label';
          fields.allergen_declaration = {
            field_key: 'allergen_declaration',
            kind: 'allergen',
            raw_text: ingAllergens.raw_text,
            value: ingAllergens.declarations.map((d) => d.text).join(' '),
            unit: null,
            basis: null,
            status: 'verified_label',
            evidence: [ingEvidence],
          };
        }
      }
    }
  }

  // Construct effective_product combining catalog record + verified/reconciled OCR fields
  let effectiveProduct: CatalogProductRecord | null = null;
  if (catalogProduct) {
    const isCommunityFallback = catalogProduct.provenance === 'openfoodfacts-live';
    const mergedNutrients: Record<string, string | null> = { ...catalogProduct.nutrients };
    for (const [k, field] of Object.entries(fields)) {
      if (field.kind !== 'nutrient' || k === 'salt_g') continue;
      if (
        usedManualNutrition &&
        catalogProduct.status === 'needs_verification' &&
        !manualNutrientKeys.has(k) &&
        field.status === 'needs_verification'
      ) {
        mergedNutrients[k] = null;
        fields[k] = { ...field, value: null, status: 'missing' };
        continue;
      }
      if (isFieldStatusUsable(field.status)) {
        mergedNutrients[k] = field.value;
      } else if (
        isCommunityFallback &&
        field.status === 'needs_verification' &&
        field.value !== null &&
        !field.region_state
      ) {
        mergedNutrients[k] = field.value;
      } else if (field.status === 'conflicting' || field.status === 'needs_verification') {
        // Conflicting / unverified mandatory input must trigger INSUFFICIENT_DATA cleanly (SRS §6.1)
        mergedNutrients[k] = null;
      }
    }
    effectiveProduct = {
      ...catalogProduct,
      name: productNameOverride ?? catalogProduct.name,
      nutrients: mergedNutrients,
      declared_allergens: declaredAllergens,
      ingredients:
        fields.ingredients_text?.value ?? catalogProduct.ingredients,
      measure_basis: ocrMeasureBasis
        ? { amount: ocrMeasureBasis.amount, unit: ocrMeasureBasis.unit }
        : catalogProduct.measure_basis,
    };
  } else if (acceptedImageIds.length > 0) {
    const mergedNutrients: Record<string, string | null> = {};
    for (const [k, field] of Object.entries(fields)) {
      if (field.kind === 'nutrient' && k !== 'salt_g' && isFieldStatusUsable(field.status)) {
        mergedNutrients[k] = field.value;
      }
    }
    effectiveProduct = {
      id: `ocr-local-${scan_id}`,
      status: allergenStatus === 'verified_label' ? 'published' : 'needs_verification',
      revision: 1,
      name: productNameOverride ?? (`Sản phẩm quét mã ${lookup?.gtin14 ?? ''}`.trim()),
      brand: usedManualNutrition ? 'Thông số nhãn bạn đã xác nhận' : 'Đọc từ ảnh nhãn (offline)',
      variant: usedManualNutrition ? 'manual-entry' : 'ocr-local',
      pack: 'Chưa công bố',
      market: lookup?.market ?? 'VN',
      gtin13: lookup?.gtin14 ? lookup.gtin14.slice(1) : '',
      gtin14: lookup?.gtin14 ?? '',
      ingredients: fields.ingredients_text?.value ?? '',
      declared_allergens: declaredAllergens,
      measure_basis: ocrMeasureBasis
        ? { amount: ocrMeasureBasis.amount, unit: ocrMeasureBasis.unit }
        : { amount: '100', unit: 'g' },
      nutrients: mergedNutrients,
      provenance: usedManualNutrition ? 'manual-label-entry' : 'ocr-local',
    };
  }

  return {
    contract_version: 'v1',
    scan_id,
    product_id: catalogProduct?.id ?? anchorProductHint,
    gtin14: lookup?.gtin14 ?? null,
    label_revision: labelRevision,
    evidence_revision: maxEvidenceRevision,
    catalog_status: lookup?.status ?? 'none',
    new_label_detected: newLabelDetected,
    fields,
    declared_allergens: declaredAllergens,
    allergen_status: allergenStatus,
    allergen_region_state: allergenRegionState,
    normalized_ingredients: normalizedIngredients,
    additives,
    rejected_captures: rejectedCaptures,
    accepted_image_ids: acceptedImageIds,
    effective_product: effectiveProduct,
  };
}
