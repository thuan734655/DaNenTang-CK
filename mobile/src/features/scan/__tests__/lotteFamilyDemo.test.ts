import { fixtureEvaluatorStub } from '../../../domain';
import { fixtureFamilyMembers } from '../../../profile';
import { MemoryLookupCacheStore } from '../../../storage/lookupCache';
import {
  DEFAULT_FAMILY_PROFILES,
  packProfileSnapshot,
  unpackProfileSnapshot,
} from '../../../storage/profileCodec';
import { CachedCatalogService } from '../cachedCatalogService';
import { FixtureCatalogAdapter } from '../fixtureCatalog';
import { normalizeBarcode } from '../gtin';

describe('Lotte Xylitol Lime Mint (8934677000341) & 4-member family profiles', () => {
  const upstream = new FixtureCatalogAdapter({
    includeVerifiedVn: true,
    includeLocalTestProducts: true,
  });
  const cacheStore = new MemoryLookupCacheStore();
  const catalog = new CachedCatalogService({ upstream, cacheStore });

  test('normalizes 8934677000341 and resolves Lotte Xylitol with zero missing label fields', async () => {
    const norm = normalizeBarcode({ rawData: '8934677000341', rawType: 'ean13' });
    expect(norm.valid).toBe(true);
    expect(norm.gtin14).toBe('08934677000341');

    const res = await catalog.lookupByGtin14(norm.gtin14!, 'VN');
    expect(res.status).toBe('found');
    expect(res.missing_fields).toEqual([]);
    expect(res.product?.id).toBe('lotte-xylitol-lime-mint-55g');
    expect(res.product?.nutrients.sodium_mg).toBe('11.6');
    expect(res.product?.nutrients.total_sugars_g).toBe('0.0');
    expect(res.product?.declared_allergens.map((a) => a.id)).toContain('soy');

    // Verify search finds it cleanly
    const byBrand = await catalog.searchByName('lotte xylitol', 'VN', 5);
    expect(byBrand[0]?.id).toBe('lotte-xylitol-lime-mint-55g');

    const byFlavor = await catalog.searchByName('keo gum lime mint', 'VN', 5);
    expect(byFlavor[0]?.id).toBe('lotte-xylitol-lime-mint-55g');
  });

  test('packs & unpacks all 4 family SQLite snapshots with >=28-byte UTF-8 envelope', () => {
    expect(DEFAULT_FAMILY_PROFILES).toHaveLength(4);
    expect(DEFAULT_FAMILY_PROFILES.map((p) => p.avatar_label)).toEqual([
      'Ba',
      'Mẹ',
      'Bo',
      'Bông',
    ]);

    for (const member of DEFAULT_FAMILY_PROFILES) {
      const packed = packProfileSnapshot(member);
      expect(packed.byteLength).toBeGreaterThanOrEqual(28);
      const unpacked = unpackProfileSnapshot(packed);
      expect(unpacked.id).toBe(member.id);
      expect(unpacked.display_name).toBe(member.display_name);
      expect(unpacked.role_label).toBe(member.role_label);
      expect(unpacked.rules).toEqual(member.rules);
    }
  });

  test('evaluates all 4 family members accurately on Lotte Xylitol, Hảo Hảo, and oat-original', async () => {
    const xylitol = (await catalog.lookupByGtin14('08934677000341', 'VN')).product!;
    const xylitolEval = fixtureEvaluatorStub.evaluateFamily(xylitol, fixtureFamilyMembers);
    const byId = (id: string) => xylitolEval.find((o) => o.profile_id === id)!;

    // Ba (sodium 11.6 * 30 / 100 = 3.48 mg -> GREEN)
    expect(byId('family-father').level).toBe('GREEN');
    expect(byId('family-father').summary).toContain('3,48 mg');

    // Mẹ (tracks sugar & GI/GL -> INSUFFICIENT_DATA on GI, shows 0 g sugar)
    expect(byId('family-mother').level).toBe('INSUFFICIENT_DATA');
    expect(byId('family-mother').summary).toContain('Đường tổng số: 0 g');
    expect(byId('family-mother').missing).toEqual(
      expect.arrayContaining(['gi_verified', 'available_carbohydrate_g']),
    );

    // Con trai (allergic to soy/peanut; Xylitol has soy lecithin -> RED)
    expect(byId('family-son').level).toBe('RED');
    expect(byId('family-son').summary).toContain('lecithin đậu nành');

    // Con gái (allergic to milk/fish -> GREEN)
    expect(byId('family-daughter').level).toBe('GREEN');

    // Check oat-original across the same 4 family members
    const oat = (await catalog.lookupByGtin14('02000000000015', 'VN')).product!;
    const oatEval = fixtureEvaluatorStub.evaluateFamily(oat, fixtureFamilyMembers);
    expect(oatEval.find((o) => o.profile_id === 'family-father')?.level).toBe('YELLOW'); // 120 mg Na
    expect(oatEval.find((o) => o.profile_id === 'family-mother')?.level).toBe('INSUFFICIENT_DATA');
    expect(oatEval.find((o) => o.profile_id === 'family-son')?.level).toBe('RED'); // may contain peanut
    expect(oatEval.find((o) => o.profile_id === 'family-daughter')?.level).toBe('GREEN');

    // Check Hảo Hảo (wheat, soy, fish; 1746 mg Na per 74g -> Ba 30g = 707.84 mg RED!)
    const haoHao = (await catalog.lookupByGtin14('08934563184148', 'VN')).product!;
    const haoHaoEval = fixtureEvaluatorStub.evaluateFamily(haoHao, fixtureFamilyMembers);
    expect(haoHaoEval.find((o) => o.profile_id === 'family-father')?.level).toBe('RED');
    expect(haoHaoEval.find((o) => o.profile_id === 'family-son')?.level).toBe('RED');
    expect(haoHaoEval.find((o) => o.profile_id === 'family-daughter')?.level).toBe('RED');
  });
});
