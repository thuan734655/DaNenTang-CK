import { CatalogLookupResponse, CatalogLookupStatus } from '../app/contracts';
import { LookupCacheEntry, LookupCacheStore, validateCacheEntry } from './lookupCache';
import { getDeviceDatabase } from './sqliteClient';

interface LookupCacheRow {
  market: string;
  gtin14: string;
  etag: string;
  verified_until: number;
  received_at: number;
  lookup_status: CatalogLookupStatus;
  payload: string;
}

function hydrateRow(row: LookupCacheRow): LookupCacheEntry {
  return {
    market: row.market,
    gtin14: row.gtin14,
    etag: row.etag,
    verified_until: row.verified_until,
    received_at: row.received_at,
    lookup_status: row.lookup_status,
    payload: JSON.parse(row.payload) as CatalogLookupResponse,
  };
}

export class SqliteLookupCacheStore implements LookupCacheStore {
  async get(market: string, gtin14: string): Promise<LookupCacheEntry | null> {
    const db = await getDeviceDatabase();
    const row = await db.getFirstAsync<LookupCacheRow>(
      `SELECT market, gtin14, etag, verified_until, received_at, lookup_status, payload
       FROM lookup_cache
       WHERE market = ? AND gtin14 = ?;`,
      market,
      gtin14,
    );
    return row ? hydrateRow(row) : null;
  }

  async put(entry: LookupCacheEntry): Promise<void> {
    validateCacheEntry(entry);
    const db = await getDeviceDatabase();
    const payloadJson = JSON.stringify(entry.payload);
    await db.runAsync(
      `INSERT OR REPLACE INTO lookup_cache
         (market, gtin14, etag, verified_until, received_at, lookup_status, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?);`,
      entry.market,
      entry.gtin14,
      entry.etag,
      entry.verified_until,
      entry.received_at,
      entry.lookup_status,
      payloadJson,
    );
  }

  async remove(market: string, gtin14: string): Promise<boolean> {
    const db = await getDeviceDatabase();
    const res = await db.runAsync(
      'DELETE FROM lookup_cache WHERE market = ? AND gtin14 = ?;',
      market,
      gtin14,
    );
    return res.changes > 0;
  }

  async list(market?: string): Promise<LookupCacheEntry[]> {
    const db = await getDeviceDatabase();
    const rows = market
      ? await db.getAllAsync<LookupCacheRow>(
          `SELECT market, gtin14, etag, verified_until, received_at, lookup_status, payload
           FROM lookup_cache
           WHERE market = ?
           ORDER BY received_at DESC;`,
          market,
        )
      : await db.getAllAsync<LookupCacheRow>(
          `SELECT market, gtin14, etag, verified_until, received_at, lookup_status, payload
           FROM lookup_cache
           ORDER BY received_at DESC;`,
        );
    return rows.map(hydrateRow);
  }

  async clear(): Promise<void> {
    const db = await getDeviceDatabase();
    await db.runAsync('DELETE FROM lookup_cache;');
  }

  async expireAllForTesting(nowEpochSec = Math.floor(Date.now() / 1000)): Promise<number> {
    const db = await getDeviceDatabase();
    const expiredAt = nowEpochSec - 60;
    const res = await db.runAsync('UPDATE lookup_cache SET verified_until = ?;', expiredAt);
    return res.changes;
  }
}
