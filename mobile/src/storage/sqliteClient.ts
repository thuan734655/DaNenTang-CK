import * as SQLite from 'expo-sqlite';

import { SqliteProbeResult } from '../app/contracts';
import { DEVICE_SCHEMA_STATEMENTS, DEVICE_SCHEMA_VERSION } from './sqliteSchema';

const DB_NAME = 'nutriguard_dev.db';
let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

export async function getDeviceDatabase(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await SQLite.openDatabaseAsync(DB_NAME);
      await db.execAsync('PRAGMA foreign_keys = ON;');
      const versionRow = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version;');
      const currentVersion = versionRow?.user_version ?? 0;

      if (currentVersion < DEVICE_SCHEMA_VERSION) {
        await db.withExclusiveTransactionAsync(async (txn) => {
          for (const stmt of DEVICE_SCHEMA_STATEMENTS) {
            await txn.execAsync(stmt);
          }
          await txn.execAsync(`PRAGMA user_version = ${DEVICE_SCHEMA_VERSION};`);
        });
      }
      return db;
    })();
  }
  return dbPromise;
}

export async function runSqliteProbe(): Promise<SqliteProbeResult> {
  const startedAt = Date.now();
  try {
    const db = await getDeviceDatabase();
    const versionRow = await db.getFirstAsync<{ sqlite_version: string }>(
      'SELECT sqlite_version() AS sqlite_version;',
    );
    const userVerRow = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version;');
    const tableRows = await db.getAllAsync<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%';",
    );

    const syntheticBlob = new Uint8Array(32);
    for (let i = 0; i < syntheticBlob.length; i += 1) {
      syntheticBlob[i] = (i * 7 + 13) & 0xff;
    }

    const probeProfileId = 'scan01-probe-profile';
    const probeGtin = '02000000009995';
    const probePayload = JSON.stringify({ id: 'scan01-probe-sku', probe: true });

    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.runAsync(
        `INSERT OR REPLACE INTO lookup_cache (market, gtin14, etag, verified_until, received_at, lookup_status, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?);`,
        'VN',
        probeGtin,
        'W/"scan01-probe"',
        Math.floor(Date.now() / 1000) + 3600,
        Math.floor(Date.now() / 1000),
        'found',
        probePayload,
      );

      await txn.runAsync(
        `INSERT OR REPLACE INTO profile (profile_id, server_rev, local_version, deleted, sealed_snapshot)
         VALUES (?, ?, ?, ?, ?);`,
        probeProfileId,
        0,
        1,
        0,
        syntheticBlob,
      );
    });

    const cached = await db.getFirstAsync<{ payload: string }>(
      'SELECT payload FROM lookup_cache WHERE market = ? AND gtin14 = ?;',
      'VN',
      probeGtin,
    );
    const prof = await db.getFirstAsync<{ profile_id: string; sealed_snapshot: Uint8Array }>(
      'SELECT profile_id, sealed_snapshot FROM profile WHERE profile_id = ?;',
      probeProfileId,
    );

    await db.runAsync('DELETE FROM profile WHERE profile_id = ?;', probeProfileId);
    await db.runAsync(
      'DELETE FROM lookup_cache WHERE market = ? AND gtin14 = ?;',
      'VN',
      probeGtin,
    );

    const roundTripVerified =
      cached?.payload === probePayload &&
      prof?.profile_id === probeProfileId &&
      (prof?.sealed_snapshot?.length ?? 0) === syntheticBlob.length;

    return {
      ok: roundTripVerified && (userVerRow?.user_version ?? 0) === DEVICE_SCHEMA_VERSION,
      sqliteVersion: versionRow?.sqlite_version ?? null,
      userVersion: userVerRow?.user_version ?? null,
      tableCount: tableRows.length,
      roundTripVerified,
      probeMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      ok: false,
      sqliteVersion: null,
      userVersion: null,
      tableCount: 0,
      roundTripVerified: false,
      probeMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
