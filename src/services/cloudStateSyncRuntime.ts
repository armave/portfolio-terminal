import { createCloudWorkspaceSyncRuntime } from './cloudWorkspaceSyncRuntime';
import type {
  CloudStateSyncRuntime,
  CloudStateSyncRuntimeDependencies
} from './cloudWorkspaceSyncRuntime';

export type { CloudHistoryPushOptions } from './cloudWorkspaceSyncRuntime';
export type {
  CloudStateSyncRuntime,
  CloudStateSyncRuntimeDependencies,
  SyncOptions
} from './cloudWorkspaceSyncRuntime';

/** Backwards-compatible entry point for encrypted workspace and history synchronization. */
export function createCloudStateSyncRuntime(
  dependencies: CloudStateSyncRuntimeDependencies
): CloudStateSyncRuntime {
  return createCloudWorkspaceSyncRuntime(dependencies);
}
