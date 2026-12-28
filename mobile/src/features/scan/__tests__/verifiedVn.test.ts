import fs from 'fs';
import path from 'path';
import Decimal from 'decimal.js';

import { MemoryLookupCacheStore } from '../../../storage/lookupCache';
import { CachedCatalogService } from '../cachedCatalogService';
import { normalizeBarcode } from '../gtin';
import { VerifiedVnCatalogAdapter, evaluateVerifiedVnPortion } from '../verifiedVnAdapter';

interface VerifiedVnCase {
  id: string;
  gtin: string;
  status: 'found' | 'ocr_required';
  variant: string;
  input?: {
    portion: string;
    unit: string;
    metrics: string[];
    allergens: string[];
  };
  portion_nutrients?: Record<
    string,
    { status: string; value?: string; unit?: string; reason?: string }
  >;
  allergen_checks?: Record<string, string>;
}

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const CASES_PATH = path.join(REPO_ROOT, 'datasets/verified-vn/cases.json');

describe('Verified-VN 10 real product cases through SCAN-02 adapter layer', () => {
  const casesFile = JSON.parse(fs.readFileSync(CASES_PATH, 'utf-8')) as {
    cases: VerifiedVnCase[];
  };
  const upstream = new VerifiedVnCatalogAdapter();
  const cacheStore = new MemoryLookupCacheStore();
  const service = new CachedCatalogService({ upstream, cacheStore });

  test('datasets/verified-vn/cases.json contains 10 cases', () => {
    expect(casesFile.cases).toHaveLength(10);
  });

  for (const testCase of casesFile.cases) {
    test(`case "${testCase.id}" (${testCase.gtin})`, async () => {
      const norm = normalizeBarcode({ rawData: testCase.gtin, rawType: 'ean13' });
      expect(norm.valid).toBe(true);
      expect(norm.gtin14).toBe(`0${testCase.gtin}`);

      const lookup = await service.lookupByGtin14(norm.gtin14!, 'VN');

      if (testCase.status === 'ocr_required') {
        expect(lookup.status).toBe('not_found');
        expect(lookup.product).toBeNull();
        return;
      }

      expect(lookup.status).toBe('found');
      expect(lookup.product).not.toBeNull();
      expect(lookup.product!.variant).toBe(testCase.variant);

      if (testCase.input) {
        const evalOut = evaluateVerifiedVnPortion(
          lookup.product!,
          testCase.input.portion,
          testCase.input.unit,
          testCase.input.metrics,
          testCase.input.allergens,
        );

        if (testCase.portion_nutrients) {
          for (const [metric, expected] of Object.entries(testCase.portion_nutrients)) {
            const actual = evalOut.portion_nutrients[metric];
            expect(actual.status).toBe(expected.status);
            if (expected.status === 'calculated' && actual.status === 'calculated') {
              expect(new Decimal(actual.value).eq(new Decimal(expected.value!))).toBe(true);
              expect(actual.unit).toBe(expected.unit);
            } else if (
              expected.status === 'insufficient_data' &&
              actual.status === 'insufficient_data'
            ) {
              expect(actual.reason).toBe(expected.reason);
            }
          }
        }

        if (testCase.allergen_checks) {
          for (const [allergen, expectedStatus] of Object.entries(testCase.allergen_checks)) {
            expect(evalOut.allergen_checks[allergen]).toBe(expectedStatus);
          }
        }
      }
    });
  }
});
