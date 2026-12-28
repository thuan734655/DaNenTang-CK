import { FamilyProfileSnapshot } from '../app/contracts';
import familyProfilesRaw from '../fixtures/familyProfiles.json';

export const DEV_SNAPSHOT_PREFIX = 'NG_LOCAL_DEV_SNAPSHOT_V1____'; // exactly 28 ASCII bytes

export function isLegacyDevPlaintextBlob(blob: Uint8Array): boolean {
  if (blob.length < DEV_SNAPSHOT_PREFIX.length) {
    return false;
  }
  const head = decodeUtf8(blob.subarray(0, DEV_SNAPSHOT_PREFIX.length));
  return head === DEV_SNAPSHOT_PREFIX;
}

export function encodeUtf8(str: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    let code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (code <= 0x7f) {
      bytes.push(code);
    } else if (code <= 0x7ff) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code <= 0xffff) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

export function decodeUtf8(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b1 = bytes[i];
    if (b1 < 0x80) {
      out += String.fromCharCode(b1);
      i += 1;
    } else if ((b1 & 0xe0) === 0xc0 && i + 1 < bytes.length) {
      const b2 = bytes[i + 1];
      out += String.fromCharCode(((b1 & 0x1f) << 6) | (b2 & 0x3f));
      i += 2;
    } else if ((b1 & 0xf0) === 0xe0 && i + 2 < bytes.length) {
      const b2 = bytes[i + 1];
      const b3 = bytes[i + 2];
      out += String.fromCharCode(((b1 & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f));
      i += 3;
    } else if ((b1 & 0xf8) === 0xf0 && i + 3 < bytes.length) {
      const b2 = bytes[i + 1];
      const b3 = bytes[i + 2];
      const b4 = bytes[i + 3];
      const cp =
        (((b1 & 0x07) << 18) | ((b2 & 0x3f) << 12) | ((b3 & 0x3f) << 6) | (b4 & 0x3f)) -
        0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
      i += 4;
    } else {
      out += String.fromCharCode(b1);
      i += 1;
    }
  }
  return out;
}

export function packProfileSnapshot(profile: FamilyProfileSnapshot): Uint8Array {
  const payload = JSON.stringify({ ...profile, source: 'sqlite' });
  return encodeUtf8(`${DEV_SNAPSHOT_PREFIX}${payload}`);
}

export function unpackProfileSnapshot(blob: Uint8Array): FamilyProfileSnapshot {
  const text = decodeUtf8(blob);
  const jsonText = text.startsWith(DEV_SNAPSHOT_PREFIX)
    ? text.slice(DEV_SNAPSHOT_PREFIX.length)
    : text;
  const parsed = JSON.parse(jsonText) as FamilyProfileSnapshot;
  return {
    ...parsed,
    source: 'sqlite',
  };
}

export const DEFAULT_FAMILY_PROFILES: FamilyProfileSnapshot[] =
  familyProfilesRaw.profiles.map((p) => ({
    id: p.id,
    display_name: p.display_name,
    avatar_label: p.avatar_label,
    role_label: p.role_label,
    allergen_ids: 'allergen_ids' in p ? [...(p.allergen_ids ?? [])] : undefined,
    rules: [...p.rules],
    portion: 'portion' in p ? { ...p.portion } : undefined,
    local_version: p.local_version ?? 1,
    source: 'sqlite',
  }));
