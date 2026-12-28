import {
  CatalogLookupResponse,
  CatalogSearchCandidate,
} from '../../app/contracts';
import {
  CatalogAdapter,
  CatalogLookupOptions,
  CatalogNetworkError,
  CatalogRawLookupResult,
} from './catalogTypes';
import { isValidGtin14 } from './gtin';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface HttpCatalogAdapterOptions {
  baseUrl: string;
  timeoutMs?: number;
  fetchFn?: FetchLike;
}

export class HttpCatalogAdapter implements CatalogAdapter {
  readonly mode = 'api' as const;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;

  constructor(options: HttpCatalogAdapterOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.fetchFn =
      options.fetchFn ??
      ((input: string, init?: RequestInit) => fetch(input, init));
  }

  private async requestWithTimeout(
    url: string,
    init?: RequestInit,
  ): Promise<Response> {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => controller.abort(), this.timeoutMs)
      : null;

    try {
      return await this.fetchFn(url, {
        ...init,
        signal: controller ? controller.signal : init?.signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new CatalogNetworkError(
          'TIMEOUT',
          'Hết thời gian chờ phản hồi từ máy chủ catalog.',
          true,
        );
      }
      throw new CatalogNetworkError(
        'NETWORK_FAILURE',
        error instanceof Error
          ? `Không thể kết nối máy chủ catalog (${error.message}).`
          : 'Không thể kết nối máy chủ catalog.',
        true,
      );
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private buildNotFoundPayload(
    gtin14: string,
    market: string,
    verifyUntil?: string,
  ): CatalogLookupResponse {
    return {
      status: 'not_found',
      market,
      gtin14,
      label_version: null,
      product: null,
      candidates: [],
      missing_fields: [],
      evidence: [],
      etag: '',
      verify_until: verifyUntil ?? new Date().toISOString(),
      source_mode: 'api',
    };
  }

  private normalizeServerPayload(
    body: Partial<CatalogLookupResponse>,
    fallbackGtin14: string,
    fallbackMarket: string,
    headerEtag?: string | null,
  ): CatalogLookupResponse {
    return {
      status: body.status ?? 'not_found',
      market: body.market ?? fallbackMarket,
      gtin14: body.gtin14 ?? fallbackGtin14,
      label_version: body.label_version ?? body.product?.revision ?? null,
      product: body.product ?? null,
      candidates: Array.isArray(body.candidates) ? body.candidates : [],
      missing_fields: Array.isArray(body.missing_fields) ? body.missing_fields : [],
      evidence: Array.isArray(body.evidence) ? body.evidence : [],
      fields: Array.isArray(body.fields) ? body.fields : undefined,
      etag: body.etag ?? headerEtag ?? '',
      verify_until:
        body.verify_until ?? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      source_mode: 'api',
    };
  }

  async lookupRawByGtin14(
    gtin14: string,
    options?: CatalogLookupOptions,
  ): Promise<CatalogRawLookupResult> {
    const market = options?.market ?? 'VN';
    if (!isValidGtin14(gtin14)) {
      return {
        kind: 'invalid_code',
        httpStatus: 422,
        errorCode: 'INVALID_CODE_422',
        message: 'Mã GTIN-14 không đúng định dạng hoặc sai chữ số kiểm tra.',
      };
    }

    const url = `${this.baseUrl}/v1/catalog/products/by-code/${encodeURIComponent(gtin14)}?market=${encodeURIComponent(market)}`;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (options?.ifNoneMatch) {
      headers['If-None-Match'] = options.ifNoneMatch;
    }

    const res = await this.requestWithTimeout(url, { method: 'GET', headers });

    if (res.status === 304) {
      let verifyUntil: string | undefined;
      try {
        const maybeText = await res.text();
        if (maybeText) {
          const parsed = JSON.parse(maybeText) as { verify_until?: string };
          verifyUntil = parsed.verify_until;
        }
      } catch {
        // 304 responses typically have an empty body; rely on headers or stored TTL.
      }
      verifyUntil = verifyUntil ?? res.headers?.get?.('X-Verify-Until') ?? undefined;
      const etag = res.headers?.get?.('ETag') ?? options?.ifNoneMatch ?? '';
      return {
        kind: 'not_modified',
        httpStatus: 304,
        etag,
        verify_until: verifyUntil,
      };
    }

    if (res.status === 422) {
      return {
        kind: 'invalid_code',
        httpStatus: 422,
        errorCode: 'INVALID_CODE_422',
        message: 'Máy chủ từ chối mã GTIN sai định dạng (422).',
      };
    }

    if (res.status === 404 || res.status === 410) {
      return {
        kind: 'withdrawn',
        httpStatus: res.status as 404 | 410,
        response: this.buildNotFoundPayload(gtin14, market),
      };
    }

    if (res.status >= 500) {
      throw new CatalogNetworkError(
        'HTTP_5XX',
        `Máy chủ catalog đang gặp sự cố (${res.status}).`,
        true,
      );
    }

    if (!res.ok) {
      throw new CatalogNetworkError(
        'INVALID_RESPONSE',
        `Phản hồi không mong đợi từ máy chủ (${res.status}).`,
        true,
      );
    }

    try {
      let json = (await res.json()) as Partial<CatalogLookupResponse>;
      let headerEtag = res.headers?.get?.('ETag');

      if (json.status === 'not_found') {
        try {
          const fallbackUrl = `${this.baseUrl}/v1/knowledge/catalog-fallback/by-code/${encodeURIComponent(gtin14)}?market=${encodeURIComponent(market)}`;
          const fbRes = await this.requestWithTimeout(fallbackUrl, { method: 'GET', headers: { Accept: 'application/json' } });
          if (fbRes.ok) {
            const fbJson = (await fbRes.json()) as Partial<CatalogLookupResponse>;
            if (fbJson.status && fbJson.status !== 'not_found' && fbJson.product) {
              json = fbJson;
              headerEtag = fbRes.headers?.get?.('ETag') ?? fbJson.etag ?? null;
            }
          }
        } catch {
          // Best-effort community fallback: silently keep original not_found on network/timeout
        }
      }

      return {
        kind: 'response',
        httpStatus: 200,
        response: this.normalizeServerPayload(json, gtin14, market, headerEtag),
      };
    } catch {
      throw new CatalogNetworkError(
        'INVALID_RESPONSE',
        'Dữ liệu JSON từ máy chủ catalog không hợp lệ.',
        true,
      );
    }
  }

  async lookupByGtin14(gtin14: string, market = 'VN'): Promise<CatalogLookupResponse> {
    const raw = await this.lookupRawByGtin14(gtin14, { market });
    if (raw.kind === 'response' || raw.kind === 'withdrawn') {
      return raw.response;
    }
    if (raw.kind === 'invalid_code') {
      return {
        ...this.buildNotFoundPayload(gtin14, market),
        network_error: {
          code: raw.errorCode,
          message: raw.message,
          retryable: false,
        },
      };
    }
    throw new CatalogNetworkError(
      'INVALID_RESPONSE',
      'Nhận HTTP 304 khi chưa cung cấp bản cache cục bộ.',
      true,
    );
  }

  async searchByName(
    query: string,
    market = 'VN',
    limit = 5,
  ): Promise<CatalogSearchCandidate[]> {
    const trimmed = query.trim();
    if (!trimmed) {
      return [];
    }
    const url = `${this.baseUrl}/v1/catalog/search?q=${encodeURIComponent(trimmed)}&market=${encodeURIComponent(market)}&limit=${encodeURIComponent(String(limit))}`;
    const res = await this.requestWithTimeout(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });

    if (res.status >= 500) {
      throw new CatalogNetworkError(
        'HTTP_5XX',
        `Máy chủ tìm kiếm đang gặp sự cố (${res.status}).`,
        true,
      );
    }
    if (!res.ok) {
      throw new CatalogNetworkError(
        'INVALID_RESPONSE',
        `Tìm kiếm trả mã lỗi ${res.status}.`,
        true,
      );
    }

    try {
      const json = (await res.json()) as { candidates?: CatalogSearchCandidate[] } | CatalogSearchCandidate[];
      if (Array.isArray(json)) {
        return json.slice(0, limit);
      }
      return Array.isArray(json.candidates) ? json.candidates.slice(0, limit) : [];
    } catch {
      throw new CatalogNetworkError(
        'INVALID_RESPONSE',
        'Kết quả tìm kiếm từ máy chủ không đúng định dạng JSON.',
        true,
      );
    }
  }

  async getProductById(productId: string, market = 'VN'): Promise<CatalogLookupResponse> {
    const url = `${this.baseUrl}/v1/catalog/products/${encodeURIComponent(productId)}?market=${encodeURIComponent(market)}`;
    const res = await this.requestWithTimeout(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });

    if (res.status === 404 || res.status === 410) {
      return this.buildNotFoundPayload('00000000000000', market);
    }
    if (res.status >= 500) {
      throw new CatalogNetworkError(
        'HTTP_5XX',
        `Máy chủ catalog đang gặp sự cố (${res.status}).`,
        true,
      );
    }
    if (!res.ok) {
      throw new CatalogNetworkError(
        'INVALID_RESPONSE',
        `Lỗi tải chi tiết sản phẩm (${res.status}).`,
        true,
      );
    }

    try {
      const json = (await res.json()) as Partial<CatalogLookupResponse>;
      return this.normalizeServerPayload(
        json,
        json.gtin14 ?? '00000000000000',
        market,
        res.headers?.get?.('ETag'),
      );
    } catch {
      throw new CatalogNetworkError(
        'INVALID_RESPONSE',
        'Chi tiết sản phẩm không đúng định dạng JSON.',
        true,
      );
    }
  }
}
