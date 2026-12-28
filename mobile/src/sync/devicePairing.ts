import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';

import {
  base64ToBytes,
  buildDeviceAuthMessage,
  buildEnvelopeSignatureMessage,
  buildRevokeTranscriptMessage,
  bytesToBase64,
  computeKeyFingerprint,
  computeRecipientSetDigest,
  ed25519PublicFromSeed,
  ed25519Sign,
  ed25519Verify,
  formatShortFingerprint,
  sha256Hex,
  unwrapEpochKey,
  wrapEpochKeyForRecipient,
  x25519PublicFromPrivate,
} from './deviceCrypto';
import { encodeUtf8 } from '../storage/profileCodec';

export type DeviceState = 'pending' | 'trusted' | 'revoked';

export interface DeviceIdentityKeys {
  deviceId: string;
  signSeedB64: string;
  boxPrivateB64: string;
  signPublicB64: string;
  boxPublicB64: string;
  fingerprint: string;
}

export interface ServerDeviceRecord {
  account_id: string;
  device_id: string;
  nonce_prefix: number;
  box_public_b64: string;
  sign_public_b64: string;
  fingerprint: string;
  state: DeviceState;
  added_at: string;
  revoked_at: string | null;
}

export interface BootstrapAccountResponse {
  account_id: string;
  is_registered: boolean;
  current_epoch: number;
  device_set_version: number;
}

export interface RegisterDeviceResponse {
  account_id: string;
  device: ServerDeviceRecord;
  current_epoch: number;
  device_set_version: number;
  is_bootstrap: boolean;
}

export interface DeviceListResponse {
  account_id: string;
  current_epoch: number;
  device_set_version: number;
  devices: ServerDeviceRecord[];
}

export interface PairingBundle {
  pairing_id: string;
  account_id: string;
  recipient: string;
  challenge_b64: string;
  fingerprint: string;
  expires_at: string;
}

export interface ConfirmPairingResponse {
  pairing_id: string;
  recipient: string;
  state: DeviceState;
  device_set_version: number;
  envelopes_stored: number;
}

export interface ServerEnvelopeRecord {
  account_id: string;
  epoch: number;
  recipient: string;
  issuer_device: string;
  pairing_id: string | null;
  wrapped_key_b64: string;
  signature_b64: string;
}

export interface EnvelopeListResponse {
  account_id: string;
  device_id: string;
  current_epoch: number;
  envelopes: ServerEnvelopeRecord[];
}

export interface RevokeDeviceResponse {
  account_id: string;
  revoked_device_id: string;
  state: DeviceState;
  revoked_at: string;
  current_epoch: number;
  device_set_version: number;
  envelopes_stored: number;
}

export interface SyncSecretStore {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

/**
 * Hardware-backed SecureStore adapter for sync identity keys and epoch keys.
 * Matches ExpoSecureStoreKeyAdapter in localCrypto.ts (WHEN_UNLOCKED_THIS_DEVICE_ONLY + isAvailableAsync).
 */
export class ExpoSyncSecretStore implements SyncSecretStore {
  private readonly webFallback = new Map<string, string>();

  async getItemAsync(key: string): Promise<string | null> {
    const available = await SecureStore.isAvailableAsync();
    if (!available) {
      if (typeof globalThis.localStorage !== 'undefined') {
        return globalThis.localStorage.getItem(key);
      }
      return this.webFallback.get(key) ?? null;
    }
    return SecureStore.getItemAsync(key);
  }

  async setItemAsync(key: string, value: string): Promise<void> {
    const available = await SecureStore.isAvailableAsync();
    if (!available) {
      if (typeof globalThis.localStorage !== 'undefined') {
        globalThis.localStorage.setItem(key, value);
      } else {
        this.webFallback.set(key, value);
      }
      return;
    }
    await SecureStore.setItemAsync(key, value, {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  }

  async deleteItemAsync(key: string): Promise<void> {
    const available = await SecureStore.isAvailableAsync();
    if (!available) {
      if (typeof globalThis.localStorage !== 'undefined') {
        globalThis.localStorage.removeItem(key);
      }
      this.webFallback.delete(key);
      return;
    }
    await SecureStore.deleteItemAsync(key);
  }
}

const defaultSecretStore: SyncSecretStore = new ExpoSyncSecretStore();

const DEVICE_KEYS_STORE_KEY = 'nutriguard.sync.device_keys.v1';

function epochKeyStoreKey(accountId: string, epoch: number): string {
  return `nutriguard.sync.epoch_key.v1.${accountId.toLowerCase()}.${epoch}`;
}

export function getDefaultSyncApiBaseUrl(): string {
  return (
    process.env.EXPO_PUBLIC_API_BASE_URL?.replace(/\/+$/, '') || 'http://10.0.2.2:8000'
  );
}

export function generateUuidV4(): string {
  if (typeof Crypto.randomUUID === 'function') {
    return Crypto.randomUUID();
  }
  const bytes = Crypto.getRandomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function getOrCreateDeviceIdentityKeys(
  secretStore: SyncSecretStore = defaultSecretStore,
): Promise<DeviceIdentityKeys> {
  const existing = await secretStore.getItemAsync(DEVICE_KEYS_STORE_KEY);
  if (existing) {
    return JSON.parse(existing) as DeviceIdentityKeys;
  }
  const deviceId = generateUuidV4();
  const signSeed = Crypto.getRandomBytes(32);
  const boxPrivate = Crypto.getRandomBytes(32);
  const signPublic = ed25519PublicFromSeed(signSeed);
  const boxPublic = x25519PublicFromPrivate(boxPrivate);
  const bundle: DeviceIdentityKeys = {
    deviceId,
    signSeedB64: bytesToBase64(signSeed),
    boxPrivateB64: bytesToBase64(boxPrivate),
    signPublicB64: bytesToBase64(signPublic),
    boxPublicB64: bytesToBase64(boxPublic),
    fingerprint: computeKeyFingerprint(boxPublic, signPublic),
  };
  await secretStore.setItemAsync(DEVICE_KEYS_STORE_KEY, JSON.stringify(bundle));
  return bundle;
}

export async function saveEpochKey(
  accountId: string,
  epoch: number,
  epochKey: Uint8Array,
  secretStore: SyncSecretStore = defaultSecretStore,
): Promise<void> {
  await secretStore.setItemAsync(epochKeyStoreKey(accountId, epoch), bytesToBase64(epochKey));
}

export async function loadEpochKey(
  accountId: string,
  epoch: number,
  secretStore: SyncSecretStore = defaultSecretStore,
): Promise<Uint8Array | null> {
  const raw = await secretStore.getItemAsync(epochKeyStoreKey(accountId, epoch));
  return raw ? base64ToBytes(raw) : null;
}

export class SyncApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly reasonCode?: string;

  constructor(status: number, code: string, message: string, reasonCode?: string) {
    super(message);
    this.name = 'SyncApiError';
    this.status = status;
    this.code = code;
    this.reasonCode = reasonCode;
  }
}

export type FetchLike = typeof fetch;

export class SyncPairingClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly secretStore: SyncSecretStore;

  constructor(options?: {
    baseUrl?: string;
    fetchImpl?: FetchLike;
    secretStore?: SyncSecretStore;
  }) {
    this.baseUrl = (options?.baseUrl ?? getDefaultSyncApiBaseUrl()).replace(/\/+$/, '');
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.secretStore = options?.secretStore ?? defaultSecretStore;
  }

  private async bearerGet<T>(path: string, accessToken: string): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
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
    const bodyBytes = encodeUtf8(bodyText);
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
      bodySha256: sha256Hex(bodyBytes),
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

    const res = await this.fetchImpl(`${this.baseUrl}${signedPath}`, {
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

  async getBootstrapAccount(accessToken: string): Promise<BootstrapAccountResponse> {
    return this.bearerGet<BootstrapAccountResponse>('/v1/sync/account/bootstrap', accessToken);
  }

  async registerDevice(
    accessToken: string,
    keys: DeviceIdentityKeys,
  ): Promise<RegisterDeviceResponse> {
    const bootstrapInfo = await this.getBootstrapAccount(accessToken);

    let pendingEpochKey: Uint8Array | null = null;
    let bootstrapEnvelope: { wrapped_key_b64: string; signature_b64: string } | undefined;

    if (!bootstrapInfo.is_registered) {
      pendingEpochKey =
        (await loadEpochKey(bootstrapInfo.account_id, 1, this.secretStore)) ??
        Crypto.getRandomBytes(32);
      const wrapped = wrapEpochKeyForRecipient({
        epochKey: pendingEpochKey,
        recipientBoxPublic: base64ToBytes(keys.boxPublicB64),
        accountId: bootstrapInfo.account_id,
        epoch: 1,
        recipientDeviceId: keys.deviceId,
        issuerDeviceId: keys.deviceId,
        pairingId: null,
      });
      const sigMsg = buildEnvelopeSignatureMessage({
        accountId: bootstrapInfo.account_id,
        epoch: 1,
        recipient: keys.deviceId,
        issuerDevice: keys.deviceId,
        pairingId: null,
        wrappedKey: wrapped,
      });
      const sig = ed25519Sign(base64ToBytes(keys.signSeedB64), sigMsg);
      bootstrapEnvelope = {
        wrapped_key_b64: bytesToBase64(wrapped),
        signature_b64: bytesToBase64(sig),
      };
    }

    const res = await this.signedRequest<RegisterDeviceResponse>({
      method: 'POST',
      path: '/v1/sync/devices/register',
      accessToken,
      accountId: 'register',
      keys,
      body: {
        device_id: keys.deviceId,
        box_public_b64: keys.boxPublicB64,
        sign_public_b64: keys.signPublicB64,
        ...(bootstrapEnvelope ? { bootstrap_envelope: bootstrapEnvelope } : {}),
      },
    });

    if (res.is_bootstrap && pendingEpochKey) {
      await saveEpochKey(res.account_id, res.current_epoch, pendingEpochKey, this.secretStore);
    }
    return res;
  }

  async listDevices(
    accessToken: string,
    accountId: string,
    keys: DeviceIdentityKeys,
  ): Promise<DeviceListResponse> {
    return this.signedRequest<DeviceListResponse>({
      method: 'GET',
      path: '/v1/sync/devices',
      accessToken,
      accountId,
      keys,
    });
  }

  async createPairingBundle(
    accessToken: string,
    accountId: string,
    keys: DeviceIdentityKeys,
    ttlSeconds = 300,
  ): Promise<PairingBundle> {
    const challenge = Crypto.getRandomBytes(32);
    const challengeHash = sha256Hex(challenge);
    const created = await this.signedRequest<{
      pairing_id: string;
      account_id: string;
      recipient: string;
      expires_at: string;
    }>({
      method: 'POST',
      path: '/v1/sync/pairings',
      accessToken,
      accountId,
      keys,
      body: {
        recipient_device_id: keys.deviceId,
        challenge_hash: challengeHash,
        ttl_seconds: ttlSeconds,
      },
    });
    return {
      pairing_id: created.pairing_id,
      account_id: created.account_id,
      recipient: created.recipient,
      challenge_b64: bytesToBase64(challenge),
      fingerprint: keys.fingerprint,
      expires_at: created.expires_at,
    };
  }

  async confirmPairing(params: {
    accessToken: string;
    accountId: string;
    issuerKeys: DeviceIdentityKeys;
    bundle: PairingBundle;
    expectedEpoch: number;
    expectedSet: number;
    recipientDevice: ServerDeviceRecord;
  }): Promise<ConfirmPairingResponse> {
    if (params.recipientDevice.fingerprint !== params.bundle.fingerprint) {
      throw new SyncApiError(
        409,
        'FINGERPRINT_MISMATCH',
        'Vân tay khóa thiết bị nhận không khớp với phiên ghép.',
      );
    }

    const recipientBoxPub = base64ToBytes(params.recipientDevice.box_public_b64);
    const issuerSignSeed = base64ToBytes(params.issuerKeys.signSeedB64);
    const boxes: Array<{ epoch: number; wrapped_key_b64: string; signature_b64: string }> = [];

    for (let ep = 1; ep <= params.expectedEpoch; ep += 1) {
      const epochKey = await loadEpochKey(params.accountId, ep, this.secretStore);
      if (!epochKey) {
        throw new SyncApiError(
          409,
          'MISSING_EPOCH_KEY',
          `Thiết bị hiện tại chưa có khóa epoch ${ep} để bọc cho máy mới.`,
        );
      }
      const wrapped = wrapEpochKeyForRecipient({
        epochKey,
        recipientBoxPublic: recipientBoxPub,
        accountId: params.accountId,
        epoch: ep,
        recipientDeviceId: params.bundle.recipient,
        issuerDeviceId: params.issuerKeys.deviceId,
        pairingId: params.bundle.pairing_id,
      });
      const sigMsg = buildEnvelopeSignatureMessage({
        accountId: params.accountId,
        epoch: ep,
        recipient: params.bundle.recipient,
        issuerDevice: params.issuerKeys.deviceId,
        pairingId: params.bundle.pairing_id,
        wrappedKey: wrapped,
      });
      const sig = ed25519Sign(issuerSignSeed, sigMsg);
      boxes.push({
        epoch: ep,
        wrapped_key_b64: bytesToBase64(wrapped),
        signature_b64: bytesToBase64(sig),
      });
    }

    return this.signedRequest<ConfirmPairingResponse>({
      method: 'POST',
      path: '/v1/sync/pairings/confirm',
      accessToken: params.accessToken,
      accountId: params.accountId,
      keys: params.issuerKeys,
      body: {
        pairing_id: params.bundle.pairing_id,
        challenge_b64: params.bundle.challenge_b64,
        expected_epoch: params.expectedEpoch,
        expected_set: params.expectedSet,
        boxes,
      },
    });
  }

  async fetchAndUnwrapEnvelopes(params: {
    accessToken: string;
    accountId: string;
    recipientKeys: DeviceIdentityKeys;
    devices: ServerDeviceRecord[];
  }): Promise<number[]> {
    const res = await this.signedRequest<EnvelopeListResponse>({
      method: 'GET',
      path: '/v1/sync/envelopes',
      accessToken: params.accessToken,
      accountId: params.accountId,
      keys: params.recipientKeys,
    });

    const deviceMap = new Map(params.devices.map((d) => [d.device_id, d]));
    const recipientBoxPriv = base64ToBytes(params.recipientKeys.boxPrivateB64);
    const unlockedEpochs: number[] = [];

    for (const env of res.envelopes) {
      const issuer = deviceMap.get(env.issuer_device);
      if (!issuer || issuer.state !== 'trusted') {
        throw new SyncApiError(
          403,
          'UNTRUSTED_ENVELOPE_ISSUER',
          'Thiết bị cấp envelope không còn ở trạng thái trusted.',
        );
      }
      const wrapped = base64ToBytes(env.wrapped_key_b64);
      const sig = base64ToBytes(env.signature_b64);
      const sigMsg = buildEnvelopeSignatureMessage({
        accountId: env.account_id,
        epoch: env.epoch,
        recipient: env.recipient,
        issuerDevice: env.issuer_device,
        pairingId: env.pairing_id,
        wrappedKey: wrapped,
      });
      if (!ed25519Verify(base64ToBytes(issuer.sign_public_b64), sigMsg, sig)) {
        throw new SyncApiError(
          403,
          'INVALID_ENVELOPE_SIGNATURE',
          'Chữ ký envelope không hợp lệ.',
        );
      }
      const epochKey = unwrapEpochKey({
        wrappedKey: wrapped,
        recipientBoxPrivate: recipientBoxPriv,
        accountId: env.account_id,
        epoch: env.epoch,
        recipientDeviceId: env.recipient,
        issuerDeviceId: env.issuer_device,
        pairingId: env.pairing_id,
      });
      await saveEpochKey(env.account_id, env.epoch, epochKey, this.secretStore);
      unlockedEpochs.push(env.epoch);
    }

    return unlockedEpochs;
  }

  async revokeDevice(params: {
    accessToken: string;
    accountId: string;
    issuerKeys: DeviceIdentityKeys;
    targetDeviceId: string;
    expectedEpoch: number;
    expectedSet: number;
    trustedDevices: ServerDeviceRecord[];
    newEpochKey?: Uint8Array;
  }): Promise<RevokeDeviceResponse> {
    if (params.targetDeviceId === params.issuerKeys.deviceId) {
      throw new SyncApiError(
        403,
        'FORBIDDEN',
        'Không thể tự thu hồi chính thiết bị đang thao tác.',
        'device_forbidden',
      );
    }

    const remainingRecipients = params.trustedDevices.filter(
      (d) => d.state === 'trusted' && d.device_id !== params.targetDeviceId,
    );
    if (remainingRecipients.length === 0) {
      throw new SyncApiError(
        422,
        'VALIDATION_ERROR',
        'Phải còn ít nhất một thiết bị tin cậy để nhận khóa epoch mới.',
        'recipient_set_mismatch',
      );
    }

    const nextEpoch = params.expectedEpoch + 1;
    const nextEpochKey = params.newEpochKey ?? Crypto.getRandomBytes(32);
    const issuerSignSeed = base64ToBytes(params.issuerKeys.signSeedB64);

    const boxes: Array<{
      recipient: string;
      wrapped_key_b64: string;
      signature_b64: string;
    }> = [];

    for (const recipient of remainingRecipients) {
      const wrapped = wrapEpochKeyForRecipient({
        epochKey: nextEpochKey,
        recipientBoxPublic: base64ToBytes(recipient.box_public_b64),
        accountId: params.accountId,
        epoch: nextEpoch,
        recipientDeviceId: recipient.device_id,
        issuerDeviceId: params.issuerKeys.deviceId,
        pairingId: null,
      });
      const sigMsg = buildEnvelopeSignatureMessage({
        accountId: params.accountId,
        epoch: nextEpoch,
        recipient: recipient.device_id,
        issuerDevice: params.issuerKeys.deviceId,
        pairingId: null,
        wrappedKey: wrapped,
      });
      const sig = ed25519Sign(issuerSignSeed, sigMsg);
      boxes.push({
        recipient: recipient.device_id,
        wrapped_key_b64: bytesToBase64(wrapped),
        signature_b64: bytesToBase64(sig),
      });
    }

    const recipientSetDigest = computeRecipientSetDigest(
      remainingRecipients.map((r) => r.device_id),
    );
    const transcriptSig = ed25519Sign(
      issuerSignSeed,
      buildRevokeTranscriptMessage({
        accountId: params.accountId,
        issuerDevice: params.issuerKeys.deviceId,
        targetDevice: params.targetDeviceId,
        expectedEpoch: params.expectedEpoch,
        expectedSet: params.expectedSet,
        recipientSetDigest,
      }),
    );

    const res = await this.signedRequest<RevokeDeviceResponse>({
      method: 'POST',
      path: `/v1/sync/devices/${params.targetDeviceId}/revoke`,
      accessToken: params.accessToken,
      accountId: params.accountId,
      keys: params.issuerKeys,
      body: {
        expected_epoch: params.expectedEpoch,
        expected_set: params.expectedSet,
        boxes,
        recipient_set_digest: recipientSetDigest,
        transcript_signature_b64: bytesToBase64(transcriptSig),
      },
    });

    await saveEpochKey(params.accountId, res.current_epoch, nextEpochKey, this.secretStore);
    return res;
  }
}

export { formatShortFingerprint };
