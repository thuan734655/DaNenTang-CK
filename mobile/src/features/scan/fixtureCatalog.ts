import {
  CatalogLookupResponse,
  CatalogProductRecord,
  CatalogSearchCandidate,
} from '../../app/contracts';
import demoCatalogRaw from '../../fixtures/demoCatalog.json';
import localTestCatalogRaw from '../../fixtures/localTestCatalog.json';
import {
  CatalogAdapter,
  CatalogLookupOptions,
  CatalogRawLookupResult,
} from './catalogTypes';
import { normalizeVietnameseText, scoreProductQuery } from './searchRanking';
import { VERIFIED_VN_PRODUCTS } from './verifiedVnAdapter';

export type { CatalogAdapter } from './catalogTypes';
export { normalizeVietnameseText };

const BASE_DEMO_PRODUCTS = demoCatalogRaw.products as CatalogProductRecord[];
export const LOCAL_TEST_PRODUCTS =
  localTestCatalogRaw.products as unknown as CatalogProductRecord[];

function cloneProduct(product: CatalogProductRecord): CatalogProductRecord {
  return JSON.parse(JSON.stringify(product)) as CatalogProductRecord;
}

function getMissingFields(product: CatalogProductRecord): string[] {
  const missing: string[] = [];
  for (const [key, val] of Object.entries(product.nutrients)) {
    if (val === null) {
      missing.push(key);
    }
  }
  return missing;
}

function toCandidate(product: CatalogProductRecord): CatalogSearchCandidate {
  return {
    id: product.id,
    name: product.name,
    brand: product.brand,
    variant: product.variant,
    pack: product.pack,
    market: product.market,
    gtin14: product.gtin14,
    status: product.status,
    revision: product.revision,
  };
}

export interface FixtureCatalogOptions {
  products?: CatalogProductRecord[];
  includeVerifiedVn?: boolean;
  includeLocalTestProducts?: boolean;
  simulatedLatencyMs?: number;
  verifyTtlSeconds?: number;
  nowMs?: () => number;
}

export class FixtureCatalogAdapter implements CatalogAdapter {
  readonly mode = 'fixture' as const;
  private products: CatalogProductRecord[];
  private readonly simulatedLatencyMs: number;
  private readonly verifyTtlSeconds: number;
  private readonly nowMs: () => number;

  constructor(options: FixtureCatalogOptions = {}) {
    if (options.products) {
      this.products = options.products.map(cloneProduct);
    } else {
      const combined = [...BASE_DEMO_PRODUCTS.map(cloneProduct)];
      if (options.includeVerifiedVn) {
        combined.push(...VERIFIED_VN_PRODUCTS.map(cloneProduct));
      }
      if (options.includeLocalTestProducts) {
        combined.push(...LOCAL_TEST_PRODUCTS.map(cloneProduct));
      }
      this.products = combined;
    }
    this.simulatedLatencyMs = options.simulatedLatencyMs ?? 0;
    this.verifyTtlSeconds = options.verifyTtlSeconds ?? 24 * 60 * 60;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private async maybeDelay(): Promise<void> {
    if (this.simulatedLatencyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.simulatedLatencyMs));
    }
  }

  /** Test helper to simulate Web Admin publish/withdraw transitions (AD-TC-02 / TC-12). */
  setProductStatus(
    productId: string,
    status: CatalogProductRecord['status'],
    nextRevision?: number,
  ): void {
    const target = this.products.find((p) => p.id === productId);
    if (target) {
      target.status = status;
      if (typeof nextRevision === 'number') {
        target.revision = nextRevision;
      }
    }
  }

  /** Test helper to insert or update a product record (e.g. colliding GTIN variants for TC-24). */
  upsertProduct(product: CatalogProductRecord): void {
    const idx = this.products.findIndex((p) => p.id === product.id);
    if (idx >= 0) {
      this.products[idx] = cloneProduct(product);
    } else {
      this.products.push(cloneProduct(product));
    }
  }

  removeProduct(productId: string): void {
    this.products = this.products.filter((p) => p.id !== productId);
  }

  private buildNotFound(gtin14: string, market: string, verifyUntil: string): CatalogLookupResponse {
    return {
      status: 'not_found',
      market,
      gtin14,
      label_version: null,
      product: null,
      candidates: [],
      missing_fields: [],
      evidence: [],
      etag: `W/"fixture-not-found-${gtin14}"`,
      verify_until: verifyUntil,
      source_mode: 'fixture',
    };
  }

  private buildSingleProductResponse(
    product: CatalogProductRecord,
    market: string,
    verifyUntil: string,
    nowIso: string,
  ): CatalogLookupResponse {
    const missingFields = getMissingFields(product);
    const lookupStatus =
      product.status === 'needs_verification' ? 'needs_verification' : 'found';

    return {
      status: lookupStatus,
      market,
      gtin14: product.gtin14,
      label_version: product.revision,
      product: cloneProduct(product),
      candidates: [],
      missing_fields: missingFields,
      evidence: [
        {
          source: product.provenance,
          revision: product.revision,
          field_scope: `fixture/${product.id} (${nowIso.slice(0, 10)})`,
        },
      ],
      etag: `W/"fixture-${product.id}-r${product.revision}"`,
      verify_until: verifyUntil,
      source_mode: 'fixture',
    };
  }

  async lookupRawByGtin14(
    gtin14: string,
    options?: CatalogLookupOptions,
  ): Promise<CatalogRawLookupResult> {
    await this.maybeDelay();
    const market = options?.market ?? 'VN';
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const verifyUntil = new Date(nowMs + this.verifyTtlSeconds * 1000).toISOString();

    const byGtin = this.products.filter((p) => p.gtin14 === gtin14 && p.market === market);
    const active = byGtin.filter((p) => p.status !== 'draft' && p.status !== 'withdrawn');

    if (active.length === 0) {
      const hasWithdrawn = byGtin.some((p) => p.status === 'withdrawn');
      const notFound = this.buildNotFound(gtin14, market, verifyUntil);
      if (hasWithdrawn) {
        return {
          kind: 'withdrawn',
          httpStatus: 410,
          response: notFound,
        };
      }
      return {
        kind: 'response',
        httpStatus: 200,
        response: notFound,
      };
    }

    if (active.length > 1) {
      const etag = `W/"fixture-ambiguous-${gtin14}-n${active.length}-r${active
        .map((m) => m.revision)
        .join('.')}"`;
      if (options?.ifNoneMatch && options.ifNoneMatch === etag) {
        return {
          kind: 'not_modified',
          httpStatus: 304,
          etag,
          verify_until: verifyUntil,
        };
      }
      return {
        kind: 'response',
        httpStatus: 200,
        response: {
          status: 'ambiguous',
          market,
          gtin14,
          label_version: null,
          product: null,
          candidates: active.map(toCandidate),
          missing_fields: [],
          evidence: [],
          etag,
          verify_until: verifyUntil,
          source_mode: 'fixture',
        },
      };
    }

    const res = this.buildSingleProductResponse(active[0], market, verifyUntil, nowIso);
    if (options?.ifNoneMatch && options.ifNoneMatch === res.etag) {
      return {
        kind: 'not_modified',
        httpStatus: 304,
        etag: res.etag,
        verify_until: verifyUntil,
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
    throw new Error(`Unexpected raw lookup state: ${raw.kind}`);
  }

  async getProductById(productId: string, market = 'VN'): Promise<CatalogLookupResponse> {
    await this.maybeDelay();
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const verifyUntil = new Date(nowMs + this.verifyTtlSeconds * 1000).toISOString();

    const match = this.products.find(
      (p) =>
        p.id === productId &&
        p.market === market &&
        p.status !== 'draft' &&
        p.status !== 'withdrawn',
    );

    if (!match) {
      return this.buildNotFound('00000000000000', market, verifyUntil);
    }

    return this.buildSingleProductResponse(match, market, verifyUntil, nowIso);
  }

  async searchByName(
    query: string,
    market = 'VN',
    limit = 5,
  ): Promise<CatalogSearchCandidate[]> {
    await this.maybeDelay();
    const normQuery = normalizeVietnameseText(query);
    if (!normQuery) {
      return [];
    }

    const scored = this.products
      .filter((p) => p.market === market && p.status !== 'draft' && p.status !== 'withdrawn')
      .map((p) => ({
        product: p,
        score: scoreProductQuery(query, {
          name: p.name,
          brand: p.brand,
          variant: p.variant,
          pack: p.pack,
        }),
      }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    return scored.map(({ product }) => toCandidate(product));
  }
}

export const QUICK_FIXTURE_CODES = [
  { label: 'oat-original (đủ)', code: '2000000000015' },
  { label: 'rice-partial (thiếu Na)', code: '2000000000022' },
  { label: 'oat-verify (cần XN)', code: '2000000000046' },
  { label: 'no-sodium (Na=0)', code: '2000000000084' },
  { label: 'oat-draft (ẩn nháp)', code: '2000000000077' },
  { label: 'not-found (ngoài kho)', code: '2000000000992' },
] as const;

export const VERIFIED_VN_QUICK_CODES = [
  {
    code: '8934614015025',
    title: 'Sữa đậu nành Fami Nguyên Chất',
    tag: 'Hộp 200 mL · VN',
    tone: 'success' as const,
  },
  {
    code: '8934563184148',
    title: 'Mì Hảo Hảo hương vị Gà Vàng',
    tag: 'Gói 74 g · VN',
    tone: 'success' as const,
  },
  {
    code: '8934637517254',
    title: 'Nước mắm Cholimex 40° đạm',
    tag: 'Chai 500 mL · VN',
    tone: 'warning' as const,
  },
  {
    code: '8934637517650',
    title: 'Nước mắm Cholimex 150 mL',
    tag: 'Chờ OCR · Ngoài kho',
    tone: 'neutral' as const,
  },
] as const;

export const LOCAL_TEST_QUICK_CODES = [
  {
    code: '8934677000341',
    title: 'Kẹo gum Lotte Xylitol Lime Mint',
    tag: 'Hũ 55,1 g · Ảnh nhãn',
    tone: 'success' as const,
  },
] as const;
