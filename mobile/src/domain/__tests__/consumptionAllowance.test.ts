import { CatalogProductRecord, FamilyProfileSnapshot } from '../../app/contracts';
import { computeConsumptionAllowance } from '../consumptionAllowance';
import { evaluateSingleProfile } from '../index';
import { resolveSmartDefaultPortionForProduct } from '../../features/results/portionQuickActions';

const famiSoyDrink: CatalogProductRecord = {
  id: 'VN-8934614015025',
  status: 'published',
  revision: 1,
  name: 'Sữa đậu nành Fami Nguyên Chất',
  brand: 'Fami',
  variant: 'Có đường, hộp giấy 200 mL',
  pack: '200 mL',
  market: 'VN',
  gtin13: '8934614015025',
  gtin14: '08934614015025',
  ingredients: 'nước, dịch đậu nành hạt (44%), đường (8,5%), muối',
  declared_allergens: [{ id: 'soy', type: 'contains', text: 'Có chứa đậu nành' }],
  measure_basis: { amount: '100', unit: 'mL', display: '100 mL' },
  nutrients: {
    energy_kcal: '59',
    protein_g: '2.2',
    fat_g: '1.3',
    carbohydrate_g: '9.4',
    total_sugars_g: '9.3',
    sodium_mg: '25',
    potassium_mg: null,
    phosphorus_mg: null,
  },
  provenance: 'verified-vn',
};

const haoHaoNoodle: CatalogProductRecord = {
  id: 'VN-8934563184148',
  status: 'published',
  revision: 1,
  name: 'Mì Hảo Hảo Gà Vàng',
  brand: 'Acecook',
  variant: 'Gói 74 g',
  pack: '74 g',
  market: 'VN',
  gtin13: '8934563184148',
  gtin14: '08934563184148',
  ingredients: 'bột mì, dầu cọ, muối, đậu nành, bột cá',
  declared_allergens: [
    { id: 'wheat', type: 'contains', text: 'Lúa mì' },
    { id: 'soy', type: 'contains', text: 'Đậu nành' },
    { id: 'fish', type: 'contains', text: 'Cá' },
  ],
  measure_basis: { amount: '74', unit: 'g', display: 'Gói 74 g' },
  nutrients: {
    energy_kcal: '335',
    protein_g: '6.8',
    carbohydrate_g: '47.5',
    total_sugars_g: '2.1',
    sodium_mg: '1746',
  },
  provenance: 'verified-vn',
};

const cholimexFishSauce: CatalogProductRecord = {
  id: 'VN-8934637517254',
  status: 'published',
  revision: 1,
  name: 'Nước mắm Cholimex 40 độ đạm',
  brand: 'Cholimex',
  variant: 'Chai 500 mL',
  pack: '500 mL',
  market: 'VN',
  gtin13: '8934637517254',
  gtin14: '08934637517254',
  ingredients: 'cá cơm, muối biển',
  declared_allergens: [{ id: 'fish', type: 'contains', text: 'Cá' }],
  measure_basis: { amount: '100', unit: 'mL', display: '100 mL' },
  nutrients: {
    sodium_mg: '9560',
    protein_g: '6.4',
  },
  provenance: 'verified-vn',
};

describe('consumptionAllowance — practical daily/weekly consumer limits', () => {
  test('Allergen match always returns Không dùng (0 allowed), never a small portion', () => {
    const boySoy: FamilyProfileSnapshot = {
      id: 'family-son',
      display_name: 'Bé Bo',
      allergen_ids: ['soy'],
      rules: ['declared-soy'],
      portion: { amount: '200', unit: 'mL' },
      local_version: 1,
      source: 'sqlite',
    };
    const outcome = evaluateSingleProfile(famiSoyDrink, boySoy);
    const verdict = computeConsumptionAllowance({
      product: famiSoyDrink,
      profile: boySoy,
      outcome,
    });

    expect(verdict.badgeShortVi).toBe('Không dùng');
    expect(verdict.headlineVi).toContain('Không dùng');
    expect(verdict.headlineVi).toContain('Đậu nành');
    expect(verdict.maxPerDayVi).toContain('0');
  });

  test('Even GREEN suitable cards (Ba Hypertension on Fami) state daily & weekly max allowance', () => {
    const baHtn: FamilyProfileSnapshot = {
      id: 'family-father',
      display_name: 'Ba (Anh Minh)',
      condition_ids: ['hypertension'],
      rules: ['sodium-demo-portion', 'sodium-demo-yellow'],
      portion: { amount: '200', unit: 'mL' },
      local_version: 1,
      source: 'sqlite',
    };
    const outcome = evaluateSingleProfile(famiSoyDrink, baHtn);
    expect(outcome.level).toBe('GREEN');

    const verdict = computeConsumptionAllowance({
      product: famiSoyDrink,
      profile: baHtn,
      outcome,
    });
    expect(verdict.badgeShortVi).toBe('Phù hợp');
    expect(verdict.maxPerDayVi).toContain('hộp/ngày');
    expect(verdict.maxPerWeekVi).toContain('hộp/tuần');
    expect(verdict.headlineVi).toContain('hộp/ngày');
    expect(verdict.headlineVi).toContain('hộp/tuần');
  });

  test('Diabetes profile on Fami (18.6 g sugar/carton) recommends ½ hộp/ngày and ≤ 2–3 hộp/tuần', () => {
    const meDiabetes: FamilyProfileSnapshot = {
      id: 'family-mother',
      display_name: 'Mẹ (Chị Lan)',
      condition_ids: ['diabetes'],
      rules: ['sugar-watch'],
      portion: { amount: '200', unit: 'mL' },
      local_version: 1,
      source: 'sqlite',
    };
    const outcome = evaluateSingleProfile(famiSoyDrink, meDiabetes);
    const verdict = computeConsumptionAllowance({
      product: famiSoyDrink,
      profile: meDiabetes,
      outcome,
    });

    expect(verdict.badgeShortVi).toBe('Dùng ít');
    expect(verdict.maxPerDayVi).toContain('½ hộp/ngày');
    expect(verdict.maxPerWeekVi).toContain('hộp/tuần');
    expect(verdict.limitingNutrientVi).toBe('Đường');
  });

  test('High-sodium noodle pack (Hảo Hảo) caps to fractional pack & ≤ 1 gói/tuần', () => {
    const baHtn: FamilyProfileSnapshot = {
      id: 'family-father',
      display_name: 'Ba',
      condition_ids: ['hypertension'],
      rules: ['sodium-demo-portion'],
      portion: { amount: '74', unit: 'g' },
      local_version: 1,
      source: 'sqlite',
    };
    const outcome = evaluateSingleProfile(haoHaoNoodle, baHtn);
    const verdict = computeConsumptionAllowance({
      product: haoHaoNoodle,
      profile: baHtn,
      outcome,
    });

    expect(verdict.badgeShortVi).toBe('Dùng rất ít');
    expect(verdict.headlineVi).toContain('gói');
    expect(verdict.headlineVi).toContain('tuần');
  });

  test('Concentrated liquid condiment (Cholimex fish sauce) recommends mL/day + teaspoon + smart 10 mL portion', () => {
    expect(resolveSmartDefaultPortionForProduct(cholimexFishSauce)).toEqual({
      amount: '10',
      unit: 'mL',
      labelVi: '10 mL (2 thìa cà phê)',
    });
    expect(resolveSmartDefaultPortionForProduct(famiSoyDrink)).toEqual({
      amount: '200',
      unit: 'mL',
      labelVi: '1 hộp (200 mL)',
    });

    const baHtn: FamilyProfileSnapshot = {
      id: 'family-father',
      display_name: 'Ba',
      condition_ids: ['hypertension'],
      rules: ['sodium-demo-portion'],
      portion: { amount: '10', unit: 'mL' },
      local_version: 1,
      source: 'sqlite',
    };
    const outcome = evaluateSingleProfile(cholimexFishSauce, baHtn);
    const verdict = computeConsumptionAllowance({
      product: cholimexFishSauce,
      profile: baHtn,
      outcome,
    });
    expect(verdict.maxPerDayVi).toContain('thìa cà phê');
    expect(verdict.maxPerWeekVi).toContain('mL/tuần');
  });

  test('Pediatric profile (< 18 years, allergy only) stays GREEN with practical pack cap and never invents adult sodium limits', () => {
    const childProfile: FamilyProfileSnapshot = {
      id: 'family-daughter',
      display_name: 'Bé Bông',
      allergen_ids: ['milk', 'fish'],
      rules: ['declared-milk', 'declared-fish'],
      clinical_context: { age_years: 7 },
      portion: { amount: '200', unit: 'mL' },
      local_version: 1,
      source: 'sqlite',
    };
    const outcome = evaluateSingleProfile(famiSoyDrink, childProfile);
    const verdict = computeConsumptionAllowance({
      product: famiSoyDrink,
      profile: childProfile,
      outcome,
    });
    expect(verdict.badgeShortVi).toBe('Phù hợp');
    expect(verdict.headlineVi).toContain('hộp/ngày');
    expect(verdict.headlineVi).toContain('hộp/tuần');
  });
});
