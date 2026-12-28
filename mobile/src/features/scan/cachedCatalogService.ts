import {
  CatalogLookupResponse,
  CatalogLookupStatus,
  CatalogNetworkErrorInfo,
  CatalogSearchCandidate,
} from '../../app/contracts';
import { LookupCacheEntry, LookupCacheStore } from '../../storage/lookupCache';
import {
  CatalogAdapter,
  CatalogNetworkError,
  CatalogSearchMetaResult,
} from './catalogTypes';
import { scoreProductQuery } from './searchRanking';

export interface CachedCatalogServiceOptions {
  upstream: CatalogAdapter;
  cacheStore: LookupCacheStore;
  isOnline?: () => boolean;
  nowMs?: () => number;
}

function parseIsoEpochSec(iso: string | undefined, fallbackEpochSec: number): number {
  if (!iso) return fallbackEpochSec;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : fallbackEpochSec;
}

function isCatalogCacheableStatus(status: CatalogLookupResponse['status']): status is CatalogLookupStatus {
  return (
    status === 'found' ||
    status === 'ambiguous' ||
    status === 'needs_verification' ||
    status === 'not_found'
  );
}

export class CachedCatalogService implements CatalogAdapter {
  readonly mode = 'cached' as const;
  private readonly upstream: CatalogAdapter;
  private readonly cacheStore: LookupCacheStore;
  private onlineFlag = true;
  private readonly externalIsOnline?: () => boolean;
  private readonly nowMs: () => number;

  constructor(options: CachedCatalogServiceOptions) {
    this.upstream = options.upstream;
    this.cacheStore = options.cacheStore;
    this.externalIsOnline = options.isOnline;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  getCacheStore(): LookupCacheStore {
    return this.cacheStore;
  }

  getOnline(): boolean {
    return this.externalIsOnline ? this.externalIsOnline() : this.onlineFlag;
  }

  setOnline(online: boolean): void {
    this.onlineFlag = online;
  }

  /**
   * Non-blocking fresh cache peek for Stale-While-Revalidate UX on repeated scans.
   * Returns a fresh cached lookup without network latency, or null on miss/expiry.
   */
  async peekFreshCache(gtin14: string, market = 'VN'): Promise<CatalogLookupResponse | null> {
    const cached = await this.cacheStore.get(market, gtin14);
    if (!cached || !cached.payload?.product) {
      return null;
    }
    const nowEpoch = Math.floor(this.nowMs() / 1000);
    if (cached.verified_until <= nowEpoch) {
      return null;
    }
    if (cached.lookup_status !== 'found' && cached.lookup_status !== 'needs_verification') {
      return null;
    }
    const verifiedIso = new Date(cached.verified_until * 1000).toISOString();
    const receivedIso = new Date(cached.received_at * 1000).toISOString();
    return {
      ...cached.payload,
      status: cached.lookup_status,
      source_mode: 'cache',
      cache_state: 'cache_valid',
      cache_verified_until: verifiedIso,
      cache_received_at: receivedIso,
      verify_until: verifiedIso,
      network_error: null,
    };
  }

  private resolveFromCacheOnOfflineOrError(
    cached: LookupCacheEntry | null,
    gtin14: string,
    market: string,
    networkError: CatalogNetworkErrorInfo,
  ): CatalogLookupResponse {
    const nowEpoch = Math.floor(this.nowMs() / 1000);

    if (!cached) {
      return {
        status: 'network_error',
        market,
        gtin14,
        label_version: null,
        product: null,
        candidates: [],
        missing_fields: [],
        evidence: [],
        etag: '',
        verify_until: '',
        source_mode: 'cache',
        cache_state: 'offline_miss',
        cache_verified_until: null,
        cache_received_at: null,
        network_error: networkError,
      };
    }

    const isFresh = cached.verified_until > nowEpoch;
    const basePayload = cached.payload;
    const verifiedIso = new Date(cached.verified_until * 1000).toISOString();
    const receivedIso = new Date(cached.received_at * 1000).toISOString();

    if (isFresh) {
      return {
        ...basePayload,
        source_mode: 'cache',
        cache_state: 'cache_valid',
        cache_verified_until: verifiedIso,
        cache_received_at: receivedIso,
        verify_until: verifiedIso,
        network_error: null,
      };
    }

    if (cached.lookup_status === 'not_found') {
      return {
        status: 'network_error',
        market,
        gtin14,
        label_version: null,
        product: null,
        candidates: [],
        missing_fields: [],
        evidence: [],
        etag: '',
        verify_until: verifiedIso,
        source_mode: 'cache',
        cache_state: 'offline_miss',
        cache_verified_until: verifiedIso,
        cache_received_at: receivedIso,
        network_error: networkError,
      };
    }

    return {
      ...basePayload,
      status: 'needs_verification',
      source_mode: 'cache',
      cache_state: 'cache_expired',
      cache_verified_until: verifiedIso,
      cache_received_at: receivedIso,
      verify_until: verifiedIso,
      network_error: null,
    };
  }

  async lookupByGtin14(gtin14: string, market = 'VN'): Promise<CatalogLookupResponse> {
    const nowEpoch = Math.floor(this.nowMs() / 1000);
    const cached = await this.cacheStore.get(market, gtin14);

    if (!this.getOnline()) {
      return this.resolveFromCacheOnOfflineOrError(cached, gtin14, market, {
        code: 'OFFLINE',
        message: 'Thiết bị đang ngoại tuyến và mã này chưa được lưu sẵn trên máy.',
        retryable: true,
      });
    }

    try {
      const raw = this.upstream.lookupRawByGtin14
        ? await this.upstream.lookupRawByGtin14(gtin14, {
            market,
            ifNoneMatch: cached?.etag || undefined,
          })
        : {
            kind: 'response' as const,
            httpStatus: 200 as const,
            response: await this.upstream.lookupByGtin14(gtin14, market),
          };

      if (raw.kind === 'invalid_code') {
        return {
          status: 'network_error',
          market,
          gtin14,
          label_version: null,
          product: null,
          candidates: [],
          missing_fields: [],
          evidence: [],
          etag: '',
          verify_until: '',
          source_mode: this.upstream.mode === 'api' ? 'api' : 'fixture',
          cache_state: 'live',
          network_error: {
            code: 'INVALID_CODE_422',
            message: raw.message,
            retryable: false,
          },
        };
      }

      if (raw.kind === 'not_modified') {
        if (!cached) {
          // Unexpected 304 without cached entry — fall back to unconditional lookup
          const fresh = await this.upstream.lookupByGtin14(gtin14, market);
          return this.handleLiveResponse(fresh, cached, nowEpoch);
        }

        const updatedVerifiedUntil = parseIsoEpochSec(
          raw.verify_until,
          cached.verified_until,
        );
        const updatedEntry: LookupCacheEntry = {
          ...cached,
          etag: raw.etag || cached.etag,
          verified_until: updatedVerifiedUntil,
          received_at: nowEpoch,
          payload: {
            ...cached.payload,
            etag: raw.etag || cached.etag,
            verify_until: new Date(updatedVerifiedUntil * 1000).toISOString(),
          },
        };
        await this.cacheStore.put(updatedEntry);

        const isStillFresh = updatedVerifiedUntil > nowEpoch;
        return {
          ...updatedEntry.payload,
          status: isStillFresh ? cached.lookup_status : 'needs_verification',
          source_mode: 'cache',
          cache_state: isStillFresh ? 'cache_revalidated' : 'cache_expired',
          cache_verified_until: new Date(updatedVerifiedUntil * 1000).toISOString(),
          cache_received_at: new Date(nowEpoch * 1000).toISOString(),
          network_error: null,
        };
      }

      return this.handleLiveResponse(raw.response, cached, nowEpoch);
    } catch (error) {
      const info: CatalogNetworkErrorInfo =
        error instanceof CatalogNetworkError
          ? error.toInfo()
          : {
              code: 'NETWORK_FAILURE',
              message: error instanceof Error ? error.message : 'Lỗi kết nối mạng.',
              retryable: true,
            };
      return this.resolveFromCacheOnOfflineOrError(cached, gtin14, market, info);
    }
  }

  private async handleLiveResponse(
    response: CatalogLookupResponse,
    existingCache: LookupCacheEntry | null,
    nowEpoch: number,
  ): Promise<CatalogLookupResponse> {
    if (response.status === 'not_found') {
      const hadCached = Boolean(existingCache);
      const removed = hadCached
        ? await this.cacheStore.remove(response.market, response.gtin14)
        : false;
      return {
        ...response,
        cache_state: removed ? 'cache_invalidated' : 'live',
        cached_entry_invalidated: removed,
        network_error: null,
      };
    }

    if (isCatalogCacheableStatus(response.status)) {
      const verifiedUntilEpoch = parseIsoEpochSec(
        response.verify_until,
        nowEpoch + 24 * 60 * 60,
      );
      await this.cacheStore.put({
        market: response.market,
        gtin14: response.gtin14,
        etag: response.etag ?? '',
        verified_until: verifiedUntilEpoch,
        received_at: nowEpoch,
        lookup_status: response.status,
        payload: response,
      });

      return {
        ...response,
        cache_state: 'live',
        cache_verified_until: new Date(verifiedUntilEpoch * 1000).toISOString(),
        cache_received_at: new Date(nowEpoch * 1000).toISOString(),
        cached_entry_invalidated: false,
        network_error: null,
      };
    }

    return response;
  }

  async getProductById(productId: string, market = 'VN'): Promise<CatalogLookupResponse> {
    const nowEpoch = Math.floor(this.nowMs() / 1000);

    if (this.getOnline()) {
      try {
        const res = await this.upstream.getProductById(productId, market);
        if (
          (res.status === 'found' || res.status === 'needs_verification') &&
          /^\d{14}$/.test(res.gtin14)
        ) {
          const existing = await this.cacheStore.get(market, res.gtin14);
          // Never clobber an `ambiguous` multi-SKU cache entry when loading one selected variant
          if (!existing || existing.lookup_status !== 'ambiguous') {
            const verifiedUntilEpoch = parseIsoEpochSec(
              res.verify_until,
              nowEpoch + 24 * 60 * 60,
            );
            await this.cacheStore.put({
              market,
              gtin14: res.gtin14,
              etag: res.etag ?? '',
              verified_until: verifiedUntilEpoch,
              received_at: nowEpoch,
              lookup_status: res.status,
              payload: res,
            });
          }
          return {
            ...res,
            cache_state: 'live',
            network_error: null,
          };
        }

        if (res.status === 'not_found') {
          const cachedEntries = await this.cacheStore.list(market);
          let invalidated = false;
          for (const entry of cachedEntries) {
            if (
              entry.lookup_status !== 'ambiguous' &&
              entry.payload.product?.id === productId
            ) {
              const removed = await this.cacheStore.remove(market, entry.gtin14);
              invalidated = invalidated || removed;
            }
          }
          return {
            ...res,
            cache_state: invalidated ? 'cache_invalidated' : 'live',
            cached_entry_invalidated: invalidated,
            network_error: null,
          };
        }

        return res;
      } catch (error) {
        const fallback = await this.findCachedProductById(productId, market, nowEpoch);
        if (fallback) {
          return fallback;
        }
        return this.resolveFromCacheOnOfflineOrError(null, '00000000000000', market, {
          code: error instanceof CatalogNetworkError ? error.code : 'NETWORK_FAILURE',
          message:
            error instanceof Error
              ? error.message
              : 'Không thể tải sản phẩm do mất kết nối.',
          retryable: true,
        });
      }
    }

    const cachedHit = await this.findCachedProductById(productId, market, nowEpoch);
    if (cachedHit) {
      return cachedHit;
    }

    return this.resolveFromCacheOnOfflineOrError(null, '00000000000000', market, {
      code: 'OFFLINE',
      message: 'Thiết bị đang ngoại tuyến và sản phẩm này chưa được lưu sẵn trên máy.',
      retryable: true,
    });
  }

  private async findCachedProductById(
    productId: string,
    market: string,
    nowEpoch: number,
  ): Promise<CatalogLookupResponse | null> {
    const rows = await this.cacheStore.list(market);
    const match = rows.find((r) => r.payload.product?.id === productId);
    if (!match) {
      return null;
    }
    const isFresh = match.verified_until > nowEpoch;
    const verifiedIso = new Date(match.verified_until * 1000).toISOString();
    const receivedIso = new Date(match.received_at * 1000).toISOString();
    return {
      ...match.payload,
      status: isFresh ? match.lookup_status : 'needs_verification',
      source_mode: 'cache',
      cache_state: isFresh ? 'cache_valid' : 'cache_expired',
      cache_verified_until: verifiedIso,
      cache_received_at: receivedIso,
      verify_until: verifiedIso,
      network_error: null,
    };
  }

  async searchByName(
    query: string,
    market = 'VN',
    limit = 5,
  ): Promise<CatalogSearchCandidate[]> {
    const meta = await this.searchWithMeta(query, market, limit);
    return meta.candidates;
  }

  async searchWithMeta(
    query: string,
    market = 'VN',
    limit = 5,
  ): Promise<CatalogSearchMetaResult> {
    const trimmed = query.trim();
    if (!trimmed) {
      return {
        candidates: [],
        source: this.upstream.mode === 'api' ? 'api' : 'fixture',
      };
    }

    if (this.getOnline()) {
      try {
        const candidates = await this.upstream.searchByName(trimmed, market, limit);
        return {
          candidates,
          source: this.upstream.mode === 'api' ? 'api' : 'fixture',
          network_error: null,
        };
      } catch (error) {
        const cachedCandidates = await this.searchCachedProducts(trimmed, market, limit);
        if (cachedCandidates.length > 0) {
          return {
            candidates: cachedCandidates,
            source: 'cache',
            network_error: null,
          };
        }
        return {
          candidates: [],
          source: 'network_error',
          network_error:
            error instanceof CatalogNetworkError
              ? error.toInfo()
              : {
                  code: 'NETWORK_FAILURE',
                  message:
                    error instanceof Error ? error.message : 'Lỗi kết nối khi tìm kiếm.',
                  retryable: true,
                },
        };
      }
    }

    const cachedCandidates = await this.searchCachedProducts(trimmed, market, limit);
    if (cachedCandidates.length > 0) {
      return {
        candidates: cachedCandidates,
        source: 'cache',
        network_error: null,
      };
    }

    return {
      candidates: [],
      source: 'network_error',
      network_error: {
        code: 'OFFLINE',
        message: 'Đang ngoại tuyến và chưa có sản phẩm phù hợp trong bộ nhớ đệm.',
        retryable: true,
      },
    };
  }

  private async searchCachedProducts(
    query: string,
    market: string,
    limit: number,
  ): Promise<CatalogSearchCandidate[]> {
    const entries = await this.cacheStore.list(market);
    const seenIds = new Set<string>();
    const scored: Array<{ candidate: CatalogSearchCandidate; score: number }> = [];

    for (const entry of entries) {
      const candidatesFromEntry: CatalogSearchCandidate[] = [];
      if (entry.payload.product) {
        const p = entry.payload.product;
        candidatesFromEntry.push({
          id: p.id,
          name: p.name,
          brand: p.brand,
          variant: p.variant,
          pack: p.pack,
          market: p.market,
          gtin14: p.gtin14,
          status: p.status,
          revision: p.revision,
        });
      }
      for (const c of entry.payload.candidates) {
        candidatesFromEntry.push(c);
      }

      for (const c of candidatesFromEntry) {
        if (seenIds.has(c.id)) continue;
        seenIds.add(c.id);
        const score = scoreProductQuery(query, {
          name: c.name,
          brand: c.brand,
          variant: c.variant,
          pack: c.pack,
        });
        if (score > 0) {
          scored.push({ candidate: c, score });
        }
      }
    }

    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((item) => item.candidate);
  }
}
