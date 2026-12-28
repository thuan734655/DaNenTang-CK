import { ExpoSqliteSyncOutboxAdapter } from './syncEngine';
import type { SyncModuleContract } from './index';

export class LiveSyncStatusModule implements SyncModuleContract {
  readonly owner = 'ID-03/ID-04' as const;
  readonly isStub = false;

  private cachedStatus = {
    paired: false,
    epoch: 0,
    pendingOutboxCount: 0,
  };
  private readonly outbox = new ExpoSqliteSyncOutboxAdapter();

  getDeviceStatus() {
    return { ...this.cachedStatus };
  }

  async refreshDeviceStatus(): Promise<{
    paired: boolean;
    epoch: number;
    pendingOutboxCount: number;
  }> {
    try {
      const [vault, pendingCount] = await Promise.all([
        this.outbox.getVaultSyncState(),
        this.outbox.countPendingOutbox(),
      ]);
      const paired =
        Boolean(vault?.account_id) &&
        vault?.account_id !== 'local-default-account' &&
        (vault?.current_epoch ?? 0) > 0;
      this.cachedStatus = {
        paired,
        epoch: vault?.current_epoch ?? 0,
        pendingOutboxCount: pendingCount,
      };
    } catch {
      // Keep last known cached status if SQLite is unavailable (e.g. web/mock)
    }
    return { ...this.cachedStatus };
  }
}

export const liveSyncModule = new LiveSyncStatusModule();
