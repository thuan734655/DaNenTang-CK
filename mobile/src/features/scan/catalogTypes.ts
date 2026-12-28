import {
  CatalogLookupResponse,
  CatalogNetworkErrorInfo,
  CatalogSearchCandidate,
} from '../../app/contracts';

export interface CatalogLookupOptions {
  market?: string;
  ifNoneMatch?: string;
}

export type CatalogRawLookupResult =
  | {
      kind: 'response';
      httpStatus: 200;
      response: CatalogLookupResponse;
    }
  | {
      kind: 'not_modified';
      httpStatus: 304;
      etag: string;
      verify_until?: string;
    }
  | {
      kind: 'withdrawn';
      httpStatus: 404 | 410;
      response: CatalogLookupResponse;
    }
  | {
      kind: 'invalid_code';
      httpStatus: 422;
      errorCode: 'INVALID_CODE_422';
      message: string;
    };

export interface CatalogSearchMetaResult {
  candidates: CatalogSearchCandidate[];
  source: 'fixture' | 'api' | 'cache' | 'network_error';
  network_error?: CatalogNetworkErrorInfo | null;
}

export class CatalogNetworkError extends Error {
  readonly code: CatalogNetworkErrorInfo['code'];
  readonly retryable: boolean;

  constructor(code: CatalogNetworkErrorInfo['code'], message: string, retryable = true) {
    super(message);
    this.name = 'CatalogNetworkError';
    this.code = code;
    this.retryable = retryable;
  }

  toInfo(): CatalogNetworkErrorInfo {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    };
  }
}

export interface CatalogAdapter {
  readonly mode: 'fixture' | 'api' | 'cached';
  lookupByGtin14(gtin14: string, market?: string): Promise<CatalogLookupResponse>;
  lookupRawByGtin14?(
    gtin14: string,
    options?: CatalogLookupOptions,
  ): Promise<CatalogRawLookupResult>;
  searchByName(query: string, market?: string, limit?: number): Promise<CatalogSearchCandidate[]>;
  getProductById(productId: string, market?: string): Promise<CatalogLookupResponse>;
}
