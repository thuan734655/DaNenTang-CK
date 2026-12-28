jest.mock('react-native', () => ({
  Platform: {
    OS: 'ios',
    select: (obj: Record<string, unknown>) => obj.ios ?? obj.default ?? {},
  },
}));

import { CatalogLookupResponse, CatalogProductRecord, FamilyProfileSnapshot } from '../../../app/contracts';
import { fixtureEvaluatorStub } from '../../../domain';
import demoCatalogJson from '../../../fixtures/demoCatalog.json';
import evaluationJson from '../../../fixtures/demoEvaluation.json';
import { resolveCatalogBadgeToken } from '../../../ui/formatters';
import { CATALOG_STATUS_TOKENS } from '../../../ui/theme';
import { FixtureCatalogAdapter } from '../../scan/fixtureCatalog';
import { planLabelCapture } from '../capturePlanner';
import {
  extractAllergensFromLines,
  extractNutrientCandidates,
  normalizeIngredientsAndAdditives,
  parseLabelBasis,
} from '../labelNormalizer';
import { runOcrPipeline } from '../ocrPipeline';
import { OcrCaptureInput, OcrEngineAdapter, OcrRawRegionPrediction, OcrRunResult } from '../ocrTypes';
import { reconcileLabelEvidence } from '../reconciliation';

const HOUSEHOLD = evaluationJson.households[0].profiles.map((p, idx) => ({
  ...p,
  local_version: idx + 1,
  source: 'fixture' as const,
}));

const DEMO_PRODUCTS = demoCatalogJson.products as CatalogProductRecord[];

async function makeOcrRun(
  adapter: OcrEngineAdapter,
  overrides: Partial<OcrCaptureInput>,
): Promise<OcrRunResult> {
  return runOcrPipeline(adapter, {
    scan_id: overrides.scan_id ?? 'scan-default',
    image_id: overrides.image_id ?? 'img-01',
    image_uri: overrides.image_uri ?? 'memory://img-01.png',
    width: 1080,
    height: 760,
    orientation: 'landscape',
    requested_regions: overrides.requested_regions ?? ['nutrition'],
    label_revision: overrides.label_revision ?? 1,
    evidence_version: overrides.evidence_version ?? 1,
    product_id_hint: overrides.product_id_hint,
  });
}

function stubAdapter(preds: OcrRawRegionPrediction[]): OcrEngineAdapter {
  return {
    modelVersion: 'test-onnx-v1',
    async detectAndRecognize() {
      return preds;
    },
  };
}

describe('SCAN-04 — Label Normalization, Targeted Capture, and Reconciliation (FR-07..14)', () => {
  const catalogAdapter = new FixtureCatalogAdapter();

  test('TC-03: repairs "4O0 mg" -> "400 mg" ONLY from matching SKU & revision, preserves raw_text, rejects wrong SKU/scan_id', async () => {
    const lookup = await catalogAdapter.lookupByGtin14('02000000000015', 'VN'); // oat-original (sodium=400, rev=1)
    expect(lookup.product?.id).toBe('oat-original');

    // 1. OCR misread "4O0 mg" on oat-original rev #1 (with oat-cocoa 420mg & oat-draft 40mg in reference catalog)
    const suspectAdapter = stubAdapter([
      {
        region: 'nutrition',
        bbox: [75, 439, 1005, 700],
        lines: [
          { text: 'Theo 100 g', confidence: 0.96, bbox: [90, 460, 400, 500] },
          { text: 'Natri: 4O0 mg', confidence: 0.91, bbox: [90, 520, 450, 560] },
        ],
        confidence: 0.93,
        glareRatio: 0.04,
        blurVariance: 2400,
      },
    ]);
    const runValid = await makeOcrRun(suspectAdapter, {
      scan_id: 'scan-tc03',
      image_id: 'img-4O0',
      label_revision: 1,
      requested_regions: ['nutrition'],
    });

    const rec = reconcileLabelEvidence({
      scan_id: 'scan-tc03',
      lookup,
      ocrRuns: [runValid],
      catalogReferenceProducts: DEMO_PRODUCTS,
    });

    const na = rec.fields.sodium_mg;
    expect(na.status).toBe('reconciled');
    expect(na.value).toBe('400');
    expect(na.unit).toBe('mg');
    expect(na.raw_text).toBe('Natri: 4O0 mg');
    expect(na.repair).toMatchObject({
      raw_text: 'Natri: 4O0 mg',
      raw_token: '4o0',
      repaired_value: '400',
      source_type: 'catalog',
      source_product_id: 'oat-original',
      source_revision: 1,
      source_field: 'sodium_mg',
    });

    // 2. Mismatched revision MUST block repair (keep raw_text, value=null, status='needs_verification')
    const runWrongRev = await makeOcrRun(suspectAdapter, {
      scan_id: 'scan-tc03',
      image_id: 'img-wrong-rev',
      label_revision: 2,
      requested_regions: ['nutrition'],
    });
    const recWrongRev = reconcileLabelEvidence({
      scan_id: 'scan-tc03',
      lookup,
      ocrRuns: [runWrongRev],
      catalogReferenceProducts: DEMO_PRODUCTS,
    });
    expect(recWrongRev.fields.sodium_mg.status).toBe('needs_verification');
    expect(recWrongRev.fields.sodium_mg.value).toBeNull();
    expect(recWrongRev.fields.sodium_mg.raw_text).toBe('Natri: 4O0 mg');

    // 3. Draft catalog record MUST NOT repair OCR
    const draftProduct = DEMO_PRODUCTS.find((p) => p.id === 'oat-draft')!;
    const draftLookup: CatalogLookupResponse = {
      ...lookup,
      product: { ...draftProduct, nutrients: { ...draftProduct.nutrients, sodium_mg: '400' } },
    };
    const recDraft = reconcileLabelEvidence({
      scan_id: 'scan-tc03',
      lookup: draftLookup,
      ocrRuns: [runValid],
    });
    expect(recDraft.fields.sodium_mg.status).toBe('needs_verification');
    expect(recDraft.fields.sodium_mg.value).toBeNull();

    // 4. Reject capture belonging to another SKU (`rice-partial` ingredients) AND capture from another scan_id
    const otherSkuRun = await makeOcrRun(
      stubAdapter([
        {
          region: 'ingredients',
          bbox: [75, 200, 1005, 306],
          lines: [
            { text: 'THANH PHAN', confidence: 0.98, bbox: [80, 210, 400, 240] },
            { text: 'Gạo, rong biển, dầu thực vật.', confidence: 0.97, bbox: [80, 250, 800, 290] },
          ],
          confidence: 0.97,
          glareRatio: 0.05,
          blurVariance: 3000,
        },
        {
          region: 'nutrition',
          bbox: [75, 439, 1005, 700],
          lines: [
            { text: 'Theo 100 g', confidence: 0.97, bbox: [80, 460, 400, 500] },
            { text: 'Natri: 200 mg', confidence: 0.96, bbox: [80, 520, 450, 560] },
          ],
          confidence: 0.96,
          glareRatio: 0.05,
          blurVariance: 2500,
        },
      ]),
      {
        scan_id: 'scan-tc03',
        image_id: 'img-other-pkg',
        requested_regions: ['ingredients', 'nutrition'],
      },
    );
    const otherScanRun = await makeOcrRun(suspectAdapter, {
      scan_id: 'scan-other-turn',
      image_id: 'img-stale-turn',
    });

    const recRejected = reconcileLabelEvidence({
      scan_id: 'scan-tc03',
      lookup,
      ocrRuns: [otherSkuRun, otherScanRun],
      catalogReferenceProducts: DEMO_PRODUCTS,
    });
    expect(recRejected.accepted_image_ids).toEqual([]);
    expect(recRejected.rejected_captures).toHaveLength(2);
    expect(recRejected.rejected_captures.map((r) => r.reason_code)).toEqual([
      'SKU_IDENTITY_MISMATCH',
      'SCAN_ID_MISMATCH',
    ]);
    expect(recRejected.rejected_captures.every((r) => r.split_turn_required)).toBe(true);
    // Oat-original sodium remains catalog 400 mg (was NOT overwritten by rice-partial's 200 mg)
    expect(recRejected.fields.sodium_mg.value).toBe('400');
  });

  test('TC-04 & TC-05: oat-verify clean triggers new-label peanut RED (survives portion drop); glare keeps INSUFFICIENT_DATA on allergen while keeping sodium GREEN', async () => {
    const lookup = await catalogAdapter.lookupByGtin14('02000000000046', 'VN'); // oat-verify (`needs_verification`, sodium=390)
    expect(lookup.status).toBe('needs_verification');

    const initialPlan = planLabelCapture({ lookup, profiles: HOUSEHOLD });
    expect(initialPlan.needs_ocr).toBe(true);
    expect(initialPlan.required_regions).toContain('allergens');

    // TC-05: glaring allergen + clear nutrition (folded PP-OCRv4 output)
    const glareRun = await makeOcrRun(
      stubAdapter([
        {
          region: 'allergens',
          bbox: [75, 328, 1005, 416],
          lines: [],
          confidence: 0,
          glareRatio: 0.92,
          blurVariance: 0,
          visibilityHint: 'glare',
        },
        {
          region: 'nutrition',
          bbox: [75, 439, 1005, 700],
          lines: [
            { text: 'Theo 100 g', confidence: 0.98, bbox: [80, 460, 400, 500] },
            { text: 'Natri: 390 mg', confidence: 0.97, bbox: [80, 520, 450, 560] },
            { text: 'Carbohydrate: 59 g', confidence: 0.98, bbox: [80, 570, 520, 610] },
            { text: 'Chất đạm: 8 g', confidence: 0.98, bbox: [80, 620, 450, 660] },
          ],
          confidence: 0.97,
          glareRatio: 0.05,
          blurVariance: 2300,
        },
      ]),
      { scan_id: 'scan-tc05', image_id: 'oat-verify-glare', requested_regions: ['allergens', 'nutrition'] },
    );

    const recGlare = reconcileLabelEvidence({
      scan_id: 'scan-tc05',
      lookup,
      ocrRuns: [glareRun],
    });
    expect(recGlare.allergen_status).toBe('missing');
    expect(recGlare.allergen_region_state).toBe('glare_retake_required');
    expect(recGlare.fields.sodium_mg.value).toBe('390');
    expect(recGlare.fields.sodium_mg.status).toBe('verified_label');

    const planAfterGlare = planLabelCapture({
      lookup,
      profiles: HOUSEHOLD,
      reconciled: recGlare,
    });
    expect(planAfterGlare.needs_ocr).toBe(true);
    expect(planAfterGlare.required_regions).toEqual(['allergens']);

    const evalGlare = fixtureEvaluatorStub.evaluateFamily(null, HOUSEHOLD, {
      reconciled: recGlare,
    });
    const childGlare = evalGlare.find((o) => o.profile_id === 'fixture-child')!;
    const sodiumGlare = evalGlare.find((o) => o.profile_id === 'fixture-sodium')!;
    expect(childGlare.level).toBe('INSUFFICIENT_DATA');
    expect(sodiumGlare.level).toBe('GREEN'); // 390 * 30 / 100 = 117 mg <= 150 mg

    // TC-04: clean allergen photo detects peanut (new label vs old record -> RED even at 5 g portion)
    const cleanRun = await makeOcrRun(
      stubAdapter([
        {
          region: 'allergens',
          bbox: [75, 328, 1005, 416],
          lines: [{ text: 'Co the chura dau phong.', confidence: 0.99, bbox: [80, 340, 600, 390] }],
          confidence: 0.99,
          glareRatio: 0.12,
          blurVariance: 2900,
        },
      ]),
      {
        scan_id: 'scan-tc04',
        image_id: 'oat-verify-clean-alg',
        requested_regions: ['allergens'],
      },
    );

    const recClean = reconcileLabelEvidence({
      scan_id: 'scan-tc04',
      lookup,
      ocrRuns: [cleanRun],
    });
    expect(recClean.new_label_detected).toBe(true);
    expect(recClean.allergen_status).toBe('verified_label');
    expect(recClean.declared_allergens).toEqual([
      { id: 'peanut', type: 'may_contain', text: 'Có thể chứa đậu phộng.' },
    ]);
    expect(recClean.fields.allergen_declaration.conflict?.kind).toBe('allergen_added');

    const evalReducedPortion = fixtureEvaluatorStub.evaluateFamily(null, HOUSEHOLD, {
      reconciled: recClean,
      portionOverrides: { 'fixture-child': { amount: '5', unit: 'g' } },
    });
    const childClean = evalReducedPortion.find((o) => o.profile_id === 'fixture-child')!;
    expect(childClean.level).toBe('RED');
    expect(childClean.evidence_refs[0]).toContain('ocr:scan-tc04/oat-verify-clean-alg/allergens');
  });

  test('TC-20: rice-partial missing sodium prompts ONLY nutrition region, keeps peanut RED, and updates 30 g sodium to 60 mg GREEN', async () => {
    const lookup = await catalogAdapter.lookupByGtin14('02000000000022', 'VN'); // rice-partial
    expect(lookup.missing_fields).toEqual(['sodium_mg']);

    // Step 1: initial planner asks ONLY nutrition (allergen already verified from catalog)
    const planBefore = planLabelCapture({ lookup, profiles: HOUSEHOLD });
    expect(planBefore.needs_ocr).toBe(true);
    expect(planBefore.required_regions).toEqual(['nutrition']);

    // Initial evaluation: peanut RED + sodium INSUFFICIENT_DATA
    const evalBefore = fixtureEvaluatorStub.evaluateFamily(lookup.product, HOUSEHOLD);
    expect(evalBefore.find((o) => o.profile_id === 'fixture-child')!.level).toBe('RED');
    const naBefore = evalBefore.find((o) => o.profile_id === 'fixture-sodium')!;
    expect(naBefore.level).toBe('INSUFFICIENT_DATA');
    expect(naBefore.missing).toContain('sodium_mg');

    // Step 2: capture ONLY nutrition (200 mg / 100 g)
    const patchRun = await makeOcrRun(
      stubAdapter([
        {
          region: 'nutrition',
          bbox: [75, 439, 1005, 700],
          lines: [
            { text: 'GIA TRI DINH DUONG', confidence: 0.99, bbox: [80, 445, 500, 480] },
            { text: 'Theo 100 g', confidence: 0.98, bbox: [80, 490, 350, 520] },
            { text: 'Natri: 200 mg', confidence: 0.98, bbox: [80, 540, 450, 580] },
          ],
          confidence: 0.98,
          glareRatio: 0.06,
          blurVariance: 2560,
        },
      ]),
      {
        scan_id: 'scan-tc20',
        image_id: 'rice-nutrition-patch',
        requested_regions: ['nutrition'],
        product_id_hint: 'rice-partial',
      },
    );

    const recPatched = reconcileLabelEvidence({
      scan_id: 'scan-tc20',
      lookup,
      ocrRuns: [patchRun],
    });
    expect(recPatched.fields.sodium_mg.value).toBe('200');
    expect(recPatched.fields.sodium_mg.status).toBe('verified_label');
    expect(recPatched.declared_allergens[0].id).toBe('peanut');

    const planAfter = planLabelCapture({
      lookup,
      profiles: HOUSEHOLD,
      reconciled: recPatched,
    });
    expect(planAfter.needs_ocr).toBe(false);
    expect(planAfter.required_regions).toEqual([]);

    const evalAfter = fixtureEvaluatorStub.evaluateFamily(null, HOUSEHOLD, {
      reconciled: recPatched,
    });
    expect(evalAfter.find((o) => o.profile_id === 'fixture-child')!.level).toBe('RED');
    const naAfter = evalAfter.find((o) => o.profile_id === 'fixture-sodium')!;
    expect(naAfter.level).toBe('GREEN');
    expect(naAfter.summary).toContain('60 mg');
  });

  test('TC-07 / FR-09: missing GI or personal sodium limit never requests label photography', async () => {
    const lookup = await catalogAdapter.lookupByGtin14('02000000000015', 'VN'); // oat-original complete
    const profilesWithMissingTarget = [
      ...HOUSEHOLD,
      {
        id: 'profile-no-limit',
        display_name: 'Hồ sơ chưa đặt ngưỡng',
        rules: ['sodium-no-target'],
        portion: { amount: '30', unit: 'g' },
        local_version: 1,
        source: 'fixture' as const,
      },
    ];

    const plan = planLabelCapture({ lookup, profiles: profilesWithMissingTarget });
    expect(plan.needs_ocr).toBe(false);
    expect(plan.required_regions).toEqual([]);
    expect(plan.non_label_missing.map((m) => m.code)).toEqual(
      expect.arrayContaining(['missing_gi', 'missing_personal_target']),
    );

    const outcomes = fixtureEvaluatorStub.evaluateFamily(lookup.product, profilesWithMissingTarget);
    const noTargetOutcome = outcomes.find((o) => o.profile_id === 'profile-no-limit')!;
    expect(noTargetOutcome.level).toBe('INSUFFICIENT_DATA');
    expect(noTargetOutcome.missing).toContain('personal_sodium_target');
    expect(noTargetOutcome.summary).toContain('120 mg');
  });

  test('FR-10, FR-14 & medical guardrails: real Lotte Xylitol OCR lines, salt!=sodium, do_not_infer allergens, E/INS codes', () => {
    // 1. Real Lotte Xylitol bottle OCR capture lines
    const bottleLines = [
      'THONG TIN DINH DUONG',
      'dinh duong Thanh phan Trong 100g',
      'Nang lugng 360,2 kical',
      'Carbohydrat 86,5 9',
      'Duong tongso 0.0 9.',
      'Chit bdo 1,4 g',
      'Nati 11,6 mg',
      'Muoi 0,03 g',
    ].map((text, idx) => ({
      text,
      confidence: 0.9,
      bbox: [10, idx * 30, 300, idx * 30 + 24] as [number, number, number, number],
    }));

    const basis = parseLabelBasis(bottleLines.map((l) => l.text));
    expect(basis).toEqual({ amount: '100', unit: 'g', kind: 'per_100g' });

    const cands = extractNutrientCandidates(bottleLines, basis);
    const byKey = Object.fromEntries(cands.map((c) => [c.field_key, c]));

    expect(byKey.sodium_mg).toMatchObject({ value: '11.6', unit: 'mg', status: 'verified_label' });
    expect(byKey.fat_g).toMatchObject({ value: '1.4', unit: 'g', status: 'verified_label' });
    expect(byKey.salt_g).toMatchObject({ value: '0.03', unit: 'g' }); // never equated to sodium_mg
    // Ambiguous units ("kical", "9", "9.") stay needs_verification and NEVER forge verified units
    expect(byKey.energy_kcal).toMatchObject({ value: '360.2', unit: null, status: 'needs_verification' });
    expect(byKey.carbohydrate_g).toMatchObject({ value: '86.5', unit: null, status: 'needs_verification' });
    expect(byKey.total_sugars_g).toMatchObject({ value: '0.0', unit: null, status: 'needs_verification' });

    // 2. Allergen do_not_infer guardrail
    const ambiguous = extractAllergensFromLines(
      ['Thành phần: Bột kem thực vật, hương phô mai, chiết xuất hải sản.'],
      'ingredients',
    );
    expect(ambiguous.declarations).toEqual([]);
    expect(ambiguous.status).toBe('needs_verification');
    expect(ambiguous.ambiguous_terms.map((a) => a.term)).toEqual(
      expect.arrayContaining(['bột kem thực vật', 'hương phô mai', 'hải sản']),
    );

    // 3. E/INS additive normalization
    const ingNorm = normalizeIngredientsAndAdditives(
      'Thành phần: Bột nấm, chất điều vị (INS 621), chất làm bóng (INS 903), màu (E102), phụ gia (INS 9999).',
    );
    const addByCode = Object.fromEntries(ingNorm.additives.map((a) => [a.code, a]));
    expect(addByCode['INS 621'].status).toBe('verified_label');
    expect(addByCode['INS 621'].canonical_name).toContain('Mononatri L-glutamat');
    expect(addByCode['INS 903'].canonical_name).toBe('Sáp Carnauba');
    expect(addByCode['INS 102'].canonical_name).toBe('Tartrazin');
    expect(addByCode['INS 9999']).toMatchObject({ canonical_name: null, status: 'needs_verification' });
  });

  test('Verified VN published SKUs (Fami) do not request OCR or turn amber for unlisted VN electrolytes', async () => {
    const famiLookup: CatalogLookupResponse = {
      status: 'found',
      market: 'VN',
      gtin14: '08934614015025',
      label_version: 1,
      product: {
        id: 'VN-8934614015025',
        gtin13: '8934614015025',
        gtin14: '08934614015025',
        name: 'Sữa đậu nành Fami Nguyên Chất',
        brand: 'Fami',
        variant: 'Có đường, hộp giấy 200 mL',
        pack: '200 mL',
        market: 'VN',
        status: 'published',
        revision: 1,
        provenance: 'verified-vn',
        measure_basis: { amount: '100', unit: 'mL', display: '100 mL' },
        ingredients: 'Nước, dịch đậu nành hạt (44%), đường (8,5%), muối',
        declared_allergens: [{ id: 'soy', type: 'contains', text: 'Có chứa đậu nành' }],
        nutrients: {
          energy_kcal: '59',
          protein_g: '2.2',
          fat_g: '1.3',
          carbohydrate_g: '9.4',
          total_sugars_g: '9.3',
          sodium_mg: '25',
          potassium_mg: null,
          phosphorus_mg: null,
          saturated_fat_g: null,
        },
      },
      candidates: [],
      missing_fields: ['potassium_mg', 'phosphorus_mg', 'saturated_fat_g'],
      evidence: [],
      etag: 'W/"fami-v1"',
      verify_until: '2026-12-31T00:00:00Z',
      source_mode: 'api',
    };

    const householdWithCkd: FamilyProfileSnapshot[] = [
      ...HOUSEHOLD,
      {
        id: 'ckd-member',
        display_name: 'Chú Tư',
        condition_ids: ['ckd'],
        rules: ['ckd-potassium'],
        portion: { amount: '200', unit: 'mL' },
        local_version: 1,
        source: 'sqlite',
      },
    ];

    const plan = planLabelCapture({ lookup: famiLookup, profiles: householdWithCkd });
    expect(plan.needs_ocr).toBe(false);
    expect(plan.required_regions).toEqual([]);
    const electrolyteNote = plan.non_label_missing.find(
      (m) => m.code === 'missing_unlisted_electrolytes',
    );
    expect(electrolyteNote?.label_vi).toBe(
      'Nhà sản xuất không công bố Kali/Phốt pho trên bao bì',
    );
    expect(electrolyteNote?.affected_profiles).toEqual(['Chú Tư']);

    expect(resolveCatalogBadgeToken(famiLookup, plan.needs_ocr)).toEqual(
      CATALOG_STATUS_TOKENS.found,
    );
    expect(resolveCatalogBadgeToken(famiLookup)).toEqual(CATALOG_STATUS_TOKENS.found);

    // Core missing sodium on rice-partial still keeps needs_ocr=true and amber badge
    const riceLookup = await catalogAdapter.lookupByGtin14('02000000000022', 'VN');
    const ricePlan = planLabelCapture({ lookup: riceLookup, profiles: HOUSEHOLD });
    expect(ricePlan.needs_ocr).toBe(true);
    expect(resolveCatalogBadgeToken(riceLookup, ricePlan.needs_ocr).label).toBe(
      'Thiếu chỉ số trên nhãn',
    );
  });
});
