import Decimal from 'decimal.js';

import medicalAllergens from '../../fixtures/medicalAllergens.json';
import {
  OcrBasisParsed,
  OcrBoundingBox,
  OcrExtractedField,
  OcrLineObservation,
  OcrRegionKind,
  OcrRegionObservation,
  OcrRunResult,
} from './ocrTypes';

export interface ManualNutrientInputs {
  energy_kcal?: string;
  sodium_mg?: string;
  carbohydrate_g?: string;
  total_sugars_g?: string;
  protein_g?: string;
  potassium_mg?: string;
  fat_g?: string;
}

export interface ManualLabelEntryInput {
  scanId: string;
  labelRevision?: number;
  productIdHint?: string;
  productName?: string;
  basisAmount: string;
  basisUnit: 'g' | 'mL';
  nutrients: ManualNutrientInputs;
  containsAllergens?: string[];
  mayContainAllergens?: string[];
  confirmNoAllergensOnLabel?: boolean;
  ingredientsText?: string;
}

export const MANUAL_LABEL_MODEL_VERSION = 'manual-label-entry-v1';

const ALLERGEN_MAP = new Map<string, { label_vi: string; term: string }>();
for (const g of [
  ...medicalAllergens.groups,
  ...medicalAllergens.separately_tracked,
  ...medicalAllergens.additional_groups,
]) {
  ALLERGEN_MAP.set(g.id, {
    label_vi: g.label_vi,
    term: g.terms[0] ?? g.label_vi,
  });
}

const NUTRIENT_LINE_TEMPLATES: ReadonlyArray<{
  key: keyof ManualNutrientInputs;
  labelVi: string;
  unit: 'kcal' | 'mg' | 'g';
}> = [
  { key: 'energy_kcal', labelVi: 'Năng lượng', unit: 'kcal' },
  { key: 'sodium_mg', labelVi: 'Natri', unit: 'mg' },
  { key: 'carbohydrate_g', labelVi: 'Carbohydrate', unit: 'g' },
  { key: 'total_sugars_g', labelVi: 'Đường tổng số', unit: 'g' },
  { key: 'protein_g', labelVi: 'Chất đạm', unit: 'g' },
  { key: 'fat_g', labelVi: 'Chất béo', unit: 'g' },
  { key: 'potassium_mg', labelVi: 'Kali', unit: 'mg' },
];

function parseNonNegativeDecimal(raw: string | undefined, fieldLabel: string): string | null {
  if (!raw || !raw.trim()) return null;
  const cleaned = raw.trim().replace(/,/g, '.');
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) {
    throw new Error(`${fieldLabel} phải là số không âm hợp lệ.`);
  }
  const dec = new Decimal(cleaned);
  if (!dec.isFinite() || dec.lt(0)) {
    throw new Error(`${fieldLabel} không được âm.`);
  }
  return dec.toFixed();
}

function makeLine(text: string, idx: number): OcrLineObservation {
  const y1 = 10 + idx * 24;
  return {
    text,
    confidence: 1,
    bbox: [10, y1, 300, y1 + 20],
  };
}

export function buildManualOcrRunResult(input: ManualLabelEntryInput): OcrRunResult {
  const basisAmtStr = parseNonNegativeDecimal(input.basisAmount, 'Định lượng cơ sở');
  if (!basisAmtStr || new Decimal(basisAmtStr).lte(0)) {
    throw new Error('Định lượng cơ sở (ví dụ: 100 g hoặc 25 g) phải lớn hơn 0.');
  }

  const basis: OcrBasisParsed = {
    amount: basisAmtStr,
    unit: input.basisUnit === 'mL' ? 'mL' : 'g',
    kind:
      basisAmtStr === '100'
        ? input.basisUnit === 'mL'
          ? 'per_100ml'
          : 'per_100g'
        : 'per_serving',
  };

  const imageId = `manual-${Date.now()}`;
  const fullBox: OcrBoundingBox = [0, 0, 320, 240];
  const regions: OcrRegionObservation[] = [];
  const fields: OcrExtractedField[] = [];
  const usableRegions: OcrRegionKind[] = [];

  // 1. Nutrition region
  const nutLines: OcrLineObservation[] = [makeLine(`Theo ${basis.amount} ${basis.unit}`, 0)];
  let lineIdx = 1;
  for (const spec of NUTRIENT_LINE_TEMPLATES) {
    const val = parseNonNegativeDecimal(input.nutrients[spec.key], spec.labelVi);
    if (val === null) continue;
    const text = `${spec.labelVi}: ${val} ${spec.unit}`;
    nutLines.push(makeLine(text, lineIdx));
    fields.push({
      field_key: spec.key,
      kind: 'nutrient',
      raw_text: text,
      value: val,
      unit: spec.unit,
      basis,
      status: 'verified_label',
      bbox: fullBox,
      confidence: 1,
      evidence: [
        {
          source_type: 'ocr_image',
          scan_id: input.scanId,
          image_id: imageId,
          version: 1,
          region: 'nutrition_table',
        },
      ],
    });
    lineIdx += 1;
  }

  if (fields.length > 0) {
    usableRegions.push('nutrition');
    regions.push({
      region: 'nutrition',
      status: 'clear',
      usable: true,
      bbox: fullBox,
      confidence: 1,
      glare_ratio: 0,
      blur_variance: 999,
      raw_text: nutLines.map((l) => l.text).join('\n'),
      lines: nutLines,
      retake_reason: null,
      evidence: {
        source_type: 'ocr_image',
        scan_id: input.scanId,
        image_id: imageId,
        version: 1,
        region: 'nutrition_table',
      },
    });
  }

  // 2. Allergens region
  const containsIds = Array.from(new Set(input.containsAllergens ?? []));
  const mayContainIds = Array.from(new Set(input.mayContainAllergens ?? [])).filter(
    (id) => !containsIds.includes(id),
  );
  const hasAllergenChoice =
    containsIds.length > 0 || mayContainIds.length > 0 || input.confirmNoAllergensOnLabel === true;

  if (hasAllergenChoice) {
    const algLines: OcrLineObservation[] = [];
    if (containsIds.length > 0) {
      const names = containsIds.map((id) => ALLERGEN_MAP.get(id)?.term ?? id).join(', ');
      algLines.push(makeLine(`Có chứa: ${names}`, algLines.length));
    }
    if (mayContainIds.length > 0) {
      const names = mayContainIds.map((id) => ALLERGEN_MAP.get(id)?.term ?? id).join(', ');
      algLines.push(makeLine(`Có thể chứa: ${names}`, algLines.length));
    }
    if (algLines.length === 0) {
      algLines.push(makeLine('Không ghi nhận dị nguyên công bố trên nhãn', 0));
    }
    const rawAlg = algLines.map((l) => l.text).join('\n');
    usableRegions.push('allergens');
    regions.push({
      region: 'allergens',
      status: 'clear',
      usable: true,
      bbox: fullBox,
      confidence: 1,
      glare_ratio: 0,
      blur_variance: 999,
      raw_text: rawAlg,
      lines: algLines,
      retake_reason: null,
      evidence: {
        source_type: 'ocr_image',
        scan_id: input.scanId,
        image_id: imageId,
        version: 1,
        region: 'allergen_notice',
      },
    });
    fields.push({
      field_key: 'allergen_declaration',
      kind: 'allergen',
      raw_text: rawAlg,
      value: rawAlg,
      unit: null,
      basis: null,
      status: 'verified_label',
      bbox: fullBox,
      confidence: 1,
      evidence: [
        {
          source_type: 'ocr_image',
          scan_id: input.scanId,
          image_id: imageId,
          version: 1,
          region: 'allergen_notice',
        },
      ],
    });
  }

  // 3. Ingredients region
  const cleanIng = input.ingredientsText?.trim() ?? '';
  if (cleanIng) {
    const ingLine = /^th[àa]nh\s+ph[ầa]n/i.test(cleanIng)
      ? cleanIng
      : `Thành phần: ${cleanIng}`;
    usableRegions.push('ingredients');
    regions.push({
      region: 'ingredients',
      status: 'clear',
      usable: true,
      bbox: fullBox,
      confidence: 1,
      glare_ratio: 0,
      blur_variance: 999,
      raw_text: ingLine,
      lines: [makeLine(ingLine, 0)],
      retake_reason: null,
      evidence: {
        source_type: 'ocr_image',
        scan_id: input.scanId,
        image_id: imageId,
        version: 1,
        region: 'ingredients_panel',
      },
    });
    fields.push({
      field_key: 'ingredients_text',
      kind: 'ingredient',
      raw_text: ingLine,
      value: ingLine,
      unit: null,
      basis: null,
      status: 'verified_label',
      bbox: fullBox,
      confidence: 1,
      evidence: [
        {
          source_type: 'ocr_image',
          scan_id: input.scanId,
          image_id: imageId,
          version: 1,
          region: 'ingredients_panel',
        },
      ],
    });
  }

  if (usableRegions.length === 0) {
    throw new Error('Hãy nhập ít nhất một chỉ số dinh dưỡng, dị nguyên hoặc danh sách thành phần.');
  }

  return {
    scan_id: input.scanId,
    image_id: imageId,
    label_revision: input.labelRevision ?? 1,
    evidence_version: Date.now(),
    model_version: MANUAL_LABEL_MODEL_VERSION,
    product_id_hint: input.productIdHint,
    product_name_override: input.productName?.trim() || undefined,
    image_dimensions: {
      width: 320,
      height: 240,
      orientation: 'landscape',
    },
    regions,
    fields,
    usable_regions: usableRegions,
    retake_regions: [],
    latency_ms: 0,
  };
}
