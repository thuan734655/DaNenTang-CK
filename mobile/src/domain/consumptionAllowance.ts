import Decimal from 'decimal.js';

import {
  CatalogProductRecord,
  FamilyProfileSnapshot,
  PersonalTargetRule,
  ProfileEvaluationOutcome,
} from '../app/contracts';
import {
  detectContainerNoun,
  parsePackSizeForUnit,
} from '../features/results/portionQuickActions';
import { ALLERGEN_LABELS_VI } from '../profile/medicalCatalog';

export interface ConsumptionAllowanceVerdict {
  badgeShortVi: 'Không dùng' | 'Dùng rất ít' | 'Dùng ít' | 'Phù hợp' | 'Cần xem';
  headlineVi: string;
  maxPerDayVi: string | null;
  maxPerWeekVi: string | null;
  limitingNutrientVi: string | null;
  referenceBasisVi: string | null;
}

interface CandidateDailyLimit {
  metric: PersonalTargetRule['metric'];
  labelVi: string;
  limitInNativeUnit: Decimal;
  nativeUnit: 'mg' | 'g';
  basisLabelVi: string;
}

const METRIC_LABELS_VI: Record<PersonalTargetRule['metric'], string> = {
  sodium_mg: 'Natri (muối)',
  potassium_mg: 'Kali',
  protein_g: 'Chất đạm',
  carbohydrate_g: 'Carbohydrate',
  total_sugars_g: 'Đường',
};

const METRIC_NATIVE_UNIT: Record<PersonalTargetRule['metric'], 'mg' | 'g'> = {
  sodium_mg: 'mg',
  potassium_mg: 'mg',
  protein_g: 'g',
  carbohydrate_g: 'g',
  total_sugars_g: 'g',
};

function parseDec(raw: string | null | undefined): Decimal | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const parsed = new Decimal(raw.trim().replace(/,/g, '.'));
    return parsed.isFinite() ? parsed : null;
  } catch {
    return null;
  }
}

function toNativeUnit(val: Decimal, fromUnit: string, nativeUnit: 'mg' | 'g'): Decimal | null {
  if (fromUnit === nativeUnit) return val;
  if (fromUnit === 'g' && nativeUnit === 'mg') return val.mul(1000);
  if (fromUnit === 'mg' && nativeUnit === 'g') return val.div(1000);
  return null;
}

function collectCandidateLimits(profile: FamilyProfileSnapshot): CandidateDailyLimit[] {
  const out: CandidateDailyLimit[] = [];
  const ctx = profile.clinical_context;
  const weightKg = parseDec(ctx?.weight_kg ?? null);
  const ageYears = ctx?.age_years ?? null;
  const isChild = typeof ageYears === 'number' && ageYears < 18;
  const isPregnant = ctx?.pregnancy === true || ctx?.diabetes_type === 'gestational';

  const seenMetric = new Set<string>();

  // 1. User/doctor personal daily targets always take precedence.
  for (const target of profile.personal_targets ?? []) {
    if (target.basis !== 'per_day' && target.basis !== 'per_kg_day') continue;
    if (target.operator !== '<' && target.operator !== '<=' && target.operator !== '>' && target.operator !== '>=') {
      continue;
    }
    const rawLimit = parseDec(target.threshold ?? null);
    if (!rawLimit || !rawLimit.gt(0)) continue;
    let effective = rawLimit;
    if (target.basis === 'per_kg_day') {
      if (!weightKg || !weightKg.gt(0)) continue;
      effective = effective.mul(weightKg);
    }
    const nativeUnit = METRIC_NATIVE_UNIT[target.metric];
    const inNative = toNativeUnit(effective, target.unit, nativeUnit);
    if (!inNative || !inNative.gt(0)) continue;
    seenMetric.add(target.metric);
    out.push({
      metric: target.metric,
      labelVi: METRIC_LABELS_VI[target.metric],
      limitInNativeUnit: inNative,
      nativeUnit,
      basisLabelVi: 'Mục tiêu cá nhân',
    });
  }

  // 2. Adult WHO/AHA/ADA/KDIGO clinical reference limits when no explicit personal limit is set.
  if (!isChild && !isPregnant) {
    const conds = new Set(profile.condition_ids ?? []);
    const hasSodiumRule =
      conds.has('hypertension') ||
      profile.rules.some((r) => r.startsWith('sodium-demo-') || r === 'sodium-no-target');
    if (hasSodiumRule && !seenMetric.has('sodium_mg')) {
      seenMetric.add('sodium_mg');
      const limitMg = profile.rules.includes('sodium-demo-day') ? '1000' : '1500';
      out.push({
        metric: 'sodium_mg',
        labelVi: 'Natri (muối)',
        limitInNativeUnit: new Decimal(limitMg),
        nativeUnit: 'mg',
        basisLabelVi: 'AHA/ACC 2025 · WHO',
      });
    }

    const hasDiabetes =
      conds.has('diabetes') ||
      profile.rules.includes('sugar-watch') ||
      profile.rules.includes('missing-gi');
    if (hasDiabetes) {
      if (!seenMetric.has('total_sugars_g')) {
        seenMetric.add('total_sugars_g');
        out.push({
          metric: 'total_sugars_g',
          labelVi: 'Đường',
          limitInNativeUnit: new Decimal('25'),
          nativeUnit: 'g',
          basisLabelVi: 'WHO 2026 (đường tự do)',
        });
      }
      if (!seenMetric.has('carbohydrate_g')) {
        seenMetric.add('carbohydrate_g');
        out.push({
          metric: 'carbohydrate_g',
          labelVi: 'Carbohydrate',
          limitInNativeUnit: new Decimal('130'),
          nativeUnit: 'g',
          basisLabelVi: 'ADA tham khảo',
        });
      }
    }

    const hasCkd = conds.has('ckd') || profile.rules.includes('ckd-potassium');
    if (hasCkd) {
      if (!seenMetric.has('sodium_mg')) {
        seenMetric.add('sodium_mg');
        out.push({
          metric: 'sodium_mg',
          labelVi: 'Natri (muối)',
          limitInNativeUnit: new Decimal('2000'),
          nativeUnit: 'mg',
          basisLabelVi: 'KDIGO 2022',
        });
      }
      if (
        !seenMetric.has('protein_g') &&
        weightKg &&
        weightKg.gt(0) &&
        ctx?.ckd_therapy !== 'dialysis'
      ) {
        seenMetric.add('protein_g');
        out.push({
          metric: 'protein_g',
          labelVi: 'Chất đạm',
          limitInNativeUnit: weightKg.mul('0.8'),
          nativeUnit: 'g',
          basisLabelVi: 'KDIGO (0,8 g/kg/ngày)',
        });
      }
    }
  }

  return out;
}

function formatViDecimal(d: Decimal, decimals = 0): string {
  return d.toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP).toFixed().replace('.', ',');
}

function formatPortionUnitValue(amountInUnit: Decimal, unit: 'g' | 'mL'): string {
  if (amountInUnit.lt(10)) {
    const rounded = Decimal.max(new Decimal(1), amountInUnit.toDecimalPlaces(0, Decimal.ROUND_HALF_UP));
    return `${rounded.toFixed()} ${unit}`;
  }
  const step = amountInUnit.gte(100) ? 10 : 5;
  const rounded = new Decimal(Math.max(step, Math.floor(amountInUnit.toNumber() / step) * step));
  return `${rounded.toFixed()} ${unit}`;
}

function isConcentratedLiquidCondiment(product: CatalogProductRecord): boolean {
  if (product.measure_basis.unit !== 'mL') return false;
  const na = parseDec(product.nutrients.sodium_mg ?? null);
  const basis = parseDec(product.measure_basis.amount);
  if (!na || !basis || !basis.gt(0)) return false;
  return na.div(basis).mul(100).gte(2000);
}

export function computeConsumptionAllowance(args: {
  product: CatalogProductRecord | null;
  profile?: FamilyProfileSnapshot;
  outcome: ProfileEvaluationOutcome;
}): ConsumptionAllowanceVerdict {
  const { product, profile, outcome } = args;

  if (outcome.level === 'NOT_EVALUATED') {
    return {
      badgeShortVi: 'Cần xem',
      headlineVi: 'Chưa chọn yếu tố theo dõi trong hồ sơ',
      maxPerDayVi: null,
      maxPerWeekVi: null,
      limitingNutrientVi: null,
      referenceBasisVi: null,
    };
  }

  // 1. Allergens -> NEVER suggest eating a small portion
  const allergenFindings = (outcome.findings ?? []).filter(
    (f) =>
      f.basis === 'allergen_presence' ||
      f.metric.startsWith('allergen:') ||
      f.metric.startsWith('custom_allergen:'),
  );
  if (allergenFindings.length > 0) {
    const hasContains = allergenFindings.some((f) => f.threshold !== 'may_contain');
    const names = Array.from(
      new Set(
        allergenFindings.map((f) => {
          if (f.metric.startsWith('allergen:')) {
            const algId = f.metric.slice('allergen:'.length);
            return ALLERGEN_LABELS_VI[algId] ?? f.value ?? algId;
          }
          if (f.metric.startsWith('custom_allergen:')) {
            return f.metric.slice('custom_allergen:'.length);
          }
          return (f.value ?? '').trim();
        }),
      ),
    ).filter(Boolean);
    const nameText = names.length > 0 ? names.join(', ') : 'dị nguyên';
    return {
      badgeShortVi: 'Không dùng',
      headlineVi: hasContains
        ? `Không dùng · Có ${nameText}`
        : `Tránh dùng · Có thể chứa ${nameText}`,
      maxPerDayVi: '0 (tránh hoàn toàn)',
      maxPerWeekVi: '0 (tránh hoàn toàn)',
      limitingNutrientVi: nameText,
      referenceBasisVi: 'An toàn dị ứng thực phẩm',
    };
  }

  // 2. Non-negotiable ingredient hazards at RED (alcohol in gout, KCl salt in CKD)
  const hardAvoid = (outcome.findings ?? []).find(
    (f) => f.level === 'RED' && (f.metric === 'gout_alcohol' || f.metric === 'ckd_potassium_salt'),
  );
  if (hardAvoid) {
    const msg =
      hardAvoid.metric === 'gout_alcohol'
        ? 'Không dùng · Có cồn (bất lợi cho Gout)'
        : 'Không dùng · Muối Kali (nguy cơ ở bệnh thận)';
    return {
      badgeShortVi: 'Không dùng',
      headlineVi: msg,
      maxPerDayVi: '0 (nên tránh)',
      maxPerWeekVi: '0 (nên tránh)',
      limitingNutrientVi: hardAvoid.metric === 'gout_alcohol' ? 'Cồn' : 'Kali (KCl)',
      referenceBasisVi: 'Khuyến nghị an toàn lâm sàng',
    };
  }

  if (!product || outcome.missing.includes('density')) {
    return {
      badgeShortVi: 'Cần xem',
      headlineVi: outcome.summary,
      maxPerDayVi: null,
      maxPerWeekVi: null,
      limitingNutrientVi: null,
      referenceBasisVi: null,
    };
  }

  const basisUnit = product.measure_basis.unit;
  const basisAmount = parseDec(product.measure_basis.amount);
  const unit: 'g' | 'mL' | null =
    basisUnit === 'mL' ? 'mL' : basisUnit === 'g' ? 'g' : null;
  const noun = detectContainerNoun(product);
  const packAmtStr = unit ? parsePackSizeForUnit(product.pack || product.variant, unit) : null;
  const packAmt = parseDec(packAmtStr);
  const isSingleServe = Boolean(
    packAmt &&
      unit &&
      ((unit === 'mL' && packAmt.lte(500)) || (unit === 'g' && packAmt.lte(150))),
  );

  // 3. Quantitative daily / weekly calculation when limits & nutrients are available
  const candidates = profile ? collectCandidateLimits(profile) : [];
  let strictest: {
    limit: CandidateDailyLimit;
    perUnit: Decimal;
    maxAmtPerDay: Decimal;
    pctPerPack: Decimal | null;
  } | null = null;

  if (unit && basisAmount && basisAmount.gt(0) && candidates.length > 0) {
    for (const lim of candidates) {
      const rawVal = parseDec(product.nutrients[lim.metric] ?? null);
      if (!rawVal || !rawVal.gt(0)) continue;

      const perBasisUnit = rawVal.div(basisAmount); // native unit per 1 g / 1 mL
      // Budget max 30% of full daily allowance for a single packaged food item
      const safeProductDailyBudget = lim.limitInNativeUnit.mul('0.30');
      const maxAmtPerDay = safeProductDailyBudget.div(perBasisUnit);
      const pctPerPack = packAmt
        ? perBasisUnit.mul(packAmt).div(lim.limitInNativeUnit).mul(100)
        : null;

      if (!strictest || maxAmtPerDay.lt(strictest.maxAmtPerDay)) {
        strictest = { limit: lim, perUnit: perBasisUnit, maxAmtPerDay, pctPerPack };
      }
    }
  }

  if (strictest && unit) {
    const { limit, maxAmtPerDay, pctPerPack } = strictest;

    // Special handling for concentrated liquid condiments (fish sauce, soy sauce)
    if (unit === 'mL' && isConcentratedLiquidCondiment(product)) {
      const safeMl = Decimal.max(new Decimal(2), maxAmtPerDay).toDecimalPlaces(
        0,
        Decimal.ROUND_HALF_UP,
      );
      const tsp = safeMl.div(5);
      const tspStr = tsp.lt('0.8')
        ? '~½ thìa cà phê'
        : tsp.lte('1.3')
          ? '~1 thìa cà phê'
          : `~${formatViDecimal(tsp, tsp.lt(2) ? 1 : 0)} thìa cà phê`;
      const weeklyMl = safeMl.mul(6);
      const maxPerDayVi = `Tối đa ~${safeMl.toFixed()} mL/ngày (${tspStr})`;
      const maxPerWeekVi = `≤ ${weeklyMl.toFixed()} mL/tuần`;
      const badgeShortVi =
        outcome.level === 'RED'
          ? 'Dùng rất ít'
          : outcome.level === 'YELLOW'
            ? 'Dùng ít'
            : 'Phù hợp';
      return {
        badgeShortVi,
        headlineVi: `${maxPerDayVi} · ${maxPerWeekVi}`,
        maxPerDayVi,
        maxPerWeekVi,
        limitingNutrientVi: limit.labelVi,
        referenceBasisVi: `${limit.basisLabelVi} (30% ngân sách ngày)`,
      };
    }

    if (isSingleServe && packAmt && pctPerPack) {
      if (pctPerPack.gte(80)) {
        const fraction = pctPerPack.gte(95) ? '⅓' : '½';
        const maxPerDayVi = `Tối đa ${fraction} ${noun}/lần`;
        const maxPerWeekVi = pctPerPack.gte(100) ? `≤ 1 ${noun}/tuần` : `≤ 1–2 ${noun}/tuần`;
        return {
          badgeShortVi: outcome.level === 'RED' ? 'Dùng rất ít' : 'Dùng ít',
          headlineVi: `${maxPerDayVi} · ${maxPerWeekVi}`,
          maxPerDayVi,
          maxPerWeekVi,
          limitingNutrientVi: limit.labelVi,
          referenceBasisVi: `${limit.basisLabelVi}`,
        };
      }

      if (pctPerPack.gte(45)) {
        const maxPerDayVi = pctPerPack.gte(60)
          ? `Tối đa ½ ${noun}/ngày`
          : `Tối đa 1 ${noun}/ngày`;
        const maxPerWeekVi = `≤ 2–3 ${noun}/tuần`;
        return {
          badgeShortVi: 'Dùng ít',
          headlineVi: `${maxPerDayVi} · ${maxPerWeekVi}`,
          maxPerDayVi,
          maxPerWeekVi,
          limitingNutrientVi: limit.labelVi,
          referenceBasisVi: `${limit.basisLabelVi}`,
        };
      }

      if (pctPerPack.gte(20)) {
        const maxPerDayVi = `Tối đa 1 ${noun}/ngày`;
        const maxPerWeekVi = `≤ 4–5 ${noun}/tuần`;
        return {
          badgeShortVi: outcome.level === 'GREEN' ? 'Phù hợp' : 'Dùng ít',
          headlineVi: `${maxPerDayVi} · ${maxPerWeekVi}`,
          maxPerDayVi,
          maxPerWeekVi,
          limitingNutrientVi: limit.labelVi,
          referenceBasisVi: `${limit.basisLabelVi}`,
        };
      }

      // < 20% per pack -> GREEN / suitable, STILL state realistic daily & weekly max as requested
      const rawPacksPerDay = Math.floor(maxAmtPerDay.div(packAmt).toNumber());
      const realisticPerDay = Math.max(1, Math.min(2, rawPacksPerDay || 1));
      const realisticPerWeek = realisticPerDay === 1 ? 5 : 10;
      const maxPerDayVi = `Tối đa ${realisticPerDay} ${noun}/ngày`;
      const maxPerWeekVi = `≤ ${realisticPerWeek} ${noun}/tuần`;
      const extraTag = outcome.level === 'YELLOW' ? ' · Lưu ý thêm thành phần' : '';
      return {
        badgeShortVi: outcome.level === 'GREEN' ? 'Phù hợp' : 'Dùng ít',
        headlineVi: `${maxPerDayVi} · ${maxPerWeekVi}${extraTag}`,
        maxPerDayVi,
        maxPerWeekVi,
        limitingNutrientVi: limit.labelVi,
        referenceBasisVi: `${limit.basisLabelVi}`,
      };
    }

    // Bulk / multi-serve product (e.g. 500 g rice/oat bag)
    const maxDailyCap = unit === 'mL' ? new Decimal(400) : new Decimal(200);
    const cappedDaily = Decimal.min(maxDailyCap, maxAmtPerDay);
    const dayStr = formatPortionUnitValue(cappedDaily, unit);
    const cappedWeekly = Decimal.min(
      unit === 'mL' ? new Decimal(2000) : new Decimal(1000),
      cappedDaily.mul(5),
    );
    const weekStr = formatPortionUnitValue(cappedWeekly, unit);
    const maxPerDayVi = `Tối đa ~${dayStr}/ngày`;
    const maxPerWeekVi = `≤ ${weekStr}/tuần`;
    return {
      badgeShortVi:
        outcome.level === 'RED'
          ? 'Dùng rất ít'
          : outcome.level === 'YELLOW'
            ? 'Dùng ít'
            : 'Phù hợp',
      headlineVi: `${maxPerDayVi} · ${maxPerWeekVi}`,
      maxPerDayVi,
      maxPerWeekVi,
      limitingNutrientVi: limit.labelVi,
      referenceBasisVi: `${limit.basisLabelVi}`,
    };
  }

  // 4. Qualitative / Allergy-only / Missing quantitative limit fallbacks
  const hasGoutWarning = (outcome.findings ?? []).some(
    (f) => f.metric === 'gout_hfcs' || f.metric === 'gout_purine_ingredient',
  );
  if (hasGoutWarning) {
    return {
      badgeShortVi: 'Dùng ít',
      headlineVi: isSingleServe
        ? `Dùng ít · Tối đa 1 ${noun}/tuần (bất lợi cho Gout)`
        : 'Hạn chế · Tối đa 1–2 lần/tuần (bất lợi cho Gout)',
      maxPerDayVi: 'Hạn chế dùng hằng ngày',
      maxPerWeekVi: isSingleServe ? `≤ 1 ${noun}/tuần` : '≤ 1–2 lần/tuần',
      limitingNutrientVi: 'HFCS / thành phần giàu purin',
      referenceBasisVi: 'ACR 2020 · Bộ Y tế QĐ 361',
    };
  }

  if ((outcome.findings ?? []).some((f) => f.metric === 'hypertension_licorice')) {
    return {
      badgeShortVi: 'Dùng ít',
      headlineVi: 'Thận trọng · Có cam thảo, tối đa 1–2 lần/tuần',
      maxPerDayVi: 'Hạn chế dùng liên tục',
      maxPerWeekVi: '≤ 1–2 lần/tuần',
      limitingNutrientVi: 'Cam thảo (Glycyrrhizin)',
      referenceBasisVi: 'NCCIH',
    };
  }

  if ((outcome.findings ?? []).some((f) => f.metric === 'ckd_phosphorus_additive')) {
    return {
      badgeShortVi: outcome.level === 'RED' ? 'Dùng rất ít' : 'Dùng ít',
      headlineVi: isSingleServe
        ? `Hạn chế phụ gia Phốt pho · Tối đa ≤ 1 ${noun}/tuần`
        : 'Hạn chế · Có phụ gia Phốt pho, tối đa 1 lần/tuần',
      maxPerDayVi: 'Không nên dùng hằng ngày',
      maxPerWeekVi: isSingleServe ? `≤ 1 ${noun}/tuần` : '≤ 1 lần/tuần',
      limitingNutrientVi: 'Phụ gia Phốt pho',
      referenceBasisVi: 'KDIGO 2022',
    };
  }

  if (outcome.level === 'GREEN') {
    if (isSingleServe) {
      const maxPerDayVi = `Tối đa 2 ${noun}/ngày`;
      const maxPerWeekVi = `≤ 7–10 ${noun}/tuần`;
      return {
        badgeShortVi: 'Phù hợp',
        headlineVi: `${maxPerDayVi} · ${maxPerWeekVi}`,
        maxPerDayVi,
        maxPerWeekVi,
        limitingNutrientVi: null,
        referenceBasisVi: 'Mức dùng hợp lý cho 1 sản phẩm đóng gói',
      };
    }
    return {
      badgeShortVi: 'Phù hợp',
      headlineVi: `Phù hợp · Khẩu phần gợi ý ~${outcome.portion?.amount?.replace('.', ',') ?? '30'} ${outcome.portion?.unit ?? unit ?? 'g'}/ngày`,
      maxPerDayVi: `~${outcome.portion?.amount?.replace('.', ',') ?? '30'} ${outcome.portion?.unit ?? unit ?? 'g'}/lần`,
      maxPerWeekVi: 'Dùng điều độ trong tuần',
      limitingNutrientVi: null,
      referenceBasisVi: 'Chưa phát hiện rủi ro trong phạm vi theo dõi',
    };
  }

  return {
    badgeShortVi:
      outcome.level === 'RED'
        ? 'Không dùng'
        : outcome.level === 'YELLOW'
          ? 'Dùng ít'
          : 'Cần xem',
    headlineVi: outcome.summary,
    maxPerDayVi: null,
    maxPerWeekVi: null,
    limitingNutrientVi: null,
    referenceBasisVi: null,
  };
}
