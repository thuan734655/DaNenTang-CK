import { CatalogLookupResponse, FamilyProfileSnapshot } from '../../../app/contracts';
import { evaluateSingleProfile } from '../../../domain';
import {
  buildManualOcrRunResult,
  MANUAL_LABEL_MODEL_VERSION,
} from '../manualLabelBuilder';
import { reconcileLabelEvidence } from '../reconciliation';

describe('Manual label entry & community product verification flow (Phase 3)', () => {
  it('validates inputs and never coerces blank nutrients to 0', () => {
    expect(() =>
      buildManualOcrRunResult({
        scanId: 'scan-m1',
        basisAmount: '0',
        basisUnit: 'g',
        nutrients: { sodium_mg: '100' },
      }),
    ).toThrow();

    expect(() =>
      buildManualOcrRunResult({
        scanId: 'scan-m1',
        basisAmount: '100',
        basisUnit: 'g',
        nutrients: { sodium_mg: '-5' },
      }),
    ).toThrow();

    const run = buildManualOcrRunResult({
      scanId: 'scan-m1',
      productName: 'Nước ép cam',
      basisAmount: '100',
      basisUnit: 'mL',
      nutrients: {
        total_sugars_g: '12,5',
        sodium_mg: '',
      },
      confirmNoAllergensOnLabel: true,
    });

    expect(run.model_version).toBe(MANUAL_LABEL_MODEL_VERSION);
    expect(run.product_name_override).toBe('Nước ép cam');
    expect(run.fields.some((f) => f.field_key === 'total_sugars_g' && f.value === '12.5')).toBe(
      true,
    );
    expect(run.fields.some((f) => f.field_key === 'sodium_mg')).toBe(false);
  });

  it('reconciles manual entry on not_found barcode and drives full family evaluation', () => {
    const notFoundLookup: CatalogLookupResponse = {
      status: 'not_found',
      market: 'VN',
      gtin14: '08930000112233',
      label_version: null,
      product: null,
      candidates: [],
      missing_fields: [],
      evidence: [],
      etag: '',
      verify_until: '2026-12-20T00:00:00Z',
      source_mode: 'api',
    };

    const run = buildManualOcrRunResult({
      scanId: 'scan-nf-1',
      productName: 'Nước tăng lực X',
      basisAmount: '100',
      basisUnit: 'mL',
      nutrients: {
        total_sugars_g: '14',
        carbohydrate_g: '15',
        sodium_mg: '80',
      },
      containsAllergens: ['crustacean'],
      ingredientsText: 'Nước, đường, siro bắp giàu fructose, hương cam.',
    });

    const reconciled = reconcileLabelEvidence({
      scan_id: 'scan-nf-1',
      lookup: notFoundLookup,
      ocrRuns: [run],
    });

    expect(reconciled.effective_product?.name).toBe('Nước tăng lực X');
    expect(reconciled.allergen_status).toBe('verified_label');
    expect(reconciled.effective_product?.declared_allergens.map((a) => a.id)).toEqual([
      'crustacean',
    ]);

    const goutProfile: FamilyProfileSnapshot = {
      id: 'p-gout',
      display_name: 'Bố Hùng',
      condition_ids: ['gout'],
      rules: ['gout-purine'],
      portion: { amount: '200', unit: 'mL' },
      local_version: 1,
      source: 'sqlite',
    };

    const outcome = evaluateSingleProfile(reconciled.effective_product, goutProfile, {
      reconciled,
    });
    expect(outcome.level).toBe('YELLOW');
    expect(outcome.findings?.some((f) => f.metric === 'gout_hfcs')).toBe(true);
  });

  it('allows confirming/replacing community OpenFoodFacts allergens & nutrients cleanly', () => {
    const offLookup: CatalogLookupResponse = {
      status: 'needs_verification',
      market: 'VN',
      gtin14: '08934588012112',
      label_version: 1,
      product: {
        id: 'off-8934588012112',
        status: 'needs_verification',
        revision: 1,
        name: 'Bánh quy cộng đồng',
        brand: 'OpenFoodFacts',
        variant: '',
        pack: '150 g',
        market: 'VN',
        gtin13: '8934588012112',
        gtin14: '08934588012112',
        ingredients: 'Bột mì, đường.',
        declared_allergens: [
          { id: 'peanut', type: 'may_contain', text: 'Có thể chứa đậu phộng.' },
        ],
        measure_basis: { amount: '100', unit: 'g' },
        nutrients: {
          sodium_mg: '250',
          carbohydrate_g: '65',
          protein_g: null,
        },
        provenance: 'openfoodfacts-live',
      },
      candidates: [],
      missing_fields: ['protein_g'],
      evidence: [],
      etag: 'W/"1"',
      verify_until: '2026-12-20T00:00:00Z',
      source_mode: 'api',
    };

    const confirmRun = buildManualOcrRunResult({
      scanId: 'scan-off-1',
      labelRevision: 1,
      productIdHint: 'off-8934588012112',
      basisAmount: '100',
      basisUnit: 'g',
      nutrients: {
        sodium_mg: '250',
        carbohydrate_g: '65',
      },
      confirmNoAllergensOnLabel: true,
    });

    const reconciled = reconcileLabelEvidence({
      scan_id: 'scan-off-1',
      lookup: offLookup,
      ocrRuns: [confirmRun],
    });

    expect(reconciled.allergen_status).toBe('verified_label');
    expect(reconciled.effective_product?.declared_allergens).toEqual([]);

    const peanutAllergyChild: FamilyProfileSnapshot = {
      id: 'p-child',
      display_name: 'Bé An',
      allergen_ids: ['peanut'],
      rules: ['declared-peanut'],
      local_version: 1,
      source: 'sqlite',
    };
    const outcome = evaluateSingleProfile(
      reconciled.effective_product,
      peanutAllergyChild,
      { reconciled },
    );
    expect(outcome.level).toBe('GREEN');
  });
});
