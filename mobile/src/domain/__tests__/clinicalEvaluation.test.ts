import { CatalogProductRecord, FamilyProfileSnapshot } from '../../app/contracts';
import { planLabelCapture } from '../../features/ocr/capturePlanner';
import { reconcileLabelEvidence } from '../../features/ocr/reconciliation';
import { evaluateSingleProfile } from '../index';

function buildProduct(overrides: Partial<CatalogProductRecord> = {}): CatalogProductRecord {
  return {
    id: 'test-prod-1',
    status: 'published',
    revision: 1,
    name: 'Sản phẩm kiểm thử',
    brand: 'TestBrand',
    variant: 'v1',
    pack: '100 g',
    market: 'VN',
    gtin13: '8930000000011',
    gtin14: '08930000000011',
    ingredients: 'Gạo, đường tinh luyện, dầu thực vật.',
    declared_allergens: [],
    measure_basis: { amount: '100', unit: 'g' },
    nutrients: {
      sodium_mg: '120',
      carbohydrate_g: '40',
      total_sugars_g: '6',
      protein_g: '5',
      potassium_mg: '100',
    },
    portion: { amount: '50', unit: 'g' },
    provenance: 'verified-vn',
    ...overrides,
  };
}

function buildProfile(overrides: Partial<FamilyProfileSnapshot> = {}): FamilyProfileSnapshot {
  return {
    id: 'prof-test-1',
    display_name: 'Bố Hùng',
    rules: [],
    local_version: 1,
    source: 'sqlite',
    ...overrides,
  };
}

describe('Phase 2 clinical evaluator upgrades', () => {
  test('Gout scans ingredients for alcohol, HFCS, and high-purine triggers cleanly', () => {
    const confirmedGout = buildProfile({
      condition_ids: ['gout'],
      clinical_context: { gout_status: 'confirmed_gout' },
      rules: ['gout-purine'],
    });
    const hyperuricemiaOnly = buildProfile({
      condition_ids: ['gout'],
      clinical_context: { gout_status: 'asymptomatic_hyperuricemia' },
      rules: ['gout-purine'],
    });

    const beerProduct = buildProduct({ ingredients: 'Nước, đại mạch, hoa bia, bia ủ lên men.' });
    const resConfirmed = evaluateSingleProfile(beerProduct, confirmedGout);
    expect(resConfirmed.level).toBe('RED');
    expect(resConfirmed.findings?.some((f) => f.metric === 'gout_alcohol')).toBe(true);
    expect(resConfirmed.missing).toContain('gout_purine_amount');

    const resAsymptomatic = evaluateSingleProfile(beerProduct, hyperuricemiaOnly);
    expect(resAsymptomatic.level).toBe('YELLOW');

    const hfcsSoda = buildProduct({ ingredients: 'Nước có gas, siro bắp giàu fructose, hương cam.' });
    const resHfcs = evaluateSingleProfile(hfcsSoda, confirmedGout);
    expect(resHfcs.level).toBe('YELLOW');
    expect(resHfcs.findings?.some((f) => f.metric === 'gout_hfcs')).toBe(true);

    const anchovySauce = buildProduct({ ingredients: 'Cá cơm tươi, muối biển, nước.' });
    const resFish = evaluateSingleProfile(anchovySauce, confirmedGout);
    expect(resFish.level).toBe('YELLOW');
    expect(resFish.findings?.some((f) => f.metric === 'gout_purine_ingredient')).toBe(true);

    const cleanOat = buildProduct({ ingredients: 'Yến mạch nguyên cám, nước tinh khiết.' });
    const resClean = evaluateSingleProfile(cleanOat, confirmedGout);
    expect(resClean.level).toBe('INSUFFICIENT_DATA');
    expect(resClean.summary).toContain('Chưa thấy cồn, siro HFCS');
  });

  test('CKD detects KCl salt substitutes (RED) and phosphate additives (YELLOW/RED)', () => {
    const ckdDefault = buildProfile({
      condition_ids: ['ckd'],
      rules: ['ckd-potassium'],
    });
    const ckdPhosStrict = buildProfile({
      condition_ids: ['ckd'],
      clinical_context: { ckd_phosphorus_restricted: true },
      rules: ['ckd-potassium'],
    });

    const kclSnack = buildProduct({
      ingredients: 'Khoai tây, muối ăn, potassium chloride (E508), hương tự nhiên.',
    });
    const resKcl = evaluateSingleProfile(kclSnack, ckdDefault);
    expect(resKcl.level).toBe('RED');
    expect(resKcl.findings?.some((f) => f.metric === 'ckd_potassium_additive')).toBe(true);

    const phosDrink = buildProduct({
      ingredients: 'Nước, đường, chất ổn định (INS 450, sodium triphosphate).',
    });
    const resPhosDefault = evaluateSingleProfile(phosDrink, ckdDefault);
    expect(resPhosDefault.level).toBe('YELLOW');
    expect(resPhosDefault.findings?.some((f) => f.metric === 'ckd_phosphate_additive')).toBe(true);

    const resPhosStrict = evaluateSingleProfile(phosDrink, ckdPhosStrict);
    expect(resPhosStrict.level).toBe('RED');
  });

  test('Hypertension warns on licorice (glycyrrhizin) ingredients', () => {
    const htnProfile = buildProfile({
      condition_ids: ['hypertension'],
      rules: ['sodium-no-target'],
    });
    const teaWithLicorice = buildProduct({
      ingredients: 'Trà xanh, chiết xuất cam thảo, nước.',
    });
    const res = evaluateSingleProfile(teaWithLicorice, htnProfile);
    expect(res.level).toBe('YELLOW');
    expect(res.findings?.some((f) => f.metric === 'hypertension_licorice')).toBe(true);
  });

  test('Diabetes sugar-watch reports carbs/sugars without forcing INSUFFICIENT_DATA when GI is absent', () => {
    const diabetesProfile = buildProfile({
      condition_ids: ['diabetes'],
      rules: ['sugar-watch'],
      personal_targets: [
        {
          id: 'ref-sugar-serving-10',
          metric: 'total_sugars_g',
          unit: 'g',
          basis: 'per_serving',
          operator: '>',
          threshold: '10',
          level: 'YELLOW',
          label_vi: 'Cảnh báo đường tổng (> 10 g/khẩu phần)',
          origin: 'reference_applied',
        },
      ],
    });

    // 50 g serving from 100 g product: sugar = 6 * 0.5 = 3 g (< 10 g) -> GREEN even without GI!
    const lowSugarProduct = buildProduct({ glycemic_index: null, available_carbohydrate_g: null });
    const resLow = evaluateSingleProfile(lowSugarProduct, diabetesProfile);
    expect(resLow.level).toBe('GREEN');
    expect(resLow.missing).not.toContain('gi_verified');
    expect(resLow.findings?.some((f) => f.metric === 'total_sugars' && f.value === '3')).toBe(true);

    // 100 g serving with 30 g sugar/100g -> 30 g (> 10 g) -> YELLOW
    const highSugarProduct = buildProduct({
      nutrients: { carbohydrate_g: '45', total_sugars_g: '30', sodium_mg: '10' },
      portion: { amount: '100', unit: 'g' },
    });
    const resHigh = evaluateSingleProfile(highSugarProduct, diabetesProfile);
    expect(resHigh.level).toBe('YELLOW');
  });

  test('Allergen matcher handles 28 groups, tree_nut parent/child aliases, and custom_allergens', () => {
    const treeNutProfile = buildProfile({
      allergen_ids: ['tree_nut'],
      rules: ['declared-tree_nut'],
    });
    const almondProduct = buildProduct({
      declared_allergens: [{ id: 'almond', type: 'contains', text: 'Có chứa hạnh nhân.' }],
    });
    const resTreeNut = evaluateSingleProfile(almondProduct, treeNutProfile);
    expect(resTreeNut.level).toBe('RED');

    const customProfile = buildProfile({
      custom_allergens: ['nhộng tằm'],
      rules: [],
    });
    const customProduct = buildProduct({
      ingredients: 'Gạo nếp, nhộng tằm sấy giòn, gia vị.',
    });
    const resCustom = evaluateSingleProfile(customProduct, customProfile);
    expect(resCustom.level).toBe('RED');
    expect(resCustom.findings?.some((f) => f.metric === 'custom_allergen:nhộng tằm')).toBe(true);
    expect(resCustom.summary).toContain('nhộng tằm');
  });

  test('WHO 2000 mg/day personal target populates daily_projection and consumer-friendly notes', () => {
    const whoSodiumProfile = buildProfile({
      condition_ids: ['hypertension'],
      rules: [],
      personal_targets: [
        {
          id: 'ref-sodium-who-2000',
          metric: 'sodium_mg',
          unit: 'mg',
          basis: 'per_day',
          operator: '>',
          threshold: '2000',
          level: 'RED',
          source_id: 'WHO-SODIUM-2026',
          label_vi: 'Giới hạn Natri trong ngày (WHO < 2.000 mg)',
          origin: 'reference_applied',
        },
      ],
    });
    const product = buildProduct({ nutrients: { sodium_mg: '800' }, portion: { amount: '50', unit: 'g' } });

    const beforeDaily = evaluateSingleProfile(product, whoSodiumProfile);
    expect(beforeDaily.level).toBe('INSUFFICIENT_DATA');
    expect(beforeDaily.daily_projection?.daily_limit).toBe('2000');
    expect(beforeDaily.daily_projection?.portion_contribution).toBe('400');
    expect(beforeDaily.summary).not.toContain('ref-sodium-who-2000');

    const withDaily = evaluateSingleProfile(product, whoSodiumProfile, {
      dailyOverrides: { [whoSodiumProfile.id]: { amount: '1200', unit: 'mg', includes_current_portion: false } },
    });
    expect(withDaily.level).toBe('GREEN');
    expect(withDaily.daily_projection?.projected_if_consumed).toBe('1600');
  });

  test('openfoodfacts-live community fallback triggers matched allergen RED, provisional nutrition eval, and skips redundant nutrition capture', () => {
    const offProduct = buildProduct({
      id: 'off-8934563138165',
      status: 'needs_verification',
      provenance: 'openfoodfacts-live',
      ingredients: 'Wheat flour, palm oil, shrimp powder; Phụ gia ghi nhận: E451, E621',
      declared_allergens: [
        { id: 'crustacean', type: 'contains', text: 'Có chứa giáp xác.' },
      ],
      nutrients: {
        sodium_mg: '2000',
        carbohydrate_g: '60',
        total_sugars_g: '5',
        protein_g: '10',
        potassium_mg: null,
      },
      portion: { amount: '75', unit: 'g' },
    });
    const offLookup = {
      status: 'needs_verification' as const,
      market: 'VN',
      gtin14: offProduct.gtin14,
      label_version: 1,
      product: offProduct,
      candidates: [],
      missing_fields: [],
      evidence: [],
      fields: [],
      etag: 'W/"off-test"',
      verify_until: '2026-12-19T00:00:00Z',
      source_mode: 'api' as const,
    };
    const reconciled = reconcileLabelEvidence({
      scan_id: 'scan-off-1',
      lookup: offLookup,
      ocrRuns: [],
    });

    const allergyMember = buildProfile({
      id: 'prof-allergy',
      display_name: 'Bé Bông',
      allergen_ids: ['crustacean'],
      rules: ['declared-crustacean'],
    });
    const htnMember = buildProfile({
      id: 'prof-htn',
      display_name: 'Bố Hùng',
      condition_ids: ['hypertension'],
      rules: ['sodium-demo-portion'],
    });
    const ckdMember = buildProfile({
      id: 'prof-ckd',
      display_name: 'Ông Nội',
      condition_ids: ['ckd'],
      rules: [],
    });

    const resAllergy = evaluateSingleProfile(offProduct, allergyMember, { reconciled });
    expect(resAllergy.level).toBe('RED');

    const resHtn = evaluateSingleProfile(offProduct, htnMember, { reconciled });
    expect(resHtn.level).toBe('RED');
    expect(resHtn.summary).toContain('Natri ước tính');

    const resCkd = evaluateSingleProfile(offProduct, ckdMember, { reconciled });
    expect(resCkd.level).toBe('YELLOW');
    expect(resCkd.findings?.some((f) => f.metric === 'ckd_phosphate_additive')).toBe(true);

    const plan = planLabelCapture({
      lookup: offLookup,
      profiles: [allergyMember, htnMember, ckdMember],
      reconciled,
    });
    expect(plan.required_regions).not.toContain('nutrition');
    expect(plan.required_regions).not.toContain('allergens');
  });
});
