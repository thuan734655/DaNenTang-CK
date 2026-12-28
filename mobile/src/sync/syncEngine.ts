import { ConflictFieldKey, FamilyProfileSnapshot } from '../app/contracts';
import {
  buildLocalAad,
  buildLocalStorageNonce,
  ExpoSecureStoreKeyAdapter,
  ProfileStorageUnlockError,
  resolveOrCreateLocalKey,
  sealLocalJson,
  SecureKeyStoreAdapter,
  unsealLocalJson,
} from '../storage/localCrypto';
import { decodeUtf8, encodeUtf8 } from '../storage/profileCodec';
import { getDeviceDatabase } from '../storage/sqliteClient';
import {
  DailyConfirmationRow,
  isUuidString,
  normalizeProfileUuid,
  ProfileRow,
  SealedDailyConfirmationPayload,
  SealedProfilePayload,
} from '../storage/sqliteProfiles';
import {
  computeConflictingFields,
  SyncedSnapshotBase,
  toSnapshotBase,
} from './conflictDiff';
import {
  base64ToBytes,
  buildDeviceAuthMessage,
  buildSyncAad,
  buildSyncNonce,
  bytesToBase64,
  ed25519Sign,
  sealSyncPayload,
  sha256Hex,
  unsealSyncPayload,
} from './deviceCrypto';
import {
  DeviceIdentityKeys,
  FetchLike,
  generateUuidV4,
  getDefaultSyncApiBaseUrl,
  loadEpochKey,
  SyncApiError,
  SyncSecretStore,
} from './devicePairing';

export type SyncChangeKind = 'put' | 'delete';
export type SyncChangeOutcome = 'applied' | 'conflict';
export type OutboxState = 'pending' | 'sending' | 'blocked';

export interface OutboxRow {
  queue_no: number;
  op_id: string;
  profile_id: string;
  base_rev: number;
  local_version: number;
  kind: SyncChangeKind;
  epoch: number;
  schema_version: number;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  resolves: string;
  state: OutboxState;
  attempts: number;
}

export interface ConflictRow {
  conflict_op: string;
  profile_id: string;
  at_head_rev: number;
  sealed_branch: Uint8Array;
}

export interface VaultSyncState {
  account_id: string;
  device_id: string;
  cursor_no: number;
  current_epoch: number;
  nonce_prefix: number | null;
  last_counter: number;
}

export interface ServerSyncChange {
  account_id: string;
  cursor_no: number;
  op_id: string;
  profile_id: string;
  device_id: string;
  base_rev: number;
  head_rev: number;
  outcome: SyncChangeOutcome;
  kind: SyncChangeKind;
  epoch: number;
  wire_version: number;
  nonce_b64: string;
  ciphertext_b64: string;
  resolved_ops: string[];
  received_at: string;
}

export interface SubmitChangeResponse {
  change: ServerSyncChange;
  idempotent_replay: boolean;
}

export interface PullChangesResponse {
  account_id: string;
  current_epoch: number;
  last_cursor: number;
  after_cursor: number;
  events: ServerSyncChange[];
  has_more: boolean;
}

export interface SyncedProfilePlaintext {
  schema_version: 1;
  profile_id: string;
  kind: SyncChangeKind;
  local_version: number;
  snapshot?: FamilyProfileSnapshot;
  deleted: boolean;
  updated_at: string;
}

export interface PulledPageItem {
  event: ServerSyncChange;
  plaintext: SyncedProfilePlaintext;
}

export interface OpReceiptResponse {
  found: boolean;
  change: ServerSyncChange | null;
  current_epoch: number;
}

export interface ConflictBranchPayload {
  op_id: string;
  profile_id: string;
  device_id?: string;
  base_rev: number;
  at_head_rev: number;
  local_version: number;
  kind: SyncChangeKind;
  epoch?: number;
  base_snapshot?: SyncedSnapshotBase;
  head_snapshot?: SyncedSnapshotBase;
  branch_snapshot?: SyncedSnapshotBase;
  conflicting_fields: ConflictFieldKey[];
  source: 'local_outbox_conflict' | 'remote_pull_conflict';
  plaintext?: SyncedProfilePlaintext;
}

export interface DecryptedConflictBranch {
  conflict_op: string;
  profile_id: string;
  at_head_rev: number;
  branch: ConflictBranchPayload;
}

export interface SyncOutboxAdapter {
  getVaultSyncState(): Promise<VaultSyncState | null>;
  ensureVaultSyncState(params: {
    accountId: string;
    deviceId: string;
    currentEpoch: number;
    noncePrefix: number;
  }): Promise<VaultSyncState>;
  updateVaultEpoch(accountId: string, newEpoch: number): Promise<void>;
  reserveNextSyncCounter(accountId: string, deviceId: string): Promise<{
    counter: number;
    noncePrefix: number;
    epoch: number;
  }>;
  reserveNextStorageCounter(accountId: string, deviceId: string): Promise<number>;
  getProfileRow(profileId: string): Promise<ProfileRow | null>;
  enqueueOutbox(row: Omit<OutboxRow, 'queue_no'>): Promise<OutboxRow>;
  listPendingOutbox(): Promise<OutboxRow[]>;
  hasBlockedOutboxForProfile(profileId: string): Promise<boolean>;
  countPendingOutbox(): Promise<number>;
  markOutboxSending(opId: string): Promise<void>;
  reencryptOutboxItem(params: {
    oldOpId: string;
    newRow: Omit<OutboxRow, 'queue_no'>;
  }): Promise<OutboxRow>;
  cancelPendingUnsyncedOutboxForProfile(profileId: string): Promise<boolean>;
  markOutboxDone(
    opId: string,
    profileId: string,
    headRev: number,
    accountId?: string,
    localKey?: Uint8Array,
    appliedSnapshot?: SyncedSnapshotBase,
    resolvedOps?: string[],
  ): Promise<void>;
  markOutboxConflict(
    item: OutboxRow,
    headRev: number,
    accountId: string,
    localKey: Uint8Array,
    branchPlaintext?: SyncedProfilePlaintext,
  ): Promise<void>;
  markOutboxAttemptFailed(opId: string, block?: boolean): Promise<void>;
  listConflictBranches(
    accountId: string,
    localKey: Uint8Array,
    profileId?: string,
  ): Promise<DecryptedConflictBranch[]>;
  applyLocalConflictResolution(params: {
    accountId: string;
    profileId: string;
    resolvedOpIds: string[];
    nextRow: ProfileRow;
    outboxRow: Omit<OutboxRow, 'queue_no'>;
  }): Promise<OutboxRow>;
  applyPulledPageAtomic(params: {
    accountId: string;
    newCursor: number;
    items: PulledPageItem[];
    localKey: Uint8Array;
    beforeCommitHook?: (items: PulledPageItem[]) => Promise<void>;
  }): Promise<void>;
}

function toUint8(val: Uint8Array | ArrayBuffer | number[]): Uint8Array {
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  return new Uint8Array(val);
}

const MAX_STORED_REV_SNAPSHOTS = 5;

function upsertRevSnapshot(
  existing: Record<string, SyncedSnapshotBase> | undefined,
  rev: number,
  snap: SyncedSnapshotBase,
): Record<string, SyncedSnapshotBase> {
  const next: Record<string, SyncedSnapshotBase> = { ...(existing ?? {}) };
  next[String(rev)] = toSnapshotBase(snap);
  const keys = Object.keys(next).sort((a, b) => Number(a) - Number(b));
  while (keys.length > MAX_STORED_REV_SNAPSHOTS) {
    const oldest = keys.shift();
    if (oldest !== undefined) {
      delete next[oldest];
    }
  }
  return next;
}

function unsealLocalProfileRow(
  localKey: Uint8Array,
  accountId: string,
  row: ProfileRow,
): SealedProfilePayload {
  const aad = buildLocalAad({
    account_id: accountId,
    table: 'profile',
    profile_id: row.profile_id,
    local_version: row.local_version,
  });
  return unsealLocalJson<SealedProfilePayload>(localKey, toUint8(row.sealed_snapshot), aad);
}

function sealLocalProfileRow(params: {
  localKey: Uint8Array;
  accountId: string;
  counter: number;
  payload: SealedProfilePayload;
  serverRev: number;
}): ProfileRow {
  const nonce = buildLocalStorageNonce(params.counter);
  const aad = buildLocalAad({
    account_id: params.accountId,
    table: 'profile',
    profile_id: params.payload.id,
    local_version: params.payload.local_version,
  });
  const sealed = sealLocalJson(params.localKey, nonce, params.payload, aad);
  return {
    profile_id: params.payload.id,
    server_rev: params.serverRev,
    local_version: params.payload.local_version,
    deleted: params.payload.deleted ? 1 : 0,
    sealed_snapshot: sealed,
  };
}

function buildAppliedProfilePayload(
  item: PulledPageItem,
  options?: {
    localVersionOverride?: number;
    revSnapshots?: Record<string, SyncedSnapshotBase>;
    conflictingFields?: ConflictFieldKey[];
  },
): SealedProfilePayload {
  const { event, plaintext } = item;
  const lv = options?.localVersionOverride ?? plaintext.local_version;
  if (event.kind === 'delete' || plaintext.deleted) {
    return {
      schema_version: 1,
      id: event.profile_id,
      display_name: '',
      rules: [],
      local_version: lv,
      deleted: true,
      updated_at: plaintext.updated_at,
    };
  }
  const snap = plaintext.snapshot;
  return {
    schema_version: 1,
    id: event.profile_id,
    display_name: snap?.display_name ?? 'Thành viên',
    avatar_label: snap?.avatar_label,
    role_label: snap?.role_label,
    allergen_ids: snap?.allergen_ids ? [...snap.allergen_ids] : undefined,
    custom_allergens: snap?.custom_allergens ? [...snap.custom_allergens] : undefined,
    condition_ids: snap?.condition_ids ? [...snap.condition_ids] : undefined,
    clinical_context: snap?.clinical_context ? { ...snap.clinical_context } : undefined,
    personal_targets: snap?.personal_targets
      ? snap.personal_targets.map((t) => ({ ...t }))
      : undefined,
    rules: snap?.rules ? [...snap.rules] : [],
    portion: snap?.portion ? { ...snap.portion } : undefined,
    local_version: lv,
    deleted: false,
    updated_at: plaintext.updated_at,
    ...(options?.conflictingFields && options.conflictingFields.length > 0
      ? { conflicting_fields: [...options.conflictingFields] }
      : {}),
    ...(options?.revSnapshots ? { rev_snapshots: options.revSnapshots } : {}),
  };
}

function sealBranchPayload(params: {
  localKey: Uint8Array;
  accountId: string;
  counter: number;
  conflictOp: string;
  profileId: string;
  headRev: number;
  branchData: ConflictBranchPayload;
}): Uint8Array {
  const nonce = buildLocalStorageNonce(params.counter);
  const aad = buildLocalAad({
    account_id: params.accountId,
    table: 'conflict',
    profile_id: params.profileId,
    entry_id: params.conflictOp,
    local_version: params.headRev,
  });
  return sealLocalJson(params.localKey, nonce, params.branchData, aad);
}

function unsealBranchPayload(params: {
  localKey: Uint8Array;
  accountId: string;
  row: ConflictRow;
}): ConflictBranchPayload {
  const aad = buildLocalAad({
    account_id: params.accountId,
    table: 'conflict',
    profile_id: params.row.profile_id,
    entry_id: params.row.conflict_op,
    local_version: params.row.at_head_rev,
  });
  return unsealLocalJson<ConflictBranchPayload>(params.localKey, toUint8(params.row.sealed_branch), aad);
}

export class ExpoSqliteSyncOutboxAdapter implements SyncOutboxAdapter {
  private readonly keyStore: SecureKeyStoreAdapter;

  constructor(keyStore?: SecureKeyStoreAdapter) {
    this.keyStore = keyStore ?? new ExpoSecureStoreKeyAdapter();
  }

  async getVaultSyncState(): Promise<VaultSyncState | null> {
    const db = await getDeviceDatabase();
    const row = await db.getFirstAsync<VaultSyncState>(
      `SELECT account_id, device_id, cursor_no, current_epoch, nonce_prefix, last_counter
       FROM vault WHERE singleton = 1;`,
    );
    return row ?? null;
  }

  async ensureVaultSyncState(params: {
    accountId: string;
    deviceId: string;
    currentEpoch: number;
    noncePrefix: number;
  }): Promise<VaultSyncState> {
    const db = await getDeviceDatabase();
    const existingVault = await db.getFirstAsync<{
      account_id: string;
      device_id: string;
      last_storage_counter: number;
    }>('SELECT account_id, device_id, last_storage_counter FROM vault WHERE singleton = 1;');

    if (!existingVault) {
      await resolveOrCreateLocalKey(this.keyStore, params.accountId, false);
      await db.withExclusiveTransactionAsync(async (txn) => {
        await txn.runAsync(
          `INSERT OR IGNORE INTO vault
             (singleton, account_id, device_id, cursor_no, current_epoch, nonce_prefix, last_counter, last_storage_counter, highest_release_seen)
           VALUES (1, ?, ?, 0, ?, ?, 0, 0, 0);`,
          params.accountId,
          params.deviceId,
          params.currentEpoch,
          params.noncePrefix,
        );
      });
      return (await this.getVaultSyncState())!;
    }

    if (existingVault.account_id === params.accountId) {
      await resolveOrCreateLocalKey(this.keyStore, params.accountId, false);
      await db.withExclusiveTransactionAsync(async (txn) => {
        await txn.runAsync(
          `UPDATE vault
           SET device_id = ?, current_epoch = ?, nonce_prefix = ?
           WHERE singleton = 1;`,
          params.deviceId,
          params.currentEpoch,
          params.noncePrefix,
        );
      });
      return (await this.getVaultSyncState())!;
    }

    // Migrate existing local profiles/confirmations & local encryption key atomically to new account_id.
    const oldAccountId = existingVault.account_id;
    const oldKey = await this.keyStore.getLocalStorageKey(oldAccountId);
    const existingNewKey = await this.keyStore.getLocalStorageKey(params.accountId);
    const newKey = existingNewKey ?? oldKey ?? (await this.keyStore.generateRandomKey());
    if (!existingNewKey) {
      await this.keyStore.setLocalStorageKey(params.accountId, newKey);
    }

    await db.withExclusiveTransactionAsync(async (txn) => {
      const profileRows = await txn.getAllAsync<ProfileRow>(
        'SELECT profile_id, server_rev, local_version, deleted, sealed_snapshot FROM profile;',
      );
      const dailyRows = await txn.getAllAsync<DailyConfirmationRow>(
        'SELECT profile_id, entry_id, sealed_body FROM daily_confirmation;',
      );

      let counter = existingVault.last_storage_counter;
      if ((profileRows.length > 0 || dailyRows.length > 0) && !oldKey) {
        throw new ProfileStorageUnlockError(
          'MISSING_KEY',
          'Thiếu khóa cục bộ cũ để di chuyển dữ liệu hồ sơ sang tài khoản sync.',
        );
      }

      const idMap = new Map<string, string>();
      if (oldKey) {
        for (const p of profileRows) {
          const oldAad = buildLocalAad({
            account_id: oldAccountId,
            table: 'profile',
            profile_id: p.profile_id,
            local_version: p.local_version,
          });
          const payload = unsealLocalJson<SealedProfilePayload>(
            oldKey,
            toUint8(p.sealed_snapshot),
            oldAad,
          );
          const nextProfileId = normalizeProfileUuid(p.profile_id);
          idMap.set(p.profile_id, nextProfileId);
          payload.id = nextProfileId;

          counter += 1;
          const newNonce = buildLocalStorageNonce(counter);
          const newAad = buildLocalAad({
            account_id: params.accountId,
            table: 'profile',
            profile_id: nextProfileId,
            local_version: payload.local_version,
          });
          const resealed = sealLocalJson(newKey, newNonce, payload, newAad);

          if (nextProfileId !== p.profile_id) {
            await txn.runAsync(
              `INSERT INTO profile (profile_id, server_rev, local_version, deleted, sealed_snapshot)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(profile_id) DO UPDATE SET
                 server_rev = excluded.server_rev,
                 local_version = excluded.local_version,
                 deleted = excluded.deleted,
                 sealed_snapshot = excluded.sealed_snapshot;`,
              nextProfileId,
              p.server_rev,
              p.local_version,
              p.deleted,
              resealed,
            );
            await txn.runAsync(
              'UPDATE daily_confirmation SET profile_id = ? WHERE profile_id = ?;',
              nextProfileId,
              p.profile_id,
            );
            await txn.runAsync(
              'UPDATE scan_result SET profile_id = ? WHERE profile_id = ?;',
              nextProfileId,
              p.profile_id,
            );
            await txn.runAsync(
              'UPDATE outbox SET profile_id = ? WHERE profile_id = ?;',
              nextProfileId,
              p.profile_id,
            );
            await txn.runAsync(
              'UPDATE conflict SET profile_id = ? WHERE profile_id = ?;',
              nextProfileId,
              p.profile_id,
            );
            await txn.runAsync('DELETE FROM profile WHERE profile_id = ?;', p.profile_id);
          } else {
            await txn.runAsync(
              'UPDATE profile SET sealed_snapshot = ? WHERE profile_id = ?;',
              resealed,
              p.profile_id,
            );
          }
        }

        for (const d of dailyRows) {
          const oldPid = Array.from(idMap.entries()).find(([, v]) => v === d.profile_id)?.[0] ?? d.profile_id;
          const oldAad = buildLocalAad({
            account_id: oldAccountId,
            table: 'daily_confirmation',
            profile_id: oldPid,
            entry_id: d.entry_id,
            local_version: 1,
          });
          const body = unsealLocalJson<SealedDailyConfirmationPayload>(
            oldKey,
            toUint8(d.sealed_body),
            oldAad,
          );
          const mappedPid = idMap.get(oldPid) ?? d.profile_id;
          body.profile_id = mappedPid;
          counter += 1;
          const newNonce = buildLocalStorageNonce(counter);
          const newAad = buildLocalAad({
            account_id: params.accountId,
            table: 'daily_confirmation',
            profile_id: mappedPid,
            entry_id: d.entry_id,
            local_version: body.local_version,
          });
          const resealedBody = sealLocalJson(newKey, newNonce, body, newAad);
          await txn.runAsync(
            'UPDATE daily_confirmation SET sealed_body = ? WHERE profile_id = ? AND entry_id = ?;',
            resealedBody,
            mappedPid,
            d.entry_id,
          );
        }
      }

      await txn.runAsync(
        `UPDATE vault
         SET account_id = ?, device_id = ?, current_epoch = ?, nonce_prefix = ?, last_storage_counter = ?
         WHERE singleton = 1;`,
        params.accountId,
        params.deviceId,
        params.currentEpoch,
        params.noncePrefix,
        counter,
      );
    });

    return (await this.getVaultSyncState())!;
  }

  async updateVaultEpoch(accountId: string, newEpoch: number): Promise<void> {
    const db = await getDeviceDatabase();
    await db.runAsync(
      'UPDATE vault SET current_epoch = ? WHERE singleton = 1 AND account_id = ?;',
      newEpoch,
      accountId,
    );
  }

  async reserveNextStorageCounter(accountId: string, deviceId: string): Promise<number> {
    const db = await getDeviceDatabase();
    let counter = 0;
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
      counter = row?.last_storage_counter ?? 0;
    });
    if (counter < 1) {
      throw new Error('Failed to reserve storage counter.');
    }
    return counter;
  }

  async getProfileRow(profileId: string): Promise<ProfileRow | null> {
    const db = await getDeviceDatabase();
    const row = await db.getFirstAsync<ProfileRow>(
      'SELECT profile_id, server_rev, local_version, deleted, sealed_snapshot FROM profile WHERE profile_id = ?;',
      profileId,
    );
    if (!row) return null;
    return { ...row, sealed_snapshot: toUint8(row.sealed_snapshot) };
  }

  async reserveNextSyncCounter(accountId: string, deviceId: string): Promise<{
    counter: number;
    noncePrefix: number;
    epoch: number;
  }> {
    const db = await getDeviceDatabase();
    let result: { counter: number; noncePrefix: number; epoch: number } | null = null;
    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.runAsync(
        `UPDATE vault SET last_counter = last_counter + 1
         WHERE singleton = 1 AND account_id = ? AND device_id = ?;`,
        accountId,
        deviceId,
      );
      const row = await txn.getFirstAsync<{
        last_counter: number;
        nonce_prefix: number | null;
        current_epoch: number;
      }>(
        'SELECT last_counter, nonce_prefix, current_epoch FROM vault WHERE singleton = 1;',
      );
      if (!row || !row.nonce_prefix || row.current_epoch < 1) {
        throw new Error('Vault is not paired with a valid nonce_prefix and epoch.');
      }
      result = {
        counter: row.last_counter,
        noncePrefix: row.nonce_prefix,
        epoch: row.current_epoch,
      };
    });
    if (!result) {
      throw new Error('Failed to reserve sync counter.');
    }
    return result;
  }

  async enqueueOutbox(row: Omit<OutboxRow, 'queue_no'>): Promise<OutboxRow> {
    const db = await getDeviceDatabase();
    const res = await db.runAsync(
      `INSERT INTO outbox
         (op_id, profile_id, base_rev, local_version, kind, epoch, schema_version, nonce, ciphertext, resolves, state, attempts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      row.op_id,
      row.profile_id,
      row.base_rev,
      row.local_version,
      row.kind,
      row.epoch,
      row.schema_version,
      row.nonce,
      row.ciphertext,
      row.resolves,
      row.state,
      row.attempts,
    );
    return { ...row, queue_no: Number(res.lastInsertRowId) };
  }

  async listPendingOutbox(): Promise<OutboxRow[]> {
    const db = await getDeviceDatabase();
    const rows = await db.getAllAsync<
      Omit<OutboxRow, 'nonce' | 'ciphertext'> & {
        nonce: Uint8Array | ArrayBuffer | number[];
        ciphertext: Uint8Array | ArrayBuffer | number[];
      }
    >(
      `SELECT queue_no, op_id, profile_id, base_rev, local_version, kind, epoch,
              schema_version, nonce, ciphertext, resolves, state, attempts
       FROM outbox WHERE state IN ('pending', 'sending') ORDER BY queue_no ASC;`,
    );
    return rows.map((r) => ({
      ...r,
      nonce: toUint8(r.nonce),
      ciphertext: toUint8(r.ciphertext),
    }));
  }

  async hasBlockedOutboxForProfile(profileId: string): Promise<boolean> {
    const db = await getDeviceDatabase();
    const row = await db.getFirstAsync<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM outbox WHERE profile_id = ? AND state = 'blocked';",
      profileId,
    );
    return (row?.cnt ?? 0) > 0;
  }

  async countPendingOutbox(): Promise<number> {
    const db = await getDeviceDatabase();
    const row = await db.getFirstAsync<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM outbox WHERE state IN ('pending', 'sending');",
    );
    return row?.cnt ?? 0;
  }

  async markOutboxSending(opId: string): Promise<void> {
    const db = await getDeviceDatabase();
    await db.runAsync("UPDATE outbox SET state = 'sending' WHERE op_id = ?;", opId);
  }

  async reencryptOutboxItem(params: {
    oldOpId: string;
    newRow: Omit<OutboxRow, 'queue_no'>;
  }): Promise<OutboxRow> {
    const db = await getDeviceDatabase();
    let queueNo = 0;
    await db.withExclusiveTransactionAsync(async (txn) => {
      const existing = await txn.getFirstAsync<{ queue_no: number }>(
        'SELECT queue_no FROM outbox WHERE op_id = ?;',
        params.oldOpId,
      );
      await txn.runAsync(
        `UPDATE outbox
         SET op_id = ?, epoch = ?, nonce = ?, ciphertext = ?, resolves = ?, state = 'pending'
         WHERE op_id = ?;`,
        params.newRow.op_id,
        params.newRow.epoch,
        params.newRow.nonce,
        params.newRow.ciphertext,
        params.newRow.resolves,
        params.oldOpId,
      );
      queueNo = existing?.queue_no ?? 0;
    });
    return { ...params.newRow, queue_no: queueNo, state: 'pending' };
  }

  async cancelPendingUnsyncedOutboxForProfile(profileId: string): Promise<boolean> {
    const db = await getDeviceDatabase();
    let cancelled = false;
    await db.withExclusiveTransactionAsync(async (txn) => {
      const prof = await txn.getFirstAsync<{ server_rev: number }>(
        'SELECT server_rev FROM profile WHERE profile_id = ?;',
        profileId,
      );
      const sendingRow = await txn.getFirstAsync<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM outbox WHERE profile_id = ? AND state != 'pending';",
        profileId,
      );
      if ((prof?.server_rev ?? 0) === 0 && (sendingRow?.cnt ?? 0) === 0) {
        await txn.runAsync("DELETE FROM outbox WHERE profile_id = ? AND state = 'pending';", profileId);
        cancelled = true;
      }
    });
    return cancelled;
  }

  async markOutboxDone(
    opId: string,
    profileId: string,
    headRev: number,
    accountId?: string,
    localKey?: Uint8Array,
    appliedSnapshot?: SyncedSnapshotBase,
    resolvedOps?: string[],
  ): Promise<void> {
    const db = await getDeviceDatabase();
    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.runAsync('DELETE FROM outbox WHERE op_id = ?;', opId);
      await txn.runAsync(
        'UPDATE profile SET server_rev = ? WHERE profile_id = ? AND server_rev < ?;',
        headRev,
        profileId,
        headRev,
      );
      if (resolvedOps && resolvedOps.length > 0) {
        for (const cop of resolvedOps) {
          await txn.runAsync('DELETE FROM conflict WHERE conflict_op = ?;', cop);
        }
      }
      if (accountId && localKey && appliedSnapshot) {
        const row = await txn.getFirstAsync<ProfileRow>(
          'SELECT profile_id, server_rev, local_version, deleted, sealed_snapshot FROM profile WHERE profile_id = ?;',
          profileId,
        );
        if (row && row.deleted === 0) {
          await txn.runAsync(
            'UPDATE vault SET last_storage_counter = last_storage_counter + 1 WHERE singleton = 1;',
          );
          const v = await txn.getFirstAsync<{ last_storage_counter: number }>(
            'SELECT last_storage_counter FROM vault WHERE singleton = 1;',
          );
          const counter = v?.last_storage_counter ?? 1;
          const payload = unsealLocalProfileRow(localKey, accountId, row);
          const nextPayload: SealedProfilePayload = {
            ...payload,
            rev_snapshots: upsertRevSnapshot(payload.rev_snapshots, headRev, appliedSnapshot),
          };
          const resealed = sealLocalProfileRow({
            localKey,
            accountId,
            counter,
            payload: nextPayload,
            serverRev: Math.max(row.server_rev, headRev),
          });
          await txn.runAsync(
            'UPDATE profile SET sealed_snapshot = ?, server_rev = ? WHERE profile_id = ?;',
            resealed.sealed_snapshot,
            resealed.server_rev,
            profileId,
          );
        }
      }
    });
  }

  async markOutboxConflict(
    item: OutboxRow,
    headRev: number,
    accountId: string,
    localKey: Uint8Array,
    branchPlaintext?: SyncedProfilePlaintext,
  ): Promise<void> {
    const db = await getDeviceDatabase();
    await db.withExclusiveTransactionAsync(async (txn) => {
      const v = await txn.getFirstAsync<{ last_storage_counter: number }>(
        'SELECT last_storage_counter FROM vault WHERE singleton = 1;',
      );
      let counter = (v?.last_storage_counter ?? 0) + 1;

      const existingProfile = await txn.getFirstAsync<ProfileRow>(
        'SELECT profile_id, server_rev, local_version, deleted, sealed_snapshot FROM profile WHERE profile_id = ?;',
        item.profile_id,
      );
      let currentPayload: SealedProfilePayload | null = null;
      if (existingProfile) {
        currentPayload = unsealLocalProfileRow(localKey, accountId, existingProfile);
      }

      const baseSnapshot = currentPayload?.rev_snapshots?.[String(item.base_rev)];
      const headSnapshot =
        existingProfile && existingProfile.server_rev >= headRev && existingProfile.deleted === 0 && currentPayload
          ? toSnapshotBase(currentPayload)
          : undefined;
      const branchSnapshot = branchPlaintext?.snapshot
        ? toSnapshotBase(branchPlaintext.snapshot)
        : currentPayload && existingProfile && existingProfile.server_rev < headRev && item.kind === 'put'
          ? toSnapshotBase(currentPayload)
          : undefined;

      const conflictingFields: ConflictFieldKey[] = headSnapshot
        ? computeConflictingFields({
            base: baseSnapshot,
            head: headSnapshot,
            branch: branchSnapshot ?? null,
            branchKind: item.kind,
          })
        : ['display_name', 'allergen_ids', 'rules', 'portion'];

      const sealedBranch = sealBranchPayload({
        localKey,
        accountId,
        counter,
        conflictOp: item.op_id,
        profileId: item.profile_id,
        headRev,
        branchData: {
          op_id: item.op_id,
          profile_id: item.profile_id,
          base_rev: item.base_rev,
          at_head_rev: headRev,
          local_version: item.local_version,
          kind: item.kind,
          epoch: item.epoch,
          base_snapshot: baseSnapshot,
          head_snapshot: headSnapshot,
          branch_snapshot: branchSnapshot,
          conflicting_fields: conflictingFields,
          plaintext: branchPlaintext,
          source: 'local_outbox_conflict',
        },
      });
      await txn.runAsync(
        `INSERT OR REPLACE INTO conflict (conflict_op, profile_id, at_head_rev, sealed_branch)
         VALUES (?, ?, ?, ?);`,
        item.op_id,
        item.profile_id,
        headRev,
        sealedBranch,
      );
      await txn.runAsync('DELETE FROM outbox WHERE op_id = ?;', item.op_id);

      if (existingProfile && existingProfile.deleted === 0 && currentPayload) {
        counter += 1;
        const mergedConflicts = Array.from(
          new Set([...(currentPayload.conflicting_fields ?? []), ...conflictingFields]),
        );
        const nextPayload: SealedProfilePayload = {
          ...currentPayload,
          local_version: currentPayload.local_version + 1,
          conflicting_fields: mergedConflicts,
        };
        const updatedRow = sealLocalProfileRow({
          localKey,
          accountId,
          counter,
          payload: nextPayload,
          serverRev: existingProfile.server_rev,
        });
        await txn.runAsync(
          'UPDATE profile SET local_version = ?, sealed_snapshot = ? WHERE profile_id = ?;',
          updatedRow.local_version,
          updatedRow.sealed_snapshot,
          item.profile_id,
        );
      }

      await txn.runAsync(
        'UPDATE vault SET last_storage_counter = ? WHERE singleton = 1;',
        counter,
      );
    });
  }

  async markOutboxAttemptFailed(opId: string, block = false): Promise<void> {
    const db = await getDeviceDatabase();
    await db.runAsync(
      `UPDATE outbox SET attempts = attempts + 1, state = ? WHERE op_id = ?;`,
      block ? 'blocked' : 'pending',
      opId,
    );
  }

  async listConflictBranches(
    accountId: string,
    localKey: Uint8Array,
    profileId?: string,
  ): Promise<DecryptedConflictBranch[]> {
    const db = await getDeviceDatabase();
    const rows = profileId
      ? await db.getAllAsync<ConflictRow>(
          'SELECT conflict_op, profile_id, at_head_rev, sealed_branch FROM conflict WHERE profile_id = ?;',
          profileId,
        )
      : await db.getAllAsync<ConflictRow>(
          'SELECT conflict_op, profile_id, at_head_rev, sealed_branch FROM conflict;',
        );
    return rows.map((r) => ({
      conflict_op: r.conflict_op,
      profile_id: r.profile_id,
      at_head_rev: r.at_head_rev,
      branch: unsealBranchPayload({ localKey, accountId, row: r }),
    }));
  }

  async applyLocalConflictResolution(params: {
    accountId: string;
    profileId: string;
    resolvedOpIds: string[];
    nextRow: ProfileRow;
    outboxRow: Omit<OutboxRow, 'queue_no'>;
  }): Promise<OutboxRow> {
    const db = await getDeviceDatabase();
    let insertedQueueNo = 0;
    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.runAsync(
        `INSERT INTO profile (profile_id, server_rev, local_version, deleted, sealed_snapshot)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(profile_id) DO UPDATE SET
           server_rev = excluded.server_rev,
           local_version = excluded.local_version,
           deleted = excluded.deleted,
           sealed_snapshot = excluded.sealed_snapshot;`,
        params.nextRow.profile_id,
        params.nextRow.server_rev,
        params.nextRow.local_version,
        params.nextRow.deleted,
        params.nextRow.sealed_snapshot,
      );
      for (const cop of params.resolvedOpIds) {
        await txn.runAsync('DELETE FROM conflict WHERE conflict_op = ?;', cop);
      }
      if (params.nextRow.deleted === 1) {
        await txn.runAsync('DELETE FROM daily_confirmation WHERE profile_id = ?;', params.profileId);
        await txn.runAsync('DELETE FROM scan_result WHERE profile_id = ?;', params.profileId);
      }
      const res = await txn.runAsync(
        `INSERT INTO outbox
           (op_id, profile_id, base_rev, local_version, kind, epoch, schema_version, nonce, ciphertext, resolves, state, attempts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
        params.outboxRow.op_id,
        params.outboxRow.profile_id,
        params.outboxRow.base_rev,
        params.outboxRow.local_version,
        params.outboxRow.kind,
        params.outboxRow.epoch,
        params.outboxRow.schema_version,
        params.outboxRow.nonce,
        params.outboxRow.ciphertext,
        params.outboxRow.resolves,
        params.outboxRow.state,
        params.outboxRow.attempts,
      );
      insertedQueueNo = Number(res.lastInsertRowId);
    });
    return { ...params.outboxRow, queue_no: insertedQueueNo };
  }

  async applyPulledPageAtomic(params: {
    accountId: string;
    newCursor: number;
    items: PulledPageItem[];
    localKey: Uint8Array;
    beforeCommitHook?: (items: PulledPageItem[]) => Promise<void>;
  }): Promise<void> {
    const db = await getDeviceDatabase();
    await db.withExclusiveTransactionAsync(async (txn) => {
      if (params.beforeCommitHook) {
        await params.beforeCommitHook(params.items);
      }

      const v = await txn.getFirstAsync<{ device_id: string; last_storage_counter: number }>(
        'SELECT device_id, last_storage_counter FROM vault WHERE singleton = 1;',
      );
      let storageCounter = v?.last_storage_counter ?? 0;
      const selfDeviceId = v?.device_id ?? '';

      for (const item of params.items) {
        const { event, plaintext } = item;
        storageCounter += 1;

        if (event.outcome === 'conflict') {
          const existingProfile = await txn.getFirstAsync<ProfileRow>(
            'SELECT profile_id, server_rev, local_version, deleted, sealed_snapshot FROM profile WHERE profile_id = ?;',
            event.profile_id,
          );
          if (existingProfile && existingProfile.deleted === 1) {
            continue;
          }
          const currentPayload = existingProfile
            ? unsealLocalProfileRow(params.localKey, params.accountId, existingProfile)
            : null;
          const headSnapshot = currentPayload ? toSnapshotBase(currentPayload) : undefined;
          const baseSnapshot = currentPayload?.rev_snapshots?.[String(event.base_rev)];
          const branchSnapshot = plaintext.snapshot ? toSnapshotBase(plaintext.snapshot) : undefined;
          const conflictingFields = computeConflictingFields({
            base: baseSnapshot,
            head: headSnapshot,
            branch: branchSnapshot ?? null,
            branchKind: event.kind,
          });

          const sealedBranch = sealBranchPayload({
            localKey: params.localKey,
            accountId: params.accountId,
            counter: storageCounter,
            conflictOp: event.op_id,
            profileId: event.profile_id,
            headRev: event.head_rev,
            branchData: {
              op_id: event.op_id,
              profile_id: event.profile_id,
              device_id: event.device_id,
              base_rev: event.base_rev,
              at_head_rev: event.head_rev,
              local_version: plaintext.local_version,
              kind: event.kind,
              epoch: event.epoch,
              base_snapshot: baseSnapshot,
              head_snapshot: headSnapshot,
              branch_snapshot: branchSnapshot,
              conflicting_fields: conflictingFields,
              plaintext,
              source: 'remote_pull_conflict',
            },
          });
          await txn.runAsync(
            `INSERT OR REPLACE INTO conflict (conflict_op, profile_id, at_head_rev, sealed_branch)
             VALUES (?, ?, ?, ?);`,
            event.op_id,
            event.profile_id,
            event.head_rev,
            sealedBranch,
          );

          if (existingProfile && currentPayload && conflictingFields.length > 0) {
            storageCounter += 1;
            const mergedConflicts = Array.from(
              new Set([...(currentPayload.conflicting_fields ?? []), ...conflictingFields]),
            );
            const nextPayload: SealedProfilePayload = {
              ...currentPayload,
              local_version: currentPayload.local_version + 1,
              conflicting_fields: mergedConflicts,
            };
            const updatedRow = sealLocalProfileRow({
              localKey: params.localKey,
              accountId: params.accountId,
              counter: storageCounter,
              payload: nextPayload,
              serverRev: existingProfile.server_rev,
            });
            await txn.runAsync(
              'UPDATE profile SET local_version = ?, sealed_snapshot = ? WHERE profile_id = ?;',
              updatedRow.local_version,
              updatedRow.sealed_snapshot,
              event.profile_id,
            );
          }
          continue;
        }

        if (event.kind === 'delete' || plaintext.deleted) {
          const tombstonePayload = buildAppliedProfilePayload(item);
          const sealedTombstone = sealLocalProfileRow({
            localKey: params.localKey,
            accountId: params.accountId,
            counter: storageCounter,
            payload: tombstonePayload,
            serverRev: event.head_rev,
          });
          await txn.runAsync(
            `INSERT INTO profile (profile_id, server_rev, local_version, deleted, sealed_snapshot)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(profile_id) DO UPDATE SET
               server_rev = excluded.server_rev,
               local_version = excluded.local_version,
               deleted = excluded.deleted,
               sealed_snapshot = excluded.sealed_snapshot
             WHERE (profile.deleted = 0 OR excluded.deleted = 1) AND profile.server_rev <= excluded.server_rev;`,
            sealedTombstone.profile_id,
            sealedTombstone.server_rev,
            sealedTombstone.local_version,
            sealedTombstone.deleted,
            sealedTombstone.sealed_snapshot,
          );
          await txn.runAsync('DELETE FROM daily_confirmation WHERE profile_id = ?;', event.profile_id);
          await txn.runAsync('DELETE FROM scan_result WHERE profile_id = ?;', event.profile_id);
          await txn.runAsync('DELETE FROM conflict WHERE profile_id = ?;', event.profile_id);
          await txn.runAsync('DELETE FROM outbox WHERE profile_id = ?;', event.profile_id);
          continue;
        }

        const existingProfile = await txn.getFirstAsync<ProfileRow>(
          'SELECT profile_id, server_rev, local_version, deleted, sealed_snapshot FROM profile WHERE profile_id = ?;',
          event.profile_id,
        );
        if (existingProfile && existingProfile.deleted === 1) {
          // Tombstone already exists locally: stale puts must never resurrect it.
          continue;
        }
        if (existingProfile && existingProfile.server_rev > event.head_rev) {
          continue;
        }

        for (const resolvedOp of event.resolved_ops) {
          await txn.runAsync('DELETE FROM conflict WHERE conflict_op = ?;', resolvedOp);
        }

        const currentPayload = existingProfile
          ? unsealLocalProfileRow(params.localKey, params.accountId, existingProfile)
          : null;
        const nextRevSnapshots = plaintext.snapshot
          ? upsertRevSnapshot(currentPayload?.rev_snapshots, event.head_rev, plaintext.snapshot)
          : currentPayload?.rev_snapshots;

        // Recompute any remaining unresolved conflict branches against this new head snapshot.
        const remainingConflictRows = await txn.getAllAsync<ConflictRow>(
          'SELECT conflict_op, profile_id, at_head_rev, sealed_branch FROM conflict WHERE profile_id = ?;',
          event.profile_id,
        );
        const remainingConflictFieldSet = new Set<ConflictFieldKey>();
        for (const cr of remainingConflictRows) {
          const decodedBranch = unsealBranchPayload({
            localKey: params.localKey,
            accountId: params.accountId,
            row: cr,
          });
          const branchBase =
            decodedBranch.base_snapshot ?? nextRevSnapshots?.[String(decodedBranch.base_rev)];
          const updatedFields = plaintext.snapshot
            ? computeConflictingFields({
                base: branchBase,
                head: plaintext.snapshot,
                branch: decodedBranch.branch_snapshot ?? null,
                branchKind: decodedBranch.kind,
              })
            : decodedBranch.conflicting_fields;
          for (const f of updatedFields) {
            remainingConflictFieldSet.add(f);
          }
          storageCounter += 1;
          const reSealedBranch = sealBranchPayload({
            localKey: params.localKey,
            accountId: params.accountId,
            counter: storageCounter,
            conflictOp: cr.conflict_op,
            profileId: cr.profile_id,
            headRev: event.head_rev,
            branchData: {
              ...decodedBranch,
              at_head_rev: event.head_rev,
              base_snapshot: branchBase,
              head_snapshot: plaintext.snapshot ? toSnapshotBase(plaintext.snapshot) : decodedBranch.head_snapshot,
              conflicting_fields: updatedFields,
            },
          });
          await txn.runAsync(
            `INSERT OR REPLACE INTO conflict (conflict_op, profile_id, at_head_rev, sealed_branch)
             VALUES (?, ?, ?, ?);`,
            cr.conflict_op,
            cr.profile_id,
            event.head_rev,
            reSealedBranch,
          );
        }

        const remainingConflictingFields = Array.from(remainingConflictFieldSet);

        if (
          existingProfile &&
          existingProfile.server_rev === event.head_rev &&
          event.device_id === selfDeviceId &&
          (currentPayload?.local_version ?? 0) >= plaintext.local_version &&
          event.resolved_ops.length === 0 &&
          remainingConflictingFields.length === (currentPayload?.conflicting_fields?.length ?? 0)
        ) {
          // Own op already applied locally; preserve newer local edits if any, only ensure rev_snapshots is up to date.
          if (currentPayload && plaintext.snapshot && !currentPayload.rev_snapshots?.[String(event.head_rev)]) {
            storageCounter += 1;
            const refreshed = sealLocalProfileRow({
              localKey: params.localKey,
              accountId: params.accountId,
              counter: storageCounter,
              payload: { ...currentPayload, rev_snapshots: nextRevSnapshots },
              serverRev: existingProfile.server_rev,
            });
            await txn.runAsync(
              'UPDATE profile SET sealed_snapshot = ? WHERE profile_id = ?;',
              refreshed.sealed_snapshot,
              event.profile_id,
            );
          }
          continue;
        }

        const nextLocalVersion = existingProfile
          ? existingProfile.local_version >= plaintext.local_version
            ? existingProfile.local_version + 1
            : plaintext.local_version
          : plaintext.local_version;

        const payload = buildAppliedProfilePayload(item, {
          localVersionOverride: nextLocalVersion,
          revSnapshots: nextRevSnapshots,
          conflictingFields: remainingConflictingFields,
        });
        storageCounter += 1;
        const nextRow = sealLocalProfileRow({
          localKey: params.localKey,
          accountId: params.accountId,
          counter: storageCounter,
          payload,
          serverRev: event.head_rev,
        });

        await txn.runAsync(
          `INSERT INTO profile (profile_id, server_rev, local_version, deleted, sealed_snapshot)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(profile_id) DO UPDATE SET
             server_rev = excluded.server_rev,
             local_version = excluded.local_version,
             deleted = excluded.deleted,
             sealed_snapshot = excluded.sealed_snapshot
           WHERE (profile.deleted = 0 OR excluded.deleted = 1) AND profile.server_rev <= excluded.server_rev;`,
          nextRow.profile_id,
          nextRow.server_rev,
          nextRow.local_version,
          nextRow.deleted,
          nextRow.sealed_snapshot,
        );
      }

      await txn.runAsync(
        `UPDATE vault
         SET cursor_no = CASE WHEN cursor_no < ? THEN ? ELSE cursor_no END,
             last_storage_counter = ?
         WHERE singleton = 1;`,
        params.newCursor,
        params.newCursor,
        storageCounter,
      );
    });
  }
}

export class InMemorySyncOutboxAdapter implements SyncOutboxAdapter {
  private vault: (VaultSyncState & { last_storage_counter: number }) | null = null;
  private outbox: OutboxRow[] = [];
  private nextQueueNo = 1;
  readonly serverRevs = new Map<string, number>();
  readonly profiles = new Map<string, ProfileRow>();
  readonly conflicts = new Map<string, ConflictRow>();

  async getVaultSyncState(): Promise<VaultSyncState | null> {
    if (!this.vault) return null;
    const { last_storage_counter: _lsc, ...rest } = this.vault;
    return rest;
  }

  async ensureVaultSyncState(params: {
    accountId: string;
    deviceId: string;
    currentEpoch: number;
    noncePrefix: number;
  }): Promise<VaultSyncState> {
    if (!this.vault) {
      this.vault = {
        account_id: params.accountId,
        device_id: params.deviceId,
        cursor_no: 0,
        current_epoch: params.currentEpoch,
        nonce_prefix: params.noncePrefix,
        last_counter: 0,
        last_storage_counter: 0,
      };
    } else {
      this.vault.account_id = params.accountId;
      this.vault.device_id = params.deviceId;
      this.vault.current_epoch = params.currentEpoch;
      this.vault.nonce_prefix = params.noncePrefix;
    }
    return (await this.getVaultSyncState())!;
  }

  async updateVaultEpoch(accountId: string, newEpoch: number): Promise<void> {
    if (this.vault && this.vault.account_id === accountId) {
      this.vault.current_epoch = newEpoch;
    }
  }

  async reserveNextStorageCounter(accountId: string, deviceId: string): Promise<number> {
    if (!this.vault) {
      this.vault = {
        account_id: accountId,
        device_id: deviceId,
        cursor_no: 0,
        current_epoch: 0,
        nonce_prefix: null,
        last_counter: 0,
        last_storage_counter: 0,
      };
    }
    this.vault.last_storage_counter += 1;
    return this.vault.last_storage_counter;
  }

  async getProfileRow(profileId: string): Promise<ProfileRow | null> {
    return this.profiles.get(profileId) ?? null;
  }

  async reserveNextSyncCounter(accountId: string, deviceId: string): Promise<{
    counter: number;
    noncePrefix: number;
    epoch: number;
  }> {
    if (
      !this.vault ||
      this.vault.account_id !== accountId ||
      this.vault.device_id !== deviceId ||
      !this.vault.nonce_prefix ||
      this.vault.current_epoch < 1
    ) {
      throw new Error('Vault is not paired with a valid nonce_prefix and epoch.');
    }
    this.vault.last_counter += 1;
    return {
      counter: this.vault.last_counter,
      noncePrefix: this.vault.nonce_prefix,
      epoch: this.vault.current_epoch,
    };
  }

  async enqueueOutbox(row: Omit<OutboxRow, 'queue_no'>): Promise<OutboxRow> {
    const inserted: OutboxRow = {
      ...row,
      nonce: new Uint8Array(row.nonce),
      ciphertext: new Uint8Array(row.ciphertext),
      queue_no: this.nextQueueNo++,
    };
    this.outbox.push(inserted);
    return inserted;
  }

  async listPendingOutbox(): Promise<OutboxRow[]> {
    return this.outbox
      .filter((r) => r.state === 'pending' || r.state === 'sending')
      .sort((a, b) => a.queue_no - b.queue_no)
      .map((r) => ({ ...r }));
  }

  async hasBlockedOutboxForProfile(profileId: string): Promise<boolean> {
    return this.outbox.some((r) => r.profile_id === profileId && r.state === 'blocked');
  }

  async countPendingOutbox(): Promise<number> {
    return this.outbox.filter((r) => r.state === 'pending' || r.state === 'sending').length;
  }

  async markOutboxSending(opId: string): Promise<void> {
    const item = this.outbox.find((r) => r.op_id === opId);
    if (item) {
      item.state = 'sending';
    }
  }

  async reencryptOutboxItem(params: {
    oldOpId: string;
    newRow: Omit<OutboxRow, 'queue_no'>;
  }): Promise<OutboxRow> {
    const idx = this.outbox.findIndex((r) => r.op_id === params.oldOpId);
    if (idx === -1) {
      const inserted: OutboxRow = {
        ...params.newRow,
        nonce: new Uint8Array(params.newRow.nonce),
        ciphertext: new Uint8Array(params.newRow.ciphertext),
        state: 'pending',
        queue_no: this.nextQueueNo++,
      };
      this.outbox.push(inserted);
      return inserted;
    }
    const updated: OutboxRow = {
      ...params.newRow,
      nonce: new Uint8Array(params.newRow.nonce),
      ciphertext: new Uint8Array(params.newRow.ciphertext),
      state: 'pending',
      queue_no: this.outbox[idx].queue_no,
    };
    this.outbox[idx] = updated;
    return updated;
  }

  async cancelPendingUnsyncedOutboxForProfile(profileId: string): Promise<boolean> {
    const prof = this.profiles.get(profileId);
    const hasNonPending = this.outbox.some(
      (r) => r.profile_id === profileId && r.state !== 'pending',
    );
    if ((prof?.server_rev ?? 0) === 0 && !hasNonPending) {
      this.outbox = this.outbox.filter(
        (r) => !(r.profile_id === profileId && r.state === 'pending'),
      );
      return true;
    }
    return false;
  }

  async markOutboxDone(
    opId: string,
    profileId: string,
    headRev: number,
    accountId?: string,
    localKey?: Uint8Array,
    appliedSnapshot?: SyncedSnapshotBase,
    resolvedOps?: string[],
  ): Promise<void> {
    this.outbox = this.outbox.filter((r) => r.op_id !== opId);
    const prev = this.serverRevs.get(profileId) ?? 0;
    if (headRev > prev) {
      this.serverRevs.set(profileId, headRev);
    }
    if (resolvedOps && resolvedOps.length > 0) {
      for (const cop of resolvedOps) {
        this.conflicts.delete(cop);
      }
    }
    const existing = this.profiles.get(profileId);
    if (existing) {
      const nextServerRev = Math.max(existing.server_rev, headRev);
      existing.server_rev = nextServerRev;
      if (accountId && localKey && appliedSnapshot && existing.deleted === 0 && this.vault) {
        this.vault.last_storage_counter += 1;
        const payload = unsealLocalProfileRow(localKey, accountId, existing);
        const nextPayload: SealedProfilePayload = {
          ...payload,
          rev_snapshots: upsertRevSnapshot(payload.rev_snapshots, headRev, appliedSnapshot),
        };
        const updated = sealLocalProfileRow({
          localKey,
          accountId,
          counter: this.vault.last_storage_counter,
          payload: nextPayload,
          serverRev: nextServerRev,
        });
        this.profiles.set(profileId, updated);
      }
    }
  }

  async markOutboxConflict(
    item: OutboxRow,
    headRev: number,
    accountId: string,
    localKey: Uint8Array,
    branchPlaintext?: SyncedProfilePlaintext,
  ): Promise<void> {
    if (!this.vault) {
      throw new Error('Vault not initialized');
    }
    this.vault.last_storage_counter += 1;
    const existingProfile = this.profiles.get(item.profile_id);
    const currentPayload = existingProfile
      ? unsealLocalProfileRow(localKey, accountId, existingProfile)
      : null;

    const baseSnapshot = currentPayload?.rev_snapshots?.[String(item.base_rev)];
    const headSnapshot =
      existingProfile && existingProfile.server_rev >= headRev && existingProfile.deleted === 0 && currentPayload
        ? toSnapshotBase(currentPayload)
        : undefined;
    const branchSnapshot = branchPlaintext?.snapshot
      ? toSnapshotBase(branchPlaintext.snapshot)
      : currentPayload && existingProfile && existingProfile.server_rev < headRev && item.kind === 'put'
        ? toSnapshotBase(currentPayload)
        : undefined;

    const conflictingFields: ConflictFieldKey[] = headSnapshot
      ? computeConflictingFields({
          base: baseSnapshot,
          head: headSnapshot,
          branch: branchSnapshot ?? null,
          branchKind: item.kind,
        })
      : ['display_name', 'allergen_ids', 'rules', 'portion'];

    const sealedBranch = sealBranchPayload({
      localKey,
      accountId,
      counter: this.vault.last_storage_counter,
      conflictOp: item.op_id,
      profileId: item.profile_id,
      headRev,
      branchData: {
        op_id: item.op_id,
        profile_id: item.profile_id,
        base_rev: item.base_rev,
        at_head_rev: headRev,
        local_version: item.local_version,
        kind: item.kind,
        epoch: item.epoch,
        base_snapshot: baseSnapshot,
        head_snapshot: headSnapshot,
        branch_snapshot: branchSnapshot,
        conflicting_fields: conflictingFields,
        plaintext: branchPlaintext,
        source: 'local_outbox_conflict',
      },
    });
    this.conflicts.set(item.op_id, {
      conflict_op: item.op_id,
      profile_id: item.profile_id,
      at_head_rev: headRev,
      sealed_branch: sealedBranch,
    });
    this.outbox = this.outbox.filter((r) => r.op_id !== item.op_id);

    if (existingProfile && existingProfile.deleted === 0 && currentPayload) {
      this.vault.last_storage_counter += 1;
      const mergedConflicts = Array.from(
        new Set([...(currentPayload.conflicting_fields ?? []), ...conflictingFields]),
      );
      const nextPayload: SealedProfilePayload = {
        ...currentPayload,
        local_version: currentPayload.local_version + 1,
        conflicting_fields: mergedConflicts,
      };
      this.profiles.set(
        item.profile_id,
        sealLocalProfileRow({
          localKey,
          accountId,
          counter: this.vault.last_storage_counter,
          payload: nextPayload,
          serverRev: existingProfile.server_rev,
        }),
      );
    }
  }

  async markOutboxAttemptFailed(opId: string, block = false): Promise<void> {
    const item = this.outbox.find((r) => r.op_id === opId);
    if (item) {
      item.attempts += 1;
      item.state = block ? 'blocked' : 'pending';
    }
  }

  async listConflictBranches(
    accountId: string,
    localKey: Uint8Array,
    profileId?: string,
  ): Promise<DecryptedConflictBranch[]> {
    const out: DecryptedConflictBranch[] = [];
    for (const row of this.conflicts.values()) {
      if (!profileId || row.profile_id === profileId) {
        out.push({
          conflict_op: row.conflict_op,
          profile_id: row.profile_id,
          at_head_rev: row.at_head_rev,
          branch: unsealBranchPayload({ localKey, accountId, row }),
        });
      }
    }
    return out;
  }

  async applyLocalConflictResolution(params: {
    accountId: string;
    profileId: string;
    resolvedOpIds: string[];
    nextRow: ProfileRow;
    outboxRow: Omit<OutboxRow, 'queue_no'>;
  }): Promise<OutboxRow> {
    this.profiles.set(params.profileId, {
      ...params.nextRow,
      sealed_snapshot: new Uint8Array(params.nextRow.sealed_snapshot),
    });
    for (const cop of params.resolvedOpIds) {
      this.conflicts.delete(cop);
    }
    return this.enqueueOutbox(params.outboxRow);
  }

  async applyPulledPageAtomic(params: {
    accountId: string;
    newCursor: number;
    items: PulledPageItem[];
    localKey: Uint8Array;
    beforeCommitHook?: (items: PulledPageItem[]) => Promise<void>;
  }): Promise<void> {
    const vaultBackup = this.vault ? { ...this.vault } : null;
    const profilesBackup = new Map(this.profiles);
    const conflictsBackup = new Map(this.conflicts);
    const revsBackup = new Map(this.serverRevs);
    const outboxBackup = this.outbox.map((r) => ({ ...r }));

    try {
      if (params.beforeCommitHook) {
        await params.beforeCommitHook(params.items);
      }

      let storageCounter = this.vault?.last_storage_counter ?? 0;
      const selfDeviceId = this.vault?.device_id ?? '';

      for (const item of params.items) {
        const { event, plaintext } = item;
        storageCounter += 1;

        if (event.outcome === 'conflict') {
          const existingProfile = this.profiles.get(event.profile_id);
          if (existingProfile && existingProfile.deleted === 1) {
            continue;
          }
          const currentPayload = existingProfile
            ? unsealLocalProfileRow(params.localKey, params.accountId, existingProfile)
            : null;
          const headSnapshot = currentPayload ? toSnapshotBase(currentPayload) : undefined;
          const baseSnapshot = currentPayload?.rev_snapshots?.[String(event.base_rev)];
          const branchSnapshot = plaintext.snapshot ? toSnapshotBase(plaintext.snapshot) : undefined;
          const conflictingFields = computeConflictingFields({
            base: baseSnapshot,
            head: headSnapshot,
            branch: branchSnapshot ?? null,
            branchKind: event.kind,
          });

          const sealedBranch = sealBranchPayload({
            localKey: params.localKey,
            accountId: params.accountId,
            counter: storageCounter,
            conflictOp: event.op_id,
            profileId: event.profile_id,
            headRev: event.head_rev,
            branchData: {
              op_id: event.op_id,
              profile_id: event.profile_id,
              device_id: event.device_id,
              base_rev: event.base_rev,
              at_head_rev: event.head_rev,
              local_version: plaintext.local_version,
              kind: event.kind,
              epoch: event.epoch,
              base_snapshot: baseSnapshot,
              head_snapshot: headSnapshot,
              branch_snapshot: branchSnapshot,
              conflicting_fields: conflictingFields,
              plaintext,
              source: 'remote_pull_conflict',
            },
          });
          this.conflicts.set(event.op_id, {
            conflict_op: event.op_id,
            profile_id: event.profile_id,
            at_head_rev: event.head_rev,
            sealed_branch: sealedBranch,
          });

          if (existingProfile && currentPayload && conflictingFields.length > 0) {
            storageCounter += 1;
            const mergedConflicts = Array.from(
              new Set([...(currentPayload.conflicting_fields ?? []), ...conflictingFields]),
            );
            const nextPayload: SealedProfilePayload = {
              ...currentPayload,
              local_version: currentPayload.local_version + 1,
              conflicting_fields: mergedConflicts,
            };
            this.profiles.set(
              event.profile_id,
              sealLocalProfileRow({
                localKey: params.localKey,
                accountId: params.accountId,
                counter: storageCounter,
                payload: nextPayload,
                serverRev: existingProfile.server_rev,
              }),
            );
          }
          continue;
        }

        if (event.kind === 'delete' || plaintext.deleted) {
          const existingProfile = this.profiles.get(event.profile_id);
          if (!existingProfile || existingProfile.server_rev <= event.head_rev) {
            const tombstonePayload = buildAppliedProfilePayload(item);
            this.profiles.set(
              event.profile_id,
              sealLocalProfileRow({
                localKey: params.localKey,
                accountId: params.accountId,
                counter: storageCounter,
                payload: tombstonePayload,
                serverRev: event.head_rev,
              }),
            );
            this.serverRevs.set(event.profile_id, event.head_rev);
          }
          for (const [k, c] of this.conflicts.entries()) {
            if (c.profile_id === event.profile_id) {
              this.conflicts.delete(k);
            }
          }
          this.outbox = this.outbox.filter((r) => r.profile_id !== event.profile_id);
          continue;
        }

        const existingProfile = this.profiles.get(event.profile_id);
        if (existingProfile && existingProfile.deleted === 1) {
          continue;
        }
        if (existingProfile && existingProfile.server_rev > event.head_rev) {
          continue;
        }

        for (const resolvedOp of event.resolved_ops) {
          this.conflicts.delete(resolvedOp);
        }

        const currentPayload = existingProfile
          ? unsealLocalProfileRow(params.localKey, params.accountId, existingProfile)
          : null;
        const nextRevSnapshots = plaintext.snapshot
          ? upsertRevSnapshot(currentPayload?.rev_snapshots, event.head_rev, plaintext.snapshot)
          : currentPayload?.rev_snapshots;

        const remainingConflictFieldSet = new Set<ConflictFieldKey>();
        for (const [cop, cr] of Array.from(this.conflicts.entries())) {
          if (cr.profile_id !== event.profile_id) continue;
          const decodedBranch = unsealBranchPayload({
            localKey: params.localKey,
            accountId: params.accountId,
            row: cr,
          });
          const branchBase =
            decodedBranch.base_snapshot ?? nextRevSnapshots?.[String(decodedBranch.base_rev)];
          const updatedFields = plaintext.snapshot
            ? computeConflictingFields({
                base: branchBase,
                head: plaintext.snapshot,
                branch: decodedBranch.branch_snapshot ?? null,
                branchKind: decodedBranch.kind,
              })
            : decodedBranch.conflicting_fields;
          for (const f of updatedFields) {
            remainingConflictFieldSet.add(f);
          }
          storageCounter += 1;
          this.conflicts.set(cop, {
            conflict_op: cop,
            profile_id: cr.profile_id,
            at_head_rev: event.head_rev,
            sealed_branch: sealBranchPayload({
              localKey: params.localKey,
              accountId: params.accountId,
              counter: storageCounter,
              conflictOp: cop,
              profileId: cr.profile_id,
              headRev: event.head_rev,
              branchData: {
                ...decodedBranch,
                at_head_rev: event.head_rev,
                base_snapshot: branchBase,
                head_snapshot: plaintext.snapshot ? toSnapshotBase(plaintext.snapshot) : decodedBranch.head_snapshot,
                conflicting_fields: updatedFields,
              },
            }),
          });
        }

        const remainingConflictingFields = Array.from(remainingConflictFieldSet);

        if (
          existingProfile &&
          existingProfile.server_rev === event.head_rev &&
          event.device_id === selfDeviceId &&
          (currentPayload?.local_version ?? 0) >= plaintext.local_version &&
          event.resolved_ops.length === 0 &&
          remainingConflictingFields.length === (currentPayload?.conflicting_fields?.length ?? 0)
        ) {
          if (currentPayload && plaintext.snapshot && !currentPayload.rev_snapshots?.[String(event.head_rev)]) {
            storageCounter += 1;
            this.profiles.set(
              event.profile_id,
              sealLocalProfileRow({
                localKey: params.localKey,
                accountId: params.accountId,
                counter: storageCounter,
                payload: { ...currentPayload, rev_snapshots: nextRevSnapshots },
                serverRev: existingProfile.server_rev,
              }),
            );
          }
          this.serverRevs.set(event.profile_id, event.head_rev);
          continue;
        }

        const nextLocalVersion = existingProfile
          ? existingProfile.local_version >= plaintext.local_version
            ? existingProfile.local_version + 1
            : plaintext.local_version
          : plaintext.local_version;

        const payload = buildAppliedProfilePayload(item, {
          localVersionOverride: nextLocalVersion,
          revSnapshots: nextRevSnapshots,
          conflictingFields: remainingConflictingFields,
        });
        storageCounter += 1;
        this.profiles.set(
          event.profile_id,
          sealLocalProfileRow({
            localKey: params.localKey,
            accountId: params.accountId,
            counter: storageCounter,
            payload,
            serverRev: event.head_rev,
          }),
        );
        this.serverRevs.set(event.profile_id, event.head_rev);
      }

      if (this.vault) {
        this.vault.last_storage_counter = storageCounter;
        if (params.newCursor > this.vault.cursor_no) {
          this.vault.cursor_no = params.newCursor;
        }
      }
    } catch (err) {
      this.vault = vaultBackup;
      this.profiles.clear();
      for (const [k, v] of profilesBackup) this.profiles.set(k, v);
      this.conflicts.clear();
      for (const [k, v] of conflictsBackup) this.conflicts.set(k, v);
      this.serverRevs.clear();
      for (const [k, v] of revsBackup) this.serverRevs.set(k, v);
      this.outbox = outboxBackup;
      throw err;
    }
  }
}

export class SyncEngine {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly outbox: SyncOutboxAdapter;
  private readonly secretStore?: SyncSecretStore;
  private readonly localKeyStore: SecureKeyStoreAdapter;

  constructor(options: {
    baseUrl?: string;
    fetchImpl?: FetchLike;
    outbox: SyncOutboxAdapter;
    secretStore?: SyncSecretStore;
    localKeyStore?: SecureKeyStoreAdapter;
  }) {
    this.baseUrl = (options.baseUrl ?? getDefaultSyncApiBaseUrl()).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.outbox = options.outbox;
    this.secretStore = options.secretStore;
    this.localKeyStore = options.localKeyStore ?? new ExpoSecureStoreKeyAdapter();
  }

  private async signedRequest<T>(params: {
    method: 'GET' | 'POST';
    path: string;
    query?: string;
    accessToken: string;
    accountId: string;
    keys: DeviceIdentityKeys;
    body?: unknown;
  }): Promise<T> {
    const bodyText = params.body !== undefined ? JSON.stringify(params.body) : '';
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = generateUuidV4();
    const signedPath = params.query ? `${params.path}${params.query}` : params.path;
    const msg = buildDeviceAuthMessage({
      method: params.method,
      path: signedPath,
      accountId: params.accountId,
      deviceId: params.keys.deviceId,
      timestamp,
      nonce,
      bodySha256: sha256Hex(encodeUtf8(bodyText)),
    });
    const sig = ed25519Sign(base64ToBytes(params.keys.signSeedB64), msg);

    const headers: Record<string, string> = {
      Authorization: `Bearer ${params.accessToken}`,
      'X-Device-Id': params.keys.deviceId,
      'X-Device-Timestamp': timestamp,
      'X-Device-Nonce': nonce,
      'X-Device-Signature': bytesToBase64(sig),
    };
    if (params.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const url = `${this.baseUrl}${signedPath}`;
    const res = await this.fetchImpl(url, {
      method: params.method,
      headers,
      body: params.body !== undefined ? bodyText : undefined,
    });
    const text = await res.text();
    const parsed = text ? JSON.parse(text) : {};
    if (!res.ok) {
      throw new SyncApiError(
        res.status,
        String(parsed.code ?? 'SYNC_ERROR'),
        String(parsed.message ?? `Sync request failed with ${res.status}`),
        parsed.reason_code ? String(parsed.reason_code) : undefined,
      );
    }
    return parsed as T;
  }

  async getOpReceipt(params: {
    accessToken: string;
    accountId: string;
    keys: DeviceIdentityKeys;
    opId: string;
  }): Promise<OpReceiptResponse> {
    return this.signedRequest<OpReceiptResponse>({
      method: 'GET',
      path: `/v1/sync/ops/${params.opId}`,
      accessToken: params.accessToken,
      accountId: params.accountId,
      keys: params.keys,
    });
  }

  private async decryptOutboxPlaintext(
    accountId: string,
    deviceId: string,
    item: OutboxRow,
  ): Promise<SyncedProfilePlaintext | undefined> {
    const epochKey = await loadEpochKey(accountId, item.epoch, this.secretStore);
    if (!epochKey) {
      return undefined;
    }
    const resolveOps = JSON.parse(item.resolves) as string[];
    const aad = buildSyncAad({
      accountId,
      deviceId,
      profileId: item.profile_id,
      opId: item.op_id,
      baseRev: item.base_rev,
      kind: item.kind,
      epoch: item.epoch,
      wireVersion: item.schema_version,
      resolveOps,
    });
    const plainBytes = unsealSyncPayload(epochKey, item.nonce, aad, item.ciphertext);
    return JSON.parse(decodeUtf8(plainBytes)) as SyncedProfilePlaintext;
  }

  private async reencryptOutboxItemForEpoch(params: {
    accountId: string;
    deviceId: string;
    item: OutboxRow;
    newEpoch: number;
  }): Promise<OutboxRow> {
    const plaintext = await this.decryptOutboxPlaintext(params.accountId, params.deviceId, params.item);
    if (!plaintext) {
      throw new Error(`Cannot decrypt old outbox item ${params.item.op_id} at epoch ${params.item.epoch}`);
    }
    await this.outbox.updateVaultEpoch(params.accountId, params.newEpoch);
    const { counter, noncePrefix, epoch } = await this.outbox.reserveNextSyncCounter(
      params.accountId,
      params.deviceId,
    );
    const effectiveEpoch = Math.max(epoch, params.newEpoch);
    const newEpochKey = await loadEpochKey(params.accountId, effectiveEpoch, this.secretStore);
    if (!newEpochKey) {
      throw new Error(`Missing epoch key for rotated epoch ${effectiveEpoch}`);
    }
    const newOpId = generateUuidV4();
    const newNonce = buildSyncNonce(noncePrefix, counter);
    const resolveOps = (JSON.parse(params.item.resolves) as string[]).sort();
    const newAad = buildSyncAad({
      accountId: params.accountId,
      deviceId: params.deviceId,
      profileId: params.item.profile_id,
      opId: newOpId,
      baseRev: params.item.base_rev,
      kind: params.item.kind,
      epoch: effectiveEpoch,
      wireVersion: 1,
      resolveOps,
    });
    const newCiphertext = sealSyncPayload(
      newEpochKey,
      newNonce,
      newAad,
      encodeUtf8(JSON.stringify(plaintext)),
    );
    return this.outbox.reencryptOutboxItem({
      oldOpId: params.item.op_id,
      newRow: {
        op_id: newOpId,
        profile_id: params.item.profile_id,
        base_rev: params.item.base_rev,
        local_version: params.item.local_version,
        kind: params.item.kind,
        epoch: effectiveEpoch,
        schema_version: 1,
        nonce: newNonce,
        ciphertext: newCiphertext,
        resolves: JSON.stringify(resolveOps),
        state: 'pending',
        attempts: params.item.attempts,
      },
    });
  }

  async enqueueProfileChange(params: {
    accountId: string;
    deviceId: string;
    profileId: string;
    baseRev: number;
    localVersion: number;
    kind: SyncChangeKind;
    snapshot?: FamilyProfileSnapshot;
    resolveOps?: string[];
  }): Promise<OutboxRow> {
    if (!isUuidString(params.profileId)) {
      throw new Error(`profileId must be a valid UUID for sync (got: ${params.profileId})`);
    }
    if (params.kind === 'delete' && params.baseRev === 0) {
      const cancelled = await this.outbox.cancelPendingUnsyncedOutboxForProfile(params.profileId);
      if (cancelled) {
        return {
          queue_no: 0,
          op_id: '',
          profile_id: params.profileId,
          base_rev: 0,
          local_version: params.localVersion,
          kind: 'delete',
          epoch: 1,
          schema_version: 1,
          nonce: new Uint8Array(12),
          ciphertext: new Uint8Array(16),
          resolves: '[]',
          state: 'pending',
          attempts: 0,
        };
      }
    }
    const { counter, noncePrefix, epoch } = await this.outbox.reserveNextSyncCounter(
      params.accountId,
      params.deviceId,
    );
    const epochKey = await loadEpochKey(params.accountId, epoch, this.secretStore);
    if (!epochKey) {
      throw new Error(`Missing epoch key for epoch ${epoch}`);
    }
    const opId = generateUuidV4();
    const sortedResolves = [...(params.resolveOps ?? [])].sort();
    const nonce = buildSyncNonce(noncePrefix, counter);
    const aad = buildSyncAad({
      accountId: params.accountId,
      deviceId: params.deviceId,
      profileId: params.profileId,
      opId,
      baseRev: params.baseRev,
      kind: params.kind,
      epoch,
      wireVersion: 1,
      resolveOps: sortedResolves,
    });
    const plaintextObj: SyncedProfilePlaintext = {
      schema_version: 1,
      profile_id: params.profileId,
      kind: params.kind,
      local_version: params.localVersion,
      snapshot: params.kind === 'put' ? params.snapshot : undefined,
      deleted: params.kind === 'delete',
      updated_at: new Date().toISOString(),
    };
    const ciphertext = sealSyncPayload(
      epochKey,
      nonce,
      aad,
      encodeUtf8(JSON.stringify(plaintextObj)),
    );
    return this.outbox.enqueueOutbox({
      op_id: opId,
      profile_id: params.profileId,
      base_rev: params.baseRev,
      local_version: params.localVersion,
      kind: params.kind,
      epoch,
      schema_version: 1,
      nonce,
      ciphertext,
      resolves: JSON.stringify(sortedResolves),
      state: 'pending',
      attempts: 0,
    });
  }

  async listConflicts(accountId: string, profileId?: string): Promise<DecryptedConflictBranch[]> {
    const localKey = await resolveOrCreateLocalKey(this.localKeyStore, accountId, false);
    return this.outbox.listConflictBranches(accountId, localKey, profileId);
  }

  async resolveProfileConflict(params: {
    accountId: string;
    deviceId: string;
    profileId: string;
    resolvedSnapshot: SyncedSnapshotBase;
    kind?: SyncChangeKind;
  }): Promise<OutboxRow> {
    const kind = params.kind ?? 'put';
    const localKey = await resolveOrCreateLocalKey(this.localKeyStore, params.accountId, false);
    const profileRow = await this.outbox.getProfileRow(params.profileId);
    if (!profileRow || profileRow.deleted === 1) {
      throw new Error(`Không tìm thấy hồ sơ ${params.profileId} để giải quyết xung đột.`);
    }
    const conflicts = await this.outbox.listConflictBranches(
      params.accountId,
      localKey,
      params.profileId,
    );
    if (conflicts.length === 0) {
      throw new Error(`Không có nhánh xung đột nào cho hồ sơ ${params.profileId}.`);
    }

    const currentPayload = unsealLocalProfileRow(localKey, params.accountId, profileRow);
    const nextLocalVersion = currentPayload.local_version + 1;
    const resolveOps = conflicts.map((c) => c.conflict_op).sort();
    const storageCounter = await this.outbox.reserveNextStorageCounter(
      params.accountId,
      params.deviceId,
    );
    const nowIso = new Date().toISOString();
    const nextPayload: SealedProfilePayload =
      kind === 'delete'
        ? {
            schema_version: 1,
            id: params.profileId,
            display_name: '',
            rules: [],
            local_version: nextLocalVersion,
            deleted: true,
            updated_at: nowIso,
          }
        : {
            schema_version: 1,
            id: params.profileId,
            display_name: params.resolvedSnapshot.display_name,
            avatar_label: params.resolvedSnapshot.avatar_label,
            role_label: params.resolvedSnapshot.role_label,
            allergen_ids: params.resolvedSnapshot.allergen_ids
              ? [...params.resolvedSnapshot.allergen_ids]
              : undefined,
            custom_allergens: params.resolvedSnapshot.custom_allergens
              ? [...params.resolvedSnapshot.custom_allergens]
              : undefined,
            condition_ids: params.resolvedSnapshot.condition_ids
              ? [...params.resolvedSnapshot.condition_ids]
              : undefined,
            clinical_context: params.resolvedSnapshot.clinical_context
              ? { ...params.resolvedSnapshot.clinical_context }
              : undefined,
            personal_targets: params.resolvedSnapshot.personal_targets
              ? params.resolvedSnapshot.personal_targets.map((t) => ({ ...t }))
              : undefined,
            rules: [...params.resolvedSnapshot.rules],
            portion: params.resolvedSnapshot.portion
              ? { ...params.resolvedSnapshot.portion }
              : undefined,
            local_version: nextLocalVersion,
            deleted: false,
            updated_at: nowIso,
            rev_snapshots: currentPayload.rev_snapshots,
          };

    const nextRow = sealLocalProfileRow({
      localKey,
      accountId: params.accountId,
      counter: storageCounter,
      payload: nextPayload,
      serverRev: profileRow.server_rev,
    });

    const { counter, noncePrefix, epoch } = await this.outbox.reserveNextSyncCounter(
      params.accountId,
      params.deviceId,
    );
    const epochKey = await loadEpochKey(params.accountId, epoch, this.secretStore);
    if (!epochKey) {
      throw new Error(`Missing epoch key for epoch ${epoch}`);
    }
    const opId = generateUuidV4();
    const nonce = buildSyncNonce(noncePrefix, counter);
    const aad = buildSyncAad({
      accountId: params.accountId,
      deviceId: params.deviceId,
      profileId: params.profileId,
      opId,
      baseRev: profileRow.server_rev,
      kind,
      epoch,
      wireVersion: 1,
      resolveOps,
    });
    const plaintextObj: SyncedProfilePlaintext = {
      schema_version: 1,
      profile_id: params.profileId,
      kind,
      local_version: nextLocalVersion,
      snapshot:
        kind === 'put'
          ? {
              id: params.profileId,
              display_name: nextPayload.display_name,
              avatar_label: nextPayload.avatar_label,
              role_label: nextPayload.role_label,
              allergen_ids: nextPayload.allergen_ids,
              custom_allergens: nextPayload.custom_allergens,
              condition_ids: nextPayload.condition_ids,
              clinical_context: nextPayload.clinical_context,
              personal_targets: nextPayload.personal_targets,
              rules: nextPayload.rules,
              portion: nextPayload.portion,
              local_version: nextLocalVersion,
              source: 'sqlite',
            }
          : undefined,
      deleted: kind === 'delete',
      updated_at: nowIso,
    };
    const ciphertext = sealSyncPayload(
      epochKey,
      nonce,
      aad,
      encodeUtf8(JSON.stringify(plaintextObj)),
    );

    return this.outbox.applyLocalConflictResolution({
      accountId: params.accountId,
      profileId: params.profileId,
      resolvedOpIds: resolveOps,
      nextRow,
      outboxRow: {
        op_id: opId,
        profile_id: params.profileId,
        base_rev: profileRow.server_rev,
        local_version: nextLocalVersion,
        kind,
        epoch,
        schema_version: 1,
        nonce,
        ciphertext,
        resolves: JSON.stringify(resolveOps),
        state: 'pending',
        attempts: 0,
      },
    });
  }

  async flushOutbox(params: {
    accessToken: string;
    accountId: string;
    keys: DeviceIdentityKeys;
    onRefreshEpochKeys?: () => Promise<number | void>;
  }): Promise<{ submitted: number; replayed: number; conflicts: number; failed: number }> {
    const pending = await this.outbox.listPendingOutbox();
    let submitted = 0;
    let replayed = 0;
    let conflicts = 0;
    let failed = 0;
    const blockedProfiles = new Set<string>();
    let cachedLocalKey: Uint8Array | null = null;

    const getLocalKey = async () => {
      cachedLocalKey =
        cachedLocalKey ?? (await resolveOrCreateLocalKey(this.localKeyStore, params.accountId, false));
      return cachedLocalKey;
    };

    const recordOutcome = async (
      activeItem: OutboxRow,
      change: ServerSyncChange,
      wasReplay: boolean,
    ) => {
      let decodedPlaintext: SyncedProfilePlaintext | undefined;
      try {
        decodedPlaintext = await this.decryptOutboxPlaintext(
          params.accountId,
          params.keys.deviceId,
          activeItem,
        );
      } catch {
        decodedPlaintext = undefined;
      }

      if (change.outcome === 'conflict') {
        const lk = await getLocalKey();
        await this.outbox.markOutboxConflict(
          activeItem,
          change.head_rev,
          params.accountId,
          lk,
          decodedPlaintext,
        );
        conflicts += 1;
      } else {
        const lk = decodedPlaintext?.snapshot ? await getLocalKey() : undefined;
        const resolveOps = JSON.parse(activeItem.resolves) as string[];
        await this.outbox.markOutboxDone(
          activeItem.op_id,
          activeItem.profile_id,
          change.head_rev,
          params.accountId,
          lk,
          decodedPlaintext?.snapshot,
          resolveOps,
        );
        if (wasReplay) {
          replayed += 1;
        } else {
          submitted += 1;
        }
      }
    };

    const submitItem = (activeItem: OutboxRow) =>
      this.signedRequest<SubmitChangeResponse>({
        method: 'POST',
        path: '/v1/sync/submit',
        accessToken: params.accessToken,
        accountId: params.accountId,
        keys: params.keys,
        body: {
          op_id: activeItem.op_id,
          profile_id: activeItem.profile_id,
          base_rev: activeItem.base_rev,
          kind: activeItem.kind,
          epoch: activeItem.epoch,
          wire_version: activeItem.schema_version,
          nonce_b64: bytesToBase64(activeItem.nonce),
          ciphertext_b64: bytesToBase64(activeItem.ciphertext),
          resolve_ops: JSON.parse(activeItem.resolves) as string[],
        },
      });

    for (const item of pending) {
      if (
        blockedProfiles.has(item.profile_id) ||
        (await this.outbox.hasBlockedOutboxForProfile(item.profile_id))
      ) {
        blockedProfiles.add(item.profile_id);
        continue;
      }

      let currentOpId = item.op_id;
      try {
        const vault = await this.outbox.getVaultSyncState();
        let activeItem = item;

        // If vault epoch has already advanced past this outbox item's epoch (e.g. after device revocation),
        // check server receipt first: reuse receipt if recorded, or re-encrypt with new op_id/nonce under new epoch.
        if (vault && activeItem.epoch < vault.current_epoch) {
          const receipt = await this.getOpReceipt({
            accessToken: params.accessToken,
            accountId: params.accountId,
            keys: params.keys,
            opId: activeItem.op_id,
          });
          if (receipt.found && receipt.change) {
            await recordOutcome(activeItem, receipt.change, true);
            continue;
          }
          if (params.onRefreshEpochKeys && !(await loadEpochKey(params.accountId, receipt.current_epoch, this.secretStore))) {
            await params.onRefreshEpochKeys();
          }
          activeItem = await this.reencryptOutboxItemForEpoch({
            accountId: params.accountId,
            deviceId: params.keys.deviceId,
            item: activeItem,
            newEpoch: receipt.current_epoch,
          });
          currentOpId = activeItem.op_id;
        }

        await this.outbox.markOutboxSending(currentOpId);
        try {
          const res = await submitItem(activeItem);
          await recordOutcome(activeItem, res.change, res.idempotent_replay);
        } catch (submitErr) {
          const isEpochMismatch =
            submitErr instanceof SyncApiError &&
            submitErr.status === 409 &&
            (submitErr.reasonCode === 'version_mismatch' ||
              submitErr.message.toLowerCase().includes('epoch'));
          if (!isEpochMismatch) {
            throw submitErr;
          }
          // Server rotated epoch while we were offline: check receipt first, then refresh keys and re-encrypt.
          if (params.onRefreshEpochKeys) {
            await params.onRefreshEpochKeys();
          }
          const receipt = await this.getOpReceipt({
            accessToken: params.accessToken,
            accountId: params.accountId,
            keys: params.keys,
            opId: activeItem.op_id,
          });
          if (receipt.found && receipt.change) {
            await recordOutcome(activeItem, receipt.change, true);
            continue;
          }
          const rotatedItem = await this.reencryptOutboxItemForEpoch({
            accountId: params.accountId,
            deviceId: params.keys.deviceId,
            item: activeItem,
            newEpoch: receipt.current_epoch,
          });
          currentOpId = rotatedItem.op_id;
          await this.outbox.markOutboxSending(currentOpId);
          const retriedRes = await submitItem(rotatedItem);
          await recordOutcome(rotatedItem, retriedRes.change, retriedRes.idempotent_replay);
        }
      } catch (err) {
        failed += 1;
        const permanent =
          err instanceof SyncApiError &&
          (err.status === 409 || err.status === 410 || err.status === 422);
        await this.outbox.markOutboxAttemptFailed(currentOpId, permanent);
        if (permanent) {
          blockedProfiles.add(item.profile_id);
          continue;
        }
        if (!(err instanceof SyncApiError) || err.status >= 500) {
          // Stop on transient network/server failure to preserve queue order.
          break;
        }
      }
    }

    return { submitted, replayed, conflicts, failed };
  }

  async pullChanges(params: {
    accessToken: string;
    accountId: string;
    keys: DeviceIdentityKeys;
    pageSize?: number;
    onRefreshEpochKeys?: () => Promise<number | void>;
    beforeCommitHook?: (items: PulledPageItem[]) => Promise<void>;
    onApplyPage?: (items: PulledPageItem[]) => Promise<void>;
  }): Promise<{ pulled: number; cursor: number }> {
    const pageSize = params.pageSize ?? 50;
    const vault = await this.outbox.getVaultSyncState();
    let cursor = vault?.cursor_no ?? 0;
    let pulled = 0;
    const localKey = await resolveOrCreateLocalKey(this.localKeyStore, params.accountId, false);
    let refreshedEpochKeys = false;

    while (true) {
      const page = await this.signedRequest<PullChangesResponse>({
        method: 'GET',
        path: '/v1/sync/pull',
        query: `?after_cursor=${cursor}&page_size=${pageSize}`,
        accessToken: params.accessToken,
        accountId: params.accountId,
        keys: params.keys,
      });

      if (vault && page.current_epoch > vault.current_epoch) {
        await this.outbox.updateVaultEpoch(params.accountId, page.current_epoch);
      }

      if (page.events.length === 0) {
        break;
      }

      // Decrypt and authenticate every event in the page before touching SQLite or cursor_no.
      const decodedPage: PulledPageItem[] = [];

      for (const ev of page.events) {
        let epochKey = await loadEpochKey(params.accountId, ev.epoch, this.secretStore);
        if (!epochKey && params.onRefreshEpochKeys && !refreshedEpochKeys) {
          refreshedEpochKeys = true;
          await params.onRefreshEpochKeys();
          epochKey = await loadEpochKey(params.accountId, ev.epoch, this.secretStore);
        }
        if (!epochKey) {
          throw new Error(`Missing epoch key for epoch ${ev.epoch}`);
        }
        const aad = buildSyncAad({
          accountId: ev.account_id,
          deviceId: ev.device_id,
          profileId: ev.profile_id,
          opId: ev.op_id,
          baseRev: ev.base_rev,
          kind: ev.kind,
          epoch: ev.epoch,
          wireVersion: ev.wire_version,
          resolveOps: ev.resolved_ops,
        });
        const plainBytes = unsealSyncPayload(
          epochKey,
          base64ToBytes(ev.nonce_b64),
          aad,
          base64ToBytes(ev.ciphertext_b64),
        );
        const plaintext = JSON.parse(decodeUtf8(plainBytes)) as SyncedProfilePlaintext;
        decodedPage.push({ event: ev, plaintext });
      }

      const nextCursor = page.events[page.events.length - 1].cursor_no;
      await this.outbox.applyPulledPageAtomic({
        accountId: params.accountId,
        newCursor: nextCursor,
        items: decodedPage,
        localKey,
        beforeCommitHook: params.beforeCommitHook,
      });

      if (params.onApplyPage) {
        await params.onApplyPage(decodedPage);
      }

      cursor = nextCursor;
      pulled += decodedPage.length;
      if (!page.has_more) {
        break;
      }
    }

    return { pulled, cursor };
  }
}
