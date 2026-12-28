import nodeCrypto from 'crypto';

jest.mock('react-native', () => ({
  Platform: { OS: 'android' },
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

import { FamilyProfileSnapshot } from '../../app/contracts';
import {
  hexToBytes,
  InMemoryKeyStoreAdapter,
  resolveOrCreateLocalKey,
} from '../../storage/localCrypto';
import { MemoryLookupCacheStore } from '../../storage/lookupCache';
import { decodeUtf8, encodeUtf8 } from '../../storage/profileCodec';
import {
  base64ToBytes,
  buildSyncAad,
  buildSyncNonce,
  bytesToBase64,
  bytesToHex,
  sealSyncPayload,
  sha256Hex,
  unsealSyncPayload,
  unwrapEpochKey,
  wrapEpochKeyForRecipient,
  x25519PublicFromPrivate,
} from '../deviceCrypto';
import {
  getOrCreateDeviceIdentityKeys,
  saveEpochKey,
  SyncSecretStore,
} from '../devicePairing';
import { InMemorySyncOutboxAdapter, SyncEngine } from '../syncEngine';
import vector from './fixtures/id06CryptoVector.json';

function createMemorySecretStore(): SyncSecretStore {
  const map = new Map<string, string>();
  return {
    getItemAsync: async (k: string) => map.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => {
      map.set(k, v);
    },
    deleteItemAsync: async (k: string) => {
      map.delete(k);
    },
  };
}

describe('ID-06 Cross-Platform Crypto & Two-Device Acceptance (TC-12, TC-13)', () => {
  it('matches the Python AAD digest, 92-byte wrapped key and AES-256-GCM ciphertext', () => {
    const context = {
      accountId: vector.account_id,
      epoch: vector.epoch,
      recipientDeviceId: vector.recipient,
      issuerDeviceId: vector.issuer_device,
      pairingId: vector.pairing_id,
    };
    const recipientBoxPrivate = hexToBytes(vector.recipient_private_hex);
    const epochKey = hexToBytes(vector.epoch_key_hex);
    const wrapped = wrapEpochKeyForRecipient({
      ...context,
      epochKey,
      recipientBoxPublic: x25519PublicFromPrivate(recipientBoxPrivate),
      ephemeralPrivateKey: hexToBytes(vector.ephemeral_private_hex),
      nonce: hexToBytes(vector.wrap_nonce_hex),
    });
    expect(wrapped).toHaveLength(92);
    expect(bytesToHex(wrapped)).toBe(vector.wrapped_key_hex);
    const unwrapped = unwrapEpochKey({
      ...context,
      wrappedKey: hexToBytes(vector.wrapped_key_hex),
      recipientBoxPrivate,
    });
    expect(unwrapped).toEqual(epochKey);

    const aad = buildSyncAad({
      accountId: vector.account_id,
      deviceId: vector.issuer_device,
      profileId: vector.profile_id,
      opId: vector.op_id,
      baseRev: 0,
      kind: 'put',
      epoch: vector.epoch,
      wireVersion: 1,
      resolveOps: [],
    });
    expect(sha256Hex(aad)).toBe(vector.aad_sha256);
    const nonce = buildSyncNonce(vector.nonce_prefix, vector.counter);
    const plaintext = encodeUtf8(JSON.stringify(vector.snapshot));
    const ct = sealSyncPayload(epochKey, nonce, aad, plaintext);
    expect(bytesToHex(ct)).toBe(vector.ciphertext_hex);
    const opened = unsealSyncPayload(unwrapped, nonce, aad, hexToBytes(vector.ciphertext_hex));
    expect(JSON.parse(decodeUtf8(opened))).toEqual(vector.snapshot);

    const tampered = new Uint8Array(ct);
    tampered[tampered.length - 1] ^= 0x01;
    expect(() => unsealSyncPayload(epochKey, nonce, aad, tampered)).toThrow(/invalid tag/i);
  });

  it('TC-12 & TC-13: offline cache, crash-during-sending retry idempotency, and tampered pull rejection', async () => {
    const cache = new MemoryLookupCacheStore();
    const nowSec = Math.floor(Date.now() / 1000);
    const futureSec = nowSec + 3600;
    const futureIso = new Date(futureSec * 1000).toISOString();
    await cache.put({
      market: 'VN',
      gtin14: '08934563184148',
      lookup_status: 'found',
      etag: '"etag-oat-1"',
      verified_until: futureSec,
      received_at: nowSec,
      payload: {
        status: 'found',
        gtin14: '08934563184148',
        market: 'VN',
        candidates: [],
        product: null,
        label_version: null,
        missing_fields: [],
        evidence: [],
        etag: '"etag-oat-1"',
        verify_until: futureIso,
        source_mode: 'cache',
      },
    });

    const cachedHit = await cache.get('VN', '08934563184148');
    const cacheMiss = await cache.get('VN', '08934563189999');
    expect(cachedHit?.lookup_status).toBe('found');
    expect(cacheMiss).toBeNull();

    const accountId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const storeA = createMemorySecretStore();
    const storeB = createMemorySecretStore();
    const localKeyStoreA = new InMemoryKeyStoreAdapter();
    const localKeyStoreB = new InMemoryKeyStoreAdapter();
    await resolveOrCreateLocalKey(localKeyStoreA, accountId, false);
    await resolveOrCreateLocalKey(localKeyStoreB, accountId, false);

    const keysA = await getOrCreateDeviceIdentityKeys(storeA);
    const keysB = await getOrCreateDeviceIdentityKeys(storeB);
    const epochKey = new Uint8Array(32).fill(0x55);
    await saveEpochKey(accountId, 1, epochKey, storeA);
    await saveEpochKey(accountId, 1, epochKey, storeB);

    const outboxA = new InMemorySyncOutboxAdapter();
    const outboxB = new InMemorySyncOutboxAdapter();
    await outboxA.ensureVaultSyncState({
      accountId,
      deviceId: keysA.deviceId,
      currentEpoch: 1,
      noncePrefix: 1,
    });
    await outboxB.ensureVaultSyncState({
      accountId,
      deviceId: keysB.deviceId,
      currentEpoch: 1,
      noncePrefix: 2,
    });

    const submittedBodies: string[] = [];
    let failFirstSubmit = true;
    let tamperPull = false;
    const serverEvents: Array<{
      account_id: string;
      cursor_no: number;
      op_id: string;
      device_id: string;
      profile_id: string;
      base_rev: number;
      head_rev: number;
      kind: 'put' | 'delete';
      epoch: number;
      wire_version: number;
      nonce_b64: string;
      ciphertext_b64: string;
      outcome: 'applied' | 'conflict';
      resolved_ops: string[];
      received_at: string;
    }> = [];

    const makeFetch = (callerDeviceId: string): typeof fetch => {
      return async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === '/v1/sync/submit') {
          const rawBody = String(init?.body);
          submittedBodies.push(rawBody);
          const body = JSON.parse(rawBody);
          if (failFirstSubmit) {
            failFirstSubmit = false;
            throw new Error('simulated_crash_after_send');
          }
          let existing = serverEvents.find((e) => e.op_id === body.op_id);
          if (!existing) {
            existing = {
              account_id: accountId,
              cursor_no: serverEvents.length + 1,
              op_id: body.op_id,
              device_id: callerDeviceId,
              profile_id: body.profile_id,
              base_rev: body.base_rev,
              head_rev: body.base_rev + 1,
              kind: body.kind,
              epoch: body.epoch,
              wire_version: body.wire_version,
              nonce_b64: body.nonce_b64,
              ciphertext_b64: body.ciphertext_b64,
              outcome: 'applied',
              resolved_ops: body.resolve_ops ?? [],
              received_at: new Date().toISOString(),
            };
            serverEvents.push(existing);
          }
          return new Response(JSON.stringify({ change: existing, idempotent_replay: false }), {
            status: 200,
          });
        }
        if (url.pathname === '/v1/sync/pull') {
          const afterCursor = Number(url.searchParams.get('after_cursor') ?? '0');
          const events = serverEvents.filter((event) => event.cursor_no > afterCursor);
          if (tamperPull && events.length > 0) {
            // Flip one tag bit in the response copy. Keep the op_id and the rest of the AAD intact.
            const bytes = base64ToBytes(events[0].ciphertext_b64);
            bytes[bytes.length - 1] ^= 0x01;
            events[0] = { ...events[0], ciphertext_b64: bytesToBase64(bytes) };
          }
          return new Response(
            JSON.stringify({
              account_id: accountId,
              current_epoch: 1,
              last_cursor: serverEvents.length,
              after_cursor: afterCursor,
              events,
              has_more: false,
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ code: 'NOT_FOUND' }), { status: 404 });
      };
    };

    const engineA = new SyncEngine({
      baseUrl: 'http://api.test',
      fetchImpl: makeFetch(keysA.deviceId),
      outbox: outboxA,
      secretStore: storeA,
      localKeyStore: localKeyStoreA,
    });
    const engineB = new SyncEngine({
      baseUrl: 'http://api.test',
      fetchImpl: makeFetch(keysB.deviceId),
      outbox: outboxB,
      secretStore: storeB,
      localKeyStore: localKeyStoreB,
    });

    const profileId = '33333333-3333-4333-8333-333333333333';
    const snapshot: FamilyProfileSnapshot = {
      id: profileId,
      display_name: 'Bé An',
      allergen_ids: ['peanuts'],
      rules: ['sodium-demo-portion'],
      portion: { amount: '30', unit: 'g' },
      local_version: 1,
      source: 'sqlite',
    };

    await engineA.enqueueProfileChange({
      accountId,
      deviceId: keysA.deviceId,
      profileId,
      baseRev: 0,
      localVersion: 1,
      kind: 'put',
      snapshot,
    });

    // Crash on first send, then reconnect retry sends identical op_id + nonce + ciphertext
    const firstRun = await engineA.flushOutbox({ accessToken: 'tok-a', accountId, keys: keysA });
    expect(firstRun.failed).toBe(1);
    const secondRun = await engineA.flushOutbox({ accessToken: 'tok-a', accountId, keys: keysA });
    expect(secondRun.submitted).toBe(1);

    expect(submittedBodies).toHaveLength(2);
    expect(submittedBodies[1]).toBe(submittedBodies[0]);
    expect(serverEvents).toHaveLength(1);

    // Device B pulls valid event
    await engineB.pullChanges({ accessToken: 'tok-b', accountId, keys: keysB });
    expect(outboxB.profiles.get(profileId)?.server_rev).toBe(1);
    expect((await outboxB.getVaultSyncState())?.cursor_no).toBe(1);

    // Create a valid second change and serve it first with a damaged tag, then intact.
    await engineA.enqueueProfileChange({
      accountId,
      deviceId: keysA.deviceId,
      profileId,
      baseRev: 1,
      localVersion: 2,
      kind: 'put',
      snapshot: { ...snapshot, local_version: 2, allergen_ids: ['peanuts', 'milk'] },
    });
    const update = await engineA.flushOutbox({ accessToken: 'tok-a', accountId, keys: keysA });
    expect(update.submitted).toBe(1);
    for (const body of submittedBodies) {
      expect(body).not.toMatch(/display_name|allergen_ids|Bé An|peanuts|tok-a/);
    }
    const pullB = () => engineB.pullChanges({ accessToken: 'tok-b', accountId, keys: keysB });
    tamperPull = true;
    await expect(pullB()).rejects.toThrow(/invalid tag/i);
    expect((await outboxB.getVaultSyncState())?.cursor_no).toBe(1);
    expect(outboxB.profiles.get(profileId)?.server_rev).toBe(1);

    tamperPull = false;
    await expect(pullB()).resolves.toEqual({ pulled: 1, cursor: 2 });
    expect((await outboxB.getVaultSyncState())?.cursor_no).toBe(2);
    expect(outboxB.profiles.get(profileId)?.server_rev).toBe(2);
  });
});
