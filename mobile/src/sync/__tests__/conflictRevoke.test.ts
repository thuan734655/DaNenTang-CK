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

jest.mock('../../storage/sqliteClient', () => ({
  getDeviceDatabase: jest.fn(),
}));

import { CatalogProductRecord, FamilyProfileSnapshot } from '../../app/contracts';
import { fixtureEvaluatorStub } from '../../domain';
import { InMemoryKeyStoreAdapter, resolveOrCreateLocalKey } from '../../storage/localCrypto';
import { InMemoryProfileDbAdapter, SqliteProfileRepository } from '../../storage/sqliteProfiles';
import {
  base64ToBytes,
  buildEnvelopeSignatureMessage,
  buildRevokeTranscriptMessage,
  buildSyncAad,
  buildSyncNonce,
  bytesToBase64,
  computeRecipientSetDigest,
  ed25519Sign,
  ed25519Verify,
  sealSyncPayload,
  unsealSyncPayload,
  unwrapEpochKey,
  wrapEpochKeyForRecipient,
} from '../deviceCrypto';
import {
  getOrCreateDeviceIdentityKeys,
  loadEpochKey,
  saveEpochKey,
  ServerDeviceRecord,
  ServerEnvelopeRecord,
  SyncPairingClient,
  SyncSecretStore,
} from '../devicePairing';
import { computeConflictingFields, mergeConflictingSnapshots } from '../conflictDiff';
import {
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

class MockSyncServer {
  readonly accountId: string;
  currentEpoch = 1;
  deviceSetVersion = 0;
  readonly devices = new Map<string, ServerDeviceRecord>();
  readonly envelopes: ServerEnvelopeRecord[] = [];
  readonly changes: ServerSyncChange[] = [];
  readonly opIndex = new Map<string, ServerSyncChange>();
  readonly resolvedOps = new Set<string>();

  constructor(accountId: string) {
    this.accountId = accountId;
  }

  registerTrusted(deviceId: string, boxPublicB64: string, signPublicB64: string, prefix: number): ServerDeviceRecord {
    this.deviceSetVersion += 1;
    const rec: ServerDeviceRecord = {
      account_id: this.accountId,
      device_id: deviceId,
      nonce_prefix: prefix,
      box_public_b64: boxPublicB64,
      sign_public_b64: signPublicB64,
      fingerprint: `fp-${deviceId.slice(0, 8)}`,
      state: 'trusted',
      added_at: new Date().toISOString(),
      revoked_at: null,
    };
    this.devices.set(deviceId, rec);
    return rec;
  }

  createFetchForDevice(callerDeviceId: string): typeof fetch {
    return async (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname;
      const caller = this.devices.get(callerDeviceId);

      if (!caller || caller.state !== 'trusted') {
        return new Response(
          JSON.stringify({
            code: 'FORBIDDEN',
            message: 'Thiết bị chưa được ghép hoặc đã bị thu hồi.',
            reason_code: 'device_forbidden',
          }),
          { status: 403 },
        );
      }

      if (path === '/v1/sync/devices') {
        return new Response(
          JSON.stringify({
            account_id: this.accountId,
            current_epoch: this.currentEpoch,
            device_set_version: this.deviceSetVersion,
            devices: Array.from(this.devices.values()),
          }),
          { status: 200 },
        );
      }

      if (path === '/v1/sync/envelopes') {
        return new Response(
          JSON.stringify({
            account_id: this.accountId,
            device_id: callerDeviceId,
            current_epoch: this.currentEpoch,
            envelopes: this.envelopes.filter((e) => e.recipient === callerDeviceId),
          }),
          { status: 200 },
        );
      }

      if (path.startsWith('/v1/sync/ops/')) {
        const opId = path.split('/').pop()!;
        const existing = this.opIndex.get(opId);
        return new Response(
          JSON.stringify({
            found: Boolean(existing),
            change: existing ?? null,
            current_epoch: this.currentEpoch,
          }),
          { status: 200 },
        );
      }

      if (path.startsWith('/v1/sync/devices/') && path.endsWith('/revoke')) {
        const targetId = path.split('/')[4];
        const body = JSON.parse(String(init?.body));
        if (targetId === callerDeviceId) {
          return new Response(
            JSON.stringify({ code: 'FORBIDDEN', message: 'Cannot self revoke', reason_code: 'device_forbidden' }),
            { status: 403 },
          );
        }
        if (body.expected_epoch !== this.currentEpoch || body.expected_set !== this.deviceSetVersion) {
          return new Response(
            JSON.stringify({ code: 'VERSION_CONFLICT', message: 'Device set changed', reason_code: 'device_set_changed' }),
            { status: 409 },
          );
        }
        const target = this.devices.get(targetId);
        if (!target || target.state !== 'trusted') {
          return new Response(
            JSON.stringify({ code: 'VERSION_CONFLICT', message: 'Invalid target', reason_code: 'invalid_target' }),
            { status: 409 },
          );
        }
        const remaining = Array.from(this.devices.values())
          .filter((d) => d.state === 'trusted' && d.device_id !== targetId)
          .map((d) => d.device_id)
          .sort();
        const boxRecipients = (body.boxes as Array<{ recipient: string }>).map((b) => b.recipient).sort();
        if (JSON.stringify(remaining) !== JSON.stringify(boxRecipients)) {
          return new Response(
            JSON.stringify({ code: 'VALIDATION_ERROR', message: 'Recipient set mismatch', reason_code: 'recipient_set_mismatch' }),
            { status: 422 },
          );
        }
        const nextEpoch = this.currentEpoch + 1;
        const callerSignPub = base64ToBytes(caller.sign_public_b64);
        if (body.recipient_set_digest || body.transcript_signature_b64) {
          const expectedDigest = computeRecipientSetDigest(remaining);
          if (body.recipient_set_digest !== expectedDigest) {
            return new Response(
              JSON.stringify({ code: 'VALIDATION_ERROR', message: 'Digest mismatch', reason_code: 'recipient_set_mismatch' }),
              { status: 422 },
            );
          }
          const transcriptMsg = buildRevokeTranscriptMessage({
            accountId: this.accountId,
            issuerDevice: callerDeviceId,
            targetDevice: targetId,
            expectedEpoch: body.expected_epoch,
            expectedSet: body.expected_set,
            recipientSetDigest: expectedDigest,
          });
          if (
            !body.transcript_signature_b64 ||
            !ed25519Verify(callerSignPub, transcriptMsg, base64ToBytes(body.transcript_signature_b64))
          ) {
            return new Response(
              JSON.stringify({ code: 'FORBIDDEN', message: 'Invalid revoke transcript', reason_code: 'invalid_revoke_transcript' }),
              { status: 403 },
            );
          }
        }
        for (const box of body.boxes) {
          const msg = buildEnvelopeSignatureMessage({
            accountId: this.accountId,
            epoch: nextEpoch,
            recipient: box.recipient,
            issuerDevice: callerDeviceId,
            pairingId: null,
            wrappedKey: base64ToBytes(box.wrapped_key_b64),
          });
          if (!ed25519Verify(callerSignPub, msg, base64ToBytes(box.signature_b64))) {
            return new Response(
              JSON.stringify({ code: 'FORBIDDEN', message: 'Invalid signature', reason_code: 'invalid_envelope_signature' }),
              { status: 403 },
            );
          }
        }

        target.state = 'revoked';
        target.revoked_at = new Date().toISOString();
        this.currentEpoch = nextEpoch;
        this.deviceSetVersion += 1;
        for (const box of body.boxes) {
          this.envelopes.push({
            account_id: this.accountId,
            epoch: nextEpoch,
            recipient: box.recipient,
            issuer_device: callerDeviceId,
            pairing_id: null,
            wrapped_key_b64: box.wrapped_key_b64,
            signature_b64: box.signature_b64,
          });
        }
        return new Response(
          JSON.stringify({
            account_id: this.accountId,
            revoked_device_id: targetId,
            state: 'revoked',
            revoked_at: target.revoked_at,
            current_epoch: this.currentEpoch,
            device_set_version: this.deviceSetVersion,
            envelopes_stored: body.boxes.length,
          }),
          { status: 200 },
        );
      }

      if (path === '/v1/sync/submit') {
        const body = JSON.parse(String(init?.body));
        const existing = this.opIndex.get(body.op_id);
        if (existing) {
          return new Response(JSON.stringify({ change: existing, idempotent_replay: true }), { status: 200 });
        }
        if (body.epoch !== this.currentEpoch) {
          return new Response(
            JSON.stringify({ code: 'VERSION_CONFLICT', message: 'Epoch mismatch', reason_code: 'version_mismatch' }),
            { status: 409 },
          );
        }
        const appliedForProfile = this.changes.filter(
          (c) => c.profile_id === body.profile_id && c.outcome === 'applied',
        );
        const head = appliedForProfile[appliedForProfile.length - 1];
        const prev = head?.head_rev ?? 0;
        if (head?.kind === 'delete') {
          return new Response(
            JSON.stringify({ code: 'GONE', message: 'Profile deleted', reason_code: 'profile_deleted' }),
            { status: 410 },
          );
        }
        if (body.base_rev < 0 || body.base_rev > prev || (body.kind === 'delete' && prev === 0)) {
          return new Response(
            JSON.stringify({ code: 'VERSION_CONFLICT', message: 'Invalid base', reason_code: 'invalid_base' }),
            { status: 409 },
          );
        }
        const outcome = body.base_rev === prev ? 'applied' : 'conflict';
        const resolves: string[] = body.resolve_ops ?? [];
        if (resolves.length > 0 && outcome === 'conflict') {
          return new Response(
            JSON.stringify({ code: 'VERSION_CONFLICT', message: 'Resolution stale', reason_code: 'resolution_stale' }),
            { status: 409 },
          );
        }
        for (const r of resolves) {
          if (this.resolvedOps.has(r)) {
            return new Response(
              JSON.stringify({ code: 'VERSION_CONFLICT', message: 'Already resolved', reason_code: 'already_resolved' }),
              { status: 409 },
            );
          }
          this.resolvedOps.add(r);
        }
        const change: ServerSyncChange = {
          account_id: this.accountId,
          cursor_no: this.changes.length + 1,
          op_id: body.op_id,
          profile_id: body.profile_id,
          device_id: callerDeviceId,
          base_rev: body.base_rev,
          head_rev: outcome === 'applied' ? prev + 1 : prev,
          outcome,
          kind: body.kind,
          epoch: body.epoch,
          wire_version: body.wire_version,
          nonce_b64: body.nonce_b64,
          ciphertext_b64: body.ciphertext_b64,
          resolved_ops: [...resolves].sort(),
          received_at: new Date().toISOString(),
        };
        this.changes.push(change);
        this.opIndex.set(body.op_id, change);
        return new Response(JSON.stringify({ change, idempotent_replay: false }), { status: 200 });
      }

      if (path === '/v1/sync/pull') {
        const after = Number(url.searchParams.get('after_cursor') ?? '0');
        const pageSize = Number(url.searchParams.get('page_size') ?? '50');
        const matching = this.changes.filter((c) => c.cursor_no > after);
        const page = matching.slice(0, pageSize);
        return new Response(
          JSON.stringify({
            account_id: this.accountId,
            current_epoch: this.currentEpoch,
            last_cursor: this.changes.length,
            after_cursor: after,
            events: page,
            has_more: matching.length > pageSize,
          }),
          { status: 200 },
        );
      }

      return new Response(JSON.stringify({ code: 'NOT_FOUND', message: 'Not found' }), { status: 404 });
    };
  }
}

describe('ID-04 TC-14 & TC-15: Conflict resolution, evaluator INSUFFICIENT_DATA, tombstone, and revocation', () => {
  const accountId = '9a77e111-1111-4111-8111-111111111111';

  it('TC-14: detects 3-way allergen conflict, marks evaluator INSUFFICIENT_DATA on affected field only, converges on resolve, and protects tombstone', async () => {
    const storeA = createMemorySecretStore();
    const storeB = createMemorySecretStore();
    const localKeyStoreA = new InMemoryKeyStoreAdapter();
    const localKeyStoreB = new InMemoryKeyStoreAdapter();
    const keysA = await getOrCreateDeviceIdentityKeys(storeA);
    const keysB = await getOrCreateDeviceIdentityKeys(storeB);

    const epoch1Key = new Uint8Array(32).fill(42);
    await saveEpochKey(accountId, 1, epoch1Key, storeA);
    await saveEpochKey(accountId, 1, epoch1Key, storeB);

    const server = new MockSyncServer(accountId);
    server.registerTrusted(keysA.deviceId, keysA.boxPublicB64, keysA.signPublicB64, 1);
    server.registerTrusted(keysB.deviceId, keysB.boxPublicB64, keysB.signPublicB64, 2);

    const outboxA = new InMemorySyncOutboxAdapter();
    const outboxB = new InMemorySyncOutboxAdapter();
    await outboxA.ensureVaultSyncState({ accountId, deviceId: keysA.deviceId, currentEpoch: 1, noncePrefix: 1 });
    await outboxB.ensureVaultSyncState({ accountId, deviceId: keysB.deviceId, currentEpoch: 1, noncePrefix: 2 });

    const engineA = new SyncEngine({
      baseUrl: 'http://api.test',
      fetchImpl: server.createFetchForDevice(keysA.deviceId),
      outbox: outboxA,
      secretStore: storeA,
      localKeyStore: localKeyStoreA,
    });
    const engineB = new SyncEngine({
      baseUrl: 'http://api.test',
      fetchImpl: server.createFetchForDevice(keysB.deviceId),
      outbox: outboxB,
      secretStore: storeB,
      localKeyStore: localKeyStoreB,
    });

    const profileId = '33333333-3333-4333-8333-333333333333';
    const baseSnapshot: FamilyProfileSnapshot = {
      id: profileId,
      display_name: 'Bé An',
      allergen_ids: [],
      rules: ['sodium-demo-portion'],
      portion: { amount: '30', unit: 'g' },
      local_version: 1,
      source: 'sqlite',
    };

    // Seed base rev 1 on A and pull onto B
    const localKeyA = await resolveOrCreateLocalKey(localKeyStoreA, accountId, false);
    const localKeyB = await resolveOrCreateLocalKey(localKeyStoreB, accountId, false);
    const repoA = new SqliteProfileRepository({
      db: new InMemoryProfileDbAdapter(),
      keyStore: localKeyStoreA,
      accountId,
      deviceId: keysA.deviceId,
      seedDefaultsWhenEmpty: false,
    });
    await repoA.createProfile({ ...baseSnapshot, id: profileId });

    // Seed outboxA.profiles directly via pull/markOutboxDone flow
    await engineA.enqueueProfileChange({
      accountId,
      deviceId: keysA.deviceId,
      profileId,
      baseRev: 0,
      localVersion: 1,
      kind: 'put',
      snapshot: baseSnapshot,
    });
    // Put initial sealed profile into outboxA.profiles & outboxB.profiles via pull
    await engineA.flushOutbox({ accessToken: 'tok', accountId, keys: keysA });
    await engineA.pullChanges({ accessToken: 'tok', accountId, keys: keysA });
    await engineB.pullChanges({ accessToken: 'tok', accountId, keys: keysB });
    expect(outboxA.profiles.get(profileId)?.server_rev).toBe(1);
    expect(outboxB.profiles.get(profileId)?.server_rev).toBe(1);

    // Offline edit on A (adds peanut) and offline edit on B (adds soy) both from base_rev=1
    const snapA: FamilyProfileSnapshot = {
      ...baseSnapshot,
      allergen_ids: ['peanut'],
      rules: ['declared-peanut', 'sodium-demo-portion'],
      local_version: 2,
    };
    const snapB: FamilyProfileSnapshot = {
      ...baseSnapshot,
      allergen_ids: ['soy'],
      rules: ['declared-soy', 'sodium-demo-portion'],
      local_version: 2,
    };

    await engineA.enqueueProfileChange({
      accountId,
      deviceId: keysA.deviceId,
      profileId,
      baseRev: 1,
      localVersion: 2,
      kind: 'put',
      snapshot: snapA,
    });
    await engineB.enqueueProfileChange({
      accountId,
      deviceId: keysB.deviceId,
      profileId,
      baseRev: 1,
      localVersion: 2,
      kind: 'put',
      snapshot: snapB,
    });

    // A syncs first -> applied at rev 2; B syncs -> conflict branch stored
    const flushA = await engineA.flushOutbox({ accessToken: 'tok', accountId, keys: keysA });
    expect(flushA.submitted).toBe(1);
    await engineA.pullChanges({ accessToken: 'tok', accountId, keys: keysA });

    const flushB = await engineB.flushOutbox({ accessToken: 'tok', accountId, keys: keysB });
    expect(flushB.conflicts).toBe(1);
    await engineB.pullChanges({ accessToken: 'tok', accountId, keys: keysB });

    // A pulls B's conflict branch
    await engineA.pullChanges({ accessToken: 'tok', accountId, keys: keysA });

    const conflictsA = await engineA.listConflicts(accountId, profileId);
    const conflictsB = await engineB.listConflicts(accountId, profileId);
    expect(conflictsA).toHaveLength(1);
    expect(conflictsB).toHaveLength(1);
    // Only allergen_ids is marked conflicting; rules ('sodium-demo-portion') and portion are NOT!
    expect(conflictsA[0].branch.conflicting_fields).toEqual(['allergen_ids']);
    expect(conflictsB[0].branch.conflicting_fields).toEqual(['allergen_ids']);

    // Evaluator test (FR-30 / TC-14): allergen dimension becomes INSUFFICIENT_DATA while unaffected sodium still works!
    const lowSodiumPeanutProduct: CatalogProductRecord = {
      id: 'prod-1',
      status: 'published',
      revision: 1,
      name: 'Bánh quy ít muối',
      brand: 'Test',
      variant: 'Gói',
      pack: '100 g',
      market: 'VN',
      gtin13: '8930000000001',
      gtin14: '08930000000001',
      ingredients: 'Bột mì, đậu phộng',
      declared_allergens: [{ id: 'peanut', type: 'contains', text: 'Có chứa đậu phộng.' }],
      measure_basis: { amount: '100', unit: 'g' },
      nutrients: { sodium_mg: '200' }, // 30g -> 60 mg (under 150 mg limit)
      provenance: 'demo',
    };
    const highSodiumProduct: CatalogProductRecord = {
      ...lowSodiumPeanutProduct,
      id: 'prod-2',
      nutrients: { sodium_mg: '800' }, // 30g -> 240 mg (> 150 mg RED)
    };

    const conflictingProfileForEval: FamilyProfileSnapshot = {
      ...snapA,
      conflicting_fields: conflictsA[0].branch.conflicting_fields,
    };
    const evalLowNa = fixtureEvaluatorStub.evaluateFamily(lowSodiumPeanutProduct, [conflictingProfileForEval])[0];
    expect(evalLowNa.level).toBe('INSUFFICIENT_DATA');
    expect(evalLowNa.missing).toContain('conflict_allergen_ids');

    const evalHighNa = fixtureEvaluatorStub.evaluateFamily(highSodiumProduct, [conflictingProfileForEval])[0];
    expect(evalHighNa.level).toBe('RED');
    expect(evalHighNa.missing).toContain('conflict_allergen_ids');

    // Device A resolves conflict by merging both branches (peanut + soy)
    const merged = mergeConflictingSnapshots({
      head: snapA,
      branch: conflictsA[0].branch.branch_snapshot!,
      base: conflictsA[0].branch.base_snapshot,
    });
    expect(merged.allergen_ids).toEqual(['peanut', 'soy']);
    expect(merged.rules).toEqual(['sodium-demo-portion', 'declared-peanut', 'declared-soy']);

    await engineA.resolveProfileConflict({
      accountId,
      deviceId: keysA.deviceId,
      profileId,
      resolvedSnapshot: merged,
    });
    const flushResolve = await engineA.flushOutbox({ accessToken: 'tok', accountId, keys: keysA });
    expect(flushResolve.submitted).toBe(1);
    await engineA.pullChanges({ accessToken: 'tok', accountId, keys: keysA });
    await engineB.pullChanges({ accessToken: 'tok', accountId, keys: keysB });

    // Both devices converged to head_rev=3 with zero conflicts
    expect(await engineA.listConflicts(accountId, profileId)).toHaveLength(0);
    expect(await engineB.listConflicts(accountId, profileId)).toHaveLength(0);
    expect(outboxA.profiles.get(profileId)?.server_rev).toBe(3);
    expect(outboxB.profiles.get(profileId)?.server_rev).toBe(3);

    // After resolution, allergen check returns RED for peanut
    const evalAfterResolve = fixtureEvaluatorStub.evaluateFamily(lowSodiumPeanutProduct, [
      { ...snapA, allergen_ids: merged.allergen_ids, rules: merged.rules },
    ])[0];
    expect(evalAfterResolve.level).toBe('RED');
    expect(evalAfterResolve.missing).not.toContain('conflict_allergen_ids');

    // Tombstone protection: B creates stale edit offline, A deletes profile -> B cannot resurrect it
    await engineB.enqueueProfileChange({
      accountId,
      deviceId: keysB.deviceId,
      profileId,
      baseRev: 2, // stale edit
      localVersion: 4,
      kind: 'put',
      snapshot: { ...snapB, display_name: 'Zombie Edit' },
    });
    await engineA.enqueueProfileChange({
      accountId,
      deviceId: keysA.deviceId,
      profileId,
      baseRev: 3,
      localVersion: 4,
      kind: 'delete',
    });
    const flushDel = await engineA.flushOutbox({ accessToken: 'tok', accountId, keys: keysA });
    expect(flushDel.submitted).toBe(1);

    const flushStaleB = await engineB.flushOutbox({ accessToken: 'tok', accountId, keys: keysB });
    expect(flushStaleB.failed).toBe(1);
    expect(await outboxB.hasBlockedOutboxForProfile(profileId)).toBe(true);

    // B pulls tombstone -> profile marked deleted=1, stale blocked outbox cleaned up
    await engineB.pullChanges({ accessToken: 'tok', accountId, keys: keysB });
    expect(outboxB.profiles.get(profileId)?.deleted).toBe(1);
    expect(await outboxB.hasBlockedOutboxForProfile(profileId)).toBe(false);

    // Stale older put cannot overwrite local tombstone
    const staleReapply = computeConflictingFields({
      base: baseSnapshot,
      head: snapA,
      branch: snapB,
      branchKind: 'put',
    });
    expect(staleReapply).toEqual(['allergen_ids']);
    expect(localKeyA.length).toBe(32);
    expect(localKeyB.length).toBe(32);
  });

  it('TC-15: revokes B, rotates epoch atomically, blocks B, reuses recorded op receipt, and re-encrypts unrecorded ops with new op_id/nonce', async () => {
    const storeA = createMemorySecretStore();
    const storeB = createMemorySecretStore();
    const storeC = createMemorySecretStore();
    const localKeyStoreA = new InMemoryKeyStoreAdapter();
    const localKeyStoreC = new InMemoryKeyStoreAdapter();

    const keysA = await getOrCreateDeviceIdentityKeys(storeA);
    const keysB = await getOrCreateDeviceIdentityKeys(storeB);
    const keysC = await getOrCreateDeviceIdentityKeys(storeC);

    const epoch1Key = new Uint8Array(32).fill(11);
    await saveEpochKey(accountId, 1, epoch1Key, storeA);
    await saveEpochKey(accountId, 1, epoch1Key, storeB);
    await saveEpochKey(accountId, 1, epoch1Key, storeC);

    const server = new MockSyncServer(accountId);
    const devA = server.registerTrusted(keysA.deviceId, keysA.boxPublicB64, keysA.signPublicB64, 1);
    const devB = server.registerTrusted(keysB.deviceId, keysB.boxPublicB64, keysB.signPublicB64, 2);
    const devC = server.registerTrusted(keysC.deviceId, keysC.boxPublicB64, keysC.signPublicB64, 3);

    const outboxC = new InMemorySyncOutboxAdapter();
    await outboxC.ensureVaultSyncState({ accountId, deviceId: keysC.deviceId, currentEpoch: 1, noncePrefix: 3 });

    const engineC = new SyncEngine({
      baseUrl: 'http://api.test',
      fetchImpl: server.createFetchForDevice(keysC.deviceId),
      outbox: outboxC,
      secretStore: storeC,
      localKeyStore: localKeyStoreC,
    });

    // C creates two offline ops under epoch 1:
    // opRecorded: reaches server in epoch 1 (simulates response lost before outbox deletion)
    // opUnrecorded: stays offline until AFTER epoch rotates to 2
    const profileRecorded = '44444444-4444-4444-8444-444444444441';
    const profileUnrecorded = '44444444-4444-4444-8444-444444444442';
    const opRecorded = await engineC.enqueueProfileChange({
      accountId,
      deviceId: keysC.deviceId,
      profileId: profileRecorded,
      baseRev: 0,
      localVersion: 1,
      kind: 'put',
      snapshot: { id: profileRecorded, display_name: 'Hồ sơ C1', rules: [], local_version: 1, source: 'sqlite' },
    });
    const opUnrecorded = await engineC.enqueueProfileChange({
      accountId,
      deviceId: keysC.deviceId,
      profileId: profileUnrecorded,
      baseRev: 0,
      localVersion: 1,
      kind: 'put',
      snapshot: { id: profileUnrecorded, display_name: 'Hồ sơ C2', rules: [], local_version: 1, source: 'sqlite' },
    });

    // Simulate opRecorded hitting server directly under epoch 1 (before C removed it from outbox)
    const directRes = await server.createFetchForDevice(keysC.deviceId)('http://api.test/v1/sync/submit', {
      method: 'POST',
      body: JSON.stringify({
        op_id: opRecorded.op_id,
        profile_id: opRecorded.profile_id,
        base_rev: opRecorded.base_rev,
        kind: opRecorded.kind,
        epoch: opRecorded.epoch,
        wire_version: opRecorded.schema_version,
        nonce_b64: bytesToBase64(opRecorded.nonce),
        ciphertext_b64: bytesToBase64(opRecorded.ciphertext),
        resolve_ops: [],
      }),
    });
    expect(directRes.status).toBe(200);

    // Device A revokes Device B -> atomic rotation to epoch 2 with envelopes ONLY for {A, C}
    const pairingClientA = new SyncPairingClient({
      baseUrl: 'http://api.test',
      fetchImpl: server.createFetchForDevice(keysA.deviceId),
      secretStore: storeA,
    });
    const revokeRes = await pairingClientA.revokeDevice({
      accessToken: 'tok',
      accountId,
      issuerKeys: keysA,
      targetDeviceId: devB.device_id,
      expectedEpoch: 1,
      expectedSet: 3,
      trustedDevices: [devA, devB, devC],
    });
    expect(revokeRes.current_epoch).toBe(2);
    expect(revokeRes.state).toBe('revoked');
    expect(revokeRes.envelopes_stored).toBe(2);

    // Revoked device B is rejected by server
    const pullByB = await server.createFetchForDevice(keysB.deviceId)('http://api.test/v1/sync/pull?after_cursor=0&page_size=10');
    expect(pullByB.status).toBe(403);

    // Verify B did not receive an epoch 2 envelope and B's key cannot unwrap A's epoch 2 envelope
    const envForA = server.envelopes.find((e) => e.epoch === 2 && e.recipient === keysA.deviceId)!;
    expect(server.envelopes.find((e) => e.epoch === 2 && e.recipient === keysB.deviceId)).toBeUndefined();
    expect(() =>
      unwrapEpochKey({
        wrappedKey: base64ToBytes(envForA.wrapped_key_b64),
        recipientBoxPrivate: base64ToBytes(keysB.boxPrivateB64),
        accountId,
        epoch: 2,
        recipientDeviceId: keysA.deviceId,
        issuerDeviceId: keysA.deviceId,
        pairingId: null,
      }),
    ).toThrow();

    // Also test explicit wrapEpochKeyForRecipient sanity for epoch 2
    const epoch2KeyA = await loadEpochKey(accountId, 2, storeA);
    expect(epoch2KeyA).not.toBeNull();
    const sanityWrapped = wrapEpochKeyForRecipient({
      epochKey: epoch2KeyA!,
      recipientBoxPublic: base64ToBytes(keysC.boxPublicB64),
      accountId,
      epoch: 2,
      recipientDeviceId: keysC.deviceId,
      issuerDeviceId: keysA.deviceId,
      pairingId: null,
    });
    expect(sanityWrapped.length).toBeGreaterThan(60);

    // Now Device C comes online and flushes outbox with automatic epoch refresh:
    // - opRecorded reuses old receipt (replayed: 1)
    // - opUnrecorded sees epoch rotation, fetches epoch 2 envelope, re-encrypts with NEW op_id & NEW nonce, submits (submitted: 1)
    const pairingClientC = new SyncPairingClient({
      baseUrl: 'http://api.test',
      fetchImpl: server.createFetchForDevice(keysC.deviceId),
      secretStore: storeC,
    });
    const flushC = await engineC.flushOutbox({
      accessToken: 'tok',
      accountId,
      keys: keysC,
      onRefreshEpochKeys: async () => {
        const list = await pairingClientC.listDevices('tok', accountId, keysC);
        await pairingClientC.fetchAndUnwrapEnvelopes({
          accessToken: 'tok',
          accountId,
          recipientKeys: keysC,
          devices: list.devices,
        });
        await outboxC.updateVaultEpoch(accountId, list.current_epoch);
        return list.current_epoch;
      },
    });
    expect(flushC).toEqual({ submitted: 1, replayed: 1, conflicts: 0, failed: 0 });
    expect(await outboxC.countPendingOutbox()).toBe(0);

    const serverOpUnrecorded = server.changes.find((c) => c.profile_id === profileUnrecorded)!;
    expect(serverOpUnrecorded.epoch).toBe(2);
    expect(serverOpUnrecorded.op_id).not.toBe(opUnrecorded.op_id);
    expect(serverOpUnrecorded.nonce_b64).not.toBe(bytesToBase64(opUnrecorded.nonce));

    // Device A (at epoch 2) pulls C's epoch 2 change cleanly, while B cannot decrypt it with epoch 1 key
    const outboxA = new InMemorySyncOutboxAdapter();
    await outboxA.ensureVaultSyncState({ accountId, deviceId: keysA.deviceId, currentEpoch: 2, noncePrefix: 1 });
    const engineA = new SyncEngine({
      baseUrl: 'http://api.test',
      fetchImpl: server.createFetchForDevice(keysA.deviceId),
      outbox: outboxA,
      secretStore: storeA,
      localKeyStore: localKeyStoreA,
    });
    const pullA = await engineA.pullChanges({ accessToken: 'tok', accountId, keys: keysA });
    expect(pullA.pulled).toBe(2);
    expect(outboxA.profiles.get(profileUnrecorded)?.server_rev).toBe(1);
    expect(ed25519Sign(base64ToBytes(keysA.signSeedB64), new Uint8Array([1, 2])).length).toBe(64);
  });

  it('cancels unsynced pending outbox put when profile at server_rev=0 is deleted locally', async () => {
    const store = createMemorySecretStore();
    const localKeyStore = new InMemoryKeyStoreAdapter();
    const keys = await getOrCreateDeviceIdentityKeys(store);
    await saveEpochKey(accountId, 1, new Uint8Array(32).fill(77), store);

    const outbox = new InMemorySyncOutboxAdapter();
    await outbox.ensureVaultSyncState({ accountId, deviceId: keys.deviceId, currentEpoch: 1, noncePrefix: 1 });
    const engine = new SyncEngine({
      baseUrl: 'http://api.test',
      outbox,
      secretStore: store,
      localKeyStore,
    });

    const pid = '55555555-5555-4555-8555-555555555555';
    await engine.enqueueProfileChange({
      accountId,
      deviceId: keys.deviceId,
      profileId: pid,
      baseRev: 0,
      localVersion: 1,
      kind: 'put',
      snapshot: { id: pid, display_name: 'Chưa sync', rules: [], local_version: 1, source: 'sqlite' },
    });
    expect(await outbox.countPendingOutbox()).toBe(1);

    await engine.enqueueProfileChange({
      accountId,
      deviceId: keys.deviceId,
      profileId: pid,
      baseRev: 0,
      localVersion: 2,
      kind: 'delete',
    });
    expect(await outbox.countPendingOutbox()).toBe(0);
  });

  it('preserves outbox queue_no ordering across epoch rotation and resets new op_id to pending on failure', async () => {
    const store = createMemorySecretStore();
    const localKeyStore = new InMemoryKeyStoreAdapter();
    const keys = await getOrCreateDeviceIdentityKeys(store);
    const epoch1Key = new Uint8Array(32).fill(11);
    const epoch2Key = new Uint8Array(32).fill(22);
    await saveEpochKey(accountId, 1, epoch1Key, store);

    const outbox = new InMemorySyncOutboxAdapter();
    await outbox.ensureVaultSyncState({
      accountId,
      deviceId: keys.deviceId,
      currentEpoch: 1,
      noncePrefix: 1,
    });

    const pid = '66666666-6666-4666-8666-666666666666';
    let attempt = 0;
    const submittedOrder: Array<{ op_id: string; base_rev: number; epoch: number }> = [];
    let currentServerEpoch = 2;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.startsWith('/v1/sync/ops/')) {
        return new Response(
          JSON.stringify({ found: false, change: null, current_epoch: currentServerEpoch }),
          { status: 200 },
        );
      }
      if (url.pathname === '/v1/sync/submit') {
        const body = JSON.parse(String(init?.body));
        if (body.epoch !== currentServerEpoch) {
          return new Response(
            JSON.stringify({
              code: 'VERSION_CONFLICT',
              message: 'Epoch mismatch',
              reason_code: 'version_mismatch',
            }),
            { status: 409 },
          );
        }
        attempt += 1;
        if (attempt === 1) {
          // Transient 503 right after re-encrypting the first op
          return new Response(
            JSON.stringify({ code: 'UNAVAILABLE', message: 'Temporary error' }),
            { status: 503 },
          );
        }
        submittedOrder.push({
          op_id: body.op_id,
          base_rev: body.base_rev,
          epoch: body.epoch,
        });
        return new Response(
          JSON.stringify({
            idempotent_replay: false,
            change: {
              account_id: accountId,
              cursor_no: submittedOrder.length,
              op_id: body.op_id,
              profile_id: body.profile_id,
              device_id: keys.deviceId,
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
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ code: 'NOT_FOUND', message: 'Not found' }), { status: 404 });
    };

    const engine = new SyncEngine({
      baseUrl: 'http://api.test',
      fetchImpl: mockFetch,
      outbox,
      secretStore: store,
      localKeyStore,
    });

    const op1 = await engine.enqueueProfileChange({
      accountId,
      deviceId: keys.deviceId,
      profileId: pid,
      baseRev: 0,
      localVersion: 1,
      kind: 'put',
      snapshot: { id: pid, display_name: 'V1', rules: [], local_version: 1, source: 'sqlite' },
    });
    const op2 = await engine.enqueueProfileChange({
      accountId,
      deviceId: keys.deviceId,
      profileId: pid,
      baseRev: 1,
      localVersion: 2,
      kind: 'put',
      snapshot: { id: pid, display_name: 'V2', rules: [], local_version: 2, source: 'sqlite' },
    });
    expect(op2!.queue_no).toBeGreaterThan(op1!.queue_no);

    const refreshFn = async () => {
      await saveEpochKey(accountId, 2, epoch2Key, store);
      await outbox.updateVaultEpoch(accountId, 2);
      return 2;
    };

    // First flush: op1 re-encrypts at epoch 2, hits 503 -> must mark NEW op_id as pending (not stuck in 'sending')
    const res1 = await engine.flushOutbox({
      accessToken: 'tok',
      accountId,
      keys,
      onRefreshEpochKeys: refreshFn,
    });
    expect(res1).toEqual({ submitted: 0, replayed: 0, conflicts: 0, failed: 1 });

    const pendingAfterFail = await outbox.listPendingOutbox();
    expect(pendingAfterFail).toHaveLength(2);
    expect(pendingAfterFail[0].state).toBe('pending');
    expect(pendingAfterFail[0].epoch).toBe(2);
    expect(pendingAfterFail[0].op_id).not.toBe(op1!.op_id);
    expect(pendingAfterFail[0].base_rev).toBe(0);
    // Critical: queue_no preserved so op1 (base_rev=0) stays strictly before op2 (base_rev=1)
    expect(pendingAfterFail[0].queue_no).toBe(op1!.queue_no);
    expect(pendingAfterFail[1].queue_no).toBe(op2!.queue_no);

    // Retry flush: op1 (base_rev=0) submits first, then op2 re-encrypts & submits (base_rev=1)
    const res2 = await engine.flushOutbox({
      accessToken: 'tok',
      accountId,
      keys,
      onRefreshEpochKeys: refreshFn,
    });
    expect(res2).toEqual({ submitted: 2, replayed: 0, conflicts: 0, failed: 0 });
    expect(submittedOrder.map((s) => s.base_rev)).toEqual([0, 1]);
    expect(await outbox.countPendingOutbox()).toBe(0);
  });

  it('builds canonical UTF-8 JSON AAD bound to device_id and sorted resolve_ops', () => {
    const aadBytes = buildSyncAad({
      accountId: '9A77E111-1111-4111-8111-111111111111',
      deviceId: 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE',
      profileId: '11111111-2222-4333-8444-555555555555',
      opId: '99999999-8888-4777-8666-555555555555',
      baseRev: 2,
      kind: 'put',
      epoch: 1,
      wireVersion: 1,
      resolveOps: ['FFFF0000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001'],
    });
    const parsed = JSON.parse(new TextDecoder().decode(aadBytes));
    expect(Object.keys(parsed)).toEqual([
      'account_id',
      'base_rev',
      'device_id',
      'epoch',
      'kind',
      'op_id',
      'profile_id',
      'resolve_ops',
      'wire_version',
    ]);
    expect(parsed.resolve_ops).toEqual([
      '00000000-0000-4000-8000-000000000001',
      'ffff0000-0000-4000-8000-000000000002',
    ]);

    const key = new Uint8Array(32).fill(5);
    const nonce = buildSyncNonce(7, 1);
    const sealed = sealSyncPayload(key, nonce, aadBytes, new Uint8Array([1, 2, 3]));
    const tamperedDeviceAad = buildSyncAad({
      accountId: '9a77e111-1111-4111-8111-111111111111',
      deviceId: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      profileId: '11111111-2222-4333-8444-555555555555',
      opId: '99999999-8888-4777-8666-555555555555',
      baseRev: 2,
      kind: 'put',
      epoch: 1,
      wireVersion: 1,
      resolveOps: ['00000000-0000-4000-8000-000000000001', 'ffff0000-0000-4000-8000-000000000002'],
    });
    expect(() => unsealSyncPayload(key, nonce, tamperedDeviceAad, sealed)).toThrow();
  });
});
