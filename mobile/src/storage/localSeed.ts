import { CatalogLookupResponse } from '../app/contracts';
import { defaultLookupCacheStore } from '../app/moduleRegistry';
import { LOCAL_TEST_PRODUCTS } from '../features/scan/fixtureCatalog';
import { sqliteProfileModule } from './sqliteProfiles';

let seedRunPromise: Promise<{ profiles: number; cachedLocalProducts: number }> | null = null;

/**
 * Ensures the 4-member family dataset (Ba, Mẹ, Con trai, Con gái) and user-supplied
 * test products (Lotte Xylitol Lime Mint 8934677000341) exist in SQLite on first boot
 * so both offline camera scans and family evaluations work out of the box.
 */
export async function ensureLocalDevDatabaseSeeded(): Promise<{
  profiles: number;
  cachedLocalProducts: number;
}> {
  if (!seedRunPromise) {
    seedRunPromise = (async () => {
      const profiles = await sqliteProfileModule.seedDefaultFamilyIfEmpty();
      const nowEpoch = Math.floor(Date.now() / 1000);
      const verifyUntilEpoch = nowEpoch + 7 * 24 * 60 * 60;
      const verifyUntilIso = new Date(verifyUntilEpoch * 1000).toISOString();

      let cachedLocalProducts = 0;
      for (const product of LOCAL_TEST_PRODUCTS) {
        const existing = await defaultLookupCacheStore.get(product.market, product.gtin14);
        const needsRefresh =
          !existing ||
          existing.payload.product?.image_key !== product.image_key ||
          existing.payload.product?.revision !== product.revision;
        if (needsRefresh) {
          const payload: CatalogLookupResponse = {
            status: 'found',
            market: product.market,
            gtin14: product.gtin14,
            label_version: product.revision,
            product,
            candidates: [],
            missing_fields: [],
            evidence: [
              {
                source: product.provenance,
                revision: product.revision,
                field_scope: 'local_seed/all_fields',
              },
            ],
            etag: `W/"local-seed-${product.id}-r${product.revision}"`,
            verify_until: verifyUntilIso,
            source_mode: 'fixture',
          };
          await defaultLookupCacheStore.put({
            market: product.market,
            gtin14: product.gtin14,
            etag: payload.etag,
            verified_until: verifyUntilEpoch,
            received_at: nowEpoch,
            lookup_status: 'found',
            payload,
          });
        }
        cachedLocalProducts += 1;
      }

      return { profiles, cachedLocalProducts };
    })();
  }
  return seedRunPromise;
}
