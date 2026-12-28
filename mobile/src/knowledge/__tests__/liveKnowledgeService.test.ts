import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';

import vectors from '../../../../docs/contracts/knowledge-package-vectors.sample.json';
import { LiveKnowledgeService } from '../liveKnowledgeService';
import { KnowledgeDbExecutor, RemoteReleaseManifest } from '../packageLoader';

jest.mock('react-native', () => ({
  Platform: { OS: 'ios' },
}));

jest.mock('expo-sqlite', () => ({
  openDatabaseAsync: async () => {
    throw new Error('expo-sqlite mocked in Jest');
  },
}));

class InMemoryKnowledgeDb implements KnowledgeDbExecutor {
  packages = new Map<number, Record<string, unknown>>();
  activeReleaseNo: number | null = null;
  highestReleaseSeen = 0;

  async withTransactionAsync(task: () => Promise<void>): Promise<void> {
    await task();
  }

  async runAsync(sql: string, params: unknown[] = []): Promise<unknown> {
    if (sql.includes('INSERT OR REPLACE INTO knowledge_package')) {
      const [release_no, schema_version, digest, manifest, signature, key_id, package_bytes, effective_at, installed_at] =
        params as [number, number, string, Uint8Array, Uint8Array, string, Uint8Array, number, number];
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
      if (!pkg || pkg.withdrawn === 1) return null;
      return pkg as T;
    }
    if (sql.includes('FROM knowledge_package WHERE withdrawn = 0')) {
      const nowEpoch = params[0] as number;
      const valid = Array.from(this.packages.values())
        .filter((p) => Number(p.withdrawn) === 0 && Number(p.effective_at) <= nowEpoch)
        .sort((a, b) => Number(b.release_no) - Number(a.release_no));
      return (valid[0] ? { release_no: valid[0].release_no } : null) as T | null;
    }
    return null;
  }

  async getAllAsync<T>(): Promise<T[]> {
    return [];
  }
}

describe('LiveKnowledgeService — signed package sync & offline fallback', () => {
  const pkgBytes = Uint8Array.from(Buffer.from(vectors.release_1.package_base64, 'base64'));
  const manifest = vectors.release_1.manifest as RemoteReleaseManifest;

  it('fetches, verifies Ed25519 signature, persists to SQLite, and activates signed release', async () => {
    const db = new InMemoryKnowledgeDb();
    const svc = new LiveKnowledgeService({ dbExecutor: db });

    const initialStatus = await svc.getPackageStatus();
    expect(initialStatus.installed).toBe(false);
    expect(initialStatus.note).not.toMatch(/KB-05|SQLite/i);

    const mockFetch = jest.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (u.endsWith('/v1/knowledge/releases/current')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      if (u.endsWith('/v1/knowledge/releases/1/package.bin')) {
        return new Response(pkgBytes, { status: 200 });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const updated = await svc.syncLatestRelease({
      baseUrl: 'http://localhost:8000',
      fetchImpl: mockFetch,
      trustedKeys: vectors.trusted_keys,
      nowIso: '2026-12-18T00:00:00Z',
    });

    expect(updated.installed).toBe(true);
    expect(updated.mode).toBe('signed_package');
    expect(updated.release_no).toBe(1);
    expect(updated.installedAt).toBe('2026-12-18T00:00:00Z');
    const options = {
      fetchImpl: mockFetch, trustedKeys: vectors.trusted_keys, nowIso: '2026-12-19T00:00:00Z',
    };
    const restored = new LiveKnowledgeService({ dbExecutor: db });
    const foreground = restored.syncLatestRelease(options);
    expect(restored.syncLatestRelease(options)).toBe(foreground);
    const latest = await foreground;
    expect(latest.note).toContain('mới nhất');
    expect(latest.installedAt).toBe('2026-12-18T00:00:00.000Z');
    const offline = await restored.syncLatestRelease({
      ...options, fetchImpl: async () => { throw new Error('offline'); },
    });
    expect(offline.note).toContain('Không thể kiểm tra');
    expect(offline.release_no).toBe(1);
    expect(offline.installedAt).toBe(latest.installedAt);
    expect(svc.getActivePackage()?.signature_valid).toBe(true);
    expect(db.activeReleaseNo).toBe(1);
  });

  it('rejects tampered signature and gracefully retains bundled fallback when offline', async () => {
    const db = new InMemoryKnowledgeDb();
    const svc = new LiveKnowledgeService({ dbExecutor: db });

    const tamperedManifest: RemoteReleaseManifest = {
      ...manifest,
      signature_base64: Buffer.from(new Uint8Array(64).fill(9)).toString('base64'),
    };
    const tamperedFetch = jest.fn(async (url: RequestInfo | URL) => {
      if (String(url).endsWith('/releases/current')) {
        return new Response(JSON.stringify(tamperedManifest), { status: 200 });
      }
      return new Response(pkgBytes, { status: 200 });
    }) as unknown as typeof fetch;

    const afterTamper = await svc.syncLatestRelease({
      baseUrl: 'http://localhost:8000',
      fetchImpl: tamperedFetch,
      trustedKeys: vectors.trusted_keys,
      nowIso: '2026-12-18T00:00:00Z',
    });
    expect(afterTamper.installed).toBe(false);
    expect(db.activeReleaseNo).toBeNull();

    const offlineFetch = jest.fn(async () => {
      throw new Error('Network request failed');
    }) as unknown as typeof fetch;
    const afterOffline = await svc.syncLatestRelease({
      baseUrl: 'http://localhost:8000',
      fetchImpl: offlineFetch,
      trustedKeys: vectors.trusted_keys,
    });
    expect(afterOffline.installed).toBe(false);
    expect(svc.getActivePackage()?.chunks.length).toBeGreaterThan(0);
  });

  it('deactivates an already-installed release when withdrawn on server and handles cold restart', async () => {
    const db = new InMemoryKnowledgeDb();
    const svc = new LiveKnowledgeService({ dbExecutor: db });

    const activeFetch = jest.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (u.endsWith('/v1/knowledge/releases/1')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      if (u.endsWith('/v1/knowledge/releases/current')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      if (u.endsWith('/v1/knowledge/releases/1/package.bin')) {
        return new Response(pkgBytes, { status: 200 });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const installed = await svc.syncLatestRelease({
      baseUrl: 'http://localhost:8000',
      fetchImpl: activeFetch,
      trustedKeys: vectors.trusted_keys,
      nowIso: '2026-12-18T00:00:00Z',
    });
    expect(installed.installed).toBe(true);
    expect(installed.release_no).toBe(1);

    // Admin withdraws release #1 on server
    const withdrawnFetch = jest.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (u.endsWith('/v1/knowledge/releases/1')) {
        return new Response(JSON.stringify({ ...manifest, package_uri: null, withdrawn: true }), { status: 200 });
      }
      if (u.endsWith('/v1/knowledge/releases/current')) {
        return new Response(
          JSON.stringify({
            release_no: 1,
            schema_version: 1,
            effective_at: manifest.effective_at,
            digest: manifest.digest,
            key_id: manifest.key_id,
            withdrawn: true,
            package_uri: null,
          }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const afterWithdraw = await svc.syncLatestRelease({
      baseUrl: 'http://localhost:8000',
      fetchImpl: withdrawnFetch,
      trustedKeys: vectors.trusted_keys,
      nowIso: '2026-12-18T01:00:00Z',
    });
    expect(afterWithdraw.installed).toBe(false);
    expect(afterWithdraw.mode).toBe('fixture_fallback');
    expect(afterWithdraw.note).not.toMatch(/SQLite|KB-05/i);
    expect(db.activeReleaseNo).toBeNull();
    expect(db.packages.get(1)?.withdrawn).toBe(1);

    // Also test cold start: release #2 was persisted locally, fresh instance opens, server withdrew #2 -> falls back cleanly
    const privSeed = new Uint8Array(32).fill(7);
    const pubB64 = Buffer.from(ed25519.getPublicKey(privSeed)).toString('base64');
    const trustedWithTestKey = { ...vectors.trusted_keys, 'test-key-v2': pubB64 };

    const rawDoc1 = JSON.parse(Buffer.from(pkgBytes).toString('utf-8')) as Record<string, unknown>;
    const doc2Bytes = Uint8Array.from(
      Buffer.from(JSON.stringify({ ...rawDoc1, release_no: 2, effective_at: '2026-12-18T00:00:00Z' }), 'utf-8'),
    );
    const digest2 = Array.from(nobleSha256(doc2Bytes), (b) => b.toString(16).padStart(2, '0')).join('');
    const sig2 = ed25519.sign(nobleSha256(doc2Bytes), privSeed);
    const manifest2: RemoteReleaseManifest = {
      release_no: 2,
      schema_version: 1,
      effective_at: '2026-12-18T00:00:00Z',
      digest: digest2,
      key_id: 'test-key-v2',
      signature_base64: Buffer.from(sig2).toString('base64'),
      package_uri: '/v1/knowledge/releases/2/package.bin',
      withdrawn: false,
    };

    const db2 = new InMemoryKnowledgeDb();
    const svcWarm = new LiveKnowledgeService({ dbExecutor: db2 });
    // Install #1 first, then upgrade to #2 so both sit in SQLite
    await svcWarm.syncLatestRelease({
      baseUrl: 'http://localhost:8000',
      fetchImpl: activeFetch,
      trustedKeys: trustedWithTestKey,
      nowIso: '2026-12-18T00:00:00Z',
    });
    const r2Fetch = jest.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (u.endsWith('/v1/knowledge/releases/1')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      if (u.endsWith('/v1/knowledge/releases/current')) {
        return new Response(JSON.stringify(manifest2), { status: 200 });
      }
      if (u.endsWith('/v1/knowledge/releases/2/package.bin')) {
        return new Response(doc2Bytes, { status: 200 });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    const upgraded = await svcWarm.syncLatestRelease({
      baseUrl: 'http://localhost:8000',
      fetchImpl: r2Fetch,
      trustedKeys: trustedWithTestKey,
      nowIso: '2026-12-18T01:00:00Z',
    });
    expect(upgraded.release_no).toBe(2);

    // Cold-start new instance reading db2 while server withdraws #2 and reverts current to #1
    const svcCold = new LiveKnowledgeService({ dbExecutor: db2 });
    const withdrawR2Fetch = jest.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (u.endsWith('/v1/knowledge/releases/2')) {
        return new Response(JSON.stringify({ ...manifest2, withdrawn: true, package_uri: null }), { status: 200 });
      }
      if (u.endsWith('/v1/knowledge/releases/current')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const afterColdWithdraw = await svcCold.syncLatestRelease({
      baseUrl: 'http://localhost:8000',
      fetchImpl: withdrawR2Fetch,
      trustedKeys: trustedWithTestKey,
      nowIso: '2026-12-18T02:00:00Z',
    });
    expect(afterColdWithdraw.installed).toBe(true);
    expect(afterColdWithdraw.release_no).toBe(1);
    expect(db2.activeReleaseNo).toBe(1);
    expect(db2.packages.get(2)?.withdrawn).toBe(1);
  });
});
