import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';

import { ProfileEvaluationOutcome } from '../../app/contracts';
import { KnowledgeDbExecutor, SqliteKnowledgePackageStore, verifySignedKnowledgePackage } from '../packageLoader';
import vectors from '../../../../docs/contracts/knowledge-package-vectors.sample.json';

function b64ToBytes(b64: string): Uint8Array {
  const buf = Buffer.from(b64, 'base64');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

class InMemoryKnowledgeSqlite implements KnowledgeDbExecutor {
  packages = new Map<
    number,
    {
      release_no: number;
      schema_version: number;
      digest: string;
      manifest: Uint8Array;
      signature: Uint8Array;
      key_id: string;
      package_bytes: Uint8Array;
      effective_at: number;
      installed_at: number;
      withdrawn: number;
    }
  >();
  activeReleaseNo: number | null = null;
  highestReleaseSeen = 0;

  async withTransactionAsync(task: () => Promise<void>): Promise<void> {
    await task();
  }

  async runAsync(sql: string, params: unknown[] = []): Promise<unknown> {
    if (sql.includes('INSERT OR REPLACE INTO knowledge_package')) {
      const [release_no, schema_version, digest, manifest, signature, key_id, package_bytes, effective_at, installed_at] =
        params as [number, number, string, Uint8Array, Uint8Array, string, Uint8Array, number, number];
      expect(manifest instanceof Uint8Array).toBe(true);
      this.packages.set(release_no, {
        release_no,
        schema_version,
        digest,
        manifest,
        signature,
        key_id,
        package_bytes,
        effective_at,
        installed_at,
        withdrawn: 0,
      });
    } else if (sql.includes('INSERT OR REPLACE INTO active_package')) {
      this.activeReleaseNo = params[0] as number;
    } else if (sql.includes('UPDATE vault SET highest_release_seen')) {
      this.highestReleaseSeen = Math.max(this.highestReleaseSeen, params[0] as number);
    } else if (sql.includes('UPDATE knowledge_package SET withdrawn = 1')) {
      const pkg = this.packages.get(params[0] as number);
      if (pkg) pkg.withdrawn = 1;
    } else if (sql.includes('DELETE FROM active_package')) {
      if (this.activeReleaseNo === (params[0] as number)) {
        this.activeReleaseNo = null;
      }
    }
    return {};
  }

  async getFirstAsync<T>(sql: string, params: unknown[] = []): Promise<T | null> {
    if (sql.includes('SELECT highest_release_seen FROM vault')) {
      return { highest_release_seen: this.highestReleaseSeen } as T;
    }
    if (sql.includes('FROM active_package ap')) {
      if (this.activeReleaseNo === null) return null;
      const pkg = this.packages.get(this.activeReleaseNo);
      if (!pkg || pkg.withdrawn !== 0) return null;
      return pkg as unknown as T;
    }
    if (sql.includes('FROM knowledge_package WHERE withdrawn = 0')) {
      const nowEpoch = params[0] as number;
      const valid = Array.from(this.packages.values())
        .filter((p) => p.withdrawn === 0 && p.effective_at <= nowEpoch)
        .sort((a, b) => b.release_no - a.release_no);
      return (valid[0] ? { release_no: valid[0].release_no } : null) as T | null;
    }
    return null;
  }

  async getAllAsync<T>(): Promise<T[]> {
    return [];
  }
}

describe('KB-05 · Signed Knowledge Package Verifier & SQLite Loader (TC-10, 11, 16, 23, AD-TC-03)', () => {
  const nowIso = '2026-12-15T12:00:00Z';

  test('verifies Python-signed Ed25519 package, rejects 1-byte tamper, wrong key, bad schema, and withdrawn', () => {
    const r1Bytes = b64ToBytes(vectors.release_1.package_base64);
    const ok = verifySignedKnowledgePackage({
      manifest: vectors.release_1.manifest,
      packageBytes: r1Bytes,
      trustedKeys: vectors.trusted_keys,
      nowIso,
    });
    expect(ok.valid).toBe(true);
    expect(ok.approvedRuleIds).toEqual(['sodium.rule']);
    expect(ok.packageRecord?.chunks.some((c) => c.rule_ids?.includes('sodium.rule'))).toBe(true);

    // 1-byte tamper in packageBytes -> digest_mismatch.
    const tampered = new Uint8Array(r1Bytes);
    tampered[tampered.length - 2] ^= 0x01;
    const tamperRes = verifySignedKnowledgePackage({
      manifest: vectors.release_1.manifest,
      packageBytes: tampered,
      trustedKeys: vectors.trusted_keys,
      nowIso,
    });
    expect(tamperRes.valid).toBe(false);
    expect(tamperRes.reasonCode).toBe('digest_mismatch');

    // Wrong key -> invalid_signature; unknown key_id -> unknown_key.
    const wrongPubKey = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');
    const wrongSig = verifySignedKnowledgePackage({
      manifest: vectors.release_1.manifest,
      packageBytes: r1Bytes,
      trustedKeys: { [vectors.release_1.manifest.key_id]: wrongPubKey },
      nowIso,
    });
    expect(wrongSig.valid).toBe(false);
    expect(wrongSig.reasonCode).toBe('invalid_signature');

    const unknownKey = verifySignedKnowledgePackage({
      manifest: vectors.release_1.manifest,
      packageBytes: r1Bytes,
      trustedKeys: {},
      nowIso,
    });
    expect(unknownKey.valid).toBe(false);
    expect(unknownKey.reasonCode).toBe('unknown_key');

    // Incompatible schema_version -> unsupported_schema.
    const badSchema = verifySignedKnowledgePackage({
      manifest: { ...vectors.release_1.manifest, schema_version: 2 },
      packageBytes: r1Bytes,
      trustedKeys: vectors.trusted_keys,
      nowIso,
    });
    expect(badSchema.valid).toBe(false);
    expect(badSchema.reasonCode).toBe('unsupported_schema');

    // Withdrawn manifest -> withdrawn.
    const r2Bytes = b64ToBytes(vectors.release_2.package_base64);
    const withdrawnRes = verifySignedKnowledgePackage({
      manifest: vectors.release_2_withdrawn.manifest,
      packageBytes: r2Bytes,
      trustedKeys: vectors.trusted_keys,
      nowIso,
    });
    expect(withdrawnRes.valid).toBe(false);
    expect(withdrawnRes.reasonCode).toBe('withdrawn');
  });

  test('installs atomically in SQLite, serves offline explanations, and falls back on withdrawal', async () => {
    const db = new InMemoryKnowledgeSqlite();
    const store = new SqliteKnowledgePackageStore(db, vectors.trusted_keys);

    const install1 = await store.installVerifiedPackage(
      vectors.release_1.manifest,
      b64ToBytes(vectors.release_1.package_base64),
      nowIso,
    );
    expect(install1.valid).toBe(true);

    const install2 = await store.installVerifiedPackage(
      vectors.release_2.manifest,
      b64ToBytes(vectors.release_2.package_base64),
      nowIso,
    );
    expect(install2.valid).toBe(true);
    expect((await store.getStatus(nowIso)).release_no).toBe(2);

    // Tampered release #3 must not overwrite active release #2.
    const badBytes = new Uint8Array(b64ToBytes(vectors.release_2.package_base64));
    badBytes[0] ^= 0xff;
    const failed = await store.installVerifiedPackage(
      { ...vectors.release_2.manifest, release_no: 3 },
      badBytes,
      nowIso,
    );
    expect(failed.valid).toBe(false);
    expect((await store.getStatus(nowIso)).release_no).toBe(2);

    // Offline explanation lookup matches rule_id & rule_version without network.
    const outcome: ProfileEvaluationOutcome = {
      profile_id: 'p1',
      display_name: 'Hồ sơ 1',
      level: 'RED',
      summary: 'Vượt ngưỡng natri',
      portion: { amount: '50', unit: 'g' },
      portion_source: 'user',
      missing: [],
      evidence_refs: ['catalog/oat/sodium_mg'],
      findings: [
        {
          metric: 'sodium',
          value: '200',
          unit: 'mg',
          basis: 'per_serving',
          operator: '>',
          threshold: '150',
          rule_id: 'sodium.rule',
          rule_version: '1',
          level: 'RED',
          evidence_refs: ['catalog/oat/sodium_mg'],
        },
      ],
      rule_versions: [{ rule_id: 'sodium.rule', version: '1' }],
      input_revision: 'eval-1',
      is_fixture_preview: false,
    };
    const resolvedOffline = await store.resolveForOutcome(outcome, { hostError: true, nowIso });
    expect(resolvedOffline.mode).toBe('verified_package');
    expect(resolvedOffline.rule_id).toBe('sodium.rule');
    expect(resolvedOffline.rule_version).toBe('1');
    expect(resolvedOffline.headline_vi).toBe('published_explanation');
    expect(resolvedOffline.general_note_vi).toBe('Mức tham khảo 150 mg natri cho khẩu phần.');
    expect(resolvedOffline.sources[0]?.id).toBe('exp:10');

    // Verify stored manifest in mock SQLite is UTF-8 Uint8Array BLOB.
    const storedPkg = db.packages.get(2);
    expect(storedPkg?.manifest instanceof Uint8Array).toBe(true);

    // Withdraw release #2 -> automatically falls back to valid release #1.
    const afterWithdraw2 = await store.markReleaseWithdrawn(2, nowIso);
    expect(afterWithdraw2?.release_no).toBe(1);
    expect((await store.getStatus(nowIso)).release_no).toBe(1);

    // Withdraw release #1 -> falls back to safe fixture_fallback.
    const afterWithdraw1 = await store.markReleaseWithdrawn(1, nowIso);
    expect(afterWithdraw1).toBeNull();
    const fallbackStatus = await store.getStatus(nowIso);
    expect(fallbackStatus.installed).toBe(false);
    expect(fallbackStatus.mode).toBe('fixture_fallback');
  });

  test('rejects NaN or mismatched manifest.effective_at and resolves multi-version rules in one package', async () => {
    const privSeed = new Uint8Array(32).fill(0x22);
    const pubB64 = Buffer.from(ed25519.getPublicKey(privSeed)).toString('base64');
    const trustedKeys = { 'test-multi-key': pubB64 };

    // 1. NaN effective_at -> invalid_payload (never passes not_yet_effective).
    const r1Bytes = b64ToBytes(vectors.release_1.package_base64);
    const badDate = verifySignedKnowledgePackage({
      manifest: { ...vectors.release_1.manifest, effective_at: 'not-a-valid-date' },
      packageBytes: r1Bytes,
      trustedKeys: vectors.trusted_keys,
      nowIso,
    });
    expect(badDate.valid).toBe(false);
    expect(badDate.reasonCode).toBe('invalid_payload');

    // 2. Signed payload with mismatched inner doc.effective_at vs manifest.effective_at -> invalid_payload.
    const mismatchPayload = new TextEncoder().encode(
      JSON.stringify({
        schema_version: 1,
        release_no: 5,
        effective_at: '2026-12-01T00:00:00Z',
        items: [],
        explanations: [],
      }),
    );
    const mismatchDigestBytes = nobleSha256(mismatchPayload);
    const mismatchDigestHex = Buffer.from(mismatchDigestBytes).toString('hex');
    const mismatchSigB64 = Buffer.from(ed25519.sign(mismatchDigestBytes, privSeed)).toString('base64');
    const mismatchRes = verifySignedKnowledgePackage({
      manifest: {
        release_no: 5,
        schema_version: 1,
        effective_at: '2026-12-10T00:00:00Z',
        digest: mismatchDigestHex,
        key_id: 'test-multi-key',
        signature_base64: mismatchSigB64,
        package_uri: '/v1/knowledge/releases/5/package.bin',
        withdrawn: false,
      },
      packageBytes: mismatchPayload,
      trustedKeys,
      nowIso,
    });
    expect(mismatchRes.valid).toBe(false);
    expect(mismatchRes.reasonCode).toBe('invalid_payload');

    // 3. Multi-rule package with different rule versions (v1 & v2).
    const multiPayload = new TextEncoder().encode(
      JSON.stringify({
        schema_version: 1,
        release_no: 6,
        effective_at: '2026-12-10T00:00:00Z',
        items: [
          {
            item_id: 1,
            kind: 'chunk',
            external_id: 'sodium.chunk',
            version: '1',
            topic: 'sodium',
            language: 'vi',
            body: { population: 'adults', text: 'Raw sodium chunk.' },
          },
          {
            item_id: 2,
            kind: 'chunk',
            external_id: 'potassium.chunk',
            version: '2',
            topic: 'ckd',
            language: 'vi',
            body: { population: 'ckd', text: 'Raw potassium chunk.' },
          },
          {
            item_id: 3,
            kind: 'rule',
            external_id: 'sodium.rule',
            version: '1',
            topic: 'sodium',
            language: 'vi',
            body: { metric: 'sodium_mg', threshold: '150', unit: 'mg' },
          },
          {
            item_id: 4,
            kind: 'rule',
            external_id: 'potassium.rule',
            version: '2',
            topic: 'ckd',
            language: 'vi',
            body: { metric: 'potassium_mg', threshold: '200', unit: 'mg' },
          },
        ],
        explanations: [
          {
            job_id: 10,
            rule_id: 'sodium.rule',
            rule_version: '1',
            content: 'Giải thích natri đã duyệt v1.',
            source_ids: ['sodium.chunk'],
          },
          {
            job_id: 11,
            rule_id: 'potassium.rule',
            rule_version: '2',
            content: 'Giải thích kali đã duyệt v2 cho bệnh thận.',
            source_ids: ['potassium.chunk'],
          },
        ],
      }),
    );
    const multiDigestBytes = nobleSha256(multiPayload);
    const multiManifest = {
      release_no: 6,
      schema_version: 1,
      effective_at: '2026-12-10T00:00:00Z',
      digest: Buffer.from(multiDigestBytes).toString('hex'),
      key_id: 'test-multi-key',
      signature_base64: Buffer.from(ed25519.sign(multiDigestBytes, privSeed)).toString('base64'),
      package_uri: '/v1/knowledge/releases/6/package.bin',
      withdrawn: false,
    };

    const db = new InMemoryKnowledgeSqlite();
    const store = new SqliteKnowledgePackageStore(db, trustedKeys);
    const installed = await store.installVerifiedPackage(multiManifest, multiPayload, nowIso);
    expect(installed.valid).toBe(true);
    expect(installed.packageRecord?.rule_versions).toEqual({
      'sodium.rule': '1',
      'potassium.rule': '2',
    });

    const potassiumOutcome: ProfileEvaluationOutcome = {
      profile_id: 'p-ckd',
      display_name: 'Hồ sơ CKD',
      level: 'RED',
      summary: 'Kali cao',
      portion: { amount: '100', unit: 'g' },
      portion_source: 'user',
      missing: [],
      evidence_refs: ['k'],
      findings: [
        {
          metric: 'potassium',
          value: '250',
          unit: 'mg',
          basis: 'per_serving',
          operator: '>',
          threshold: '200',
          rule_id: 'potassium.rule',
          rule_version: '2',
          level: 'RED',
          evidence_refs: ['k'],
        },
      ],
      rule_versions: [{ rule_id: 'potassium.rule', version: '2' }],
      input_revision: 'eval-ckd-1',
      is_fixture_preview: false,
    };

    const resolvedPotassium = await store.resolveForOutcome(potassiumOutcome, { nowIso });
    expect(resolvedPotassium.mode).toBe('verified_package');
    expect(resolvedPotassium.rule_id).toBe('potassium.rule');
    expect(resolvedPotassium.rule_version).toBe('2');
    expect(resolvedPotassium.general_note_vi).toBe('Giải thích kali đã duyệt v2 cho bệnh thận.');
  });
});
