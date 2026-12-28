import Decimal from 'decimal.js';

import {
  CatalogProductRecord,
  DailyProjectionSummary,
  EVALUATION_LEVEL_LABELS,
  EvaluationFinding,
  EvaluationLevel,
  FamilyProfileSnapshot,
  PersonalTargetRule,
  ProfileEvaluationOutcome,
  ReconciledProductEvidence,
  RuleVersionRef,
} from '../app/contracts';
import {
  ALLERGEN_LABELS_VI,
  foldVietnameseText,
} from '../profile/medicalCatalog';
import { SUPPORTED_CONDITION_IDS } from './conditionMatrix';

export type RuleEnvironment = 'demo' | 'release';

export interface EvaluatorOptions {
  reconciled?: ReconciledProductEvidence | null;
  portionOverrides?: Record<string, { amount: string; unit: string }>;
  portionSources?: Record<string, 'user' | 'label' | 'profile_default'>;
  dailyOverrides?: Record<
    string,
    { amount: string | null; unit: string; includes_current_portion?: boolean }
  >;
  scanId?: string;
  rulesRelease?: string;
  environment?: RuleEnvironment;
  approvedRuleIds?: ReadonlyArray<string>;
}

export interface EvaluatorModuleContract {
  readonly owner: 'KB-02';
  readonly isFixtureStub: boolean;
  evaluateFamily(
    product: CatalogProductRecord | null,
    profiles: FamilyProfileSnapshot[],
    options?: EvaluatorOptions,
  ): ProfileEvaluationOutcome[];
}

export function scaleNutrientSample(
  amountPerBasis: string,
  basisAmount: string,
  portionAmount: string,
): string {
  return new Decimal(amountPerBasis)
    .mul(new Decimal(portionAmount))
    .div(new Decimal(basisAmount))
    .toString();
}

const LEVEL_RANK: Record<EvaluationLevel, number> = {
  RED: 0,
  YELLOW: 1,
  INSUFFICIENT_DATA: 2,
  GREEN: 3,
  NOT_EVALUATED: 4,
};

function worseLevel(a: EvaluationLevel, b: EvaluationLevel): EvaluationLevel {
  return LEVEL_RANK[a] <= LEVEL_RANK[b] ? a : b;
}

function formatViNumber(d: Decimal): string {
  const rounded = new Decimal(d.toFixed(4)).toFixed();
  return rounded.replace('.', ',');
}

function formatCanonicalNumber(d: Decimal): string {
  return new Decimal(d.toFixed(4)).toFixed();
}

const TREE_NUT_CHILDREN = new Set([
  'almond',
  'walnut',
  'cashew',
  'pecan',
  'pistachio',
  'hazelnut',
  'brazil_nut',
  'macadamia',
  'pine_nut',
]);

function normalizeAllergenId(id: string): string {
  const clean = id.trim().toLowerCase();
  if (clean === 'tree_nuts') return 'tree_nut';
  if (clean === 'mollusc') return 'mollusk';
  return clean;
}

function matchesTrackedAllergen(declaredId: string, trackedNormalized: Set<string>): boolean {
  const norm = normalizeAllergenId(declaredId);
  if (trackedNormalized.has(norm)) return true;
  if (TREE_NUT_CHILDREN.has(norm) && trackedNormalized.has('tree_nut')) return true;
  if (norm === 'tree_nut') {
    for (const child of TREE_NUT_CHILDREN) {
      if (trackedNormalized.has(child)) return true;
    }
  }
  return false;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsFoldedTerm(foldedIngredients: string, rawTerm: string): boolean {
  const foldedTerm = foldVietnameseText(rawTerm).trim();
  if (!foldedTerm) return false;
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(foldedTerm)}(?:$|[^a-z0-9])`);
  return re.test(foldedIngredients);
}

const TARGET_METRIC_LABELS_VI: Record<PersonalTargetRule['metric'], string> = {
  sodium_mg: 'Natri',
  potassium_mg: 'Kali',
  protein_g: 'Chất đạm',
  carbohydrate_g: 'Carbohydrate',
  total_sugars_g: 'Đường tổng số',
};

const CLINICAL_CONTEXT_LABELS_VI: Record<string, string> = {
  context_weight_kg: 'cân nặng (kg)',
  context_age_years: 'độ tuổi',
  context_pregnancy: 'trạng thái thai kỳ',
  context_ckd_stage: 'giai đoạn bệnh thận',
};

const DEFAULT_DAILY_SODIUM_LIMIT_MG = new Decimal('1000');

function isFieldUsable(
  reconciled: ReconciledProductEvidence | null,
  fieldKey: string,
  productStatus: CatalogProductRecord['status'],
  isCommunityFallback = false,
): boolean {
  const field = reconciled?.fields[fieldKey];
  if (!field) {
    return productStatus === 'published' || isCommunityFallback;
  }
  if (
    field.status === 'verified_catalog' ||
    field.status === 'verified_label' ||
    field.status === 'reconciled'
  ) {
    return true;
  }
  if (
    isCommunityFallback &&
    field.status === 'needs_verification' &&
    field.value !== null &&
    field.value !== undefined &&
    !field.region_state
  ) {
    return true;
  }
  return false;
}

function parseDecimal(value: string | null | undefined): Decimal | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  try {
    const parsed = new Decimal(value.replace(',', '.'));
    return parsed.isFinite() ? parsed : null;
  } catch {
    return null;
  }
}

function convertPortionToBasis(
  amount: Decimal,
  portionUnit: string,
  basisUnit: string,
  densityValue: string | null | undefined,
): Decimal | null {
  if (portionUnit === basisUnit && (portionUnit === 'g' || portionUnit === 'mL')) {
    return amount;
  }
  if (!((portionUnit === 'g' && basisUnit === 'mL') || (portionUnit === 'mL' && basisUnit === 'g'))) {
    return null;
  }
  const density = parseDecimal(densityValue);
  if (!density || !density.gt(0)) return null;
  return portionUnit === 'g' ? amount.div(density) : amount.mul(density);
}

function invalidInputOutcome(
  profile: FamilyProfileSnapshot,
  portion: { amount: string; unit: string },
  portionSource: 'user' | 'label' | 'profile_default',
  scanId: string,
  snapshotKey: string,
  inputRevision: string,
  missing: string,
  summary: string,
  isFixturePreview = true,
): ProfileEvaluationOutcome {
  return {
    profile_id: profile.id,
    display_name: profile.display_name,
    level: 'INSUFFICIENT_DATA',
    summary,
    portion,
    portion_source: portionSource,
    missing: [missing],
    evidence_refs: [],
    findings: [],
    calculation: null,
    rule_versions: [],
    daily_projection: null,
    scan_id: scanId,
    snapshot_key: snapshotKey,
    input_revision: inputRevision,
    is_fixture_preview: isFixturePreview,
  };
}

export function evaluateSingleProfile(
  rawProduct: CatalogProductRecord | null,
  rawProfile: FamilyProfileSnapshot,
  options?: EvaluatorOptions,
): ProfileEvaluationOutcome {
  const reconciled = options?.reconciled ?? null;
  const product = reconciled?.effective_product ?? rawProduct;
  const evidenceRev = reconciled?.evidence_revision ?? 0;
  const environment: RuleEnvironment = options?.environment ?? 'demo';
  const isFixturePreview = environment !== 'release';
  const rulesRelease = options?.rulesRelease ?? (isFixturePreview ? 'fixture-v1' : 'release-unconfigured');
  const scanId = options?.scanId ?? 'scan-local';

  const approvedSet = new Set(options?.approvedRuleIds ?? []);
  const blockedRules =
    environment === 'release'
      ? rawProfile.rules.filter((r) => r.includes('-demo-') || !approvedSet.has(r))
      : [];
  const profile: FamilyProfileSnapshot =
    blockedRules.length > 0
      ? { ...rawProfile, rules: rawProfile.rules.filter((r) => !r.includes('-demo-') && approvedSet.has(r)) }
      : rawProfile;

  const overridePortion = options?.portionOverrides?.[profile.id];
  const effectivePortion =
    overridePortion ??
    profile.portion ??
    product?.portion ?? {
      amount: '30',
      unit: product?.measure_basis.unit ?? 'g',
    };

  const portionSource: 'user' | 'label' | 'profile_default' =
    options?.portionSources?.[profile.id] ??
    (overridePortion
      ? 'user'
      : profile.portion
        ? 'profile_default'
        : product?.portion
          ? 'label'
          : 'profile_default');

  const snapshotKey = `${scanId}:l${product?.revision ?? 0}:e${evidenceRev}:p${profile.local_version}:r${rulesRelease}:${effectivePortion.amount}${effectivePortion.unit}`;
  const inputRevision = `eval-p${profile.local_version}-r${product?.revision ?? 0}-e${evidenceRev}`;
  const unsupportedConditions = (profile.condition_ids ?? []).filter(
    (conditionId) => !SUPPORTED_CONDITION_IDS.has(conditionId),
  );
  const ruleGroupsByCondition: Record<string, string[]> = {
    food_allergy: ['declared-'],
    diabetes: ['missing-gi', 'sugar-watch'],
    hypertension: [
      'sodium-demo-portion',
      'sodium-demo-inclusive',
      'sodium-demo-yellow',
      'sodium-no-target',
      'sodium-demo-day',
    ],
    gout: ['gout-purine'],
    ckd: ['ckd-potassium'],
  };
  const targetMetricsByCondition: Record<string, string[]> = {
    hypertension: ['sodium_mg'],
    diabetes: ['carbohydrate_g', 'total_sugars_g'],
    ckd: ['potassium_mg', 'protein_g', 'sodium_mg'],
  };
  const conditionsWithoutRules = (profile.condition_ids ?? []).filter(
    (conditionId) =>
      SUPPORTED_CONDITION_IDS.has(conditionId) &&
      !(ruleGroupsByCondition[conditionId] ?? []).some((ruleId) =>
        ruleId.endsWith('-')
          ? profile.rules.some((rule) => rule.startsWith(ruleId))
          : profile.rules.includes(ruleId),
      ) &&
      !(profile.personal_targets ?? []).some((t) =>
        (targetMetricsByCondition[conditionId] ?? []).includes(t.metric),
      ) &&
      !(conditionId === 'food_allergy' && (profile.allergen_ids?.length ?? 0) > 0),
  );

  const conflicts = new Set(profile.conflicting_fields ?? []);
  const hasAllergenConflict = conflicts.has('allergen_ids');
  const hasRulesConflict = conflicts.has('rules');
  const hasPortionConflict = conflicts.has('portion') && !overridePortion;

  if (
    profile.rules.length === 0 &&
    blockedRules.length === 0 &&
    (profile.personal_targets?.length ?? 0) === 0 &&
    (profile.custom_allergens?.length ?? 0) === 0 &&
    !hasAllergenConflict &&
    !hasRulesConflict &&
    unsupportedConditions.length === 0 &&
    conditionsWithoutRules.length === 0
  ) {
    return {
      profile_id: profile.id,
      display_name: profile.display_name,
      level: 'NOT_EVALUATED',
      summary: 'Hồ sơ chưa khai báo yếu tố theo dõi.',
      portion: profile.portion,
      portion_source: portionSource,
      missing: [],
      evidence_refs: [],
      findings: [],
      calculation: null,
      rule_versions: [],
      daily_projection: null,
      scan_id: scanId,
      snapshot_key: snapshotKey,
      input_revision: inputRevision,
      is_fixture_preview: isFixturePreview,
    };
  }

  if (!product) {
    const missingWhenNoProduct = ['product_label'];
    if (hasAllergenConflict) missingWhenNoProduct.push('conflict_allergen_ids');
    if (hasRulesConflict) missingWhenNoProduct.push('conflict_rules');
    if (hasPortionConflict) missingWhenNoProduct.push('conflict_portion');
    missingWhenNoProduct.push(...blockedRules.map((r) => `unapproved_rule:${r}`));
    missingWhenNoProduct.push(...unsupportedConditions.map((id) => `unsupported_condition:${id}`));
    missingWhenNoProduct.push(
      ...conditionsWithoutRules.map((id) => `condition_rule_unavailable:${id}`),
    );
    return {
      profile_id: profile.id,
      display_name: profile.display_name,
      level: 'INSUFFICIENT_DATA',
      summary: 'Chưa có dữ liệu sản phẩm để đánh giá.',
      portion: effectivePortion,
      portion_source: portionSource,
      missing: missingWhenNoProduct,
      evidence_refs: [],
      findings: [],
      calculation: null,
      rule_versions: [],
      daily_projection: null,
      scan_id: scanId,
      snapshot_key: snapshotKey,
      input_revision: `eval-p${profile.local_version}-none-e${evidenceRev}`,
      is_fixture_preview: isFixturePreview,
    };
  }

  const parsedPortion = parseDecimal(effectivePortion.amount);
  if (!parsedPortion || !parsedPortion.gt(0)) {
    return invalidInputOutcome(
      profile,
      effectivePortion,
      portionSource,
      scanId,
      snapshotKey,
      inputRevision,
      'invalid_portion_amount',
      'Khẩu phần phải là số dương hợp lệ; chưa thể đánh giá.',
      isFixturePreview,
    );
  }
  const portionAmount = parsedPortion;
  const parsedBasis = parseDecimal(product.measure_basis.amount);
  if (!parsedBasis || !parsedBasis.gt(0)) {
    return invalidInputOutcome(
      profile,
      effectivePortion,
      portionSource,
      scanId,
      snapshotKey,
      inputRevision,
      'invalid_measure_basis',
      'Cơ sở định lượng trên nhãn không hợp lệ; chưa thể đánh giá.',
      isFixturePreview,
    );
  }
  const isCommunityFallback = product.provenance === 'openfoodfacts-live';
  const basisAmount = parsedBasis;
  const portionInBasisUnit = convertPortionToBasis(
    portionAmount,
    effectivePortion.unit,
    product.measure_basis.unit,
    product.density,
  );

  let level: EvaluationLevel = 'GREEN';
  const notes: string[] = [];
  const missing: string[] = [];
  const evidenceRefs: string[] = [];
  const findings: EvaluationFinding[] = [];
  const calculations: string[] = [];
  const ruleVersions: RuleVersionRef[] = [];
  const addRuleVersion = (ruleId: string) => {
    if (!ruleVersions.some((rv) => rv.rule_id === ruleId)) {
      ruleVersions.push({ rule_id: ruleId, version: rulesRelease });
    }
  };
  if (blockedRules.length > 0) {
    level = worseLevel(level, 'INSUFFICIENT_DATA');
    missing.push(...blockedRules.map((r) => `unapproved_rule:${r}`));
    notes.push(
      `Quy tắc chưa được phê duyệt cho môi trường phát hành: ${blockedRules.join(', ')}.`,
    );
  }
  if (unsupportedConditions.length > 0) {
    level = worseLevel(level, 'INSUFFICIENT_DATA');
    missing.push(...unsupportedConditions.map((id) => `unsupported_condition:${id}`));
    notes.push(
      `Chưa có bộ đánh giá cho bệnh đã khai báo: ${unsupportedConditions.join(', ')}.`,
    );
  }
  if (conditionsWithoutRules.length > 0) {
    level = worseLevel(level, 'INSUFFICIENT_DATA');
    missing.push(...conditionsWithoutRules.map((id) => `condition_rule_unavailable:${id}`));
    notes.push(
      `Chưa có quy tắc đánh giá được nạp cho: ${conditionsWithoutRules.join(', ')}.`,
    );
  }
  // 1. Allergens — 28 canonical groups, aliases & custom user-entered allergens (FR-16, FR-30, TC-04, TC-05, TC-14)
  const trackedAllergens = new Set<string>(
    (profile.allergen_ids ?? []).map(normalizeAllergenId),
  );
  for (const r of profile.rules) {
    if (r.startsWith('declared-')) {
      trackedAllergens.add(normalizeAllergenId(r.slice('declared-'.length)));
    }
  }
  const customAllergens = (profile.custom_allergens ?? []).map((s) => s.trim()).filter(Boolean);

  if (hasAllergenConflict) {
    level = worseLevel(level, 'INSUFFICIENT_DATA');
    missing.push('conflict_allergen_ids');
    notes.push(
      'Trường dị nguyên đang xung đột giữa các thiết bị — chưa đủ căn cứ để kết luận phần dị ứng, vui lòng xác nhận giá trị chung.',
    );
  } else if (trackedAllergens.size > 0 || customAllergens.length > 0) {
    const matched = product.declared_allergens.filter((a) =>
      matchesTrackedAllergen(a.id, trackedAllergens),
    );
    const allergenFieldStatus = reconciled?.allergen_status;
    const allergenUsable = reconciled
      ? allergenFieldStatus === 'verified_catalog' ||
        allergenFieldStatus === 'verified_label' ||
        allergenFieldStatus === 'reconciled'
      : product.status === 'published';

    const ingredientsUsable = isFieldUsable(
      reconciled,
      'ingredients_text',
      product.status,
      isCommunityFallback,
    );
    const foldedIng = ingredientsUsable ? foldVietnameseText(product.ingredients ?? '') : '';
    const matchedCustom =
      (allergenUsable || isCommunityFallback) && foldedIng
        ? customAllergens.filter((term) => containsFoldedTerm(foldedIng, term))
        : [];

    if ((matched.length > 0 || matchedCustom.length > 0) && (allergenUsable || isCommunityFallback)) {
      level = worseLevel(level, 'RED');
      if (matched.length > 0) {
        notes.push(matched.map((m) => m.text).join(' '));
      }
      const ocrAlgEv = reconciled?.fields.allergen_declaration?.evidence[0];
      const ref =
        ocrAlgEv?.source_type === 'ocr_image'
          ? `ocr:${ocrAlgEv.scan_id}/${ocrAlgEv.image_id}/allergens`
          : `${product.provenance}/${product.id}/allergens`;
      evidenceRefs.push(ref);
      for (const m of matched) {
        const rid = `declared-${m.id}`;
        addRuleVersion(rid);
        findings.push({
          metric: `allergen:${m.id}`,
          value: m.text,
          unit: null,
          basis: 'allergen_presence',
          operator: 'presence',
          threshold: m.type,
          rule_id: rid,
          rule_version: rulesRelease,
          level: 'RED',
          calculation: null,
          evidence_refs: [ref],
        });
      }
      for (const customTerm of matchedCustom) {
        const ingRef = `${product.provenance}/${product.id}/ingredients`;
        evidenceRefs.push(ingRef);
        addRuleVersion('custom-allergen');
        notes.push(`Phát hiện dị nguyên tự khai báo trong thành phần: ${customTerm}.`);
        findings.push({
          metric: `custom_allergen:${customTerm}`,
          value: customTerm,
          unit: null,
          basis: 'allergen_presence',
          operator: 'presence',
          threshold: 'contains',
          rule_id: 'custom-allergen',
          rule_version: rulesRelease,
          level: 'RED',
          calculation: null,
          evidence_refs: [ingRef],
        });
      }
    } else if (!allergenUsable) {
      level = worseLevel(level, 'INSUFFICIENT_DATA');
      const reasonKey =
        reconciled?.allergen_region_state && reconciled.allergen_region_state !== 'clear'
          ? reconciled.allergen_region_state
          : 'verified_allergens';
      missing.push(reasonKey);
      notes.push(
        reconciled?.fields.allergen_declaration?.issue_note ??
          'Chưa đủ bằng chứng rõ ràng ở vùng cảnh báo dị nguyên — cần chụp lại để xác nhận.',
      );
      evidenceRefs.push(`${product.provenance}/${product.id}/needs_verification`);
    } else if (
      product.status === 'needs_verification' &&
      !(
        reconciled &&
        (reconciled.allergen_status === 'verified_label' ||
          reconciled.allergen_status === 'reconciled')
      )
    ) {
      level = worseLevel(level, 'INSUFFICIENT_DATA');
      missing.push('verified_allergens');
      notes.push('Nhãn cần xác minh lại phần dị nguyên trước khi kết luận an toàn.');
      evidenceRefs.push(`${product.provenance}/${product.id}/needs_verification`);
    } else {
      const checkedNames = [
        ...Array.from(trackedAllergens).map((id) => (ALLERGEN_LABELS_VI[id] ?? id).toLowerCase()),
        ...customAllergens,
      ].join(', ');
      notes.push(`Không ghi nhận ${checkedNames} trên nhãn công bố.`);
      const ref = `${product.provenance}/${product.id}/allergens`;
      evidenceRefs.push(ref);
      const firstRule = Array.from(trackedAllergens)[0];
      if (firstRule) {
        addRuleVersion(`declared-${firstRule}`);
      } else if (customAllergens.length > 0) {
        addRuleVersion('custom-allergen');
      }
    }
  }

  // 2. Sodium portion, yellow edge, no-target & daily total rules (TC-07, TC-18, TC-19, TC-22)
  const hasSodiumPortion = profile.rules.includes('sodium-demo-portion');
  const hasSodiumInclusive = profile.rules.includes('sodium-demo-inclusive');
  const hasSodiumYellow = profile.rules.includes('sodium-demo-yellow');
  const hasSodiumNoTarget = profile.rules.includes('sodium-no-target');
  const hasSodiumDay = profile.rules.includes('sodium-demo-day');

  let dailyProjection: DailyProjectionSummary | null = null;
  let portionConflictReported = false;

  if (hasRulesConflict) {
    level = worseLevel(level, 'INSUFFICIENT_DATA');
    missing.push('conflict_rules');
    notes.push(
      'Quy tắc theo dõi đang xung đột giữa các thiết bị — chưa đủ căn cứ để kết luận phần chỉ số dinh dưỡng.',
    );
  } else {
    if (
      hasSodiumPortion ||
      hasSodiumInclusive ||
      hasSodiumYellow ||
      hasSodiumNoTarget ||
      hasSodiumDay
    ) {
      if (hasPortionConflict) {
        level = worseLevel(level, 'INSUFFICIENT_DATA');
        missing.push('conflict_portion');
        if (!portionConflictReported) {
          portionConflictReported = true;
          notes.push(
            'Khẩu phần mặc định đang xung đột giữa các thiết bị — chưa đủ căn cứ để quy đổi lượng dùng.',
          );
        }
      } else {
        const sodiumField = reconciled?.fields.sodium_mg;
    const sodiumUsable = isFieldUsable(reconciled, 'sodium_mg', product.status, isCommunityFallback);
    const rawSodium = sodiumUsable ? product.nutrients.sodium_mg : null;
    const sodiumAmount = parseDecimal(rawSodium);

    if (!sodiumAmount || sodiumAmount.lt(0)) {
      level = worseLevel(level, 'INSUFFICIENT_DATA');
      missing.push('sodium_mg');
      notes.push(
        sodiumField?.issue_note ??
          'Thiếu chỉ số Natri trên nhãn — cần chụp bổ sung bảng dinh dưỡng.',
      );
    } else if (portionInBasisUnit === null) {
      level = worseLevel(level, 'INSUFFICIENT_DATA');
      missing.push('density');
      notes.push(
        `Không quy đổi được khẩu phần ${effectivePortion.amount} ${effectivePortion.unit} sang cơ sở ${product.measure_basis.unit}.`,
      );
    } else {
      const scaledNa = sodiumAmount.mul(portionInBasisUnit).div(basisAmount);
      const naCanonical = formatCanonicalNumber(scaledNa);
      const naVi = `${formatViNumber(scaledNa)} mg`;
      const calcCanonical = `${sodiumAmount.toString()} * (${formatCanonicalNumber(portionInBasisUnit)} / ${product.measure_basis.amount}) = ${naCanonical} mg`;
      calculations.push(calcCanonical);

      const ocrNaEv = sodiumField?.evidence.find((e) => e.source_type === 'ocr_image');
      const ref = ocrNaEv
        ? `ocr:${ocrNaEv.scan_id}/${ocrNaEv.image_id}/sodium_mg`
        : `${product.provenance}/${product.id}/nutrients/sodium_mg`;
      evidenceRefs.push(ref);

      if (hasSodiumNoTarget) {
        level = worseLevel(level, 'INSUFFICIENT_DATA');
        missing.push('personal_sodium_target');
        addRuleVersion('sodium-no-target');
        notes.push(
          `Natri ước tính ${naVi} / ${effectivePortion.amount} ${effectivePortion.unit}; thiếu ngưỡng natri cá nhân để đối chiếu.`,
        );
        findings.push({
          metric: 'sodium',
          value: naCanonical,
          unit: 'mg',
          basis: 'per_serving',
          operator: 'info',
          threshold: null,
          rule_id: 'sodium-no-target',
          rule_version: rulesRelease,
          level: 'INSUFFICIENT_DATA',
          calculation: calcCanonical,
          evidence_refs: [ref],
        });
      }

      if (hasSodiumInclusive) {
        const hit = scaledNa.gte(150);
        const fLevel: EvaluationLevel = hit ? 'RED' : 'GREEN';
        level = worseLevel(level, fLevel);
        addRuleVersion('sodium-demo-inclusive');
        notes.push(
          hit
            ? `Natri ước tính ${naVi} / ${effectivePortion.amount} ${effectivePortion.unit} (đạt/vượt ngưỡng ≥ 150 mg).`
            : `Natri ước tính ${naVi} / ${effectivePortion.amount} ${effectivePortion.unit} (dưới ngưỡng ≥ 150 mg).`,
        );
        findings.push({
          metric: 'sodium',
          value: naCanonical,
          unit: 'mg',
          basis: 'per_serving',
          operator: '>=',
          threshold: '150',
          rule_id: 'sodium-demo-inclusive',
          rule_version: rulesRelease,
          level: fLevel,
          calculation: calcCanonical,
          evidence_refs: [ref],
        });
      }

      if (hasSodiumPortion) {
        const hit = scaledNa.gt(150);
        const inYellow = hasSodiumYellow && scaledNa.gte(120) && scaledNa.lte(150);
        const fLevel: EvaluationLevel = hit ? 'RED' : 'GREEN';
        level = worseLevel(level, fLevel);
        addRuleVersion('sodium-demo-portion');
        if (!inYellow) {
          notes.push(
            hit
              ? `Natri ước tính ${naVi} / ${effectivePortion.amount} ${effectivePortion.unit} (vượt ngưỡng 150 mg).`
              : `Natri ước tính ${naVi} / ${effectivePortion.amount} ${effectivePortion.unit} (trong mức cho phép).`,
          );
        }
        findings.push({
          metric: 'sodium',
          value: naCanonical,
          unit: 'mg',
          basis: 'per_serving',
          operator: '>',
          threshold: '150',
          rule_id: 'sodium-demo-portion',
          rule_version: rulesRelease,
          level: fLevel,
          calculation: calcCanonical,
          evidence_refs: [ref],
        });
      }

      if (hasSodiumYellow) {
        const inYellow = scaledNa.gte(120) && scaledNa.lte(150);
        const fLevel: EvaluationLevel = inYellow ? 'YELLOW' : 'GREEN';
        level = worseLevel(level, fLevel);
        addRuleVersion('sodium-demo-yellow');
        if (inYellow) {
          notes.push(
            `Natri ước tính ${naVi} / ${effectivePortion.amount} ${effectivePortion.unit} (mức cần lưu ý 120–150 mg).`,
          );
        } else if (!hasSodiumPortion && !hasSodiumInclusive) {
          notes.push(
            `Natri ước tính ${naVi} / ${effectivePortion.amount} ${effectivePortion.unit} (ngoài vùng lưu ý 120–150 mg).`,
          );
        }
        findings.push({
          metric: 'sodium',
          value: naCanonical,
          unit: 'mg',
          basis: 'per_serving',
          operator: 'between',
          threshold: '120..150',
          rule_id: 'sodium-demo-yellow',
          rule_version: rulesRelease,
          level: fLevel,
          calculation: calcCanonical,
          evidence_refs: [ref],
        });
      }

      if (hasSodiumDay) {
        addRuleVersion('sodium-demo-day');
        const dailyOverride = options?.dailyOverrides?.[profile.id];
        const savedDaily = (profile.daily_confirmations ?? [])
          .filter((entry) => entry.metric === 'sodium_mg' && entry.unit === 'mg')
          .slice(-1)[0];

        const confirmedAmountStr =
          dailyOverride !== undefined
            ? dailyOverride.amount
            : savedDaily
              ? savedDaily.amount
              : null;
        const confirmedUnit = dailyOverride?.unit ?? savedDaily?.unit ?? 'mg';
        const confirmedAmount = parseDecimal(confirmedAmountStr);
        const includesPortion =
          dailyOverride?.includes_current_portion ?? savedDaily?.includes_current_portion ?? false;
        const percentOfLimit = formatCanonicalNumber(
          scaledNa.div(DEFAULT_DAILY_SODIUM_LIMIT_MG).mul(100),
        );

        if (
          !confirmedAmount ||
          confirmedAmount.lt(0) ||
          confirmedUnit !== 'mg'
        ) {
          level = worseLevel(level, 'INSUFFICIENT_DATA');
          missing.push('daily_sodium_total');
          dailyProjection = {
            metric: 'sodium',
            unit: 'mg',
            portion_contribution: naCanonical,
            daily_limit: DEFAULT_DAILY_SODIUM_LIMIT_MG.toString(),
            percent_of_limit: percentOfLimit,
            consumed_today: null,
            projected_if_consumed: null,
            includes_current_portion: false,
            label_vi: 'Dự kiến nếu dùng thêm',
          };
          notes.push(
            `Khẩu phần đóng góp ${naVi} (${formatViNumber(new Decimal(percentOfLimit))}% giới hạn ngày 1.000 mg); chưa có tổng đã dùng trong ngày.`,
          );
          findings.push({
            metric: 'sodium_day_projected',
            value: naCanonical,
            unit: 'mg',
            basis: 'day_projected',
            operator: '>',
            threshold: '1000',
            rule_id: 'sodium-demo-day',
            rule_version: rulesRelease,
            level: 'INSUFFICIENT_DATA',
            calculation: calcCanonical,
            evidence_refs: [ref],
          });
        } else {
          const consumed = confirmedAmount;
          const projected = includesPortion ? consumed : consumed.add(scaledNa);
          const projectedCanonical = formatCanonicalNumber(projected);
          const exceeded = projected.gt(DEFAULT_DAILY_SODIUM_LIMIT_MG);
          const dayLevel: EvaluationLevel = exceeded ? 'RED' : 'GREEN';
          level = worseLevel(level, dayLevel);

          dailyProjection = {
            metric: 'sodium',
            unit: 'mg',
            portion_contribution: naCanonical,
            daily_limit: DEFAULT_DAILY_SODIUM_LIMIT_MG.toString(),
            percent_of_limit: percentOfLimit,
            consumed_today: formatCanonicalNumber(consumed),
            projected_if_consumed: projectedCanonical,
            includes_current_portion: includesPortion,
            label_vi: 'Dự kiến nếu dùng thêm',
          };

          const dayCalc = includesPortion
            ? `Tổng xác nhận ${formatCanonicalNumber(consumed)} mg (đã gồm khẩu phần)`
            : `${formatCanonicalNumber(consumed)} + ${naCanonical} = ${projectedCanonical} mg`;
          calculations.push(dayCalc);

          notes.push(
            exceeded
              ? `Dự kiến nếu dùng thêm: ${formatViNumber(projected)} mg / 1.000 mg ngày (vượt giới hạn ngày).`
              : `Dự kiến nếu dùng thêm: ${formatViNumber(projected)} mg / 1.000 mg ngày (trong giới hạn ngày).`,
          );

          findings.push({
            metric: 'sodium_day_projected',
            value: projectedCanonical,
            unit: 'mg',
            basis: 'day_projected',
            operator: '>',
            threshold: '1000',
            rule_id: 'sodium-demo-day',
            rule_version: rulesRelease,
            level: dayLevel,
            calculation: dayCalc,
            evidence_refs: [ref],
          });
        }
      }
    }
    }
  }

  // 2b. Hypertension licorice (glycyrrhizin) ingredient watch (NCCIH)
  const isHypertensionProfile =
    (profile.condition_ids ?? []).includes('hypertension') ||
    hasSodiumPortion ||
    hasSodiumInclusive ||
    hasSodiumYellow ||
    hasSodiumNoTarget ||
    hasSodiumDay;
  if (!hasRulesConflict && isHypertensionProfile && product.ingredients.trim()) {
    const foldedIngHtn = foldVietnameseText(product.ingredients);
    if (/\b(?:cam\s+thao|licorice|liquorice|glycyrrhizin)\b/.test(foldedIngHtn)) {
      level = worseLevel(level, 'YELLOW');
      const ref = `${product.provenance}/${product.id}/ingredients`;
      evidenceRefs.push(ref);
      addRuleVersion('hypertension-licorice');
      notes.push(
        'Thành phần có cam thảo (glycyrrhizin) — người tăng huyết áp cần thận trọng dù ở lượng nhỏ.',
      );
      findings.push({
        metric: 'hypertension_licorice',
        value: 'cam thảo / glycyrrhizin',
        unit: null,
        basis: 'label_observation',
        operator: 'presence',
        threshold: 'avoid_in_hypertension',
        rule_id: 'hypertension-licorice',
        rule_version: rulesRelease,
        level: 'YELLOW',
        calculation: null,
        evidence_refs: [ref],
      });
    }
  }

  // 3. Carbohydrate / Sugar / GI rules (FR-09, TC-07, TC-08)
  const strictGiMode = profile.rules.includes('missing-gi');
  const hasGiRule = strictGiMode || profile.rules.includes('sugar-watch');
  if (!hasRulesConflict && hasGiRule) {
    addRuleVersion(strictGiMode ? 'missing-gi' : 'sugar-watch');
    if (hasPortionConflict) {
      level = worseLevel(level, 'INSUFFICIENT_DATA');
      missing.push('conflict_portion');
      if (!portionConflictReported) {
        portionConflictReported = true;
        notes.push(
          'Khẩu phần mặc định đang xung đột giữa các thiết bị — chưa đủ căn cứ để quy đổi lượng dùng.',
        );
      }
    } else if (portionInBasisUnit === null) {
      level = worseLevel(level, 'INSUFFICIENT_DATA');
      missing.push('density');
      notes.push('Chưa quy đổi được đơn vị khẩu phần để ước tính carbohydrate/đường.');
    } else {
      const carbUsable = isFieldUsable(reconciled, 'carbohydrate_g', product.status, isCommunityFallback);
      const rawCarb = carbUsable ? parseDecimal(product.nutrients.carbohydrate_g) : null;
      const sugarUsable = isFieldUsable(reconciled, 'total_sugars_g', product.status, isCommunityFallback);
      const rawSugar = sugarUsable ? parseDecimal(product.nutrients.total_sugars_g) : null;

      let carbCanonical: string | null = null;
      let carbCalc: string | null = null;
      let carbPart: string | null = strictGiMode ? 'Thiếu/cần kiểm tra Carbohydrate' : null;
      if (rawCarb !== null && rawCarb.gte(0)) {
        const scaledCarb = rawCarb.mul(portionInBasisUnit).div(basisAmount);
        carbCanonical = formatCanonicalNumber(scaledCarb);
        carbCalc = `${rawCarb.toString()} * (${formatCanonicalNumber(portionInBasisUnit)} / ${product.measure_basis.amount}) = ${carbCanonical} g`;
        calculations.push(carbCalc);
        carbPart = `Carbohydrate: ${formatViNumber(scaledCarb)} g`;
        evidenceRefs.push(`${product.provenance}/${product.id}/nutrients/carbohydrate_g`);
      }

      let sugarPart: string | null = null;
      if (rawSugar !== null && rawSugar.gte(0)) {
        const scaledSugar = rawSugar.mul(portionInBasisUnit).div(basisAmount);
        const sugarCanonical = formatCanonicalNumber(scaledSugar);
        sugarPart = `Đường tổng số: ${formatViNumber(scaledSugar)} g`;
        const sugarRef = `${product.provenance}/${product.id}/nutrients/total_sugars_g`;
        evidenceRefs.push(sugarRef);
        if (!strictGiMode) {
          findings.push({
            metric: 'total_sugars',
            value: sugarCanonical,
            unit: 'g',
            basis: 'per_serving',
            operator: 'info',
            threshold: null,
            rule_id: 'sugar-watch',
            rule_version: rulesRelease,
            level: 'GREEN',
            calculation: `${rawSugar.toString()} * (${formatCanonicalNumber(portionInBasisUnit)} / ${product.measure_basis.amount}) = ${sugarCanonical} g`,
            evidence_refs: [sugarRef],
          });
        }
      }

      const gi = product.glycemic_index;
      const giValue = parseDecimal(gi?.value);
      const availableCarbUsableField = isFieldUsable(
        reconciled,
        'available_carbohydrate_g',
        product.status,
      );
      const availableCarb = availableCarbUsableField
        ? parseDecimal(product.available_carbohydrate_g)
        : null;
      const giUsable =
        gi?.status === 'verified' &&
        !!gi.food_match_id &&
        Array.isArray(gi.source_ids) &&
        gi.source_ids.length > 0 &&
        !!giValue &&
        giValue.gte(0) &&
        giValue.lte(100);
      const availableCarbUsable = availableCarb !== null && availableCarb.gte(0);
      let glycemicLoadPart: string | null = null;
      if (giUsable && availableCarbUsable) {
        const servingAvailableCarbohydrate = availableCarb
          .mul(portionInBasisUnit)
          .div(basisAmount);
        const glycemicLoad = giValue.mul(servingAvailableCarbohydrate).div(100);
        const glCanonical = formatCanonicalNumber(glycemicLoad);
        const glCalculation = `${giValue.toString()} * ${formatCanonicalNumber(servingAvailableCarbohydrate)} / 100 = ${glCanonical}`;
        const glEvidenceRefs = [
          ...gi.source_ids,
          `${product.provenance}/${product.id}/available_carbohydrate_g`,
        ];
        calculations.push(glCalculation);
        evidenceRefs.push(...glEvidenceRefs);
        glycemicLoadPart = `GL ước tính: ${glCanonical}`;
        findings.push({
          metric: 'glycemic_load',
          value: glCanonical,
          unit: 'GL',
          basis: 'per_serving',
          operator: 'info',
          threshold: null,
          rule_id: 'glycemic-load',
          rule_version: rulesRelease,
          level: 'GREEN',
          calculation: glCalculation,
          evidence_refs: glEvidenceRefs,
        });
      } else if (strictGiMode) {
        level = worseLevel(level, 'INSUFFICIENT_DATA');
        if (!giUsable) missing.push('gi_verified');
        if (!availableCarbUsable) missing.push('available_carbohydrate_g');
      } else if (rawCarb === null && rawSugar === null) {
        level = worseLevel(level, 'INSUFFICIENT_DATA');
        missing.push('carbohydrate_g');
      }

      const summaryMetrics = [sugarPart, carbPart, glycemicLoadPart]
        .filter(Boolean)
        .join(' · ');
      if (strictGiMode) {
        notes.push(
          `${summaryMetrics} / ${effectivePortion.amount} ${effectivePortion.unit}; ${
            glycemicLoadPart
              ? 'GL là phép tính tham khảo, không phải ngưỡng an toàn cá nhân.'
              : 'chưa đủ dữ liệu phù hợp để tính GL.'
          }`,
        );
      } else if (summaryMetrics) {
        notes.push(
          `${summaryMetrics} / ${effectivePortion.amount} ${effectivePortion.unit}${
            glycemicLoadPart ? ' (GL là số tham khảo).' : ' (nhãn không công bố chỉ số GI).'
          }`,
        );
      } else {
        notes.push('Thiếu chỉ số Carbohydrate và Đường tổng trên nhãn để theo dõi đường huyết.');
      }

      if (strictGiMode || (rawCarb !== null && rawCarb.gte(0))) {
        findings.push({
          metric: 'carbohydrate',
          value: carbCanonical,
          unit: 'g',
          basis: 'per_serving',
          operator: 'info',
          threshold: null,
          rule_id: 'carbohydrate-portion',
          rule_version: rulesRelease,
          level: rawCarb !== null && rawCarb.gte(0) ? 'GREEN' : 'INSUFFICIENT_DATA',
          calculation: carbCalc,
          evidence_refs:
            rawCarb !== null && rawCarb.gte(0)
              ? [`${product.provenance}/${product.id}/nutrients/carbohydrate_g`]
              : [],
        });
      }
    }
  }

  // 4. CKD Potassium, KCl Salt Substitutes & Phosphate Additives (FR-20, TC-08)
  const isCkdProfile =
    profile.rules.includes('ckd-potassium') || (profile.condition_ids ?? []).includes('ckd');
  if (!hasRulesConflict && isCkdProfile) {
    if (profile.rules.includes('ckd-potassium')) {
      addRuleVersion('ckd-potassium');
      if (hasPortionConflict) {
        level = worseLevel(level, 'INSUFFICIENT_DATA');
        missing.push('conflict_portion');
        if (!portionConflictReported) {
          portionConflictReported = true;
          notes.push(
            'Khẩu phần mặc định đang xung đột giữa các thiết bị — chưa đủ căn cứ để quy đổi lượng dùng.',
          );
        }
      } else {
        const potassiumUsable = isFieldUsable(reconciled, 'potassium_mg', product.status, isCommunityFallback);
        const rawK = potassiumUsable ? parseDecimal(product.nutrients.potassium_mg) : null;
        if (rawK === null || rawK.lt(0)) {
          level = worseLevel(level, 'INSUFFICIENT_DATA');
          missing.push('potassium_mg');
          notes.push('Thiếu chỉ số Kali trên nhãn để đánh giá theo hồ sơ bệnh thận mạn.');
          findings.push({
            metric: 'potassium',
            value: null,
            unit: 'mg',
            basis: 'per_serving',
            operator: 'info',
            threshold: null,
            rule_id: 'ckd-potassium',
            rule_version: rulesRelease,
            level: 'INSUFFICIENT_DATA',
            calculation: null,
            evidence_refs: [],
          });
        } else if (portionInBasisUnit === null) {
          level = worseLevel(level, 'INSUFFICIENT_DATA');
          missing.push('density');
        } else {
          const scaledK = rawK.mul(portionInBasisUnit).div(basisAmount);
          const kCanonical = formatCanonicalNumber(scaledK);
          const kCalc = `${rawK.toString()} * (${formatCanonicalNumber(portionInBasisUnit)} / ${product.measure_basis.amount}) = ${kCanonical} mg`;
          calculations.push(kCalc);
          const ref = `${product.provenance}/${product.id}/nutrients/potassium_mg`;
          evidenceRefs.push(ref);
          notes.push(`Kali ước tính ${formatViNumber(scaledK)} mg / ${effectivePortion.amount} ${effectivePortion.unit}.`);
          findings.push({
            metric: 'potassium',
            value: kCanonical,
            unit: 'mg',
            basis: 'per_serving',
            operator: 'info',
            threshold: null,
            rule_id: 'ckd-potassium',
            rule_version: rulesRelease,
            level: 'GREEN',
            calculation: kCalc,
            evidence_refs: [ref],
          });
        }
      }
    }

    if (product.ingredients.trim()) {
      const foldedIngCkd = foldVietnameseText(product.ingredients);
      const ingRef = `${product.provenance}/${product.id}/ingredients`;

      const kclMatch = foldedIngCkd.match(
        /\b(?:potassium\s+chloride|kali\s+clorua|muoi\s+kali|e\s*508|ins\s*508)\b/,
      );
      if (kclMatch) {
        level = worseLevel(level, 'RED');
        evidenceRefs.push(ingRef);
        addRuleVersion('ckd-kcl-substitute');
        notes.push(
          'Thành phần có muối thay thế chứa Kali (KCl / E508) — nguy cơ tăng kali máu ở người bệnh thận mạn.',
        );
        findings.push({
          metric: 'ckd_potassium_additive',
          value: kclMatch[0],
          unit: null,
          basis: 'label_observation',
          operator: 'presence',
          threshold: 'avoid_kcl_in_ckd',
          rule_id: 'ckd-kcl-substitute',
          rule_version: rulesRelease,
          level: 'RED',
          calculation: null,
          evidence_refs: [ingRef],
        });
      }

      const phosphateMatch = foldedIngCkd.match(
        /\b(?:phot\s*pho|phosphat|phosphate|pyrophosphate|triphosphate|polyphosphate|acid\s+phosphoric|axit\s+photphoric|(?:e|ins)\s*(?:338|339|340|341|343|450|451|452))\b/,
      );
      if (phosphateMatch) {
        const phosLevel: EvaluationLevel =
          profile.clinical_context?.ckd_phosphorus_restricted === true ? 'RED' : 'YELLOW';
        level = worseLevel(level, phosLevel);
        evidenceRefs.push(ingRef);
        addRuleVersion('ckd-phosphate-additive');
        notes.push(
          `Phát hiện phụ gia chứa Phốt pho (${phosphateMatch[0]}) trong thành phần — người bệnh thận mạn cần hạn chế.`,
        );
        findings.push({
          metric: 'ckd_phosphate_additive',
          value: phosphateMatch[0],
          unit: null,
          basis: 'label_observation',
          operator: 'presence',
          threshold: 'limit_phosphate_additives',
          rule_id: 'ckd-phosphate-additive',
          rule_version: rulesRelease,
          level: phosLevel,
          calculation: null,
          evidence_refs: [ingRef],
        });
      }
    }
  }

  // 5. Gout Ingredient Evidence Scanning + Purine Transparency Guard (FR-19, TC-08, ACR 2020)
  const isGoutProfile =
    profile.rules.includes('gout-purine') || (profile.condition_ids ?? []).includes('gout');
  if (!hasRulesConflict && isGoutProfile) {
    addRuleVersion('gout-purine');
    missing.push('gout_purine_amount');
    const ingRef = `${product.provenance}/${product.id}/ingredients`;
    const foldedIngGout = product.ingredients.trim() ? foldVietnameseText(product.ingredients) : '';
    const goutHits: string[] = [];

    if (foldedIngGout) {
      const alcoholMatch = foldedIngGout.match(
        /\b(?:bia|ruou(?:\s+vang|\s+gao|\s+nep)?|con\s+thuc\s+pham|ethanol|alcohol|beer|wine|sake|soju)\b/,
      );
      if (alcoholMatch) {
        const alcLevel: EvaluationLevel =
          profile.clinical_context?.gout_status === 'asymptomatic_hyperuricemia' ? 'YELLOW' : 'RED';
        level = worseLevel(level, alcLevel);
        evidenceRefs.push(ingRef);
        addRuleVersion('gout-alcohol');
        goutHits.push(`đồ uống/thành phần có cồn (${alcoholMatch[0]})`);
        findings.push({
          metric: 'gout_alcohol',
          value: alcoholMatch[0],
          unit: null,
          basis: 'label_observation',
          operator: 'presence',
          threshold: 'limit_alcohol',
          rule_id: 'gout-alcohol',
          rule_version: rulesRelease,
          level: alcLevel,
          calculation: null,
          evidence_refs: [ingRef],
        });
      }

      const hfcsMatch = foldedIngGout.match(
        /(?:siro\s+bap\s+giau\s+fructose|high[\s-]?fructose\s+corn\s+syrup|\bhfcs\b|fructose[\s-]?glucose\s+syrup|glucose[\s-]?fructose\s+syrup)/,
      );
      if (hfcsMatch) {
        level = worseLevel(level, 'YELLOW');
        evidenceRefs.push(ingRef);
        addRuleVersion('gout-hfcs');
        goutHits.push(`siro bắp giàu fructose (${hfcsMatch[0]})`);
        findings.push({
          metric: 'gout_hfcs',
          value: hfcsMatch[0],
          unit: null,
          basis: 'label_observation',
          operator: 'presence',
          threshold: 'limit_hfcs',
          rule_id: 'gout-hfcs',
          rule_version: rulesRelease,
          level: 'YELLOW',
          calculation: null,
          evidence_refs: [ingRef],
        });
      }

      const purineIngMatch = foldedIngGout.match(
        /\b(?:noi\s+tang|gan\s+heo|gan\s+ga|gan\s+bo|gan\s+ngong|bau\s+duc|tim\s+heo|ca\s+trich|ca\s+moi|ca\s+com|mam\s+ca\s+com|chiet\s+xuat\s+men|yeast\s+extract|so\s+diep|hau\s+bien|trai\s+bien)\b/,
      );
      if (purineIngMatch) {
        level = worseLevel(level, 'YELLOW');
        evidenceRefs.push(ingRef);
        goutHits.push(`nguyên liệu giàu purin (${purineIngMatch[0]})`);
        findings.push({
          metric: 'gout_purine_ingredient',
          value: purineIngMatch[0],
          unit: null,
          basis: 'label_observation',
          operator: 'presence',
          threshold: 'limit_high_purine',
          rule_id: 'gout-purine',
          rule_version: rulesRelease,
          level: 'YELLOW',
          calculation: null,
          evidence_refs: [ingRef],
        });
      }
    }

    if (goutHits.length > 0) {
      notes.push(
        `Phát hiện yếu tố cần tránh với bệnh Gout: ${goutHits.join(', ')}. (Nhãn cũng không công bố số mg purin.)`,
      );
    } else {
      level = worseLevel(level, 'INSUFFICIENT_DATA');
      notes.push(
        'Chưa thấy cồn, siro HFCS hay nội tạng/hải sản giàu purin trong thành phần; nhãn chưa công bố hàm lượng purin cụ thể.',
      );
      findings.push({
        metric: 'purine',
        value: null,
        unit: 'mg',
        basis: 'label_observation',
        operator: 'info',
        threshold: null,
        rule_id: 'gout-purine',
        rule_version: rulesRelease,
        level: 'INSUFFICIENT_DATA',
        calculation: null,
        evidence_refs: [ingRef],
      });
    }
  }

  // 6. Personal targets with clinical context, per_kg_day, unit conversion, and conflict detection
  if (!hasRulesConflict && (profile.personal_targets?.length ?? 0) > 0) {
    const metricNativeUnit: Record<PersonalTargetRule['metric'], 'mg' | 'g'> = {
      sodium_mg: 'mg',
      potassium_mg: 'mg',
      protein_g: 'g',
      carbohydrate_g: 'g',
      total_sugars_g: 'g',
    };
    const convertUnit = (val: Decimal, from: 'mg' | 'g', to: string): Decimal | null => {
      if (from === to) return val;
      if (from === 'mg' && to === 'g') return val.div(1000);
      if (from === 'g' && to === 'mg') return val.mul(1000);
      return null;
    };
    const grouped = new Map<string, PersonalTargetRule[]>();
    for (const target of profile.personal_targets!) {
      const groupKey = `${target.metric}:${target.basis}`;
      const list = grouped.get(groupKey) ?? [];
      list.push(target);
      grouped.set(groupKey, list);
    }
    for (const [, targets] of grouped) {
      const unitSet = new Set(targets.map((t) => t.unit));
      const sameOpConflict = Array.from(
        targets.reduce((acc, t) => {
          const list = acc.get(t.operator) ?? new Set<string>();
          list.add(`${t.threshold ?? ''}:${t.min_inclusive ?? ''}:${t.max_inclusive ?? ''}:${t.level ?? 'RED'}`);
          acc.set(t.operator, list);
          return acc;
        }, new Map<string, Set<string>>()).values(),
      ).some((s) => s.size > 1);
      const sameBoundaryDiffLevel = Array.from(
        targets.reduce((acc, t) => {
          const bKey = `${t.operator}:${t.threshold ?? ''}:${t.min_inclusive ?? ''}:${t.max_inclusive ?? ''}`;
          const levels = acc.get(bKey) ?? new Set<string>();
          levels.add(t.level ?? 'RED');
          acc.set(bKey, levels);
          return acc;
        }, new Map<string, Set<string>>()).values(),
      ).some((s) => s.size > 1);
      if (unitSet.size > 1 || sameOpConflict || sameBoundaryDiffLevel) {
        level = worseLevel(level, 'INSUFFICIENT_DATA');
        missing.push('conflicting_personal_targets');
        notes.push(
          `Mục tiêu cá nhân cho ${targets[0].metric} (${targets[0].basis}) đang xung đột — giữ trạng thái thiếu dữ liệu.`,
        );
        continue;
      }
      for (const target of targets) {
        addRuleVersion(target.id);
        const reqCtx = new Set(target.requires_context ?? []);
        if (target.basis === 'per_kg_day') reqCtx.add('weight_kg');
        const ctx = profile.clinical_context;
        const weightKg = parseDecimal(ctx?.weight_kg ?? null);
        const missingCtx: string[] = [];
        if (reqCtx.has('weight_kg') && (!weightKg || !weightKg.gt(0))) missingCtx.push('context_weight_kg');
        if (reqCtx.has('age_years') && (typeof ctx?.age_years !== 'number' || !Number.isFinite(ctx.age_years) || ctx.age_years < 0)) {
          missingCtx.push('context_age_years');
        }
        if (reqCtx.has('pregnancy') && typeof ctx?.pregnancy !== 'boolean') missingCtx.push('context_pregnancy');
        if (reqCtx.has('ckd_stage') && (!ctx?.ckd_stage || !ctx.ckd_stage.trim())) missingCtx.push('context_ckd_stage');

        const targetLabel = target.label_vi ?? TARGET_METRIC_LABELS_VI[target.metric] ?? target.metric;

        if (missingCtx.length > 0) {
          level = worseLevel(level, 'INSUFFICIENT_DATA');
          missing.push(...missingCtx);
          const friendlyCtx = missingCtx
            .map((k) => CLINICAL_CONTEXT_LABELS_VI[k] ?? k)
            .join(', ');
          notes.push(`Thiếu thông tin ${friendlyCtx} trong hồ sơ để tính mục tiêu ${targetLabel}.`);
          continue;
        }
        if (hasPortionConflict) {
          level = worseLevel(level, 'INSUFFICIENT_DATA');
          missing.push('conflict_portion');
          continue;
        }
        const usable = isFieldUsable(reconciled, target.metric, product.status, isCommunityFallback);
        const rawVal = usable ? parseDecimal(product.nutrients[target.metric]) : null;
        if (rawVal === null || rawVal.lt(0)) {
          level = worseLevel(level, 'INSUFFICIENT_DATA');
          missing.push(target.metric);
          notes.push(`Thiếu chỉ số ${TARGET_METRIC_LABELS_VI[target.metric] ?? target.metric} trên nhãn để đối chiếu mục tiêu cá nhân.`);
          continue;
        }
        if (portionInBasisUnit === null) {
          level = worseLevel(level, 'INSUFFICIENT_DATA');
          missing.push('density');
          continue;
        }
        const rawScaled = rawVal.mul(portionInBasisUnit).div(basisAmount);
        const scaled = convertUnit(rawScaled, metricNativeUnit[target.metric], target.unit);
        if (!scaled) {
          level = worseLevel(level, 'INSUFFICIENT_DATA');
          missing.push(`unsupported_unit:${target.id}`);
          continue;
        }
        const ref = target.source_id
          ? `${target.source_id}/${target.id}`
          : `${product.provenance}/${product.id}/nutrients/${target.metric}`;
        evidenceRefs.push(ref);

        let valueToCompare = scaled;
        let effectiveLimit: Decimal | null = target.threshold ? parseDecimal(target.threshold) : null;
        let effectiveMin: Decimal | null = target.min_inclusive ? parseDecimal(target.min_inclusive) : null;
        let effectiveMax: Decimal | null = target.max_inclusive ? parseDecimal(target.max_inclusive) : null;
        if (target.basis === 'per_kg_day' || target.basis === 'per_day') {
          if (target.basis === 'per_kg_day' && weightKg) {
            if (effectiveLimit) effectiveLimit = effectiveLimit.mul(weightKg);
            if (effectiveMin) effectiveMin = effectiveMin.mul(weightKg);
            if (effectiveMax) effectiveMax = effectiveMax.mul(weightKg);
          }
          const rawOverride = options?.dailyOverrides?.[profile.id];
          const dailyOverride = rawOverride && rawOverride.unit === target.unit ? rawOverride : undefined;
          const savedDaily = (profile.daily_confirmations ?? [])
            .filter((e) => e.metric === target.metric && e.unit === target.unit)
            .slice(-1)[0];
          const confirmedStr = dailyOverride !== undefined ? dailyOverride.amount : savedDaily?.amount ?? null;
          const confirmed = parseDecimal(confirmedStr);
          const confirmedUnit = dailyOverride?.unit ?? savedDaily?.unit ?? target.unit;
          const limitForProjection = effectiveLimit;
          const percentOfLimit =
            limitForProjection && limitForProjection.gt(0)
              ? formatCanonicalNumber(scaled.div(limitForProjection).mul(100))
              : '0';

          if (!confirmed || confirmed.lt(0) || confirmedUnit !== target.unit) {
            level = worseLevel(level, 'INSUFFICIENT_DATA');
            missing.push(`daily_${target.metric}`);
            if (!dailyProjection && target.metric === 'sodium_mg' && limitForProjection) {
              dailyProjection = {
                metric: 'sodium',
                unit: target.unit,
                portion_contribution: formatCanonicalNumber(scaled),
                daily_limit: formatCanonicalNumber(limitForProjection),
                percent_of_limit: percentOfLimit,
                consumed_today: null,
                projected_if_consumed: null,
                includes_current_portion: false,
                label_vi: 'Dự kiến nếu dùng thêm',
              };
            }
            notes.push(
              `Khẩu phần góp ${formatViNumber(scaled)} ${target.unit} ${TARGET_METRIC_LABELS_VI[target.metric] ?? ''}; cần xác nhận lượng đã dùng trong ngày cho "${targetLabel}".`,
            );
            continue;
          }
          const includesPortion = dailyOverride?.includes_current_portion ?? savedDaily?.includes_current_portion ?? false;
          valueToCompare = includesPortion ? confirmed : confirmed.add(scaled);
          if (!dailyProjection && target.metric === 'sodium_mg' && limitForProjection) {
            dailyProjection = {
              metric: 'sodium',
              unit: target.unit,
              portion_contribution: formatCanonicalNumber(scaled),
              daily_limit: formatCanonicalNumber(limitForProjection),
              percent_of_limit: percentOfLimit,
              consumed_today: formatCanonicalNumber(confirmed),
              projected_if_consumed: formatCanonicalNumber(valueToCompare),
              includes_current_portion: includesPortion,
              label_vi: 'Dự kiến nếu dùng thêm',
            };
          }
        }

        let matched = false;
        if (target.operator === 'between') {
          if (!effectiveMin || !effectiveMax || effectiveMin.gt(effectiveMax)) {
            level = worseLevel(level, 'INSUFFICIENT_DATA');
            missing.push(`invalid_target_${target.id}`);
            continue;
          }
          matched = valueToCompare.gte(effectiveMin) && valueToCompare.lte(effectiveMax);
        } else if (!effectiveLimit) {
          level = worseLevel(level, 'INSUFFICIENT_DATA');
          missing.push(`invalid_target_${target.id}`);
          continue;
        } else if (target.operator === '>') {
          matched = valueToCompare.gt(effectiveLimit);
        } else if (target.operator === '>=') {
          matched = valueToCompare.gte(effectiveLimit);
        } else if (target.operator === '<') {
          matched = valueToCompare.lt(effectiveLimit);
        } else if (target.operator === '<=') {
          matched = valueToCompare.lte(effectiveLimit);
        }

        const fLevel: EvaluationLevel = matched ? (target.level ?? 'RED') : 'GREEN';
        level = worseLevel(level, fLevel);
        const thresholdStr = effectiveLimit
          ? formatCanonicalNumber(effectiveLimit)
          : `${formatCanonicalNumber(effectiveMin!)}..${formatCanonicalNumber(effectiveMax!)}`;
        const calcStr = `${formatCanonicalNumber(valueToCompare)} ${target.unit} vs ${target.operator} ${thresholdStr} ${target.unit}`;
        calculations.push(calcStr);
        findings.push({
          metric: target.metric,
          value: formatCanonicalNumber(valueToCompare),
          unit: target.unit,
          basis: target.basis === 'per_serving' ? 'per_serving' : 'day_projected',
          operator: target.operator,
          threshold: thresholdStr,
          rule_id: target.id,
          rule_version: rulesRelease,
          level: fLevel,
          calculation: calcStr,
          evidence_refs: [ref],
        });
        notes.push(
          matched
            ? `${targetLabel}: ${formatViNumber(valueToCompare)} ${target.unit} (chạm/vượt ngưỡng ${thresholdStr.replace('.', ',')} ${target.unit}).`
            : `${targetLabel}: ${formatViNumber(valueToCompare)} ${target.unit} (trong giới hạn ${thresholdStr.replace('.', ',')} ${target.unit}).`,
        );
      }
    }
  }
  }

  const uniqueMissing = Array.from(new Set(missing));
  const uniqueEvidence = Array.from(new Set(evidenceRefs));
  const headline = EVALUATION_LEVEL_LABELS[level];

  return {
    profile_id: profile.id,
    display_name: profile.display_name,
    level,
    summary: notes.length > 0 ? notes.join(' ') : headline,
    portion: effectivePortion,
    portion_source: portionSource,
    missing: uniqueMissing,
    evidence_refs:
      uniqueEvidence.length > 0
        ? uniqueEvidence
        : [`${product.provenance}/${product.id}/r${product.revision}`],
    findings,
    calculation: calculations.length > 0 ? calculations.join(' | ') : null,
    rule_versions: ruleVersions,
    daily_projection: dailyProjection,
    scan_id: scanId,
    snapshot_key: snapshotKey,
    input_revision: inputRevision,
    is_fixture_preview: isFixturePreview,
  };
}

export function createEvaluator(
  defaults?: Pick<EvaluatorOptions, 'environment' | 'approvedRuleIds' | 'rulesRelease'>,
): EvaluatorModuleContract {
  const environment = defaults?.environment ?? 'demo';
  return {
    owner: 'KB-02',
    isFixtureStub: environment !== 'release',
    evaluateFamily(rawProduct, profiles, options) {
      const merged: EvaluatorOptions = {
        ...defaults,
        ...options,
        environment: options?.environment ?? environment,
        approvedRuleIds: options?.approvedRuleIds ?? defaults?.approvedRuleIds,
        rulesRelease: options?.rulesRelease ?? defaults?.rulesRelease,
      };
      return profiles.map((profile) => evaluateSingleProfile(rawProduct, profile, merged));
    },
  };
}

export const fixtureEvaluatorStub: EvaluatorModuleContract = createEvaluator({ environment: 'demo' });

export * from './conditionMatrix';
