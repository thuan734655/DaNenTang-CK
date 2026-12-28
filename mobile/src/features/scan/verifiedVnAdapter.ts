import Decimal from 'decimal.js';

import {
  AllergenDeclaration,
  CatalogFieldEvidence,
  CatalogLookupResponse,
  CatalogProductRecord,
  CatalogSearchCandidate,
} from '../../app/contracts';
import verifiedVnCatalogRaw from '../../fixtures/verifiedVnCatalog.json';
import verifiedVnSourcesRaw from '../../fixtures/verifiedVnSources.json';
import {
  CatalogAdapter,
  CatalogLookupOptions,
  CatalogRawLookupResult,
} from './catalogTypes';
import { normalizeBarcode } from './gtin';
import { scoreProductQuery } from './searchRanking';

interface VerifiedVnSourceEntry {
  id: string;
  publisher: string;
  url: string;
  sha256: string;
  media_type: string;
  evidence_type: string;
  checked_on: string;
}

interface VerifiedVnProductRaw {
  gtin: string;
  name: string;
  variant: string;
  brand: string;
  category: string;
  market: string;
  net_content: { value: string; unit: string };
  label_evidence: {
    source_id: string;
    pdf_page: number;
    label_revision: string;
    barcode_check: string;
    areas: string;
  };
  market_listing_url: string;
  ingredients_summary_vi: string[];
  allergen_observations: Array<{
    id: string;
    status: 'contains' | 'may_contain';
    kind: string;
    evidence_vi: string;
  }>;
  precautionary_statement: string | null;
  nutrition: {
    basis: { kind: string; value: string; unit: string };
    values: Record<string, string>;
    unlisted_for_mvp: string[];
  };
}

const VERIFIED_CATALOG_DATA = verifiedVnCatalogRaw as unknown as {
  schema_version: number;
  nutrient_units: Record<string, string>;
  products: VerifiedVnProductRaw[];
};

const VERIFIED_SOURCES = new Map<string, VerifiedVnSourceEntry>(
  (verifiedVnSourcesRaw.sources as VerifiedVnSourceEntry[]).map((s) => [s.id, s]),
);

function normalizeNutrientKey(metric: string, unit: string): string {
  return `${metric}_${unit.toLowerCase()}`;
}

export function mapVerifiedVnProduct(raw: VerifiedVnProductRaw): {
  record: CatalogProductRecord;
  fields: CatalogFieldEvidence[];
  rawValuesByMetric: Record<string, string>;
} {
  const norm = normalizeBarcode({ rawData: raw.gtin, rawType: 'ean13' });
  const gtin14 = norm.gtin14 ?? raw.gtin.padStart(14, '0');
  const source = VERIFIED_SOURCES.get(raw.label_evidence.source_id);
  const pdfUrl = source ? `${source.url}#page=${raw.label_evidence.pdf_page}` : '';
  const unitMap = VERIFIED_CATALOG_DATA.nutrient_units;

  const nutrients: Record<string, string | null> = {};
  const fields: CatalogFieldEvidence[] = [];
  const basis = {
    amount: raw.nutrition.basis.value,
    unit: raw.nutrition.basis.unit,
    display: raw.nutrition.basis.kind,
  };

  for (const [metric, val] of Object.entries(raw.nutrition.values)) {
    const unit = unitMap[metric] ?? '';
    const key = unit ? normalizeNutrientKey(metric, unit) : metric;
    nutrients[key] = val;
    fields.push({
      field_key: key,
      kind: 'nutrient',
      raw_text: val,
      value: val,
      unit: unit || null,
      basis,
      status: 'verified_catalog',
      evidence: [
        {
          source: raw.label_evidence.source_id,
          revision: 1,
          field_scope: `${raw.label_evidence.label_revision} · p.${raw.label_evidence.pdf_page}`,
          page: raw.label_evidence.pdf_page,
          url: pdfUrl,
        },
      ],
    });
  }

  for (const missingMetric of raw.nutrition.unlisted_for_mvp) {
    const unit = unitMap[missingMetric] ?? '';
    const key = unit ? normalizeNutrientKey(missingMetric, unit) : missingMetric;
    if (!(key in nutrients)) {
      nutrients[key] = null;
      fields.push({
        field_key: key,
        kind: 'nutrient',
        raw_text: null,
        value: null,
        unit: unit || null,
        basis,
        status: 'missing',
        evidence: [],
      });
    }
  }

  const declared_allergens: AllergenDeclaration[] = raw.allergen_observations.map((a) => ({
    id: a.id,
    type: a.status === 'may_contain' ? 'may_contain' : 'contains',
    text: a.evidence_vi,
  }));

  const record: CatalogProductRecord = {
    id: `verified-vn-${raw.gtin}`,
    status: 'published',
    revision: 1,
    name: `${raw.name} (${raw.variant})`,
    brand: raw.brand,
    variant: raw.variant,
    pack: `${raw.net_content.value} ${raw.net_content.unit}`,
    market: raw.market,
    gtin13: raw.gtin,
    gtin14,
    ingredients: raw.ingredients_summary_vi.join(', '),
    declared_allergens,
    measure_basis: basis,
    nutrients,
    provenance: `verified-vn-v1:${raw.label_evidence.source_id}#p${raw.label_evidence.pdf_page}`,
  };

  return {
    record,
    fields,
    rawValuesByMetric: { ...raw.nutrition.values },
  };
}

const MAPPED_VERIFIED_VN = VERIFIED_CATALOG_DATA.products.map(mapVerifiedVnProduct);

export const VERIFIED_VN_PRODUCTS: CatalogProductRecord[] = MAPPED_VERIFIED_VN.map((m) => m.record);

const RAW_METRICS_BY_PRODUCT_ID = new Map<string, Record<string, string>>(
  MAPPED_VERIFIED_VN.map((m) => [m.record.id, m.rawValuesByMetric]),
);
const FIELDS_BY_PRODUCT_ID = new Map<string, CatalogFieldEvidence[]>(
  MAPPED_VERIFIED_VN.map((m) => [m.record.id, m.fields]),
);

function getMissingFields(product: CatalogProductRecord): string[] {
  return Object.entries(product.nutrients)
    .filter(([, value]) => value === null)
    .map(([key]) => key);
}

export class VerifiedVnCatalogAdapter implements CatalogAdapter {
  readonly mode = 'fixture' as const;
  private readonly products: CatalogProductRecord[];

  constructor(products: CatalogProductRecord[] = VERIFIED_VN_PRODUCTS) {
    this.products = products;
  }

  private buildFoundResponse(product: CatalogProductRecord, market: string): CatalogLookupResponse {
    const verifyUntil = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    return {
      status: 'found',
      market,
      gtin14: product.gtin14,
      label_version: product.revision,
      product,
      candidates: [],
      missing_fields: getMissingFields(product),
      evidence: [
        {
          source: product.provenance,
          revision: product.revision,
          field_scope: 'verified_vn_packaging_artwork',
        },
      ],
      fields: FIELDS_BY_PRODUCT_ID.get(product.id) ?? [],
      etag: `W/"verified-vn-${product.gtin13}-r${product.revision}"`,
      verify_until: verifyUntil,
      source_mode: 'fixture',
    };
  }

  async lookupRawByGtin14(
    gtin14: string,
    options?: CatalogLookupOptions,
  ): Promise<CatalogRawLookupResult> {
    const market = options?.market ?? 'VN';
    const match = this.products.find((p) => p.gtin14 === gtin14 && p.market === market);
    const verifyUntil = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    if (!match) {
      return {
        kind: 'response',
        httpStatus: 200,
        response: {
          status: 'not_found',
          market,
          gtin14,
          label_version: null,
          product: null,
          candidates: [],
          missing_fields: [],
          evidence: [],
          etag: `W/"verified-vn-not-found-${gtin14}"`,
          verify_until: verifyUntil,
          source_mode: 'fixture',
        },
      };
    }

    const res = this.buildFoundResponse(match, market);
    if (options?.ifNoneMatch && options.ifNoneMatch === res.etag) {
      return {
        kind: 'not_modified',
        httpStatus: 304,
        etag: res.etag,
        verify_until: res.verify_until,
      };
    }

    return {
      kind: 'response',
      httpStatus: 200,
      response: res,
    };
  }

  async lookupByGtin14(gtin14: string, market = 'VN'): Promise<CatalogLookupResponse> {
    const raw = await this.lookupRawByGtin14(gtin14, { market });
    if (raw.kind === 'response' || raw.kind === 'withdrawn') {
      return raw.response;
    }
    throw new Error(`Unexpected raw lookup result kind: ${raw.kind}`);
  }

  async searchByName(
    query: string,
    market = 'VN',
    limit = 5,
  ): Promise<CatalogSearchCandidate[]> {
    const scored = this.products
      .filter((p) => p.market === market && p.status === 'published')
      .map((product) => ({
        product,
        score: scoreProductQuery(query, {
          name: product.name,
          brand: product.brand,
          variant: product.variant,
          pack: product.pack,
        }),
      }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    return scored.map(({ product }) => ({
      id: product.id,
      name: product.name,
      brand: product.brand,
      variant: product.variant,
      pack: product.pack,
      market: product.market,
      gtin14: product.gtin14,
      status: product.status,
      revision: product.revision,
    }));
  }

  async getProductById(productId: string, market = 'VN'): Promise<CatalogLookupResponse> {
    const match = this.products.find((p) => p.id === productId && p.market === market);
    if (!match) {
      return {
        status: 'not_found',
        market,
        gtin14: '00000000000000',
        label_version: null,
        product: null,
        candidates: [],
        missing_fields: [],
        evidence: [],
        etag: `W/"verified-vn-missing-${productId}"`,
        verify_until: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        source_mode: 'fixture',
      };
    }
    return this.buildFoundResponse(match, market);
  }
}

export interface VerifiedVnPortionEvaluation {
  portion_nutrients: Record<
    string,
    | { status: 'calculated'; value: string; unit: string }
    | { status: 'insufficient_data'; reason: 'incompatible_unit' | 'not_listed_on_label' }
  >;
  allergen_checks: Record<string, 'contains' | 'may_contain' | 'no_label_evidence'>;
}

/**
 * Compute decimal.js portion scaling and allergen checks on a Verified-VN catalog product
 * matching datasets/scripts/check_verified_vn.py logic for SCAN-02 adapter verification.
 */
export function evaluateVerifiedVnPortion(
  product: CatalogProductRecord,
  portion: string,
  unit: string,
  metrics: string[],
  allergens: string[],
): VerifiedVnPortionEvaluation {
  const unitMap = VERIFIED_CATALOG_DATA.nutrient_units;
  const rawValues = RAW_METRICS_BY_PRODUCT_ID.get(product.id) ?? {};
  const amount = new Decimal(portion);
  const basisAmount = new Decimal(product.measure_basis.amount);

  const portion_nutrients: VerifiedVnPortionEvaluation['portion_nutrients'] = {};
  for (const metric of metrics) {
    if (unit !== product.measure_basis.unit) {
      portion_nutrients[metric] = {
        status: 'insufficient_data',
        reason: 'incompatible_unit',
      };
    } else if (!(metric in rawValues)) {
      portion_nutrients[metric] = {
        status: 'insufficient_data',
        reason: 'not_listed_on_label',
      };
    } else {
      const scaled = new Decimal(rawValues[metric]).mul(amount).div(basisAmount).toFixed();
      portion_nutrients[metric] = {
        status: 'calculated',
        value: scaled,
        unit: unitMap[metric] ?? '',
      };
    }
  }

  const allergenMap = new Map(product.declared_allergens.map((a) => [a.id, a.type]));
  const allergen_checks: VerifiedVnPortionEvaluation['allergen_checks'] = {};
  for (const alg of allergens) {
    allergen_checks[alg] = allergenMap.get(alg) ?? 'no_label_evidence';
  }

  return { portion_nutrients, allergen_checks };
}
