import { gcm } from '@noble/ciphers/aes.js';
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';

import { decodeUtf8, encodeUtf8 } from './profileCodec';

export const AES_KEY_BYTES = 32;
export const AES_GCM_NONCE_BYTES = 12;
export const AES_GCM_TAG_BYTES = 16;
export const MIN_SEALED_BLOB_BYTES = AES_GCM_NONCE_BYTES + AES_GCM_TAG_BYTES; // 28 bytes

/**
 * 4-byte fixed domain separator for local on-device storage nonces ("LCL1").
 * Disjoint from sync epoch nonces (which use vault.nonce_prefix + vault.last_counter)
 * and protected by a separate device-local AES-256-GCM key in SecureStore.
 */
export const LOCAL_NONCE_DOMAIN = new Uint8Array([0x4c, 0x43, 0x4c, 0x31]);

export type ProfileStorageUnlockErrorCode =
  | 'MISSING_KEY'
  | 'INVALID_KEY'
  | 'INVALID_FORMAT'
  | 'WRONG_KEY_OR_CORRUPT'
  | 'NONCE_OVERFLOW';

export class ProfileStorageUnlockError extends Error {
  readonly code: ProfileStorageUnlockErrorCode;

  constructor(code: ProfileStorageUnlockErrorCode, message: string) {
    super(message);
    this.name = 'ProfileStorageUnlockError';
    this.code = code;
  }
}

export interface LocalAadMetadata {
  account_id: string;
  table: 'profile' | 'daily_confirmation' | 'conflict';
  profile_id: string;
  local_version: number;
  entry_id?: string;
}

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_CHARS[(triplet >> 18) & 0x3f];
    out += BASE64_CHARS[(triplet >> 12) & 0x3f];
    out += i + 1 < bytes.length ? BASE64_CHARS[(triplet >> 6) & 0x3f] : '=';
    out += i + 2 < bytes.length ? BASE64_CHARS[triplet & 0x3f] : '=';
  }
  return out;
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '');
  if (clean.length % 4 !== 0) {
    throw new ProfileStorageUnlockError('INVALID_KEY', 'Malformed base64 key length.');
  }
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((clean.length / 4) * 3 - padding);
  let outIdx = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = BASE64_CHARS.indexOf(clean[i]);
    const c1 = BASE64_CHARS.indexOf(clean[i + 1]);
    const c2 = clean[i + 2] === '=' ? 0 : BASE64_CHARS.indexOf(clean[i + 2]);
    const c3 = clean[i + 3] === '=' ? 0 : BASE64_CHARS.indexOf(clean[i + 3]);
    if (c0 < 0 || c1 < 0 || (clean[i + 2] !== '=' && c2 < 0) || (clean[i + 3] !== '=' && c3 < 0)) {
      throw new ProfileStorageUnlockError('INVALID_KEY', 'Malformed base64 character in key.');
    }
    const triplet = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out[outIdx++] = (triplet >> 16) & 0xff;
    if (clean[i + 2] !== '=') {
      out[outIdx++] = (triplet >> 8) & 0xff;
    }
    if (clean[i + 3] !== '=') {
      out[outIdx++] = triplet & 0xff;
    }
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  if (clean.length % 2 !== 0 || /[^0-9a-f]/.test(clean)) {
    throw new ProfileStorageUnlockError('INVALID_FORMAT', 'Malformed hex string.');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Deterministic 12-byte local storage nonce:
 * 4-byte fixed domain ("LCL1") || 8-byte big-endian storage counter (>= 1).
 */
export function buildLocalStorageNonce(counter: number | bigint): Uint8Array {
  const value = typeof counter === 'bigint' ? counter : BigInt(counter);
  if (value < 1n || value > 0xffff_ffff_ffff_ffffn) {
    throw new ProfileStorageUnlockError(
      'NONCE_OVERFLOW',
      'Storage nonce counter must be between 1 and 2^64 - 1.',
    );
  }
  const nonce = new Uint8Array(AES_GCM_NONCE_BYTES);
  nonce.set(LOCAL_NONCE_DOMAIN, 0);
  let remaining = value;
  for (let i = 11; i >= 4; i -= 1) {
    nonce[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return nonce;
}

export function canonicalJsonStringify(obj: Record<string, string | number>): string {
  const sortedKeys = Object.keys(obj).sort();
  const ordered: Record<string, string | number> = {};
  for (const key of sortedKeys) {
    if (obj[key] !== undefined) {
      ordered[key] = obj[key];
    }
  }
  return JSON.stringify(ordered);
}

/**
 * Builds canonical UTF-8 AAD binding account, table, logical ID, and payload version.
 */
export function buildLocalAad(metadata: LocalAadMetadata): Uint8Array {
  const record: Record<string, string | number> = {
    account_id: metadata.account_id,
    local_version: metadata.local_version,
    profile_id: metadata.profile_id,
    table: metadata.table,
  };
  if (metadata.entry_id !== undefined) {
    record.entry_id = metadata.entry_id;
  }
  return encodeUtf8(canonicalJsonStringify(record));
}

/**
 * Seals plaintext bytes using AES-256-GCM.
 * Wire format: 12-byte nonce || ciphertext || 16-byte GCM authentication tag.
 */
export function sealLocalPayload(
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Uint8Array {
  if (key.length !== AES_KEY_BYTES) {
    throw new ProfileStorageUnlockError(
      'INVALID_KEY',
      `AES-256-GCM requires a ${AES_KEY_BYTES}-byte key.`,
    );
  }
  if (nonce.length !== AES_GCM_NONCE_BYTES) {
    throw new ProfileStorageUnlockError(
      'INVALID_FORMAT',
      `AES-256-GCM requires a ${AES_GCM_NONCE_BYTES}-byte nonce.`,
    );
  }
  const cipher = gcm(key, nonce, aad);
  const ciphertextWithTag = cipher.encrypt(plaintext);
  const sealed = new Uint8Array(AES_GCM_NONCE_BYTES + ciphertextWithTag.length);
  sealed.set(nonce, 0);
  sealed.set(ciphertextWithTag, AES_GCM_NONCE_BYTES);
  return sealed;
}

/**
 * Decrypts and authenticates a self-describing sealed blob (12-byte nonce || ciphertext || 16-byte tag).
 * Throws ProfileStorageUnlockError if key, AAD, nonce, ciphertext, or tag is invalid.
 */
export function unsealLocalPayload(
  key: Uint8Array,
  sealedBlob: Uint8Array,
  aad: Uint8Array,
): Uint8Array {
  if (key.length !== AES_KEY_BYTES) {
    throw new ProfileStorageUnlockError(
      'INVALID_KEY',
      `AES-256-GCM requires a ${AES_KEY_BYTES}-byte key.`,
    );
  }
  if (sealedBlob.length < MIN_SEALED_BLOB_BYTES) {
    throw new ProfileStorageUnlockError(
      'INVALID_FORMAT',
      `Sealed payload too short (${sealedBlob.length} bytes; minimum ${MIN_SEALED_BLOB_BYTES}).`,
    );
  }
  const nonce = sealedBlob.subarray(0, AES_GCM_NONCE_BYTES);
  const ciphertextWithTag = sealedBlob.subarray(AES_GCM_NONCE_BYTES);
  try {
    const cipher = gcm(key, nonce, aad);
    return cipher.decrypt(ciphertextWithTag);
  } catch {
    throw new ProfileStorageUnlockError(
      'WRONG_KEY_OR_CORRUPT',
      'Không thể mở khóa dữ liệu hồ sơ cục bộ: sai khóa thiết bị hoặc bản mã/metadata đã bị thay đổi.',
    );
  }
}

export function sealLocalJson(
  key: Uint8Array,
  nonce: Uint8Array,
  value: unknown,
  aad: Uint8Array,
): Uint8Array {
  const plaintext = encodeUtf8(JSON.stringify(value));
  return sealLocalPayload(key, nonce, plaintext, aad);
}

export function unsealLocalJson<T>(
  key: Uint8Array,
  sealedBlob: Uint8Array,
  aad: Uint8Array,
): T {
  const plaintext = unsealLocalPayload(key, sealedBlob, aad);
  try {
    return JSON.parse(decodeUtf8(plaintext)) as T;
  } catch {
    throw new ProfileStorageUnlockError(
      'INVALID_FORMAT',
      'Decrypted payload is not valid JSON.',
    );
  }
}

export interface SecureKeyStoreAdapter {
  getLocalStorageKey(accountId: string): Promise<Uint8Array | null>;
  setLocalStorageKey(accountId: string, key: Uint8Array): Promise<void>;
  deleteLocalStorageKey(accountId: string): Promise<void>;
  generateRandomKey(): Promise<Uint8Array>;
}

const KEY_PREFIX = 'nutriguard.id02.local_key.v1.';

function secureStoreItemKey(accountId: string): string {
  // SecureStore keys allow alphanumeric, '.', '-', '_'
  const safeAccount = accountId.replace(/[^a-zA-Z0-9._-]/g, '_');
  return `${KEY_PREFIX}${safeAccount}`;
}

export class ExpoSecureStoreKeyAdapter implements SecureKeyStoreAdapter {
  private readonly webFallback = new Map<string, Uint8Array>();
  private readonly keyCache = new Map<string, Uint8Array>();
  private secureStoreAvailable: boolean | null = null;

  private async isSecureStoreAvailable(): Promise<boolean> {
    if (this.secureStoreAvailable === null) {
      this.secureStoreAvailable = await SecureStore.isAvailableAsync();
    }
    return this.secureStoreAvailable;
  }

  async getLocalStorageKey(accountId: string): Promise<Uint8Array | null> {
    const cached = this.keyCache.get(accountId);
    if (cached) {
      return new Uint8Array(cached);
    }
    const itemKey = secureStoreItemKey(accountId);
    const available = await this.isSecureStoreAvailable();
    if (!available) {
      const stored =
        typeof globalThis.localStorage !== 'undefined'
          ? globalThis.localStorage.getItem(itemKey)
          : null;
      if (stored) {
        const parsed = base64ToBytes(stored);
        if (parsed.length === AES_KEY_BYTES) {
          this.keyCache.set(accountId, new Uint8Array(parsed));
        }
        return parsed;
      }
      const mem = this.webFallback.get(accountId);
      return mem ? new Uint8Array(mem) : null;
    }
    const raw = await SecureStore.getItemAsync(itemKey);
    if (!raw) {
      return null;
    }
    const decoded = base64ToBytes(raw);
    if (decoded.length !== AES_KEY_BYTES) {
      throw new ProfileStorageUnlockError(
        'INVALID_KEY',
        'Stored SecureStore key has unexpected length.',
      );
    }
    this.keyCache.set(accountId, new Uint8Array(decoded));
    return decoded;
  }

  async setLocalStorageKey(accountId: string, key: Uint8Array): Promise<void> {
    if (key.length !== AES_KEY_BYTES) {
      throw new ProfileStorageUnlockError('INVALID_KEY', 'Key must be 32 bytes.');
    }
    this.keyCache.set(accountId, new Uint8Array(key));
    const itemKey = secureStoreItemKey(accountId);
    const available = await this.isSecureStoreAvailable();
    if (!available) {
      if (typeof globalThis.localStorage !== 'undefined') {
        globalThis.localStorage.setItem(itemKey, bytesToBase64(key));
      } else {
        this.webFallback.set(accountId, new Uint8Array(key));
      }
      return;
    }
    await SecureStore.setItemAsync(itemKey, bytesToBase64(key), {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  }

  async deleteLocalStorageKey(accountId: string): Promise<void> {
    this.keyCache.delete(accountId);
    const itemKey = secureStoreItemKey(accountId);
    const available = await this.isSecureStoreAvailable();
    if (!available) {
      if (typeof globalThis.localStorage !== 'undefined') {
        globalThis.localStorage.removeItem(itemKey);
      }
      this.webFallback.delete(accountId);
      return;
    }
    await SecureStore.deleteItemAsync(itemKey);
  }

  async generateRandomKey(): Promise<Uint8Array> {
    if (typeof globalThis.crypto?.getRandomValues === 'function') {
      const buf = new Uint8Array(AES_KEY_BYTES);
      globalThis.crypto.getRandomValues(buf);
      return buf;
    }
    return Crypto.getRandomBytesAsync(AES_KEY_BYTES);
  }
}

export class InMemoryKeyStoreAdapter implements SecureKeyStoreAdapter {
  private readonly keys = new Map<string, Uint8Array>();
  private readonly rng: () => Uint8Array;

  constructor(rng?: () => Uint8Array) {
    this.rng =
      rng ??
      (() => {
        const buf = new Uint8Array(AES_KEY_BYTES);
        if (typeof globalThis.crypto?.getRandomValues === 'function') {
          globalThis.crypto.getRandomValues(buf);
        } else {
          for (let i = 0; i < buf.length; i += 1) {
            buf[i] = Math.floor(Math.random() * 256);
          }
        }
        return buf;
      });
  }

  async getLocalStorageKey(accountId: string): Promise<Uint8Array | null> {
    const key = this.keys.get(accountId);
    return key ? new Uint8Array(key) : null;
  }

  async setLocalStorageKey(accountId: string, key: Uint8Array): Promise<void> {
    if (key.length !== AES_KEY_BYTES) {
      throw new ProfileStorageUnlockError('INVALID_KEY', 'Key must be 32 bytes.');
    }
    this.keys.set(accountId, new Uint8Array(key));
  }

  async deleteLocalStorageKey(accountId: string): Promise<void> {
    this.keys.delete(accountId);
  }

  async generateRandomKey(): Promise<Uint8Array> {
    return this.rng();
  }
}

/**
 * Retrieves the device-local AES-256 key from SecureStore.
 * If missing AND encrypted data already exists in SQLite, refuses to overwrite and throws MISSING_KEY.
 */
export async function resolveOrCreateLocalKey(
  keyStore: SecureKeyStoreAdapter,
  accountId: string,
  hasExistingSealedData: boolean,
): Promise<Uint8Array> {
  const existing = await keyStore.getLocalStorageKey(accountId);
  if (existing) {
    if (existing.length !== AES_KEY_BYTES) {
      throw new ProfileStorageUnlockError('INVALID_KEY', 'Invalid local key length.');
    }
    return existing;
  }
  if (hasExistingSealedData) {
    throw new ProfileStorageUnlockError(
      'MISSING_KEY',
      'Thiếu khóa mở khóa dữ liệu hồ sơ trong SecureStore; từ chối tạo khóa mới để tránh ghi đè dữ liệu hiện có.',
    );
  }
  const fresh = await keyStore.generateRandomKey();
  await keyStore.setLocalStorageKey(accountId, fresh);
  return fresh;
}
