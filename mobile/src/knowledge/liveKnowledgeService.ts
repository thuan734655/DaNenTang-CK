import { APP_CONFIG } from '../app/config';
import {
  KnowledgePackageStatus,
  ProfileEvaluationOutcome,
  ResolvedExplanation,
} from '../app/contracts';
import {
  KnowledgeActivationResult,
  KnowledgePackageRecord,
  createFixtureApprovedKnowledgePackage,
  resolveProfileExplanation,
  verifyAndActivatePackage,
} from './explanationEngine';
import {
  KnowledgeDbExecutor,
  RemoteReleaseManifest,
  SqliteKnowledgePackageStore,
  verifySignedKnowledgePackage,
} from './packageLoader';
import type { KnowledgeModuleContract } from './index';

export const DEFAULT_TRUSTED_KNOWLEDGE_KEYS: Record<string, string> = {
  'ng-kb-dev-ed25519-01': '0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc=',
  ...(process.env.EXPO_PUBLIC_KB_PUBLIC_KEY_B64
    ? {
        [process.env.EXPO_PUBLIC_KB_KEY_ID || 'ng-kb-dev-ed25519-01']:
          process.env.EXPO_PUBLIC_KB_PUBLIC_KEY_B64,
      }
    : {}),
};

function isWebBrowserEnvironment(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    navigator.product !== 'ReactNative'
  );
}

function createExpoKnowledgeDbExecutor(): KnowledgeDbExecutor {
  return {
    async runAsync(sql: string, params: unknown[] = []) {
      const { getDeviceDatabase } = await import('../storage/sqliteClient');
      const db = await getDeviceDatabase();
      return db.runAsync(sql, ...(params as []));
    },
    async getFirstAsync<T>(sql: string, params: unknown[] = []) {
      const { getDeviceDatabase } = await import('../storage/sqliteClient');
      const db = await getDeviceDatabase();
      return db.getFirstAsync<T>(sql, ...(params as []));
    },
    async getAllAsync<T>(sql: string, params: unknown[] = []) {
      const { getDeviceDatabase } = await import('../storage/sqliteClient');
      const db = await getDeviceDatabase();
      return db.getAllAsync<T>(sql, ...(params as []));
    },
    async withTransactionAsync(task: () => Promise<void>) {
      const { getDeviceDatabase } = await import('../storage/sqliteClient');
      const db = await getDeviceDatabase();
      await db.withExclusiveTransactionAsync(task);
    },
  };
}

export interface KnowledgeSyncOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  trustedKeys?: Record<string, string>;
  timeoutMs?: number;
  nowIso?: string;
}

export class LiveKnowledgeService implements KnowledgeModuleContract {
  readonly owner = 'KB-05' as const;
  readonly isStub = false;

  private activePackage: KnowledgePackageRecord | null = createFixtureApprovedKnowledgePackage();
  private installedFromServer = false;
  private syncing?: Promise<KnowledgePackageStatus>;
  private hydratedFromStore = false;
  private statusNote = 'Đang dùng kho hướng dẫn y khoa chuẩn tích hợp sẵn trên máy.';
  private dbExecutor: KnowledgeDbExecutor | null;

  constructor(options?: {
    initialPackage?: KnowledgePackageRecord | null;
    dbExecutor?: KnowledgeDbExecutor | null;
  }) {
    if (options?.initialPackage !== undefined) {
      this.activePackage = options.initialPackage;
    }
    this.dbExecutor =
      options?.dbExecutor !== undefined
        ? options.dbExecutor
        : isWebBrowserEnvironment()
          ? null
          : createExpoKnowledgeDbExecutor();
  }

  getActivePackage(): KnowledgePackageRecord | null {
    return this.activePackage;
  }

  getActiveRulesRelease(): string {
    return this.activePackage?.rules_version ?? 'fixture-v1';
  }

  activatePackage(
    candidate: KnowledgePackageRecord | null,
    nowIso?: string,
  ): KnowledgeActivationResult {
    const res = verifyAndActivatePackage({
      candidate,
      currentActive: this.activePackage,
      nowIso,
    });
    this.activePackage = res.activePackage;
    if (res.rejectedReasonVi) {
      this.statusNote = res.rejectedReasonVi;
    } else if (res.accepted && res.activePackage) {
      this.installedFromServer = true;
      this.statusNote = `Đang dùng gói hướng dẫn y khoa #${res.activePackage.release_no}.`;
    }
    return res;
  }

  private async hydrateFromStore(
    trustedKeys: Record<string, string> = DEFAULT_TRUSTED_KNOWLEDGE_KEYS,
    nowIso?: string,
  ): Promise<void> {
    if (this.hydratedFromStore || this.installedFromServer || !this.dbExecutor) {
      this.hydratedFromStore = true;
      return;
    }
    try {
      const store = new SqliteKnowledgePackageStore(this.dbExecutor, trustedKeys);
      const persisted = await store.loadActivePackage(nowIso);
      if (persisted) {
        this.activePackage = persisted;
        this.installedFromServer = true;
        this.statusNote = `Đang dùng gói hướng dẫn y khoa #${persisted.release_no}.`;
      }
    } catch {
      // Fallback smoothly to bundled medical knowledge package
    } finally {
      this.hydratedFromStore = true;
    }
  }

  private async deactivateWithdrawnRelease(
    releaseNo: number,
    trustedKeys: Record<string, string>,
    nowIso?: string,
  ): Promise<void> {
    let fallbackPkg: KnowledgePackageRecord | null = null;
    if (this.dbExecutor) {
      try {
        const store = new SqliteKnowledgePackageStore(this.dbExecutor, trustedKeys);
        fallbackPkg = await store.markReleaseWithdrawn(releaseNo, nowIso);
      } catch {
        fallbackPkg = null;
      }
    }
    if (fallbackPkg) {
      this.activePackage = fallbackPkg;
      this.installedFromServer = true;
      this.statusNote = `Gói hướng dẫn #${releaseNo} đã được thu hồi; đang dùng gói hợp lệ #${fallbackPkg.release_no}.`;
      return;
    }
    this.activePackage = createFixtureApprovedKnowledgePackage();
    this.installedFromServer = false;
    this.statusNote = 'Gói hướng dẫn trước đó đã được thu hồi; đang dùng kho hướng dẫn mặc định an toàn.';
  }

  async getPackageStatus(): Promise<KnowledgePackageStatus> {
    await this.hydrateFromStore(DEFAULT_TRUSTED_KNOWLEDGE_KEYS);
    return {
      installed: this.installedFromServer,
      installedAt: this.activePackage?.installedAt,
      release_no: this.activePackage?.release_no ?? null,
      schema_version: this.activePackage?.schema_version ?? 1,
      mode: this.installedFromServer ? 'signed_package' : 'fixture_fallback',
      note: this.statusNote,
    };
  }

  resolveExplanation(
    outcome: ProfileEvaluationOutcome,
    options?: { topicOverride?: string; hostError?: boolean },
  ): ResolvedExplanation {
    return resolveProfileExplanation(outcome, this.activePackage, options);
  }

  syncLatestRelease(options?: KnowledgeSyncOptions): Promise<KnowledgePackageStatus> {
    // Foreground refresh and a tap in Settings can arrive at the same time.
    if (!this.syncing) {
      this.syncing = this.checkRelease(options).finally(() => { this.syncing = undefined; });
    }
    return this.syncing;
  }

  private async checkRelease(options?: KnowledgeSyncOptions): Promise<KnowledgePackageStatus> {
    const fetchFn = options?.fetchImpl ?? fetch;
    const baseUrl = (options?.baseUrl ?? APP_CONFIG.apiBaseUrl).replace(/\/+$/, '');
    const trustedKeys = options?.trustedKeys ?? DEFAULT_TRUSTED_KNOWLEDGE_KEYS;
    const timeoutMs = options?.timeoutMs ?? 4000;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
      await this.hydrateFromStore(trustedKeys, options?.nowIso);

      // Verify whether the currently installed release on this device was withdrawn by admin.
      if (this.installedFromServer && this.activePackage) {
        try {
          const activeStatusResp = await fetchFn(
            `${baseUrl}/v1/knowledge/releases/${this.activePackage.release_no}`,
            { ...(controller ? { signal: controller.signal } : {}) },
          );
          if (activeStatusResp.ok) {
            const activeStatus = (await activeStatusResp.json()) as { withdrawn?: boolean };
            if (activeStatus?.withdrawn) {
              await this.deactivateWithdrawnRelease(
                this.activePackage.release_no,
                trustedKeys,
                options?.nowIso,
              );
            }
          }
        } catch {
          // Keep current active state if release status check fails transiently
        }
      }

      const manifestResp = await fetchFn(`${baseUrl}/v1/knowledge/releases/current`, {
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!manifestResp.ok) {
        this.statusNote = manifestResp.status === 404
          ? 'Máy chủ chưa có gói tri thức được phát hành.'
          : 'Máy chủ chưa trả về thông tin cập nhật. Hãy thử lại.';
        return this.getPackageStatus();
      }
      const manifest = (await manifestResp.json()) as RemoteReleaseManifest;
      if (!manifest || typeof manifest.release_no !== 'number') {
        this.statusNote = 'Thông tin gói tri thức không hợp lệ.';
        return this.getPackageStatus();
      }
      if (manifest.withdrawn) {
        this.statusNote = 'Gói tri thức trên máy chủ đã bị thu hồi.';
        if (this.installedFromServer && this.activePackage?.release_no === manifest.release_no) {
          await this.deactivateWithdrawnRelease(
            manifest.release_no,
            trustedKeys,
            options?.nowIso,
          );
        }
        return this.getPackageStatus();
      }

      if (
        this.installedFromServer &&
        this.activePackage &&
        manifest.release_no <= this.activePackage.release_no
      ) {
        this.statusNote = manifest.release_no === this.activePackage.release_no
          ? 'Bạn đang dùng gói tri thức mới nhất.'
          : 'Máy chủ trả về phiên bản cũ hơn. Đã giữ gói hiện tại.';
        return this.getPackageStatus();
      }

      const packageUri = manifest.package_uri
        ? manifest.package_uri.startsWith('http')
          ? manifest.package_uri
          : `${baseUrl}${manifest.package_uri.startsWith('/') ? '' : '/'}${manifest.package_uri}`
        : `${baseUrl}/v1/knowledge/releases/${manifest.release_no}/package.bin`;

      const binResp = await fetchFn(packageUri, {
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!binResp.ok) {
        this.statusNote = 'Không tải được gói tri thức. Hãy thử lại.';
        return this.getPackageStatus();
      }
      const buf = await binResp.arrayBuffer();
      const packageBytes = new Uint8Array(buf);

      const verified = verifySignedKnowledgePackage({
        manifest,
        packageBytes,
        trustedKeys,
        highestReleaseSeen: this.installedFromServer
          ? this.activePackage?.release_no ?? 0
          : 0,
        nowIso: options?.nowIso,
      });

      if (!verified.valid || !verified.packageRecord) {
        this.statusNote = verified.reasonVi ?? this.statusNote;
        return this.getPackageStatus();
      }

      const installedAt = options?.nowIso ?? new Date().toISOString();
      let saved = false;
      if (this.dbExecutor) {
        try {
          const store = new SqliteKnowledgePackageStore(this.dbExecutor, trustedKeys);
          const persisted = await store.installVerifiedPackage(manifest, packageBytes, installedAt);
          if (!persisted.valid) {
            this.statusNote = persisted.reasonVi ?? this.statusNote;
            return this.getPackageStatus();
          }
          saved = true;
        } catch {
          // Keep verified in-memory activation even if persistence fails
        }
      }

      this.activePackage = { ...verified.packageRecord, installedAt };
      this.installedFromServer = true;
      this.statusNote = saved
        ? `Đã cập nhật gói tri thức #${verified.packageRecord.release_no}.`
        : 'Gói mới chỉ dùng được trong phiên này vì chưa lưu được trên máy.';
    } catch {
      this.statusNote = 'Không thể kiểm tra cập nhật. Hãy kiểm tra kết nối và thử lại.';
    } finally {
      if (timer) clearTimeout(timer);
    }

    return this.getPackageStatus();
  }
}

export const liveKnowledgeModule = new LiveKnowledgeService();
