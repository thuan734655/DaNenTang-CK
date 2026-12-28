import * as nodeCrypto from 'node:crypto';

import { InMemoryKeyStoreAdapter } from '../../storage/localCrypto';
import {
  InMemoryProfileDbAdapter,
  SqliteProfileRepository,
} from '../../storage/sqliteProfiles';
import { computeConflictingFields, mergeConflictingSnapshots, toSnapshotBase } from '../../sync/conflictDiff';

jest.mock('react-native', () => ({
  Platform: { OS: 'android' },
}));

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

describe('Clinical profile storage & 3-way sync preservation (FR-02)', () => {
  function createRepo() {
    const db = new InMemoryProfileDbAdapter();
    const keyStore = new InMemoryKeyStoreAdapter();
    return new SqliteProfileRepository({
      db,
      keyStore,
      accountId: 'acc-clinical-test',
      deviceId: 'dev-clinical-1',
      seedDefaultsWhenEmpty: false,
      now: () => new Date('2026-12-18T08:00:00.000Z'),
    });
  }

  it('persists and unseals full clinical profile fields without requiring portion', async () => {
    const repo = createRepo();
    const created = await repo.createProfile({
      display_name: 'Bố Hùng',
      role_label: 'Bố / Mẹ',
      allergen_ids: ['crustacean', 'almond', 'coconut'],
      custom_allergens: ['nhộng tằm'],
      condition_ids: ['food_allergy', 'gout', 'ckd'],
      clinical_context: {
        sex: 'male',
        age_years: 62,
        height_cm: '168',
        weight_kg: '72.5',
        gout_status: 'confirmed_gout',
        ckd_stage: 'G3b',
        ckd_therapy: 'non_dialysis',
        ckd_potassium_restricted: true,
        ckd_phosphorus_restricted: true,
      },
      personal_targets: [
        {
          id: 'ref-protein-ckd-08',
          metric: 'protein_g',
          unit: 'g',
          basis: 'per_kg_day',
          operator: '>',
          threshold: '0.8',
          level: 'YELLOW',
          requires_context: ['weight_kg'],
          origin: 'reference_applied',
        },
      ],
      rules: ['declared-crustacean', 'declared-almond', 'declared-coconut', 'gout-purine', 'ckd-potassium'],
    });

    expect(created.portion).toBeUndefined();
    expect(created.condition_ids).toEqual(['food_allergy', 'gout', 'ckd']);
    expect(created.custom_allergens).toEqual(['nhộng tằm']);
    expect(created.clinical_context).toMatchObject({
      sex: 'male',
      age_years: 62,
      height_cm: '168',
      weight_kg: '72.5',
      ckd_stage: 'G3b',
      ckd_potassium_restricted: true,
    });
    expect(created.personal_targets).toHaveLength(1);

    const fetched = await repo.getProfile(created.id);
    expect(fetched).toEqual(created);

    const updated = await repo.updateProfile(created.id, {
      clinical_context: {
        ...created.clinical_context,
        weight_kg: '70',
      },
      personal_targets: [],
    });
    expect(updated.clinical_context?.weight_kg).toBe('70');
    expect(updated.personal_targets).toEqual([]);
  });

  it('keeps empty clinical values as undefined (never 0) and rejects negative/invalid inputs', async () => {
    const repo = createRepo();
    const blank = await repo.createProfile({
      display_name: 'Thành viên mới',
      clinical_context: {
        height_cm: '   ',
        weight_kg: '',
        age_years: null,
        sex: 'unknown',
      },
      rules: [],
    });
    expect(blank.clinical_context?.height_cm).toBeUndefined();
    expect(blank.clinical_context?.weight_kg).toBeUndefined();
    expect(blank.clinical_context?.age_years).toBeUndefined();

    await expect(
      repo.createProfile({
        display_name: 'Invalid Age',
        clinical_context: { age_years: -5 },
        rules: [],
      }),
    ).rejects.toThrow();

    await expect(
      repo.createProfile({
        display_name: 'Invalid Weight',
        clinical_context: { weight_kg: '-10' },
        rules: [],
      }),
    ).rejects.toThrow();

    await expect(
      repo.createProfile({
        display_name: 'Invalid Target',
        personal_targets: [
          {
            id: 'bad-target',
            metric: 'sodium_mg',
            unit: 'mg',
            basis: 'per_day',
            operator: '>',
            threshold: '-100',
          },
        ],
        rules: [],
      }),
    ).rejects.toThrow();
  });

  it('detects and 3-way merges condition_ids, clinical_context, and personal_targets across devices', () => {
    const base = toSnapshotBase({
      display_name: 'Mẹ Lan',
      allergen_ids: ['peanut'],
      condition_ids: ['hypertension'],
      clinical_context: { sex: 'female', age_years: 55, weight_kg: '58' },
      personal_targets: [],
      rules: ['declared-peanut', 'sodium-no-target'],
    });
    const head = toSnapshotBase({
      ...base,
      condition_ids: ['hypertension', 'gout'],
      clinical_context: { sex: 'female', age_years: 55, weight_kg: '57' },
    });
    const branch = toSnapshotBase({
      ...base,
      custom_allergens: ['xoài'],
      personal_targets: [
        {
          id: 'ref-sodium-who-2000',
          metric: 'sodium_mg',
          unit: 'mg',
          basis: 'per_day',
          operator: '>',
          threshold: '2000',
        },
      ],
    });

    const conflicts = computeConflictingFields({
      base,
      head,
      branch,
      branchKind: 'put',
    });
    expect(conflicts).toEqual([]);

    const merged = mergeConflictingSnapshots({ base, head, branch });
    expect(merged.condition_ids).toEqual(['gout', 'hypertension']);
    expect(merged.custom_allergens).toEqual(['xoài']);
    expect(merged.clinical_context?.weight_kg).toBe('57');
    expect(merged.personal_targets).toHaveLength(1);
  });
});
