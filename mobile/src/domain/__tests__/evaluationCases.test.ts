import { CatalogProductRecord, FamilyProfileSnapshot } from '../../app/contracts';
import { createEvaluator, fixtureEvaluatorStub } from '../index';
import { ReconciledProductEvidence } from '../../features/ocr/reconciliation';
import catalogDoc from '../../../../datasets/demo/catalog.json';
import evaluationDoc from '../../../../datasets/demo/evaluation.json';

function productById(id: string): CatalogProductRecord {
  const found = (catalogDoc.products as CatalogProductRecord[]).find((p) => p.id === id);
  if (!found) throw new Error(`Missing demo product ${id}`);
  return found;
}

function makeProfile(id: string, rules: string[], portion?: { amount: string; unit: string }, allergenIds?: string[]): FamilyProfileSnapshot {
  return {
    id,
    display_name: id,
    rules,
    portion,
    allergen_ids: allergenIds,
    local_version: 1,
    source: 'fixture',
  };
}

describe('KB-02 · 15 evaluator vectors from datasets/demo/evaluation.json', () => {
  const expectations = evaluationDoc.case_expectations;

  test('covers all 15 case expectations in evaluation.json', () => {
    expect(expectations).toHaveLength(15);
  });

  test('1. family-scan: 4 profiles evaluated independently with trace and missing reasons', () => {
    const c = expectations.find((x) => x.id === 'family-scan')!;
    const household = evaluationDoc.households[0].profiles.map((p) =>
      makeProfile(p.id, p.rules, p.portion, p.allergen_ids),
    );
    const outcomes = fixtureEvaluatorStub.evaluateFamily(productById(c.product), household);
    const byId = Object.fromEntries(outcomes.map((o) => [o.profile_id, o]));

    expect(byId['fixture-child'].level).toBe('RED');
    expect(byId['fixture-child'].summary).toContain('Có thể chứa đậu phộng.');
    expect(byId['fixture-sodium'].level).toBe('GREEN');
    expect(byId['fixture-sodium'].findings?.[0]?.value).toBe('120');
    expect(byId['fixture-gl'].level).toBe('INSUFFICIENT_DATA');
    expect(byId['fixture-gl'].findings?.find((f) => f.metric === 'carbohydrate')?.value).toBe('18');
    expect(byId['fixture-gl'].missing).toEqual(expect.arrayContaining(['gi_verified', 'available_carbohydrate_g']));
    expect(byId['fixture-empty'].level).toBe('NOT_EVALUATED');
  });

  test.each([
    'exact-strict',
    'exact-inclusive',
    'above',
    'rounded-boundary',
    'below',
    'yellow-low-edge',
    'yellow-high-edge',
  ])('2-8. boundary & operator case %s', (caseId) => {
    const c = expectations.find((x) => x.id === caseId)!;
    const [outcome] = fixtureEvaluatorStub.evaluateFamily(productById(c.product), [
      makeProfile(`p-${caseId}`, [c.rule!], c.portion),
    ]);
    expect(outcome.level).toBe(c.level);
    expect(outcome.findings?.[0]?.value).toBe(c.expected_mg);
    expect(outcome.evidence_refs.length).toBeGreaterThan(0);
  });

  test('9. mixed-units: rejects g vs mL conversion without density', () => {
    const c = expectations.find((x) => x.id === 'mixed-units')!;
    const [outcome] = fixtureEvaluatorStub.evaluateFamily(productById(c.product), [
      makeProfile('p-mixed', [c.rule!], c.portion),
    ]);
    expect(outcome.level).toBe('INSUFFICIENT_DATA');
    expect(outcome.missing).toContain('density');
  });

  test('10-11. daily-unknown and daily-projected (TC-19)', () => {
    const unknownCase = expectations.find((x) => x.id === 'daily-unknown')!;
    const [unknownOut] = fixtureEvaluatorStub.evaluateFamily(productById(unknownCase.product), [
      makeProfile('p-day-unknown', [unknownCase.rule!], unknownCase.portion),
    ]);
    expect(unknownOut.level).toBe('INSUFFICIENT_DATA');
    expect(unknownOut.daily_projection?.portion_contribution).toBe('120');
    expect(unknownOut.daily_projection?.consumed_today).toBeNull();

    const projCase = expectations.find((x) => x.id === 'daily-projected')!;
    const [projOut] = fixtureEvaluatorStub.evaluateFamily(
      productById(projCase.product),
      [makeProfile('p-day-proj', [projCase.rule!], projCase.portion)],
      { dailyOverrides: { 'p-day-proj': { amount: '900', unit: 'mg', includes_current_portion: false } } },
    );
    expect(projOut.level).toBe('RED');
    expect(projOut.daily_projection?.portion_contribution).toBe('120');
    expect(projOut.daily_projection?.projected_if_consumed).toBe('1020');
  });

  test('12-13. missing-nutrient and ocr-patch reconciliation', () => {
    const missingCase = expectations.find((x) => x.id === 'missing-nutrient')!;
    const rice = productById(missingCase.product);
    const [missingOut] = fixtureEvaluatorStub.evaluateFamily(rice, [
      makeProfile('p-rice-miss', [missingCase.rule!], missingCase.portion),
    ]);
    expect(missingOut.level).toBe('INSUFFICIENT_DATA');
    expect(missingOut.missing).toContain('sodium_mg');

    const patchCase = expectations.find((x) => x.id === 'ocr-patch')!;
    const patchedProduct: CatalogProductRecord = {
      ...rice,
      nutrients: { ...rice.nutrients, sodium_mg: patchCase.verified_patch!.sodium_mg },
    };
    const reconciled: ReconciledProductEvidence = {
      contract_version: 'v1',
      scan_id: 'scan-ocr',
      product_id: rice.id,
      gtin14: rice.gtin14,
      label_revision: rice.revision,
      evidence_revision: 1,
      catalog_status: 'found',
      new_label_detected: false,
      effective_product: patchedProduct,
      fields: {
        sodium_mg: {
          field_key: 'sodium_mg',
          kind: 'nutrient',
          raw_text: '200 mg',
          value: '200',
          unit: 'mg',
          basis: null,
          status: 'verified_label',
          evidence: [],
        },
      },
      declared_allergens: rice.declared_allergens,
      allergen_status: 'verified_catalog',
      normalized_ingredients: [],
      additives: [],
      rejected_captures: [],
      accepted_image_ids: [],
    };
    const [patchOut] = fixtureEvaluatorStub.evaluateFamily(
      rice,
      [makeProfile('p-rice-patch', [patchCase.rule!], patchCase.portion)],
      { reconciled },
    );
    expect(patchOut.level).toBe('GREEN');
    expect(patchOut.findings?.[0]?.value).toBe('60');
  });

  test('14-15. milk-not-peanut and stale-allergen verification flow', () => {
    const milkCase = expectations.find((x) => x.id === 'milk-not-peanut')!;
    const [milkOut] = fixtureEvaluatorStub.evaluateFamily(productById(milkCase.product), [
      makeProfile('p-milk', [milkCase.rule!], undefined, ['peanut']),
    ]);
    expect(milkOut.level).toBe('GREEN');

    const staleCase = expectations.find((x) => x.id === 'stale-allergen')!;
    const oatVerify = productById(staleCase.product);
    const [beforeOut] = fixtureEvaluatorStub.evaluateFamily(oatVerify, [
      makeProfile('p-stale', [staleCase.rule!], undefined, ['peanut']),
    ]);
    expect(beforeOut.level).toBe('INSUFFICIENT_DATA');

    const verifiedOat: CatalogProductRecord = {
      ...oatVerify,
      status: 'published',
      declared_allergens: oatVerify.label_allergens ?? [],
    };
    const [afterOut] = fixtureEvaluatorStub.evaluateFamily(verifiedOat, [
      makeProfile('p-stale', [staleCase.rule!], undefined, ['peanut']),
    ]);
    expect(afterOut.level).toBe('RED');
  });

  test('release environment blocks unapproved/demo rules and separates 0 from missing', () => {
    const releaseEval = createEvaluator({ environment: 'release', rulesRelease: 'kb-rel-1' });
    const oat = productById('oat-original');
    const [blocked] = releaseEval.evaluateFamily(oat, [
      makeProfile('p-rel', ['sodium-demo-portion'], { amount: '50', unit: 'g' }),
    ]);
    expect(blocked.is_fixture_preview).toBe(false);
    expect(blocked.level).toBe('INSUFFICIENT_DATA');
    expect(blocked.findings).toHaveLength(0);
    expect(blocked.missing).toContain('unapproved_rule:sodium-demo-portion');

    // Zero sodium is a valid 0, distinct from missing (null).
    const zeroNa: CatalogProductRecord = { ...oat, nutrients: { ...oat.nutrients, sodium_mg: '0' } };
    const [zeroOut] = fixtureEvaluatorStub.evaluateFamily(zeroNa, [
      makeProfile('p-zero', ['sodium-demo-portion'], { amount: '30', unit: 'g' }),
    ]);
    expect(zeroOut.level).toBe('GREEN');
    expect(zeroOut.findings?.[0]?.value).toBe('0');

    // Verified allergen remains RED even if portion is reduced to 1 g.
    const [reducedPortion] = fixtureEvaluatorStub.evaluateFamily(oat, [
      makeProfile('p-allergy-small', ['declared-peanut', 'sodium-demo-portion'], { amount: '1', unit: 'g' }, ['peanut']),
    ]);
    expect(reducedPortion.level).toBe('RED');
  });

  test('personal targets: per_kg_day, clinical context guards, and target conflicts', () => {
    const oat = productById('oat-original');
    const proteinTarget = {
      id: 'ckd-protein-limit',
      metric: 'protein_g' as const,
      unit: 'g',
      basis: 'per_kg_day' as const,
      operator: '>' as const,
      threshold: '0.8',
      level: 'RED' as const,
      requires_context: ['weight_kg' as const, 'ckd_stage' as const],
    };

    // Missing weight_kg & ckd_stage must return INSUFFICIENT_DATA, never population fallback.
    const missingCtxProfile: FamilyProfileSnapshot = {
      ...makeProfile('p-ctx-miss', [], { amount: '30', unit: 'g' }),
      personal_targets: [proteinTarget],
    };
    const [missCtx] = fixtureEvaluatorStub.evaluateFamily(oat, [missingCtxProfile]);
    expect(missCtx.level).toBe('INSUFFICIENT_DATA');
    expect(missCtx.missing).toEqual(expect.arrayContaining(['context_weight_kg', 'context_ckd_stage']));

    // With weight_kg=60 (limit 48 g/day), consumed=46 g + portion 2.55 g = 48.55 g -> RED.
    const readyProfile: FamilyProfileSnapshot = {
      ...missingCtxProfile,
      id: 'p-ctx-ready',
      clinical_context: { weight_kg: '60', ckd_stage: 'G3b', age_years: 55, pregnancy: false },
    };
    const [exceeded] = fixtureEvaluatorStub.evaluateFamily(oat, [readyProfile], {
      dailyOverrides: { 'p-ctx-ready': { amount: '46', unit: 'g', includes_current_portion: false } },
    });
    expect(exceeded.level).toBe('RED');
    expect(exceeded.findings?.[0]?.threshold).toBe('48');

    // Conflicting targets: same boundary with different levels -> conflicting_personal_targets.
    const conflictProfile: FamilyProfileSnapshot = {
      ...makeProfile('p-target-conflict', [], { amount: '30', unit: 'g' }),
      personal_targets: [
        { id: 'na-1', metric: 'sodium_mg', unit: 'mg', basis: 'per_serving', operator: '>', threshold: '150', level: 'RED' },
        { id: 'na-2', metric: 'sodium_mg', unit: 'mg', basis: 'per_serving', operator: '>', threshold: '150', level: 'YELLOW' },
      ],
    };
    const [conflictOut] = fixtureEvaluatorStub.evaluateFamily(oat, [conflictProfile]);
    expect(conflictOut.level).toBe('INSUFFICIENT_DATA');
    expect(conflictOut.missing).toContain('conflicting_personal_targets');

    // Complementary tiers (YELLOW between 120..150 + RED > 150) are allowed, and condition_ids covered by personal_targets do not emit condition_rule_unavailable.
    const tieredProfile: FamilyProfileSnapshot = {
      ...makeProfile('p-tiered', [], { amount: '30', unit: 'g' }),
      condition_ids: ['hypertension', 'ckd'],
      clinical_context: { weight_kg: '60', ckd_stage: 'G3b' },
      daily_confirmations: [
        {
          entry_id: 'd-prot',
          profile_id: 'p-tiered',
          local_date: '2026-12-15',
          timezone: '+07:00',
          confirmed_at: '2026-12-15T06:00:00Z',
          metric: 'protein_g',
          amount: '40',
          unit: 'g',
          scope: 'day',
        },
      ],
      personal_targets: [
        { id: 'na-yellow', metric: 'sodium_mg', unit: 'mg', basis: 'per_serving', operator: 'between', min_inclusive: '120', max_inclusive: '150', level: 'YELLOW' },
        { id: 'na-red', metric: 'sodium_mg', unit: 'mg', basis: 'per_serving', operator: '>', threshold: '150', level: 'RED' },
        { id: 'prot-range', metric: 'protein_g', unit: 'g', basis: 'per_kg_day', operator: 'between', min_inclusive: '0.6', max_inclusive: '0.8', level: 'YELLOW' },
      ],
    };
    const [tieredOut] = fixtureEvaluatorStub.evaluateFamily(oat, [tieredProfile], {
      dailyOverrides: { 'p-tiered': { amount: '500', unit: 'mg', includes_current_portion: false } },
    });
    expect(tieredOut.level).toBe('YELLOW');
    expect(tieredOut.missing).not.toContain('conflicting_personal_targets');
    expect(tieredOut.missing).not.toContain('condition_rule_unavailable:hypertension');
    expect(tieredOut.missing).not.toContain('condition_rule_unavailable:ckd');
    expect(tieredOut.findings?.find((f) => f.rule_id === 'prot-range')?.threshold).toBe('36..48');
  });
});
