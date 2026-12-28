import { CatalogLookupResponse, CatalogLookupStatus } from '../app/contracts';

export interface LookupCacheEntry {
  market: string;
  gtin14: string;
  etag: string;
  verified_until: number;
  received_at: number;
  lookup_status: CatalogLookupStatus;
  payload: CatalogLookupResponse;
}

export interface LookupCacheStore {
  get(market: string, gtin14: string): Promise<LookupCacheEntry | null>;
  put(entry: LookupCacheEntry): Promise<void>;
  remove(market: string, gtin14: string): Promise<boolean>;
  list(market?: string): Promise<LookupCacheEntry[]>;
  clear(): Promise<void>;
  expireAllForTesting?(nowEpochSec?: number): Promise<number>;
}

const ALLOWED_CACHE_STATUSES = new Set<CatalogLookupStatus>([
  'found',
  'ambiguous',
  'needs_verification',
  'not_found',
]);

/**
 * Enforce the exact constraints of `lookup_cache` in `database/sqlite/001_device.sql`.
 */
export function validateCacheEntry(entry: LookupCacheEntry): void {
  if (!entry.market || typeof entry.market !== 'string') {
    throw new Error('lookup_cache: market must be a non-empty string');
  }
  if (!/^\d{14}$/.test(entry.gtin14)) {
    throw new Error(`lookup_cache: gtin14 must be 14 ASCII digits, got "${entry.gtin14}"`);
  }
  if (typeof entry.etag !== 'string') {
    throw new Error('lookup_cache: etag must be a string');
  }
  if (!Number.isInteger(entry.verified_until) || !Number.isInteger(entry.received_at)) {
    throw new Error('lookup_cache: verified_until and received_at must be integer Unix seconds');
  }
  if (!ALLOWED_CACHE_STATUSES.has(entry.lookup_status)) {
    throw new Error(`lookup_cache: invalid lookup_status "${String(entry.lookup_status)}"`);
  }
  if (!entry.payload || typeof entry.payload !== 'object') {
    throw new Error('lookup_cache: payload must be a serializable JSON object');
  }
}

export class MemoryLookupCacheStore implements LookupCacheStore {
  private readonly rows = new Map<string, string>();

  private key(market: string, gtin14: string): string {
    return `${market}:${gtin14}`;
  }

  async get(market: string, gtin14: string): Promise<LookupCacheEntry | null> {
    const raw = this.rows.get(this.key(market, gtin14));
    if (!raw) {
      return null;
    }
    return JSON.parse(raw) as LookupCacheEntry;
  }

  async put(entry: LookupCacheEntry): Promise<void> {
    validateCacheEntry(entry);
    const serialized = JSON.stringify(entry);
    // Validate JSON round-trip just like SQLite CHECK(json_valid(payload))
    JSON.parse(serialized);
    this.rows.set(this.key(entry.market, entry.gtin14), serialized);
  }

  async remove(market: string, gtin14: string): Promise<boolean> {
    return this.rows.delete(this.key(market, gtin14));
  }

  async list(market?: string): Promise<LookupCacheEntry[]> {
    const items: LookupCacheEntry[] = [];
    for (const raw of this.rows.values()) {
      const parsed = JSON.parse(raw) as LookupCacheEntry;
      if (!market || parsed.market === market) {
        items.push(parsed);
      }
    }
    return items.sort((a, b) => b.received_at - a.received_at);
  }

  async clear(): Promise<void> {
    this.rows.clear();
  }

  async expireAllForTesting(nowEpochSec = Math.floor(Date.now() / 1000)): Promise<number> {
    const expiredAt = nowEpochSec - 60;
    let updated = 0;
    for (const [k, raw] of this.rows.entries()) {
      const parsed = JSON.parse(raw) as LookupCacheEntry;
      parsed.verified_until = expiredAt;
      this.rows.set(k, JSON.stringify(parsed));
      updated += 1;
    }
    return updated;
  }
}
