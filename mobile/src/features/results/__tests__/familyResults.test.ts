import { CatalogProductRecord, FamilyProfileSnapshot } from '../../../app/contracts';
import { evaluateSingleProfile, fixtureEvaluatorStub } from '../../../domain';
import demoCatalog from '../../../fixtures/demoCatalog.json';
import evaluationFixture from '../../../fixtures/demoEvaluation.json';
import { planLabelCapture } from '../../ocr/capturePlanner';
import { SAFETY_TOKENS } from '../../../ui/safetyTokens';
import { FamilyEvaluationController } from '../familyEvaluationController';
import {
  buildUnitMatchQuickPortions,
  getProductAwarePresets,
  parsePackSizeForUnit,
} from '../portionQuickActions';

function getProduct(id: string): CatalogProductRecord {
  const found = (demoCatalog.products as CatalogProductRecord[]).find((p) => p.id === id);
  if (!found) throw new Error(`Missing demo product: ${id}`);
  return found;
}

describe('SCAN-05 Family Results Evaluator & Controller (TC-01, 06, 07, 08, 09, 18, 19, 22)', () => {
  const oatOriginal = getProduct('oat-original');
  const drinkVolume = getProduct('drink-volume');
  const beanMix = getProduct('bean-mix');

  test('TC-18 & TC-22: serving boundary comparisons are exact and unrounded', () => {
    const exactStrictProfile: FamilyProfileSnapshot = {
      id: 'p-strict',
      display_name: 'Strict > 150',
      rules: ['sodium-demo-portion'],
      portion: { amount: '37.5', unit: 'g' },
      local_version: 1,
      source: 'fixture',
    };
    const exactStrict = evaluateSingleProfile(oatOriginal, exactStrictProfile);
    expect(exactStrict.level).toBe('GREEN');
    expect(exactStrict.findings?.[0]?.value).toBe('150');

    const exactInclusiveProfile: FamilyProfileSnapshot = {
      ...exactStrictProfile,
      id: 'p-inclusive',
      rules: ['sodium-demo-inclusive'],
    };
    const exactInclusive = evaluateSingleProfile(oatOriginal, exactInclusiveProfile);
    expect(exactInclusive.level).toBe('RED');
    expect(exactInclusive.findings?.[0]?.value).toBe('150');

    const roundedBoundary = evaluateSingleProfile(oatOriginal, {
      ...exactStrictProfile,
      id: 'p-boundary',
      portion: { amount: '37.51', unit: 'g' },
    });
    expect(roundedBoundary.level).toBe('RED');
    expect(roundedBoundary.findings?.[0]?.value).toBe('150.04');
    expect(roundedBoundary.calculation).toContain('150.04');

    const above = evaluateSingleProfile(oatOriginal, {
      ...exactStrictProfile,
      id: 'p-above',
      portion: { amount: '50', unit: 'g' },
    });
    expect(above.level).toBe('RED');
    expect(above.findings?.[0]?.value).toBe('200');

    const yellowLow = evaluateSingleProfile(oatOriginal, {
      id: 'p-yellow-low',
      display_name: 'Yellow Low',
      rules: ['sodium-demo-yellow'],
      portion: { amount: '30', unit: 'g' },
      local_version: 1,
      source: 'fixture',
    });
    expect(yellowLow.level).toBe('YELLOW');
    expect(yellowLow.findings?.[0]?.value).toBe('120');

    const yellowHigh = evaluateSingleProfile(oatOriginal, {
      id: 'p-yellow-high',
      display_name: 'Yellow High',
      rules: ['sodium-demo-yellow'],
      portion: { amount: '37.5', unit: 'g' },
      local_version: 1,
      source: 'fixture',
    });
    expect(yellowHigh.level).toBe('YELLOW');
    expect(yellowHigh.findings?.[0]?.value).toBe('150');

    // Dropping yellow milestone leaving >150 RED returns 150 mg to GREEN
    const yellowDropped = evaluateSingleProfile(oatOriginal, {
      id: 'p-yellow-dropped',
      display_name: 'No Yellow',
      rules: ['sodium-demo-portion'],
      portion: { amount: '37.5', unit: 'g' },
      local_version: 1,
      source: 'fixture',
    });
    expect(yellowDropped.level).toBe('GREEN');

    // Mixed units mL vs g with missing density -> INSUFFICIENT_DATA
    const mixedUnits = evaluateSingleProfile(drinkVolume, {
      id: 'p-mixed',
      display_name: 'Mixed mL vs g',
      rules: ['sodium-demo-portion'],
      portion: { amount: '30', unit: 'g' },
      local_version: 1,
      source: 'fixture',
    });
    expect(mixedUnits.level).toBe('INSUFFICIENT_DATA');
    expect(mixedUnits.missing).toContain('density');
  });

  test('KB-02: validates portions and converts g/mL only with positive density', () => {
    const invalidPortion = evaluateSingleProfile(oatOriginal, {
      id: 'p-invalid-portion',
      display_name: 'Invalid portion',
      rules: ['sodium-demo-portion'],
      portion: { amount: '0', unit: 'g' },
      local_version: 1,
      source: 'fixture',
    });
    expect(invalidPortion.level).toBe('INSUFFICIENT_DATA');
    expect(invalidPortion.missing).toContain('invalid_portion_amount');

    const withDensity = { ...drinkVolume, density: '1.2' };
    const gramsToMillilitres = evaluateSingleProfile(withDensity, {
      id: 'p-density-g-to-ml',
      display_name: 'Density conversion',
      rules: ['sodium-demo-portion'],
      portion: { amount: '30', unit: 'g' },
      local_version: 1,
      source: 'fixture',
    });
    expect(gramsToMillilitres.findings?.[0]?.value).toBe('3.125');
    expect(gramsToMillilitres.calculation).toContain('25');

    const millilitresToGrams = evaluateSingleProfile(
      { ...oatOriginal, density: '1.2' },
      {
        id: 'p-density-ml-to-g',
        display_name: 'Density conversion reverse',
        rules: ['sodium-demo-portion'],
        portion: { amount: '30', unit: 'mL' },
        local_version: 1,
        source: 'fixture',
      },
    );
    expect(millilitresToGrams.findings?.[0]?.value).toBe('144');

    const invalidDensity = evaluateSingleProfile(
      { ...drinkVolume, density: '0' },
      {
        id: 'p-invalid-density',
        display_name: 'Invalid density',
        rules: ['sodium-demo-portion'],
        portion: { amount: '30', unit: 'g' },
        local_version: 1,
        source: 'fixture',
      },
    );
    expect(invalidDensity.level).toBe('INSUFFICIENT_DATA');
    expect(invalidDensity.missing).toContain('density');
  });

  test('KB-02: unknown conditions and conditions without loaded rules cannot appear green', () => {
    const unsupported = evaluateSingleProfile(oatOriginal, {
      id: 'p-unsupported-condition',
      display_name: 'Unsupported condition',
      condition_ids: ['celiac_disease'],
      rules: [],
      local_version: 1,
      source: 'fixture',
    });
    expect(unsupported.level).toBe('INSUFFICIENT_DATA');
    expect(unsupported.missing).toContain('unsupported_condition:celiac_disease');

    const ruleUnavailable = evaluateSingleProfile(oatOriginal, {
      id: 'p-condition-without-rule',
      display_name: 'Condition without loaded rule',
      condition_ids: ['diabetes'],
      rules: [],
      local_version: 1,
      source: 'fixture',
    });
    expect(ruleUnavailable.level).toBe('INSUFFICIENT_DATA');
    expect(ruleUnavailable.missing).toContain('condition_rule_unavailable:diabetes');
  });

  test('KB-02: uses verified matching GI for GL and keeps unpublished evidence insufficient', () => {
    const withVerifiedGi = {
      ...oatOriginal,
      available_carbohydrate_g: '50',
      glycemic_index: {
        value: '50',
        status: 'verified' as const,
        food_match_id: 'oat-original-cooked-match',
        source_ids: ['GI-HENRY-2021'],
      },
    };
    const glOutcome = evaluateSingleProfile(withVerifiedGi, {
      id: 'p-gl',
      display_name: 'GL profile',
      rules: ['missing-gi'],
      portion: { amount: '30', unit: 'g' },
      local_version: 1,
      source: 'fixture',
    });
    expect(glOutcome.findings?.find((finding) => finding.metric === 'glycemic_load')?.value).toBe(
      '7.5',
    );
    expect(glOutcome.evidence_refs).toContain('GI-HENRY-2021');

    const unpublished = evaluateSingleProfile(
      { ...oatOriginal, status: 'draft' },
      {
        id: 'p-unpublished',
        display_name: 'Unpublished product',
        allergen_ids: ['peanut'],
        rules: ['sodium-demo-portion'],
        portion: { amount: '30', unit: 'g' },
        local_version: 1,
        source: 'fixture',
      },
    );
    expect(unpublished.level).toBe('INSUFFICIENT_DATA');
    expect(unpublished.missing).toEqual(
      expect.arrayContaining(['verified_allergens', 'sodium_mg']),
    );
  });

  test('TC-19 & FR-35: daily projection separates Dự kiến nếu dùng thêm and repeat scan never increments total', () => {
    const dailyProfile: FamilyProfileSnapshot = {
      id: 'p-daily',
      display_name: 'Daily Sodium',
      rules: ['sodium-demo-day'],
      portion: { amount: '30', unit: 'g' },
      local_version: 1,
      source: 'fixture',
    };

    const unknownDaily = evaluateSingleProfile(oatOriginal, dailyProfile);
    expect(unknownDaily.level).toBe('INSUFFICIENT_DATA');
    expect(unknownDaily.missing).toContain('daily_sodium_total');
    expect(unknownDaily.daily_projection?.portion_contribution).toBe('120');
    expect(unknownDaily.daily_projection?.percent_of_limit).toBe('12');
    expect(unknownDaily.daily_projection?.projected_if_consumed).toBeNull();

    const projected = evaluateSingleProfile(oatOriginal, dailyProfile, {
      dailyOverrides: {
        'p-daily': { amount: '900', unit: 'mg', includes_current_portion: false },
      },
    });
    expect(projected.level).toBe('RED');
    expect(projected.daily_projection?.projected_if_consumed).toBe('1020');
    expect(projected.daily_projection?.label_vi).toBe('Dự kiến nếu dùng thêm');

    // Controller repeat scan does not auto-increment confirmed intake
    const ctrl = new FamilyEvaluationController();
    ctrl.beginTurn({ scan_id: 'scan-a', product: oatOriginal, profiles: [dailyProfile] });
    ctrl.updateMemberDailyConfirmed('p-daily', '900', 'mg', false, evaluateSingleProfile);
    expect(ctrl.getOutcomes()[0].daily_projection?.projected_if_consumed).toBe('1020');

    // Starting a new scan turn clears transient dailyOverrides rather than accumulating
    ctrl.beginTurn({ scan_id: 'scan-b', product: oatOriginal, profiles: [dailyProfile] });
    expect(Object.keys(ctrl.getDailyOverrides())).toHaveLength(0);
  });

  test('TC-07, TC-08, TC-09: fixture-home parity, missing fields kept alongside RED, CKD/Gout, NOT_EVALUATED, grayscale cues', () => {
    const fixtureHouse = evaluationFixture.households[0].profiles.map((p) => ({
      ...p,
      local_version: 1,
      source: 'fixture' as const,
    }));
    const outcomes = fixtureEvaluatorStub.evaluateFamily(oatOriginal, fixtureHouse, {
      scanId: 'scan-demo',
    });
    expect(outcomes.find((o) => o.profile_id === 'fixture-child')?.level).toBe('RED');
    expect(outcomes.find((o) => o.profile_id === 'fixture-sodium')?.level).toBe('GREEN');
    expect(outcomes.find((o) => o.profile_id === 'fixture-gl')?.level).toBe('INSUFFICIENT_DATA');
    expect(outcomes.find((o) => o.profile_id === 'fixture-gl')?.missing).toEqual([
      'gi_verified',
      'available_carbohydrate_g',
    ]);
    expect(outcomes.find((o) => o.profile_id === 'fixture-empty')?.level).toBe('NOT_EVALUATED');

    // TC-07: missing GI / missing personal sodium limit never triggers OCR
    const noTargetPlan = planLabelCapture({
      lookup: {
        status: 'found',
        market: 'VN',
        gtin14: oatOriginal.gtin14,
        label_version: 1,
        product: oatOriginal,
        candidates: [],
        missing_fields: [],
        evidence: [],
        etag: 'e',
        verify_until: '2027-01-01T00:00:00Z',
        source_mode: 'fixture',
      },
      profiles: [
        {
          id: 'a-no-target',
          display_name: 'Người A',
          rules: ['sodium-no-target'],
          portion: { amount: '30', unit: 'g' },
          local_version: 1,
          source: 'fixture',
        },
        {
          id: 'b-no-gi',
          display_name: 'Người B',
          rules: ['missing-gi'],
          portion: { amount: '50', unit: 'g' },
          local_version: 1,
          source: 'fixture',
        },
      ],
      reconciled: null,
    });
    expect(noTargetPlan.needs_ocr).toBe(false);
    expect(noTargetPlan.non_label_missing.map((m) => m.code)).toEqual(
      expect.arrayContaining(['missing_personal_target', 'missing_gi']),
    );

    // TC-08: CKD missing potassium + soy RED keeps RED AND preserves potassium_mg missing
    const ckdPlusAllergy = evaluateSingleProfile(beanMix, {
      id: 'p-ckd-soy',
      display_name: 'CKD + Soy',
      allergen_ids: ['soy'],
      rules: ['declared-soy', 'ckd-potassium', 'gout-purine'],
      portion: { amount: '30', unit: 'g' },
      local_version: 1,
      source: 'fixture',
    });
    expect(ckdPlusAllergy.level).toBe('RED');
    expect(ckdPlusAllergy.missing).toEqual(
      expect.arrayContaining(['potassium_mg', 'gout_purine_amount']),
    );

    // TC-09 / NFR-10: 5 levels distinct even without colors
    const icons = new Set(Object.values(SAFETY_TOKENS).map((t) => t.icon));
    const labels = new Set(Object.values(SAFETY_TOKENS).map((t) => t.fullLabel));
    expect(icons.size).toBe(5);
    expect(labels.size).toBe(5);
  });

  test('TC-01 & TC-06: late async response is dropped; changing one portion leaves siblings untouched; deleting drops card', async () => {
    const profiles: FamilyProfileSnapshot[] = [
      {
        id: 'p-a',
        display_name: 'A',
        rules: ['sodium-no-target'],
        portion: { amount: '30', unit: 'g' },
        local_version: 1,
        source: 'fixture',
      },
      {
        id: 'p-b',
        display_name: 'B',
        rules: ['sodium-demo-portion'],
        portion: { amount: '30', unit: 'g' },
        local_version: 1,
        source: 'fixture',
      },
    ];

    const ctrl = new FamilyEvaluationController();
    let resolveSlowA!: (v: ReturnType<typeof fixtureEvaluatorStub.evaluateFamily>) => void;
    const slowPromiseA = new Promise<ReturnType<typeof fixtureEvaluatorStub.evaluateFamily>>(
      (resolve) => {
        resolveSlowA = resolve;
      },
    );

    const turnAPromise = ctrl.evaluateFamilyAsync(
      { scan_id: 'scan-1', product: oatOriginal, profiles },
      () => slowPromiseA,
    );

    // Turn B supersedes Turn A while Turn A is still awaiting
    const turnBRes = await ctrl.evaluateFamilyAsync(
      { scan_id: 'scan-2', product: beanMix, profiles },
      (prod, profs, opts) => fixtureEvaluatorStub.evaluateFamily(prod, profs, opts),
    );
    expect(turnBRes.accepted).toBe(true);
    expect(ctrl.getOutcomes()[0].scan_id).toBe('scan-2');

    // Now Turn A resolves late -> MUST be dropped!
    resolveSlowA(
      fixtureEvaluatorStub.evaluateFamily(oatOriginal, profiles, { scanId: 'scan-1' }),
    );
    const turnARes = await turnAPromise;
    expect(turnARes.accepted).toBe(false);
    expect(turnARes.reason).toBe('stale_snapshot');
    expect(ctrl.getOutcomes()[0].scan_id).toBe('scan-2');

    // FR-05 / TC-07: editing p-b portion leaves p-a object reference untouched
    const prevA = ctrl.getOutcomes().find((o) => o.profile_id === 'p-a');
    ctrl.updateMemberPortion(
      'p-b',
      { amount: '200', unit: 'g' },
      evaluateSingleProfile,
    );
    const nextA = ctrl.getOutcomes().find((o) => o.profile_id === 'p-a');
    const nextB = ctrl.getOutcomes().find((o) => o.profile_id === 'p-b');
    expect(nextA).toBe(prevA);
    expect(nextB?.portion?.amount).toBe('200');
    expect(nextB?.portion_source).toBe('user');
    expect(nextB?.level).toBe('RED');

    // TC-01: deleting p-b immediately drops p-b outcome while p-a survives
    const afterDelete = ctrl.syncProfiles([profiles[0]]);
    expect(afterDelete.map((o) => o.profile_id)).toEqual(['p-a']);

    // FR-05: incrementing local_version on p-a invalidates old outcome until re-evaluated
    const afterBump = ctrl.syncProfiles([{ ...profiles[0], local_version: 2 }]);
    expect(afterBump).toHaveLength(0);
  });

  test('portionQuickActions parses pack units and resolves unit-mismatch cards in 1 tap', async () => {
    expect(parsePackSizeForUnit('200 mL', 'mL')).toBe('200');
    expect(parsePackSizeForUnit('1,5 L', 'mL')).toBe('1500');
    expect(parsePackSizeForUnit('0,5 kg', 'g')).toBe('500');
    expect(parsePackSizeForUnit('200 mL', 'g')).toBeNull();

    const famiDrink: CatalogProductRecord = {
      ...drinkVolume,
      id: 'VN-8934614015025',
      name: 'Sữa đậu nành Fami Nguyên Chất',
      variant: 'Có đường, hộp giấy 200 mL',
      pack: '200 mL',
      measure_basis: { amount: '100', unit: 'mL', display: '100 mL' },
    };
    const quick = buildUnitMatchQuickPortions(famiDrink);
    expect(quick).toEqual([
      { amount: '200', unit: 'mL', label: 'Dùng 1 hộp (200 mL)' },
      { amount: '100', unit: 'mL', label: 'Dùng 100 mL' },
    ]);

    expect(getProductAwarePresets(famiDrink, 'g')).toEqual([
      { amount: '100', unit: 'mL' },
      { amount: '200', unit: 'mL' },
      { amount: '250', unit: 'mL' },
    ]);

    const mismatchProfile: FamilyProfileSnapshot = {
      id: 'p-father-g',
      display_name: 'Ba (Anh Minh)',
      rules: ['sodium-demo-portion'],
      portion: { amount: '30', unit: 'g' },
      local_version: 1,
      source: 'sqlite',
    };

    const ctrl = new FamilyEvaluationController();
    await ctrl.evaluateFamilyAsync(
      { scan_id: 'scan-fami-1', product: famiDrink, profiles: [mismatchProfile] },
      (prod, profs, opts) => fixtureEvaluatorStub.evaluateFamily(prod, profs, opts),
    );
    expect(ctrl.getOutcomes()[0].level).toBe('INSUFFICIENT_DATA');
    expect(ctrl.getOutcomes()[0].missing).toContain('density');

    // User taps button 1 ("Dùng 1 hộp (200 mL)")
    const resolved = ctrl.updateMemberPortion(
      mismatchProfile.id,
      { amount: quick[0].amount, unit: quick[0].unit },
      evaluateSingleProfile,
    );
    expect(resolved[0].level).not.toBe('INSUFFICIENT_DATA');
    expect(resolved[0].missing).not.toContain('density');
    expect(resolved[0].portion).toEqual({ amount: '200', unit: 'mL' });
  });
});
