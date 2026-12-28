import Decimal from 'decimal.js';
import * as Crypto from 'expo-crypto';
import { Platform } from 'react-native';

import {
  ConflictFieldKey,
  DailyConfirmationEntry,
  FamilyClinicalContext,
  FamilyProfileSnapshot,
  PersonalTargetRule,
} from '../app/contracts';
import {
  CreateProfileInput,
  DailyConfirmationInput,
  ProfileModuleContract,
  UpdateProfileInput,
} from '../profile';
import type { SyncedSnapshotBase } from '../sync/conflictDiff';
import {
  base64ToBytes,
  buildLocalAad,
  buildLocalStorageNonce,
  bytesToBase64,
  ExpoSecureStoreKeyAdapter,
  ProfileStorageUnlockError,
  resolveOrCreateLocalKey,
  sealLocalJson,
  SecureKeyStoreAdapter,
  unsealLocalJson,
} from './localCrypto';
import {
  DEFAULT_FAMILY_PROFILES,
  isLegacyDevPlaintextBlob,
  packProfileSnapshot,
  unpackProfileSnapshot,
} from './profileCodec';
import { getDeviceDatabase } from './sqliteClient';

export { DEFAULT_FAMILY_PROFILES, packProfileSnapshot, unpackProfileSnapshot };

export interface ProfileRow {
  profile_id: string;
  server_rev: number;
  local_version: number;
  deleted: number;
  sealed_snapshot: Uint8Array;
}

export interface DailyConfirmationRow {
  profile_id: string;
  entry_id: string;
  sealed_body: Uint8Array;
}

export interface VaultStateRow {
  account_id: string;
  device_id: string;
  last_storage_counter: number;
}

export interface SealedProfilePayload {
  schema_version: 1;
  id: string;
  display_name: string;
  avatar_label?: string;
  role_label?: string;
  allergen_ids?: string[];
  custom_allergens?: string[];
  condition_ids?: string[];
  clinical_context?: FamilyClinicalContext;
  personal_targets?: PersonalTargetRule[];
  rules: string[];
  portion?: {
    amount: string;
    unit: string;
  };
  local_version: number;
  deleted: boolean;
  updated_at: string;
  conflicting_fields?: ConflictFieldKey[];
  rev_snapshots?: Record<string, SyncedSnapshotBase>;
}

export interface SealedDailyConfirmationPayload extends DailyConfirmationEntry {
  schema_version: 1;
  local_version: number;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const LEGACY_DEFAULT_PROFILE_UUID_MAP: Record<string, string> = {
  'family-father': '10000000-0000-4000-8000-000000000001',
  'family-mother': '10000000-0000-4000-8000-000000000002',
  'family-son': '10000000-0000-4000-8000-000000000003',
  'family-daughter': '10000000-0000-4000-8000-000000000004',
};

export function isUuidString(value: string): boolean {
  return UUID_REGEX.test(value.trim());
}

export function normalizeProfileUuid(rawId: string): string {
  const trimmed = rawId.trim();
  if (isUuidString(trimmed)) {
    return trimmed.toLowerCase();
  }
  const mapped = LEGACY_DEFAULT_PROFILE_UUID_MAP[trimmed];
  if (mapped) {
    return mapped;
  }
  if (trimmed.startsWith('profile-')) {
    const rest = trimmed.slice('profile-'.length);
    if (isUuidString(rest)) {
      return rest.toLowerCase();
    }
  }
  return Crypto.randomUUID();
}

export interface ProfileDbAdapter {
  hasAnyProfileRows(): Promise<boolean>;
  getVaultState(): Promise<VaultStateRow | null>;
  reserveNextStorageCounter(accountId: string, deviceId: string): Promise<number>;
  listProfileRows(includeDeleted?: boolean): Promise<ProfileRow[]>;
  getProfileRow(profileId: string): Promise<ProfileRow | null>;
  upsertProfileRow(row: ProfileRow): Promise<void>;
  upsertProfileRowsBatch(rows: ProfileRow[]): Promise<void>;
  deleteProfileRowAndChildren(tombstoneRow: ProfileRow): Promise<void>;
  listDailyConfirmationRows(profileId?: string): Promise<DailyConfirmationRow[]>;
  upsertDailyConfirmationRow(row: DailyConfirmationRow): Promise<void>;
  clearAllProfileData(): Promise<void>;
}

const DEFAULT_ACCOUNT_ID = 'local-default-account';
const DEFAULT_DEVICE_ID = 'local-default-device';
const DEFAULT_TIMEZONE = 'Asia/Ho_Chi_Minh';
const DEFAULT_ORDER = new Map(DEFAULT_FAMILY_PROFILES.map((p, idx) => [p.id, idx]));

function toUint8Array(value: Uint8Array | ArrayBuffer | number[]): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  return new Uint8Array(value);
}

export class ExpoSqliteProfileDbAdapter implements ProfileDbAdapter {
  async hasAnyProfileRows(): Promise<boolean> {
    const db = await getDeviceDatabase();
    const row = await db.getFirstAsync<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM profile;');
    return (row?.cnt ?? 0) > 0;
  }

  async getVaultState(): Promise<VaultStateRow | null> {
    const db = await getDeviceDatabase();
    const row = await db.getFirstAsync<VaultStateRow>(
      'SELECT account_id, device_id, last_storage_counter FROM vault WHERE singleton = 1;',
    );
    return row ?? null;
  }

  async reserveNextStorageCounter(accountId: string, deviceId: string): Promise<number> {
    const db = await getDeviceDatabase();
    let reservedCounter = 0;
    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.runAsync(
        `INSERT OR IGNORE INTO vault
           (singleton, account_id, device_id, cursor_no, current_epoch, nonce_prefix, last_counter, last_storage_counter, highest_release_seen)
         VALUES (1, ?, ?, 0, 0, NULL, 0, 0, 0);`,
        accountId,
        deviceId,
      );
      await txn.runAsync(
        'UPDATE vault SET last_storage_counter = last_storage_counter + 1 WHERE singleton = 1;',
      );
      const row = await txn.getFirstAsync<{ last_storage_counter: number }>(
        'SELECT last_storage_counter FROM vault WHERE singleton = 1;',
      );
      reservedCounter = row?.last_storage_counter ?? 0;
    });
    if (reservedCounter < 1) {
      throw new ProfileStorageUnlockError(
        'NONCE_OVERFLOW',
        'Failed to reserve storage nonce counter in SQLite vault.',
      );
    }
    return reservedCounter;
  }

  async listProfileRows(includeDeleted = false): Promise<ProfileRow[]> {
    const db = await getDeviceDatabase();
    const sql = includeDeleted
      ? 'SELECT profile_id, server_rev, local_version, deleted, sealed_snapshot FROM profile;'
      : 'SELECT profile_id, server_rev, local_version, deleted, sealed_snapshot FROM profile WHERE deleted = 0;';
    const rows = await db.getAllAsync<ProfileRow>(sql);
    return rows.map((r) => ({
      ...r,
      sealed_snapshot: toUint8Array(r.sealed_snapshot),
    }));
  }

  async getProfileRow(profileId: string): Promise<ProfileRow | null> {
    const db = await getDeviceDatabase();
    const row = await db.getFirstAsync<ProfileRow>(
      'SELECT profile_id, server_rev, local_version, deleted, sealed_snapshot FROM profile WHERE profile_id = ?;',
      profileId,
    );
    if (!row) {
      return null;
    }
    return {
      ...row,
      sealed_snapshot: toUint8Array(row.sealed_snapshot),
    };
  }

  async upsertProfileRow(row: ProfileRow): Promise<void> {
    const db = await getDeviceDatabase();
    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.runAsync(
        `INSERT INTO profile
           (profile_id, server_rev, local_version, deleted, sealed_snapshot)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(profile_id) DO UPDATE SET
           server_rev = excluded.server_rev,
           local_version = excluded.local_version,
           deleted = excluded.deleted,
           sealed_snapshot = excluded.sealed_snapshot;`,
        row.profile_id,
        row.server_rev,
        row.local_version,
        row.deleted,
        row.sealed_snapshot,
      );
    });
  }

  async upsertProfileRowsBatch(rows: ProfileRow[]): Promise<void> {
    const db = await getDeviceDatabase();
    await db.withExclusiveTransactionAsync(async (txn) => {
      for (const row of rows) {
        await txn.runAsync(
          `INSERT INTO profile
             (profile_id, server_rev, local_version, deleted, sealed_snapshot)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(profile_id) DO UPDATE SET
             server_rev = excluded.server_rev,
             local_version = excluded.local_version,
             deleted = excluded.deleted,
             sealed_snapshot = excluded.sealed_snapshot;`,
          row.profile_id,
          row.server_rev,
          row.local_version,
          row.deleted,
          row.sealed_snapshot,
        );
      }
    });
  }

  async deleteProfileRowAndChildren(tombstoneRow: ProfileRow): Promise<void> {
    const db = await getDeviceDatabase();
    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.runAsync(
        `INSERT INTO profile
           (profile_id, server_rev, local_version, deleted, sealed_snapshot)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(profile_id) DO UPDATE SET
           server_rev = excluded.server_rev,
           local_version = excluded.local_version,
           deleted = excluded.deleted,
           sealed_snapshot = excluded.sealed_snapshot;`,
        tombstoneRow.profile_id,
        tombstoneRow.server_rev,
        tombstoneRow.local_version,
        tombstoneRow.deleted,
        tombstoneRow.sealed_snapshot,
      );
      await txn.runAsync(
        'DELETE FROM daily_confirmation WHERE profile_id = ?;',
        tombstoneRow.profile_id,
      );
      await txn.runAsync(
        'DELETE FROM scan_result WHERE profile_id = ?;',
        tombstoneRow.profile_id,
      );
      await txn.runAsync(
        'DELETE FROM conflict WHERE profile_id = ?;',
        tombstoneRow.profile_id,
      );
    });
  }

  async listDailyConfirmationRows(profileId?: string): Promise<DailyConfirmationRow[]> {
    const db = await getDeviceDatabase();
    const rows = profileId
      ? await db.getAllAsync<DailyConfirmationRow>(
          'SELECT profile_id, entry_id, sealed_body FROM daily_confirmation WHERE profile_id = ?;',
          profileId,
        )
      : await db.getAllAsync<DailyConfirmationRow>(
          'SELECT profile_id, entry_id, sealed_body FROM daily_confirmation;',
        );
    return rows.map((r) => ({
      ...r,
      sealed_body: toUint8Array(r.sealed_body),
    }));
  }

  async upsertDailyConfirmationRow(row: DailyConfirmationRow): Promise<void> {
    const db = await getDeviceDatabase();
    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.runAsync(
        `INSERT INTO daily_confirmation (profile_id, entry_id, sealed_body)
         VALUES (?, ?, ?)
         ON CONFLICT(profile_id, entry_id) DO UPDATE SET
           sealed_body = excluded.sealed_body;`,
        row.profile_id,
        row.entry_id,
        row.sealed_body,
      );
    });
  }

  async clearAllProfileData(): Promise<void> {
    const db = await getDeviceDatabase();
    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.runAsync('DELETE FROM daily_confirmation;');
      await txn.runAsync('DELETE FROM profile;');
    });
  }
}

/**
 * In-memory transactional adapter enforcing the same STRICT / CHECK invariants as 001_device.sql.
 * Used in unit tests to simulate DB persistence across repository restarts, tampering, and crashes.
 */
export class InMemoryProfileDbAdapter implements ProfileDbAdapter {
  private vault: VaultStateRow | null = null;
  private readonly profiles = new Map<string, ProfileRow>();
  private readonly confirmations = new Map<string, DailyConfirmationRow>();

  private cloneProfileRow(row: ProfileRow): ProfileRow {
    return {
      ...row,
      sealed_snapshot: new Uint8Array(row.sealed_snapshot),
    };
  }

  private cloneConfirmationRow(row: DailyConfirmationRow): DailyConfirmationRow {
    return {
      ...row,
      sealed_body: new Uint8Array(row.sealed_body),
    };
  }

  async hasAnyProfileRows(): Promise<boolean> {
    return this.profiles.size > 0;
  }

  async getVaultState(): Promise<VaultStateRow | null> {
    return this.vault ? { ...this.vault } : null;
  }

  async reserveNextStorageCounter(accountId: string, deviceId: string): Promise<number> {
    if (!this.vault) {
      this.vault = {
        account_id: accountId,
        device_id: deviceId,
        last_storage_counter: 0,
      };
    }
    this.vault.last_storage_counter += 1;
    return this.vault.last_storage_counter;
  }

  async listProfileRows(includeDeleted = false): Promise<ProfileRow[]> {
    const out: ProfileRow[] = [];
    for (const row of this.profiles.values()) {
      if (includeDeleted || row.deleted === 0) {
        out.push(this.cloneProfileRow(row));
      }
    }
    return out;
  }

  async getProfileRow(profileId: string): Promise<ProfileRow | null> {
    const row = this.profiles.get(profileId);
    return row ? this.cloneProfileRow(row) : null;
  }

  async upsertProfileRow(row: ProfileRow): Promise<void> {
    if (row.local_version <= 0 || row.server_rev < 0 || (row.deleted !== 0 && row.deleted !== 1)) {
      throw new Error('SQLite CHECK constraint failed on profile');
    }
    if (row.sealed_snapshot.length < 28) {
      throw new Error('SQLite CHECK constraint failed: length(sealed_snapshot) >= 28');
    }
    this.profiles.set(row.profile_id, this.cloneProfileRow(row));
  }

  async upsertProfileRowsBatch(rows: ProfileRow[]): Promise<void> {
    for (const row of rows) {
      await this.upsertProfileRow(row);
    }
  }

  async deleteProfileRowAndChildren(tombstoneRow: ProfileRow): Promise<void> {
    await this.upsertProfileRow(tombstoneRow);
    for (const key of Array.from(this.confirmations.keys())) {
      if (key.startsWith(`${tombstoneRow.profile_id}::`)) {
        this.confirmations.delete(key);
      }
    }
  }

  async listDailyConfirmationRows(profileId?: string): Promise<DailyConfirmationRow[]> {
    const out: DailyConfirmationRow[] = [];
    for (const row of this.confirmations.values()) {
      if (!profileId || row.profile_id === profileId) {
        out.push(this.cloneConfirmationRow(row));
      }
    }
    return out;
  }

  async upsertDailyConfirmationRow(row: DailyConfirmationRow): Promise<void> {
    if (!this.profiles.has(row.profile_id)) {
      throw new Error('SQLite FOREIGN KEY constraint failed on daily_confirmation');
    }
    if (row.sealed_body.length < 28) {
      throw new Error('SQLite CHECK constraint failed: length(sealed_body) >= 28');
    }
    this.confirmations.set(`${row.profile_id}::${row.entry_id}`, this.cloneConfirmationRow(row));
  }

  async clearAllProfileData(): Promise<void> {
    this.confirmations.clear();
    this.profiles.clear();
  }

  /** Test-only helper to inspect/tamper raw encrypted rows without touching decrypted memory */
  __rawProfileRow(profileId: string): ProfileRow | undefined {
    return this.profiles.get(profileId);
  }
}

const WEB_STORAGE_KEY = 'nutriguard.id02.web_vault.v1';

interface WebStoredState {
  vault: VaultStateRow | null;
  profiles: Array<{
    profile_id: string;
    server_rev: number;
    local_version: number;
    deleted: number;
    sealed_snapshot_b64: string;
  }>;
  confirmations: Array<{
    profile_id: string;
    entry_id: string;
    sealed_body_b64: string;
  }>;
}

/**
 * Browser localStorage-backed adapter used only on Expo Web (where expo-sqlite WASM
 * requires COOP/COEP headers). Still stores AES-256-GCM sealed blobs.
 */
export class WebLocalStorageProfileDbAdapter implements ProfileDbAdapter {
  private readState(): WebStoredState {
    if (typeof globalThis.localStorage === 'undefined') {
      return { vault: null, profiles: [], confirmations: [] };
    }
    const raw = globalThis.localStorage.getItem(WEB_STORAGE_KEY);
    if (!raw) {
      return { vault: null, profiles: [], confirmations: [] };
    }
    try {
      return JSON.parse(raw) as WebStoredState;
    } catch {
      return { vault: null, profiles: [], confirmations: [] };
    }
  }

  private writeState(state: WebStoredState): void {
    if (typeof globalThis.localStorage !== 'undefined') {
      globalThis.localStorage.setItem(WEB_STORAGE_KEY, JSON.stringify(state));
    }
  }

  async hasAnyProfileRows(): Promise<boolean> {
    return this.readState().profiles.length > 0;
  }

  async getVaultState(): Promise<VaultStateRow | null> {
    return this.readState().vault;
  }

  async reserveNextStorageCounter(accountId: string, deviceId: string): Promise<number> {
    const state = this.readState();
    if (!state.vault) {
      state.vault = { account_id: accountId, device_id: deviceId, last_storage_counter: 0 };
    }
    state.vault.last_storage_counter += 1;
    this.writeState(state);
    return state.vault.last_storage_counter;
  }

  async listProfileRows(includeDeleted = false): Promise<ProfileRow[]> {
    const state = this.readState();
    return state.profiles
      .filter((p) => includeDeleted || p.deleted === 0)
      .map((p) => ({
        profile_id: p.profile_id,
        server_rev: p.server_rev,
        local_version: p.local_version,
        deleted: p.deleted,
        sealed_snapshot: base64ToBytes(p.sealed_snapshot_b64),
      }));
  }

  async getProfileRow(profileId: string): Promise<ProfileRow | null> {
    const found = this.readState().profiles.find((p) => p.profile_id === profileId);
    if (!found) {
      return null;
    }
    return {
      profile_id: found.profile_id,
      server_rev: found.server_rev,
      local_version: found.local_version,
      deleted: found.deleted,
      sealed_snapshot: base64ToBytes(found.sealed_snapshot_b64),
    };
  }

  async upsertProfileRow(row: ProfileRow): Promise<void> {
    await this.upsertProfileRowsBatch([row]);
  }

  async upsertProfileRowsBatch(rows: ProfileRow[]): Promise<void> {
    const state = this.readState();
    for (const row of rows) {
      const idx = state.profiles.findIndex((p) => p.profile_id === row.profile_id);
      const serialized = {
        profile_id: row.profile_id,
        server_rev: row.server_rev,
        local_version: row.local_version,
        deleted: row.deleted,
        sealed_snapshot_b64: bytesToBase64(row.sealed_snapshot),
      };
      if (idx >= 0) {
        state.profiles[idx] = serialized;
      } else {
        state.profiles.push(serialized);
      }
    }
    this.writeState(state);
  }

  async deleteProfileRowAndChildren(tombstoneRow: ProfileRow): Promise<void> {
    const state = this.readState();
    const idx = state.profiles.findIndex((p) => p.profile_id === tombstoneRow.profile_id);
    const serialized = {
      profile_id: tombstoneRow.profile_id,
      server_rev: tombstoneRow.server_rev,
      local_version: tombstoneRow.local_version,
      deleted: tombstoneRow.deleted,
      sealed_snapshot_b64: bytesToBase64(tombstoneRow.sealed_snapshot),
    };
    if (idx >= 0) {
      state.profiles[idx] = serialized;
    } else {
      state.profiles.push(serialized);
    }
    state.confirmations = state.confirmations.filter(
      (c) => c.profile_id !== tombstoneRow.profile_id,
    );
    this.writeState(state);
  }

  async listDailyConfirmationRows(profileId?: string): Promise<DailyConfirmationRow[]> {
    return this.readState()
      .confirmations.filter((c) => !profileId || c.profile_id === profileId)
      .map((c) => ({
        profile_id: c.profile_id,
        entry_id: c.entry_id,
        sealed_body: base64ToBytes(c.sealed_body_b64),
      }));
  }

  async upsertDailyConfirmationRow(row: DailyConfirmationRow): Promise<void> {
    const state = this.readState();
    const idx = state.confirmations.findIndex(
      (c) => c.profile_id === row.profile_id && c.entry_id === row.entry_id,
    );
    const serialized = {
      profile_id: row.profile_id,
      entry_id: row.entry_id,
      sealed_body_b64: bytesToBase64(row.sealed_body),
    };
    if (idx >= 0) {
      state.confirmations[idx] = serialized;
    } else {
      state.confirmations.push(serialized);
    }
    this.writeState(state);
  }

  async clearAllProfileData(): Promise<void> {
    const state = this.readState();
    state.confirmations = [];
    state.profiles = [];
    this.writeState(state);
  }
}

function getDeviceTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz && tz.trim().length > 0 ? tz : DEFAULT_TIMEZONE;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

function formatLocalDate(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) {
      return `${y}-${m}-${d}`;
    }
  } catch {
    // Fallback to UTC ISO date if timezone string is a fixed offset or unsupported
  }
  return date.toISOString().slice(0, 10);
}

export function normalizePositiveDecimalString(raw: string, fieldLabel: string): string {
  const normalized = raw.trim().replace(/,/g, '.');
  if (!/^\d+(\.\d+)?$/.test(normalized)) {
    throw new Error(`${fieldLabel} phải là số dương hợp lệ (ví dụ: 30 hoặc 37.5).`);
  }
  const d = new Decimal(normalized);
  if (!d.isFinite() || d.lte(0)) {
    throw new Error(`${fieldLabel} phải lớn hơn 0.`);
  }
  return d.toFixed();
}

function normalizeOptionalStringList(values?: string[]): string[] | undefined {
  if (!values) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    const clean = v.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function normalizeClinicalContext(
  raw?: FamilyClinicalContext | null,
): FamilyClinicalContext | undefined {
  if (!raw) return undefined;
  const out: FamilyClinicalContext = {};

  if (raw.sex === 'male' || raw.sex === 'female' || raw.sex === 'unknown') {
    out.sex = raw.sex;
  }

  if (raw.age_years !== undefined && raw.age_years !== null) {
    if (
      typeof raw.age_years !== 'number' ||
      !Number.isFinite(raw.age_years) ||
      !Number.isInteger(raw.age_years) ||
      raw.age_years < 0 ||
      raw.age_years > 120
    ) {
      throw new Error('Độ tuổi phải là số nguyên từ 0 đến 120.');
    }
    out.age_years = raw.age_years;
  }

  if (typeof raw.weight_kg === 'string' && raw.weight_kg.trim() !== '') {
    const w = normalizePositiveDecimalString(raw.weight_kg, 'Cân nặng (kg)');
    if (new Decimal(w).gt(400)) {
      throw new Error('Cân nặng (kg) không được vượt quá 400 kg.');
    }
    out.weight_kg = w;
  }

  if (typeof raw.height_cm === 'string' && raw.height_cm.trim() !== '') {
    const h = normalizePositiveDecimalString(raw.height_cm, 'Chiều cao (cm)');
    if (new Decimal(h).gt(260)) {
      throw new Error('Chiều cao (cm) không được vượt quá 260 cm.');
    }
    out.height_cm = h;
  }

  if (typeof raw.pregnancy === 'boolean') {
    out.pregnancy = raw.pregnancy;
  }

  if (typeof raw.ckd_stage === 'string' && raw.ckd_stage.trim() !== '') {
    out.ckd_stage = raw.ckd_stage.trim();
  }

  if (
    raw.gout_status === 'confirmed_gout' ||
    raw.gout_status === 'asymptomatic_hyperuricemia' ||
    raw.gout_status === 'unknown'
  ) {
    out.gout_status = raw.gout_status;
  }

  if (
    raw.diabetes_type === 'type1' ||
    raw.diabetes_type === 'type2' ||
    raw.diabetes_type === 'gestational' ||
    raw.diabetes_type === 'prediabetes' ||
    raw.diabetes_type === 'unknown'
  ) {
    out.diabetes_type = raw.diabetes_type;
  }

  if (typeof raw.uses_insulin === 'boolean') {
    out.uses_insulin = raw.uses_insulin;
  }

  if (
    raw.ckd_therapy === 'non_dialysis' ||
    raw.ckd_therapy === 'dialysis' ||
    raw.ckd_therapy === 'transplant' ||
    raw.ckd_therapy === 'unknown'
  ) {
    out.ckd_therapy = raw.ckd_therapy;
  }

  if (typeof raw.ckd_potassium_restricted === 'boolean') {
    out.ckd_potassium_restricted = raw.ckd_potassium_restricted;
  }

  if (typeof raw.ckd_phosphorus_restricted === 'boolean') {
    out.ckd_phosphorus_restricted = raw.ckd_phosphorus_restricted;
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizePersonalTargets(
  raw?: PersonalTargetRule[],
): PersonalTargetRule[] | undefined {
  if (!raw) return undefined;
  const normalized: PersonalTargetRule[] = [];
  for (const item of raw) {
    const threshold =
      typeof item.threshold === 'string' && item.threshold.trim() !== ''
        ? normalizePositiveDecimalString(item.threshold, 'Ngưỡng mục tiêu')
        : undefined;
    const minInc =
      typeof item.min_inclusive === 'string' && item.min_inclusive.trim() !== ''
        ? normalizePositiveDecimalString(item.min_inclusive, 'Ngưỡng tối thiểu')
        : undefined;
    const maxInc =
      typeof item.max_inclusive === 'string' && item.max_inclusive.trim() !== ''
        ? normalizePositiveDecimalString(item.max_inclusive, 'Ngưỡng tối đa')
        : undefined;

    if (item.operator === 'between') {
      if (!minInc || !maxInc || new Decimal(minInc).gt(new Decimal(maxInc))) {
        throw new Error('Khoảng mục tiêu từ tối thiểu đến tối đa chưa hợp lệ.');
      }
    } else if (!threshold) {
      throw new Error('Giá trị ngưỡng mục tiêu cá nhân không được để trống.');
    }

    normalized.push({
      ...item,
      ...(threshold !== undefined ? { threshold } : {}),
      ...(minInc !== undefined ? { min_inclusive: minInc } : {}),
      ...(maxInc !== undefined ? { max_inclusive: maxInc } : {}),
    });
  }
  return normalized;
}

export function ensureAllergenRules(rules: string[], allergenIds?: string[]): string[] {
  const seen = new Set<string>(rules);
  const out = [...rules];
  for (const alg of allergenIds ?? []) {
    const ruleId = `declared-${alg}`;
    if (!seen.has(ruleId)) {
      seen.add(ruleId);
      out.push(ruleId);
    }
  }
  return out;
}

function validateLocalDate(localDate: string): void {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(localDate);
  if (!match) {
    throw new Error(`Invalid local_date format (expected YYYY-MM-DD): ${localDate}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() + 1 !== month ||
    probe.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date: ${localDate}`);
  }
}

function generateId(prefix: string): string {
  return `${prefix}-${Crypto.randomUUID()}`;
}

export type ProfileMutationSyncEvent = {
  profileId: string;
  baseRev: number;
  localVersion: number;
  kind: 'put' | 'delete';
  snapshot?: FamilyProfileSnapshot;
};

export type ProfileSyncEnqueueHandler = (event: ProfileMutationSyncEvent) => Promise<void>;

export interface SqliteProfileRepositoryOptions {
  db?: ProfileDbAdapter;
  keyStore?: SecureKeyStoreAdapter;
  accountId?: string;
  deviceId?: string;
  seedDefaultsWhenEmpty?: boolean;
  now?: () => Date;
  onSyncEnqueue?: ProfileSyncEnqueueHandler;
}

export class SqliteProfileRepository implements ProfileModuleContract {
  readonly owner = 'ID-02' as const;
  readonly isFixture = false;

  private readonly db: ProfileDbAdapter;
  private readonly keyStore: SecureKeyStoreAdapter;
  private readonly accountId: string;
  private readonly deviceId: string;
  private readonly seedDefaultsWhenEmpty: boolean;
  private readonly now: () => Date;
  private readonly listeners = new Set<() => void>();
  private seedPromise: Promise<void> | null = null;
  private syncEnqueueHandler?: ProfileSyncEnqueueHandler;

  constructor(options: SqliteProfileRepositoryOptions = {}) {
    this.db =
      options.db ??
      (Platform.OS === 'web'
        ? new WebLocalStorageProfileDbAdapter()
        : new ExpoSqliteProfileDbAdapter());
    this.keyStore = options.keyStore ?? new ExpoSecureStoreKeyAdapter();
    this.accountId = options.accountId ?? DEFAULT_ACCOUNT_ID;
    this.deviceId = options.deviceId ?? DEFAULT_DEVICE_ID;
    this.seedDefaultsWhenEmpty = options.seedDefaultsWhenEmpty ?? true;
    this.now = options.now ?? (() => new Date());
    this.syncEnqueueHandler = options.onSyncEnqueue;
  }

  setSyncEnqueueHandler(handler?: ProfileSyncEnqueueHandler): void {
    this.syncEnqueueHandler = handler;
  }

  notifyExternalChange(): void {
    this.notifyListeners();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyListeners(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private async getAccountIdForAad(): Promise<string> {
    const vault = await this.db.getVaultState();
    return vault?.account_id ?? this.accountId;
  }

  private async sealProfileRow(
    key: Uint8Array,
    accountId: string,
    payload: SealedProfilePayload,
    serverRev: number,
  ): Promise<ProfileRow> {
    const counter = await this.db.reserveNextStorageCounter(accountId, this.deviceId);
    const nonce = buildLocalStorageNonce(counter);
    const aad = buildLocalAad({
      account_id: accountId,
      table: 'profile',
      profile_id: payload.id,
      local_version: payload.local_version,
    });
    const sealed = sealLocalJson(key, nonce, payload, aad);
    return {
      profile_id: payload.id,
      server_rev: serverRev,
      local_version: payload.local_version,
      deleted: payload.deleted ? 1 : 0,
      sealed_snapshot: sealed,
    };
  }

  private unsealProfileRow(
    key: Uint8Array,
    accountId: string,
    row: ProfileRow,
  ): SealedProfilePayload {
    const aad = buildLocalAad({
      account_id: accountId,
      table: 'profile',
      profile_id: row.profile_id,
      local_version: row.local_version,
    });
    const parsed = unsealLocalJson<SealedProfilePayload>(key, row.sealed_snapshot, aad);
    if (parsed.id !== row.profile_id || parsed.local_version !== row.local_version) {
      throw new ProfileStorageUnlockError(
        'WRONG_KEY_OR_CORRUPT',
        'Decrypted profile metadata does not match SQLite row identity/version.',
      );
    }
    return parsed;
  }

  private toSnapshot(
    payload: SealedProfilePayload,
    dailyConfirmations?: DailyConfirmationEntry[],
  ): FamilyProfileSnapshot {
    return {
      id: payload.id,
      display_name: payload.display_name,
      avatar_label: payload.avatar_label,
      role_label: payload.role_label,
      allergen_ids: payload.allergen_ids ? [...payload.allergen_ids] : undefined,
      custom_allergens: payload.custom_allergens ? [...payload.custom_allergens] : undefined,
      condition_ids: payload.condition_ids ? [...payload.condition_ids] : undefined,
      clinical_context: payload.clinical_context ? { ...payload.clinical_context } : undefined,
      personal_targets: payload.personal_targets
        ? payload.personal_targets.map((t) => ({ ...t }))
        : undefined,
      rules: [...payload.rules],
      portion: payload.portion ? { ...payload.portion } : undefined,
      daily_confirmations: dailyConfirmations,
      local_version: payload.local_version,
      source: 'sqlite',
      conflicting_fields: payload.conflicting_fields?.length
        ? [...payload.conflicting_fields]
        : undefined,
    };
  }

  private async resolveKeyWithLegacyMigration(
    accountId: string,
    allowCreateWhenEmpty: boolean,
  ): Promise<Uint8Array | null> {
    const { key } = await this.resolveKeyAndActiveRows(accountId, allowCreateWhenEmpty);
    return key;
  }

  private async resolveKeyAndActiveRows(
    accountId: string,
    allowCreateWhenEmpty: boolean,
  ): Promise<{ key: Uint8Array | null; activeRows: ProfileRow[] }> {
    const allRows = await this.db.listProfileRows(true);
    if (allRows.length === 0) {
      if (!allowCreateWhenEmpty) {
        return { key: null, activeRows: [] };
      }
      return {
        key: await resolveOrCreateLocalKey(this.keyStore, accountId, false),
        activeRows: [],
      };
    }

    const legacyRows = allRows.filter((r) => isLegacyDevPlaintextBlob(r.sealed_snapshot));
    const hasRealEncryptedRows = legacyRows.length < allRows.length;
    const key = await resolveOrCreateLocalKey(this.keyStore, accountId, hasRealEncryptedRows);

    if (legacyRows.length > 0) {
      const timestamp = this.now().toISOString();
      const migrated: ProfileRow[] = [];
      const migratedMap = new Map<string, ProfileRow>();
      for (const legacy of legacyRows) {
        const unpacked = unpackProfileSnapshot(legacy.sealed_snapshot);
        const payload: SealedProfilePayload = {
          schema_version: 1,
          id: legacy.profile_id,
          display_name: unpacked.display_name,
          avatar_label: unpacked.avatar_label,
          role_label: unpacked.role_label,
          allergen_ids: unpacked.allergen_ids ? [...unpacked.allergen_ids] : undefined,
          rules: ensureAllergenRules([...unpacked.rules], unpacked.allergen_ids),
          portion: unpacked.portion ? { ...unpacked.portion } : undefined,
          local_version: legacy.local_version,
          deleted: legacy.deleted === 1,
          updated_at: timestamp,
        };
        const sealedRow = await this.sealProfileRow(key, accountId, payload, legacy.server_rev);
        migrated.push(sealedRow);
        migratedMap.set(sealedRow.profile_id, sealedRow);
      }
      await this.db.upsertProfileRowsBatch(migrated);
      return {
        key,
        activeRows: allRows
          .map((r) => migratedMap.get(r.profile_id) ?? r)
          .filter((r) => r.deleted === 0),
      };
    }

    return {
      key,
      activeRows: allRows.filter((r) => r.deleted === 0),
    };
  }

  async seedDefaultFamilyIfEmpty(): Promise<number> {
    if (!this.seedPromise) {
      this.seedPromise = (async () => {
        const accountId = await this.getAccountIdForAad();
        const hasRows = await this.db.hasAnyProfileRows();
        if (hasRows) {
          await this.resolveKeyWithLegacyMigration(accountId, false);
          return;
        }
        if (this.seedDefaultsWhenEmpty) {
          const key = await resolveOrCreateLocalKey(this.keyStore, accountId, false);
          const timestamp = this.now().toISOString();
          const rows: ProfileRow[] = [];
          for (const member of DEFAULT_FAMILY_PROFILES) {
            const payload: SealedProfilePayload = {
              schema_version: 1,
              id: normalizeProfileUuid(member.id),
              display_name: member.display_name,
              avatar_label: member.avatar_label,
              role_label: member.role_label,
              allergen_ids: member.allergen_ids ? [...member.allergen_ids] : undefined,
              rules: ensureAllergenRules([...member.rules], member.allergen_ids),
              portion: member.portion ? { ...member.portion } : undefined,
              local_version: member.local_version,
              deleted: false,
              updated_at: timestamp,
            };
            rows.push(await this.sealProfileRow(key, accountId, payload, 0));
          }
          await this.db.upsertProfileRowsBatch(rows);
        }
      })();
    }
    try {
      await this.seedPromise;
    } catch (err) {
      this.seedPromise = null;
      throw err;
    }
    const rows = await this.db.listProfileRows(false);
    return rows.length;
  }

  async resetDefaultFamily(): Promise<FamilyProfileSnapshot[]> {
    this.seedPromise = null;
    await this.db.clearAllProfileData();
    await this.seedDefaultFamilyIfEmpty();
    this.notifyListeners();
    return this.listProfiles();
  }

  async listProfiles(): Promise<FamilyProfileSnapshot[]> {
    if (this.seedDefaultsWhenEmpty) {
      await this.seedDefaultFamilyIfEmpty();
    }
    const accountId = await this.getAccountIdForAad();
    const { key, activeRows } = await this.resolveKeyAndActiveRows(accountId, false);
    if (!key) {
      return [];
    }
    return activeRows
      .map((r) => this.toSnapshot(this.unsealProfileRow(key, accountId, r)))
      .sort((a, b) => {
        const idxA = DEFAULT_ORDER.get(a.id) ?? 999;
        const idxB = DEFAULT_ORDER.get(b.id) ?? 999;
        if (idxA !== idxB) return idxA - idxB;
        return a.display_name.localeCompare(b.display_name);
      });
  }

  async getProfile(profileId: string): Promise<FamilyProfileSnapshot | null> {
    const accountId = await this.getAccountIdForAad();
    const row = await this.db.getProfileRow(profileId);
    if (!row || row.deleted === 1) {
      return null;
    }
    const key = await this.resolveKeyWithLegacyMigration(accountId, false);
    if (!key) {
      return null;
    }
    const freshRow = (await this.db.getProfileRow(profileId)) ?? row;
    const payload = this.unsealProfileRow(key, accountId, freshRow);
    if (payload.deleted) {
      return null;
    }
    return this.toSnapshot(payload);
  }

  async createProfile(input: CreateProfileInput): Promise<FamilyProfileSnapshot> {
    const displayName = input.display_name.trim();
    if (!displayName) {
      throw new Error('Tên hiển thị hồ sơ không được để trống.');
    }
    const normalizedPortion = input.portion
      ? {
          amount: normalizePositiveDecimalString(input.portion.amount, 'Khẩu phần mặc định'),
          unit: input.portion.unit.trim() || 'g',
        }
      : undefined;

    const profileId = input.id?.trim() || Crypto.randomUUID();
    const existing = await this.db.getProfileRow(profileId);
    if (existing && existing.deleted === 0) {
      throw new Error(`Profile ${profileId} already exists.`);
    }
    if (existing && existing.deleted === 1 && existing.server_rev > 0) {
      throw new Error(`Không thể khôi phục hồ sơ đã xóa (tombstone: ${profileId}).`);
    }

    const accountId = await this.getAccountIdForAad();
    const key = (await this.resolveKeyWithLegacyMigration(accountId, true))!;
    const nextVersion = existing ? existing.local_version + 1 : 1;

    const normalizedAllergens = normalizeOptionalStringList(input.allergen_ids);
    const normalizedCustomAllergens = normalizeOptionalStringList(input.custom_allergens);
    const normalizedConditions = normalizeOptionalStringList(input.condition_ids);
    const normalizedContext = normalizeClinicalContext(input.clinical_context);
    const normalizedTargets = normalizePersonalTargets(input.personal_targets);

    const payload: SealedProfilePayload = {
      schema_version: 1,
      id: profileId,
      display_name: displayName,
      avatar_label: input.avatar_label?.trim() || undefined,
      role_label: input.role_label?.trim() || undefined,
      allergen_ids: normalizedAllergens,
      custom_allergens: normalizedCustomAllergens,
      condition_ids: normalizedConditions,
      clinical_context: normalizedContext,
      personal_targets: normalizedTargets,
      rules: ensureAllergenRules([...input.rules], normalizedAllergens),
      portion: normalizedPortion,
      local_version: nextVersion,
      deleted: false,
      updated_at: this.now().toISOString(),
    };

    const baseRev = existing?.server_rev ?? 0;
    const row = await this.sealProfileRow(key, accountId, payload, baseRev);
    await this.db.upsertProfileRow(row);
    const snapshot = this.toSnapshot(payload);
    if (this.syncEnqueueHandler) {
      await this.syncEnqueueHandler({
        profileId,
        baseRev,
        localVersion: payload.local_version,
        kind: 'put',
        snapshot,
      });
    }
    this.notifyListeners();
    return snapshot;
  }

  async updateProfile(
    profileId: string,
    patch: UpdateProfileInput,
  ): Promise<FamilyProfileSnapshot> {
    const accountId = await this.getAccountIdForAad();
    const key = await this.resolveKeyWithLegacyMigration(accountId, false);
    const existingRow = await this.db.getProfileRow(profileId);
    if (!existingRow || existingRow.deleted === 1 || !key) {
      throw new Error(`Profile ${profileId} not found.`);
    }
    const current = this.unsealProfileRow(key, accountId, existingRow);
    if (current.deleted) {
      throw new Error(`Profile ${profileId} has been deleted.`);
    }

    const nextDisplayName =
      patch.display_name !== undefined ? patch.display_name.trim() : current.display_name;
    if (!nextDisplayName) {
      throw new Error('Tên hiển thị hồ sơ không được để trống.');
    }

    const nextPortion =
      patch.portion === null
        ? undefined
        : patch.portion !== undefined
          ? {
              amount: normalizePositiveDecimalString(patch.portion.amount, 'Khẩu phần mặc định'),
              unit: patch.portion.unit.trim() || 'g',
            }
          : current.portion;

    const nextAllergens =
      patch.allergen_ids !== undefined
        ? normalizeOptionalStringList(patch.allergen_ids)
        : current.allergen_ids;
    const nextCustomAllergens =
      patch.custom_allergens !== undefined
        ? normalizeOptionalStringList(patch.custom_allergens)
        : current.custom_allergens;
    const nextConditions =
      patch.condition_ids !== undefined
        ? normalizeOptionalStringList(patch.condition_ids)
        : current.condition_ids;
    const nextContext =
      patch.clinical_context === null
        ? undefined
        : patch.clinical_context !== undefined
          ? normalizeClinicalContext(patch.clinical_context)
          : current.clinical_context;
    const nextTargets =
      patch.personal_targets !== undefined
        ? normalizePersonalTargets(patch.personal_targets)
        : current.personal_targets;
    const baseRules = patch.rules !== undefined ? [...patch.rules] : [...current.rules];

    const updated: SealedProfilePayload = {
      schema_version: 1,
      id: current.id,
      display_name: nextDisplayName,
      avatar_label:
        patch.avatar_label !== undefined
          ? patch.avatar_label.trim() || undefined
          : current.avatar_label,
      role_label:
        patch.role_label !== undefined
          ? patch.role_label.trim() || undefined
          : current.role_label,
      allergen_ids: nextAllergens,
      custom_allergens: nextCustomAllergens,
      condition_ids: nextConditions,
      clinical_context: nextContext,
      personal_targets: nextTargets,
      rules: ensureAllergenRules(baseRules, nextAllergens),
      portion: nextPortion,
      local_version: current.local_version + 1,
      deleted: false,
      updated_at: this.now().toISOString(),
      conflicting_fields: current.conflicting_fields,
      rev_snapshots: current.rev_snapshots,
    };

    const nextRow = await this.sealProfileRow(key, accountId, updated, existingRow.server_rev);
    await this.db.upsertProfileRow(nextRow);
    const snapshot = this.toSnapshot(updated);
    if (this.syncEnqueueHandler) {
      await this.syncEnqueueHandler({
        profileId: updated.id,
        baseRev: existingRow.server_rev,
        localVersion: updated.local_version,
        kind: 'put',
        snapshot,
      });
    }
    this.notifyListeners();
    return snapshot;
  }

  async deleteProfile(profileId: string): Promise<void> {
    const accountId = await this.getAccountIdForAad();
    const key = await this.resolveKeyWithLegacyMigration(accountId, false);
    const existingRow = await this.db.getProfileRow(profileId);
    if (!existingRow || existingRow.deleted === 1 || !key) {
      return;
    }
    // Verify current ciphertext before creating tombstone
    const current = this.unsealProfileRow(key, accountId, existingRow);

    const tombstone: SealedProfilePayload = {
      schema_version: 1,
      id: current.id,
      display_name: '',
      rules: [],
      local_version: current.local_version + 1,
      deleted: true,
      updated_at: this.now().toISOString(),
    };
    const nextRow = await this.sealProfileRow(key, accountId, tombstone, existingRow.server_rev);
    await this.db.deleteProfileRowAndChildren(nextRow);
    if (this.syncEnqueueHandler) {
      await this.syncEnqueueHandler({
        profileId: current.id,
        baseRev: existingRow.server_rev,
        localVersion: tombstone.local_version,
        kind: 'delete',
      });
    }
    this.notifyListeners();
  }

  async addDailyConfirmation(
    profileId: string,
    input: DailyConfirmationInput,
  ): Promise<DailyConfirmationEntry> {
    const accountId = await this.getAccountIdForAad();
    const key = await this.resolveKeyWithLegacyMigration(accountId, false);
    const existingRow = await this.db.getProfileRow(profileId);
    if (!existingRow || existingRow.deleted === 1 || !key) {
      throw new Error(`Profile ${profileId} not found.`);
    }
    // Verify profile can be unlocked
    this.unsealProfileRow(key, accountId, existingRow);

    const normalizedAmount = normalizePositiveDecimalString(input.amount, 'Lượng xác nhận');
    const nowDate = this.now();
    const timezone = input.timezone?.trim() || getDeviceTimezone();
    const localDate = input.local_date?.trim() || formatLocalDate(nowDate, timezone);
    validateLocalDate(localDate);

    // Replace existing logical record for same (profile_id, local_date, metric, unit)
    const existingEntries = await this.listDailyConfirmations(profileId, localDate);
    const matchingLogical = existingEntries.find(
      (e) => e.metric === input.metric && e.unit === input.unit,
    );

    const entryId = input.entry_id?.trim() || matchingLogical?.entry_id || generateId('daily');
    const payload: SealedDailyConfirmationPayload = {
      schema_version: 1,
      local_version: 1,
      entry_id: entryId,
      profile_id: profileId,
      local_date: localDate,
      timezone,
      confirmed_at: nowDate.toISOString(),
      metric: input.metric,
      amount: normalizedAmount,
      unit: input.unit,
      scope: input.scope ?? 'day',
      includes_current_portion: input.includes_current_portion,
      note: input.note?.trim() || undefined,
    };

    const counter = await this.db.reserveNextStorageCounter(accountId, this.deviceId);
    const nonce = buildLocalStorageNonce(counter);
    const aad = buildLocalAad({
      account_id: accountId,
      table: 'daily_confirmation',
      profile_id: profileId,
      entry_id: entryId,
      local_version: 1,
    });
    const sealedBody = sealLocalJson(key, nonce, payload, aad);
    await this.db.upsertDailyConfirmationRow({
      profile_id: profileId,
      entry_id: entryId,
      sealed_body: sealedBody,
    });
    this.notifyListeners();

    const { schema_version: _sv, local_version: _lv, ...entry } = payload;
    return entry;
  }

  async listDailyConfirmations(
    profileId: string,
    localDate?: string,
  ): Promise<DailyConfirmationEntry[]> {
    const accountId = await this.getAccountIdForAad();
    const rows = await this.db.listDailyConfirmationRows(profileId);
    if (rows.length === 0) {
      return [];
    }
    const key = await resolveOrCreateLocalKey(this.keyStore, accountId, true);
    const entries = rows.map((row) => {
      const aad = buildLocalAad({
        account_id: accountId,
        table: 'daily_confirmation',
        profile_id: row.profile_id,
        entry_id: row.entry_id,
        local_version: 1,
      });
      const parsed = unsealLocalJson<SealedDailyConfirmationPayload>(key, row.sealed_body, aad);
      const { schema_version: _sv, local_version: _lv, ...entry } = parsed;
      return entry;
    });
    const filtered = localDate ? entries.filter((e) => e.local_date === localDate) : entries;
    return filtered.sort((a, b) => a.confirmed_at.localeCompare(b.confirmed_at));
  }

  /**
   * Returns unlocked family snapshots including confirmed daily entries (for KB-02 & SCAN-05).
   * Uses a single batched SQLite read and single key lookup for low UI latency.
   */
  async getEvaluationSnapshots(options?: {
    localDate?: string;
  }): Promise<FamilyProfileSnapshot[]> {
    if (this.seedDefaultsWhenEmpty) {
      await this.seedDefaultFamilyIfEmpty();
    }
    const accountId = await this.getAccountIdForAad();
    const { key, activeRows } = await this.resolveKeyAndActiveRows(accountId, false);
    if (!key || activeRows.length === 0) {
      return [];
    }

    const dailyRows = await this.db.listDailyConfirmationRows();
    const dailyByProfile = new Map<string, DailyConfirmationEntry[]>();
    if (dailyRows.length > 0) {
      const localDate = options?.localDate;
      for (const row of dailyRows) {
        const aad = buildLocalAad({
          account_id: accountId,
          table: 'daily_confirmation',
          profile_id: row.profile_id,
          entry_id: row.entry_id,
          local_version: 1,
        });
        const parsed = unsealLocalJson<SealedDailyConfirmationPayload>(key, row.sealed_body, aad);
        if (localDate && parsed.local_date !== localDate) {
          continue;
        }
        const { schema_version: _sv, local_version: _lv, ...entry } = parsed;
        const list = dailyByProfile.get(row.profile_id);
        if (list) {
          list.push(entry);
        } else {
          dailyByProfile.set(row.profile_id, [entry]);
        }
      }
      for (const list of dailyByProfile.values()) {
        list.sort((a, b) => a.confirmed_at.localeCompare(b.confirmed_at));
      }
    }

    return activeRows
      .map((r) => {
        const payload = this.unsealProfileRow(key, accountId, r);
        return this.toSnapshot(payload, dailyByProfile.get(payload.id) ?? []);
      })
      .sort((a, b) => {
        const idxA = DEFAULT_ORDER.get(a.id) ?? 999;
        const idxB = DEFAULT_ORDER.get(b.id) ?? 999;
        if (idxA !== idxB) return idxA - idxB;
        return a.display_name.localeCompare(b.display_name);
      });
  }
}

export const sqliteProfileModule = new SqliteProfileRepository({ seedDefaultsWhenEmpty: false });
