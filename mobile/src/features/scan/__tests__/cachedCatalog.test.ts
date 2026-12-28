import { MemoryLookupCacheStore } from '../../../storage/lookupCache';
import { CachedCatalogService } from '../cachedCatalogService';
import { FixtureCatalogAdapter } from '../fixtureCatalog';
import { FetchLike, HttpCatalogAdapter } from '../httpCatalogAdapter';
import { isCompleteFoundLookup, ScanSessionController } from '../scanSessionController';

function makeJsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  const headerMap = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
    } as unknown as Headers,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response;
}

describe('SCAN-02 CachedCatalogService, HttpCatalogAdapter & ScanSessionController', () => {
  test('TC-02: repeated scan creates 1 ScanSession, manual fallback gets same revision, bad checksum never hits API', async () => {
    let clockMs = Date.parse('2026-12-15T10:00:00Z');
    const upstream = new FixtureCatalogAdapter();
    const lookupSpy = jest.spyOn(upstream, 'lookupRawByGtin14');

    const cacheStore = new MemoryLookupCacheStore();
    const cachedService = new CachedCatalogService({
      upstream,
      cacheStore,
      nowMs: () => clockMs,
    });
    const controller = new ScanSessionController({
      catalog: cachedService,
      nowMs: () => clockMs,
    });

    // 1. Scan oat-original twice in the same active turn
    const first = await controller.scanBarcode({
      rawData: '2000000000015',
      rawType: 'ean13',
      source: 'camera',
    });
    expect(first.kind).toBe('resolved');
    expect(first.shouldNavigateToResults).toBe(true);
    expect(first.session?.lookup?.product?.id).toBe('oat-original');
    expect(first.session?.label_revision).toBe(1);
    expect(lookupSpy).toHaveBeenCalledTimes(1);

    clockMs += 1500;
    const second = await controller.scanBarcode({
      rawData: '2000000000015',
      rawType: 'ean13',
      source: 'camera',
    });
    expect(second.kind).toBe('deduplicated');
    expect(second.session?.scan_id).toBe(first.session?.scan_id);
    expect(second.session?.duplicateCount).toBe(1);
    expect(second.shouldNavigateToResults).toBe(true);
    expect(lookupSpy).toHaveBeenCalledTimes(1);

    // 2. Deny camera, reset turn, enter same code manually -> same label_version
    controller.resetSession();
    const manual = await controller.scanBarcode({
      rawData: '2000000000015',
      rawType: 'manual',
      source: 'manual',
    });
    expect(manual.kind).toBe('resolved');
    expect(manual.session?.lookup?.label_version).toBe(first.session?.label_revision);
    expect(manual.session?.lookup?.product?.id).toBe('oat-original');
    expect(lookupSpy).toHaveBeenCalledTimes(2);

    // 3. Invalid checksum code never reaches upstream API
    const invalid = await controller.scanBarcode({
      rawData: '2000000000016',
      rawType: 'manual',
      source: 'manual',
    });
    expect(invalid.kind).toBe('invalid_code');
    expect(invalid.normalization.errorCode).toBe('INVALID_CHECKSUM');
    expect(lookupSpy).toHaveBeenCalledTimes(2);
  });

  test('TC-12 & AD-TC-02: offline valid cache, expired cache -> needs_verification, offline miss -> network_error, withdrawal invalidates cache', async () => {
    let clockMs = Date.parse('2026-12-15T10:00:00Z');
    const upstream = new FixtureCatalogAdapter({
      verifyTtlSeconds: 3600,
      nowMs: () => clockMs,
    });
    const cacheStore = new MemoryLookupCacheStore();
    const service = new CachedCatalogService({
      upstream,
      cacheStore,
      nowMs: () => clockMs,
    });

    // Populate cache online
    const onlineHit = await service.lookupByGtin14('02000000000015', 'VN');
    expect(onlineHit.status).toBe('found');
    expect(onlineHit.cache_state).toBe('live');

    const stored = await cacheStore.get('VN', '02000000000015');
    expect(stored).not.toBeNull();
    expect(stored?.etag).toBe('W/"fixture-oat-original-r1"');

    // Go offline while cache is still valid (+10 minutes)
    service.setOnline(false);
    clockMs += 10 * 60 * 1000;
    const offlineValid = await service.lookupByGtin14('02000000000015', 'VN');
    expect(offlineValid.status).toBe('found');
    expect(offlineValid.source_mode).toBe('cache');
    expect(offlineValid.cache_state).toBe('cache_valid');
    expect(offlineValid.product?.id).toBe('oat-original');

    // Advance past verified_until while offline -> needs_verification
    clockMs += 2 * 60 * 60 * 1000;
    const offlineExpired = await service.lookupByGtin14('02000000000015', 'VN');
    expect(offlineExpired.status).toBe('needs_verification');
    expect(offlineExpired.source_mode).toBe('cache');
    expect(offlineExpired.cache_state).toBe('cache_expired');

    // Offline cache miss on an uncached code -> network_error (NOT not_found)
    const offlineMiss = await service.lookupByGtin14('02000000000084', 'VN');
    expect(offlineMiss.status).toBe('network_error');
    expect(offlineMiss.cache_state).toBe('offline_miss');
    expect(offlineMiss.network_error?.code).toBe('OFFLINE');

    // Come back online and simulate Web Admin withdrawing oat-original
    service.setOnline(true);
    upstream.setProductStatus('oat-original', 'withdrawn');
    const afterWithdraw = await service.lookupByGtin14('02000000000015', 'VN');
    expect(afterWithdraw.status).toBe('not_found');
    expect(afterWithdraw.cached_entry_invalidated).toBe(true);
    expect(afterWithdraw.cache_state).toBe('cache_invalidated');
    expect(await cacheStore.get('VN', '02000000000015')).toBeNull();
  });

  test('HttpCatalogAdapter sends If-None-Match, handles 304/410/422/500/network failures cleanly', async () => {
    let clockMs = Date.parse('2026-12-15T10:00:00Z');
    const seenHeaders: Array<Record<string, string>> = [];
    let nextResponder: () => Promise<Response>;

    const mockFetch: FetchLike = async (_url, init) => {
      seenHeaders.push((init?.headers as Record<string, string>) ?? {});
      return nextResponder();
    };

    const http = new HttpCatalogAdapter({
      baseUrl: 'https://api.nutriguard.test',
      timeoutMs: 2000,
      fetchFn: mockFetch,
    });
    const cacheStore = new MemoryLookupCacheStore();
    const service = new CachedCatalogService({
      upstream: http,
      cacheStore,
      nowMs: () => clockMs,
    });

    // Invalid GTIN never hits fetchFn
    const badRes = await http.lookupRawByGtin14('bad-code');
    expect(badRes.kind).toBe('invalid_code');
    expect(seenHeaders).toHaveLength(0);

    // 200 OK caches product and etag
    nextResponder = async () =>
      makeJsonResponse(
        200,
        {
          status: 'found',
          market: 'VN',
          gtin14: '02000000000015',
          label_version: 1,
          product: {
            id: 'oat-original',
            status: 'published',
            revision: 1,
            name: 'Bánh yến mạch vị nguyên bản',
            brand: 'NutriGuard Demo',
            variant: 'nguyen-ban',
            pack: '180 g',
            market: 'VN',
            gtin13: '2000000000015',
            gtin14: '02000000000015',
            ingredients: 'Yến mạch',
            declared_allergens: [],
            measure_basis: { amount: '100', unit: 'g' },
            nutrients: { sodium_mg: '400' },
            provenance: 'api-v1',
          },
          missing_fields: [],
          evidence: [],
          etag: 'W/"api-r1"',
          verify_until: '2026-12-15T11:00:00Z',
        },
        { ETag: 'W/"api-r1"' },
      );

    const first = await service.lookupByGtin14('02000000000015', 'VN');
    expect(first.status).toBe('found');
    expect(first.etag).toBe('W/"api-r1"');

    // Second call sends If-None-Match and receives 304 Not Modified with extended verify_until
    clockMs += 30 * 60 * 1000;
    nextResponder = async () =>
      makeJsonResponse(
        304,
        '',
        {
          ETag: 'W/"api-r1"',
          'X-Verify-Until': '2026-12-15T13:00:00Z',
        },
      );

    const revalidated = await service.lookupByGtin14('02000000000015', 'VN');
    expect(seenHeaders[1]['If-None-Match']).toBe('W/"api-r1"');
    expect(revalidated.status).toBe('found');
    expect(revalidated.cache_state).toBe('cache_revalidated');

    // Simulate HTTP 500 -> transparently serves valid cache rather than crashing
    nextResponder = async () => makeJsonResponse(500, { detail: 'Internal error' });
    const degraded = await service.lookupByGtin14('02000000000015', 'VN');
    expect(degraded.status).toBe('found');
    expect(degraded.cache_state).toBe('cache_valid');

    // Simulate HTTP 410 Gone (withdrawn) -> invalidates cache immediately
    nextResponder = async () => makeJsonResponse(410, { detail: 'withdrawn' });
    const gone = await service.lookupByGtin14('02000000000015', 'VN');
    expect(gone.status).toBe('not_found');
    expect(gone.cached_entry_invalidated).toBe(true);
    expect(await cacheStore.get('VN', '02000000000015')).toBeNull();
  });

  test('TC-24: ambiguous multi-variant GTIN never auto-merges, survives cache, and selecting variant loads exact SKU', async () => {
    const upstream = new FixtureCatalogAdapter();
    upstream.upsertProduct({
      id: 'oat-original-export',
      status: 'published',
      revision: 2,
      name: 'Bánh yến mạch vị nguyên bản (Bản xuất khẩu)',
      brand: 'NutriGuard Demo',
      variant: 'xuat-khau',
      pack: '200 g',
      market: 'VN',
      gtin13: '2000000000015',
      gtin14: '02000000000015',
      ingredients: 'Yến mạch',
      declared_allergens: [],
      measure_basis: { amount: '100', unit: 'g' },
      nutrients: { sodium_mg: '380', carbohydrate_g: '58', protein_g: '9' },
      provenance: 'synthetic-demo-v1',
    });

    const cacheStore = new MemoryLookupCacheStore();
    const service = new CachedCatalogService({ upstream, cacheStore });
    const controller = new ScanSessionController({ catalog: service });

    const scanRes = await controller.scanBarcode({
      rawData: '2000000000015',
      rawType: 'ean13',
      source: 'camera',
    });

    expect(scanRes.session?.lookup?.status).toBe('ambiguous');
    expect(scanRes.session?.lookup?.product).toBeNull();
    expect(scanRes.session?.lookup?.candidates).toHaveLength(2);
    expect(scanRes.shouldNavigateToResults).toBe(false);

    // Ambiguity survives offline cache
    service.setOnline(false);
    const offlineAmbiguous = await service.lookupByGtin14('02000000000015', 'VN');
    expect(offlineAmbiguous.status).toBe('ambiguous');
    expect(offlineAmbiguous.candidates).toHaveLength(2);

    // User selects specific variant online -> loads exact variant WITHOUT overwriting ambiguous GTIN cache
    service.setOnline(true);
    const chosen = scanRes.session!.lookup!.candidates[1];
    const selected = await controller.selectCandidate(chosen, 'disambiguation', 'VN');
    expect(selected.session.selectedProductId).toBe(chosen.id);
    expect(selected.session.lookup?.product?.id).toBe(chosen.id);
    expect(selected.shouldNavigateToResults).toBe(true);

    const cacheAfterSelection = await cacheStore.get('VN', '02000000000015');
    expect(cacheAfterSelection?.lookup_status).toBe('ambiguous');
  });

  test('verified-vn SKUs with unlisted VN electrolytes auto-navigate while core missing sodium still flags OCR', async () => {
    const upstream = new FixtureCatalogAdapter();
    const riceLookup = await upstream.lookupByGtin14('02000000000022', 'VN');
    expect(riceLookup.missing_fields).toEqual(['sodium_mg']);
    expect(isCompleteFoundLookup(riceLookup)).toBe(false);

    const famiLikeLookup = {
      ...riceLookup,
      missing_fields: ['potassium_mg', 'phosphorus_mg', 'saturated_fat_g'],
    };
    expect(isCompleteFoundLookup(famiLikeLookup)).toBe(true);
  });

  test('peekFreshCache returns valid cached lookup immediately and returns null when missed or expired', async () => {
    let clockMs = Date.parse('2026-12-15T10:00:00Z');
    const upstream = new FixtureCatalogAdapter({
      verifyTtlSeconds: 1800,
      nowMs: () => clockMs,
    });
    const cacheStore = new MemoryLookupCacheStore();
    const service = new CachedCatalogService({
      upstream,
      cacheStore,
      nowMs: () => clockMs,
    });

    // Miss before first fetch
    expect(await service.peekFreshCache('02000000000015', 'VN')).toBeNull();

    // Populate cache online
    await service.lookupByGtin14('02000000000015', 'VN');

    // Fresh within TTL
    clockMs += 5 * 60 * 1000;
    const hit = await service.peekFreshCache('02000000000015', 'VN');
    expect(hit).not.toBeNull();
    expect(hit?.status).toBe('found');
    expect(hit?.source_mode).toBe('cache');
    expect(hit?.cache_state).toBe('cache_valid');

    // Expired past TTL
    clockMs += 60 * 60 * 1000;
    expect(await service.peekFreshCache('02000000000015', 'VN')).toBeNull();
  });
});
