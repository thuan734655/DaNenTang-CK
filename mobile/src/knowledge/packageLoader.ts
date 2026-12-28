import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';

import { KnowledgePackageStatus, ProfileEvaluationOutcome, ResolvedExplanation } from '../app/contracts';
import {
  KnowledgeChunkRecord,
  KnowledgePackageRecord,
  createFixtureApprovedKnowledgePackage,
  resolveProfileExplanation,
} from './explanationEngine';

/**
 * KB-05 signed offline knowledge package verifier and atomic SQLite loader.
 * Verifies key_id, Ed25519 signature, SHA-256 digest, schema_version, and withdrawal state
 * before activating in SQLite (`knowledge_package` + `active_package`).
 */

export interface RemoteReleaseManifest {
  release_no: number;
  schema_version: number;
  effective_at: string;
  digest: string;
  key_id: string;
  signature_base64: string;
  package_uri: string | null;
  withdrawn: boolean;
}

export interface SignedPackageVerificationResult {
  valid: boolean;
  reasonCode:
    | 'ok'
    | 'withdrawn'
    | 'unsupported_schema'
    | 'rollback_rejected'
    | 'not_yet_effective'
    | 'unknown_key'
    | 'digest_mismatch'
    | 'invalid_signature'
    | 'invalid_payload';
  reasonVi: string | null;
  packageRecord: KnowledgePackageRecord | null;
  approvedRuleIds: string[];
}

export interface KnowledgeDbExecutor {
  runAsync(sql: string, params?: unknown[]): Promise<unknown>;
  getFirstAsync<T>(sql: string, params?: unknown[]): Promise<T | null>;
  getAllAsync<T>(sql: string, params?: unknown[]): Promise<T[]>;
  withTransactionAsync(task: () => Promise<void>): Promise<void>;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function base64ToBytes(b64: string): Uint8Array {
  const binary =
    typeof atob === 'function'
      ? atob(b64)
      : Buffer.from(b64, 'base64').toString('binary');
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function decodeUtf8(bytes: Uint8Array): string {
  if (typeof TextDecoder !== 'undefined') {
    return new TextDecoder('utf-8').decode(bytes);
  }
  return Buffer.from(bytes).toString('utf-8');
}

function encodeUtf8(text: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text);
  }
  return new Uint8Array(Buffer.from(text, 'utf-8'));
}

export function verifySignedKnowledgePackage(params: {
  manifest: RemoteReleaseManifest;
  packageBytes: Uint8Array;
  trustedKeys: Record<string, string>;
  highestReleaseSeen?: number;
  nowIso?: string;
}): SignedPackageVerificationResult {
  const { manifest, packageBytes, trustedKeys, highestReleaseSeen = 0, nowIso = new Date().toISOString() } = params;

  if (manifest.schema_version !== 1) {
    return {
      valid: false,
      reasonCode: 'unsupported_schema',
      reasonVi: `Phiên bản lược đồ gói (${manifest.schema_version}) không tương thích.`,
      packageRecord: null,
      approvedRuleIds: [],
    };
  }

  if (manifest.withdrawn) {
    return {
      valid: false,
      reasonCode: 'withdrawn',
      reasonVi: `Gói tri thức #${manifest.release_no} đã bị thu hồi; không kích hoạt.`,
      packageRecord: null,
      approvedRuleIds: [],
    };
  }

  if (manifest.release_no < highestReleaseSeen) {
    return {
      valid: false,
      reasonCode: 'rollback_rejected',
      reasonVi: `Từ chối hạ phiên bản gói (#${manifest.release_no} < #${highestReleaseSeen}).`,
      packageRecord: null,
      approvedRuleIds: [],
    };
  }

  const effMs = Date.parse(manifest.effective_at);
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(effMs) || !Number.isFinite(nowMs)) {
    return {
      valid: false,
      reasonCode: 'invalid_payload',
      reasonVi: 'Thời điểm hiệu lực của gói tri thức không hợp lệ.',
      packageRecord: null,
      approvedRuleIds: [],
    };
  }

  if (effMs > nowMs) {
    return {
      valid: false,
      reasonCode: 'not_yet_effective',
      reasonVi: 'Gói tri thức chưa tới thời điểm hiệu lực.',
      packageRecord: null,
      approvedRuleIds: [],
    };
  }

  const pubB64 = trustedKeys[manifest.key_id];
  if (!pubB64) {
    return {
      valid: false,
      reasonCode: 'unknown_key',
      reasonVi: `Khóa ký (${manifest.key_id}) không nằm trong danh sách tin cậy.`,
      packageRecord: null,
      approvedRuleIds: [],
    };
  }

  const digestBytes = nobleSha256(packageBytes);
  const computedHex = bytesToHex(digestBytes);
  if (computedHex !== manifest.digest.toLowerCase()) {
    return {
      valid: false,
      reasonCode: 'digest_mismatch',
      reasonVi: 'Hàm băm SHA-256 của gói tri thức không khớp; từ chối kích hoạt.',
      packageRecord: null,
      approvedRuleIds: [],
    };
  }

  let signatureValid = false;
  try {
    const sigBytes = base64ToBytes(manifest.signature_base64);
    const pubBytes = base64ToBytes(pubB64);
    if (sigBytes.length === 64 && pubBytes.length === 32) {
      signatureValid = ed25519.verify(sigBytes, hexToBytes(computedHex), pubBytes);
    }
  } catch {
    signatureValid = false;
  }

  if (!signatureValid) {
    return {
      valid: false,
      reasonCode: 'invalid_signature',
      reasonVi: 'Chữ ký Ed25519 của gói tri thức không hợp lệ; từ chối nạp gói.',
      packageRecord: null,
      approvedRuleIds: [],
    };
  }

  try {
    const doc = JSON.parse(decodeUtf8(packageBytes)) as {
      schema_version: number;
      release_no: number;
      effective_at: string;
      items?: Array<{
        kind: string;
        external_id: string;
        version: string;
        topic: string;
        language: string;
        body: Record<string, unknown>;
        citations?: Array<{ source_id: string; version: string; locator: string }>;
      }>;
      explanations?: Array<{
        job_id: number;
        rule_id: string;
        rule_version: string;
        content: string;
        source_ids: string[];
      }>;
    };

    if (
      doc.release_no !== manifest.release_no ||
      doc.schema_version !== manifest.schema_version ||
      doc.effective_at !== manifest.effective_at
    ) {
      throw new Error('header_mismatch');
    }

    const items = doc.items ?? [];
    const explanations = doc.explanations ?? [];
    const ruleItems = items.filter((i) => i.kind === 'rule');
    const approvedRuleIds = ruleItems.map((i) => i.external_id);
    const ruleVersions: Record<string, string> = {};
    for (const r of ruleItems) {
      ruleVersions[r.external_id] = r.version;
    }
    const rulesVersion = ruleItems[0]?.version ?? `release-${manifest.release_no}`;

    // Prioritize published explanations before raw chunks so lookup prefers reviewed explanations.
    const explanationChunks: KnowledgeChunkRecord[] = explanations.map((exp) => ({
      id: `exp:${exp.job_id}`,
      version: Number.parseInt(exp.rule_version, 10) || 1,
      status: 'approved',
      topic: ruleItems.find((i) => i.external_id === exp.rule_id)?.topic ?? 'general',
      language: 'vi',
      source_url: exp.source_ids.join(','),
      source_scope: 'published_explanation',
      text: exp.content,
      rule_ids: [exp.rule_id],
    }));

    const rawChunks: KnowledgeChunkRecord[] = items
      .filter((i) => i.kind === 'chunk')
      .map((c) => ({
        id: c.external_id,
        version: Number.parseInt(c.version, 10) || 1,
        status: 'approved',
        topic: c.topic,
        language: c.language,
        source_url: c.citations?.[0]?.source_id ?? 'kb-release',
        source_scope: String(c.body.population ?? 'adults'),
        text: String(c.body.text ?? ''),
        rule_ids: explanations.filter((e) => e.source_ids.includes(c.external_id)).map((e) => e.rule_id),
      }));

    const chunks: KnowledgeChunkRecord[] = [...explanationChunks, ...rawChunks];

    return {
      valid: true,
      reasonCode: 'ok',
      reasonVi: null,
      approvedRuleIds,
      packageRecord: {
        release_no: manifest.release_no,
        schema_version: manifest.schema_version,
        rules_version: rulesVersion,
        rule_versions: ruleVersions,
        effective_at: manifest.effective_at,
        digest: computedHex,
        expected_digest: manifest.digest,
        key_id: manifest.key_id,
        signature_valid: true,
        withdrawn: false,
        chunks,
      },
    };
  } catch {
    return {
      valid: false,
      reasonCode: 'invalid_payload',
      reasonVi: 'Nội dung gói tri thức không đúng định dạng.',
      packageRecord: null,
      approvedRuleIds: [],
    };
  }
}

interface StoredPackageRow {
  release_no: number;
  schema_version: number;
  digest: string;
  manifest: string | Uint8Array;
  signature: Uint8Array;
  key_id: string;
  package_bytes: Uint8Array;
  effective_at: number;
  installed_at: number;
  withdrawn: number;
}

export class SqliteKnowledgePackageStore {
  constructor(
    private readonly db: KnowledgeDbExecutor,
    private readonly trustedKeys: Record<string, string>,
  ) {}

  async installVerifiedPackage(
    manifest: RemoteReleaseManifest,
    packageBytes: Uint8Array,
    nowIso = new Date().toISOString(),
  ): Promise<SignedPackageVerificationResult> {
    const state = await this.db.getFirstAsync<{ highest_release_seen: number }>(
      'SELECT highest_release_seen FROM vault WHERE singleton = 1',
    );
    const verification = verifySignedKnowledgePackage({
      manifest,
      packageBytes,
      trustedKeys: this.trustedKeys,
      highestReleaseSeen: state?.highest_release_seen ?? 0,
      nowIso,
    });
    if (!verification.valid || !verification.packageRecord) {
      return verification;
    }

    const effEpoch = Math.floor(Date.parse(manifest.effective_at) / 1000);
    const nowEpoch = Math.floor(Date.parse(nowIso) / 1000);
    const sigBytes = base64ToBytes(manifest.signature_base64);
    const manifestBlob = encodeUtf8(JSON.stringify(manifest));

    await this.db.withTransactionAsync(async () => {
      await this.db.runAsync(
        `INSERT OR REPLACE INTO knowledge_package(
          release_no, schema_version, digest, manifest, signature, key_id, package_bytes, effective_at, installed_at, withdrawn
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        [
          manifest.release_no,
          manifest.schema_version,
          verification.packageRecord!.digest,
          manifestBlob,
          sigBytes,
          manifest.key_id,
          packageBytes,
          effEpoch,
          nowEpoch,
        ],
      );
      await this.db.runAsync('INSERT OR REPLACE INTO active_package(singleton, release_no) VALUES (1, ?)', [
        manifest.release_no,
      ]);
      await this.db.runAsync(
        'UPDATE vault SET highest_release_seen = MAX(highest_release_seen, ?) WHERE singleton = 1',
        [manifest.release_no],
      );
    });

    return verification;
  }

  async markReleaseWithdrawn(releaseNo: number, nowIso = new Date().toISOString()): Promise<KnowledgePackageRecord | null> {
    const nowEpoch = Math.floor(Date.parse(nowIso) / 1000);
    await this.db.withTransactionAsync(async () => {
      await this.db.runAsync('UPDATE knowledge_package SET withdrawn = 1 WHERE release_no = ?', [releaseNo]);
      await this.db.runAsync('DELETE FROM active_package WHERE release_no = ?', [releaseNo]);
      const fallback = await this.db.getFirstAsync<{ release_no: number }>(
        'SELECT release_no FROM knowledge_package WHERE withdrawn = 0 AND effective_at <= ? ORDER BY release_no DESC LIMIT 1',
        [nowEpoch],
      );
      if (fallback) {
        await this.db.runAsync('INSERT OR REPLACE INTO active_package(singleton, release_no) VALUES (1, ?)', [
          fallback.release_no,
        ]);
      }
    });
    return this.loadActivePackage(nowIso);
  }

  async loadActivePackage(nowIso = new Date().toISOString()): Promise<KnowledgePackageRecord | null> {
    const row = await this.db.getFirstAsync<StoredPackageRow>(
      `SELECT kp.release_no, kp.schema_version, kp.digest, kp.manifest, kp.signature, kp.key_id, kp.package_bytes, kp.effective_at, kp.installed_at, kp.withdrawn
       FROM active_package ap
       JOIN knowledge_package kp ON kp.release_no = ap.release_no
       WHERE ap.singleton = 1 AND kp.withdrawn = 0`,
    );
    if (!row) return null;
    const manifestStr = typeof row.manifest === 'string' ? row.manifest : decodeUtf8(row.manifest);
    const manifest = JSON.parse(manifestStr) as RemoteReleaseManifest;
    const verified = verifySignedKnowledgePackage({
      manifest,
      packageBytes: row.package_bytes,
      trustedKeys: this.trustedKeys,
      highestReleaseSeen: 0,
      nowIso,
    });
    if (!verified.valid || !verified.packageRecord) return null;
    return {
      ...verified.packageRecord,
      installedAt: new Date(row.installed_at * 1000).toISOString(),
    };
  }

  async getStatus(nowIso = new Date().toISOString()): Promise<KnowledgePackageStatus> {
    const active = await this.loadActivePackage(nowIso);
    if (active) {
      return {
        installed: true,
        release_no: active.release_no,
        schema_version: active.schema_version,
        mode: 'signed_package',
        note: `Đang dùng gói tri thức đã ký #${active.release_no} (${active.rules_version}).`,
      };
    }
    const fixture = createFixtureApprovedKnowledgePackage();
    return {
      installed: false,
      release_no: fixture.release_no,
      schema_version: fixture.schema_version,
      mode: 'fixture_fallback',
      note: 'Chưa có gói đã ký hợp lệ trong SQLite; dùng mẫu an toàn.',
    };
  }

  async resolveForOutcome(
    outcome: ProfileEvaluationOutcome,
    options?: { topicOverride?: string; hostError?: boolean; nowIso?: string },
  ): Promise<ResolvedExplanation> {
    const active = await this.loadActivePackage(options?.nowIso);
    return resolveProfileExplanation(outcome, active ?? createFixtureApprovedKnowledgePackage(), options);
  }
}
