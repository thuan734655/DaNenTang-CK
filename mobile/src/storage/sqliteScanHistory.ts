/**
 * Persistent scan history store (`scan_history` table in SQLite / localStorage on Web).
 * Zero top-level `expo-sqlite` or `react-native` imports so pure Node/Jest suites
 * import cleanly without native bindings.
 */

export interface RecentScanRecord {
  rawCode: string;
  displayCode: string;
  name: string;
  brand?: string;
  pack?: string;
  imageKey?: string;
  scannedAt: number;
}

export interface ScanHistoryStore {
  listRecentScans(limit?: number): Promise<RecentScanRecord[]>;
  upsertRecentScan(item: RecentScanRecord, maxEntries?: number): Promise<RecentScanRecord[]>;
  clearRecentScans(): Promise<void>;
}

export const DEFAULT_SCAN_HISTORY_LIMIT = 20;
const WEB_SCAN_HISTORY_KEY = 'nutriguard_scan_history_v1';

export function mergeAndSortRecentScans(
  items: RecentScanRecord[],
  maxEntries = DEFAULT_SCAN_HISTORY_LIMIT,
): RecentScanRecord[] {
  const byDisplayCode = new Map<string, RecentScanRecord>();
  const sorted = [...items].sort((a, b) => b.scannedAt - a.scannedAt);
  for (const raw of sorted) {
    const displayCode = raw.displayCode?.trim();
    if (!displayCode || byDisplayCode.has(displayCode)) {
      continue;
    }
    byDisplayCode.set(displayCode, {
      rawCode: raw.rawCode,
      displayCode,
      name: raw.name,
      brand: raw.brand || undefined,
      pack: raw.pack || undefined,
      imageKey: raw.imageKey || undefined,
      scannedAt: Number.isFinite(raw.scannedAt) ? raw.scannedAt : Date.now(),
    });
  }
  return Array.from(byDisplayCode.values()).slice(0, Math.max(1, maxEntries));
}

export class InMemoryScanHistoryStore implements ScanHistoryStore {
  private items: RecentScanRecord[] = [];

  async listRecentScans(limit = DEFAULT_SCAN_HISTORY_LIMIT): Promise<RecentScanRecord[]> {
    return mergeAndSortRecentScans(this.items, limit);
  }

  async upsertRecentScan(
    item: RecentScanRecord,
    maxEntries = DEFAULT_SCAN_HISTORY_LIMIT,
  ): Promise<RecentScanRecord[]> {
    this.items = mergeAndSortRecentScans([item, ...this.items], maxEntries);
    return [...this.items];
  }

  async clearRecentScans(): Promise<void> {
    this.items = [];
  }
}

export class WebLocalStorageScanHistoryStore implements ScanHistoryStore {
  private readonly fallback = new InMemoryScanHistoryStore();

  private readRaw(): RecentScanRecord[] {
    if (typeof globalThis.localStorage === 'undefined') {
      return [];
    }
    try {
      const raw = globalThis.localStorage.getItem(WEB_SCAN_HISTORY_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (entry): entry is RecentScanRecord =>
          Boolean(entry) &&
          typeof entry.displayCode === 'string' &&
          typeof entry.rawCode === 'string' &&
          typeof entry.name === 'string' &&
          typeof entry.scannedAt === 'number',
      );
    } catch {
      return [];
    }
  }

  private writeRaw(items: RecentScanRecord[]): void {
    if (typeof globalThis.localStorage !== 'undefined') {
      try {
        globalThis.localStorage.setItem(WEB_SCAN_HISTORY_KEY, JSON.stringify(items));
      } catch {
        // Ignore storage quota errors cleanly
      }
    }
  }

  async listRecentScans(limit = DEFAULT_SCAN_HISTORY_LIMIT): Promise<RecentScanRecord[]> {
    if (typeof globalThis.localStorage === 'undefined') {
      return this.fallback.listRecentScans(limit);
    }
    return mergeAndSortRecentScans(this.readRaw(), limit);
  }

  async upsertRecentScan(
    item: RecentScanRecord,
    maxEntries = DEFAULT_SCAN_HISTORY_LIMIT,
  ): Promise<RecentScanRecord[]> {
    if (typeof globalThis.localStorage === 'undefined') {
      return this.fallback.upsertRecentScan(item, maxEntries);
    }
    const next = mergeAndSortRecentScans([item, ...this.readRaw()], maxEntries);
    this.writeRaw(next);
    return next;
  }

  async clearRecentScans(): Promise<void> {
    if (typeof globalThis.localStorage === 'undefined') {
      return this.fallback.clearRecentScans();
    }
    try {
      globalThis.localStorage.removeItem(WEB_SCAN_HISTORY_KEY);
    } catch {
      this.writeRaw([]);
    }
  }
}

interface SqliteScanHistoryRow {
  display_code: string;
  raw_code: string;
  name: string;
  brand: string | null;
  pack: string | null;
  image_key: string | null;
  scanned_at: number;
}

export class ExpoSqliteScanHistoryStore implements ScanHistoryStore {
  private readonly fallback = new InMemoryScanHistoryStore();
  private schemaReady = false;

  private async getDb() {
    const { getDeviceDatabase } = await import('./sqliteClient');
    const db = await getDeviceDatabase();
    if (!this.schemaReady) {
      // Create lazily so locked base DDL in 001_device.sql stays unchanged (`CAT-06`).
      await db.execAsync(`
        CREATE TABLE IF NOT EXISTS scan_history (
          display_code TEXT PRIMARY KEY,
          raw_code     TEXT NOT NULL,
          name         TEXT NOT NULL,
          brand        TEXT,
          pack         TEXT,
          image_key    TEXT,
          scanned_at   INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_scan_history_scanned_at
          ON scan_history (scanned_at DESC);
      `);
      this.schemaReady = true;
    }
    return db;
  }

  async listRecentScans(limit = DEFAULT_SCAN_HISTORY_LIMIT): Promise<RecentScanRecord[]> {
    try {
      const db = await this.getDb();
      const rows = await db.getAllAsync<SqliteScanHistoryRow>(
        `SELECT display_code, raw_code, name, brand, pack, image_key, scanned_at
           FROM scan_history
          ORDER BY scanned_at DESC
          LIMIT ?;`,
        Math.max(1, limit),
      );
      return rows.map((row) => ({
        displayCode: row.display_code,
        rawCode: row.raw_code,
        name: row.name,
        brand: row.brand ?? undefined,
        pack: row.pack ?? undefined,
        imageKey: row.image_key ?? undefined,
        scannedAt: row.scanned_at,
      }));
    } catch {
      return this.fallback.listRecentScans(limit);
    }
  }

  async upsertRecentScan(
    item: RecentScanRecord,
    maxEntries = DEFAULT_SCAN_HISTORY_LIMIT,
  ): Promise<RecentScanRecord[]> {
    const cap = Math.max(1, maxEntries);
    try {
      const db = await this.getDb();
      await db.withExclusiveTransactionAsync(async (txn) => {
        await txn.runAsync(
          `INSERT INTO scan_history (display_code, raw_code, name, brand, pack, image_key, scanned_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(display_code) DO UPDATE SET
             raw_code = excluded.raw_code,
             name = excluded.name,
             brand = excluded.brand,
             pack = excluded.pack,
             image_key = excluded.image_key,
             scanned_at = excluded.scanned_at;`,
          item.displayCode,
          item.rawCode,
          item.name,
          item.brand ?? null,
          item.pack ?? null,
          item.imageKey ?? null,
          item.scannedAt,
        );
        await txn.runAsync(
          `DELETE FROM scan_history
            WHERE display_code NOT IN (
              SELECT display_code FROM scan_history ORDER BY scanned_at DESC LIMIT ?
            );`,
          cap,
        );
      });
      return this.listRecentScans(cap);
    } catch {
      return this.fallback.upsertRecentScan(item, cap);
    }
  }

  async clearRecentScans(): Promise<void> {
    try {
      const db = await this.getDb();
      await db.runAsync('DELETE FROM scan_history;');
    } catch {
      await this.fallback.clearRecentScans();
    }
  }
}

export function createDefaultScanHistoryStore(): ScanHistoryStore {
  const isBrowser =
    typeof window !== 'undefined' &&
    typeof window.document !== 'undefined' &&
    typeof globalThis.localStorage !== 'undefined';
  if (isBrowser) {
    return new WebLocalStorageScanHistoryStore();
  }
  const isNodeJest =
    typeof process !== 'undefined' &&
    Boolean(process.versions?.node) &&
    typeof navigator === 'undefined';
  if (isNodeJest) {
    return new InMemoryScanHistoryStore();
  }
  return new ExpoSqliteScanHistoryStore();
}

export const defaultScanHistoryStore = createDefaultScanHistoryStore();
