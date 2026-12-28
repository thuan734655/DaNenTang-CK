import * as nodeCrypto from 'node:crypto';

import { fixtureEvaluatorStub } from '../../domain';
import { FixtureCatalogAdapter } from '../../features/scan/fixtureCatalog';
import {
  buildLocalAad,
  buildLocalStorageNonce,
  bytesToHex,
  hexToBytes,
  InMemoryKeyStoreAdapter,
  ProfileStorageUnlockError,
  sealLocalPayload,
  unsealLocalPayload,
} from '../../storage/localCrypto';
import {
  DEFAULT_FAMILY_PROFILES,
  InMemoryProfileDbAdapter,
  packProfileSnapshot,
  SqliteProfileRepository,
} from '../../storage/sqliteProfiles';

jest.mock('react-native', () => ({
  Platform: { OS: 'ios' },
}));

// Mock expo-secure-store and expo-crypto so importing localCrypto in Node Jest never fails
jest.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
  isAvailableAsync: async () => false,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));

jest.mock('expo-crypto', () => ({
  getRandomBytesAsync: async (len: number) => new Uint8Array(nodeCrypto.randomBytes(len)),
  randomUUID: () => nodeCrypto.randomUUID(),
}));

jest.mock('expo-sqlite', () => ({
  openDatabaseAsync: async () => {
    throw new Error('expo-sqlite is mocked in Node Jest tests');
  },
}));

describe('ID-02 AES-256-GCM local crypto & test vectors', () => {
  it('matches Node.js standard NIST SP 800-38D AES-256-GCM vector', () => {
    const key = hexToBytes(
      '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
    );
    const nonce = buildLocalStorageNonce(1);
    expect(bytesToHex(nonce)).toBe('4c434c310000000000000001');

    const aad = buildLocalAad({
      account_id: 'acc-test-1',
      table: 'profile',
      profile_id: 'p-1',
      local_version: 1,
    });
    const plaintext = Buffer.from('{"id":"p-1","display_name":"Bé An"}', 'utf8');

    const sealed = sealLocalPayload(key, nonce, new Uint8Array(plaintext), aad);
    expect(sealed.length).toBe(12 + plaintext.length + 16);

    // Cross-verify with Node.js built-in crypto AES-256-GCM
    const cipher = nodeCrypto.createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad);
    const expectedCt = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const expectedTag = cipher.getAuthTag();
    const expectedSealed = Buffer.concat([Buffer.from(nonce), expectedCt, expectedTag]);

    expect(bytesToHex(sealed)).toBe(expectedSealed.toString('hex'));

    const decrypted = unsealLocalPayload(key, sealed, aad);
    expect(Buffer.from(decrypted).toString('utf8')).toBe(plaintext.toString('utf8'));
  });
});

describe('ID-02 Family Profile Repository (TC-01, TC-12, TC-13)', () => {
  function createEnv(options?: { seedDefaults?: boolean; fixedNow?: Date }) {
    const db = new InMemoryProfileDbAdapter();
    const keyStore = new InMemoryKeyStoreAdapter();
    const now = options?.fixedNow ?? new Date('2026-12-13T10:30:00.000Z');
    const makeRepo = () =>
      new SqliteProfileRepository({
        db,
        keyStore,
        accountId: 'acc-demo-id02',
        deviceId: 'dev-demo-01',
        seedDefaultsWhenEmpty: options?.seedDefaults ?? false,
        now: () => now,
      });
    return { db, keyStore, makeRepo };
  }

  it('TC-01 & TC-12: creates two profiles, edits B without touching A, persists offline across restart, and deletes B from results', async () => {
    const { makeRepo } = createEnv({ seedDefaults: false });
    const repo1 = makeRepo();

    let notifications = 0;
    const unsubscribe = repo1.subscribe(() => {
      notifications += 1;
    });

    const profileA = await repo1.createProfile({
      id: 'profile-a',
      display_name: 'Hồ sơ A',
      allergen_ids: ['peanut'],
      rules: ['declared-peanut'],
      portion: { amount: '30', unit: 'g' },
    });
    const profileB = await repo1.createProfile({
      id: 'profile-b',
      display_name: 'Hồ sơ B',
      rules: ['sodium-demo-portion'],
      portion: { amount: '30', unit: 'g' },
    });

    expect(profileA.local_version).toBe(1);
    expect(profileB.local_version).toBe(1);

    // Edit B only
    const updatedB = await repo1.updateProfile('profile-b', {
      display_name: 'Hồ sơ B (đã sửa)',
      portion: { amount: '50', unit: 'g' },
    });
    expect(updatedB.local_version).toBe(2);
    expect(updatedB.portion?.amount).toBe('50');

    // Simulate closing and reopening app offline with a fresh repository instance
    const repo2 = makeRepo();
    const afterReopen = await repo2.listProfiles();
    expect(afterReopen).toHaveLength(2);
    const reopenedA = afterReopen.find((p) => p.id === 'profile-a');
    const reopenedB = afterReopen.find((p) => p.id === 'profile-b');
    expect(reopenedA?.display_name).toBe('Hồ sơ A');
    expect(reopenedA?.local_version).toBe(1);
    expect(reopenedB?.display_name).toBe('Hồ sơ B (đã sửa)');
    expect(reopenedB?.local_version).toBe(2);
    expect(reopenedB?.portion?.amount).toBe('50');

    // Delete B and verify both profile list and open evaluation results drop B
    await repo2.deleteProfile('profile-b');
    const afterDelete = await repo2.listProfiles();
    expect(afterDelete.map((p) => p.id)).toEqual(['profile-a']);

    const catalog = new FixtureCatalogAdapter();
    const lookup = await catalog.lookupByGtin14('02000000000015', 'VN');
    expect(lookup.product).not.toBeNull();
    const outcomes = fixtureEvaluatorStub.evaluateFamily(lookup.product, afterDelete);
    expect(outcomes.map((o) => o.profile_id)).toEqual(['profile-a']);
    expect(outcomes[0].level).toBe('RED');
    expect(notifications).toBeGreaterThanOrEqual(3);
    unsubscribe();
  });

  it('stores encrypted daily confirmations with ISO-8601 date and timezone for evaluator snapshots', async () => {
    const { db, makeRepo } = createEnv({
      seedDefaults: false,
      fixedNow: new Date('2026-12-13T16:20:00.000Z'),
    });
    const repo = makeRepo();
    await repo.createProfile({
      id: 'profile-sodium',
      display_name: 'Bố Minh',
      rules: ['sodium-demo-portion'],
      portion: { amount: '30', unit: 'g' },
    });

    const entry = await repo.addDailyConfirmation('profile-sodium', {
      local_date: '2026-12-13',
      timezone: 'Asia/Ho_Chi_Minh',
      metric: 'sodium_mg',
      amount: '420',
      unit: 'mg',
      scope: 'day',
      note: 'Bữa sáng phở bò',
    });

    expect(entry.local_date).toBe('2026-12-13');
    expect(entry.timezone).toBe('Asia/Ho_Chi_Minh');
    expect(entry.confirmed_at).toBe('2026-12-13T16:20:00.000Z');

    // Verify raw daily_confirmation row contains no plaintext PII
    const rawDaily = await db.listDailyConfirmationRows('profile-sodium');
    expect(rawDaily).toHaveLength(1);
    const rawText = Buffer.from(rawDaily[0].sealed_body).toString('utf8');
    expect(rawText).not.toContain('phở bò');
    expect(rawText).not.toContain('420');

    const snapshots = await repo.getEvaluationSnapshots({ localDate: '2026-12-13' });
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].daily_confirmations).toHaveLength(1);
    expect(snapshots[0].daily_confirmations?.[0].amount).toBe('420');
  });

  it('TC-13: rejects tampered ciphertext/tag/AAD, wrong key, missing key, and never leaks PII or reuses nonce after crash', async () => {
    const { db, keyStore, makeRepo } = createEnv({ seedDefaults: false });
    const repo = makeRepo();

    await repo.createProfile({
      id: 'profile-sec',
      display_name: 'Nguyễn Văn Bí Mật',
      allergen_ids: ['peanut'],
      rules: ['declared-peanut'],
    });

    // 1. No plaintext PII in raw SQLite sealed_snapshot
    const rawRow = db.__rawProfileRow('profile-sec');
    expect(rawRow).toBeDefined();
    const rawString = Buffer.from(rawRow!.sealed_snapshot).toString('utf8');
    expect(rawString).not.toContain('Nguyễn Văn Bí Mật');
    expect(rawString).not.toContain('peanut');
    expect(rawString).not.toContain('declared-peanut');

    // 2. Crash after reserving nonce -> next encryption must NOT reuse counter 1
    const crashedCounter = await db.reserveNextStorageCounter('acc-demo-id02', 'dev-demo-01');
    expect(crashedCounter).toBe(2);
    await repo.updateProfile('profile-sec', { rules: ['declared-peanut', 'sodium-demo-portion'] });
    const vaultAfter = await db.getVaultState();
    expect(vaultAfter?.last_storage_counter).toBe(3);
    const updatedRaw = db.__rawProfileRow('profile-sec')!;
    expect(bytesToHex(updatedRaw.sealed_snapshot.subarray(0, 12))).toBe(
      '4c434c310000000000000003',
    );

    // 3. Tamper 1 byte in sealed_snapshot -> refuse read and do not create new snapshot
    const originalBlob = new Uint8Array(updatedRaw.sealed_snapshot);
    updatedRaw.sealed_snapshot[updatedRaw.sealed_snapshot.length - 1] ^= 0x01;
    await expect(repo.listProfiles()).rejects.toThrow(ProfileStorageUnlockError);
    expect((await db.listProfileRows(false)).length).toBe(1);
    // Restore valid blob
    updatedRaw.sealed_snapshot.set(originalBlob);

    // 4. Tamper AAD metadata (local_version) -> refuse read
    const origVersion = updatedRaw.local_version;
    updatedRaw.local_version = 99;
    await expect(repo.getProfile('profile-sec')).rejects.toThrow(ProfileStorageUnlockError);
    updatedRaw.local_version = origVersion;

    // 5. Wrong key -> refuse read
    const savedKey = (await keyStore.getLocalStorageKey('acc-demo-id02'))!;
    const wrongKey = new Uint8Array(32).fill(0xaa);
    await keyStore.setLocalStorageKey('acc-demo-id02', wrongKey);
    await expect(repo.listProfiles()).rejects.toThrow(ProfileStorageUnlockError);

    // 6. Missing key with existing DB rows -> refuse with MISSING_KEY and do not overwrite
    await keyStore.deleteLocalStorageKey('acc-demo-id02');
    await expect(repo.listProfiles()).rejects.toMatchObject({ code: 'MISSING_KEY' });
    expect(await keyStore.getLocalStorageKey('acc-demo-id02')).toBeNull();

    // Restore valid key -> unlocks cleanly again
    await keyStore.setLocalStorageKey('acc-demo-id02', savedKey);
    const unlocked = await repo.listProfiles();
    expect(unlocked).toHaveLength(1);
    expect(unlocked[0].display_name).toBe('Nguyễn Văn Bí Mật');
  });

  it('migrates legacy 28-byte dev plaintext rows once and preserves MISSING_KEY for real ciphertext', async () => {
    const { db, keyStore, makeRepo } = createEnv({ seedDefaults: true });
    // Seed 4 legacy plaintext rows with NG_LOCAL_DEV_SNAPSHOT_V1____ prefix and NO SecureStore key
    for (const member of DEFAULT_FAMILY_PROFILES) {
      await db.upsertProfileRow({
        profile_id: member.id,
        server_rev: 0,
        local_version: member.local_version,
        deleted: 0,
        sealed_snapshot: packProfileSnapshot(member),
      });
    }

    const repo = makeRepo();
    const migrated = await repo.listProfiles();
    expect(migrated).toHaveLength(DEFAULT_FAMILY_PROFILES.length);
    // Key was created and rows are now AES-256-GCM encrypted (no longer plaintext prefix)
    expect(await keyStore.getLocalStorageKey('acc-demo-id02')).not.toBeNull();
    const rawAfter = db.__rawProfileRow(DEFAULT_FAMILY_PROFILES[0].id)!;
    expect(Buffer.from(rawAfter.sealed_snapshot.subarray(0, 4)).toString('ascii')).toBe('LCL1');

    // Now if key is lost on real encrypted rows, MISSING_KEY is strictly thrown
    await keyStore.deleteLocalStorageKey('acc-demo-id02');
    await expect(repo.listProfiles()).rejects.toMatchObject({ code: 'MISSING_KEY' });
  });

  it('validates positive decimals/dates, syncs allergen rules, replaces logical daily confirmations, and cleans up on delete', async () => {
    const { db, makeRepo } = createEnv({ seedDefaults: false });
    const repo = makeRepo();

    // Reject invalid/non-positive portion
    await expect(
      repo.createProfile({
        display_name: 'Bad Portion',
        rules: [],
        portion: { amount: '-5', unit: 'g' },
      }),
    ).rejects.toThrow();

    // Normalize comma decimal and auto-sync declared-<allergen>
    const created = await repo.createProfile({
      id: 'p-valid',
      display_name: 'Hồ sơ Chuẩn',
      allergen_ids: ['soy'],
      rules: [],
      portion: { amount: '37,5', unit: 'g' },
    });
    expect(created.portion?.amount).toBe('37.5');
    expect(created.rules).toContain('declared-soy');

    // Reject impossible calendar date
    await expect(
      repo.addDailyConfirmation('p-valid', {
        local_date: '2026-02-30',
        metric: 'sodium_mg',
        amount: '100',
        unit: 'mg',
      }),
    ).rejects.toThrow();

    // Logical replace for same (profile_id, local_date, metric, unit)
    const first = await repo.addDailyConfirmation('p-valid', {
      local_date: '2026-12-14',
      timezone: 'Asia/Ho_Chi_Minh',
      metric: 'sodium_mg',
      amount: '120,5',
      unit: 'mg',
      includes_current_portion: false,
    });
    const second = await repo.addDailyConfirmation('p-valid', {
      local_date: '2026-12-14',
      timezone: 'Asia/Ho_Chi_Minh',
      metric: 'sodium_mg',
      amount: '250',
      unit: 'mg',
      includes_current_portion: true,
    });
    expect(second.entry_id).toBe(first.entry_id);
    expect(second.amount).toBe('250');
    expect(second.includes_current_portion).toBe(true);
    expect(await db.listDailyConfirmationRows('p-valid')).toHaveLength(1);

    // Deleting profile cleans up daily_confirmation child rows
    await repo.deleteProfile('p-valid');
    expect(await db.listDailyConfirmationRows('p-valid')).toHaveLength(0);
    expect(db.__rawProfileRow('p-valid')?.deleted).toBe(1);
  });
});
