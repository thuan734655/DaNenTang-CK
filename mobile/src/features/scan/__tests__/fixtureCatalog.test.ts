import { FixtureCatalogAdapter } from '../fixtureCatalog';

describe('FixtureCatalogAdapter (demo/catalog.json parity)', () => {
  const adapter = new FixtureCatalogAdapter();

  test('returns found for oat-original with zero missing fields', async () => {
    const res = await adapter.lookupByGtin14('02000000000015', 'VN');
    expect(res.status).toBe('found');
    expect(res.product?.id).toBe('oat-original');
    expect(res.missing_fields).toEqual([]);
  });

  test('returns found with missing sodium_mg for rice-partial', async () => {
    const res = await adapter.lookupByGtin14('02000000000022', 'VN');
    expect(res.status).toBe('found');
    expect(res.product?.id).toBe('rice-partial');
    expect(res.product?.nutrients.sodium_mg).toBeNull();
    expect(res.missing_fields).toEqual(['sodium_mg']);
  });

  test('distinguishes explicit "0" from missing null in no-sodium', async () => {
    const res = await adapter.lookupByGtin14('02000000000084', 'VN');
    expect(res.status).toBe('found');
    expect(res.product?.nutrients.sodium_mg).toBe('0');
    expect(res.missing_fields).toEqual([]);
  });

  test('returns needs_verification for oat-verify', async () => {
    const res = await adapter.lookupByGtin14('02000000000046', 'VN');
    expect(res.status).toBe('needs_verification');
    expect(res.product?.id).toBe('oat-verify');
  });

  test('hides draft products (oat-draft) and unknown GTIN as not_found', async () => {
    const draftRes = await adapter.lookupByGtin14('02000000000077', 'VN');
    expect(draftRes.status).toBe('not_found');
    expect(draftRes.product).toBeNull();

    const unknownRes = await adapter.lookupByGtin14('02000000000992', 'VN');
    expect(unknownRes.status).toBe('not_found');
  });

  test('supports Vietnamese search with/without diacritics and excludes oat-draft', async () => {
    const accented = await adapter.searchByName('Bánh yến mạch', 'VN', 5);
    expect(accented.map((c) => c.id)).toEqual(
      expect.arrayContaining(['oat-original', 'oat-cocoa', 'oat-verify']),
    );
    expect(accented.map((c) => c.id)).not.toContain('oat-draft');

    const unaccented = await adapter.searchByName('banh yen mach', 'VN', 5);
    expect(unaccented.map((c) => c.id)).toEqual(
      expect.arrayContaining(['oat-original', 'oat-cocoa', 'oat-verify']),
    );
    expect(unaccented.map((c) => c.id)).not.toContain('oat-draft');

    const rice = await adapter.searchByName('banh gao rong bien', 'VN', 5);
    expect(rice.map((c) => c.id)).toContain('rice-partial');
  });

  test('TC-24: typo query "banh yen mạch cacoa" ranks oat-cocoa first with original display name and getProductById loads exact SKU', async () => {
    const hits = await adapter.searchByName('banh yen mạch cacoa', 'VN', 5);
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0].id).toBe('oat-cocoa');
    expect(hits[0].name).toBe('Bánh yến mạch vị cacao');

    const singleWordTypo = await adapter.searchByName('cacoa', 'VN', 5);
    expect(singleWordTypo[0]?.id).toBe('oat-cocoa');

    const byId = await adapter.getProductById('oat-cocoa', 'VN');
    expect(byId.status).toBe('found');
    expect(byId.product?.id).toBe('oat-cocoa');
    expect(byId.product?.gtin14).toBe('02000000000039');

    const draftById = await adapter.getProductById('oat-draft', 'VN');
    expect(draftById.status).toBe('not_found');
  });
});
