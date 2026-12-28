import {
  DEFAULT_SCAN_HISTORY_LIMIT,
  InMemoryScanHistoryStore,
  mergeAndSortRecentScans,
  RecentScanRecord,
  WebLocalStorageScanHistoryStore,
} from '../sqliteScanHistory';

function makeScan(idx: number, scannedAt = 1000 + idx): RecentScanRecord {
  const padded = String(idx).padStart(4, '0');
  return {
    rawCode: `893600000${padded}`,
    displayCode: `893600000${padded}`,
    name: `Sản phẩm thử nghiệm #${idx}`,
    brand: 'NutriTest',
    pack: '100 g',
    scannedAt,
  };
}

describe('Phase 4A: Persistent scan history store', () => {
  test('InMemoryScanHistoryStore deduplicates by displayCode and sorts newest first', async () => {
    const store = new InMemoryScanHistoryStore();
    await store.upsertRecentScan(makeScan(1, 100));
    await store.upsertRecentScan(makeScan(2, 200));
    await store.upsertRecentScan({
      ...makeScan(1, 350),
      name: 'Sản phẩm #1 (cập nhật)',
    });

    const list = await store.listRecentScans();
    expect(list).toHaveLength(2);
    expect(list[0].displayCode).toBe('8936000000001');
    expect(list[0].name).toBe('Sản phẩm #1 (cập nhật)');
    expect(list[0].scannedAt).toBe(350);
    expect(list[1].displayCode).toBe('8936000000002');
  });

  test('enforces maxEntries cap and evicts oldest items', async () => {
    const store = new InMemoryScanHistoryStore();
    for (let i = 1; i <= 25; i += 1) {
      await store.upsertRecentScan(makeScan(i, 1000 + i), DEFAULT_SCAN_HISTORY_LIMIT);
    }
    const list = await store.listRecentScans();
    expect(list).toHaveLength(DEFAULT_SCAN_HISTORY_LIMIT);
    expect(list[0].displayCode).toBe('8936000000025');
    expect(list[list.length - 1].displayCode).toBe('8936000000006');
  });

  test('clearRecentScans empties all persisted records', async () => {
    const store = new InMemoryScanHistoryStore();
    await store.upsertRecentScan(makeScan(1, 500));
    expect(await store.listRecentScans()).toHaveLength(1);
    await store.clearRecentScans();
    expect(await store.listRecentScans()).toEqual([]);
  });

  test('WebLocalStorageScanHistoryStore round-trips via localStorage', async () => {
    const storageMap = new Map<string, string>();
    const originalStorage = (globalThis as { localStorage?: Storage }).localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => storageMap.get(key) ?? null,
        setItem: (key: string, val: string) => {
          storageMap.set(key, val);
        },
        removeItem: (key: string) => {
          storageMap.delete(key);
        },
      },
    });

    try {
      const writer = new WebLocalStorageScanHistoryStore();
      await writer.upsertRecentScan(makeScan(10, 1000));
      await writer.upsertRecentScan(makeScan(11, 2000));

      // Simulate restart by instantiating a fresh store reading the same localStorage
      const reader = new WebLocalStorageScanHistoryStore();
      const loaded = await reader.listRecentScans();
      expect(loaded.map((r) => r.displayCode)).toEqual([
        '8936000000011',
        '8936000000010',
      ]);

      await reader.clearRecentScans();
      expect(await writer.listRecentScans()).toEqual([]);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: originalStorage,
      });
    }
  });

  test('mergeAndSortRecentScans handles empty codes and duplicate entries cleanly', () => {
    const merged = mergeAndSortRecentScans([
      { ...makeScan(1, 100), displayCode: '   ' },
      makeScan(2, 200),
      makeScan(2, 150),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].scannedAt).toBe(200);
  });
});
