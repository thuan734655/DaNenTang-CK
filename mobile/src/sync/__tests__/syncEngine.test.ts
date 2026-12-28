import nodeCrypto from 'crypto';

jest.mock('react-native', () => ({
  Platform: { OS: 'ios' },
}));

jest.mock('expo-crypto', () => ({
  getRandomBytes: (length: number) => new Uint8Array(nodeCrypto.randomBytes(length)),
  getRandomBytesAsync: async (length: number) => new Uint8Array(nodeCrypto.randomBytes(length)),
  randomUUID: () => nodeCrypto.randomUUID(),
}));

jest.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
  isAvailableAsync: jest.fn(async () => false),
  getItemAsync: jest.fn(async () => null),
  setItemAsync: jest.fn(async () => undefined),
  deleteItemAsync: jest.fn(async () => undefined),
}));

const mockSqliteState = {
  vault: null as null | {
    account_id: string;
    device_id: string;
    cursor_no: number;
    current_epoch: number;
    nonce_prefix: number | null;
    last_counter: number;
    last_storage_counter: number;
    highest_release_seen: number;
  },
  profiles: new Map<string, any>(),
  daily: new Map<string, any>(),
  conflicts: new Map<string, any>(),
  outbox: [] as any[],
  activeTxnCount: 0,
  nestedTxnDetected: false,
};

jest.mock('../../storage/sqliteClient', () => ({
  getDeviceDatabase: async () => {
    const runSql = async (sql: string, ...params: any[]) => {
      const clean = sql.replace(/\s+/g, ' ').trim();
      if (clean.startsWith('INSERT OR IGNORE INTO vault')) {
        if (!mockSqliteState.vault) {
          mockSqliteState.vault = {
            account_id: params[0],
            device_id: params[1],
            cursor_no: 0,
            current_epoch: params[2],
            nonce_prefix: params[3],
            last_counter: 0,
            last_storage_counter: 0,
            highest_release_seen: 0,
          };
        }
      } else if (clean.startsWith('UPDATE vault SET account_id = ?, device_id = ?, current_epoch = ?, nonce_prefix = ?, last_storage_counter = ?')) {
        if (mockSqliteState.vault) {
          mockSqliteState.vault.account_id = params[0];
          mockSqliteState.vault.device_id = params[1];
          mockSqliteState.vault.current_epoch = params[2];
          mockSqliteState.vault.nonce_prefix = params[3];
          mockSqliteState.vault.last_storage_counter = params[4];
        }
      } else if (clean.startsWith('UPDATE vault SET cursor_no = CASE')) {
        if (mockSqliteState.vault) {
          if (mockSqliteState.vault.cursor_no < params[0]) {
            mockSqliteState.vault.cursor_no = params[1];
          }
          mockSqliteState.vault.last_storage_counter = params[2];
        }
      } else if (clean.startsWith('UPDATE vault SET last_storage_counter = last_storage_counter + 1')) {
        if (mockSqliteState.vault) {
          mockSqliteState.vault.last_storage_counter += 1;
        }
      } else if (clean.startsWith('INSERT INTO profile')) {
        mockSqliteState.profiles.set(params[0], {
          profile_id: params[0],
          server_rev: params[1],
          local_version: params[2],
          deleted: params[3],
          sealed_snapshot: params[4],
        });
      } else if (clean.startsWith('UPDATE profile SET sealed_snapshot = ?')) {
        const p = mockSqliteState.profiles.get(params[1]);
        if (p) p.sealed_snapshot = params[0];
      } else if (clean.startsWith('DELETE FROM profile WHERE profile_id = ?')) {
        mockSqliteState.profiles.delete(params[0]);
      } else if (clean.startsWith('UPDATE daily_confirmation SET profile_id = ?')) {
        for (const [k, v] of Array.from(mockSqliteState.daily.entries())) {
          if (v.profile_id === params[1]) {
            mockSqliteState.daily.delete(k);
            v.profile_id = params[0];
            mockSqliteState.daily.set(`${params[0]}::${v.entry_id}`, v);
          }
        }
      } else if (clean.startsWith('UPDATE daily_confirmation SET sealed_body = ?')) {
        const d = mockSqliteState.daily.get(`${params[1]}::${params[2]}`);
        if (d) d.sealed_body = params[0];
      } else if (clean.startsWith('INSERT OR REPLACE INTO conflict')) {
        mockSqliteState.conflicts.set(params[0], {
          conflict_op: params[0],
          profile_id: params[1],
          at_head_rev: params[2],
          sealed_branch: params[3],
        });
      }
      return { lastInsertRowId: 1 };
    };

    const getFirstSql = async (sql: string, ...params: any[]) => {
      const clean = sql.replace(/\s+/g, ' ').trim();
      if (clean.includes('FROM vault')) return mockSqliteState.vault;
      if (clean.includes('FROM profile WHERE profile_id = ?')) {
        return mockSqliteState.profiles.get(params[0]) ?? null;
      }
      return null;
    };

    const getAllSql = async (sql: string, ...params: any[]) => {
      const clean = sql.replace(/\s+/g, ' ').trim();
      if (clean.includes('FROM profile')) {
        return Array.from(mockSqliteState.profiles.values());
      }
      if (clean.includes('FROM daily_confirmation')) {
        const rows = Array.from(mockSqliteState.daily.values());
        return params[0] ? rows.filter((r) => r.profile_id === params[0]) : rows;
      }
      return [];
    };

    const txn = {
      runAsync: runSql,
      getFirstAsync: getFirstSql,
      getAllAsync: getAllSql,
    };

    return {
      runAsync: runSql,
      getFirstAsync: getFirstSql,
      getAllAsync: getAllSql,
      withExclusiveTransactionAsync: async (fn: (t: typeof txn) => Promise<void>) => {
        if (mockSqliteState.activeTxnCount > 0) {
          mockSqliteState.nestedTxnDetected = true;
          throw new Error('Deadlock: nested exclusive transaction');
        }
        mockSqliteState.activeTxnCount += 1;
        try {
          await fn(txn);
        } finally {
          mockSqliteState.activeTxnCount -= 1;
        }
      },
    };
  },
}));

import { FamilyProfileSnapshot } from '../../app/contracts';
import {
  buildLocalAad,
  buildLocalStorageNonce,
  InMemoryKeyStoreAdapter,
  sealLocalJson,
} from '../../storage/localCrypto';
import {
  DEFAULT_FAMILY_PROFILES,
  InMemoryProfileDbAdapter,
  isUuidString,
  normalizeProfileUuid,
  SqliteProfileRepository,
} from '../../storage/sqliteProfiles';
import {
  base64ToBytes,
  bytesToBase64,
} from '../deviceCrypto';
import {
  getOrCreateDeviceIdentityKeys,
  saveEpochKey,
  SyncApiError,
  SyncSecretStore,
} from '../devicePairing';
import {
  ExpoSqliteSyncOutboxAdapter,
  InMemorySyncOutboxAdapter,
  ServerSyncChange,
  SyncEngine,
} from '../syncEngine';

function createMemorySecretStore(): SyncSecretStore {
  const map = new Map<string, string>();
  return {
    async getItemAsync(key: string) {
      return map.get(key) ?? null;
    },
    async setItemAsync(key: string, value: string) {
      map.set(key, value);
    },
    async deleteItemAsync(key: string) {
      map.delete(key);
    },
  };
}

describe('ID-03 Part 2 sync outbox, submit/pull, conflict/blocking, and vault migration', () => {
  const accountId = '8f63f39b-6aab-581f-971c-8f3c38dea776';

  it('uses valid UUIDs for default profiles and generated profiles, and syncs 2-way A->B', async () => {
    const seededRepo = new SqliteProfileRepository({
      db: new InMemoryProfileDbAdapter(),
      keyStore: new InMemoryKeyStoreAdapter(),
      seedDefaultsWhenEmpty: true,
    });
    const seeded = await seededRepo.listProfiles();
    expect(seeded).toHaveLength(DEFAULT_FAMILY_PROFILES.length);
    for (const def of seeded) {
      expect(isUuidString(def.id)).toBe(true);
    }
    expect(isUuidString(normalizeProfileUuid(DEFAULT_FAMILY_PROFILES[0].id))).toBe(true);

    const storeA = createMemorySecretStore();
    const storeB = createMemorySecretStore();
    const localKeyStoreA = new InMemoryKeyStoreAdapter();
    const localKeyStoreB = new InMemoryKeyStoreAdapter();
    const keysA = await getOrCreateDeviceIdentityKeys(storeA);
    const keysB = await getOrCreateDeviceIdentityKeys(storeB);

    const epochKey = new Uint8Array(32).fill(99);
    await saveEpochKey(accountId, 1, epochKey, storeA);
    await saveEpochKey(accountId, 1, epochKey, storeB);

    const outboxA = new InMemorySyncOutboxAdapter();
    await outboxA.ensureVaultSyncState({
      accountId,
      deviceId: keysA.deviceId,
      currentEpoch: 1,
      noncePrefix: 1,
    });

    const outboxB = new InMemorySyncOutboxAdapter();
    await outboxB.ensureVaultSyncState({
      accountId,
      deviceId: keysB.deviceId,
      currentEpoch: 1,
      noncePrefix: 2,
    });

    const serverChanges: ServerSyncChange[] = [];
    const opMap = new Map<string, ServerSyncChange>();
    let failNextSubmit = true;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/sync/submit')) {
        if (failNextSubmit) {
          failNextSubmit = false;
          return new Response(JSON.stringify({ code: 'SERVER_ERROR', message: 'Transient error' }), {
            status: 503,
          });
        }
        const body = JSON.parse(String(init?.body));
        const existing = opMap.get(body.op_id);
        if (existing) {
          return new Response(JSON.stringify({ change: existing, idempotent_replay: true }), {
            status: 200,
          });
        }
        const change: ServerSyncChange = {
          account_id: accountId,
          cursor_no: serverChanges.length + 1,
          op_id: body.op_id,
          profile_id: body.profile_id,
          device_id: keysA.deviceId,
          base_rev: body.base_rev,
          head_rev: body.base_rev + 1,
          outcome: 'applied',
          kind: body.kind,
          epoch: body.epoch,
          wire_version: body.wire_version,
          nonce_b64: body.nonce_b64,
          ciphertext_b64: body.ciphertext_b64,
          resolved_ops: body.resolve_ops ?? [],
          received_at: new Date().toISOString(),
        };
        serverChanges.push(change);
        opMap.set(body.op_id, change);
        return new Response(JSON.stringify({ change, idempotent_replay: false }), { status: 200 });
      }

      if (url.includes('/v1/sync/pull')) {
        const parsed = new URL(url);
        const after = Number(parsed.searchParams.get('after_cursor') ?? '0');
        const pageSize = Number(parsed.searchParams.get('page_size') ?? '50');
        const matching = serverChanges.filter((c) => c.cursor_no > after);
        const page = matching.slice(0, pageSize);
        return new Response(
          JSON.stringify({
            account_id: accountId,
            current_epoch: 1,
            last_cursor: serverChanges.length,
            after_cursor: after,
            events: page,
            has_more: matching.length > pageSize,
          }),
          { status: 200 },
        );
      }

      return new Response(JSON.stringify({ code: 'NOT_FOUND', message: 'Not found' }), {
        status: 404,
      });
    };

    const engineA = new SyncEngine({
      baseUrl: 'http://api.test',
      fetchImpl: mockFetch,
      outbox: outboxA,
      secretStore: storeA,
      localKeyStore: localKeyStoreA,
    });
    const engineB = new SyncEngine({
      baseUrl: 'http://api.test',
      fetchImpl: mockFetch,
      outbox: outboxB,
      secretStore: storeB,
      localKeyStore: localKeyStoreB,
    });

    // Create & update via SqliteProfileRepository wired to SyncEngine
    const repoA = new SqliteProfileRepository({
      db: new InMemoryProfileDbAdapter(),
      keyStore: localKeyStoreA,
      accountId,
      deviceId: keysA.deviceId,
      seedDefaultsWhenEmpty: false,
      onSyncEnqueue: async (ev) => {
        await engineA.enqueueProfileChange({
          accountId,
          deviceId: keysA.deviceId,
          ...ev,
        });
      },
    });

    const created = await repoA.createProfile({
      display_name: 'Bé An',
      allergen_ids: ['peanut'],
      rules: ['declared-peanut'],
    });
    expect(isUuidString(created.id)).toBe(true);
    expect(await outboxA.countPendingOutbox()).toBe(1);

    // First flush hits 503 -> item stays pending with identical op_id & ciphertext
    const firstFlush = await engineA.flushOutbox({
      accessToken: 'tok',
      accountId,
      keys: keysA,
    });
    expect(firstFlush.failed).toBe(1);
    expect(await outboxA.countPendingOutbox()).toBe(1);

    // Retry flush succeeds (head_rev = 1)
    const secondFlush = await engineA.flushOutbox({
      accessToken: 'tok',
      accountId,
      keys: keysA,
    });
    expect(secondFlush.submitted).toBe(1);
    expect(await outboxA.countPendingOutbox()).toBe(0);
    expect(outboxA.serverRevs.get(created.id)).toBe(1);

    // Enqueue second revision with baseRev=1 and flush -> head_rev = 2
    await engineA.enqueueProfileChange({
      accountId,
      deviceId: keysA.deviceId,
      profileId: created.id,
      baseRev: 1,
      localVersion: 2,
      kind: 'put',
      snapshot: {
        ...created,
        display_name: 'Bé An (đã sửa)',
        local_version: 2,
      },
    });
    const thirdFlush = await engineA.flushOutbox({
      accessToken: 'tok',
      accountId,
      keys: keysA,
    });
    expect(thirdFlush.submitted).toBe(1);
    expect(outboxA.serverRevs.get(created.id)).toBe(2);

    // Simulate crash mid-page on Device B -> cursor and profiles BOTH roll back
    await expect(
      engineB.pullChanges({
        accessToken: 'tok',
        accountId,
        keys: keysB,
        pageSize: 1,
        beforeCommitHook: async () => {
          throw new Error('Simulated app crash during page commit');
        },
      }),
    ).rejects.toThrow('Simulated app crash');
    expect((await outboxB.getVaultSyncState())?.cursor_no).toBe(0);
    expect(outboxB.profiles.size).toBe(0);

    // Tamper 1 byte of ciphertext tag on event #2 -> rollback and keep cursor at 1
    const origCipher2 = serverChanges[1].ciphertext_b64;
    const tamperedBytes = base64ToBytes(origCipher2);
    tamperedBytes[tamperedBytes.length - 1] ^= 0xff;
    serverChanges[1] = { ...serverChanges[1], ciphertext_b64: bytesToBase64(tamperedBytes) };

    await expect(
      engineB.pullChanges({
        accessToken: 'tok',
        accountId,
        keys: keysB,
        pageSize: 1,
      }),
    ).rejects.toThrow();
    expect((await outboxB.getVaultSyncState())?.cursor_no).toBe(1);

    // Restore valid ciphertext -> page 2 pulls cleanly into Device B's profile table
    serverChanges[1] = { ...serverChanges[1], ciphertext_b64: origCipher2 };
    const finalPull = await engineB.pullChanges({
      accessToken: 'tok',
      accountId,
      keys: keysB,
      pageSize: 1,
    });
    expect(finalPull.cursor).toBe(2);
    const pulledRow = outboxB.profiles.get(created.id);
    expect(pulledRow).toBeDefined();
    expect(pulledRow?.server_rev).toBe(2);
    expect(pulledRow?.local_version).toBe(2);
  });

  it('skips blocked profile queue tail and persists conflict branches into conflict table', async () => {
    const storeA = createMemorySecretStore();
    const localKeyStore = new InMemoryKeyStoreAdapter();
    const keysA = await getOrCreateDeviceIdentityKeys(storeA);
    await saveEpochKey(accountId, 1, new Uint8Array(32).fill(55), storeA);

    const outbox = new InMemorySyncOutboxAdapter();
    await outbox.ensureVaultSyncState({
      accountId,
      deviceId: keysA.deviceId,
      currentEpoch: 1,
      noncePrefix: 1,
    });

    const pBlocked = '22222222-2222-4222-8222-222222222221';
    const pOk = '22222222-2222-4222-8222-222222222222';
    const pConflict = '22222222-2222-4222-8222-222222222223';

    const snap = (id: string, name: string): FamilyProfileSnapshot => ({
      id,
      display_name: name,
      rules: [],
      local_version: 1,
      source: 'sqlite',
    });

    const sentOpIds: string[] = [];
    const engine = new SyncEngine({
      baseUrl: 'http://api.test',
      outbox,
      secretStore: storeA,
      localKeyStore,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        sentOpIds.push(body.op_id);
        if (body.profile_id === pBlocked) {
          return new Response(
            JSON.stringify({ code: 'VERSION_CONFLICT', message: 'Profile deleted' }),
            { status: 409 },
          );
        }
        const outcome = body.profile_id === pConflict ? 'conflict' : 'applied';
        return new Response(
          JSON.stringify({
            idempotent_replay: false,
            change: {
              account_id: accountId,
              cursor_no: sentOpIds.length,
              op_id: body.op_id,
              profile_id: body.profile_id,
              device_id: keysA.deviceId,
              base_rev: body.base_rev,
              head_rev: outcome === 'applied' ? body.base_rev + 1 : 3,
              outcome,
              kind: body.kind,
              epoch: 1,
              wire_version: 1,
              nonce_b64: body.nonce_b64,
              ciphertext_b64: body.ciphertext_b64,
              resolved_ops: [],
              received_at: new Date().toISOString(),
            },
          }),
          { status: 200 },
        );
      },
    });

    const opB1 = await engine.enqueueProfileChange({
      accountId,
      deviceId: keysA.deviceId,
      profileId: pBlocked,
      baseRev: 0,
      localVersion: 1,
      kind: 'put',
      snapshot: snap(pBlocked, 'Blocked 1'),
    });
    const opB2 = await engine.enqueueProfileChange({
      accountId,
      deviceId: keysA.deviceId,
      profileId: pBlocked,
      baseRev: 1,
      localVersion: 2,
      kind: 'put',
      snapshot: snap(pBlocked, 'Blocked 2 should be skipped'),
    });
    const opOk = await engine.enqueueProfileChange({
      accountId,
      deviceId: keysA.deviceId,
      profileId: pOk,
      baseRev: 0,
      localVersion: 1,
      kind: 'put',
      snapshot: snap(pOk, 'Healthy'),
    });
    const opConf = await engine.enqueueProfileChange({
      accountId,
      deviceId: keysA.deviceId,
      profileId: pConflict,
      baseRev: 1,
      localVersion: 2,
      kind: 'put',
      snapshot: snap(pConflict, 'Conflict branch'),
    });

    const res = await engine.flushOutbox({
      accessToken: 'tok',
      accountId,
      keys: keysA,
    });

    expect(sentOpIds).toEqual([opB1.op_id, opOk.op_id, opConf.op_id]);
    expect(sentOpIds).not.toContain(opB2.op_id);
    expect(res).toEqual({ submitted: 1, replayed: 0, conflicts: 1, failed: 1 });
    expect(outbox.conflicts.has(opConf.op_id)).toBe(true);
    expect(outbox.conflicts.get(opConf.op_id)!.sealed_branch.length).toBeGreaterThanOrEqual(28);
    expect(outbox.serverRevs.has(pConflict)).toBe(false);
    expect(outbox.serverRevs.get(pOk)).toBe(1);
  });

  it('atomically re-seals ID-02 local profiles when migrating vault.account_id and avoids nested SQLite txns', async () => {
    mockSqliteState.vault = null;
    mockSqliteState.profiles.clear();
    mockSqliteState.daily.clear();
    mockSqliteState.conflicts.clear();
    mockSqliteState.nestedTxnDetected = false;

    const keyStore = new InMemoryKeyStoreAdapter();
    const oldAccount = 'local-default-account';
    const oldKey = await keyStore.generateRandomKey();
    await keyStore.setLocalStorageKey(oldAccount, oldKey);

    mockSqliteState.vault = {
      account_id: oldAccount,
      device_id: 'local-default-device',
      cursor_no: 0,
      current_epoch: 0,
      nonce_prefix: null,
      last_counter: 0,
      last_storage_counter: 2,
      highest_release_seen: 0,
    };

    const oldProfileId = 'family-father';
    const expectedUuid = '10000000-0000-4000-8000-000000000001';
    mockSqliteState.profiles.set(oldProfileId, {
      profile_id: oldProfileId,
      server_rev: 0,
      local_version: 1,
      deleted: 0,
      sealed_snapshot: sealLocalJson(
        oldKey,
        buildLocalStorageNonce(1),
        {
          schema_version: 1,
          id: oldProfileId,
          display_name: 'Ba (Anh Minh)',
          rules: ['sodium-demo-portion'],
          local_version: 1,
          deleted: false,
          updated_at: '2026-12-14T00:00:00Z',
        },
        buildLocalAad({
          account_id: oldAccount,
          table: 'profile',
          profile_id: oldProfileId,
          local_version: 1,
        }),
      ),
    });

    mockSqliteState.daily.set(`${oldProfileId}::daily-1`, {
      profile_id: oldProfileId,
      entry_id: 'daily-1',
      sealed_body: sealLocalJson(
        oldKey,
        buildLocalStorageNonce(2),
        {
          schema_version: 1,
          local_version: 1,
          entry_id: 'daily-1',
          profile_id: oldProfileId,
          local_date: '2026-12-14',
          timezone: 'Asia/Ho_Chi_Minh',
          confirmed_at: '2026-12-14T01:00:00Z',
          metric: 'sodium',
          amount: '500',
          unit: 'mg',
          includes_current_portion: false,
        },
        buildLocalAad({
          account_id: oldAccount,
          table: 'daily_confirmation',
          profile_id: oldProfileId,
          entry_id: 'daily-1',
          local_version: 1,
        }),
      ),
    });

    const sqliteAdapter = new ExpoSqliteSyncOutboxAdapter(keyStore);
    const serverAccount = '8f63f39b-6aab-581f-971c-8f3c38dea776';
    const deviceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

    await sqliteAdapter.ensureVaultSyncState({
      accountId: serverAccount,
      deviceId,
      currentEpoch: 1,
      noncePrefix: 7,
    });

    expect(mockSqliteState.vault?.account_id).toBe(serverAccount);
    expect(mockSqliteState.profiles.has(oldProfileId)).toBe(false);
    expect(mockSqliteState.profiles.has(expectedUuid)).toBe(true);

    // ID-02 repository reads the migrated profile and daily confirmation with zero errors
    const repo = new SqliteProfileRepository({ keyStore, seedDefaultsWhenEmpty: false });
    const profiles = await repo.listProfiles();
    expect(profiles).toHaveLength(1);
    expect(profiles[0].id).toBe(expectedUuid);
    expect(profiles[0].display_name).toBe('Ba (Anh Minh)');

    const daily = await repo.listDailyConfirmations(expectedUuid);
    expect(daily).toHaveLength(1);
    expect(daily[0].amount).toBe('500');

    // applyPulledPageAtomic writes profile & updates cursor_no inside ONE transaction (no deadlock)
    const localKey = (await keyStore.getLocalStorageKey(serverAccount))!;
    const remotePid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await sqliteAdapter.applyPulledPageAtomic({
      accountId: serverAccount,
      newCursor: 5,
      localKey,
      items: [
        {
          event: {
            account_id: serverAccount,
            cursor_no: 5,
            op_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            profile_id: remotePid,
            device_id: deviceId,
            base_rev: 0,
            head_rev: 1,
            outcome: 'applied',
            kind: 'put',
            epoch: 1,
            wire_version: 1,
            nonce_b64: '',
            ciphertext_b64: '',
            resolved_ops: [],
            received_at: '2026-12-14T02:00:00Z',
          },
          plaintext: {
            schema_version: 1,
            profile_id: remotePid,
            kind: 'put',
            local_version: 1,
            deleted: false,
            updated_at: '2026-12-14T02:00:00Z',
            snapshot: {
              id: remotePid,
              display_name: 'Mẹ Lan (Pulled)',
              rules: ['sugar-watch'],
              local_version: 1,
              source: 'sqlite',
            },
          },
        },
      ],
    });

    expect(mockSqliteState.nestedTxnDetected).toBe(false);
    expect(mockSqliteState.vault?.cursor_no).toBe(5);
    const afterPull = await repo.listProfiles();
    expect(afterPull.map((p) => p.display_name)).toContain('Mẹ Lan (Pulled)');
  });
});
