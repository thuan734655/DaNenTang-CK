import { gcm } from '@noble/ciphers/aes.js';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 as nobleSha256, sha512 as nobleSha512 } from '@noble/hashes/sha2.js';
import * as Crypto from 'expo-crypto';

import {
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
} from '../storage/localCrypto';
import { encodeUtf8 } from '../storage/profileCodec';

export function sha256(data: Uint8Array): Uint8Array {
  return new Uint8Array(nobleSha256(data));
}

export function sha512(data: Uint8Array): Uint8Array {
  return new Uint8Array(nobleSha512(data));
}

export function sha256Hex(data: Uint8Array): string {
  return bytesToHex(sha256(data));
}

export function isAllZeroBytes(bytes: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    acc |= bytes[i];
  }
  return acc === 0;
}

export function ed25519PublicFromSeed(seed: Uint8Array): Uint8Array {
  if (seed.length !== 32) {
    throw new Error('Ed25519 seed must be 32 bytes');
  }
  return new Uint8Array(ed25519.getPublicKey(seed));
}

export function ed25519Sign(seed: Uint8Array, message: Uint8Array): Uint8Array {
  if (seed.length !== 32) {
    throw new Error('Ed25519 seed must be 32 bytes');
  }
  return new Uint8Array(ed25519.sign(message, seed));
}

export function ed25519Verify(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (publicKey.length !== 32 || signature.length !== 64) {
    return false;
  }
  try {
    return ed25519.verify(signature, message, publicKey);
  } catch {
    return false;
  }
}

export function x25519SharedSecret(privateKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
  if (privateKey.length !== 32 || publicKey.length !== 32) {
    throw new Error('X25519 keys must be 32 bytes');
  }
  const shared = new Uint8Array(x25519.getSharedSecret(privateKey, publicKey));
  if (shared.length !== 32 || isAllZeroBytes(shared)) {
    throw new Error('X25519 shared secret is all-zero (low-order public key)');
  }
  return shared;
}

export function x25519PublicFromPrivate(privateKey: Uint8Array): Uint8Array {
  if (privateKey.length !== 32) {
    throw new Error('X25519 private key must be 32 bytes');
  }
  return new Uint8Array(x25519.getPublicKey(privateKey));
}

export function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  length = 32,
): Uint8Array {
  return new Uint8Array(hkdf(nobleSha256, ikm, salt, info, length));
}

export function computeKeyFingerprint(boxPublic: Uint8Array, signPublic: Uint8Array): string {
  if (boxPublic.length !== 32 || signPublic.length !== 32) {
    throw new Error('boxPublic and signPublic must be 32 bytes each');
  }
  const prefix = encodeUtf8('nutriguard-device-v1|');
  const buf = new Uint8Array(prefix.length + boxPublic.length + signPublic.length);
  buf.set(prefix, 0);
  buf.set(boxPublic, prefix.length);
  buf.set(signPublic, prefix.length + boxPublic.length);
  return sha256Hex(buf);
}

export function formatShortFingerprint(hexFingerprint: string): string {
  const upper = hexFingerprint.toUpperCase().slice(0, 16);
  return upper.match(/.{1,4}/g)?.join('-') ?? upper;
}

export function buildDeviceAuthMessage(params: {
  method: string;
  path: string;
  accountId: string;
  deviceId: string;
  timestamp: string;
  nonce: string;
  bodySha256: string;
}): Uint8Array {
  return encodeUtf8(
    [
      'nutriguard-device-auth-v1',
      params.method.toUpperCase(),
      params.path,
      params.accountId.toLowerCase(),
      params.deviceId.toLowerCase(),
      params.timestamp,
      params.nonce,
      params.bodySha256.toLowerCase(),
    ].join('\n'),
  );
}

export function buildEnvelopeSignatureMessage(params: {
  accountId: string;
  epoch: number;
  recipient: string;
  issuerDevice: string;
  pairingId: string | null;
  wrappedKey: Uint8Array;
}): Uint8Array {
  return encodeUtf8(
    [
      'nutriguard-envelope-v1',
      params.accountId.toLowerCase(),
      String(params.epoch),
      params.recipient.toLowerCase(),
      params.issuerDevice.toLowerCase(),
      params.pairingId ? params.pairingId.toLowerCase() : '',
      sha256Hex(params.wrappedKey),
    ].join('\n'),
  );
}

export function computeRecipientSetDigest(recipientIds: string[]): string {
  const normalized = [...recipientIds].map((r) => r.toLowerCase()).sort();
  return sha256Hex(encodeUtf8(`nutriguard-recipients-v1|${normalized.join(',')}`));
}

export function buildRevokeTranscriptMessage(params: {
  accountId: string;
  issuerDevice: string;
  targetDevice: string;
  expectedEpoch: number;
  expectedSet: number;
  recipientSetDigest: string;
}): Uint8Array {
  return encodeUtf8(
    [
      'nutriguard-revoke-v1',
      params.accountId.toLowerCase(),
      params.issuerDevice.toLowerCase(),
      params.targetDevice.toLowerCase(),
      String(params.expectedEpoch),
      String(params.expectedSet),
      params.recipientSetDigest.toLowerCase(),
    ].join('\n'),
  );
}

/**
 * Wrap a 32-byte epoch data key for a recipient device's X25519 public key.
 * Format: eph_pub (32B) || nonce (12B) || aes_gcm_ciphertext_with_tag (48B) = 92B.
 */
export function wrapEpochKeyForRecipient(params: {
  epochKey: Uint8Array;
  recipientBoxPublic: Uint8Array;
  accountId: string;
  epoch: number;
  recipientDeviceId: string;
  issuerDeviceId: string;
  pairingId: string | null;
  ephemeralPrivateKey?: Uint8Array;
  nonce?: Uint8Array;
}): Uint8Array {
  if (params.epochKey.length !== 32) {
    throw new Error('epochKey must be 32 bytes');
  }
  const ephPriv = params.ephemeralPrivateKey ?? Crypto.getRandomBytes(32);
  const ephPub = x25519PublicFromPrivate(ephPriv);
  const nonce = params.nonce ?? Crypto.getRandomBytes(12);
  const shared = x25519SharedSecret(ephPriv, params.recipientBoxPublic);
  if (isAllZeroBytes(shared)) {
    throw new Error('X25519 shared secret is all-zero (low-order public key)');
  }
  const salt = encodeUtf8(
    `${params.accountId.toLowerCase()}|${params.epoch}|${params.recipientDeviceId.toLowerCase()}`,
  );
  const wrapKey = hkdfSha256(shared, salt, encodeUtf8('nutriguard-sync-wrap-v1'), 32);
  const aad = encodeUtf8(
    `${params.accountId.toLowerCase()}|${params.epoch}|${params.recipientDeviceId.toLowerCase()}|${params.issuerDeviceId.toLowerCase()}|${params.pairingId?.toLowerCase() ?? ''}`,
  );
  const sealed = gcm(wrapKey, nonce, aad).encrypt(params.epochKey);
  const out = new Uint8Array(32 + 12 + sealed.length);
  out.set(ephPub, 0);
  out.set(nonce, 32);
  out.set(sealed, 44);
  return out;
}

export function unwrapEpochKey(params: {
  wrappedKey: Uint8Array;
  recipientBoxPrivate: Uint8Array;
  accountId: string;
  epoch: number;
  recipientDeviceId: string;
  issuerDeviceId: string;
  pairingId: string | null;
}): Uint8Array {
  if (params.wrappedKey.length < 44 + 16) {
    throw new Error('Malformed wrapped_key payload');
  }
  const ephPub = params.wrappedKey.slice(0, 32);
  const nonce = params.wrappedKey.slice(32, 44);
  const sealed = params.wrappedKey.slice(44);
  const shared = x25519SharedSecret(params.recipientBoxPrivate, ephPub);
  if (isAllZeroBytes(shared)) {
    throw new Error('X25519 shared secret is all-zero (low-order public key)');
  }
  const salt = encodeUtf8(
    `${params.accountId.toLowerCase()}|${params.epoch}|${params.recipientDeviceId.toLowerCase()}`,
  );
  const wrapKey = hkdfSha256(shared, salt, encodeUtf8('nutriguard-sync-wrap-v1'), 32);
  const aad = encodeUtf8(
    `${params.accountId.toLowerCase()}|${params.epoch}|${params.recipientDeviceId.toLowerCase()}|${params.issuerDeviceId.toLowerCase()}|${params.pairingId?.toLowerCase() ?? ''}`,
  );
  return new Uint8Array(gcm(wrapKey, nonce, aad).decrypt(sealed));
}

/**
 * 12-byte sync nonce: 4-byte big-endian device nonce_prefix || 8-byte big-endian counter (>= 1).
 * Matches `substring(iv FROM 1 FOR 4) IS NOT DISTINCT FROM int4send(device_prefix)` in 002_sync.sql.
 */
export function buildSyncNonce(noncePrefix: number, counter: number | bigint): Uint8Array {
  if (!Number.isInteger(noncePrefix) || noncePrefix < 1 || noncePrefix > 0x7fffffff) {
    throw new Error('noncePrefix must be a positive 32-bit signed integer');
  }
  const c = typeof counter === 'bigint' ? counter : BigInt(counter);
  if (c < 1n || c > 0xffff_ffff_ffff_ffffn) {
    throw new Error('Sync counter must be between 1 and 2^64 - 1');
  }
  const nonce = new Uint8Array(12);
  const view = new DataView(nonce.buffer);
  view.setInt32(0, noncePrefix, false);
  let rem = c;
  for (let i = 11; i >= 4; i -= 1) {
    nonce[i] = Number(rem & 0xffn);
    rem >>= 8n;
  }
  return nonce;
}

export function buildSyncAad(params: {
  accountId: string;
  deviceId: string;
  profileId: string;
  opId: string;
  baseRev: number;
  kind: 'put' | 'delete';
  epoch: number;
  wireVersion: number;
  resolveOps?: string[];
}): Uint8Array {
  const canonicalPayload = {
    account_id: params.accountId.toLowerCase(),
    base_rev: params.baseRev,
    device_id: params.deviceId.toLowerCase(),
    epoch: params.epoch,
    kind: params.kind,
    op_id: params.opId.toLowerCase(),
    profile_id: params.profileId.toLowerCase(),
    resolve_ops: [...(params.resolveOps ?? [])].map((id) => id.toLowerCase()).sort(),
    wire_version: params.wireVersion,
  };
  return encodeUtf8(JSON.stringify(canonicalPayload));
}

export function sealSyncPayload(
  epochKey: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array,
): Uint8Array {
  if (epochKey.length !== 32 || nonce.length !== 12) {
    throw new Error('Invalid epochKey or nonce length');
  }
  return new Uint8Array(gcm(epochKey, nonce, aad).encrypt(plaintext));
}

export function unsealSyncPayload(
  epochKey: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  ciphertext: Uint8Array,
): Uint8Array {
  if (epochKey.length !== 32 || nonce.length !== 12 || ciphertext.length < 16) {
    throw new Error('Invalid epochKey, nonce, or ciphertext length');
  }
  return new Uint8Array(gcm(epochKey, nonce, aad).decrypt(ciphertext));
}

export { base64ToBytes, bytesToBase64, bytesToHex };
