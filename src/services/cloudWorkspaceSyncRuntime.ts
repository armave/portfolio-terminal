import type { CloudRevisionCoordinator } from './cloudRevisionCoordinator';
import { createCloudHistorySyncRuntime } from './cloudHistorySyncRuntime';
import type { MarketHistoryArchiveEntry } from './marketHistoryArchive';
import type { CloudHistoryPushOptions } from './cloudHistorySyncRuntime';
export type { CloudHistoryPushOptions } from './cloudHistorySyncRuntime';
import type { FreedomExecutedTrade } from '../types/freedomTrade';
import type { CloudStateInput, CloudStateRecord } from './cloudWorkspaceSyncHelpers';
import { createCloudSyncTransport } from './cloudSync/transport';
import { createCloudSnapshotCache } from './cloudSync/snapshotCache';
import {
  createCloudWorkspaceSyncState,
  createCloudStateSnapshotPreparer,
  createClosedHistoryMigrationMarker,
  clearCloudWorkspaceSyncState
} from './cloudSync/sharedState';
import { createCloudPushRuntime } from './cloudSync/pushRuntime';
import { createCloudPullRuntime } from './cloudSync/pullRuntime';

export interface SyncOptions {
  state?: CloudStateInput;
  secret?: string;
  /** Apply and persist a validated pull; this callback is the local commit boundary. */
  pullCloudAndRewriteLocal?: (
    state: CloudStateRecord,
    replaceLocalState?: boolean,
    cloudAuthoritative?: boolean,
    isCurrentSession?: () => boolean
  ) => void | Promise<void>;
  /** Set only for a user-confirmed Settings pull after the backup warning. */
  replaceLocalState?: boolean;
  getState?: () => CloudStateInput;
  showToast?: (msg: string, type: string) => void;
  logAppMessage?: (msg: string) => void;
  onStatusChange?: (status: 'synced' | 'error' | 'conflict') => void;
  /** Fires after a validated snapshot is committed locally and its cloud revision is accepted. */
  onSnapshotApplied?: () => void;
  /** Start the UI activity state only after a changed snapshot is ready to be written. */
  onPushStart?: () => void;
  isCurrentSession?: () => boolean;
  allowCloudWrites?: boolean;
  onEncryptionMigrationFailure?: (error: Error) => void;
  /** Apply a validated background reconciliation without changing the visible desk. */
  applyAutoReconciledState?: (
    state: CloudStateRecord,
    cloudAuthoritative?: boolean
  ) => boolean | void | Promise<boolean | void>;
  /** Prefer the latest validated cloud snapshot over local state on startup and revision conflicts. */
  cloudAuthoritative?: boolean;
  /** Protect edits made locally while an asynchronous pull is in flight. */
  protectLocalEditsDuringPull?: boolean;
  /** Startup-only optimization: skip the payload GET when local content and the authenticated cloud revision still match. */
  skipUnchangedSnapshotOnStartup?: boolean;
  /** Enqueue a follow-up push when a pull preserves newer local edits. */
  onLocalChangesPreserved?: () => void;
  /** Disable startup-cache writes for uploads that require a separate verification step. */
  persistAcceptedSnapshotCache?: boolean;
  /** Authenticated startup bundle payload; applied through the normal decrypt/validate/commit path. */
  startupSnapshot?: { state: Record<string, unknown> | null; stateRevision: number; stateUnchanged?: boolean; statePresent?: boolean };
}
export interface CloudStateSyncRuntimeDependencies {
  workerProxyUrl: string;
  getActiveGatewaySecret: () => string;
  encryptCloudPayload: (plaintext: string, sessionToken: string) => Promise<string>;
  decryptCloudPayload: (payload: string, sessionToken: string) => Promise<{ plaintext: string; legacy: boolean }>;
  /** Starts the shared-key lookup before the encrypted portfolio response finishes downloading. */
  prepareCloudDecryptionKey?: (sessionToken: string) => Promise<void>;
  readCloudRevision: (headers?: Headers | null) => number | null;
  revisionCoordinator: Pick<CloudRevisionCoordinator, 'recordPulledRevision' | 'setRevision' | 'enqueueWrite'> &
    Partial<Pick<CloudRevisionCoordinator, 'getRevision'>>;
  processRollovers: (state: CloudStateRecord) => boolean;
  loadSavedState: (fallback: CloudStateRecord) => CloudStateRecord;
  loadSavedHistory: () => { brokerExecutedTrades: unknown[]; cashflows: unknown[] };
  saveState: (state: CloudStateRecord) => boolean;
  normalizeFreedomTrades: (trades: unknown) => FreedomExecutedTrade[];
  fetchImpl?: typeof fetch;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** Active account-scoped browser storage namespace; required for persisted startup snapshot reuse. */
  getSnapshotCacheScope?: () => string;
  /** Optional deterministic digest adapter for tests; production defaults to Web Crypto SHA-256. */
  digestCloudSnapshot?: (canonicalSnapshot: string) => Promise<string | null>;
  now?: () => number;
  /** Deadline for cloud reads, including response-body consumption. */
  requestTimeoutMs?: number;
  /** Longer deadline for encrypted cloud writes; defaults to 60 seconds. */
  cloudWriteTimeoutMs?: number;
}
export interface CloudStateSyncRuntime {
  pullCloudState: (
    options?: SyncOptions | ((state: CloudStateRecord) => void | Promise<void>),
    reportResult?: (success: boolean) => void
  ) => Promise<CloudStateRecord>;
  pushCloudState: (state?: CloudStateInput, options?: SyncOptions) => Promise<boolean>;
  syncCloudState: (mode?: string, options?: SyncOptions) => Promise<boolean>;
  pushCloudHistory: (history: { brokerExecutedTrades?: unknown[]; cashflows?: unknown[]; marketHistory?: readonly MarketHistoryArchiveEntry[] }, secret?: string, knownRevision?: number, options?: CloudHistoryPushOptions) => Promise<boolean>;
  clearCloudHistory: (secret?: string, options?: Pick<SyncOptions, 'isCurrentSession'>) => Promise<boolean>;
  pullCloudHistory: (secret?: string, options?: Pick<SyncOptions, 'isCurrentSession' | 'onEncryptionMigrationFailure'>) => Promise<{ brokerExecutedTrades: unknown[]; cashflows: unknown[]; marketHistory?: MarketHistoryArchiveEntry[] } | null>;
  pushMarketHistoryArchive: (entries: readonly MarketHistoryArchiveEntry[], secret?: string, options?: CloudHistoryPushOptions) => Promise<boolean>;
  pullMarketHistoryArchive: (secret?: string, options?: Pick<SyncOptions, 'isCurrentSession' | 'onEncryptionMigrationFailure'>) => Promise<MarketHistoryArchiveEntry[]>;
  clearRequestCache: () => void;
}

/** Composes focused transport, snapshot-cache, hydration and push/recovery owners. */
export function createCloudWorkspaceSyncRuntime(
  dependencies: CloudStateSyncRuntimeDependencies
): CloudStateSyncRuntime {
  const transport = createCloudSyncTransport(dependencies);
  const snapshotCache = createCloudSnapshotCache(dependencies, transport);
  const sharedState = createCloudWorkspaceSyncState();
  const prepareCloudStateSnapshotForSync = createCloudStateSnapshotPreparer(
    sharedState,
    dependencies.getActiveGatewaySecret,
    transport
  );
  const markClosedHistoryMigrationComplete = createClosedHistoryMigrationMarker(sharedState, transport);
  const historyRuntime = createCloudHistorySyncRuntime({
    apiUrl: transport.apiUrl,
    authHeaders: transport.authHeaders,
    getActiveGatewaySecret: dependencies.getActiveGatewaySecret,
    encryptCloudPayload: dependencies.encryptCloudPayload,
    decryptCloudPayload: dependencies.decryptCloudPayload,
    readCloudRevision: dependencies.readCloudRevision,
    fetchWithTimeout: transport.fetchWithTimeout,
    pushCloudWrite: transport.pushCloudWrite,
    markClosedHistoryMigrationComplete
  });
  const pushRuntime = createCloudPushRuntime({
    dependencies, transport, snapshotCache, sharedState, prepareCloudStateSnapshotForSync
  });
  const pullRuntime = createCloudPullRuntime({
    dependencies,
    transport,
    snapshotCache,
    sharedState,
    historyRuntime,
    pushCloudState: pushRuntime.pushCloudState,
    prepareCloudStateSnapshotForSync,
    markClosedHistoryMigrationComplete
  });

  async function syncCloudState(mode = 'push', options: SyncOptions = {}): Promise<boolean> {
    if (mode === 'push') {
      const currentState = options.state || options.getState?.() || {};
      return pushRuntime.pushCloudState(currentState, options);
    }
    if (mode === 'pull') {
      let succeeded = false;
      await pullRuntime.pullCloudState(options, (success) => {
        succeeded = success;
      });
      return succeeded;
    }
    return false;
  }

  const clearRequestCache = (): void => {
    clearCloudWorkspaceSyncState(sharedState);
    historyRuntime.clearRequestCache();
  };

  return {
    pullCloudState: pullRuntime.pullCloudState,
    pushCloudState: pushRuntime.pushCloudState,
    syncCloudState,
    pushCloudHistory: historyRuntime.pushCloudHistory,
    pushMarketHistoryArchive: historyRuntime.pushMarketHistoryArchive,
    pullMarketHistoryArchive: historyRuntime.pullMarketHistoryArchive,
    clearCloudHistory: historyRuntime.clearCloudHistory,
    pullCloudHistory: historyRuntime.pullCloudHistory,
    clearRequestCache
  };
}
