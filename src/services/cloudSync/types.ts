import type {
  CloudStateSyncRuntimeDependencies,
  SyncOptions
} from '../cloudWorkspaceSyncRuntime';
import type { CloudStateInput, CloudStateRecord } from '../cloudWorkspaceSyncHelpers';
import type { CloudSyncTransport } from './transport';
import type { CloudSnapshotCache } from './snapshotCache';
import type { CloudWorkspaceSyncState } from './sharedState';
import type { createCloudHistorySyncRuntime } from '../cloudHistorySyncRuntime';

export interface CloudSyncModuleContext {
  dependencies: CloudStateSyncRuntimeDependencies;
  transport: CloudSyncTransport;
  snapshotCache: CloudSnapshotCache;
  sharedState: CloudWorkspaceSyncState;
  prepareCloudStateSnapshotForSync: (value?: CloudStateInput) => CloudStateRecord;
  markClosedHistoryMigrationComplete: (secret: string) => void;
}

export interface CloudPullRuntimeContext extends CloudSyncModuleContext {
  historyRuntime: ReturnType<typeof createCloudHistorySyncRuntime>;
  pushCloudState: (state?: CloudStateInput, options?: SyncOptions) => Promise<boolean>;
}
