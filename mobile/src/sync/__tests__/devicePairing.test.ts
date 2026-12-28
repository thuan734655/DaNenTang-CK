import nodeCrypto from 'crypto';

const mockSecureMap = new Map<string, string>();
const mockSetItem = jest.fn(async (key: string, value: string) => {
  mockSecureMap.set(key, value);
});

jest.mock('expo-crypto', () => ({
  getRandomBytes: (length: number) => new Uint8Array(nodeCrypto.randomBytes(length)),
  randomUUID: () => nodeCrypto.randomUUID(),
}));

jest.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
  isAvailableAsync: jest.fn(async () => true),
  getItemAsync: jest.fn(async (key: string) => mockSecureMap.get(key) ?? null),
  setItemAsync: mockSetItem,
  deleteItemAsync: jest.fn(async (key: string) => {
    mockSecureMap.delete(key);
  }),
}));

import { hexToBytes } from '../../storage/localCrypto';
import {
  base64ToBytes,
  buildDeviceAuthMessage,
  bytesToBase64,
  computeKeyFingerprint,
  ed25519PublicFromSeed,
  ed25519Sign,
  ed25519Verify,
  formatShortFingerprint,
  sha256Hex,
  unwrapEpochKey,
  wrapEpochKeyForRecipient,
  x25519PublicFromPrivate,
  x25519SharedSecret,
} from '../deviceCrypto';
import {
  ExpoSyncSecretStore,
  getOrCreateDeviceIdentityKeys,
  loadEpochKey,
  SyncPairingClient,
  SyncSecretStore,
} from '../devicePairing';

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

describe('ID-03 Part 1 device crypto and pairing (@noble/curves + SecureStore)', () => {
  it('matches RFC 8032 Ed25519, RFC 7748 X25519, and rejects low-order zero keys', () => {
    const seed = hexToBytes('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
    const expectedPub = hexToBytes('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
    const expectedSig = hexToBytes(
      'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155' +
        '5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
    );

    const pub = ed25519PublicFromSeed(seed);
    expect(pub).toEqual(expectedPub);
    const sig = ed25519Sign(seed, new Uint8Array(0));
    expect(sig).toEqual(expectedSig);
    expect(ed25519Verify(pub, new Uint8Array(0), sig)).toBe(true);
    expect(ed25519Verify(pub, new Uint8Array([1]), sig)).toBe(false);

    const alicePriv = hexToBytes('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
    const bobPub = hexToBytes('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f');
    const expectedShared = hexToBytes('4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742');
    expect(x25519SharedSecret(alicePriv, bobPub)).toEqual(expectedShared);

    // Reject all-zero low-order public key
    expect(() => x25519SharedSecret(alicePriv, new Uint8Array(32))).toThrow();

    // Cross-platform transcript digest matches backend test
    const crossSeed = new Uint8Array(32).fill(1);
    const crossMsg = buildDeviceAuthMessage({
      method: 'GET',
      path: '/v1/sync/pull?after_cursor=5&page_size=25',
      accountId: '8f63f39b-6aab-581f-971c-8f3c38dea776',
      deviceId: '11111111-1111-4111-8111-111111111111',
      timestamp: '1765700000',
      nonce: 'cross-platform-nonce-01',
      bodySha256: sha256Hex(new Uint8Array(0)),
    });
    const crossSig = ed25519Sign(crossSeed, crossMsg);
    expect(crossSig).toEqual(
      hexToBytes(
        'dbf225c183132ff97c0dc65f53e07484717d3401c8853584353d5652d73f090c' +
          'b003171e270e4be917f4a88d4b268a6625d8c9b5a459310df23f4e35e3fd3502',
      ),
    );
    expect(ed25519Verify(ed25519PublicFromSeed(crossSeed), crossMsg, crossSig)).toBe(true);
  });

  it('stores device keys in SecureStore with WHEN_UNLOCKED_THIS_DEVICE_ONLY', async () => {
    mockSecureMap.clear();
    mockSetItem.mockClear();
    const secureStore = new ExpoSyncSecretStore();
    const keys = await getOrCreateDeviceIdentityKeys(secureStore);
    expect(keys.fingerprint).toHaveLength(64);
    expect(mockSetItem).toHaveBeenCalledWith(
      'nutriguard.sync.device_keys.v1',
      expect.any(String),
      { keychainAccessible: 6 },
    );
  });

  it('wraps and unwraps an epoch key for a recipient device', () => {
    const recipientBoxPriv = new Uint8Array(32).fill(7);
    const recipientBoxPub = x25519PublicFromPrivate(recipientBoxPriv);
    const epochKey = new Uint8Array(32).fill(42);
    const ephPriv = new Uint8Array(32).fill(11);
    const nonce = new Uint8Array(12).fill(3);

    const wrapped = wrapEpochKeyForRecipient({
      epochKey,
      recipientBoxPublic: recipientBoxPub,
      accountId: '8f63f39b-6aab-581f-971c-8f3c38dea776',
      epoch: 1,
      recipientDeviceId: '11111111-1111-4111-8111-111111111111',
      issuerDeviceId: '22222222-2222-4222-8222-222222222222',
      pairingId: '33333333-3333-4333-8333-333333333333',
      ephemeralPrivateKey: ephPriv,
      nonce,
    });

    expect(wrapped.length).toBe(92);

    const unwrapped = unwrapEpochKey({
      wrappedKey: wrapped,
      recipientBoxPrivate: recipientBoxPriv,
      accountId: '8f63f39b-6aab-581f-971c-8f3c38dea776',
      epoch: 1,
      recipientDeviceId: '11111111-1111-4111-8111-111111111111',
      issuerDeviceId: '22222222-2222-4222-8222-222222222222',
      pairingId: '33333333-3333-4333-8333-333333333333',
    });

    expect(unwrapped).toEqual(epochKey);
  });

  it('completes bootstrap self-envelope, A->B pairing, and unwraps epoch-1 key', async () => {
    const storeA = createMemorySecretStore();
    const storeB = createMemorySecretStore();
    const keysA = await getOrCreateDeviceIdentityKeys(storeA);
    const keysB = await getOrCreateDeviceIdentityKeys(storeB);

    expect(keysA.fingerprint).toBe(
      computeKeyFingerprint(base64ToBytes(keysA.boxPublicB64), base64ToBytes(keysA.signPublicB64)),
    );
    expect(formatShortFingerprint(keysA.fingerprint)).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);

    const accountId = '8f63f39b-6aab-581f-971c-8f3c38dea776';
    const devices = new Map<string, any>();
    const envelopes: any[] = [];
    let deviceSetVersion = 1;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (url.endsWith('/v1/sync/account/bootstrap')) {
        return new Response(
          JSON.stringify({
            account_id: accountId,
            is_registered: devices.size > 0,
            current_epoch: 1,
            device_set_version: deviceSetVersion,
          }),
          { status: 200 },
        );
      }

      if (url.endsWith('/v1/sync/devices/register')) {
        const isFirst = devices.size === 0;
        if (isFirst) {
          expect(body.bootstrap_envelope).toBeDefined();
          envelopes.push({
            account_id: accountId,
            epoch: 1,
            recipient: body.device_id,
            issuer_device: body.device_id,
            pairing_id: null,
            wrapped_key_b64: body.bootstrap_envelope.wrapped_key_b64,
            signature_b64: body.bootstrap_envelope.signature_b64,
          });
        }
        const rec = {
          account_id: accountId,
          device_id: body.device_id,
          nonce_prefix: devices.size + 1,
          box_public_b64: body.box_public_b64,
          sign_public_b64: body.sign_public_b64,
          fingerprint: computeKeyFingerprint(
            base64ToBytes(body.box_public_b64),
            base64ToBytes(body.sign_public_b64),
          ),
          state: isFirst ? 'trusted' : 'pending',
          added_at: new Date().toISOString(),
          revoked_at: null,
        };
        devices.set(body.device_id, rec);
        return new Response(
          JSON.stringify({
            account_id: accountId,
            device: rec,
            current_epoch: 1,
            device_set_version: deviceSetVersion,
            is_bootstrap: isFirst,
          }),
          { status: 200 },
        );
      }

      if (url.endsWith('/v1/sync/devices')) {
        return new Response(
          JSON.stringify({
            account_id: accountId,
            current_epoch: 1,
            device_set_version: deviceSetVersion,
            devices: Array.from(devices.values()),
          }),
          { status: 200 },
        );
      }

      if (url.endsWith('/v1/sync/pairings')) {
        return new Response(
          JSON.stringify({
            pairing_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            account_id: accountId,
            recipient: body.recipient_device_id,
            challenge_hash: body.challenge_hash,
            expires_at: new Date(Date.now() + 300_000).toISOString(),
            current_epoch: 1,
            device_set_version: deviceSetVersion,
          }),
          { status: 200 },
        );
      }

      if (url.endsWith('/v1/sync/pairings/confirm')) {
        const devB = devices.get(keysB.deviceId);
        devB.state = 'trusted';
        deviceSetVersion += 1;
        for (const box of body.boxes) {
          envelopes.push({
            account_id: accountId,
            epoch: box.epoch,
            recipient: keysB.deviceId,
            issuer_device: keysA.deviceId,
            pairing_id: body.pairing_id,
            wrapped_key_b64: box.wrapped_key_b64,
            signature_b64: box.signature_b64,
          });
        }
        return new Response(
          JSON.stringify({
            pairing_id: body.pairing_id,
            recipient: keysB.deviceId,
            state: 'trusted',
            device_set_version: deviceSetVersion,
            envelopes_stored: body.boxes.length,
          }),
          { status: 200 },
        );
      }

      if (url.endsWith('/v1/sync/envelopes')) {
        return new Response(
          JSON.stringify({
            account_id: accountId,
            device_id: keysB.deviceId,
            current_epoch: 1,
            envelopes: envelopes.filter((e) => e.recipient === keysB.deviceId),
          }),
          { status: 200 },
        );
      }

      return new Response(JSON.stringify({ code: 'NOT_FOUND', message: 'Not found' }), {
        status: 404,
      });
    };

    const clientA = new SyncPairingClient({ baseUrl: 'http://api.test', fetchImpl: mockFetch, secretStore: storeA });
    const clientB = new SyncPairingClient({ baseUrl: 'http://api.test', fetchImpl: mockFetch, secretStore: storeB });

    const regA = await clientA.registerDevice('tok', keysA);
    expect(regA.device.state).toBe('trusted');

    const regB = await clientB.registerDevice('tok', keysB);
    expect(regB.device.state).toBe('pending');
    expect(await loadEpochKey(accountId, 1, storeB)).toBeNull();

    const bundle = await clientB.createPairingBundle('tok', accountId, keysB);
    const listA = await clientA.listDevices('tok', accountId, keysA);
    const devBRecord = listA.devices.find((d) => d.device_id === keysB.deviceId)!;

    const confirmed = await clientA.confirmPairing({
      accessToken: 'tok',
      accountId,
      issuerKeys: keysA,
      bundle,
      expectedEpoch: listA.current_epoch,
      expectedSet: listA.device_set_version,
      recipientDevice: devBRecord,
    });
    expect(confirmed.state).toBe('trusted');

    const unlocked = await clientB.fetchAndUnwrapEnvelopes({
      accessToken: 'tok',
      accountId,
      recipientKeys: keysB,
      devices: (await clientB.listDevices('tok', accountId, keysB)).devices,
    });
    expect(unlocked).toEqual([1]);

    const keyA = await loadEpochKey(accountId, 1, storeA);
    const keyB = await loadEpochKey(accountId, 1, storeB);
    expect(bytesToBase64(keyB!)).toBe(bytesToBase64(keyA!));
  });
});
