import Decimal from 'decimal.js';

import {
  CatalogProductRecord,
  DailyConfirmationEntry,
  FamilyProfileSnapshot,
  PersonalTargetRule,
  ProfileEvaluationOutcome,
  ReconciledProductEvidence,
} from '../app/contracts';

const DEFAULT_TIMEZONE = 'Asia/Ho_Chi_Minh';
const DEFAULT_DEMO_DAILY_SODIUM_LIMIT_MG = '1000';

export type TrackableDailyMetric = PersonalTargetRule['metric'];

export interface DailyLogItem {
  metric: TrackableDailyMetric;
  labelVi: string;
  unit: 'mg' | 'g';
  portionAmount: string;
  existingTodayAmount: string;
  nextTotalAmount: string;
  dailyLimit: string | null;
  percentAfterLog: number | null;
}

export interface DailyProgressSummary {
  metricLabelVi: string;
  unit: string;
  consumedToday: string | null;
  portionContribution: string;
  projectedIfConsumed: string | null;
  dailyLimit: string | null;
  percentOfLimit: number | null;
  projectedPercentOfLimit: number | null;
  includesCurrentPortion: boolean;
  isOverLimit: boolean;
  isNearLimit: boolean;
}

const METRIC_LABELS_VI: Record<TrackableDailyMetric, string> = {
  sodium_mg: 'Natri (muối)',
  potassium_mg: 'Kali',
  protein_g: 'Chất đạm',
  carbohydrate_g: 'Tinh bột',
  total_sugars_g: 'Đường',
};

const METRIC_NATIVE_UNIT: Record<TrackableDailyMetric, 'mg' | 'g'> = {
  sodium_mg: 'mg',
  potassium_mg: 'mg',
  protein_g: 'g',
  carbohydrate_g: 'g',
  total_sugars_g: 'g',
};

function parseDecimal(raw: string | null | undefined): Decimal | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const parsed = new Decimal(raw.trim().replace(/,/g, '.'));
    return parsed.isFinite() ? parsed : null;
  } catch {
    return null;
  }
}

function formatCanonical(d: Decimal): string {
  return new Decimal(d.toFixed(4)).toFixed();
}

function convertMetricUnit(val: Decimal, from: 'mg' | 'g', to: 'mg' | 'g'): Decimal {
  if (from === to) return val;
  if (from === 'mg' && to === 'g') return val.div(1000);
  return val.mul(1000);
}

function convertPortionToBasis(
  portionAmount: Decimal,
  portionUnit: string,
  basisUnit: string,
  densityValue: string | null | undefined,
): Decimal | null {
  if (portionUnit === basisUnit && (portionUnit === 'g' || portionUnit === 'mL')) {
    return portionAmount;
  }
  if (!((portionUnit === 'g' && basisUnit === 'mL') || (portionUnit === 'mL' && basisUnit === 'g'))) {
    return null;
  }
  const density = parseDecimal(densityValue);
  if (!density || !density.gt(0)) return null;
  return portionUnit === 'g' ? portionAmount.div(density) : portionAmount.mul(density);
}

export function getLocalDateString(date: Date = new Date(), timeZone?: string): string {
  let tz = timeZone?.trim();
  if (!tz) {
    try {
      tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      tz = DEFAULT_TIMEZONE;
    }
  }
  const safeTz = tz && tz.length > 0 ? tz : DEFAULT_TIMEZONE;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: safeTz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) {
      return `${y}-${m}-${d}`;
    }
  } catch {
    // Fallback to ISO calendar date if Intl fails
  }
  return date.toISOString().slice(0, 10);
}

function getLatestDailyAmount(
  confirmations: DailyConfirmationEntry[],
  metric: TrackableDailyMetric,
  unit: 'mg' | 'g',
  localDate: string,
): Decimal {
  const matched = confirmations
    .filter(
      (entry) =>
        entry.metric === metric &&
        entry.unit === unit &&
        (!entry.local_date || entry.local_date === localDate),
    )
    .slice(-1)[0];
  const parsed = parseDecimal(matched?.amount ?? null);
  return parsed && parsed.gte(0) ? parsed : new Decimal(0);
}

export function computeDailyLogPlan(args: {
  product: CatalogProductRecord | null;
  reconciled?: ReconciledProductEvidence | null;
  profile: FamilyProfileSnapshot;
  portion?: { amount: string; unit: string } | null;
  existingConfirmations?: DailyConfirmationEntry[];
  dailyProjection?: ProfileEvaluationOutcome['daily_projection'];
  localDate?: string;
}): DailyLogItem[] {
  const {
    product,
    reconciled,
    profile,
    portion,
    existingConfirmations = profile.daily_confirmations ?? [],
    dailyProjection,
    localDate = getLocalDateString(),
  } = args;

  const effectiveProduct = reconciled?.effective_product ?? product;
  if (!effectiveProduct || !portion) {
    return [];
  }

  const parsedPortion = parseDecimal(portion.amount);
  const parsedBasis = parseDecimal(effectiveProduct.measure_basis.amount);
  if (!parsedPortion || !parsedPortion.gt(0) || !parsedBasis || !parsedBasis.gt(0)) {
    return [];
  }

  const portionInBasis = convertPortionToBasis(
    parsedPortion,
    portion.unit,
    effectiveProduct.measure_basis.unit,
    effectiveProduct.density,
  );
  if (!portionInBasis) {
    return [];
  }

  const weightKg = parseDecimal(profile.clinical_context?.weight_kg ?? null);
  const planMap = new Map<TrackableDailyMetric, DailyLogItem>();

  const dailyTargets = (profile.personal_targets ?? []).filter(
    (t) => t.basis === 'per_day' || t.basis === 'per_kg_day',
  );

  for (const target of dailyTargets) {
    if (planMap.has(target.metric)) continue;
    const rawNutrient = parseDecimal(effectiveProduct.nutrients[target.metric] ?? null);
    if (!rawNutrient || rawNutrient.lt(0)) continue;

    const scaledNative = rawNutrient.mul(portionInBasis).div(parsedBasis);
    const unit: 'mg' | 'g' = target.unit === 'g' ? 'g' : 'mg';
    const scaledInTargetUnit = convertMetricUnit(
      scaledNative,
      METRIC_NATIVE_UNIT[target.metric],
      unit,
    );
    const existing = getLatestDailyAmount(existingConfirmations, target.metric, unit, localDate);
    const nextTotal = existing.add(scaledInTargetUnit);

    let limitDec = parseDecimal(target.threshold ?? null);
    if (limitDec && target.basis === 'per_kg_day') {
      limitDec = weightKg && weightKg.gt(0) ? limitDec.mul(weightKg) : null;
    }

    const percentAfterLog =
      limitDec && limitDec.gt(0)
        ? Number(nextTotal.div(limitDec).mul(100).toFixed(1))
        : null;

    planMap.set(target.metric, {
      metric: target.metric,
      labelVi: METRIC_LABELS_VI[target.metric],
      unit,
      portionAmount: formatCanonical(scaledInTargetUnit),
      existingTodayAmount: formatCanonical(existing),
      nextTotalAmount: formatCanonical(nextTotal),
      dailyLimit: limitDec ? formatCanonical(limitDec) : null,
      percentAfterLog,
    });
  }

  const hasSodiumRule =
    profile.rules.includes('sodium-demo-day') || Boolean(dailyProjection);
  if (hasSodiumRule && !planMap.has('sodium_mg')) {
    const rawNa = parseDecimal(effectiveProduct.nutrients.sodium_mg ?? null);
    const projectionContribution = parseDecimal(dailyProjection?.portion_contribution ?? null);
    const scaledNa =
      projectionContribution ??
      (rawNa && rawNa.gte(0) ? rawNa.mul(portionInBasis).div(parsedBasis) : null);

    if (scaledNa && scaledNa.gte(0)) {
      const existing = getLatestDailyAmount(existingConfirmations, 'sodium_mg', 'mg', localDate);
      const nextTotal = existing.add(scaledNa);
      const limitStr = dailyProjection?.daily_limit ?? DEFAULT_DEMO_DAILY_SODIUM_LIMIT_MG;
      const limitDec = parseDecimal(limitStr);
      const percentAfterLog =
        limitDec && limitDec.gt(0)
          ? Number(nextTotal.div(limitDec).mul(100).toFixed(1))
          : null;

      planMap.set('sodium_mg', {
        metric: 'sodium_mg',
        labelVi: METRIC_LABELS_VI.sodium_mg,
        unit: 'mg',
        portionAmount: formatCanonical(scaledNa),
        existingTodayAmount: formatCanonical(existing),
        nextTotalAmount: formatCanonical(nextTotal),
        dailyLimit: limitDec ? formatCanonical(limitDec) : null,
        percentAfterLog,
      });
    }
  }

  return Array.from(planMap.values());
}

export function buildDailyProgressSummary(
  dailyProjection: ProfileEvaluationOutcome['daily_projection'],
  plan: DailyLogItem[],
): DailyProgressSummary | null {
  if (dailyProjection) {
    const limitDec = parseDecimal(dailyProjection.daily_limit);
    const consumedDec = parseDecimal(dailyProjection.consumed_today);
    const projectedDec = parseDecimal(dailyProjection.projected_if_consumed);
    const consumedPct =
      limitDec && limitDec.gt(0) && consumedDec
        ? Number(consumedDec.div(limitDec).mul(100).toFixed(1))
        : null;
    const projectedPct =
      limitDec && limitDec.gt(0) && projectedDec
        ? Number(projectedDec.div(limitDec).mul(100).toFixed(1))
        : Number(parseDecimal(dailyProjection.percent_of_limit)?.toFixed(1) ?? 0);

    const effectivePct = projectedPct ?? consumedPct ?? 0;
    return {
      metricLabelVi: 'Natri (muối)',
      unit: dailyProjection.unit,
      consumedToday: dailyProjection.consumed_today,
      portionContribution: dailyProjection.portion_contribution,
      projectedIfConsumed: dailyProjection.projected_if_consumed,
      dailyLimit: dailyProjection.daily_limit,
      percentOfLimit: consumedPct,
      projectedPercentOfLimit: projectedPct,
      includesCurrentPortion: dailyProjection.includes_current_portion,
      isOverLimit: effectivePct > 100,
      isNearLimit: effectivePct >= 75 && effectivePct <= 100,
    };
  }

  const primary = plan[0];
  if (!primary) return null;

  const limitDec = parseDecimal(primary.dailyLimit);
  const existingDec = parseDecimal(primary.existingTodayAmount) ?? new Decimal(0);
  const existingPct =
    limitDec && limitDec.gt(0)
      ? Number(existingDec.div(limitDec).mul(100).toFixed(1))
      : null;

  const effectivePct = primary.percentAfterLog ?? existingPct ?? 0;
  return {
    metricLabelVi: primary.labelVi,
    unit: primary.unit,
    consumedToday: existingDec.gt(0) ? primary.existingTodayAmount : null,
    portionContribution: primary.portionAmount,
    projectedIfConsumed: existingDec.gt(0) ? primary.nextTotalAmount : null,
    dailyLimit: primary.dailyLimit,
    percentOfLimit: existingPct,
    projectedPercentOfLimit: primary.percentAfterLog,
    includesCurrentPortion: false,
    isOverLimit: effectivePct > 100,
    isNearLimit: effectivePct >= 75 && effectivePct <= 100,
  };
}
