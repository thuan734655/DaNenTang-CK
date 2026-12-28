export * from './conflictDiff';
export * from './deviceCrypto';
export * from './devicePairing';
export * from './liveSyncStatus';
export * from './oidcAuth';
export * from './syncEngine';

export interface SyncModuleContract {
  readonly owner: 'ID-03/ID-04';
  readonly isStub: boolean;
  getDeviceStatus(): {
    paired: boolean;
    epoch: number;
    pendingOutboxCount: number;
  };
}

export const stubSyncModule: SyncModuleContract = {
  owner: 'ID-03/ID-04',
  isStub: true,
  getDeviceStatus: () => ({
    paired: false,
    epoch: 0,
    pendingOutboxCount: 0,
  }),
};
